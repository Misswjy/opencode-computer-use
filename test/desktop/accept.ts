// Opt-in local acceptance test. Only target the isolated app created below.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import sharp from "sharp"
import { helper } from "../../src/helper"
import { startPair } from "./pair"

const windows = process.platform === "win32"
const cli = process.argv[2] ?? Bun.which("opencode")
assert(cli, "请把 OpenCode V2 CLI 加入 PATH，或把可执行文件绝对路径作为参数传入。")
const pair = await startPair()
const { cwd, appId, ids } = pair
const env = { ...process.env }
for (const key of Object.keys(env)) if (key === "OPENCODE" || key.startsWith("OPENCODE_")) delete env[key]
for (const key of ["config", "cache", "state", "data"]) env[`XDG_${key.toUpperCase()}_HOME`] = join(cwd, key)
env.OPENCODE_PASSWORD = crypto.randomUUID()
const opts = { cwd, env, windowsHide: true }

async function serverAddress() {
  for await (const line of createInterface({ input: server.stdout })) {
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)
    if (url) return url[0]
  }
  throw new Error("OpenCode 服务未返回本机地址。")
}

// Speak the streaming OpenAI-compatible protocol so the real server has to pass the
// Code Mode result (including the actual file bytes) all the way back to a model.
type Message = { role: string; content: string | null | { type: string; image_url?: { url: string } }[] }
let code = ""
let answer: Message[] = []
const model = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const { messages } = await request.json() as { messages: Message[] }
    const done = messages.some(m => m.role === "tool")
    if (done) answer = messages
    const delta = done ? { content: "OK" } : { tool_calls: [{
      index: 0, id: "call_window", type: "function", function: { name: "execute", arguments: JSON.stringify({ code }) },
    }] }
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
      id: "chatcmpl-window", object: "chat.completion.chunk", model: "test", created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, done ? "stop" : "tool_calls") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } })
  },
})

function configure(allow: boolean) {
  writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
    plugins: [new URL("../../", import.meta.url).href],
    permissions: [
      { action: "desktop", resource: "*", effect: "deny" },
      ...(allow ? [{ action: "desktop", resource: appId.replaceAll("\\", "/"), effect: "allow" }] : []),
    ],
    providers: { fixture: {
      name: "Local fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${model.url.origin}/v1`, apiKey: "fixture", encoding: "none" },
      models: { test: { capabilities: { tools: true, input: ["text", "image"], output: ["text"] } } },
    } },
    model: "fixture/test",
  }))
}

configure(false)
const server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { ...opts, timeout: 90_000 })
server.stderr.resume()
try {
  const url = await serverAddress()
  const signal = new AbortController().signal
  const apps = await helper.resolve(String(pair.pid), signal)
  assert.equal(apps[0]?.appId, appId)
  const invoke = (...args: string[]) => {
    const result = promisify(execFile)(cli, [...args, "--server", url], { ...opts, timeout: 25_000 })
    result.child.stdin?.end()
    return result
  }
  const run = async (program: string) => {
    code = program
    answer = []
    await invoke("run", "--format", "json", "-m", "fixture/test", "--title", "Window test", "Observe fixture")
    const result = answer.find(m => m.role === "tool")?.content
    assert(typeof result === "string", "模型未收到 Code Mode 返回值")
    return result
  }
  const list = `const result = await tools.desktop.windows({app:${pair.pid}});
    const list = typeof result === "string" ? JSON.parse(result) : result;`
  const target = { appId, pid: pair.pid, windowId: ids.B.windowId }
  const initial = await pair.state()
  assert.match(await run(`${list} return list`), /Permission denied: desktop/)
  assert.match(await run(`return await tools.desktop.click({
    target:${JSON.stringify(target)}, snapshotId:"denied", elementToken:"denied"
  })`), /Permission denied: desktop/)
  assert.deepEqual(await pair.state(), initial)
  console.log("PASS desktop 同时拒绝读取和后台点击")
  configure(true)
  await invoke("api", "post", "/api/location/reload")
  const snapshots = new Set<string>()
  for (const id of ["A", "B", "A"] as const) {
    if (snapshots.size === 2) await invoke("api", "post", "/api/location/reload")
    const expected = ids[id]
    const [app] = await helper.verify(apps, expected.windowId, signal)
    assert.equal(app.dpi, expected.dpi)
    assert(app.windowSize, "未能核对窗口尺寸")
    const text = await run(`${list}
      const w = list.windows?.find(w => w.title === "OC Window ${id}");
      if (!w || w.target.windowId !== "${expected.windowId}") return list;
      if (w.width !== ${app.windowSize.width} || w.height !== ${app.windowSize.height}) return {code:"size_mismatch", w};
      return await tools.desktop.window_state({target:w.target, includeScreenshot:true})`)
    const state = JSON.parse(text)
    assert.deepEqual(state.target, { appId, pid: pair.pid, windowId: expected.windowId }, text)
    assert.equal(state.treeSource, windows ? "UIA" : "AX")
    assert(state.snapshotId && !snapshots.has(state.snapshotId))
    snapshots.add(state.snapshotId)
    assert(state.elements?.some((e: { label: string; elementToken: string }) => e.label === `Action-${id}` && e.elementToken), text)
    assert(!text.includes(`Action-${id === "A" ? "B" : "A"}`))
    const uri = answer.flatMap(m => Array.isArray(m.content) ? m.content : []).find(p => p.type === "image_url")?.image_url?.url
    assert(uri && uri.startsWith("data:image/"), `模型未收到截图：${text}`)
    const image = sharp(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"))
    const { width, height } = await image.metadata()
    assert.deepEqual(state.image, { width, height, coordinateSpace: "window-image" })
    assert(Math.max(width, height) <= 1280)
    const pixel = await image.extract({ left: width >> 1, top: height >> 1, width: 1, height: 1 }).raw().toBuffer()
    assert(id === "A" ? pixel[1] > pixel[2] + 100 : pixel[2] > pixel[1] + 100, "窗口中心色与目标不符")
    console.log(`PASS ${id} ${state.treeSource} ${width}×${height} ${app.dpi} DPI ${expected.secondary ? "副屏" : "主屏"}`)
  }
  if (!ids.B.secondary) console.log("SKIP 副屏：当前单屏")
  const scales = new Set([ids.A.dpi, ids.B.dpi])
  if (windows && !(scales.has(96) && scales.has(144)))
    console.log("SKIP 100% / 150% 混合 DPI：显示配置不匹配")
  if (!windows && Math.max(ids.A.dpi, ids.B.dpi) < 144) console.log("SKIP Retina：未检测到 2× 屏幕")

  // All observations and inputs must share the same live OpenCode session.
  const actions = await run(`
    const decode = value => typeof value === "string" ? JSON.parse(value) : value;
    const launch = decode(await tools.desktop.launch({app:${JSON.stringify(appId)}}));
    if (launch.launch !== "reused") return launch;
    const target = launch.windows.find(w => w.target.windowId === "${ids.B.windowId}")?.target;
    if (!target || target.pid !== ${pair.pid}) return launch;
    const observe = async () => decode(await tools.desktop.window_state({target}));
    const address = async (role, label) => {
      const frame = await observe();
      const element = frame.elements.find(e => e.role === role && (!label || e.label === label));
      return {target, snapshotId: frame.snapshotId, elementToken: element.elementToken};
    };
    const button = await address("${windows ? "Button" : "AXButton"}", "Action-B");
    const click = decode(await tools.desktop.click(button));
    if (click.code) return click;
    const stale = decode(await tools.desktop.click(button));
    const field = () => address("${windows ? "Edit" : "AXTextField"}");
    const typed = decode(await tools.desktop.type({...await field(), text:"中文"}));
    const key = decode(await tools.desktop.key({...await field(), combo:"left"}));
    ${windows ? `
    const value = decode(await tools.desktop.set_value({...await field(), value:"后台 579"}));
    const scroll = decode(await tools.desktop.scroll({...await address("List"), direction:"down", by:"page", amount:1}));
    ` : `
    const value = decode(await tools.desktop.set_value({...await address("AXSlider"), value:"76"}));
    const frame = decode(await tools.desktop.window_state({target, includeScreenshot:true}));
    const scale = frame.image.width / ${ids.B.contentWidth};
    const scroll = decode(await tools.desktop.scroll({target, snapshotId:frame.snapshotId,
      x:Math.round(200*scale), y:Math.round(frame.image.height-35*scale), direction:"down", by:"line", amount:1}));
    `}
    const edit = (await observe()).elements.find(e => e.role === "${windows ? "Edit" : "AXTextField"}");
    return {click, stale, typed, key, value, scroll, text:edit.value};
  `)
  const report = JSON.parse(actions)
  assert.equal(report.stale?.code, "stale_snapshot", actions)
  for (const result of [report.click, report.key, report.value, report.scroll, ...(!windows ? [report.typed] : [])]) {
    assert.deepEqual(result.target, target)
    assert.equal(result.mode, "background")
    assert(!result.code && ["confirmed", "unverifiable"].includes(result.effect), actions)
    assert.notEqual(result.route, "global_input")
  }
  if (windows) assert.equal(report.typed.effect, "refused")
  const { A, B } = await pair.state()
  assert.deepEqual(A, initial.A)
  assert.equal(B.presses, 1)
  assert.equal(B.arrows, 1)
  assert.equal(B.text, windows ? "后台 579" : "中文")
  assert.equal(report.text, B.text)
  if (windows) assert(B.top! > 0)
  else {
    assert.equal(B.slider, 76)
    assert.equal(B.wheels, 1)
  }
  console.log("PASS 同一 desktop 应用授权：六个后台工具、快照失效、B 窗回读及 A 窗隔离")
} finally {
  server.kill()
  model.stop(true)
  await pair.close()
}
