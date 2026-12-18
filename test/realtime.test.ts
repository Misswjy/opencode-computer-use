import { expect, mock, test } from "bun:test"
import type { Result, ToolContext } from "@opencode/plugin/promise/tool"
import type {
  GetWindowStateInput, SessionOutput, StartSessionOutput, WindowStateOutput,
} from "@trycua/cua-driver"
import { createDesktop } from "../src/desktop"
import { DesktopDriver } from "../src/driver"
import { DesktopError } from "../src/errors"
import type { JpegFrame } from "../src/frame-bridge"
import type { App } from "../src/helper"
import { InvalidRealtimeAction, parseRealtimeAction, toInputAction, validateRealtimeAction } from "../src/realtime/actions"
import { resolveRealtimeOptions } from "../src/realtime/config"
import { AdaptiveFrameRate, compareFrameSignatures, fingerprintFrame } from "../src/realtime/dedupe"
import { createRealtimeFrameSource } from "../src/realtime/frames"
import { RealtimeRuntime } from "../src/realtime/loop"
import { resolveModelAdapter } from "../src/realtime/model"
import type {
  ModelAdapter,
  RealtimeFrameSource,
  RealtimeFrameSourceFactory,
  RealtimeHooks,
  RealtimeOptions,
  RealtimeRunFinishedNotice,
  RealtimeWindowSession,
} from "../src/realtime/types"

const app: App = {
  appId: "test.mac", name: "Test", pid: 42, started: "123", dpi: 72,
  windowSize: { width: 640, height: 360 }, focused: false,
}
const target = { appId: app.appId, pid: app.pid, windowId: "43" }
const model = { providerID: "fake", modelID: "vision" }

function state(input: GetWindowStateInput): WindowStateOutput {
  return {
    pid: input.pid, windowId: input.windowId,
    windowBounds: { x: 0, y: 0, width: 640, height: 360 }, snapshotId: "s00000001",
    elements: [{
      role: "AXTextField", depth: 1, elementIndex: 0n, elementToken: "s00000001:0",
      label: "输入框", value: "", enabled: true, actions: ["set_value"],
    }],
    observations: [{ role: "AXStaticText", depth: 1, label: "结果" }],
    images: input.includeScreenshot ? [{ mimeType: "image/png", dataBase64: "aW1hZ2U=" }] : [],
    screenshotWidth: 640, screenshotHeight: 360,
  }
}

function reply(data: object, isError = false) {
  return { structuredJson: JSON.stringify(data), isError, text: "fixture", rawJson: "", images: [], degraded: false }
}

function data(result: Result) {
  const content = result.content!
  return JSON.parse(typeof content === "string" ? content : (content[0] as { text: string }).text)
}

function makeFrame(seq: number, identical = false): JpegFrame {
  return {
    seq, sourceSeq: seq, keyframe: seq === 1, width: 1280, height: 720,
    capturedAt: new Date().toISOString(),
    data: Buffer.from([0xff, 0xd8, identical ? 0 : seq & 0xff, 0xff, 0xd9]),
  }
}

function fakeFrames(log: string[], delayMs = 5, identical = false): RealtimeFrameSourceFactory {
  return async () => {
    let seq = 0
    let latest: JpegFrame | undefined
    let closed = false
    let emitTimer: ReturnType<typeof setTimeout> | undefined
    type Waiter = {
      afterSeq: number
      resolve: (frame: JpegFrame) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
      signal?: AbortSignal
      onAbort?: () => void
    }
    const waiters = new Set<Waiter>()
    const settle = (waiter: Waiter) => {
      if (!waiters.delete(waiter)) return
      clearTimeout(waiter.timer)
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort)
    }
    const emit = () => {
      if (closed) return
      seq++
      latest = makeFrame(seq, identical)
      for (const waiter of [...waiters]) {
        if (latest.seq > waiter.afterSeq) {
          settle(waiter)
          waiter.resolve(latest)
        }
      }
    }
    const schedule = () => {
      if (closed || emitTimer) return
      emitTimer = setTimeout(() => {
        emitTimer = undefined
        emit()
      }, delayMs)
    }
    emit()
    log.push("frames:create")
    const source: RealtimeFrameSource = {
      latest: () => latest,
      waitForNext(afterSeq, timeoutMs, signal) {
        if (signal?.aborted) return Promise.reject(new DesktopError("cancelled", "已取消"))
        if (closed) return Promise.reject(new DesktopError("stream_closed", "帧源已关闭"))
        if (latest && latest.seq > afterSeq) return Promise.resolve(latest)
        return new Promise<JpegFrame>((resolve, reject) => {
          const waiter: Waiter = {
            afterSeq, resolve, reject, signal,
            timer: setTimeout(() => {
              settle(waiter)
              reject(new DesktopError("frame_timeout", "等待下一帧超时"))
            }, Math.max(1, timeoutMs)),
          }
          if (signal) {
            waiter.onAbort = () => {
              settle(waiter)
              reject(new DesktopError("cancelled", "已取消"))
            }
            signal.addEventListener("abort", waiter.onAbort, { once: true })
          }
          waiters.add(waiter)
          schedule()
        })
      },
      setFps(fps) {
        log.push(`frames:fps:${fps}`)
      },
      async close() {
        if (closed) return
        closed = true
        if (emitTimer) clearTimeout(emitTimer)
        for (const waiter of [...waiters]) {
          settle(waiter)
          waiter.reject(new DesktopError("stream_closed", "帧源已关闭"))
        }
        log.push("frames:close")
      },
    }
    return source
  }
}

function fakeStreams() {
  const started: unknown[] = []
  const stopped: string[] = []
  const coordinateSpace = {
    frame: "video-frame", width: 1280, height: 720,
    windowImage: { width: 640, height: 360 }, scale: { x: 0.5, y: 0.5 },
  }
  const active = {
    streamId: "stream-1", phase: "connected", width: 1280, height: 720,
    connected: true, framesSent: 5, coordinateSpace,
  }
  const publicStream = {
    streamId: "stream-1", phase: "connected",
    source: { kind: "window" as const, target, appName: app.name },
    codec: "h264" as const, audio: false as const, width: 1280, height: 720,
    coordinateSpace, fps: 15, bitrateKbps: 2500, adaptiveBitrate: false,
    signalingUrl: "ws://127.0.0.1:1/signal?token=t",
    previewUrl: "http://127.0.0.1:1/?token=t", token: "t",
    createdAt: new Date().toISOString(),
    peer: { connectionState: "connected", connected: true, controlState: "open" },
    throughput: { sentFps: 2, sentKbps: 100 },
    stats: {
      framesCaptured: 5, framesSent: 5, bytesSent: 100, keyframes: 1,
      rtpPackets: 5, droppedBeforeConnection: 0, droppedBeforeKeyframe: 0,
    },
  }
  let activeStream = true
  const manager = {
    async start(input: unknown) {
      started.push(input)
      return publicStream
    },
    async stop(_sessionID: string, streamId?: string) {
      stopped.push(streamId ?? "all")
      activeStream = false
      return { streams: [] }
    },
    activeWindowStream() {
      return activeStream ? active : undefined
    },
    async endSession() {},
    async dispose() {},
  }
  return { manager: manager as unknown as Parameters<typeof createDesktop>[5], started, stopped, active }
}

function fixture(options: {
  decisions?: unknown[]
  realtime?: RealtimeOptions
  callTool?: ReturnType<typeof mock>
  app?: App
  windowState?: (input: GetWindowStateInput) => WindowStateOutput
  postUnicode?: ReturnType<typeof mock>
  hooks?: RealtimeHooks
} = {}) {
  const activeApp = options.app ?? app
  const windowStateInputs: GetWindowStateInput[] = []
  const callTool = options.callTool ?? mock(async (_name: string, _args: string) =>
    reply({ effect: "unverifiable", route: "synthetic_events" }))
  const postUnicode = options.postUnicode ?? mock(async () => ({ posted: 2 }))
  const driver = new DesktopDriver({
    async startSession() { return { active: true } as StartSessionOutput },
    async getSession({ session }) { return { session, state: 0, implicit: false } as SessionOutput },
    callTool: callTool as never,
    async getWindowState(input) {
      windowStateInputs.push(input)
      return options.windowState ? options.windowState(input) : state(input)
    },
    async getDesktopState() { throw new Error("unexpected display capture") },
    async endSession({ session }) { return { session: session!, active: false } },
    async shutdown() {},
    uniffiDestroy() {},
  }, activeApp.appId.startsWith("win32:") ? undefined : () => ({ accessibility: true, screenRecording: true }), postUnicode as never)
  const assert = mock(async () => {})
  const resolve = mock(async () => [activeApp])
  const verify = mock(async (apps: App[]) => apps)
  const activate = mock(async () => {})
  const platform = {
    resolve, verify, activate,
    installed: mock(async () => [{ appId: activeApp.appId, name: activeApp.name }]),
  }
  const streams = fakeStreams()
  const framesLog: string[] = []
  const decisions = [...(options.decisions ?? [])]
  const modelInputs: Array<{
    focused?: boolean
    recentActions: unknown[]
    feedback?: string
    frame: {
      width: number
      height: number
      data?: Buffer
      changed?: boolean
      omitted?: boolean
      diff?: number
    }
  }> = []
  const modelAdapter: ModelAdapter = {
    async decide(input, signal) {
      modelInputs.push(input)
      if (signal.aborted) throw new DesktopError("cancelled", "已取消")
      const next = decisions.shift()
      if (typeof next === "function") return await next(input, signal)
      if (next === undefined) return { action: "done", summary: "默认完成" }
      return next
    },
  }
  const realtimeOptions: RealtimeOptions = {
    modelAdapter,
    frameSourceFactory: fakeFrames(framesLog),
    firstFrameTimeoutMs: 1000,
    verificationFrameTimeoutMs: 200,
    dynamicFps: false,
    ...options.realtime,
  }
  const desktop = createDesktop(
    { assert }, driver, platform, [], undefined, streams.manager, realtimeOptions, options.hooks,
  )
  const tools: Record<string, { execute: (input: unknown, call: ToolContext) => Promise<Result> }> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as never } })
  async function call(name: string, input: unknown, id = "session-A", signal = new AbortController().signal) {
    const context = { sessionID: id, agent: "test", messageID: "msg", id: "call", signal } as ToolContext
    return tools[name]!.execute(input, context)
  }
  return {
    desktop, driver, call, tools, assert, resolve, verify, activate, streams,
    windowStateInputs, framesLog, modelInputs, callTool, postUnicode,
  }
}

test("frame fingerprint dedupes identical images and detects visible changes", async () => {
  const { default: sharp } = await import("sharp")
  const image = (r: number, g: number, b: number) =>
    sharp({ create: { width: 64, height: 36, channels: 3, background: { r, g, b } } }).jpeg().toBuffer()
  const red = await image(255, 0, 0)
  const redAgain = await image(255, 0, 0)
  const blue = await image(0, 0, 255)
  const first = await fingerprintFrame({ data: red, width: 64, height: 36 })
  const same = await fingerprintFrame({ data: redAgain, width: 64, height: 36 })
  const different = await fingerprintFrame({ data: blue, width: 64, height: 36 })
  expect(compareFrameSignatures(first, same)).toMatchObject({ changed: false, diff: 0 })
  expect(compareFrameSignatures(first, different).changed).toBe(true)
  expect(compareFrameSignatures(first, different).diff).toBeGreaterThan(0.1)
  // 无法解码的测试假帧退化为字节哈希比较。
  const a = await fingerprintFrame({ data: Buffer.from([1, 2]), width: 2, height: 2 })
  const b = await fingerprintFrame({ data: Buffer.from([1, 3]), width: 2, height: 2 })
  expect(compareFrameSignatures(a, a).changed).toBe(false)
  expect(compareFrameSignatures(a, b).changed).toBe(true)
})

test("AdaptiveFrameRate ignores static frames, lowers on slow model and recovers on fast changes", () => {
  let now = 0
  const rate = new AdaptiveFrameRate(2, 0.5, () => now)
  expect(rate.fps).toBe(2)
  expect(rate.remainingDelay(0, 0)).toBe(0)
  now = 350
  expect(rate.remainingDelay(100)).toBe(250)
  expect(rate.observe(false, 50)).toBe(2)
  expect(rate.observe(true, 100)).toBe(2)
  expect(rate.observe(true, 5000)).toBeCloseTo(1.7)
  expect(rate.observe(true, 5000)).toBeCloseTo(1.445)
  for (let index = 0; index < 20; index++) rate.observe(true, 100)
  expect(rate.fps).toBe(2)
})

test("Windows Agent only accepts supported background UIA and video actions", () => {
  const windows = { ...target, appId: "win32:aumid:Demo!Demo" }
  const elementToken = "s00000001:0"
  const parse = (input: object) => {
    const action = parseRealtimeAction(input, { width: 640, height: 360 })
    validateRealtimeAction(action, windows)
    return action
  }
  for (const request of [
    { action: "click", elementToken }, { action: "scroll", elementToken, direction: "up", by: "page" },
    { action: "set_value", elementToken, value: "完整值" },
  ]) {
    const action = parse(request)
    if (action.action === "done" || action.action === "wait") throw new Error("unexpected action")
    expect(toInputAction(action, windows, "id")).toMatchObject({
      target: windows, tool: request.action, mode: "background", snapshotId: "id", elementToken,
    })
    expect(() => validateRealtimeAction(action, target)).toThrow(InvalidRealtimeAction)
  }
  for (const request of [
    { action: "type", elementToken, text: "x" }, { action: "key", combo: "left" },
    { action: "key", elementToken, combo: "ctrl+a" }, { action: "click", x: 2, y: 2, elementToken },
    { action: "scroll", x: 0, y: 2, direction: "up", by: "page" },
    { action: "scroll", elementToken, direction: "down", by: "line" },
    { action: "set_value", elementToken, value: "x", mode: "foreground" },
  ]) expect(() => parse(request)).toThrow(InvalidRealtimeAction)
})

test("parseRealtimeAction validates the whitelist, bounds, unknown fields and wait limit", () => {
  expect(parseRealtimeAction('{"action":"click","x":10,"y":20,"thought":"ok"}', { width: 100, height: 100 }))
    .toEqual({ action: "click", x: 10, y: 20, thought: "ok" })
  expect(parseRealtimeAction({ action: "scroll", x: 1, y: 2, direction: "down", by: "line" }, { width: 100, height: 100 }))
    .toMatchObject({ action: "scroll", direction: "down", by: "line" })
  expect(parseRealtimeAction({ action: "type", text: "你好", elementToken: "tok", method: "unicode" }, { width: 100, height: 100 }))
    .toMatchObject({ action: "type", method: "unicode" })
  expect(() => parseRealtimeAction({ action: "type", text: "你好", method: "paste" }, { width: 100, height: 100 }))
    .toThrow(/动作非法/)
  expect(() => parseRealtimeAction({ action: "click", x: 100, y: 0 }, { width: 100, height: 100 }))
    .toThrow(InvalidRealtimeAction)
  expect(() => parseRealtimeAction({ action: "click", x: 1, y: 2, extra: true }, { width: 100, height: 100 }))
    .toThrow(/动作非法/)
  expect(() => parseRealtimeAction({ action: "wait", ms: 2001 }, { width: 100, height: 100 })).toThrow()
  expect(() => parseRealtimeAction({ action: "type", text: "a\0b" }, { width: 100, height: 100 })).toThrow()
  expect(() => parseRealtimeAction("```json\n{}\n```", { width: 100, height: 100 })).toThrow(/JSON/)
})

test("Windows Agent refuses UIA input after its video stream is replaced or the window changes DPI", async () => {
  const windows = { ...app, appId: "win32:exe:C:\\Demo\\Pair.exe", dpi: 96, integrity: 8192, hostIntegrity: 8192 }
  for (const code of ["stream_unavailable", "target_changed"]) {
    const f = fixture({
      app: windows,
      decisions: [() => {
        if (code === "stream_unavailable") f.streams.active.streamId = "other"
        else f.verify.mockResolvedValueOnce([{ ...windows, dpi: 144 }])
        return { action: "set_value", elementToken: "s00000001:0", value: "测试" }
      }],
    })
    const result = data(await f.call("realtime_run", { target: { ...target, appId: windows.appId }, goal: "替换测试值", model }))
    expect(result).toMatchObject({ status: "failed", stopReason: code })
    expect(f.callTool).not.toHaveBeenCalled()
    expect(f.streams.stopped).toEqual(["stream-1"])
    await f.desktop.dispose()
  }
})

test("realtime_run clicks video-frame coordinates, types, and uses fresh screenshot-free observations", async () => {
  const f = fixture({
    decisions: [
      { action: "click", x: 640, y: 360, thought: "点击输入框" },
      { action: "type", text: "你好", elementToken: "s00000001:0" },
      { action: "done", summary: "完成输入" },
    ],
  })
  const result = data(await f.call("realtime_run", {
    target, goal: "输入你好", model, maxSteps: 5, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done", steps: 2, summary: "完成输入", stopReason: "done" })
  expect(result.runId).toMatch(/^run-/)
  expect(result.actions).toHaveLength(2)
  expect(result.actions[0]).toMatchObject({ step: 1, action: "click", x: 640, y: 360, result: "unverifiable" })
  expect(result.actions[1]).toMatchObject({ step: 2, action: "type", text: "你好", result: "unverifiable" })
  expect(result.lastFrameSeq).toBeGreaterThanOrEqual(2)

  expect(f.assert).toHaveBeenCalledTimes(1)
  expect(f.assert).toHaveBeenCalledWith(expect.objectContaining({
    action: "desktop", resources: [app.appId], save: [app.appId],
    metadata: expect.objectContaining({
      tool: "desktop_realtime_run", mode: "background", runId: result.runId,
      notice: expect.stringContaining("持续观察"),
    }),
  }))
  const observations = f.windowStateInputs.filter(input => input.includeAccessibilityTree !== false)
  expect(observations.length).toBeGreaterThanOrEqual(2)
  expect(observations.every(input => input.includeScreenshot === false)).toBe(true)
  const refreshes = f.windowStateInputs.filter(input => input.includeAccessibilityTree === false)
  expect(refreshes).toHaveLength(1)
  expect(refreshes[0]).toMatchObject({ includeScreenshot: true })

  expect(f.callTool).toHaveBeenCalledTimes(2)
  const [clickName, clickJson] = f.callTool.mock.calls[0]!
  expect(clickName).toBe("click")
  expect(JSON.parse(clickJson)).toMatchObject({
    x: 320, y: 180, delivery_mode: "background", target: { kind: "window", pid: app.pid },
  })
  expect(clickJson).toContain(`"window_id":${target.windowId}`)
  const [typeName, typeJson] = f.callTool.mock.calls[1]!
  expect(typeName).toBe("type_text")
  expect(JSON.parse(typeJson)).toMatchObject({ text: "你好", literal: true })

  expect(f.modelInputs[0]!.frame.width).toBe(1280)
  expect(f.modelInputs[0]!.frame.omitted).toBeUndefined()
  expect(f.modelInputs[0]!.frame.data).toBeDefined()
  expect(f.modelInputs[1]!.recentActions[0]).toMatchObject({ action: "click", result: "unverifiable" })
  expect(f.modelInputs[1]!.frame.omitted).toBeUndefined()
  expect(f.streams.started).toHaveLength(1)
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")

  const status = data(await f.call("realtime_status", { runId: result.runId }))
  expect(status.run).toMatchObject({
    runId: result.runId, phase: "finished", status: "done", steps: 2,
    stopReason: "done", modelConnected: true,
  })
  await f.desktop.dispose()
})

test("WeChat runs request foreground Unicode input once and type method unicode activates before posting", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat", focused: false }
  const wechatTarget = { appId: wechat.appId, pid: wechat.pid, windowId: target.windowId }
  let focused = false
  const f = fixture({
    app: wechat,
    decisions: [
      { action: "type", text: "你好", elementToken: "s00000001:0", method: "unicode" },
      { action: "done", summary: "已输入" },
    ],
    windowState(input) {
      const base = state(input)
      base.elements![0]!.role = "AXWindow"
      base.elements![0]!.label = "微信"
      return base
    },
  })
  f.verify.mockImplementation(async (apps: App[]) => apps.map(item => ({ ...item, focused })))
  f.activate.mockImplementation(async () => { focused = true })
  const result = data(await f.call("realtime_run", {
    target: wechatTarget, goal: "输入你好但不发送", model, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done", steps: 1, summary: "已输入" })
  expect(result.actions[0]).toMatchObject({ action: "type", text: "你好", method: "unicode" })
  expect(f.assert).toHaveBeenCalledTimes(2)
  expect(f.assert).toHaveBeenNthCalledWith(1, expect.objectContaining({
    action: "desktop", metadata: expect.objectContaining({ tool: "desktop_realtime_run", mode: "background" }),
  }))
  expect(f.assert).toHaveBeenNthCalledWith(2, expect.objectContaining({
    action: "desktop_foreground", resources: [wechat.appId], save: [wechat.appId],
    metadata: expect.objectContaining({ tool: "desktop_realtime_run", mode: "foreground", notice: expect.stringContaining("真实键盘") }),
  }))
  expect(f.activate).toHaveBeenCalledTimes(1)
  expect(f.postUnicode).toHaveBeenCalledWith(wechat.pid, target.windowId, "你好", expect.any(AbortSignal))
  expect(f.callTool).not.toHaveBeenCalled()
  await f.desktop.dispose()
})

const windowsChat = {
  ...app, appId: "win32:exe:D:\\Apps\\WeChat\\WeChat.exe", dpi: 96, focused: true, integrity: 8192, hostIntegrity: 8192,
}
const chatRun = { target: { ...target, appId: windowsChat.appId }, goal: "填写测试草稿，不发送", model }
const chatType = { action: "type", text: "测试🙂", method: "unicode" } as const

test("Windows WeChat realtime permits only explicit tokenless Unicode text", () => {
  for (const action of [
    { ...chatType, elementToken: "edit" }, { ...chatType, method: undefined }, { ...chatType, text: "a\n" },
    { ...chatType, text: "1".repeat(17) }, { ...chatType, text: "\u001b" },
  ]) expect(() => validateRealtimeAction(action, chatRun.target)).toThrow(InvalidRealtimeAction)
  expect(() => validateRealtimeAction(chatType, { appId: "win32:exe:D:\\WeChatAppEx.exe" })).toThrow(InvalidRealtimeAction)
  expect(() => validateRealtimeAction(chatType, { appId: "com.tencent.xinWeChat" })).toThrow(InvalidRealtimeAction)
  expect(toInputAction(chatType, chatRun.target, "obs-chat")).toEqual({
    target: chatRun.target, snapshotId: "obs-chat", tool: "type", method: "unicode", mode: "foreground", text: chatType.text,
  })
})

test("Windows WeChat realtime verifies the draft with a fresh frame even when thumbnails match", async () => {
  const f = fixture({
    app: windowsChat,
    windowState: input => ({ ...state(input), elements: [], observations: [], degraded: true }),
    decisions: [chatType, { action: "done", summary: "已核对草稿" }],
    realtime: { frameSourceFactory: fakeFrames([], 5, true), frameDedupe: true },
    postUnicode: mock(async () => ({ posted: 3 })),
  })
  const result = data(await f.call("realtime_run", chatRun))
  expect(result).toMatchObject({ status: "done", steps: 1 })
  expect(result.actions[0]).toMatchObject({ method: "unicode", posted: 3, result: "unverifiable", verifiedFrameSeq: 2 })
  expect(JSON.stringify(result.actions)).not.toContain(chatType.text)
  expect(f.modelInputs[0]!.focused).toBe(true)
  expect(f.modelInputs[1]!.frame.data).toBeDefined()
  expect(f.assert).toHaveBeenCalledTimes(2)
  expect(f.assert).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "desktop_foreground", resources: [windowsChat.appId],
  }))
  expect(f.postUnicode).toHaveBeenCalledWith(windowsChat.pid, target.windowId, chatType.text, expect.any(AbortSignal))
  expect(f.activate).not.toHaveBeenCalled()
  expect(f.callTool).not.toHaveBeenCalled()
  await f.desktop.dispose()
})

test("Windows WeChat realtime guards duplicate Unicode input instead of retyping in a loop", async () => {
  const f = fixture({
    app: windowsChat,
    windowState: input => ({ ...state(input), elements: [], observations: [], degraded: true }),
    decisions: [chatType, chatType, { action: "done", summary: "已核对草稿" }],
    postUnicode: mock(async () => ({ posted: 3 })),
    realtime: { verificationSettleMs: 0 },
  })
  const result = data(await f.call("realtime_run", chatRun))
  expect(result).toMatchObject({ status: "done", steps: 2 })
  expect(result.actions[0]).toMatchObject({ action: "type", result: "unverifiable" })
  expect(result.actions[1]).toMatchObject({ action: "type", result: "refused", code: "duplicate_input" })
  expect(f.postUnicode).toHaveBeenCalledTimes(1)
  expect(f.modelInputs.at(-1)!.recentActions.at(-1)).toMatchObject({ code: "duplicate_input" })
  await f.desktop.dispose()
})

test("realtime actions keep their own driver snapshots when another tool observes the same window", async () => {
  const f: ReturnType<typeof fixture> = fixture({
    decisions: [
      async () => {
        await f.call("window_state", { target })
        return { action: "type", text: "你好", elementToken: "s00000001:0" }
      },
      { action: "done", summary: "完成输入" },
    ],
  })
  const result = data(await f.call("realtime_run", {
    target, goal: "输入你好", model, maxSteps: 5, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done", steps: 1 })
  expect(result.actions[0]).toMatchObject({ action: "type", result: "unverifiable" })
  expect(f.callTool).toHaveBeenCalledTimes(1)
  expect(f.callTool.mock.calls[0]![0]).toBe("type_text")
  await f.desktop.dispose()
})

test("background realtime_run emits state updates and exposes active runs for UI RPC", async () => {
  const pending = Promise.withResolvers<unknown>()
  const updates: Array<{ runId: string; phase: string; steps: number; status?: string }> = []
  const f = fixture({
    decisions: [() => pending.promise],
    hooks: {
      onRealtimeUpdate(notice) {
        updates.push({
          runId: notice.runId, phase: notice.record.phase, steps: notice.record.steps, status: notice.record.status,
        })
      },
    },
  })
  const started = data(await f.call("realtime_run", {
    target, goal: "持续观察", model, timeoutMs: 5000, background: true,
  }, "session-C"))
  expect(updates.at(-1)).toMatchObject({ runId: started.runId, phase: "running", steps: 0 })
  expect(f.desktop.realtimeRuns("session-C")).toEqual([
    expect.objectContaining({ runId: started.runId, phase: "running", steps: 0 }),
  ])
  expect(f.desktop.realtimeRuns("session-other")).toEqual([])
  const stopped = await f.desktop.realtimeStopRpc("session-C", started.runId)
  expect(stopped.stopped).toEqual([started.runId])
  expect(updates.at(-1)).toMatchObject({ runId: started.runId, phase: "finished", status: "stopped" })
  expect(f.desktop.realtimeRuns("session-C")).toEqual([])
  await f.desktop.dispose()
})

test("realtime_run defaults to the current conversation model when model is omitted", async () => {
  const resolveModel = mock(async () => model)
  const f = fixture({
    decisions: [{ action: "done", summary: "使用当前对话模型" }],
    hooks: { resolveModel },
  })
  const result = data(await f.call("realtime_run", {
    target, goal: "测试默认模型", timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done", summary: "使用当前对话模型" })
  expect(resolveModel).toHaveBeenCalledTimes(1)
  expect(resolveModel).toHaveBeenCalledWith(expect.objectContaining({ sessionID: "session-A" }))
  await f.desktop.dispose()
})

test("explicit realtime model overrides the current conversation model", async () => {
  const resolveModel = mock(async () => model)
  const explicit = { providerID: "fake", modelID: "explicit" }
  const f = fixture({
    decisions: [{ action: "done", summary: "显式模型" }],
    hooks: { resolveModel },
  })
  const result = data(await f.call("realtime_run", {
    target, goal: "测试显式模型", model: explicit, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done" })
  expect(resolveModel).not.toHaveBeenCalled()
  await f.desktop.dispose()
})

test("Windows WeChat realtime stops immediately on focus loss before or during input", async () => {
  for (const focused of [false, true]) {
    const f = fixture({
      app: { ...windowsChat, focused }, decisions: [chatType, chatType],
      postUnicode: mock(async () => ({ posted: 1, code: "target_focus_unconfirmed" })),
    })
    const result = data(await f.call("realtime_run", chatRun))
    expect(result).toMatchObject({ status: "failed", steps: 1, stopReason: "target_focus_unconfirmed" })
    expect(f.modelInputs).toHaveLength(1)
    expect(f.postUnicode).toHaveBeenCalledTimes(focused ? 1 : 0)
    expect(f.activate).not.toHaveBeenCalled()
    expect(f.callTool).not.toHaveBeenCalled()
    expect(f.streams.stopped).toEqual(["stream-1"])
    await f.desktop.dispose()
  }
})

test("method unicode is rejected outside WeChat before any input is posted", async () => {
  const f = fixture({
    decisions: [
      { action: "type", text: "你好", elementToken: "s00000001:0", method: "unicode" },
      { action: "type", text: "你好", elementToken: "s00000001:0", method: "unicode" },
    ],
  })
  const result = data(await f.call("realtime_run", { target, goal: "不支持", model, timeoutMs: 5000 }))
  expect(result).toMatchObject({ status: "failed", steps: 0, stopReason: "invalid_action" })
  expect(result.error).toMatchObject({ code: "invalid_action" })
  expect(f.assert).toHaveBeenCalledTimes(1)
  expect(f.postUnicode).not.toHaveBeenCalled()
  expect(f.callTool).not.toHaveBeenCalled()
  await f.desktop.dispose()
})

test("unchanged frames are omitted from repeated model images and dynamic fps downshifts", async () => {
  const frameLog: string[] = []
  const f = fixture({
    decisions: [
      { action: "click", x: 10, y: 20 },
      { action: "done", summary: "画面未变化" },
    ],
    realtime: {
      frameDedupe: true,
      dynamicFps: true,
      unchangedWaitMs: 25,
      verificationFrameTimeoutMs: 100,
      frameSourceFactory: fakeFrames(frameLog, 5, true),
    },
  })
  const result = data(await f.call("realtime_run", {
    target, goal: "检测重复帧", model, fps: 10, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "done", summary: "画面未变化" })
  expect(f.modelInputs).toHaveLength(2)
  expect(f.modelInputs[0]!.frame).toMatchObject({ changed: true })
  expect(f.modelInputs[0]!.frame.data).toBeDefined()
  expect(f.modelInputs[1]!.frame).toMatchObject({ changed: false, omitted: true })
  expect(f.modelInputs[1]!.frame.data).toBeUndefined()
  expect(frameLog.some(entry => entry.startsWith("frames:fps:"))).toBe(false)
  expect(frameLog).toContain("frames:close")
  await f.desktop.dispose()
})

test("invalid model output is rejected, retried once with feedback, and never executes input", async () => {
  const retry = fixture({ decisions: [{ action: "click", x: 9999, y: 0 }, { action: "done", summary: "恢复" }] })
  const recovered = data(await retry.call("realtime_run", { target, goal: "x", model, timeoutMs: 5000 }))
  expect(recovered).toMatchObject({ status: "done", steps: 0, summary: "恢复", stopReason: "done" })
  expect(retry.modelInputs).toHaveLength(2)
  expect(retry.modelInputs[1]!.feedback).toContain("越界")
  expect(retry.callTool).not.toHaveBeenCalled()
  await retry.desktop.dispose()

  const failed = fixture({ decisions: [{ action: "click", x: 9999, y: 0 }, { action: "click", x: 1, y: 2, extra: true }] })
  const result = data(await failed.call("realtime_run", { target, goal: "x", model, timeoutMs: 5000 }))
  expect(result).toMatchObject({ status: "failed", steps: 0, stopReason: "invalid_action" })
  expect(result.error).toMatchObject({ code: "invalid_action" })
  expect(failed.modelInputs).toHaveLength(2)
  expect(failed.modelInputs[1]!.feedback).toContain("非法")
  expect(failed.callTool).not.toHaveBeenCalled()
  expect(failed.streams.stopped).toEqual(["stream-1"])
  expect(failed.framesLog).toContain("frames:close")
  await failed.desktop.dispose()
})

test("background realtime_run returns immediately, survives tool cancellation, and notifies completion", async () => {
  const pending = Promise.withResolvers<unknown>()
  const notified = Promise.withResolvers<RealtimeRunFinishedNotice>()
  const f = fixture({
    decisions: [() => pending.promise],
    hooks: {
      onRealtimeFinished(notice) {
        notified.resolve(notice)
      },
    },
  })
  const controller = new AbortController()
  const started = data(await f.call("realtime_run", {
    target, goal: "监听回复", model, timeoutMs: 5000, background: true,
  }, "session-B", controller.signal))
  expect(started).toMatchObject({ status: "running", background: true, target })
  expect(started.runId).toMatch(/^run-/)
  expect(f.streams.stopped).toEqual([])
  expect(f.framesLog).not.toContain("frames:close")

  controller.abort()
  const status = data(await f.call("realtime_status", { runId: started.runId }, "session-B"))
  expect(status.run).toMatchObject({ runId: started.runId, phase: "running" })

  pending.resolve({ action: "done", summary: "收到回复：你好" })
  const notice = await notified.promise
  expect(notice).toMatchObject({
    sessionID: "session-B",
    runId: started.runId,
    background: true,
    result: { status: "done", summary: "收到回复：你好", stopReason: "done" },
  })
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")
  const finished = data(await f.call("realtime_status", { runId: started.runId }, "session-B"))
  expect(finished.run).toMatchObject({ runId: started.runId, phase: "finished", status: "done" })
  await f.desktop.dispose()
})

test("session cleanup keeps active background realtime runs alive unless forced", async () => {
  const pending = Promise.withResolvers<unknown>()
  const f = fixture({ decisions: [() => pending.promise] })
  const started = data(await f.call("realtime_run", {
    target, goal: "保持监听", model, timeoutMs: 5000, background: true,
  }, "session-B"))
  expect(f.streams.stopped).toEqual([])

  await f.desktop.endSession("session-B")
  expect(await f.desktop.hasActiveRealtime("session-B")).toBe(true)
  expect(f.streams.stopped).toEqual([])
  const running = data(await f.call("realtime_status", { runId: started.runId }, "session-B"))
  expect(running.run).toMatchObject({ runId: started.runId, phase: "running" })

  await f.desktop.endSession("session-B", true)
  expect(await f.desktop.hasActiveRealtime("session-B")).toBe(false)
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")
  const stopped = data(await f.call("realtime_status", { runId: started.runId }, "session-B"))
  expect(stopped.run).toMatchObject({ runId: started.runId, phase: "finished", status: "stopped" })
  await f.desktop.dispose()
})

test("resolveRealtimeOptions merges config, OpenCode provider list, and explicit plugin options", () => {
  const options = resolveRealtimeOptions(
    {
      realtime: {
        defaultModel: model,
        providers: {
          custom: { baseUrl: "https://explicit.example/v1", jsonMode: false },
          xingzhan: { jsonMode: true },
        },
      },
    },
    {
      data: [
        { id: "xingzhan", settings: { baseURL: "https://list.example/v1", apiKey: "list-key" } },
      ],
    },
    {
      providers: {
        xingzhan: { settings: { baseURL: "https://config.example/v1", apiKey: "config-key" } },
      },
    },
  )
  expect(options?.defaultModel).toEqual(model)
  expect(options?.providers?.xingzhan).toMatchObject({
    baseUrl: "https://list.example/v1",
    apiKey: "list-key",
    jsonMode: true,
  })
  expect(options?.providers?.custom).toEqual({
    baseUrl: "https://explicit.example/v1",
    jsonMode: false,
  })
  expect(resolveRealtimeOptions({}, undefined, {
    providers: { other: { settings: { baseURL: "https://config.example/v1", apiKey: "key" } } },
  })?.providers?.other).toMatchObject({
    baseUrl: "https://config.example/v1",
    apiKey: "key",
  })
})

test("realtime_stop cancels an active model request and releases stream and frame resources", async () => {
  const entered = Promise.withResolvers<void>()
  const f = fixture({
    decisions: [
      (_input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
        entered.resolve()
        signal.addEventListener("abort", () => reject(new DesktopError("cancelled", "已取消")), { once: true })
      }),
    ],
  })
  const running = f.call("realtime_run", { target, goal: "等待停止", model, timeoutMs: 10_000 })
  await entered.promise
  const status = data(await f.call("realtime_status", {}))
  expect(status.runs).toHaveLength(1)
  expect(status.runs[0]).toMatchObject({ phase: "running", steps: 0 })
  const runId = status.runs[0].runId as string
  const stopped = data(await f.call("realtime_stop", { runId }))
  expect(stopped.stopped).toEqual([runId])
  expect(stopped.runs[0]).toMatchObject({ runId, status: "stopped", stopReason: "stopped" })
  const result = data(await running)
  expect(result).toMatchObject({ runId, status: "stopped", stopReason: "stopped" })
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")
  await f.desktop.dispose()
})

test("tool signal cancellation stops the run and reports cancelled", async () => {
  const entered = Promise.withResolvers<void>()
  const f = fixture({
    decisions: [
      (_input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
        entered.resolve()
        signal.addEventListener("abort", () => reject(new DesktopError("cancelled", "已取消")), { once: true })
      }),
    ],
  })
  const controller = new AbortController()
  const running = f.call("realtime_run", { target, goal: "取消", model, timeoutMs: 10_000 }, "session-A", controller.signal)
  await entered.promise
  controller.abort()
  const result = data(await running)
  expect(result).toMatchObject({ status: "stopped", stopReason: "cancelled" })
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")
  await f.desktop.dispose()
})

test("maxSteps stops after the allowed actions and cleanup still runs", async () => {
  const f = fixture({
    decisions: [
      { action: "click", x: 10, y: 20 },
      { action: "click", x: 20, y: 30 },
      { action: "done", summary: "不应执行" },
    ],
  })
  const result = data(await f.call("realtime_run", { target, goal: "一步", model, maxSteps: 1, timeoutMs: 5000 }))
  expect(result).toMatchObject({ status: "max_steps", steps: 1, stopReason: "maxSteps" })
  expect(f.callTool).toHaveBeenCalledTimes(1)
  expect(f.streams.stopped).toEqual(["stream-1"])
  expect(f.framesLog).toContain("frames:close")
  await f.desktop.dispose()
})

test("two consecutive refused actions fail the run without automatic replay", async () => {
  const callTool = mock(async () =>
    reply({ effect: "refused", code: "background_occluded", reason: "背景被遮挡" }, true))
  const f = fixture({
    decisions: [
      { action: "click", x: 10, y: 20 },
      { action: "click", x: 30, y: 40 },
      { action: "done", summary: "不应执行" },
    ],
    callTool,
  })
  const result = data(await f.call("realtime_run", { target, goal: "连续失败", model, timeoutMs: 5000 }))
  expect(result).toMatchObject({ status: "failed", steps: 2, stopReason: "consecutive_failures" })
  expect(result.error).toMatchObject({ code: "consecutive_failures" })
  expect(result.actions.every((action: { result: string }) => action.result === "refused")).toBe(true)
  expect(callTool).toHaveBeenCalledTimes(2)
  expect(f.streams.stopped).toEqual(["stream-1"])
  await f.desktop.dispose()
})

test("window identity or visibility changes fail the run and clean up", async () => {
  const f = fixture({ decisions: [{ action: "done", summary: "不应执行" }] })
  f.verify
    .mockResolvedValueOnce([app])
    .mockRejectedValueOnce(new DesktopError("target_changed", "窗口身份已变化"))
  const result = data(await f.call("realtime_run", { target, goal: "核对窗口", model, timeoutMs: 5000 }))
  expect(result).toMatchObject({ status: "failed", steps: 0, stopReason: "target_changed" })
  expect(result.error).toMatchObject({ code: "target_changed" })
  expect(f.callTool).not.toHaveBeenCalled()
  expect(f.streams.stopped).toEqual(["stream-1"])
  await f.desktop.dispose()
})

test("sensitive app targets are refused before asking permission or starting a stream", async () => {
  const sensitive = { ...app, appId: "com.apple.Passwords" }
  const f = fixture()
  f.resolve.mockResolvedValue([sensitive])
  const result = data(await f.call("realtime_run", {
    target: { ...target, appId: sensitive.appId }, goal: "读取密码", model, timeoutMs: 5000,
  }))
  expect(result).toMatchObject({ status: "failed", steps: 0, stopReason: "sensitive_app" })
  expect(result.error).toMatchObject({ code: "sensitive_app" })
  expect(f.assert).not.toHaveBeenCalled()
  expect(f.streams.started).toHaveLength(0)
  expect(f.framesLog).toHaveLength(0)
  await f.desktop.dispose()
})

test("runtime times out a stalled model request and closes resources", async () => {
  let frameClosed = 0
  let sessionClosed = 0
  const frame = makeFrame(1)
  const frameSource: RealtimeFrameSource = {
    latest: () => frame,
    waitForNext: async afterSeq => {
      if (frame.seq > afterSeq) return frame
      return new Promise<JpegFrame>(() => {})
    },
    async close() { frameClosed++ },
  }
  const session: RealtimeWindowSession = {
    appName: app.name,
    stream: { streamId: "stream-runtime", previewUrl: "http://x", signalingUrl: "ws://x", token: "t" },
    async observe() { return { snapshotId: "obs-1", controls: [] } },
    async act() { return { result: "confirmed" } },
    async verify() {},
    async close() { sessionClosed++ },
  }
  const runtime = new RealtimeRuntime({
    bridge: async () => session,
    options: {
      modelAdapter: {
        decide: (_input, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DesktopError("cancelled", "已取消")), { once: true })
        }),
      },
      frameSourceFactory: async () => frameSource,
    },
  })
  const result = await runtime.run(
    { sessionID: "S", agent: "a", messageID: "m", id: "i", signal: new AbortController().signal },
    { target, goal: "超时", model, timeoutMs: 40, maxSteps: 5 },
  )
  expect(result).toMatchObject({ status: "timeout", stopReason: "timeout", steps: 0 })
  expect(frameClosed).toBe(1)
  expect(sessionClosed).toBe(1)
})

test("OpenAI-compatible adapter sends the latest JPEG frame and reads JSON content", async () => {
  let received: {
    authorization: string | null
    body: {
      model: string
      thinking?: unknown
      messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>
    }
  } | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received = {
        authorization: request.headers.get("authorization"),
        body: await request.json() as never,
      }
      return Response.json({
        choices: [{ message: { content: '{"action":"done","summary":"ok"}' } }],
      })
    },
  })
  try {
    const adapter = resolveModelAdapter(
      { providerID: "openai", modelID: "gpt-4.1-mini" },
      { baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "secret", env: {} },
    )
    const output = await adapter.decide({
      goal: "测试",
      step: 0,
      maxSteps: 3,
      remainingMs: 1000,
      target,
      frame: {
        data: Buffer.from([1, 2, 3]), width: 10, height: 10,
        seq: 1, capturedAt: "now", mime: "image/jpeg",
      },
      recentActions: [],
      controls: [],
    }, new AbortController().signal)
    expect(output).toContain('"action":"done"')
    expect(received?.authorization).toBe("Bearer secret")
    expect(received?.body.model).toBe("gpt-4.1-mini")
    expect(received?.body.thinking).toBeUndefined()
    const content = received?.body.messages[1]?.content ?? []
    const image = content.find(part => part.type === "image_url")
    expect(image?.image_url?.url).toBe("data:image/jpeg;base64,AQID")
  } finally {
    await server.stop(true)
  }
})

test("OpenAI-compatible adapter keeps DeepSeek thinking enabled by default and honors explicit overrides", async () => {
  let body: Record<string, unknown> | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      body = await request.json() as Record<string, unknown>
      return Response.json({ choices: [{ message: { content: '{"action":"done","summary":"ok"}' } }] })
    },
  })
  const input = {
    goal: "测试", step: 0, maxSteps: 3, remainingMs: 1000, target,
    frame: { data: Buffer.from([1, 2, 3]), width: 10, height: 10, seq: 1, capturedAt: "now", mime: "image/jpeg" as const },
    recentActions: [], controls: [],
  }
  try {
    const adapter = resolveModelAdapter(
      { providerID: "custom", modelID: "deepseek-flash" },
      { baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "secret", env: {} },
    )
    await adapter.decide(input, new AbortController().signal)
    expect(body?.thinking).toBeUndefined()
    expect(body?.max_tokens).toBe(2048)

    const reasoning = resolveModelAdapter(
      { providerID: "custom", modelID: "deepseek-flash" },
      {
        baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "secret", env: {},
        thinking: undefined, reasoningEffort: "none",
      },
    )
    await reasoning.decide(input, new AbortController().signal)
    expect(body?.thinking).toBeUndefined()
    expect(body?.reasoning_effort).toBe("none")

    const configured = resolveModelAdapter(
      { providerID: "custom", modelID: "deepseek-flash" },
      {
        baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "secret", env: {},
        thinking: { type: "enabled" },
      },
    )
    await configured.decide(input, new AbortController().signal)
    expect(body?.thinking).toEqual({ type: "enabled" })
  } finally {
    await server.stop(true)
  }
})

test("OpenAI-compatible adapter omits image content when the frame is marked omitted", async () => {
  let body: { messages: Array<{ content: unknown }> } | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      body = await request.json() as never
      return Response.json({ choices: [{ message: { content: '{"action":"wait","ms":100}' } }] })
    },
  })
  try {
    const adapter = resolveModelAdapter(
      { providerID: "openai", modelID: "gpt-4.1-mini" },
      { baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "secret", env: {} },
    )
    const output = await adapter.decide({
      goal: "继续观察",
      step: 1,
      maxSteps: 3,
      remainingMs: 1000,
      target,
      frame: {
        width: 10, height: 10, seq: 4, capturedAt: "now", mime: "image/jpeg",
        changed: false, omitted: true, diff: 0,
      },
      recentActions: [],
      controls: [],
    }, new AbortController().signal)
    expect(output).toContain('"action":"wait"')
    expect(typeof body?.messages[1]?.content).toBe("string")
    expect(JSON.stringify(body)).not.toContain("image_url")
    expect(JSON.stringify(body)).toContain("未重复附上图片")
  } finally {
    await server.stop(true)
  }
})

test("createRealtimeFrameSource requires a preview or signaling URL", async () => {
  await expect(createRealtimeFrameSource({ fps: 2 })).rejects.toMatchObject({ code: "invalid_arguments" })
})
