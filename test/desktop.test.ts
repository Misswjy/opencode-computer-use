import { expect, mock, test } from "bun:test"
import type { Info, Result, ToolContext } from "@opencode/plugin/promise/tool"
import type { GetWindowStateInput, StartSessionOutput, WindowStateOutput } from "@trycua/cua-driver"
import { createDesktop } from "../src/desktop"
import { DesktopDriver } from "../src/driver"
import { DesktopError } from "../src/errors"
import type { App } from "../src/helper"

const app: App = { appId: "win32:exe:C:\\Demo\\Pair.exe", name: "Pair", pid: 42, started: "123", dpi: 96 }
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

function fixture(overrides: Partial<ConstructorParameters<typeof DesktopDriver>[0]> = {}) {
  const events: string[] = []
  const sessions: string[] = []
  const driver = new DesktopDriver({
    async startSession({ session }) {
      sessions.push(session!)
      return { active: true } as StartSessionOutput
    },
    async callTool(name, args) {
      expect(name).toBe("list_windows")
      expect(JSON.parse(args)).toEqual({ pid: app.pid, session: sessions[0] })
      return { isError: false, degraded: false, structuredJson: windowJSON, text: "", images: [], rawJson: "" }
    },
    async getWindowState(input) { return state(input) },
    async endSession({ session }) {
      events.push(`end:${session}`)
      return { session: session!, active: false }
    },
    async shutdown() { events.push("shutdown") },
    uniffiDestroy() { events.push("destroy") },
    ...overrides,
  })
  const assert = mock(async () => {})
  const resolve = mock(async () => [app])
  const verify = mock(async (apps: App[]) => apps)
  const desktop = createDesktop({ assert }, driver, { resolve, verify })
  const tools: Record<string, Info> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
  async function call(name: string, input: unknown, id = "session-A", signal = new AbortController().signal) {
    return tools[name].execute(input, { sessionID: id, agent: "test", messageID: "msg", id: "call", signal } as ToolContext)
  }
  return { desktop, driver, call, tools, assert, resolve, verify, sessions, events }
}

function data(result: Result) {
  const content = result.content!
  return JSON.parse(typeof content === "string" ? content : (content[0] as { text: string }).text)
}

test("only window reads are registered; invalid and legacy requests stop before discovery", async () => {
  const { call, tools, resolve } = fixture()
  expect(Object.keys(tools).sort()).toEqual(["window_state", "windows"])
  for (const input of [{}, { app: "" }, { app: 0 }, { app: "Pair", display: 0 }])
    expect(data(await call("windows", input)).code).toBe("invalid_arguments")
  for (const input of [
    {}, { target, includeTree: false }, { target, includeTree: false, includeScreenshot: false },
    { target: { ...target, windowId: 43 } }, { target: { ...target, windowId: "18446744073709551616" } },
    { target: { ...target, extra: true } }, { target, dx: 1 }, { target, maxElements: 0 },
  ]) expect(data(await call("window_state", input)).code).toBe("invalid_arguments")
  expect(resolve).not.toHaveBeenCalled()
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
  expect([...lookup("session-A", first.snapshotId).tokens]).toEqual(["s00000001:0"])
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

test("UTF-8 byte limits exclude hidden tokens; a changed window size invalidates the observation", async () => {
  const { call, driver } = fixture({
    async getWindowState(input) {
      return {
        ...state(input),
        elements: Array.from({ length: 120 }, (_, i) => ({
          role: "Button", depth: 1, elementIndex: BigInt(i), elementToken: `s00000001:${i}`, label: "计算器".repeat(80),
        })),
        windowBounds: { x: 0, y: 0, width: 900, height: 600 },
      }
    },
  })
  const tree = data(await call("window_state", { target }))
  expect(tree.truncated).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(tree.elements))).toBeLessThanOrEqual(30 * 1024)
  const lookup = () => driver.snapshot("session-A", app, target.windowId, tree.snapshotId)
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
