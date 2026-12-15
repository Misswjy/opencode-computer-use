// No OpenCode tool is registered for inputs. Use the internal P2 executor and an isolated native app.
import assert from "node:assert/strict"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createDesktop } from "../../src/desktop"
import { loadDriver } from "../../src/driver"
import { DesktopError } from "../../src/errors"
import { startPair } from "./pair"

const windows = process.platform === "win32"
const call = {
  sessionID: "pair", agent: "fixture", id: "call", messageID: "message", signal: new AbortController().signal,
} as ToolContext

async function exercise(kind: "native" | "wpf") {
  const driver = await loadDriver()
  if (driver instanceof DesktopError) throw driver
  const pair = await startPair(kind)
  const desktop = createDesktop({
    async assert(request) {
      assert.equal(request.action, "desktop")
      assert.deepEqual(request.resources, [pair.appId])
    },
  }, driver)
  const tools: Record<string, Info> = {}
  desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
  const target = { appId: pair.appId, pid: pair.pid, windowId: pair.ids.B.windowId }
  async function observe(includeScreenshot = false, id: "A" | "B" = "B") {
    const expected = { ...target, windowId: pair.ids[id].windowId }
    const { content } = await tools.window_state.execute({ target: expected, includeScreenshot }, call)
    const state = JSON.parse(typeof content === "string" ? content : (content![0] as { text: string }).text)
    assert(state.snapshotId, state.reason)
    assert.deepEqual(state.target, expected)
    function token(role: string, label?: string) {
      const matches = state.elements.filter((e: { role: string; label: string }) =>
        e.role === role && (!label || e.label === label))
      assert.equal(matches.length, 1, `无法唯一定位 ${role} ${label ?? ""}`)
      assert(matches[0].elementToken, `缺少 ${role} 令牌`)
      return matches[0].elementToken
    }
    return { snapshotId: state.snapshotId, token, image: state.image, elements: state.elements }
  }
  async function act(request: object) {
    const result = await desktop.background(request, call)
    assert(typeof result.content === "string")
    return JSON.parse(result.content)
  }
  async function send(request: object) {
    const result = await act({ target, ...request })
    assert.deepEqual(result.target, target)
    assert.equal(result.mode, "background")
    assert(!result.code && ["confirmed", "unverifiable"].includes(result.effect), result.reason)
    assert.notEqual(result.delivery?.mode, "foreground")
    assert.notEqual(result.route, "global_input")
    return result
  }

  try {
    const initial = await pair.state()
    const launch = await act({ tool: "launch", app: pair.appId })
    assert.equal(launch.launch, "reused", launch.reason)
    assert(launch.windows.some((w: { target: typeof target }) => w.target.windowId === target.windowId))
    const button = await observe()
    // WPF exposes the title bar's minimize, maximize and close buttons before the app's own button.
    const click = { tool: "click", snapshotId: button.snapshotId, elementToken: button.token(windows ? "Button" : "AXButton", "Action-B") }
    await send(click)
    assert.equal((await act({ target, ...click })).code, "stale_snapshot")
    assert.equal((await pair.state()).B.presses, 1)
    console.log(`PASS ${kind} 复用实例、指定按钮点击、旧快照拒绝`)

    if (kind === "native") {
      const { image, snapshotId } = await observe(true)
      const scale = image.width / pair.ids.B.contentWidth
      const x = Math.round(72 * scale)
      const y = Math.round(image.height - scale * (windows ? pair.ids.B.contentHeight - 30 : 30))
      await observe(true, "A")
      if (windows) {
        const middle = await act({ tool: "click", target, snapshotId, x, y, button: "middle" })
        assert.equal(middle.code, "background_unavailable")
        assert.equal((await pair.state()).B.presses, 1)
      }
      await send({ tool: "click", snapshotId, x, y })
      assert.equal((await pair.state()).B.presses, 2)
      console.log(`PASS ${image.width}×${image.height} 窗口像素点击`)
      const beforeResize = await observe(true)
      await pair.state("resize")
      const stale = await act({ tool: "click", target, snapshotId: beforeResize.snapshotId, x, y })
      assert.equal(stale.code, "stale_snapshot")
      assert.equal((await pair.state()).B.presses, 2)
      console.log("PASS 窗口尺寸改变后旧像素快照失效")
    }

    const role = windows ? "Edit" : "AXTextField"
    if (!windows) {
      const empty = await observe()
      const text = "中文插入"
      await send({ tool: "type", snapshotId: empty.snapshotId, elementToken: empty.token(role), text })
      assert.equal((await pair.state()).B.text, text)
      console.log("PASS AppKit 中文插入")
    }
    const field = await observe()
    const value = "后台编辑 579"
    const write = await send({ tool: "set_value", snapshotId: field.snapshotId, elementToken: field.token(role), value })
    const updated = await observe()
    assert(updated.elements.some((e: { role: string; value?: string }) => e.role === role && e.value === value))
    assert.equal((await pair.state()).B.text, value)
    console.log(`PASS 中文赋值、控件树与应用回读一致 (${write.effect})`)

    if (kind === "wpf") {
      assert.equal(initial.B.slider, 10)
      const slider = await send({
        tool: "set_value", snapshotId: updated.snapshotId, elementToken: updated.token("Slider", "Slider-B"), value: "76",
      })
      assert.equal((await pair.state()).B.slider, 76)
      console.log(`PASS WPF 滑块应用回读 10 → 76 (${slider.effect})`)
    } else if (windows) {
      const edit = { target, snapshotId: updated.snapshotId, elementToken: updated.token(role) }
      assert.equal((await act({ ...edit, tool: "type", text: "X" })).code, "target_focus_unconfirmed")
      assert.equal((await act({ ...edit, tool: "key", combo: "ctrl+a" })).code, "background_unavailable")
      assert.equal((await pair.state()).B.text, value)
      const input = await observe()
      await send({ tool: "key", snapshotId: input.snapshotId, elementToken: input.token(role), combo: "left" })
      assert.equal((await pair.state()).B.arrows, 1)
      console.log("PASS 指定编辑框收到一次左方向键")
      const list = await observe()
      const scroll = { tool: "scroll", snapshotId: list.snapshotId, elementToken: list.token("List"), direction: "down", amount: 1 }
      assert.equal((await act({ target, ...scroll, by: "line" })).code, "background_unavailable")
      assert.equal((await pair.state()).B.top, 0)
      await send({ ...scroll, by: "page" })
      const frame = await observe(true)
      const drag = await act({ tool: "drag", target, snapshotId: frame.snapshotId, fromX: 200, fromY: 100, toX: 300, toY: 100 })
      assert.equal(drag.code, "background_unavailable")
      const { B } = await pair.state()
      assert(B.top! > 0)
      assert.equal(B.downs, 0)
      console.log("PASS 拒绝中键、不确定插入、组合键、按行滚动、拖拽；按页滚动已回读")

      const partial = await act({
        tool: "set_value", target, snapshotId: frame.snapshotId, elementToken: frame.token(role), value: "X".repeat(33_000),
      })
      assert.equal(partial.code, "write_not_applied")
      assert.equal(partial.effect, "unverifiable")
      assert.equal((await pair.state()).B.text.length, 32_767)
      console.log("PASS 长文本部分写入：33,000 个字符实际回读 32,767")
    }
    assert.deepEqual((await pair.state()).A, initial.A)
    console.log("PASS 同进程 A 窗口未被操作")
  } finally {
    await Promise.all([desktop.dispose(), pair.close()])
  }
}

await exercise("native")
if (windows) await exercise("wpf")
