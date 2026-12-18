import { expect, mock, test } from "bun:test"
import type { Info, Result, ToolContext } from "@opencode/plugin/promise/tool"
import type { GetWindowStateInput, SessionOutput, StartSessionOutput, WindowStateOutput } from "@trycua/cua-driver"
import { createDesktop } from "../src/desktop"
import { DesktopDriver, windowsImageSize } from "../src/driver"
import { DesktopError } from "../src/errors"
import type { App } from "../src/helper"

const app: App = {
  appId: "win32:exe:C:\\Demo\\Pair.exe", name: "Pair", pid: 42, started: "123", dpi: 96,
  windowSize: { width: 400, height: 300 }, windowClass: "Pair", integrity: 8192, hostIntegrity: 8192,
}
const target = { appId: app.appId, pid: app.pid, windowId: "9007199254740993" }
const windowJSON = `{"windows":[
  {"window_id":${target.windowId},"pid":42,"title":"A","bounds":{"width":400,"height":300},"is_on_screen":true},
  {"window_id":43,"pid":42,"title":"B","bounds":{"width":500,"height":400},"is_on_screen":false,"minimized":true},
  {"window_id":44,"pid":7,"title":"other app"},
  {"window_id":45,"pid":42,"kind":"window_sharing_indicator"}
]}`

function state(input: GetWindowStateInput): WindowStateOutput {
  return {
    pid: input.pid, windowId: input.windowId, windowBounds: { x: 4, y: 5, width: 400, height: 300 },
    snapshotId: "s00000001",
    elements: [
      { role: "Button", depth: 1, elementIndex: 0n, elementToken: "s00000001:0", label: "OK" },
      { role: "Edit", depth: 1, elementIndex: 1n, elementToken: "s00000001:1", isPassword: true, value: "private" },
    ],
    observations: [{ role: "Text", depth: 2, label: "Display", parentIndex: 0n }],
    images: input.includeScreenshot ? [{ mimeType: "image/png", dataBase64: "aW1hZ2U=" }] : [],
    screenshotWidth: 800, screenshotHeight: 600,
  }
}

function fixture(
  overrides: Partial<ConstructorParameters<typeof DesktopDriver>[0]> = {},
  mac = false, disabledElectronDragApps: string[] = [],
  typeUnicode?: ConstructorParameters<typeof DesktopDriver>[2], activateEnabled = false,
  streams?: Parameters<typeof createDesktop>[5],
) {
  const events: string[] = []
  const sessions: string[] = []
  const driver = new DesktopDriver({
    async startSession({ session }) {
      sessions.push(session!)
      return { active: true } as StartSessionOutput
    },
    async getSession({ session }) { return { session, state: 0, implicit: false } as SessionOutput },
    async callTool(name, args) {
      expect(name).toBe("list_windows")
      expect(JSON.parse(args)).toEqual({ pid: app.pid, session: sessions[0] })
      return { isError: false, degraded: false, structuredJson: windowJSON, text: "", images: [], rawJson: "" }
    },
    async getWindowState(input) { return state(input) },
    async getDesktopState() { throw new Error("unexpected display capture") },
    async endSession({ session }) {
      events.push(`end:${session}`)
      return { session: session!, active: false }
    },
    async shutdown() { events.push("shutdown") },
    uniffiDestroy() { events.push("destroy") },
    ...overrides,
  }, mac ? () => ({ accessibility: true, screenRecording: true }) : undefined, typeUnicode)
  const assert = mock(async () => {})
  const installed = mock(async () => [{ appId: app.appId, name: app.name }])
  const resolve = mock(async () => [app])
  const verify = mock(async (apps: App[]) => apps)
  const activate = mock(async (_app: App, _windowId: string, _signal: AbortSignal) => {})
  const platform = activateEnabled ? { resolve, verify, installed, activate } : { resolve, verify, installed }
  const desktop = createDesktop({ assert }, driver, platform, disabledElectronDragApps, undefined, streams)
  const tools: Record<string, Info> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
  async function call(name: string, input: unknown, id = "session-A", signal = new AbortController().signal) {
    const context = { sessionID: id, agent: "test", messageID: "msg", id: "call", signal } as ToolContext
    return name === "background" ? desktop.background(input, context) : tools[name].execute(input, context)
  }
  return { desktop, driver, call, tools, assert, resolve, verify, activate, installed, sessions, events }
}

function data(result: Result) {
  const content = result.content!
  return JSON.parse(typeof content === "string" ? content : (content[0] as { text: string }).text)
}

test("the Windows registry exposes 16 tools with strict input schemas", async () => {
  const { call, tools, resolve } = fixture()
  expect(Object.keys(tools).sort()).toEqual([
    "activate", "click", "key", "launch", "realtime_run", "realtime_status", "realtime_stop", "screenshot", "scroll",
    "set_value", "stream_start", "stream_status", "stream_stop", "type", "window_state", "windows",
  ])
  for (const tool of Object.values(tools)) {
    expect(tool.options).toMatchObject({ namespace: "desktop", codemode: true })
    expect(tool.input).toMatchObject({ type: "object", additionalProperties: false })
  }
  for (const input of [{}, { app: "" }, { app: 0 }, { app: "Pair", display: 0 }])
    expect(data(await call("windows", input)).code).toBe("invalid_arguments")
  for (const input of [
    {}, { target, includeTree: false }, { target, includeTree: false, includeScreenshot: false },
    { target: { ...target, windowId: 43 } }, { target: { ...target, windowId: "18446744073709551616" } },
    { target: { ...target, extra: true } }, { target, dx: 1 }, { target, maxElements: 0 },
  ]) expect(data(await call("window_state", input)).code).toBe("invalid_arguments")
  expect(resolve).not.toHaveBeenCalled()
})

test("named tools reject operation overrides, ambiguous locations and unsupported input before authorization", async () => {
  const { call, resolve, assert } = fixture()
  const base = { target, snapshotId: "obs-test" }
  const click = { ...base, elementToken }
  for (const input of [
    base, { ...base, x: 1 }, { ...click, y: 0 }, { ...click, x: 0, y: 0 }, { ...click, count: 2 },
    { ...click, tool: "key", combo: "return" }, { ...click, mode: "auto" }, { ...click, button: "middle" },
    { ...click, delivery_mode: "foreground" }, { ...click, snapshotId: undefined },
  ]) expect(data(await call("click", input)).code).toBe("invalid_arguments")
  expect(data(await call("launch", { app: app.name, tool: "launch" })).code).toBe("invalid_arguments")
  expect(data(await call("type", { ...base, x: 2, y: 2, text: "x" })).code).toBe("invalid_arguments")
  expect(data(await call("key", { ...base, combo: "left" })).code).toBe("invalid_arguments")
  expect(data(await call("scroll", { ...click, amount: 2, by: "page", direction: "down" })).code).toBe("invalid_arguments")
  expect(resolve).not.toHaveBeenCalled()
  expect(assert).not.toHaveBeenCalled()
})

test("reads, launch and all inputs use the same verified desktop permission and propagate rejection", async () => {
  const { call, assert, verify, sessions } = fixture()
  const denial = new Error("desktop denied")
  assert.mockRejectedValue(denial)
  const base = { target, snapshotId: "obs-test", elementToken }
  const requests = {
    windows: { app: app.pid }, window_state: { target }, launch: { app: app.appId },
    click: base, type: { ...base, text: "字" }, set_value: { ...base, value: "8" },
    key: { ...base, combo: "left" }, scroll: { ...base, amount: 1, by: "page", direction: "down" },
  }
  for (const [tool, input] of Object.entries(requests)) {
    await expect(call(tool, input)).rejects.toBe(denial)
    expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "desktop", resources: [app.appId], save: [app.appId],
      metadata: expect.objectContaining({ tool: `desktop_${tool}`, mode: "background" }),
    }))
  }
  expect(verify).not.toHaveBeenCalled()
  expect(sessions).toHaveLength(0)
})

test("macOS foreground delivery checks both grants and keeps the verified window binding", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const { call, tools, assert, verify } = fixture({ callTool }, true)
  expect(tools.screenshot).toBeDefined()
  expect(tools.drag).toBeUndefined()
  verify.mockResolvedValue([{ ...app, focused: true }])
  const { snapshotId, focused } = data(await call("window_state", { target }))
  expect(focused).toBe(true)
  const input = { target, snapshotId, elementToken, mode: "foreground" }
  for (const text of ["文".repeat(17), "🙂".repeat(9), "foo\nbar", "a\tb"]) {
    expect(data(await call("type", { ...input, text }))).toMatchObject({
      code: "foreground_unavailable", mode: "foreground", route: "none", effect: "refused",
    })
  }
  for (const tool of ["set_value", "launch"])
    expect(data(await call(tool, tool === "launch" ? { app: app.name, mode: "foreground" } : { ...input, value: "1" })).code).toBe("invalid_arguments")
  const denial = new Error("foreground denied")
  assert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denial)
  await expect(call("click", input)).rejects.toBe(denial)
  expect(assert).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: "desktop", resources: [app.appId] }))
  expect(assert).toHaveBeenNthCalledWith(3, expect.objectContaining({
    action: "desktop_foreground", resources: [app.appId], save: [app.appId],
    metadata: expect.objectContaining({ mode: "foreground", windowId: target.windowId }),
  }))
  expect(callTool).not.toHaveBeenCalled()
  expect(data(await call("click", input)).mode).toBe("foreground")
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("click")
  expect(json).toContain(`"window_id":${target.windowId}`)
  expect(JSON.parse(json)).toMatchObject({ target: { kind: "window", pid: target.pid }, delivery_mode: "foreground", element_token: elementToken })
})

for (const mac of [true, false]) test(`${mac ? "macOS" : "Windows"} foreground pixel clicks admit one verified Shift modifier`, async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const { call, verify, assert } = fixture({ callTool }, mac)
  verify.mockResolvedValue([{ ...app, focused: true }])
  const { snapshotId } = data(await call("window_state", { target, includeScreenshot: true }))
  const base = { target, snapshotId, mode: "foreground", modifiers: ["shift"] }
  const click = { ...base, x: 52, y: 47 }
  for (const request of [
    { ...base, elementToken }, { ...click, mode: undefined }, { ...click, mode: "background" },
    { ...click, modifiers: [] }, { ...click, modifiers: ["cmd"] }, { ...click, modifiers: ["shift", "shift"] },
    { ...click, modifier: ["shift"] },
  ]) expect(data(await call("click", request)).code).toBe("invalid_arguments")
  expect(assert).toHaveBeenCalledTimes(1)
  expect(callTool).not.toHaveBeenCalled()
  expect(data(await call("click", click)).mode).toBe("foreground")
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("click")
  expect(JSON.parse(json)).toMatchObject({ delivery_mode: "foreground", modifier: ["shift"], x: 52, y: 47 })
  if (!mac) expect(verify).toHaveBeenLastCalledWith([app], target.windowId, expect.any(AbortSignal), { x: 25, y: 23 })
})

test("Windows requires focus at observation, after approval and at delivery, never auto-activates", async () => {
  const callTool = mock(async () => reply({}))
  const { call, verify, assert, activate } = fixture({ callTool }, false, [], undefined, true)
  const focused = { ...app, focused: true }
  const input = { target, mode: "foreground", elementToken, combo: "left" }
  for (const stage of [0, 1, 2]) {
    verify.mockResolvedValueOnce([stage === 0 ? app : focused])
    const { snapshotId } = data(await call("window_state", { target }))
    verify.mockResolvedValueOnce([stage === 1 ? app : focused])
    if (stage === 2) verify.mockResolvedValueOnce([{ ...app, focused: false }])
    const key = { ...input, snapshotId }
    expect(data(await call("key", key))).toMatchObject({ code: "target_focus_unconfirmed", effect: "refused" })
    expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({ action: "desktop_foreground", resources: [app.appId] }))
    expect(data(await call("key", key)).code).toBe("stale_snapshot")
  }
  expect(activate).not.toHaveBeenCalled()
  expect(callTool).not.toHaveBeenCalled()
})

test("Windows foreground input requires a safe control, a single text batch and allowed chords", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const { call, verify } = fixture({ callTool, async getWindowState(input) {
    const frame = state(input)
    frame.elements![0].role = "Edit"
    return frame
  } })
  verify.mockResolvedValue([{ ...app, focused: true }])
  const { snapshotId } = data(await call("window_state", { target }))
  const base = { target, mode: "foreground", elementToken, snapshotId }
  for (const text of ["文".repeat(17), "🙂".repeat(9), "a\r", "b\n", "a\tb"])
    expect(data(await call("type", { ...base, text })).code).toBe("foreground_unavailable")
  expect(data(await call("type", { ...base, elementToken: "s00000001:1", text: "x" })).code).toBe("foreground_unavailable")
  expect(data(await call("key", { ...base, combo: "alt+tab" })).code).toBe("foreground_unavailable")
  expect(data(await call("scroll", { ...base, by: "page", amount: 1, direction: "down" })).code).toBe("foreground_unavailable")
  expect(callTool).not.toHaveBeenCalled()
  const text = "中文".repeat(8)
  expect(data(await call("type", { ...base, text })).mode).toBe("foreground")
  expect(JSON.parse(callTool.mock.calls[0][1])).toMatchObject({
    text, literal: true, delay_ms: 0, delivery_mode: "foreground", element_token: elementToken,
  })
  const fresh = data(await call("window_state", { target }))
  expect(data(await call("key", { ...base, snapshotId: fresh.snapshotId, combo: "shift+left" })).mode).toBe("foreground")
  expect(JSON.parse(callTool.mock.calls[1][1])).toMatchObject({ keys: ["shift", "left"], element_token: elementToken })
})

const windowsChat = { ...app, appId: "win32:exe:C:\\Program Files\\Tencent\\Weixin\\Weixin.exe", focused: true }
const chatWindow = { ...target, appId: windowsChat.appId }
const chatInput = { target: chatWindow, mode: "foreground", method: "unicode", text: " 你好🙂 " }

test("Windows activation restores only the selected WeChat window after both permissions", async () => {
  const callTool = mock(async () => reply({}))
  const post = mock(async () => ({ posted: 0 }))
  const f = fixture({ callTool }, false, [], post, true)
  expect(fixture({}, true).tools.activate).toBeUndefined()
  const request = { target: chatWindow, mode: "foreground" }
  for (const change of [{ mode: undefined }, { mode: "background" }, { target }, { text: "x" }])
    expect(data(await f.call("activate", { ...request, ...change })).code).toBe("invalid_arguments")
  expect(f.resolve).not.toHaveBeenCalled()
  expect(data(await f.call("activate", request)).code).toBe("target_changed")
  f.resolve.mockResolvedValue([windowsChat])
  const denied = new Error("foreground denied")
  f.assert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied)
  await expect(f.call("activate", request)).rejects.toBe(denied)
  expect(f.activate).not.toHaveBeenCalled()
  expect(f.verify).not.toHaveBeenCalled()
  let restored = false
  f.activate.mockImplementation(async () => { restored = true })
  f.verify.mockImplementation(async apps => {
    if (!restored) throw new DesktopError("window_not_visible", "minimized")
    return apps
  })
  const result = data(await f.call("activate", request))
  expect(result).toMatchObject({ target: chatWindow, focused: true, snapshotId: expect.any(String) })
  expect(f.assert).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "desktop_foreground", resources: [chatWindow.appId],
    metadata: expect.objectContaining({ tool: "desktop_activate", windowId: chatWindow.windowId }),
  }))
  expect(f.activate).toHaveBeenCalledTimes(1)
  expect(f.activate).toHaveBeenCalledWith(windowsChat, chatWindow.windowId, expect.any(AbortSignal))
  expect(f.verify).toHaveBeenCalledWith([windowsChat], chatWindow.windowId, expect.any(AbortSignal))
  expect(callTool).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

test("Windows activation that fails to obtain focus invalidates the previous snapshot and stops", async () => {
  const post = mock(async () => ({ posted: 2 }))
  const f = fixture({}, false, [], post, true)
  f.resolve.mockResolvedValue([windowsChat])
  const { snapshotId } = data(await f.call("window_state", { target: chatWindow }))
  f.verify.mockResolvedValueOnce([{ ...windowsChat, focused: false }])
  expect(data(await f.call("activate", { target: chatWindow, mode: "foreground" }))).toMatchObject({
    code: "target_focus_unconfirmed", next: expect.stringContaining("停止输入"),
  })
  expect(data(await f.call("type", { ...chatInput, snapshotId })).code).toBe("stale_snapshot")
  expect(f.activate).toHaveBeenCalledTimes(1)
  expect(post).not.toHaveBeenCalled()
})

test("Windows WeChat can type into a focused, tokenless window once with both grants", async () => {
  const post = mock(async () => ({ posted: 5 }))
  const callTool = mock(async () => reply({}))
  const f = fixture({ callTool, async getWindowState(input) {
    return { ...state(input), elements: [], observations: [{ role: "Window", depth: 0 }], degraded: true }
  } }, false, [], post, true)
  f.resolve.mockResolvedValue([windowsChat])
  expect(f.tools.type.input).toMatchObject({
    properties: { method: { const: "unicode" } }, else: { required: ["elementToken"] },
    then: { required: ["mode"], not: { required: ["elementToken"] } },
  })
  const tree = data(await f.call("window_state", { target: chatWindow }))
  expect(tree).toMatchObject({ focused: true, elements: [], degraded: true })
  const request = { ...chatInput, snapshotId: tree.snapshotId }
  const denial = new Error("foreground denied")
  f.assert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denial)
  await expect(f.call("type", request)).rejects.toBe(denial)
  expect(post).not.toHaveBeenCalled()
  expect(data(await f.call("type", request))).toMatchObject({
    mode: "foreground", method: "unicode", effect: "unverifiable", route: "global_input", posted: 5,
  })
  expect(f.assert).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "desktop_foreground", resources: [chatWindow.appId],
  }))
  expect(JSON.stringify(f.assert.mock.calls)).not.toContain(chatInput.text)
  expect(post).toHaveBeenCalledWith(chatWindow.pid, chatWindow.windowId, chatInput.text, expect.any(AbortSignal))
  expect(data(await f.call("type", request)).code).toBe("stale_snapshot")
  expect(post).toHaveBeenCalledTimes(1)
  expect(f.activate).not.toHaveBeenCalled()
  expect(callTool).not.toHaveBeenCalled()
})

test("Windows tokenless Unicode is explicit, WeChat-only and cannot carry keys or coordinates", async () => {
  const f = fixture()
  const input = { ...chatInput, snapshotId: "obs-test" }
  for (const change of [
    { mode: undefined }, { mode: "background" }, { method: undefined }, { method: "paste" },
    { elementToken }, { x: 10, y: 5 }, { target }, { text: "" }, { text: "\0" },
    ...["com.tencent.xinWeChat", "win32:aumid:Weixin!Weixin", "win32:exe:C:\\WeChatAppEx.exe",
      "win32:exe:C:\\NotWeixin.exe", "win32:exe:C:\\WeChat.exe\\Pair.exe"].map(appId => ({ target: { ...target, appId } })),
  ]) expect(data(await f.call("type", { ...input, ...change })).code).toBe("invalid_arguments")
  for (const text of ["a\r", "a\n", "\t", "\b", "\u001b", "\u2028", "\u2029", "\ud800", "🙂".repeat(8) + "x"])
    expect(data(await f.call("type", { ...input, text })).code).toBe("foreground_unavailable")
  expect(data(await f.call("key", { target: chatWindow, snapshotId: "obs-test", combo: "return" })).code)
    .toBe("invalid_arguments")
  expect(f.resolve).not.toHaveBeenCalled()
  expect(f.assert).not.toHaveBeenCalled()
})

test("Windows WeChat stops on lost focus or partial delivery and never activates or replays", async () => {
  const post = mock(async () => ({ posted: 0, partial: true, code: "helper_failed" }))
  const f = fixture({}, false, [], post, true)
  f.resolve.mockResolvedValue([windowsChat])
  const observe = async () => data(await f.call("window_state", { target: chatWindow })).snapshotId
  const request = { ...chatInput, snapshotId: await observe() }
  f.verify.mockResolvedValueOnce([windowsChat]).mockResolvedValueOnce([{ ...windowsChat, focused: false }])
  expect(data(await f.call("type", request))).toMatchObject({ code: "target_focus_unconfirmed", effect: "refused" })
  expect(data(await f.call("type", request)).code).toBe("stale_snapshot")
  expect(post).not.toHaveBeenCalled()
  request.snapshotId = await observe()
  expect(data(await f.call("type", request))).toMatchObject({
    effect: "unverifiable", code: "helper_failed", posted: 0, partial: true, next: expect.stringContaining("不要自动重放"),
  })
  expect(data(await f.call("type", request)).code).toBe("stale_snapshot")
  expect(post).toHaveBeenCalledTimes(1)
  expect(f.activate).not.toHaveBeenCalled()
})

test("Windows video pixels initialize the native screenshot context without publishing an image", async () => {
  expect(windowsImageSize(1402, 222)).toEqual({ width: 1279, height: 201 })
  const streams = {
    activeWindowStream: () => ({ phase: "connected", width: 398, height: 298, connected: true, framesSent: 2 }),
  } as unknown as Parameters<typeof createDesktop>[5]
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const getWindowState = mock(async (input: GetWindowStateInput): Promise<WindowStateOutput> =>
    ({ ...state(input), screenshotWidth: 398, screenshotHeight: 298 }))
  const { call } = fixture({ callTool, getWindowState }, false, [], undefined, false, streams)
  const tree = data(await call("window_state", { target }))
  expect(tree.image).toBeUndefined()
  const base = { target, snapshotId: tree.snapshotId, coordinateSpace: "video-frame", x: 103, y: 67 }
  expect(data(await call("click", base)).effect).toBe("unverifiable")
  expect(getWindowState.mock.calls[1][0]).toMatchObject({
    includeScreenshot: true, includeAccessibilityTree: false, session: getWindowState.mock.calls[0][0].session,
  })
  expect(JSON.parse(callTool.mock.calls[0][1])).toMatchObject({ x: 103, y: 67, delivery_mode: "background" })
  const next = data(await call("window_state", { target }))
  getWindowState.mockImplementationOnce(async input => ({ ...state(input), screenshotFrameValid: false }))
  expect(data(await call("click", { ...base, snapshotId: next.snapshotId })).code).toBe("coordinate_mismatch")
  expect(callTool).toHaveBeenCalledTimes(1)
})

test("foreground requires a fresh focused observation and stops if the window loses focus during approval", async () => {
  const callTool = mock(async () => reply({}))
  const { call, verify, assert } = fixture({ callTool }, true)
  const input = { target, elementToken, mode: "foreground", combo: "left" }
  const first = data(await call("window_state", { target }))
  verify.mockResolvedValue([{ ...app, focused: true }])
  expect(data(await call("key", { ...input, snapshotId: first.snapshotId })).code).toBe("target_focus_unconfirmed")
  const fresh = data(await call("window_state", { target }))
  assert.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    verify.mockResolvedValueOnce([{ ...app, focused: false }])
  })
  const request = { ...input, snapshotId: fresh.snapshotId }
  expect(data(await call("key", request))).toMatchObject({
    mode: "foreground", effect: "refused", route: "none", code: "target_focus_unconfirmed",
  })
  expect(data(await call("key", request)).code).toBe("stale_snapshot")
  expect(callTool).not.toHaveBeenCalled()
})

test("authorized foreground input activates the target window before dispatch", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat" }
  const win = { appId: wechat.appId, pid: wechat.pid, windowId: "43" }
  const post = mock(async () => ({ posted: 2 }))
  const callTool = mock(async () => reply({}))
  const { call, resolve, verify, activate } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    return result
  } }, true, [], post, true)
  resolve.mockResolvedValue([wechat])
  let focused = false
  verify.mockImplementation(async (apps: App[]) => apps.map(item => ({ ...item, focused })))
  activate.mockImplementation(async () => { focused = true })
  const tree = data(await call("window_state", { target: win }))
  expect(tree.focused).toBe(false)
  const input = { target: win, snapshotId: tree.snapshotId, elementToken, mode: "foreground", method: "unicode", text: "你好" } as const
  expect(data(await call("type", input))).toMatchObject({ method: "unicode", posted: 2, effect: "unverifiable" })
  expect(activate).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith(win.pid, win.windowId, "你好", expect.any(AbortSignal))
  expect(callTool).not.toHaveBeenCalled()
})

test("foreground activation failure stops without dispatch and invalidates the observation", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat" }
  const win = { appId: wechat.appId, pid: wechat.pid, windowId: "43" }
  const post = mock(async () => ({ posted: 2 }))
  const { call, resolve, verify, activate } = fixture({ async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    return result
  } }, true, [], post, true)
  resolve.mockResolvedValue([wechat])
  verify.mockImplementation(async (apps: App[]) => apps.map(item => ({ ...item, focused: false })))
  activate.mockRejectedValueOnce(new DesktopError("target_focus_unconfirmed", "cannot focus"))
  const tree = data(await call("window_state", { target: win }))
  const input = { target: win, snapshotId: tree.snapshotId, elementToken, mode: "foreground", method: "unicode", text: "你好" } as const
  expect(data(await call("type", input))).toMatchObject({
    code: "target_focus_unconfirmed", effect: "refused", next: expect.stringContaining("停止输入"),
  })
  expect(post).not.toHaveBeenCalled()
  expect(data(await call("type", input)).code).toBe("stale_snapshot")
  expect(activate).toHaveBeenCalledTimes(1)
})

test("primary display capture has an independent grant and no input or snapshot capability", async () => {
  const getDesktopState = mock(async () => ({
    ...reply({ display: "primary", screenshot_width: 800, screenshot_height: 500, capture_id: "private" }),
    images: [{ mimeType: "image/png", dataBase64: "aW1hZ2U=" }],
  }))
  const { call, assert, resolve } = fixture({ getDesktopState }, true)
  const input = { mode: "foreground", display: "primary" }
  expect(data(await call("screenshot", { ...input, display: "secondary" })).code).toBe("unsupported_display")
  for (const bad of [{ display: "primary" }, { ...input, target }, { ...input, mode: "background" }])
    expect(data(await call("screenshot", bad)).code).toBe("invalid_arguments")
  expect(assert).not.toHaveBeenCalled()
  const denial = new Error("display denied")
  assert.mockRejectedValueOnce(denial)
  await expect(call("screenshot", input)).rejects.toBe(denial)
  expect(getDesktopState).not.toHaveBeenCalled()
  const result = await call("screenshot", input)
  expect(data(result)).toEqual({ ...input, image: { width: 800, height: 500, coordinateSpace: "desktop-image" } })
  expect(assert).toHaveBeenCalledTimes(2)
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "desktop_display", resources: ["primary"], save: ["primary"],
  }))
  expect(resolve).not.toHaveBeenCalled()
  expect(getDesktopState).toHaveBeenCalledWith(expect.objectContaining({ maxImageDimension: 1280 }), expect.anything())
  expect(data(await call("click", { target, snapshotId: "private", x: 1, y: 2 })).code).toBe("stale_snapshot")
})

test("ambiguous, sensitive and forged identities do not prompt or read window content", async () => {
  const { call, resolve, assert, verify, sessions } = fixture()
  resolve.mockResolvedValueOnce([app, { ...app, appId: "win32:exe:D:\\Pair.exe", pid: 73 }])
  const result = data(await call("windows", { app: "Pair" }))
  expect(result.code).toBe("window_ambiguous")
  expect(Object.keys(result.candidates[0]).sort()).toEqual(["appId", "name"])
  for (const appId of ["COM.APPLE.PASSWORDS", "win32:exe:C:\\Tools\\KeePassXC.exe", "win32:aumid:windows.immersivecontrolpanel_abc!App"]) {
    resolve.mockResolvedValueOnce([{ ...app, appId }])
    expect(data(await call("windows", { app: "Pair" })).code).toBe("sensitive_app")
  }
  expect(data(await call("window_state", { target: { ...target, appId: "forged" } })).code).toBe("target_changed")
  expect(assert).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
  expect(sessions).toHaveLength(0)
})

test("permission denials propagate and an ownership change after approval stops observation", async () => {
  const { call, assert, verify, sessions } = fixture()
  const denial = new Error("OpenCode permission rejection")
  assert.mockRejectedValueOnce(denial)
  await expect(call("windows", { app: app.pid })).rejects.toBe(denial)
  expect(verify).not.toHaveBeenCalled()
  verify.mockRejectedValueOnce(new DesktopError("target_changed", "ownership changed"))
  expect(data(await call("window_state", { target })).code).toBe("target_changed")
  expect(assert).toHaveBeenCalledWith(expect.objectContaining({ action: "desktop", resources: [app.appId], save: [app.appId] }))
  expect(verify).toHaveBeenCalledWith([app], target.windowId, expect.any(AbortSignal))
  expect(sessions).toHaveLength(0)
})

test("pending permission does not occupy the queue; window IDs survive the JSON/SDK round trip", async () => {
  const seen: GetWindowStateInput[] = []
  const { call, assert, sessions } = fixture({
    async getWindowState(input) {
      seen.push(input)
      return state(input)
    },
  })
  const grant = Promise.withResolvers<void>()
  assert.mockReturnValueOnce(grant.promise)
  const waiting = call("window_state", { target })
  const list = data(await call("windows", { app: app.name }))
  expect(list.windows.map((w: { title: string }) => w.title)).toEqual(["A", "B"])
  expect(list.windows[0].target).toEqual(target)
  expect(list.windows[1].minimized).toBe(true)
  expect(list.hint).toContain("visible:false")
  grant.resolve()
  const observed = data(await waiting)
  expect(seen[0]).toMatchObject({
    pid: 42, windowId: 9007199254740993n, session: sessions[0], includeScreenshot: false,
    includeAccessibilityTree: true, treeFormat: "elements", maxElements: 120,
  })
  expect(observed.elements[1].value).toBeUndefined()
  expect(observed.observations[0].parentIndex).toBe("0")
  expect(observed.image).toBeUndefined()
})

test("snapshot scope, returned tokens and image-only refresh are independent of a reused Driver ID", async () => {
  const { driver, desktop, call, sessions, events } = fixture()
  const first = data(await call("window_state", { target, maxElements: 1 }))
  const lookup = (id: string, snapshotId: string, identity = app, windowId = target.windowId) =>
    driver.snapshot(id, identity, windowId, snapshotId)
  expect(first.truncated).toBe(true)
  expect([...lookup("session-A", first.snapshotId).tokens.keys()]).toEqual(["s00000001:0"])
  const second = data(await call("window_state", { target }, "session-B"))
  expect(sessions[0]).not.toBe(sessions[1])
  expect(() => lookup("session-A", second.snapshotId)).toThrow(DesktopError)
  expect(() => lookup("session-A", first.snapshotId, app, "43")).toThrow(DesktopError)
  expect(() => lookup("session-A", first.snapshotId, { ...app, dpi: 144 })).toThrow(DesktopError)
  expect(() => lookup("session-A", first.snapshotId, { ...app, started: "456" })).toThrow(DesktopError)
  const result = await call("window_state", { target, includeTree: false, includeScreenshot: true })
  const image = data(result)
  expect(image.snapshotId).not.toBe(first.snapshotId)
  expect(image.elements).toBeUndefined()
  expect(image.image).toEqual({ width: 800, height: 600, coordinateSpace: "window-image" })
  expect(result.content![1]).toMatchObject({ type: "file", uri: "data:image/png;base64,aW1hZ2U=" })
  expect(lookup("session-A", image.snapshotId).tokens.size).toBe(0)
  expect(() => lookup("session-A", first.snapshotId)).toThrow(DesktopError)
  await desktop.endSession("session-A")
  expect(() => lookup("session-A", image.snapshotId)).toThrow(DesktopError)
  expect(lookup("session-B", second.snapshotId).id).toBe(second.snapshotId)
  await desktop.dispose()
  expect(events).toEqual([`end:${sessions[0]}`, `end:${sessions[1]}`, "shutdown", "destroy"])
})

test("cancelled waiters leave immediately; unloading waits for the running read and closes its session", async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const { call, desktop, events, sessions, verify, assert } = fixture({
    async getWindowState(input, opts) {
      entered.resolve(opts!.signal)
      await finish.promise
      return state(input)
    },
  })
  const reading = call("window_state", { target })
  const running = await entered.promise
  const queued = new AbortController()
  const approved = Promise.withResolvers<void>()
  assert.mockImplementationOnce(async () => approved.resolve())
  const waiting = call("windows", { app: 42 }, "session-B", queued.signal)
  await approved.promise
  queued.abort()
  expect(data(await waiting).code).toBe("cancelled")
  expect(verify).toHaveBeenCalledTimes(1)
  const closing = desktop.dispose()
  expect(running.aborted).toBe(true)
  expect(events).toHaveLength(0)
  finish.resolve()
  expect(data(await reading).code).toBe("cancelled")
  await closing
  expect(events).toEqual([`end:${sessions[0]}`, "shutdown", "destroy"])
  expect(data(await call("windows", { app: 42 })).code).toBe("cancelled")
})

test("native refusal and response target mismatch cannot publish a snapshot", async () => {
  const { call } = fixture({
    async callTool() {
      return { isError: true, errorCode: "permission_denied", text: "denied", images: [], rawJson: "", degraded: false }
    },
    async getWindowState(input) { return { ...state(input), windowId: 1n } },
  })
  expect(data(await call("windows", { app: 42 })).code).toBe("permission_denied")
  expect(data(await call("window_state", { target })).code).toBe("target_changed")
})

test("hidden or offscreen windows report actionable visibility errors instead of target_changed", async () => {
  const { call, verify } = fixture()
  verify.mockRejectedValueOnce(new DesktopError("window_not_visible", "hidden"))
  expect(data(await call("window_state", { target }))).toMatchObject({
    code: "window_not_visible", next: expect.stringContaining("visible:false"),
  })
})

test("macOS owner mismatch and missing-window errors do not expose other window metadata", async () => {
  for (const errorCode of ["window_owner_pid_mismatch", "window_id_not_found"]) {
    const { call } = fixture({
      async getWindowState() { throw { tag: "Tool", inner: { errorCode, message: "another app" } } },
    }, true)
    const result = data(await call("window_state", { target }))
    expect(result.code).toBe("target_changed")
    expect(result.reason).not.toContain("another app")
  }
})

test("UTF-8 byte limits exclude hidden tokens; a changed window size invalidates the observation", async () => {
  const original = { ...app, windowSize: { width: 900, height: 600 } }
  const { call, driver, verify } = fixture({
    async getWindowState(input) {
      return {
        ...state(input),
        elements: Array.from({ length: 120 }, (_, i) => ({
          role: "Button", depth: 1, elementIndex: BigInt(i), elementToken: `s00000001:${i}`, label: "计算器".repeat(80),
        })),
        windowBounds: { x: 0, y: 0, ...original.windowSize },
      }
    },
  })
  verify.mockResolvedValueOnce([original])
  const tree = data(await call("window_state", { target }))
  expect(tree.truncated).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(tree.elements))).toBeLessThanOrEqual(30 * 1024)
  const lookup = () => driver.snapshot("session-A", original, target.windowId, tree.snapshotId)
  expect(lookup().tokens.size).toBe(tree.elements.length)
  expect(lookup().tokens.has("s00000001:119")).toBe(false)
  await call("windows", { app: 42 })
  expect(lookup).toThrow(DesktopError)
})

test("an interrupted native start is ended even when the SDK rejects before returning its result", async () => {
  const controller = new AbortController()
  const { call, events } = fixture({
    async startSession() {
      controller.abort()
      throw new DOMException("Rust future aborted", "AbortError")
    },
  })
  expect(data(await call("windows", { app: 42 }, "session-A", controller.signal)).code).toBe("cancelled")
  expect(events).toEqual([expect.stringMatching(/^end:oc-/)])
})

test("a rejected screenshot frame cannot be published; macOS tree-only snapshots track the verified size", async () => {
  const { call, driver } = fixture({
    async getWindowState(input) { return { ...state(input), windowBounds: undefined, screenshotFrameValid: false } },
  }, true)
  const image = await call("window_state", { target, includeScreenshot: true, includeTree: false })
  expect(data(image).code).toBe("coordinate_mismatch")
  const both = await call("window_state", { target, includeScreenshot: true })
  expect(typeof both.content).toBe("string")
  expect(data(both).screenshotError).toBeDefined()
  const tree = data(await call("window_state", { target }))
  const lookup = (identity: App) => driver.snapshot("session-A", identity, target.windowId, tree.snapshotId)
  expect(lookup(app).size).toEqual({ width: 400, height: 300 })
  expect(() => lookup({ ...app, windowSize: { width: 500, height: 300 } })).toThrow(DesktopError)
  expect(() => lookup(app)).toThrow(DesktopError)
})

function reply(data: object, isError = false) {
  return { structuredJson: JSON.stringify(data), isError, text: "fixture", rawJson: "", images: [], degraded: false }
}

const elementToken = "s00000001:0"

test("internal actions reject mixed addresses, implicit targets, SDK flags, foreground and arbitrary launches", async () => {
  const { call, resolve } = fixture()
  const click = { tool: "click", target, snapshotId: "obs-test", elementToken }
  for (const request of [
    { ...click, target: undefined }, { ...click, snapshotId: undefined }, { ...click, elementToken: undefined },
    { ...click, x: 0, y: 0 }, { ...click, x: 1, elementToken: undefined }, { ...click, mode: "foreground" },
    { ...click, delivery_mode: "foreground" }, { ...click, modifiers: ["shift"] }, { ...click, tool: "run_steps" },
    { ...click, tool: "scroll", dx: 0, dy: 1 }, { tool: "launch", app: "C:\\pair.exe" },
    { tool: "launch", app: 42 }, { tool: "launch", app: "42" }, { tool: "launch", app: "+42" },
    { tool: "launch", app: "Pair --flag" }, { tool: "launch", app: "Pair", args: ["--flag"] },
  ]) expect(data(await call("background", request)).code).toBe("invalid_arguments")
  expect(resolve).not.toHaveBeenCalled()
})

test("an approval cannot outlive a newer observation and an OpenCode rejection propagates", async () => {
  const callTool = mock(async () => reply({}))
  const { call, assert } = fixture({ callTool })
  const { snapshotId } = data(await call("window_state", { target }))
  const click = { tool: "click", target, snapshotId, elementToken }
  const denial = new Error("denied")
  assert.mockRejectedValueOnce(denial)
  await expect(call("background", click)).rejects.toBe(denial)
  const grant = Promise.withResolvers<void>()
  assert.mockReturnValueOnce(grant.promise)
  const waiting = call("background", click)
  await call("window_state", { target })
  grant.resolve()
  expect(data(await waiting)).toMatchObject({ code: "stale_snapshot", effect: "refused", route: "none" })
  expect(callTool).not.toHaveBeenCalled()
})

test("the exact session, u64 window and image pixels are preserved; no fallback or replay on refusal", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({
    effect: "refused", code: "background_occluded", suggestion: "retry in foreground",
  }, true))
  const { call, sessions } = fixture({ callTool })
  const { snapshotId } = data(await call("window_state", { target, includeTree: false, includeScreenshot: true }))
  const click = { tool: "click", target, snapshotId, x: 799, y: 599 }
  expect(data(await call("background", click, "other")).code).toBe("stale_snapshot")
  expect(data(await call("background", { ...click, x: 800 })).code).toBe("coordinate_mismatch")
  expect(data(await call("background", { tool: "click", target, snapshotId, elementToken })).code).toBe("stale_snapshot")
  expect(data(await call("background", click))).toMatchObject({ mode: "background", effect: "refused", code: "background_occluded" })
  expect(data(await call("background", click)).code).toBe("stale_snapshot")
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("click")
  expect(json).toContain(`"window_id":${target.windowId}`)
  expect(JSON.parse(json)).toMatchObject({
    session: sessions[0], delivery_mode: "background", target: { kind: "window", pid: app.pid }, x: 799, y: 599,
  })
})

test("wrong tokens, missing pixels, higher integrity and expired native sessions stop before input", async () => {
  const callTool = mock(async () => reply({}))
  const { call, verify, sessions } = fixture({
    callTool,
    async getSession() { throw { tag: "Tool", inner: { errorCode: "session_not_started", message: "expired" } } },
  })
  const { snapshotId } = data(await call("window_state", { target, maxElements: 1 }))
  const click = { tool: "click", target, snapshotId, elementToken }
  expect(data(await call("background", { ...click, elementToken: "s00000001:1" })).code).toBe("stale_snapshot")
  expect(data(await call("background", { tool: "click", target, snapshotId, x: 0, y: 0 })).code).toBe("coordinate_mismatch")
  verify.mockResolvedValueOnce([{ ...app, integrity: 12288 }])
  expect(data(await call("background", click)).code).toBe("background_uipi_blocked")
  expect(data(await call("background", click)).code).toBe("stale_snapshot")
  await call("window_state", { target })
  expect(sessions).toHaveLength(2)
  expect(callTool).not.toHaveBeenCalled()
})

test("Windows checks the authorized HWND class before token and pixel clicks, even for a renamed host", async () => {
  const callTool = mock(async () => reply({ effect: "unverifiable" }))
  const { call, verify } = fixture({ callTool })
  const { snapshotId } = data(await call("window_state", { target, includeScreenshot: true }))
  for (const windowClass of ["Chrome_WidgetWin_1", "CefBrowserWindow", null]) {
    for (const location of [{ elementToken }, { x: 20, y: 30 }]) {
      verify.mockResolvedValueOnce([{ ...app, windowClass }])
      expect(data(await call("background", { tool: "click", target, snapshotId, ...location }))).toMatchObject({
        code: "background_unavailable", route: "none", effect: "refused",
      })
    }
  }
  expect(callTool).not.toHaveBeenCalled()
})

test("video-frame pixel coordinates refresh from a tree-only snapshot and map onto the window image grid", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const windowStates: GetWindowStateInput[] = []
  type ActiveStream = {
    streamId: string; phase: string; width: number; height: number; connected: boolean; framesSent: number
  }
  const activeWindowStream = mock((): ActiveStream | undefined => ({
    streamId: "stream-1", phase: "connected", width: 640, height: 360, connected: true, framesSent: 3,
  }))
  const streams = {
    activeWindowStream, async endSession() {}, async dispose() {},
  } as unknown as Parameters<typeof createDesktop>[5]
  const { call, assert } = fixture({
    callTool,
    async getWindowState(input) {
      windowStates.push(input)
      const result = state(input)
      if (input.includeScreenshot && input.includeAccessibilityTree === false) {
        result.screenshotWidth = 533
        result.screenshotHeight = 400
      }
      return result
    },
  }, true, [], undefined, false, streams)
  const tree = data(await call("window_state", { target }))
  const base = { target, snapshotId: tree.snapshotId, coordinateSpace: "video-frame" }
  expect(data(await call("click", { ...base, x: 160, y: 90 }))).toMatchObject({ mode: "background", effect: "unverifiable" })
  expect(callTool).toHaveBeenCalledTimes(1)
  // macOS 的 Driver 像素点击同样需要会话内截图上下文；树读取后只在本机补取定位图，不改变模型看到的快照。
  expect(windowStates).toHaveLength(2)
  expect(windowStates[0]).toMatchObject({ includeAccessibilityTree: true, includeScreenshot: false })
  expect(windowStates[1]).toMatchObject({ includeAccessibilityTree: false, includeScreenshot: true })
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("click")
  // 窗口 400×300 @96dpi -> 533×400 窗口图像网格；640×360 视频帧中心映射到 (133,100)。
  expect(JSON.parse(json)).toMatchObject({ x: 133, y: 100 })
  expect(activeWindowStream).toHaveBeenCalledWith("session-A", { pid: app.pid, windowId: target.windowId })
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({ action: "desktop", metadata: expect.objectContaining({ tool: "desktop_click" }) }))

  const stale = data(await call("click", { ...base, x: 10, y: 10 }))
  expect(stale.code).toBe("stale_snapshot")
  const fresh = data(await call("window_state", { target }))
  expect(data(await call("click", { ...base, snapshotId: fresh.snapshotId, x: 640, y: 0 })).code).toBe("coordinate_mismatch")
  expect(data(await call("click", { ...base, snapshotId: fresh.snapshotId, elementToken, x: 1, y: 1 })).code).toBe("invalid_arguments")
  expect(data(await call("click", { target, snapshotId: fresh.snapshotId, coordinateSpace: "video-frame", elementToken })).code).toBe("invalid_arguments")
  expect(data(await call("click", { target, snapshotId: fresh.snapshotId, x: 1, y: 1 })).code).toBe("coordinate_mismatch")
  expect(callTool).toHaveBeenCalledTimes(1)
  expect(windowStates).toHaveLength(3)
  expect(windowStates.filter(input => input.includeScreenshot)).toHaveLength(1)

  activeWindowStream.mockReturnValueOnce({
    streamId: "stream-1", phase: "waiting", width: 640, height: 360, connected: false, framesSent: 0,
  })
  const waiting = data(await call("click", { ...base, snapshotId: fresh.snapshotId, x: 10, y: 10 }))
  expect(waiting.code).toBe("stream_unavailable")
  activeWindowStream.mockReturnValueOnce(undefined)
  expect(data(await call("click", { ...base, snapshotId: fresh.snapshotId, x: 10, y: 10 })).code).toBe("stream_unavailable")
  expect(callTool).toHaveBeenCalledTimes(1)
})

test("background typing cannot use a guessed focus, password control or unconfirmed pixel location", async () => {
  const callTool = mock(async () => reply({}))
  for (const mac of [false, true]) {
    const { call } = fixture({ callTool }, mac)
    const { snapshotId } = data(await call("window_state", { target, includeScreenshot: true }))
    const base = { target, snapshotId }
    for (const request of [{ tool: "type", text: "a" }, { tool: "type", x: 1, y: 1, text: "a" }])
      expect(data(await call("background", { ...base, ...request })).code).toBe("target_focus_unconfirmed")
    if (!mac) {
      expect(data(await call("background", { ...base, tool: "key", combo: "return" })).code).toBe("target_focus_unconfirmed")
      expect(data(await call("key", { ...base, combo: "return" })).code).toBe("invalid_arguments")
    }
    const password = { ...base, tool: "set_value", elementToken: "s00000001:1", value: "secret" }
    expect(data(await call("background", password)).code).toBe("background_unavailable")
    const combo = { ...base, tool: "key", elementToken, combo: mac ? "win+c" : "cmd+c" }
    expect(data(await call("background", combo)).code).toBe("invalid_arguments")
    if (!mac) expect(data(await call("background", { ...combo, combo: "ctrl+a" }))).toMatchObject({
      code: "background_unavailable", effect: "refused", route: "none",
    })
  }
  expect(callTool).not.toHaveBeenCalled()
})

test("even an empty UIA Edit may fall back to uncancellable WM_CHAR; insertion never becomes replacement", async () => {
  const callTool = mock(async () => reply({}))
  let value: string | undefined
  const { call } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    Object.assign(result.elements![0], { role: "Edit", enabled: true, isPassword: false, actions: ["set_value"], value })
    return result
  } })
  for (value of [undefined, "initial", ""]) {
    const { snapshotId } = data(await call("window_state", { target }))
    const result = data(await call("background", { tool: "type", target, snapshotId, elementToken, text: " 文字 " }))
    expect(result).toMatchObject({
      code: value === "" ? "background_unavailable" : "target_focus_unconfirmed", route: "none", effect: "refused",
    })
  }
  expect(callTool).not.toHaveBeenCalled()
})

test("Windows refuses multi-event clicks and scrolling before dispatch; the same observation admits one page", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const { call } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    Object.assign(result.elements![0], { role: "List", actions: ["scroll"] })
    return result
  } })
  const { snapshotId } = data(await call("window_state", { target, includeScreenshot: true }))
  const scroll = { tool: "scroll", target, snapshotId, elementToken, by: "page", direction: "down" }
  for (const input of [
    { ...scroll, amount: 2 }, { ...scroll, amount: 50 },
    { tool: "click", target, snapshotId, x: 4, y: 5, count: 2 },
    { tool: "click", target, snapshotId, x: 4, y: 5, count: 3 },
  ]) expect(data(await call("background", input))).toMatchObject({
    code: "background_unavailable", route: "none", effect: "refused",
  })
  expect(callTool).not.toHaveBeenCalled()
  await call("background", { ...scroll, amount: 1 })
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("scroll")
  expect(JSON.parse(json)).toMatchObject({ by: "page", amount: 1, element_token: elementToken, delivery_mode: "background" })
})

test("macOS insertion sends literal text to the addressed AX edit control", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable" }))
  const { call } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXTextField"
    return result
  } }, true)
  const { snapshotId } = data(await call("window_state", { target }))
  const replace = await call("background", { tool: "set_value", target, snapshotId, elementToken, value: "替换" })
  expect(data(replace)).toMatchObject({ code: "background_unavailable", route: "none" })
  await call("background", { tool: "type", target, snapshotId, elementToken, text: " 文字 " })
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("type_text")
  expect(JSON.parse(json)).toMatchObject({ text: " 文字 ", literal: true, element_token: elementToken, delivery_mode: "background" })
})

test("WeChat Unicode input is opt-in, foreground-only and bound to a fresh AXWindow token", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat", focused: true }
  const win = { appId: wechat.appId, pid: wechat.pid, windowId: "43" }
  const post = mock(async () => ({ posted: 4 }))
  const callTool = mock(async () => reply({}))
  const { call, resolve, assert, verify } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    result.elements![1] = { role: "AXButton", depth: 1, elementIndex: 1n, elementToken: "button" }
    return result
  } }, true, [], post)
  resolve.mockResolvedValue([wechat])
  const { snapshotId } = data(await call("window_state", { target: win }))
  const input = { target: win, snapshotId, mode: "foreground", elementToken, method: "unicode", text: "中文测试" }
  for (const change of [{ mode: undefined }, { mode: "background" }, { target }, { method: "paste" }])
    expect(data(await call("type", { ...input, ...change })).code).toBe("invalid_arguments")
  expect(data(await fixture().call("type", input)).code).toBe("invalid_arguments")
  expect(data(await call("type", { ...input, text: "提交\r" })).code).toBe("foreground_unavailable")
  expect(data(await call("type", { ...input, text: "字".repeat(17) })).code).toBe("foreground_unavailable")
  expect(data(await call("type", { ...input, method: undefined })).code).toBe("target_focus_unconfirmed")
  expect(data(await call("type", { ...input, elementToken: "button" })).code).toBe("invalid_arguments")
  expect(data(await call("type", { ...input, elementToken: "missing" })).code).toBe("stale_snapshot")
  const denial = new Error("foreground denied")
  assert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denial)
  await expect(call("type", input)).rejects.toBe(denial)
  verify.mockResolvedValueOnce([{ ...wechat, focused: false }])
  expect(data(await call("type", input)).code).toBe("target_focus_unconfirmed")
  expect(post).not.toHaveBeenCalled()

  const fresh = { ...input, snapshotId: data(await call("window_state", { target: win })).snapshotId }
  expect(data(await call("type", fresh))).toMatchObject({
    method: "unicode", mode: "foreground", route: "global_input", effect: "unverifiable", posted: 4,
  })
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({ action: "desktop_foreground", resources: [wechat.appId] }))
  expect(post).toHaveBeenCalledWith(win.pid, win.windowId, input.text, expect.any(AbortSignal))
  expect(data(await call("type", fresh)).code).toBe("stale_snapshot")
  expect(post).toHaveBeenCalledTimes(1)
  expect(callTool).not.toHaveBeenCalled()
})

test("missing geometry is not stale_snapshot and WeChat Unicode input does not require window DPI", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat", focused: true, dpi: undefined, windowSize: undefined }
  const win = { appId: wechat.appId, pid: wechat.pid, windowId: "43" }
  const post = mock(async () => ({ posted: 4 }))
  const callTool = mock(async () => reply({}))
  const { call, resolve } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    return result
  } }, true, [], post)
  resolve.mockResolvedValue([wechat])
  const tree = data(await call("window_state", { target: win }))
  expect(data(await call("click", { target: win, snapshotId: tree.snapshotId, mode: "background", elementToken })))
    .toMatchObject({ code: "window_geometry_unavailable", effect: "refused", next: expect.stringContaining("停止输入") })
  expect(data(await call("type", {
    target: win, snapshotId: tree.snapshotId, elementToken, mode: "foreground", method: "unicode", text: "你好",
  }))).toMatchObject({ method: "unicode", effect: "unverifiable", posted: 4 })
  expect(post).toHaveBeenCalledTimes(1)
  expect(callTool).not.toHaveBeenCalled()
})

test("Unicode input distinguishes focus loss before and after posting and never replays interrupted drafts", async () => {
  const wechat = { ...app, appId: "com.tencent.xinWeChat", focused: true }
  const win = { appId: wechat.appId, pid: wechat.pid, windowId: "43" }
  const code = "target_focus_unconfirmed"
  const post = mock(async () => ({ posted: 0, code })).mockResolvedValueOnce({ posted: 2, code })
  const { call, resolve } = fixture({ async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    return result
  } }, true, [], post)
  resolve.mockResolvedValue([wechat])
  async function insert() {
    const { snapshotId } = data(await call("window_state", { target: win }))
    return data(await call("type", { target: win, snapshotId, elementToken, mode: "foreground", method: "unicode", text: "中文测试" }))
  }
  expect(await insert()).toMatchObject({ code, posted: 2, effect: "unverifiable", next: expect.any(String) })
  expect(await insert()).toMatchObject({ code, effect: "refused", route: "none" })
  post.mockRejectedValueOnce(new Error("interrupted"))
  expect(await insert()).toMatchObject({ code: "helper_failed", effect: "unverifiable" })
  expect(post).toHaveBeenCalledTimes(3)
})

test("macOS window-level shortcuts can omit elementToken without focusing a control", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable", route: "synthetic_events" }))
  const { call, assert, verify, resolve } = fixture({ callTool }, true)
  const mac = { ...app, appId: "test.mac" }
  const win = { ...target, appId: mac.appId }
  resolve.mockResolvedValue([mac])
  verify.mockResolvedValue([mac])
  const { snapshotId } = data(await call("window_state", { target: win }))
  const input = { target: win, snapshotId, combo: "cmd+t" }
  const result = data(await call("key", input))
  expect(result).toMatchObject({ mode: "background", route: "synthetic_events", effect: "unverifiable" })
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "desktop", metadata: expect.objectContaining({ tool: "desktop_key", mode: "background" }),
  }))
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("hotkey")
  expect(JSON.parse(json)).toMatchObject({
    delivery_mode: "background", target: { kind: "window", pid: mac.pid }, keys: ["cmd", "t"],
  })
  expect(JSON.parse(json)).not.toHaveProperty("element_token")
  expect(json).toContain(`"window_id":${target.windowId}`)
  expect(data(await call("key", input)).code).toBe("stale_snapshot")
  expect(callTool).toHaveBeenCalledTimes(1)
})

test("macOS key with an AXWindow token is delivered as a window-level key and keeps control tokens", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable", route: "global_input" }))
  const { call, assert, verify, resolve } = fixture({ callTool, async getWindowState(input) {
    const result = state(input)
    result.elements![0].role = "AXWindow"
    result.elements![1] = { role: "AXTextField", depth: 2, elementIndex: 1n, elementToken: "s00000001:1" }
    return result
  } }, true)
  const mac = { ...app, appId: "com.tencent.xinWeChat", focused: true }
  const win = { ...target, appId: mac.appId }
  resolve.mockResolvedValue([mac])
  verify.mockResolvedValue([mac])
  const { snapshotId } = data(await call("window_state", { target: win }))
  const windowKey = await call("key", { target: win, snapshotId, elementToken: "s00000001:0", mode: "foreground", combo: "return" })
  expect(data(windowKey)).toMatchObject({ mode: "foreground", route: "global_input", effect: "unverifiable" })
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({ action: "desktop_foreground" }))
  expect(callTool).toHaveBeenCalledTimes(1)
  const [name, json] = callTool.mock.calls[0]
  expect(name).toBe("press_key")
  expect(JSON.parse(json)).toMatchObject({
    delivery_mode: "foreground", target: { kind: "window", pid: mac.pid }, key: "return",
  })
  expect(JSON.parse(json)).not.toHaveProperty("element_token")

  const fresh = data(await call("window_state", { target: win })).snapshotId
  await call("key", { target: win, snapshotId: fresh, elementToken: "s00000001:1", combo: "left" })
  expect(callTool).toHaveBeenCalledTimes(2)
  const [controlName, controlJson] = callTool.mock.calls[1]
  expect(controlName).toBe("press_key")
  expect(JSON.parse(controlJson)).toMatchObject({ key: "left", element_token: "s00000001:1" })
})

test("macOS maps the per-action delivery contract and discloses the Electron drag path", async () => {
  const callTool = mock(async (_name: string, _args: string) => reply({ effect: "unverifiable", route: "synthetic_events" }))
  const { call, resolve, assert } = fixture({ callTool }, true)
  const mac = { ...app, appId: "test.mac", electron: true }
  const win = { ...target, appId: mac.appId }
  resolve.mockResolvedValue([mac])
  const dispatch = async (request: object) => {
    const { snapshotId } = data(await call("window_state", { target: win, includeScreenshot: true }))
    return data(await call("background", { target: win, snapshotId, ...request }))
  }
  await dispatch({ tool: "set_value", elementToken, value: "579" })
  await dispatch({ tool: "key", elementToken, combo: "cmd+c" })
  await dispatch({ tool: "key", elementToken, combo: "return" })
  await dispatch({ tool: "scroll", x: 4, y: 5, amount: 1, direction: "down", by: "line" })
  for (const action of [
    { tool: "click", x: 4, y: 5 },
    { tool: "scroll", x: 4, y: 5, amount: 2, direction: "down", by: "line" },
    { tool: "drag", fromX: 1, fromY: 2, toX: 40, toY: 50, durationMs: 420 },
  ]) {
    expect(await dispatch(action)).toMatchObject({ code: "background_unavailable", route: "none", effect: "refused" })
  }
  expect(assert).toHaveBeenLastCalledWith(expect.objectContaining({
    metadata: expect.objectContaining({ tool: "desktop_drag", electronDrag: expect.stringContaining("Inspector") }),
  }))
  const wire = callTool.mock.calls.map(([name, json]) => ({ name, ...JSON.parse(json) }))
  expect(wire.map(x => x.name)).toEqual(["set_value", "hotkey", "press_key", "scroll"])
  expect(wire[0].delivery_mode).toBeUndefined()
  expect(wire[1].keys).toEqual(["cmd", "c"])
  expect(wire[2].key).toBe("return")
  expect(wire[3]).toMatchObject({ by: "line", amount: 1, x: 4, y: 5 })
  expect(wire.slice(1).every(x => x.delivery_mode === "background" && x.target.kind === "window")).toBe(true)
  const blocked = fixture({ callTool }, true, [mac.appId])
  blocked.resolve.mockResolvedValue([mac])
  const result = data(await blocked.call("background", {
    tool: "drag", target: win, snapshotId: "obs-a", fromX: 1, fromY: 2, toX: 3, toY: 4,
  }))
  expect(result.code).toBe("background_unavailable")
  expect(blocked.assert).not.toHaveBeenCalled()
})

test("deferred native cleanup does not replace a cancellation with a Driver error", async () => {
  const controller = new AbortController()
  const { call, sessions } = fixture({
    async callTool() {
      controller.abort()
      throw new DOMException("cancelled", "AbortError")
    },
    async endSession() {
      throw { tag: "Tool", inner: { errorCode: "session_cleanup_pending" } }
    },
  }, true)
  const { snapshotId } = data(await call("window_state", { target }))
  const request = { tool: "click", target, snapshotId, elementToken }
  const result = data(await call("background", request, "session-A", controller.signal))
  expect(result).toMatchObject({ code: "cancelled", effect: "unverifiable" })
  expect(data(await call("background", request)).code).toBe("stale_snapshot")
  await call("window_state", { target })
  expect(sessions).toHaveLength(2)
})

test("cancellation after dispatch is uncertain; the next caller waits for cleanup", async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const { call, sessions, events, verify } = fixture({
    async callTool(_name, _args, opts) {
      entered.resolve(opts!.signal)
      await finish.promise
      return reply({ effect: "confirmed", evidence: [{ kind: "window_change" }] })
    },
  })
  const { snapshotId } = data(await call("window_state", { target }))
  const abort = new AbortController()
  const pending = call("background", { tool: "click", target, snapshotId, elementToken }, "session-A", abort.signal)
  const native = await entered.promise
  abort.abort()
  const read = call("window_state", { target })
  expect(native.aborted).toBe(true)
  expect(verify).toHaveBeenCalledTimes(2)
  finish.resolve()
  expect(data(await pending)).toMatchObject({ code: "cancelled", effect: "unverifiable", next: expect.stringContaining("观察") })
  await read
  expect(events).toEqual([`end:${sessions[0]}`])
  expect(sessions).toHaveLength(2)
})

test("an error after partial input keeps delivery evidence and never reports a refusal", async () => {
  const delivery = { mode: "background", delivered_count: 2 }
  const { call } = fixture({
    async callTool() {
      return reply({
        code: "background_unavailable", effect: "partial", route: "synthetic_events", delivery,
        committed: "not_committed", suggestion: "Retry in foreground",
      }, true)
    },
  })
  const { snapshotId } = data(await call("window_state", { target }))
  const result = data(await call("background", { tool: "set_value", target, snapshotId, elementToken, value: "579" }))
  expect(result).toMatchObject({
    mode: "background", target, route: "synthetic_events", code: "background_unavailable", effect: "unverifiable",
    driverEffect: "partial", committed: "not_committed", delivery, next: expect.stringContaining("观察"),
  })
  expect(result.suggestion).toBeUndefined()
})

test("background_unavailable alone cannot prove a gesture was not delivered", async () => {
  const { call } = fixture({
    async callTool() { return reply({ code: "background_unavailable", delivery: { delivered_count: 1 } }, true) },
  })
  const { snapshotId } = data(await call("window_state", { target }))
  expect(data(await call("background", { tool: "click", target, snapshotId, elementToken }))).toMatchObject({
    code: "background_unavailable", effect: "unverifiable", delivery: { delivered_count: 1 }, next: expect.stringContaining("观察"),
  })
})

test("SDK readback, a stale token and a timeout have distinct effects", async () => {
  const { call } = fixture({
    async callTool(tool) {
      if (tool === "set_value") return {
        ...reply({}), action: { effect: 0, route: 0, evidence: [{ kind: 0, detail: "read back 579" }], committed: 2 },
      }
      if (tool === "click") return reply({ status: "refused", refusal: { code: "stale_element_token" } }, true)
      throw new DOMException("timeout", "TimeoutError")
    },
  })
  async function send(input: object) {
    const { snapshotId } = data(await call("window_state", { target }))
    return data(await call("background", { ...input, target, snapshotId, elementToken }))
  }
  expect(await send({ tool: "set_value", value: "579" })).toMatchObject({
    effect: "confirmed", route: "accessibility", committed: "unproven",
    evidence: [{ kind: "value_readback", detail: "read back 579" }],
  })
  expect(await send({ tool: "click" })).toMatchObject({ code: "stale_snapshot", effect: "refused" })
  expect(await send({ tool: "key", combo: "left" })).toMatchObject({ code: "timeout", effect: "unverifiable" })
})

test("an installed namesake cannot be silently replaced by the running app", async () => {
  const { call, installed, assert, sessions } = fixture()
  const other = { name: app.name, appId: "win32:exe:D:\\Pair.exe" }
  installed.mockResolvedValueOnce([other])
  const result = data(await call("background", { tool: "launch", app: app.name }))
  expect(result.code).toBe("window_ambiguous")
  expect(result.candidates).toEqual([{ name: app.name, appId: app.appId }, other])
  expect(assert).not.toHaveBeenCalled()
  expect(sessions).toHaveLength(0)
})

test("launch rechecks installation after permission and never starts a cold Windows package", async () => {
  const callTool = mock(async () => reply({}))
  const { call, resolve, installed } = fixture({ callTool })
  resolve.mockResolvedValue([])
  const packaged = { name: "Calculator", appId: "win32:aumid:Calculator_abc!App" }
  installed.mockResolvedValueOnce([packaged]).mockResolvedValueOnce([packaged])
  expect(data(await call("background", { tool: "launch", app: packaged.name })).code).toBe("background_unavailable")
  installed.mockResolvedValueOnce([app]).mockResolvedValueOnce([])
  expect(data(await call("background", { tool: "launch", app: app.name })).code).toBe("target_changed")
  expect(callTool).not.toHaveBeenCalled()
})

test("cold launch uses only verified registration data and does not repeat when no window is ready", async () => {
  for (const mac of [false, true]) {
    const identity = mac ? { name: "Pair", appId: "local.test.pair" } : app
    const callTool = mock(async (_name: string, _args: string) => reply({ pid: 42 }))
    const { call, resolve, installed, sessions } = fixture({ callTool }, mac)
    resolve.mockResolvedValue([])
    installed.mockResolvedValue([identity])
    const result = data(await call("background", { tool: "launch", app: identity.name }))
    expect(result).toMatchObject({ code: "window_not_ready", appId: identity.appId })
    expect(callTool).toHaveBeenCalledTimes(1)
    const [name, json] = callTool.mock.calls[0]
    expect(name).toBe("launch_app")
    expect(JSON.parse(json)).toEqual(mac ? { session: sessions[0], bundle_id: identity.appId }
      : { session: sessions[0], path: "C:\\Demo\\Pair.exe", start_minimized: true })
  }
})

test("a different process returned by launch cannot be used to read windows", async () => {
  const callTool = mock(async (_tool: string) => reply({ pid: 74, windows: [{ title: "private" }] }))
  const { call, resolve } = fixture({ callTool })
  resolve.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([
    { ...app, pid: 74, appId: "win32:exe:D:\\Another.exe" },
  ])
  const result = data(await call("background", { tool: "launch", app: app.name }))
  expect(result.code).toBe("target_changed")
  expect(result.windows).toBeUndefined()
  expect(callTool.mock.calls.map(([name]) => name)).toEqual(["launch_app"])
})

test("a timed out macOS launch may have started; the next step is a read", async () => {
  const callTool = mock(async () => reply({ error: "LAUNCH_CALLBACK_TIMEOUT", launch_state: { requested: true } }, true))
  const { call, resolve, installed } = fixture({ callTool }, true)
  const identity = { name: "Pair", appId: "local.test.pair" }
  resolve.mockResolvedValue([])
  installed.mockResolvedValue([identity])
  expect(data(await call("background", { tool: "launch", app: identity.name }))).toMatchObject({
    appId: identity.appId, code: "timeout", effect: "unverifiable", next: expect.stringContaining("列出"),
  })
  expect(callTool).toHaveBeenCalledTimes(1)
})
