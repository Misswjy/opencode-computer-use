// Opt-in Windows acceptance test. Only target the two HWNDs of our own Electron process.
import assert from "node:assert/strict"
import { dlopen } from "bun:ffi"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import sharp from "sharp"
import { createDesktop } from "../../src/desktop"
import { loadDriver } from "../../src/driver"
import { DesktopError } from "../../src/errors"
import { startPair } from "./pair"

assert(process.platform === "win32" && process.argv[2], "请在 Windows 上传入 electron.exe 的路径。")
const driver = await loadDriver()
if (driver instanceof DesktopError) throw driver
const pair = await startPair({ electron: process.argv[2] })
const { A, B } = pair.ids
const user32 = dlopen("user32.dll", { GetWindow: { args: ["u64", "u32"], returns: "u64" } })
const desktop = createDesktop({
  async assert(request) {
    assert.equal(request.action, "desktop")
    assert.deepEqual(request.resources, [pair.appId])
    assert.equal(request.metadata?.pid, pair.pid)
  },
}, driver)
const tools: Record<string, Info> = {}
desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
const call = {
  sessionID: "electron", agent: "fixture", id: "call", messageID: "message", signal: new AbortController().signal,
} as ToolContext
const target = { appId: pair.appId, pid: pair.pid, windowId: B.windowId }
const idle = { presses: 0, edits: 0, keys: 0, downs: 0, moves: 0, ups: 0, text: "", top: 0, focus: 0, activated: 0 }

async function checkState(changes: Partial<typeof idle> = {}) {
  const state = await pair.state()
  assert.deepEqual(state.A, idle)
  assert.deepEqual(state.B, { ...idle, ...changes })
  // GW_HWNDPREV: A must still be directly above B in the actual Z order.
  assert.equal(String(user32.symbols.GetWindow(BigInt(B.windowId), 3)), A.windowId, "A 不再遮挡 B")
}

async function observe(id: "A" | "B", includeScreenshot = false) {
  const expected = { ...target, windowId: pair.ids[id].windowId }
  const { content } = await tools.window_state.execute({ target: expected, includeScreenshot }, call)
  const state = JSON.parse(typeof content === "string" ? content : (content![0] as { text: string }).text)
  assert(state.snapshotId, state.reason)
  assert.deepEqual(state.target, expected)
  assert.equal(state.treeSource, "UIA")
  if (includeScreenshot) {
    assert(Array.isArray(content) && content[1].type === "file", state.screenshotError)
    const image = sharp(Buffer.from(content[1].uri.split(",")[1], "base64"))
    const { width, height } = await image.metadata()
    assert.deepEqual(state.image, { width, height, coordinateSpace: "window-image" })
    // The right margin is blue in B, green in the window covering it.
    const pixel = await image.extract({ left: Math.floor(width * 0.94), top: height >> 1, width: 1, height: 1 }).raw().toBuffer()
    assert(id === "B" ? pixel[2] > pixel[1] + 15 : pixel[1] > pixel[2] + 10)
  }
  function control(role: string, name: string) {
    const matches = state.elements.filter((e: { role: string; label: string }) => e.role === role && e.label === `${name}-${id}`)
    assert.equal(matches.length, 1)
    assert(matches[0].elementToken)
    return matches[0]
  }
  return {
    snapshotId: state.snapshotId, image: state.image, button: control("Button", "Action"),
    edit: control("Edit", "Edit"), list: control("Group", "List"),
  }
}

async function act(snapshotId: string, request: object, refusal?: string) {
  const { content } = await desktop.background({ ...request, target, snapshotId }, call)
  assert(typeof content === "string")
  const result = JSON.parse(content)
  assert.deepEqual(result.target, target)
  assert.equal(result.mode, "background")
  assert.equal(result.code, refusal, result.reason)
  if (refusal) {
    assert.equal(result.effect, "refused")
    await checkState()
  } else {
    assert.equal(result.route, "accessibility")
    assert.notEqual(result.delivery?.mode, "foreground")
  }
  return result
}

try {
  await checkState()
  const { snapshotId, image, button, edit } = await observe("B", true)
  await observe("A", true)
  await checkState()
  console.log(`PASS Electron 同进程双窗口：B 被 A 完全遮挡，UIA 与 ${image.width}×${image.height} 截图匹配`)
  const scale = image.width / B.contentWidth
  const clicks = [{ elementToken: button.elementToken }, { x: Math.round(80 * scale), y: Math.round(35 * scale) }]
  for (const location of clicks) {
    const click = await act(snapshotId, { tool: "click", ...location }, "background_unavailable")
    assert.equal(click.route, "none")
    assert.match(click.reason, /Chromium/)
  }
  await act(snapshotId, {
    tool: "drag", fromX: Math.round(45 * scale), fromY: Math.round(191 * scale),
    toX: Math.round(250 * scale), toY: Math.round(191 * scale),
  }, "background_unavailable")
  await act(snapshotId, { tool: "type", elementToken: edit.elementToken, text: "中文" }, "target_focus_unconfirmed")
  await act(snapshotId, { tool: "key", elementToken: edit.elementToken, combo: "ctrl+a" }, "background_unavailable")
  console.log("PASS Electron 拒绝令牌与像素点击、拖拽、插入和组合键，无页面输入或激活")

  const frame = await observe("B")
  await act(frame.snapshotId, { tool: "scroll", elementToken: frame.list.elementToken, direction: "down", amount: 1, by: "page" })
  await checkState({ top: 96 })
  const field = await observe("B")
  const value = "中文 579"
  await act(field.snapshotId, { tool: "set_value", elementToken: field.edit.elementToken, value })
  assert.equal((await observe("B")).edit.value, value)
  await checkState({ top: 96, edits: 1, text: value })
  console.log("PASS Electron 翻页 0 → 96，中文赋值触发一次 input，A 窗状态和遮挡关系未变")
} finally {
  user32.close()
  await Promise.all([desktop.dispose(), pair.close()])
}
