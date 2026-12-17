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
import { InvalidRealtimeAction, parseRealtimeAction } from "../src/realtime/actions"
import { createRealtimeFrameSource } from "../src/realtime/frames"
import { RealtimeRuntime } from "../src/realtime/loop"
import { resolveModelAdapter } from "../src/realtime/model"
import type {
  ModelAdapter,
  RealtimeFrameSource,
  RealtimeFrameSourceFactory,
  RealtimeOptions,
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

function makeFrame(seq: number): JpegFrame {
  return {
    seq, sourceSeq: seq, keyframe: seq === 1, width: 1280, height: 720,
    capturedAt: new Date().toISOString(), data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  }
}

function fakeFrames(log: string[], delayMs = 5): RealtimeFrameSourceFactory {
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
      latest = makeFrame(seq)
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
} = {}) {
  const windowStateInputs: GetWindowStateInput[] = []
  const callTool = options.callTool ?? mock(async (_name: string, _args: string) =>
    reply({ effect: "unverifiable", route: "synthetic_events" }))
  const driver = new DesktopDriver({
    async startSession() { return { active: true } as StartSessionOutput },
    async getSession({ session }) { return { session, state: 0, implicit: false } as SessionOutput },
    callTool: callTool as never,
    async getWindowState(input) {
      windowStateInputs.push(input)
      return state(input)
    },
    async getDesktopState() { throw new Error("unexpected display capture") },
    async endSession({ session }) { return { session: session!, active: false } },
    async shutdown() {},
    uniffiDestroy() {},
  }, () => ({ accessibility: true, screenRecording: true }))
  const assert = mock(async () => {})
  const resolve = mock(async () => [app])
  const verify = mock(async (apps: App[]) => apps)
  const platform = {
    resolve, verify,
    installed: mock(async () => [{ appId: app.appId, name: app.name }]),
  }
  const streams = fakeStreams()
  const framesLog: string[] = []
  const decisions = [...(options.decisions ?? [])]
  const modelInputs: Array<{ recentActions: unknown[]; feedback?: string; frame: { width: number; height: number } }> = []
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
    ...options.realtime,
  }
  const desktop = createDesktop(
    { assert }, driver, platform, [], undefined, streams.manager, realtimeOptions,
  )
  const tools: Record<string, { execute: (input: unknown, call: ToolContext) => Promise<Result> }> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as never } })
  async function call(name: string, input: unknown, id = "session-A", signal = new AbortController().signal) {
    const context = { sessionID: id, agent: "test", messageID: "msg", id: "call", signal } as ToolContext
    return tools[name]!.execute(input, context)
  }
  return {
    desktop, driver, call, tools, assert, resolve, verify, streams,
    windowStateInputs, framesLog, modelInputs, callTool,
  }
}

test("parseRealtimeAction validates the whitelist, bounds, unknown fields and wait limit", () => {
  expect(parseRealtimeAction('{"action":"click","x":10,"y":20,"thought":"ok"}', { width: 100, height: 100 }))
    .toEqual({ action: "click", x: 10, y: 20, thought: "ok" })
  expect(parseRealtimeAction({ action: "scroll", x: 1, y: 2, direction: "down", by: "line" }, { width: 100, height: 100 }))
    .toMatchObject({ action: "scroll", direction: "down", by: "line" })
  expect(() => parseRealtimeAction({ action: "click", x: 100, y: 0 }, { width: 100, height: 100 }))
    .toThrow(InvalidRealtimeAction)
  expect(() => parseRealtimeAction({ action: "click", x: 1, y: 2, extra: true }, { width: 100, height: 100 }))
    .toThrow(/动作非法/)
  expect(() => parseRealtimeAction({ action: "wait", ms: 2001 }, { width: 100, height: 100 })).toThrow()
  expect(() => parseRealtimeAction({ action: "type", text: "a\0b" }, { width: 100, height: 100 })).toThrow()
  expect(() => parseRealtimeAction("```json\n{}\n```", { width: 100, height: 100 })).toThrow(/JSON/)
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
  expect(f.windowStateInputs.length).toBeGreaterThanOrEqual(2)
  expect(f.windowStateInputs.every(input => input.includeScreenshot === false)).toBe(true)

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
  expect(f.modelInputs[1]!.recentActions[0]).toMatchObject({ action: "click", result: "unverifiable" })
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
    const content = received?.body.messages[1]?.content ?? []
    const image = content.find(part => part.type === "image_url")
    expect(image?.image_url?.url).toBe("data:image/jpeg;base64,AQID")
  } finally {
    await server.stop(true)
  }
})

test("createRealtimeFrameSource requires a preview or signaling URL", async () => {
  await expect(createRealtimeFrameSource({ fps: 2 })).rejects.toMatchObject({ code: "invalid_arguments" })
})
