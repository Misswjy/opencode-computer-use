import { randomUUID } from "node:crypto"
import {
  H264RtpPayload, RTCPeerConnection, useH264,
  type RTCIceServer, type RtpPacket,
} from "werift"

export type StreamClientState = "connecting" | "connected" | "disconnected" | "failed" | "closed"

export type StreamReadyInfo = {
  type: "ready"
  streamId?: string
  codec?: string
  audio?: boolean
  source?: unknown
  width?: number
  height?: number
  fps?: number
  bitrateKbps?: number
  adaptiveBitrate?: boolean
  [key: string]: unknown
}

export type StreamFrameMeta = {
  type: "frame"
  seq: number
  keyframe: boolean
  ptsUs?: string
  bytes?: number
  packets?: number
  width?: number
  height?: number
  [key: string]: unknown
}

export type StreamControlMessage = {
  type: string
  [key: string]: unknown
}

export type ReceivedFrame = {
  /** 接收端按访问单元递增的序号，通常与 control 通道 frame.seq 一致。 */
  seq: number
  keyframe: boolean
  rtpTimestamp: number
  receivedAt: string
  bytes: number
  packets: number
  /** Annex B 访问单元（带 00 00 00 01 起始码），可直接写入 .h264 或交给解码器。 */
  data: Buffer
  /** 同一序号的控制通道帧元数据，若已先到达。 */
  meta?: StreamFrameMeta
}

export type StreamClientOptions = {
  /** 信令 WebSocket 地址或预览页 http(s) 地址。 */
  url: string
  /** 预览页 token；url 已带 token 时可省略。 */
  token?: string
  iceServers?: RTCIceServer[]
  connectTimeoutMs?: number
  onFrame?: (frame: ReceivedFrame) => void
  onFrameMeta?: (meta: StreamFrameMeta) => void
  onControl?: (message: StreamControlMessage) => void
  onState?: (state: StreamClientState) => void
  onError?: (error: Error) => void
}

type Listener = (value: never) => void
type DataChannel = ReturnType<RTCPeerConnection["createDataChannel"]>

/** 把预览页地址或信令地址规范化为带 token 的 WebSocket 地址。 */
export function resolveSignalingUrl(input: string, token?: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error("无效的视频流地址。")
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    const supplied = token ?? url.searchParams.get("token") ?? undefined
    if (!supplied) throw new Error("缺少视频流访问令牌。")
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.pathname = "/signal"
    url.search = ""
    url.searchParams.set("token", supplied)
    return url.toString()
  }
  if (url.protocol === "ws:" || url.protocol === "wss:") {
    if (token && !url.searchParams.has("token")) url.searchParams.set("token", token)
    return url.toString()
  }
  throw new Error("仅支持 http(s) 预览地址或 ws(s) 信令地址。")
}

export class StreamClient {
  readonly signalingUrl: string
  readyInfo?: StreamReadyInfo
  lastStatus?: Record<string, unknown>
  latestFrame?: ReceivedFrame
  state: StreamClientState = "connecting"
  controlOpen = false
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly pendingMeta = new Map<number, StreamFrameMeta>()
  private readonly pings = new Map<string, {
    resolve: (value: { id: string; serverTime: number; rttMs: number }) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    sentAt: number
  }>()
  private closed = false
  private fragment: Buffer | undefined
  private accessUnit: Buffer[] = []
  private accessUnitKeyframe = false
  private accessUnitPackets = 0
  private accessUnitTimestamp = 0
  private frameSeq = 0
  private control?: DataChannel
  private resolveConnect?: () => void
  private rejectConnect?: (error: Error) => void
  private connectTimer?: ReturnType<typeof setTimeout>
  private connectReady = false

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly ws: WebSocket,
    private readonly options: StreamClientOptions,
    signalingUrl: string,
  ) {
    this.signalingUrl = signalingUrl
    if (options.onFrame) this.on("frame", options.onFrame)
    if (options.onFrameMeta) this.on("frameMeta", options.onFrameMeta)
    if (options.onControl) this.on("control", options.onControl)
    if (options.onState) this.on("state", options.onState)
    if (options.onError) this.on("error", options.onError)
  }

  on(event: "frame", listener: (frame: ReceivedFrame) => void): () => void
  on(event: "frameMeta", listener: (meta: StreamFrameMeta) => void): () => void
  on(event: "control", listener: (message: StreamControlMessage) => void): () => void
  on(event: "state", listener: (state: StreamClientState) => void): () => void
  on(event: "error", listener: (error: Error) => void): () => void
  on(event: string, listener: (value: unknown) => void): () => void
  on(event: string, listener: (value: never) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    const registered = listener as Listener
    set.add(registered)
    return () => { set?.delete(registered) }
  }

  requestKeyframe(): boolean {
    return this.sendControl({ type: "request_keyframe" })
  }

  setBitrate(bitrateKbps: number): boolean {
    if (!Number.isFinite(bitrateKbps)) return false
    const clamped = Math.min(12_000, Math.max(200, Math.round(bitrateKbps)))
    return this.sendControl({ type: "set_bitrate", bitrateKbps: clamped })
  }

  getStats(): boolean {
    return this.sendControl({ type: "get_stats" })
  }

  ping(timeoutMs = 2000): Promise<{ id: string; serverTime: number; rttMs: number }> {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.controlOpen) {
        reject(new Error("控制通道尚未打开。"))
        return
      }
      const id = `ping-${randomUUID()}`
      const sentAt = Date.now()
      const timer = setTimeout(() => {
        this.pings.delete(id)
        reject(new Error("控制通道 ping 超时。"))
      }, timeoutMs)
      this.pings.set(id, { resolve, reject, timer, sentAt })
      if (!this.sendControl({ type: "ping", id })) {
        clearTimeout(timer)
        this.pings.delete(id)
        reject(new Error("无法发送控制消息。"))
      }
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.connectReady = false
    this.controlOpen = false
    if (this.connectTimer) clearTimeout(this.connectTimer)
    for (const [id, pending] of this.pings) {
      clearTimeout(pending.timer)
      pending.reject(new Error("视频流客户端已关闭。"))
      this.pings.delete(id)
    }
    this.setState("closed")
    try { this.control?.close() } catch { /* 通道已关闭 */ }
    try { await this.pc.close() } catch { /* 对端已关闭 */ }
    try { this.ws.close() } catch { /* 信令已关闭 */ }
  }

  private setState(state: StreamClientState) {
    if (this.state === state) return
    this.state = state
    this.emit("state", state)
  }

  private emit(event: string, value: unknown) {
    for (const listener of this.listeners.get(event) ?? []) {
      try { listener(value as never) } catch { /* 消费者回调错误不影响接收 */ }
    }
  }

  private emitError(error: Error) {
    this.emit("error", error)
  }

  private sendControl(message: Record<string, unknown>): boolean {
    if (this.closed || !this.controlOpen || !this.control || this.control.readyState !== "open") return false
    try {
      this.control.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  private handleRtp(packet: RtpPacket) {
    if (this.closed || packet.payload.length === 0) return
    let parsed: H264RtpPayload
    try {
      parsed = H264RtpPayload.deSerialize(packet.payload, this.fragment)
    } catch (error) {
      this.emitError(new Error(`无法解析 H.264 RTP 包：${error instanceof Error ? error.message : String(error)}`))
      this.fragment = undefined
      return
    }
    this.fragment = parsed.fragment
    if (this.accessUnitPackets === 0) this.accessUnitTimestamp = packet.header.timestamp
    this.accessUnitPackets++
    if (parsed.isKeyframe) this.accessUnitKeyframe = true
    if (parsed.payload && parsed.payload.length > 0) this.accessUnit.push(parsed.payload)
    if (!packet.header.marker) return
    if (this.accessUnit.length > 0) {
      const data = Buffer.concat(this.accessUnit)
      this.frameSeq++
      const meta = this.pendingMeta.get(this.frameSeq)
      if (meta) this.pendingMeta.delete(this.frameSeq)
      const frame: ReceivedFrame = {
        seq: this.frameSeq,
        keyframe: this.accessUnitKeyframe || Boolean(meta?.keyframe),
        rtpTimestamp: this.accessUnitTimestamp,
        receivedAt: new Date().toISOString(),
        bytes: data.length,
        packets: this.accessUnitPackets,
        data,
        ...(meta && { meta }),
      }
      this.latestFrame = frame
      this.emit("frame", frame)
    }
    this.accessUnit = []
    this.accessUnitKeyframe = false
    this.accessUnitPackets = 0
    this.fragment = undefined
  }

  private handleControl(raw: string | Buffer) {
    let message: StreamControlMessage
    try {
      const parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"))
      if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return
      message = parsed as StreamControlMessage
    } catch {
      this.emitError(new Error("控制通道返回了无法解析的消息。"))
      return
    }
    this.emit("control", message)
    if (message.type === "ready") {
      this.readyInfo = message as StreamReadyInfo
      this.connectReady = true
      this.resolveConnect?.()
    } else if (message.type === "frame" && typeof message.seq === "number") {
      const meta = message as StreamFrameMeta
      this.pendingMeta.set(meta.seq, meta)
      if (this.pendingMeta.size > 120) {
        const oldest = this.pendingMeta.keys().next().value
        if (oldest !== undefined) this.pendingMeta.delete(oldest)
      }
      this.emit("frameMeta", meta)
    } else if (message.type === "stats" && message.status && typeof message.status === "object") {
      this.lastStatus = message.status as Record<string, unknown>
    } else if (message.type === "pong") {
      const id = typeof message.id === "string" ? message.id : ""
      const pending = this.pings.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        this.pings.delete(id)
        pending.resolve({
          id,
          serverTime: Number(message.serverTime) || 0,
          rttMs: Math.max(0, Date.now() - pending.sentAt),
        })
      }
    } else if (message.type === "error") {
      this.emitError(new Error(typeof message.reason === "string" ? message.reason : String(message.code ?? "控制错误")))
    }
  }

  private attachControl(channel: DataChannel) {
    if (this.closed || channel.label !== "control") return
    this.control = channel
    channel.onMessage.subscribe(raw => this.handleControl(raw))
    channel.stateChanged.subscribe(state => {
      this.controlOpen = state === "open"
      if (state === "open" && this.pc.connectionState === "connected" && this.state !== "connected") {
        this.setState("connected")
      }
    })
    if (channel.readyState === "open") {
      this.controlOpen = true
      this.resolveConnect?.()
    }
  }

  wireConnect() {
    this.pc.onTrack.subscribe(track => {
      track.onReceiveRtp.subscribe(packet => this.handleRtp(packet))
    })
    this.pc.onDataChannel.subscribe(channel => this.attachControl(channel))
    this.pc.onIceCandidate.subscribe(candidate => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) return
      this.ws.send(JSON.stringify({ type: "candidate", candidate: candidate ? candidate.toJSON() : null }))
    })
    this.pc.connectionStateChange.subscribe(state => {
      if (this.closed) return
      if (state === "connected") {
        if (this.controlOpen) this.setState("connected")
        else if (this.state === "connecting") this.setState("connected")
      } else if (state === "disconnected") {
        this.setState("disconnected")
      } else if (state === "failed") {
        this.setState("failed")
        this.emitError(new Error("WebRTC 连接失败。"))
        this.rejectConnect?.(new Error("WebRTC 连接失败。"))
      } else if (state === "closed") {
        if (!this.closed) this.setState("closed")
      }
    })
    this.ws.onerror = () => {
      if (this.closed) return
      this.emitError(new Error("信令 WebSocket 连接出错。"))
    }
    this.ws.onclose = () => {
      if (this.closed) return
      if (!this.connectReady) this.rejectConnect?.(new Error("信令连接在建立前已关闭。"))
      if (this.state === "connected" || this.state === "connecting") this.setState("disconnected")
    }
    this.ws.onmessage = event => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      this.signalingChain = this.signalingChain.then(() => this.handleSignaling(raw)).catch(error => {
        const failure = error instanceof Error ? error : new Error(String(error))
        this.emitError(failure)
        if (!this.connectReady) this.rejectConnect?.(failure)
      })
    }
    this.pc.connectionStateChange.subscribe(() => {
      this.maybeResolveConnect()
    })
  }

  private signalingChain: Promise<void> = Promise.resolve()
  private pendingCandidates: unknown[] = []

  private async handleSignaling(raw: string) {
    if (this.closed) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(raw)
    } catch {
      throw new Error("信令服务返回了无法解析的消息。")
    }
    if (message.type === "offer" && typeof message.sdp === "string") {
      await this.pc.setRemoteDescription({ type: "offer", sdp: message.sdp })
      for (const candidate of this.pendingCandidates) {
        await this.pc.addIceCandidate(candidate as never).catch(() => {})
      }
      this.pendingCandidates = []
      const answer = await this.pc.createAnswer()
      await this.pc.setLocalDescription(answer)
      const sdp = this.pc.localDescription?.sdp
      if (!sdp) throw new Error("未能生成本地 SDP answer。")
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "answer", sdp }))
    } else if (message.type === "candidate") {
      const candidate = (message.candidate ?? null) as never
      if (this.pc.remoteDescription) await this.pc.addIceCandidate(candidate).catch(() => {})
      else this.pendingCandidates.push(candidate)
    } else if (message.type === "error") {
      throw new Error(typeof message.reason === "string" ? message.reason : String(message.code ?? "信令错误"))
    }
  }

  private maybeResolveConnect() {
    if (this.connectReady && this.pc.connectionState === "connected") this.resolveConnect?.()
  }

  async waitForConnect(timeoutMs: number, resolve: () => void, reject: (error: Error) => void) {
    this.resolveConnect = () => {
      if (this.connectReady && this.pc.connectionState === "connected") {
        this.connectTimer && clearTimeout(this.connectTimer)
        this.setState("connected")
        resolve()
      }
    }
    this.rejectConnect = error => {
      this.connectTimer && clearTimeout(this.connectTimer)
      reject(error)
    }
    this.connectTimer = setTimeout(() => {
      reject(new Error("连接视频流超时。"))
    }, timeoutMs)
    if (this.connectReady && this.pc.connectionState === "connected") this.resolveConnect()
  }
}

export async function connectStream(options: StreamClientOptions): Promise<StreamClient> {
  const signalingUrl = resolveSignalingUrl(options.url, options.token)
  const codec = useH264()
  const pc = new RTCPeerConnection({
    iceServers: options.iceServers ?? [],
    ...(new URL(signalingUrl).hostname === "127.0.0.1" && {
      iceInterfaceAddresses: { udp4: "127.0.0.1" }, iceUseTcp: false, bundlePolicy: "max-bundle" as const,
    }),
    iceUseDefaultStunServer: false,
    iceGatheringCompletion: "standard",
    codecs: { video: [codec], audio: [] },
  })
  const ws = new WebSocket(signalingUrl)
  const client = new StreamClient(pc, ws, options, signalingUrl)
  client.wireConnect()
  const timeoutMs = options.connectTimeoutMs ?? 8000
  const connected = new Promise<void>((resolve, reject) => {
    void client.waitForConnect(timeoutMs, resolve, reject)
  })
  try {
    await connected
    return client
  } catch (error) {
    await client.close()
    throw error
  }
}
