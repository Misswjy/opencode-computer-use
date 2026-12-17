// Opt-in Driver probe. Only use our own AppKit or WinForms pad and field.
import assert from "node:assert/strict"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { CuaDriver, currentMacOsPermissionStatus } from "@trycua/cua-driver"
import { createDesktop } from "../../src/desktop"
import { DesktopDriver } from "../../src/driver"
import { helper } from "../../src/helper"
import { startPair } from "./pair"

const windows = process.platform === "win32"
const pair = await startPair()
const sdk = CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })
const session = "mac-foreground"
const { pid, ids } = pair
const signal = new AbortController().signal
const apps = await helper.resolve(String(pid), signal)
const target = { appId: pair.appId, pid, windowId: ids.B.windowId }
let initial = await pair.state()
const desktop = createDesktop({
  async assert(request) {
    assert.deepEqual(request.resources, [pair.appId])
    assert.equal(request.metadata?.pid, pid)
    assert.equal(request.metadata?.windowId, target.windowId)
  },
}, new DesktopDriver(sdk, windows ? undefined : currentMacOsPermissionStatus))
const tools: Record<string, Info> = {}
desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
const call = { sessionID: "foreground", id: "fixture", agent: "test", messageID: "message", signal } as ToolContext

async function state() {
  const { A, B } = await pair.state("input-state")
  assert.deepEqual(A, initial.A)
  assert.equal(B.shiftHeld, false, "Shift 未释放")
  assert.equal(B.mouseHeld, false, "鼠标左键未释放")
  assert.equal(B.arrowHeld, false, "左方向键未释放")
  return B
}

async function observe() {
  const frame = await sdk.getWindowState({
    session, pid, windowId: BigInt(ids.B.windowId), includeAccessibilityTree: true, treeFormat: "elements",
    includeScreenshot: true, maxImageDimension: 1280,
  }, { signal })
  const field = frame.elements?.find(e => e.role === "AXTextField" && e.label === "Edit-B")
  assert(field?.elementToken && frame.screenshotWidth && frame.screenshotHeight)
  const scale = frame.screenshotWidth / ids.B.contentWidth
  const x = Math.round(190 * scale)
  const y = Math.round(frame.screenshotHeight - 35 * scale)
  const [app] = await helper.verify(apps, ids.B.windowId, signal)
  assert(app.focused && app.appId === pair.appId, "B 窗不再是实际前台")
  return {
    field: { element_token: field.elementToken },
    drag: { from_x: x, from_y: y, to_x: Math.round(320 * scale), to_y: y, duration_ms: 800, steps: 6, button: "left" },
  }
}

function send(tool: string, params: object, signal: AbortSignal) {
  const window = { kind: "window", pid, window_id: Number(target.windowId) }
  return sdk.callTool(tool, JSON.stringify({ session, target: window, delivery_mode: "foreground", ...params }), { signal })
}

async function interrupt(event: "move" | "text", tool: "drag" | "type_text", params: object) {
  const baseline = await state()
  const controller = new AbortController()
  const first = pair.state(`watch-${event}`)
  const pending = send(tool, params, controller.signal)
  const { B: before } = await Promise.race([first, pending.then(result => {
    throw new Error(`${tool} 在收到 ${event} 回调前已结束：${result.errorCode ?? result.text.slice(0, 120)}`)
  })])
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  const { B: returned } = await pair.state()
  // Observe the complete 800 ms gesture / text stream, including events after the JS promise ended.
  await Bun.sleep(1500)
  const after = await state()
  const count = (b: typeof before) => event === "move" ? b.moves! - baseline.moves! : b.text.length - baseline.text.length
  assert(count(before) > 0)
  console.log(`${tool} 中断：首次回调 ${count(before)}，Promise 返回 ${count(returned)}，观察结束 ${count(after)}，按键和鼠标已释放`)
  if (count(after) > count(returned)) console.log(`LIMIT ${tool} 返回后仍投递 ${count(after) - count(returned)} 个单位`)
  return after
}

async function registeredFrame() {
  const { content } = await tools.window_state.execute({ target, includeScreenshot: true }, call)
  assert(Array.isArray(content) && content[0].type === "text" && content[1]?.type === "file")
  const frame = JSON.parse(content[0].text)
  assert(frame.focused && frame.snapshotId)
  const scale = frame.image.width / ids.B.contentWidth
  const edit = frame.elements.find((e: {label: string}) => e.label === "Edit-B")
  assert(edit.elementToken)
  const base = { target, mode: "foreground", snapshotId: frame.snapshotId }
  return {
    field: { ...base, elementToken: edit.elementToken },
    click: { ...base, x: Math.round(190 * scale), y: Math.round(frame.image.height - 35 * scale), modifiers: ["shift"] },
  }
}

async function invoke(tool: string, input: object, signal = call.signal) {
  const { content } = await tools[tool].execute(input, { ...call, signal })
  assert(typeof content === "string")
  return JSON.parse(content)
}

async function cancelRegistered(event: "down" | "arrow" | "text", tool: string, input: object) {
  const first = pair.state(`watch-${event}`)
  const controller = new AbortController()
  const pending = invoke(tool, input, controller.signal)
  const { B } = await Promise.race([first, pending.then(result => {
    throw new Error(`${tool} 在应用回调前结束：${JSON.stringify(result)}`)
  })])
  controller.abort()
  const result = await pending
  assert.equal(result.code, "cancelled")
  assert.equal(result.mode, "foreground")
  assert.equal(result.effect, "unverifiable")
  assert.equal((await invoke(tool, input)).code, "stale_snapshot")
  // Measure residual input after the native worker has had time to post its matching release.
  await Bun.sleep(1500)
  const final = await state()
  assert.equal(final.downs, B.downs)
  assert.equal(final.arrows, B.arrows)
  // Windows delivers the entire SendInput batch together. The first TextChanged callback
  // can arrive while WinForms is still consuming the other characters in that batch.
  if (!windows || event !== "text") {
    assert.equal(final.edits, B.edits)
    assert.equal(final.text, B.text)
  } else {
    assert.equal(final.text, (input as { text: string }).text)
  }
  assert.equal(JSON.parse(await sdk.listHostSessionsJson()).count, 0)
  console.log(`PASS ${tool} 回调中取消：效果未知，旧快照失效，无额外批次、残留按键或会话`)
  return final
}

async function probeMac() {
  await sdk.startSession({ session })
  await pair.state("front-B")
  await state()
  const drag = await send("drag", (await observe()).drag, signal)
  assert(!drag.isError, drag.text)
  const moved = await state()
  assert.equal(moved.downs, 1)
  assert.equal(moved.ups, 1)
  assert(moved.moves! > 0 && Math.abs(moved.lastX! - 320) <= 3, JSON.stringify(moved))
  console.log(`PASS 普通拖拽 ${moved.moves} 次移动，落点 x=${moved.lastX}`)

  const plain = await interrupt("move", "drag", (await observe()).drag)
  assert.equal(plain.downs, 2)
  assert.equal(plain.ups, 2)
  const stopped = await interrupt("move", "drag", { ...(await observe()).drag, modifier: ["shift"] })
  assert.equal(stopped.shiftedDowns, 1)
  assert.equal(stopped.downs, 3)
  assert.equal(stopped.ups, 3)
  console.log(`Shift 拖拽累计 ${stopped.shiftedMoves} 次带修饰键移动，落点 x=${stopped.lastX}`)

  const text = "中文测试".repeat(128)
  const edited = await interrupt("text", "type_text", { ...(await observe()).field, text, literal: true })
  assert(edited.text.length && text.startsWith(edited.text))
  await sdk.endSession({ session })
  return edited
}

try {
  if (windows) {
    await pair.state("front-A")
    assert((await helper.verify(apps, ids.A.windowId, signal))[0].focused, "未取得 A 窗焦点")
    initial = await pair.state("front-B")
  }
  const edited = windows ? await state() : await probeMac()
  assert.equal(tools.drag, undefined)
  const frame = await registeredFrame()
  const refused = await invoke("type", { ...frame.field, text: "中文测试".repeat(128) })
  assert.equal(refused.code, "foreground_unavailable")
  assert.equal(refused.route, "none")
  assert.deepEqual(await state(), edited)
  const click = await cancelRegistered("down", "click", frame.click)
  assert.equal(click.shiftedDowns, edited.shiftedDowns! + 1)
  assert.equal(click.downs, edited.downs! + 1)
  assert.equal(click.ups, edited.ups! + 1)
  const batch = "前台".repeat(8)
  const typed = await cancelRegistered("text", "type", { ...(await registeredFrame()).field, text: batch })
  assert(typed.text.includes(batch))
  const shifted = await cancelRegistered("arrow", "key", { ...(await registeredFrame()).field, combo: "shift+left" })
  assert.equal(shifted.arrows, 1)
  assert.equal(shifted.shifted, 1)
  const left = await invoke("key", { ...(await registeredFrame()).field, combo: "left" })
  assert(!left.code, left.reason)
  const final = await state()
  assert.equal(final.arrows, 2)
  assert.equal(final.shifted, 1)
  assert.equal(final.text, typed.text)
  console.log("PASS 后续普通左方向键未残留 Shift，文本稳定，A 窗未变")
} finally {
  await Promise.all([pair.close(true), desktop.dispose()])
}
