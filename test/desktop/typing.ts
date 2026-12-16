import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { join } from "node:path"
import { createInterface } from "node:readline"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createDesktop } from "../../src/desktop"
import { loadDriver } from "../../src/driver"
import { DesktopError } from "../../src/errors"
import { startPair } from "./pair"

assert.equal(process.platform, "darwin")
const driver = await loadDriver()
if (driver instanceof DesktopError) throw driver
const pair = await startPair()
const target = { appId: pair.appId, pid: pair.pid, windowId: pair.ids.B.windowId }
const desktop = createDesktop({
  async assert(request) {
    assert.deepEqual(request.resources, [target.appId])
    assert.equal(request.metadata?.pid, target.pid)
    assert.equal(request.metadata?.windowId, target.windowId)
  },
}, driver)
const tools: Record<string, Info> = {}
desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
const call = {
  sessionID: "typing", agent: "fixture", id: "call", messageID: "message", signal: new AbortController().signal,
} as ToolContext

async function test() {
  const exe = join(pair.cwd, "Typing")
  execFileSync("swiftc", [join(import.meta.dir, "Typing.swift"), "-o", exe])
  const initial = await pair.state()
  const editor = spawn(exe, [pair.ids.A.windowId, target.windowId], { timeout: 85_000 })
  editor.stderr.pipe(process.stderr)
  const lines = createInterface({ input: editor.stdout })[Symbol.asyncIterator]()
  const start = await lines.next()
  assert(!start.done && JSON.parse(start.value).started, "未收到首个数字，测试未开始")
  const clock = performance.now()
  const ms = () => Math.round(performance.now() - clock)
  const end = lines.next()
  let closed = false
  end.then(() => { closed = true })
  const actions = ["click", "type", "shift+left", "left", "scroll", "slider", "pixel"]
  const runs: { action: string; from: number; to: number; ok: boolean }[] = []
  let shots = 0
  let previous = initial
  while (!closed && ms() < 28_500) {
    const action = actions[runs.length % actions.length]
    const { content } = await tools.window_state.execute({ target, includeScreenshot: true }, call)
    assert(Array.isArray(content) && content[0].type === "text" && content[1]?.type === "file")
    const frame = JSON.parse(content[0].text)
    assert.deepEqual(frame.target, target)
    shots++
    const token = (role: string, label?: string) => {
      const matches = frame.elements.filter((e: {role: string; label: string}) => e.role === role && (!label || e.label === label))
      assert.equal(matches.length, 1)
      return matches[0].elementToken
    }
    const scale = frame.image.width / pair.ids.B.contentWidth
    const point = (x: number, y: number) => ({ x: Math.round(x * scale), y: Math.round(frame.image.height - y * scale) })
    const slider = previous.B.slider === 10 ? 76 : 10
    const request = action === "click" ? { tool: "click", elementToken: token("AXButton", "Action-B") }
      : action === "pixel" ? { tool: "click", ...point(72, 30) }
      : action === "type" ? { tool: "type", elementToken: token("AXTextField"), text: "中文" }
      : action === "slider" ? { tool: "set_value", elementToken: token("AXSlider"), value: String(slider) }
      : action === "scroll" ? { tool: "scroll", ...point(200, 35), by: "line", amount: 1, direction: "down" }
      : { tool: "key", elementToken: token("AXTextField"), combo: action }
    if (closed) break
    const from = ms()
    const { tool, ...input } = request
    const result = await tools[tool].execute({ ...input, target, snapshotId: frame.snapshotId }, call)
    const to = ms()
    assert(typeof result.content === "string")
    const outcome = JSON.parse(result.content)
    const state = await pair.state()
    assert.deepEqual(state.A, initial.A)
    const b = state.B, prev = previous.B
    const applied = action === "click" || action === "pixel" ? b.presses === prev.presses + 1
      : action === "type" ? b.text.length === prev.text.length + 2 && /^[中文]+$/.test(b.text)
      : action === "slider" ? b.slider === slider
      : action === "scroll" ? b.wheels === prev.wheels! + 1
      : b.arrows === prev.arrows! + 1 && b.shifted === prev.shifted! + Number(action === "shift+left")
    const ok = applied && !outcome.code && outcome.mode === "background" && outcome.route !== "global_input"
    if (!ok) console.log("FAIL", action, outcome.code, outcome.route, { applied })
    runs.push({ action, from, to, ok })
    previous = state
  }
  const finish = await end
  assert(!finish.done, "打字窗口提前关闭")
  const { times, ...metrics } = JSON.parse(finish.value) as { times: number[]; [key: string]: unknown }
  const overlaps = runs.map(r => times.filter(t => t >= r.from && t <= r.to).length)
  console.log(JSON.stringify({ ...metrics, keys: times.length, firstMs: times[0], lastMs: times.at(-1),
    shots, actions: runs.length, confirmed: runs.filter(r => r.ok).length, overlappingKeys: overlaps.reduce((a,b) => a+b, 0),
    byAction: actions.map(action => ({ action, count: runs.filter(r => r.action === action).length,
      concurrent: runs.filter((r,i) => r.action === action && overlaps[i] > 0).length })),
    background: { ...previous.B, text: undefined, textLength: previous.B.text.length } }))
  assert(runs.every(r => r.ok) && actions.every(a => runs.some((r,i) => r.action === a && overlaps[i] > 0)))
  assert(metrics.matchesKeys && !metrics.otherKeys && !metrics.editorLosses && !metrics.resigns && !metrics.inactive &&
    !metrics.maxMouseDistance && !metrics.above && !(metrics.sequenceBreaks as number[]).length)
}

try {
  await test()
} finally {
  await Promise.allSettled([desktop.dispose(), pair.close()]).then(results => {
    for (const result of results) if (result.status === "rejected") {
      console.error(result.reason.message)
      process.exitCode = 1
    }
  })
}
