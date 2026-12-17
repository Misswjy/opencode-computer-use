import { spawn } from "node:child_process"
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import type { ServerWebSocket } from "bun"
import {
  H264Packetizer, MediaStream, MediaStreamTrack, RTCPeerConnection, useH264,
} from "werift"
import type { Activity } from "./activity"
import { DesktopError } from "./errors"
import { binary as defaultBinary, ffmpegPath } from "./helper"
import { PREVIEW_HTML } from "./stream-page"

export type CaptureConfig = {
  codec: "h264"
  width: number
  height: number
  fps: number
  bitrateKbps?: number
  profileLevelId?: string
  sourceWidth?: number
  sourceHeight?: number
  pointPixelScale?: number
}

export type CaptureMessage =
  | { type: "config"; config: CaptureConfig }
  | { type: "params"; parameterSets: Buffer[] }
  | { type: "sample"; ptsUs: bigint; keyframe: boolean; data: Buffer }

export type CaptureError = { code: string; reason: string }
export type CaptureExit = { code: number | null; signal: NodeJS.Signals | null; stderr: string }

export interface CaptureCallbacks {
  onMessage(message: CaptureMessage): void
  onError(error: CaptureError): void
  onExit(exit: CaptureExit): void
}

export interface CaptureHandle {
  requestKeyframe(): void
  setBitrate?(kbps: number): void
  stop(): void
}

export type CaptureFactory = (args: string[], callbacks: CaptureCallbacks) => CaptureHandle

export type StreamTarget = { appId: string; pid: number; windowId: string }

export type StreamSource =
  | {
      kind: "window"
      target: StreamTarget
      appId: string
      appName: string
      /** 与 window_state 的 window-image 像素网格一致，用于把视频帧坐标换算为输入坐标。 */
      windowImage?: { width: number; height: number }
      verify?: (signal: AbortSignal) => Promise<void>
    }
  | { kind: "display"; display: "primary" }

export type StartStreamInput = {
  sessionID: string
  source: StreamSource
  fps?: number
  maxWidth?: number
  maxHeight?: number
  bitrateKbps?: number
  adaptiveBitrate?: boolean
}

export type StreamPhase = "starting" | "waiting" | "connected" | "stopped" | "failed"

export type StreamStats = {
  framesCaptured: number
  framesSent: number
  bytesSent: number
  keyframes: number
  rtpPackets: number
  droppedBeforeConnection: number
  droppedBeforeKeyframe: number
}

export type StreamCoordinateSpace = {
  frame: "video-frame"
  width: number
  height: number
  windowImage: { width: number; height: number }
  scale: { x: number; y: number }
}

export type StreamPublic = {
  streamId: string
  phase: StreamPhase
  source:
    | { kind: "window"; target: StreamTarget; appName: string }
    | { kind: "display"; display: "primary" }
  codec: "h264"
  audio: false
  width?: number
  height?: number
  coordinateSpace?: StreamCoordinateSpace
  fps: number
  bitrateKbps: number
  adaptiveBitrate: boolean
  signalingUrl: string
  previewUrl: string
  token: string
  createdAt: string
  connectedAt?: string
  stoppedAt?: string
  stopReason?: string
  error?: CaptureError
  peer: { connectionState: string; connected: boolean; controlState: string }
  throughput: { sentFps: number; sentKbps: number }
  stats: StreamStats
}

export type StreamManagerOptions = {
  binary?: string
  activity?: Activity
  captureFactory?: CaptureFactory
  verifyIntervalMs?: number
  startTimeoutMs?: number
}

type DataChannel = ReturnType<RTCPeerConnection["createDataChannel"]>

type Peer = {
  ws: ServerWebSocket<undefined>
  pc: RTCPeerConnection
  track: MediaStreamTrack
  sender: ReturnType<RTCPeerConnection["addTrack"]>
  control: DataChannel
  controlOpen: boolean
  controlState: string
  controlMessages: number
  frameSeq: number
  packetizer?: H264Packetizer
  connected: boolean
  started: boolean
  offerSent: boolean
  queuedCandidates: unknown[]
  chain: Promise<void>
  closed: boolean
  connectionState: string
}

type StreamRecord = {
  id: string
  sessionID: string
  source: StreamSource
  options: Required<Pick<StartStreamInput, "fps" | "maxWidth" | "maxHeight" | "bitrateKbps">>
  adaptiveBitrate: boolean
  maxBitrateKbps: number
  token: string
  phase: StreamPhase
  createdAt: string
  connectedAt?: string
  stoppedAt?: string
  stopReason?: string
  error?: CaptureError
  width?: number
  height?: number
  windowImage?: { width: number; height: number }
  profileLevelId?: string
  params?: Buffer[]
  basePtsUs?: bigint
  port: number
  server?: { stop(closeActiveConnections?: boolean): Promise<void> | void }
  capture?: CaptureHandle
  peer?: Peer
  stats: StreamStats
  verifyTimer?: ReturnType<typeof setInterval>
  verifyAbort?: AbortController
  lastKeyframeRequest?: number
  firstSentAt?: number
  lastAdaptiveAt?: number
  terminal: boolean
  cleaning: boolean
  resolveReady?: (config: CaptureConfig) => void
  rejectReady?: (error: Error) => void
}

const DEFAULTS = { fps: 15, maxWidth: 1280, maxHeight: 720, bitrateKbps: 2500 }

export function createCaptureParser(
  onMessage: (message: CaptureMessage) => void,
  onError: (error: CaptureError) => void,
) {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  let mode: "unknown" | "text" | "binary" = "unknown"
  let text = ""
  return (chunk: Buffer) => {
    if (mode === "unknown") {
      mode = chunk[0] === 0x7b ? "text" : "binary"
    }
    if (mode === "text") {
      text += chunk.toString("utf8")
      const newline = text.indexOf("\n")
      if (newline >= 0) {
        try {
          const data = JSON.parse(text.slice(0, newline))
          onError({
            code: typeof data.code === "string" ? data.code : "stream_unavailable",
            reason: typeof data.reason === "string" ? data.reason : "屏幕采集 helper 启动失败。",
          })
        } catch {
          onError({ code: "stream_unavailable", reason: "屏幕采集 helper 返回了无法解析的错误。" })
        }
        text = ""
      }
      return
    }
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    while (buffer.length >= 5) {
      const length = buffer.readUInt32BE(0)
      if (length < 2 || length > 32 * 1024 * 1024) {
        onError({ code: "stream_unavailable", reason: "屏幕采集 helper 返回了无效的视频帧长度。" })
        buffer = Buffer.alloc(0)
        return
      }
      if (buffer.length < 4 + length) return
      const type = buffer[4]
      const payload = buffer.subarray(5, 4 + length)
      buffer = buffer.subarray(4 + length)
      try {
        if (type === 1) {
          const data = JSON.parse(payload.toString("utf8"))
          if (data.codec !== "h264" || !Number.isInteger(data.width) || !Number.isInteger(data.height)) {
            onError({ code: "stream_unavailable", reason: "屏幕采集 helper 返回了无效的编码配置。" })
            return
          }
          onMessage({
            type: "config",
            config: {
              codec: "h264", width: data.width, height: data.height, fps: Number(data.fps) || 15,
              bitrateKbps: Number(data.bitrateKbps) || undefined, profileLevelId: data.profileLevelId,
              ...(Number.isFinite(data.sourceWidth) && { sourceWidth: Number(data.sourceWidth) }),
              ...(Number.isFinite(data.sourceHeight) && { sourceHeight: Number(data.sourceHeight) }),
              ...(Number.isFinite(data.pointPixelScale) && { pointPixelScale: Number(data.pointPixelScale) }),
            },
          })
        } else if (type === 2) {
          if (payload.length < 10) continue
          onMessage({
            type: "sample",
            ptsUs: payload.readBigUInt64BE(0),
            keyframe: (payload[8]! & 1) === 1,
            data: Buffer.from(payload.subarray(9)),
          })
        } else if (type === 3) {
          const data = JSON.parse(payload.toString("utf8"))
          if (!Array.isArray(data.parameterSets)) continue
          onMessage({
            type: "params",
            parameterSets: data.parameterSets.filter((value: unknown) => typeof value === "string")
              .map((value: string) => Buffer.from(value, "base64")),
          })
        }
      } catch (error) {
        onError({
          code: "stream_unavailable",
          reason: `无法解析屏幕采集输出：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }
  }
}

export function defaultCaptureFactory(binary: string): CaptureFactory {
  return (args, callbacks) => {
    const ffmpeg = process.platform === "win32" ? Bun.which(ffmpegPath()) : undefined
    if (ffmpeg === null)
      throw new DesktopError("stream_unavailable", "Windows 视频流需要带 libx264 的 ffmpeg，请放入插件 bin 目录或配置 FFMPEG_PATH、PATH。")
    const child = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      ...(ffmpeg && { env: { ...process.env, FFMPEG_PATH: ffmpeg } }),
    })
    let stderr = ""
    let ended = false
    let failed = false
    const finish = (info: CaptureExit) => {
      if (ended) return
      ended = true
      callbacks.onExit(info)
    }
    const parser = createCaptureParser(
      message => { if (!failed) callbacks.onMessage(message) },
      error => {
        if (failed) return
        failed = true
        callbacks.onError(error)
      },
    )
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!failed) {
        try {
          parser(chunk)
        } catch (error) {
          failed = true
          callbacks.onError({ code: "stream_unavailable", reason: error instanceof Error ? error.message : String(error) })
        }
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000)
    })
    child.stdin?.on("error", () => {})
    child.on("error", error => {
      finish({ code: null, signal: null, stderr: `${error.message}${stderr ? `\n${stderr}` : ""}` })
    })
    child.on("exit", (code, signal) => finish({ code, signal, stderr }))
    return {
      requestKeyframe() {
        if (ended) return
        try { child.stdin?.write("key\n") } catch { /* helper已退出 */ }
      },
      setBitrate(kbps: number) {
        if (ended) return
        try { child.stdin?.write(`bitrate ${Math.max(200, Math.min(12_000, Math.round(kbps)))}\n`) } catch { /* helper已退出 */ }
      },
      stop() {
        if (ended) return
        try {
          child.stdin?.write("quit\n")
          child.stdin?.end()
        } catch { /* helper已退出 */ }
        try { child.kill("SIGTERM") } catch { /* helper已退出 */ }
      },
    }
  }
}

function tokenMatches(req: Request, url: URL, token: string) {
  const header = req.headers.get("authorization")
  const supplied = url.searchParams.get("token") ?? (header?.startsWith("Bearer ") ? header.slice(7) : null)
  if (!supplied) return false
  const a = Buffer.from(supplied)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

function errorDetails(error: unknown) {
  if (error instanceof DesktopError) return { code: error.code, reason: error.message }
  if (error instanceof Error) return { code: "stream_error", reason: error.message }
  return { code: "stream_error", reason: String(error) }
}

export class StreamManager {
  private readonly binary: string
  private readonly activity?: Activity
  private readonly captureFactory: CaptureFactory
  private readonly verifyIntervalMs: number
  private readonly startTimeoutMs: number
  private readonly records = new Map<string, StreamRecord>()

  constructor(options: StreamManagerOptions = {}) {
    this.binary = options.binary ?? defaultBinary
    this.activity = options.activity
    this.captureFactory = options.captureFactory ?? defaultCaptureFactory(this.binary)
    this.verifyIntervalMs = options.verifyIntervalMs ?? 2000
    this.startTimeoutMs = options.startTimeoutMs ?? 8000
  }

  async start(input: StartStreamInput): Promise<StreamPublic> {
    for (const existing of this.activeForSession(input.sessionID)) {
      await this.finish(existing, "stopped", "已被同一会话的新视频流替换。")
    }
    this.prune(input.sessionID)
    const id = `stream-${randomUUID()}`
    const token = randomBytes(24).toString("base64url")
    const options = {
      fps: input.fps ?? DEFAULTS.fps,
      maxWidth: input.maxWidth ?? DEFAULTS.maxWidth,
      maxHeight: input.maxHeight ?? DEFAULTS.maxHeight,
      bitrateKbps: input.bitrateKbps ?? DEFAULTS.bitrateKbps,
    }
    const record: StreamRecord = {
      id, sessionID: input.sessionID, source: input.source, options, token,
      windowImage: input.source.kind === "window" ? input.source.windowImage : undefined,
      adaptiveBitrate: Boolean(input.adaptiveBitrate), maxBitrateKbps: options.bitrateKbps,
      phase: "starting", createdAt: new Date().toISOString(), port: 0,
      stats: {
        framesCaptured: 0, framesSent: 0, bytesSent: 0, keyframes: 0, rtpPackets: 0,
        droppedBeforeConnection: 0, droppedBeforeKeyframe: 0,
      },
      terminal: false, cleaning: false,
    }
    this.records.set(id, record)
    const ready = new Promise<CaptureConfig>((resolve, reject) => {
      record.resolveReady = resolve
      record.rejectReady = reject
    })
    void ready.catch(() => {})
    try {
      await this.activity?.hold(id, input.source.kind === "display" ? "foreground" : "background")
      if (record.terminal) throw new DesktopError("stream_unavailable", "视频流在启动期间已停止。")
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, srv) => {
          const url = new URL(request.url)
          if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 })
          if (!tokenMatches(request, url, token)) {
            return Response.json({ code: "forbidden", reason: "无效的访问令牌。" }, { status: 403 })
          }
          if (url.pathname === "/signal") {
            if (srv.upgrade(request)) return
            return new Response("需要 WebSocket 升级。", { status: 400 })
          }
          if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/preview")) {
            return new Response(PREVIEW_HTML, {
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            })
          }
          if (url.pathname === "/healthz") return new Response("ok")
          return new Response("Not found", { status: 404 })
        },
        websocket: {
          open: ws => { void this.attachPeer(record, ws) },
          message: (ws, raw) => { this.handleMessage(record, ws, raw) },
          close: ws => { this.detachPeer(record, ws) },
        },
      })
      record.server = server as unknown as StreamRecord["server"]
      record.port = server.port ?? 0
      const args = input.source.kind === "window"
        ? [
            "stream-window", String(input.source.target.pid), String(input.source.target.windowId),
            String(options.fps), String(options.maxWidth), String(options.maxHeight), String(options.bitrateKbps),
          ]
        : [
            "stream-display", "primary",
            String(options.fps), String(options.maxWidth), String(options.maxHeight), String(options.bitrateKbps),
          ]
      try {
        record.capture = this.captureFactory(args, {
          onMessage: message => this.onCaptureMessage(record, message),
          onError: error => this.onCaptureError(record, error),
          onExit: exit => this.onCaptureExit(record, exit),
        })
      } catch (error) {
        record.rejectReady?.(error instanceof DesktopError ? error : new DesktopError(
          "helper_failed",
          `无法启动屏幕采集 helper：${error instanceof Error ? error.message : String(error)}`,
        ))
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DesktopError("timeout", "视频流启动超时，未收到采集配置。")), this.startTimeoutMs)
      })
      try {
        await Promise.race([ready, timeout])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (record.terminal) throw new DesktopError("stream_unavailable", "视频流在启动期间已停止。")
      record.phase = "waiting"
      this.startVerification(record)
      return this.publicRecord(record)
    } catch (error) {
      const details = errorDetails(error)
      const failure = error instanceof DesktopError ? error : new DesktopError(details.code, details.reason)
      await this.finish(record, "failed", failure.message, { code: failure.code, reason: failure.message })
      this.records.delete(id)
      throw failure
    }
  }

  /** 当前会话里绑定到指定窗口的最新活跃视频流，供 video-frame 像素操作换算坐标。 */
  activeWindowStream(sessionID: string, target: { pid: number; windowId: string }) {
    const record = [...this.records.values()].find(item =>
      item.sessionID === sessionID && !item.terminal && item.source.kind === "window" &&
      item.source.target.pid === target.pid && item.source.target.windowId === target.windowId)
    if (!record) return
    return {
      streamId: record.id, phase: record.phase, width: record.width, height: record.height,
      connected: Boolean(record.peer?.connected), framesSent: record.stats.framesSent,
      coordinateSpace: this.coordinateSpace(record),
    }
  }

  async status(sessionID: string, streamId?: string): Promise<{ streams: StreamPublic[] }> {
    if (streamId) {
      const record = this.records.get(streamId)
      if (!record || record.sessionID !== sessionID)
        throw new DesktopError("stream_not_found", "找不到该视频流，可能已停止或不属于当前会话。")
      return { streams: [this.publicRecord(record)] }
    }
    return {
      streams: [...this.records.values()].filter(record => record.sessionID === sessionID).map(record => this.publicRecord(record)),
    }
  }

  async stop(sessionID: string, streamId?: string): Promise<{ streams: StreamPublic[] }> {
    if (streamId) {
      const record = this.records.get(streamId)
      if (!record || record.sessionID !== sessionID)
        throw new DesktopError("stream_not_found", "找不到该视频流，可能已停止或不属于当前会话。")
      if (record.terminal) return { streams: [] }
      return { streams: [await this.finish(record, "stopped", "用户请求停止视频流。")] }
    }
    const stopped: StreamPublic[] = []
    for (const record of this.activeForSession(sessionID)) {
      stopped.push(await this.finish(record, "stopped", "用户请求停止视频流。"))
    }
    return { streams: stopped }
  }

  async endSession(sessionID: string, reason = "会话已结束。") {
    const records = [...this.records.values()].filter(record => record.sessionID === sessionID)
    for (const record of records) {
      if (!record.terminal) await this.finish(record, "stopped", reason)
      this.records.delete(record.id)
    }
  }

  async dispose() {
    for (const record of this.records.values()) {
      if (!record.terminal) await this.finish(record, "stopped", "插件已卸载。")
    }
    this.records.clear()
  }

  private activeForSession(sessionID: string) {
    return [...this.records.values()].filter(record => record.sessionID === sessionID && !record.terminal)
  }

  private prune(sessionID: string) {
    const records = [...this.records.values()].filter(record => record.sessionID === sessionID)
    if (records.length <= 10) return
    const removable = records.filter(record => record.terminal).slice(0, records.length - 10)
    for (const record of removable) this.records.delete(record.id)
  }

  private startVerification(record: StreamRecord) {
    const source = record.source
    if (source.kind !== "window" || !source.verify || this.verifyIntervalMs <= 0) return
    record.verifyAbort = new AbortController()
    let busy = false
    record.verifyTimer = setInterval(() => {
      if (busy || record.terminal) return
      busy = true
      const signal = AbortSignal.any([record.verifyAbort!.signal, AbortSignal.timeout(5000)])
      source.verify!(signal).catch(error => {
        if (record.terminal) return
        const details = errorDetails(error)
        void this.finish(record, "failed", details.reason, details)
      }).finally(() => { busy = false })
    }, this.verifyIntervalMs)
    record.verifyTimer.unref?.()
  }

  private onCaptureMessage(record: StreamRecord, message: CaptureMessage) {
    if (record.terminal) return
    if (message.type === "config") {
      record.width = message.config.width
      record.height = message.config.height
      record.profileLevelId = message.config.profileLevelId
      record.resolveReady?.(message.config)
      record.resolveReady = undefined
      record.rejectReady = undefined
      return
    }
    if (message.type === "params") {
      record.params = message.parameterSets
      if (record.peer) {
        record.peer.packetizer = undefined
        this.ensurePacketizer(record, record.peer)
        if (record.peer.connected) this.requestKeyframe(record)
      }
      return
    }
    record.stats.framesCaptured++
    if (record.basePtsUs === undefined) record.basePtsUs = message.ptsUs
    const peer = record.peer
    if (!peer || !peer.connected) {
      record.stats.droppedBeforeConnection++
      return
    }
    if (message.keyframe) peer.started = true
    else if (!peer.started) {
      record.stats.droppedBeforeKeyframe++
      return
    }
    if (!record.params) {
      record.stats.droppedBeforeKeyframe++
      return
    }
    this.ensurePacketizer(record, peer)
    if (!peer.packetizer) {
      record.stats.droppedBeforeKeyframe++
      return
    }
    const delta = message.ptsUs >= record.basePtsUs! ? message.ptsUs - record.basePtsUs! : 0n
    const timestamp = Number(((delta * 90n) / 1000n) & 0xffffffffn)
    try {
      const packets = peer.packetizer.packetize(message.data, timestamp, { isKeyframe: message.keyframe })
      let frameBytes = 0
      for (const packet of packets) {
        peer.track.writeRtp(packet)
        frameBytes += packet.serialize().length
      }
      record.stats.bytesSent += frameBytes
      record.stats.rtpPackets += packets.length
      record.stats.framesSent++
      if (message.keyframe) record.stats.keyframes++
      record.firstSentAt ??= Date.now()
      peer.frameSeq++
      this.sendControlMessage(peer, {
        type: "frame",
        seq: peer.frameSeq,
        keyframe: message.keyframe,
        ptsUs: message.ptsUs.toString(),
        bytes: frameBytes,
        packets: packets.length,
        width: record.width,
        height: record.height,
      })
    } catch (error) {
      record.error = { code: "stream_error", reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private onCaptureError(record: StreamRecord, error: CaptureError) {
    if (record.terminal || record.cleaning) return
    if (record.phase === "starting") {
      record.rejectReady?.(new DesktopError(error.code, error.reason))
      record.rejectReady = undefined
      record.resolveReady = undefined
      return
    }
    void this.finish(record, "failed", error.reason, error)
  }

  private onCaptureExit(record: StreamRecord, exit: CaptureExit) {
    if (record.terminal || record.cleaning) return
    if (record.phase === "starting") {
      const reason = exit.stderr.trim() || `屏幕采集 helper 已退出（code=${exit.code}, signal=${exit.signal}）。`
      record.rejectReady?.(new DesktopError("helper_failed", reason))
      record.rejectReady = undefined
      record.resolveReady = undefined
      return
    }
    const reason = exit.stderr.trim() || `屏幕采集 helper 已退出（code=${exit.code}, signal=${exit.signal}）。`
    void this.finish(record, "failed", reason, { code: "stream_ended", reason })
  }

  private async finish(record: StreamRecord, phase: StreamPhase, reason?: string, error?: CaptureError) {
    if (record.terminal) return this.publicRecord(record)
    record.terminal = true
    record.rejectReady?.(new DesktopError("stream_unavailable", reason ?? "视频流在启动期间已停止。"))
    record.cleaning = true
    record.phase = phase
    record.stoppedAt = new Date().toISOString()
    if (reason) record.stopReason = reason
    if (error) record.error = error
    if (record.verifyTimer) clearInterval(record.verifyTimer)
    record.verifyAbort?.abort()
    const peer = record.peer
    if (peer) await this.closePeer(record, peer, false)
    record.capture?.stop()
    record.capture = undefined
    if (record.server) {
      try { await record.server.stop(true) } catch { /* 服务器已关闭 */ }
      record.server = undefined
    }
    record.cleaning = false
    await this.activity?.end(record.id)
    return this.publicRecord(record)
  }

  private async attachPeer(record: StreamRecord, ws: ServerWebSocket<undefined>) {
    if (record.terminal) {
      this.sendJson(ws, { type: "error", code: "stream_stopped", reason: "视频流已停止。" })
      try { ws.close() } catch { /* 已关闭 */ }
      return
    }
    const previous = record.peer
    if (previous) await this.closePeer(record, previous, true)
    const codec = useH264()
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceInterfaceAddresses: { udp4: "127.0.0.1" },
      iceUseTcp: false,
      // Keep video and control on one transport. Closing the extra UDP socket during
      // negotiation on Windows/Bun 1.3 can break subsequent DTLS sends.
      bundlePolicy: "max-bundle",
      iceUseDefaultStunServer: false,
      iceGatheringCompletion: "standard",
      codecs: { video: [codec], audio: [] },
    })
    const track = new MediaStreamTrack({ kind: "video", codec })
    const sender = pc.addTrack(track, new MediaStream([track]))
    const control = pc.createDataChannel("control", { ordered: true })
    const peer: Peer = {
      ws, pc, track, sender, control, controlOpen: false, controlState: control.readyState,
      controlMessages: 0, frameSeq: 0,
      connected: false, started: false, offerSent: false,
      queuedCandidates: [], chain: Promise.resolve(), closed: false, connectionState: "new",
    }
    record.peer = peer
    pc.onIceCandidate.subscribe(candidate => {
      if (peer.closed) return
      const message = { type: "candidate", candidate: candidate ? candidate.toJSON() : null }
      if (!peer.offerSent) peer.queuedCandidates.push(message)
      else this.sendJson(ws, message)
    })
    pc.connectionStateChange.subscribe(state => this.onPeerState(record, peer, state))
    sender.onPictureLossIndication.subscribe(() => {
      if (record.peer === peer && peer.connected) this.requestKeyframe(record)
    })
    sender.onFullIntraRequest.subscribe(() => {
      if (record.peer === peer && peer.connected) this.requestKeyframe(record)
    })
    sender.onAvailableBitrate.subscribe(bps => this.onAvailableBitrate(record, peer, bps))
    control.stateChanged.subscribe(state => {
      peer.controlState = state
      peer.controlOpen = state === "open"
      if (state === "open") {
        this.sendControlMessage(peer, {
          type: "ready",
          streamId: record.id,
          codec: "h264",
          audio: false,
          source: record.source.kind === "window"
            ? { kind: "window", target: record.source.target, appName: record.source.appName }
            : { kind: "display", display: "primary" },
          width: record.width,
          height: record.height,
          ...(this.coordinateSpace(record) && { coordinateSpace: this.coordinateSpace(record) }),
          fps: record.options.fps,
          bitrateKbps: record.options.bitrateKbps,
          adaptiveBitrate: record.adaptiveBitrate,
        })
      }
    })
    control.onMessage.subscribe(raw => {
      peer.controlMessages++
      this.handleControlMessage(record, peer, raw)
    })
    try {
      const offer = await pc.createOffer()
      if (peer.closed || record.peer !== peer) return
      await pc.setLocalDescription(offer)
      if (peer.closed || record.peer !== peer) return
      const sdp = pc.localDescription?.sdp
      if (!sdp) throw new Error("未能生成本地 SDP offer。")
      this.sendJson(ws, { type: "offer", sdp })
      peer.offerSent = true
      for (const queued of peer.queuedCandidates) this.sendJson(ws, queued)
      peer.queuedCandidates = []
      this.ensurePacketizer(record, peer)
    } catch (error) {
      const details = errorDetails(error)
      this.sendJson(ws, { type: "error", code: "signaling_failed", reason: details.reason })
      await this.closePeer(record, peer, true)
    }
  }

  private handleMessage(record: StreamRecord, ws: ServerWebSocket<undefined>, raw: string | Buffer) {
    const peer = record.peer
    if (!peer || peer.ws !== ws) return
    peer.chain = peer.chain.then(async () => {
      if (peer.closed) return
      let message: Record<string, unknown>
      try {
        message = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"))
      } catch {
        return
      }
      if (message.type === "answer" && typeof message.sdp === "string") {
        await peer.pc.setRemoteDescription({ type: "answer", sdp: message.sdp })
      } else if (message.type === "candidate") {
        await peer.pc.addIceCandidate((message.candidate ?? null) as never)
      }
    }).catch(error => {
      const details = errorDetails(error)
      this.sendJson(ws, { type: "error", code: "signaling_failed", reason: details.reason })
    })
  }

  private detachPeer(record: StreamRecord, ws: ServerWebSocket<undefined>) {
    const peer = record.peer
    if (!peer || peer.ws !== ws) return
    void this.closePeer(record, peer, false)
  }

  private onPeerState(record: StreamRecord, peer: Peer, state: Peer["connectionState"]) {
    peer.connectionState = state
    if (record.peer !== peer || peer.closed) return
    if (state === "connected") {
      peer.connected = true
      peer.started = false
      record.phase = "connected"
      record.connectedAt ??= new Date().toISOString()
      this.ensurePacketizer(record, peer)
      this.requestKeyframe(record)
    } else if (state === "failed" || state === "closed" || state === "disconnected") {
      peer.connected = false
      if (!record.terminal && record.phase === "connected") record.phase = "waiting"
    }
  }

  private sendControlMessage(peer: Peer, message: unknown) {
    if (peer.closed || !peer.controlOpen) return
    try { peer.control.send(JSON.stringify(message)) } catch { /* DataChannel 已关闭 */ }
  }

  private handleControlMessage(record: StreamRecord, peer: Peer, raw: string | Buffer) {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"))
    } catch {
      this.sendControlMessage(peer, { type: "error", code: "invalid_message", reason: "控制消息必须是 JSON 对象。" })
      return
    }
    if (!message || typeof message !== "object") return
    if (message.type === "request_keyframe") {
      record.lastKeyframeRequest = undefined
      this.requestKeyframe(record)
      this.sendControlMessage(peer, { type: "keyframe_requested" })
    } else if (message.type === "set_bitrate") {
      const value = Number(message.bitrateKbps)
      if (!Number.isFinite(value)) {
        this.sendControlMessage(peer, { type: "error", code: "invalid_arguments", reason: "bitrateKbps 必须是数字。" })
        return
      }
      const bitrateKbps = Math.min(12_000, Math.max(200, Math.round(value)))
      record.adaptiveBitrate = false
      this.setBitrate(record, bitrateKbps)
      this.sendControlMessage(peer, { type: "bitrate", bitrateKbps, adaptiveBitrate: false })
    } else if (message.type === "ping") {
      this.sendControlMessage(peer, { type: "pong", id: message.id ?? null, serverTime: Date.now() })
    } else if (message.type === "get_stats") {
      this.sendControlMessage(peer, { type: "stats", status: this.publicRecord(record) })
    } else {
      this.sendControlMessage(peer, { type: "error", code: "unsupported_type", reason: `不支持的控制消息类型：${String(message.type)}` })
    }
  }

  private setBitrate(record: StreamRecord, bitrateKbps: number) {
    const clamped = Math.min(12_000, Math.max(200, Math.round(bitrateKbps)))
    record.options.bitrateKbps = clamped
    record.capture?.setBitrate?.(clamped)
  }

  private onAvailableBitrate(record: StreamRecord, peer: Peer, bps: number) {
    if (!record.adaptiveBitrate || record.terminal || peer.closed || record.peer !== peer || !Number.isFinite(bps)) return
    const now = Date.now()
    if (record.lastAdaptiveAt && now - record.lastAdaptiveAt < 1000) return
    const target = Math.min(record.maxBitrateKbps, Math.max(300, Math.round(bps / 1000)))
    const current = record.options.bitrateKbps
    if (target === current) return
    if (Math.abs(target - current) < Math.max(150, Math.round(current * 0.15))) return
    record.lastAdaptiveAt = now
    this.setBitrate(record, target)
  }

  private ensurePacketizer(record: StreamRecord, peer: Peer) {
    if (peer.packetizer || !record.params) return
    const ssrc = (peer.sender as unknown as { ssrc?: number }).ssrc ?? randomInt(1, 0x7fffffff)
    const payloadType = peer.track.codec?.payloadType ?? 96
    try {
      peer.packetizer = new H264Packetizer({
        payloadType, ssrc, parameterSets: record.params,
        // Helper 始终输出 4 字节长度前缀的 AVCC；长度 256–511 的前缀会被 auto 误判为 Annex B 起始码。
        naluLengthSize: 4, inputFormat: "length-prefixed",
      })
    } catch {
      peer.packetizer = undefined
    }
  }

  private requestKeyframe(record: StreamRecord) {
    const now = Date.now()
    if (record.lastKeyframeRequest && now - record.lastKeyframeRequest < 300) return
    record.lastKeyframeRequest = now
    record.capture?.requestKeyframe()
  }

  private async closePeer(record: StreamRecord, peer: Peer, closeSocket: boolean) {
    if (peer.closed) return
    peer.closed = true
    peer.connected = false
    peer.controlOpen = false
    peer.controlState = "closed"
    if (record.peer === peer) record.peer = undefined
    if (!record.terminal && record.phase === "connected") record.phase = "waiting"
    try { peer.track.stop() } catch { /* 已停止 */ }
    try { await peer.pc.close() } catch { /* 已关闭 */ }
    if (closeSocket) {
      try { peer.ws.close() } catch { /* 已关闭 */ }
    }
  }

  private sendJson(ws: ServerWebSocket<undefined>, message: unknown) {
    try { ws.send(JSON.stringify(message)) } catch { /* 连接已关闭 */ }
  }

  private publicRecord(record: StreamRecord): StreamPublic {
    const source: StreamPublic["source"] = record.source.kind === "window"
      ? { kind: "window", target: record.source.target, appName: record.source.appName }
      : { kind: "display", display: "primary" }
    const base = `127.0.0.1:${record.port}`
    const token = encodeURIComponent(record.token)
    return {
      streamId: record.id,
      phase: record.phase,
      source,
      codec: "h264",
      audio: false,
      width: record.width,
      height: record.height,
      ...(this.coordinateSpace(record) && { coordinateSpace: this.coordinateSpace(record) }),
      fps: record.options.fps,
      bitrateKbps: record.options.bitrateKbps,
      adaptiveBitrate: record.adaptiveBitrate,
      signalingUrl: `ws://${base}/signal?token=${token}`,
      previewUrl: `http://${base}/?token=${token}`,
      token: record.token,
      createdAt: record.createdAt,
      connectedAt: record.connectedAt,
      stoppedAt: record.stoppedAt,
      stopReason: record.stopReason,
      error: record.error,
      peer: {
        connectionState: record.peer?.connectionState ?? "none",
        connected: record.peer?.connected ?? false,
        controlState: record.peer?.controlState ?? "none",
      },
      throughput: this.throughput(record),
      stats: { ...record.stats },
    }
  }

  private coordinateSpace(record: StreamRecord): StreamCoordinateSpace | undefined {
    if (!record.width || !record.height || !record.windowImage) return
    return {
      frame: "video-frame", width: record.width, height: record.height,
      windowImage: { ...record.windowImage },
      scale: { x: record.windowImage.width / record.width, y: record.windowImage.height / record.height },
    }
  }

  private throughput(record: StreamRecord) {
    if (!record.firstSentAt) return { sentFps: 0, sentKbps: 0 }
    const end = record.stoppedAt ? Date.parse(record.stoppedAt) : Date.now()
    const seconds = Math.max(0.001, (end - record.firstSentAt) / 1000)
    return {
      sentFps: Math.round((record.stats.framesSent / seconds) * 100) / 100,
      sentKbps: Math.round((record.stats.bytesSent * 8) / seconds / 1000),
    }
  }
}
