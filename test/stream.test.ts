import { expect, mock, test } from "bun:test"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import type { SessionOutput, StartSessionOutput } from "@trycua/cua-driver"
import { RTCPeerConnection, useH264 } from "werift"
import { Activity } from "../src/activity"
import { createDesktop } from "../src/desktop"
import { DesktopDriver } from "../src/driver"
import { DesktopError } from "../src/errors"
import type { App } from "../src/helper"
import {
  createCaptureParser, StreamManager,
  type CaptureCallbacks, type CaptureConfig, type CaptureFactory,
} from "../src/stream"

type FakeCapture = {
  args: string[]
  callbacks: CaptureCallbacks
  keyframeRequests: number
  bitrates: number[]
  stopped: boolean
  emitConfig(config?: CaptureConfig): void
  emitParams(parameterSets?: Buffer[]): void
  emitSample(ptsUs: number, keyframe: boolean): void
  emitError(code: string, reason: string): void
  emitExit(exit?: { code: number | null; signal: NodeJS.Signals | null; stderr: string }): void
}

const DEFAULT_CONFIG: CaptureConfig = {
  codec: "h264", width: 640, height: 360, fps: 15, bitrateKbps: 2500, profileLevelId: "42e01f",
}
const DEFAULT_PARAMS = [Buffer.from([0x67, 0x42, 0xe0, 0x1f, 0xaa]), Buffer.from([0x68, 0xce, 0x3c, 0x80])]
const KEYFRAME = Buffer.from([0, 0, 0, 4, 0x65, 0x11, 0x22, 0x33])
const DELTA = Buffer.from([0, 0, 0, 3, 0x41, 0x11, 0x22])

function fakeCaptureFactory(options: { autoConfig?: boolean; config?: CaptureConfig } = {}) {
  const captures: FakeCapture[] = []
  const capture: CaptureFactory = (args, callbacks) => {
    const entry: FakeCapture = {
      args, callbacks, keyframeRequests: 0, bitrates: [], stopped: false,
      emitConfig(config = options.config ?? DEFAULT_CONFIG) { callbacks.onMessage({ type: "config", config }) },
      emitParams(parameterSets = DEFAULT_PARAMS) { callbacks.onMessage({ type: "params", parameterSets }) },
      emitSample(ptsUs, keyframe) {
        callbacks.onMessage({ type: "sample", ptsUs: BigInt(ptsUs), keyframe, data: keyframe ? KEYFRAME : DELTA })
      },
      emitError(code, reason) { callbacks.onError({ code, reason }) },
      emitExit(exit = { code: 1, signal: null, stderr: "" }) { callbacks.onExit(exit) },
    }
    captures.push(entry)
    if (options.autoConfig !== false) entry.emitConfig()
    return {
      requestKeyframe() { entry.keyframeRequests++ },
      setBitrate(kbps) { entry.bitrates.push(kbps) },
      stop() { entry.stopped = true },
    }
  }
  return { captures, capture }
}

function binaryFrame(type: number, payload: Buffer) {
  const header = Buffer.alloc(5)
  header.writeUInt32BE(payload.length + 1, 0)
  header[4] = type
  return Buffer.concat([header, payload])
}

async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeout = 5000,
): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error("等待条件超时")
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test("capture parser handles split binary messages and startup error JSON", () => {
  const messages: unknown[] = []
  const errors: unknown[] = []
  const parser = createCaptureParser(
    message => messages.push(message),
    error => errors.push(error),
  )
  const config = binaryFrame(1, Buffer.from(JSON.stringify(DEFAULT_CONFIG)))
  const params = binaryFrame(3, Buffer.from(JSON.stringify({
    parameterSets: DEFAULT_PARAMS.map(value => value.toString("base64")),
  })))
  const samplePayload = Buffer.alloc(9 + KEYFRAME.length)
  samplePayload.writeBigUInt64BE(123456n, 0)
  samplePayload[8] = 1
  KEYFRAME.copy(samplePayload, 9)
  const sample = binaryFrame(2, samplePayload)
  const stream = Buffer.concat([config, params, sample])
  for (let index = 0; index < stream.length; index += 3) parser(stream.subarray(index, index + 3))
  expect(messages).toEqual([
    { type: "config", config: DEFAULT_CONFIG },
    { type: "params", parameterSets: DEFAULT_PARAMS },
    { type: "sample", ptsUs: 123456n, keyframe: true, data: KEYFRAME },
  ])
  expect(errors).toEqual([])

  const errorMessages: unknown[] = []
  const errorParser = createCaptureParser(
    message => errorMessages.push(message),
    error => errorMessages.push(error),
  )
  for (const chunk of ['{"code":"window_not_visible",', '"reason":"窗口已关闭"}\n'])
    errorParser(Buffer.from(chunk))
  expect(errorMessages).toEqual([{ code: "window_not_visible", reason: "窗口已关闭" }])
})

test("display stream publishes H264 over WebRTC without audio and enforces token", async () => {
  const { captures, capture } = fakeCaptureFactory()
  const manager = new StreamManager({ captureFactory: capture, verifyIntervalMs: 0 })
  try {
    const started = await manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" }, maxWidth: 640, maxHeight: 360,
    })
    expect(started).toMatchObject({
      phase: "waiting", codec: "h264", audio: false, adaptiveBitrate: false,
      width: 640, height: 360, fps: 15, bitrateKbps: 2500,
      throughput: { sentFps: 0, sentKbps: 0 },
      source: { kind: "display", display: "primary" },
    })
    expect(captures[0].args).toEqual(["stream-display", "primary", "15", "640", "360", "2500"])
    expect(started.signalingUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/signal\?token=/)

    const page = await fetch(started.previewUrl)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("<video")
    const base = started.previewUrl.replace(/\?.*/, "")
    expect((await fetch(base)).status).toBe(403)
    expect((await fetch(`${base}?token=wrong`)).status).toBe(403)

    const client = new RTCPeerConnection({
      iceServers: [], iceUseDefaultStunServer: false, iceGatheringCompletion: "standard",
      iceInterfaceAddresses: { udp4: "127.0.0.1" }, iceUseTcp: false,
      codecs: { video: [useH264()], audio: [] },
    })
    let packets = 0
    const payloadTypes = new Set<number>()
    const controlMessages: Record<string, unknown>[] = []
    let remoteControl: { send(data: string): void; readyState: string } | undefined
    let controlResolved = false
    const controlOpen = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("DataChannel 打开超时")), 5000)
      const check = () => {
        if (controlResolved) return
        controlResolved = true
        clearTimeout(timer)
        resolve()
      }
      client.onDataChannel.subscribe(channel => {
        remoteControl = channel
        channel.onMessage.subscribe(raw => controlMessages.push(JSON.parse(String(raw))))
        channel.stateChanged.subscribe(state => { if (state === "open") check() })
        if (channel.readyState === "open") check()
      })
    })
    client.onTrack.subscribe(track => {
      track.onReceiveRtp.subscribe(packet => {
        packets++
        payloadTypes.add(packet.header.payloadType)
      })
    })
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebRTC 连接超时")), 5000)
      client.connectionStateChange.subscribe(state => {
        if (state === "connected") { clearTimeout(timer); resolve() }
      })
    })
    const ws = new WebSocket(started.signalingUrl)
    const pending: unknown[] = []
    let offerSdp = ""
    let chain = Promise.resolve()
    ws.onmessage = event => {
      chain = chain.then(async () => {
        const message = JSON.parse(String(event.data))
        if (message.type === "offer") {
          offerSdp = message.sdp
          await client.setRemoteDescription({ type: "offer", sdp: message.sdp })
          for (const candidate of pending) await client.addIceCandidate(candidate as never).catch(() => {})
          pending.length = 0
          const answer = await client.createAnswer()
          await client.setLocalDescription(answer)
          ws.send(JSON.stringify({ type: "answer", sdp: answer.sdp }))
        } else if (message.type === "candidate") {
          if (client.remoteDescription) await client.addIceCandidate(message.candidate).catch(() => {})
          else pending.push(message.candidate)
        }
      })
    }
    client.onIceCandidate.subscribe(candidate => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "candidate", candidate: candidate ? candidate.toJSON() : null }))
      }
    })
    await waitFor(() => offerSdp)
    expect(offerSdp).toMatch(/m=video/)
    expect(offerSdp).not.toMatch(/m=audio/)
    await connected
    await controlOpen
    expect(captures[0].keyframeRequests).toBeGreaterThan(0)
    await waitFor(() => controlMessages.some(message => message.type === "ready"))

    captures[0].emitParams()
    captures[0].emitSample(1_000_000, true)
    captures[0].emitSample(1_100_000, false)
    await waitFor(() => packets >= 2)
    await waitFor(() => controlMessages.filter(message => message.type === "frame").length >= 2)
    const frames = controlMessages.filter(message => message.type === "frame")
    expect(frames[0]).toMatchObject({ seq: 1, keyframe: true, width: 640, height: 360 })
    expect(frames[1]).toMatchObject({ seq: 2, keyframe: false, bytes: expect.any(Number) })

    const beforeKeyframes = captures[0].keyframeRequests
    remoteControl!.send(JSON.stringify({ type: "request_keyframe" }))
    await waitFor(() => captures[0].keyframeRequests > beforeKeyframes)
    await waitFor(() => controlMessages.some(message => message.type === "keyframe_requested"))

    remoteControl!.send(JSON.stringify({ type: "set_bitrate", bitrateKbps: 1200 }))
    await waitFor(() => captures[0].bitrates.includes(1200))
    await waitFor(() => controlMessages.some(message => message.type === "bitrate" && message.bitrateKbps === 1200))

    remoteControl!.send(JSON.stringify({ type: "ping", id: "p1" }))
    await waitFor(() => controlMessages.some(message => message.type === "pong" && message.id === "p1"))
    remoteControl!.send(JSON.stringify({ type: "get_stats" }))
    await waitFor(() => controlMessages.some(message => message.type === "stats"))

    const active = await manager.status("S")
    expect(active.streams[0]).toMatchObject({
      phase: "connected", bitrateKbps: 1200, adaptiveBitrate: false,
      peer: { connected: true, connectionState: "connected", controlState: "open" },
    })
    expect(active.streams[0].stats.framesSent).toBeGreaterThanOrEqual(2)
    expect(active.streams[0].stats.keyframes).toBe(1)
    expect(payloadTypes.size).toBe(1)
    expect(active.streams[0].throughput.sentFps).toBeGreaterThan(0)
    expect(active.streams[0].throughput.sentKbps).toBeGreaterThan(0)

    ws.close()
    await client.close()
    const stopped = await manager.stop("S")
    expect(stopped.streams[0].phase).toBe("stopped")
    expect(captures[0].stopped).toBe(true)
    await expect(fetch(started.previewUrl)).rejects.toThrow()
    const after = await manager.status("S")
    expect(after.streams).toHaveLength(1)
    expect(after.streams[0]).toMatchObject({ phase: "stopped", stopReason: "用户请求停止视频流。" })
  } finally {
    await manager.dispose()
  }
})

test("window stream validates target, stops on verification failure or helper exit, and replaces old streams", async () => {
  const { captures, capture } = fakeCaptureFactory()
  const manager = new StreamManager({ captureFactory: capture, verifyIntervalMs: 20 })
  const target = { appId: "com.example.demo", pid: 42, windowId: "99" }
  let failVerify = false
  const source = {
    kind: "window" as const, target, appId: target.appId, appName: "Demo",
    verify: async () => { if (failVerify) throw new DesktopError("target_changed", "窗口已更换。") },
  }
  try {
    const first = await manager.start({ sessionID: "S", source, fps: 5, maxWidth: 640, maxHeight: 360, bitrateKbps: 800 })
    expect(captures[0].args).toEqual(["stream-window", "42", "99", "5", "640", "360", "800"])
    const second = await manager.start({ sessionID: "S", source })
    expect((await manager.status("S", first.streamId)).streams[0]).toMatchObject({
      phase: "stopped", stopReason: "已被同一会话的新视频流替换。",
    })
    expect((await manager.status("S", second.streamId)).streams[0].phase).toBe("waiting")

    const firstStatus = await manager.status("S")
    expect(firstStatus.streams.map(stream => stream.streamId)).toEqual([first.streamId, second.streamId])

    failVerify = true
    await waitFor(async () => {
      const status = await manager.status("S", second.streamId)
      return status.streams[0].phase === "failed" ? status : undefined
    })
    const failed = await manager.status("S", second.streamId)
    expect(failed.streams[0]).toMatchObject({
      phase: "failed", error: { code: "target_changed", reason: "窗口已更换。" },
    })
    expect(captures[1].stopped).toBe(true)

    failVerify = false
    const third = await manager.start({ sessionID: "S", source })
    captures[2].emitExit({ code: 1, signal: null, stderr: "window gone" })
    const exited = await waitFor(async () => {
      const status = await manager.status("S", third.streamId)
      return status.streams[0].phase === "failed" ? status : undefined
    })
    expect(exited.streams[0]).toMatchObject({
      phase: "failed", stopReason: "window gone", error: { code: "stream_ended", reason: "window gone" },
    })

    await expect(manager.status("S", "stream-missing")).rejects.toMatchObject({ code: "stream_not_found" })
    await expect(manager.stop("S", "stream-missing")).rejects.toMatchObject({ code: "stream_not_found" })
    await manager.endSession("S")
    expect((await manager.status("S")).streams).toEqual([])
  } finally {
    await manager.dispose()
  }
})

test("stream startup helper errors fail fast and clean up the local server", async () => {
  const { captures, capture } = fakeCaptureFactory({ autoConfig: false })
  const manager = new StreamManager({ captureFactory: capture, verifyIntervalMs: 0, startTimeoutMs: 2000 })
  try {
    const pending = manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" },
    })
    await waitFor(() => captures.length === 1)
    captures[0].emitError("system_permission_missing", "缺少屏幕录制权限。")
    await expect(pending).rejects.toMatchObject({ code: "system_permission_missing" })
    expect(captures[0].stopped).toBe(true)
    expect((await manager.status("S")).streams).toEqual([])

    const exitPending = manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" },
    })
    await waitFor(() => captures.length === 2)
    captures[1].emitExit({ code: 1, signal: null, stderr: "boom" })
    await expect(exitPending).rejects.toMatchObject({ code: "helper_failed", message: "boom" })
    expect(captures[1].stopped).toBe(true)
  } finally {
    await manager.dispose()
  }
})

test("desktop registers stream tools, routes permissions, and cleans up streams", async () => {
  const app: App = {
    appId: "com.example.demo", name: "Demo", pid: 42, started: "123", dpi: 144,
    windowSize: { width: 400, height: 300 },
  }
  const target = { appId: app.appId, pid: app.pid, windowId: "9007199254740993" }
  const { captures, capture } = fakeCaptureFactory()
  const manager = new StreamManager({ captureFactory: capture, verifyIntervalMs: 0 })
  const driver = new DesktopDriver({
    async startSession() { return { active: true } as StartSessionOutput },
    async getSession() { return { session: "s", state: 0, implicit: false } as SessionOutput },
    async callTool() { throw new Error("unexpected callTool") },
    async getWindowState() { throw new Error("unexpected window state") },
    async getDesktopState() { throw new Error("unexpected display capture") },
    async endSession({ session }) { return { session: session!, active: false } },
    async shutdown() {},
    uniffiDestroy() {},
  }, () => ({ accessibility: true, screenRecording: true }))
  const assert = mock(async (_request: unknown) => {})
  const platform = {
    resolve: mock(async () => [app]),
    verify: mock(async (apps: App[]) => apps),
    installed: mock(async () => [{ appId: app.appId, name: app.name }]),
  }
  const desktop = createDesktop({ assert } as never, driver, platform, [], undefined, manager)
  const tools: Record<string, Info> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
  async function call(name: string, input: unknown, sessionID = "S") {
    const context = { sessionID, agent: "test", messageID: "msg", id: "call", signal: new AbortController().signal } as ToolContext
    return tools[name]!.execute(input, context)
  }
  const data = (result: { content?: unknown }) => {
    const content = result.content as string | { text: string }[]
    return JSON.parse(typeof content === "string" ? content : (content[0] as { text: string }).text)
  }
  try {
    expect(Object.keys(tools)).toEqual(expect.arrayContaining([
      "stream_start", "stream_status", "stream_stop", "screenshot", "windows", "window_state",
    ]))
    for (const input of [
      {}, { target, display: "primary" }, { target, maxWidth: 641 }, { target, maxHeight: 1281 },
      { display: "primary", fps: 31 }, { display: "secondary" }, { display: "primary", extra: true },
    ]) expect(data(await call("stream_start", input))).toMatchObject({ code: "invalid_arguments" })
    expect(platform.resolve).not.toHaveBeenCalled()
    expect(assert).not.toHaveBeenCalled()

    const display = data(await call("stream_start", { display: "primary", maxWidth: 640, maxHeight: 360, adaptiveBitrate: true }))
    expect(display).toMatchObject({
      phase: "waiting", codec: "h264", audio: false, adaptiveBitrate: true, width: 640, height: 360,
    })
    expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "desktop_display", resources: ["primary"], save: ["primary"],
      metadata: expect.objectContaining({ tool: "desktop_stream_start", display: "primary" }),
    }))
    expect(data(await call("stream_status", { streamId: display.streamId })).streams[0].streamId).toBe(display.streamId)

    const windowed = data(await call("stream_start", { target, fps: 5 }))
    expect(windowed.source).toEqual({ kind: "window", target, appName: "Demo" })
    expect(windowed.coordinateSpace).toEqual({
      frame: "video-frame", width: 640, height: 360,
      windowImage: { width: 800, height: 600 },
      scale: { x: 800 / 640, y: 600 / 360 },
    })
    expect(manager.activeWindowStream("S", { pid: app.pid, windowId: target.windowId })).toMatchObject({
      streamId: windowed.streamId, phase: "waiting", width: 640, height: 360, connected: false, framesSent: 0,
    })
    expect(manager.activeWindowStream("other", { pid: app.pid, windowId: target.windowId })).toBeUndefined()
    expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "desktop", resources: [app.appId], save: [app.appId],
      metadata: expect.objectContaining({
        tool: "desktop_stream_start", mode: "background", appId: app.appId, pid: 42, windowId: target.windowId,
      }),
    }))
    expect(platform.resolve).toHaveBeenCalledWith("42", expect.any(AbortSignal))
    expect(platform.verify).toHaveBeenCalledWith([app], target.windowId, expect.any(AbortSignal))
    expect(data(await call("stream_status", { streamId: display.streamId })).streams[0].phase).toBe("stopped")

    const denial = new Error("display denied")
    assert.mockRejectedValueOnce(denial)
    await expect(call("stream_start", { display: "primary" })).rejects.toBe(denial)
    expect(captures.filter(item => !item.stopped)).toHaveLength(1)

    platform.resolve.mockResolvedValueOnce([{ ...app, appId: "com.1password.1password" }])
    const sensitive = data(await call("stream_start", { target: { ...target, appId: "com.1password.1password" } }))
    expect(sensitive.code).toBe("sensitive_app")

    const stopped = data(await call("stream_stop", { streamId: windowed.streamId }))
    expect(stopped.streams[0].phase).toBe("stopped")
    const restarted = data(await call("stream_start", { display: "primary" }))
    expect(restarted.phase).toBe("waiting")
    await desktop.endSession("S")
    expect((await manager.status("S")).streams).toEqual([])
    expect(captures.at(-1)!.stopped).toBe(true)
  } finally {
    await desktop.dispose()
  }
})


test("stopping a stream before the warning is ready never launches capture", async () => {
  const { capture, captures } = fakeCaptureFactory()
  const warning = Promise.withResolvers<void>()
  const activity = new Activity(() => ({
    async send(command) { if (command === "foreground") await warning.promise },
    close() {},
  }))
  const manager = new StreamManager({ captureFactory: capture, activity })
  const starting = manager.start({ sessionID: "S", source: { kind: "display", display: "primary" } })
  await manager.stop("S")
  warning.resolve()
  await expect(starting).rejects.toMatchObject({ code: "stream_unavailable" })
  expect(captures).toHaveLength(0)
  await manager.dispose()
  activity.close()
})

if (process.platform === "win32") test("a missing Windows FFmpeg fails before launching capture and clears its warning", async () => {
  const original = process.env.FFMPEG_PATH
  const commands: string[] = []
  const activity = new Activity(() => ({ async send(command) { commands.push(command) }, close() {} }))
  const manager = new StreamManager({ binary: "nonexistent-helper.exe", activity })
  try {
    process.env.FFMPEG_PATH = "X:\\nonexistent\\missing-ffmpeg.exe"
    await expect(manager.start({ sessionID: "S", source: { kind: "display", display: "primary" } }))
      .rejects.toMatchObject({ code: "stream_unavailable", message: expect.stringContaining("FFMPEG_PATH") })
    expect(commands).toEqual(["foreground", "off"])
    expect((await manager.status("S")).streams).toHaveLength(0)
  } finally {
    if (original === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = original
    await manager.dispose()
    activity.close()
  }
})

test("primary stream keeps its foreground warning through tool switches until stopped", async () => {
  const commands: string[] = []
  const activity = new Activity(() => ({
    async send(command) { commands.push(command) },
    close() { commands.push("close") },
  }))
  const { captures, capture } = fakeCaptureFactory()
  const manager = new StreamManager({ captureFactory: capture, verifyIntervalMs: 0, activity })
  try {
    const started = await manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" },
    })
    await activity.begin("S", "background")
    await activity.finish()
    await activity.before({ sessionID: "S", tool: "read" })
    expect(commands).toEqual(["foreground"])
    await manager.stop("S", started.streamId)
    expect(commands).toEqual(["foreground", "off"])
    expect(captures[0].stopped).toBe(true)
  } finally {
    await manager.dispose()
    activity.close()
  }
  expect(commands.at(-1)).toBe("close")
})
