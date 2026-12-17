// Only the opt-in --foreground run uses real input and a covered primary display.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import sharp from "sharp"
import { startPair } from "./pair"

const windows = process.platform === "win32"
const foreground = process.argv.includes("--foreground")
const video = process.argv.includes("--video")
assert(!video || windows, "UIA 实时验收需要 Windows")
const cli = process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? Bun.which("opencode")
assert(cli, "请把 OpenCode V2 CLI 加入 PATH，或把可执行文件绝对路径作为参数传入。")
const release = process.env.TEST_PLUGIN_DIR
const plugin = release ? Bun.pathToFileURL(release + "/") : new URL("../../", import.meta.url)
const { helper }: typeof import("../../src/helper") = await import(new URL("src/helper.ts", plugin).href)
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
type Message = { role: string; content: string | null | { type: string; text?: string; image_url?: { url: string } }[] }
let code = ""
let answer: Message[] = []
let decisions = 0
async function decide(messages: Message[]) {
  assert.match(String(messages[0].content), /Windows/)
  const body = messages[1].content
  const text = typeof body === "string" ? body : body?.find(part => part.type === "text")?.text
  assert(text)
  const { controls, frame, window } = JSON.parse(text.slice(text.indexOf("\n") + 1))
  assert.equal(window.target.windowId, ids.B.windowId)
  const field = controls.find((e: { label: string }) => e.label === "Edit-B")
  assert(field?.elementToken)
  let action
  switch (++decisions) {
    case 1: {
      assert(Array.isArray(body))
      const uri = body.find(part => part.type === "image_url")?.image_url?.url
      assert(uri?.startsWith("data:image/jpeg;base64,"))
      const jpeg = sharp(Buffer.from(uri!.split(",")[1], "base64"))
      const { width, height } = await jpeg.metadata()
      assert.deepEqual([width, height], [frame.width, frame.height])
      const [r,g,b] = await jpeg.extract({ left: width >> 1, top: height >> 1, width: 1, height: 1 }).raw().toBuffer()
      assert(b > Math.max(r, g) + 100, "视频帧未匹配 B 窗")
      const scale = width / ids.B.contentWidth
      action = { action: "click", x: Math.round(72 * scale), y: Math.round(height - 160 * scale) }
      break
    }
    case 2:
      action = { action: "set_value", elementToken: field.elementToken, value: "视频 987" }
      break
    case 3:
      assert.equal(field.value, "视频 987")
      action = { action: "scroll", elementToken: controls.find((e: { role: string }) => e.role === "List").elementToken,
        by: "page", direction: "down" }
      break
    default:
      action = { action: "done", summary: "已核对测试窗口" }
  }
  return Response.json({ choices: [{ message: { content: JSON.stringify(action) } }] })
}
const model = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const { messages, model } = await request.json() as { messages: Message[]; model: string }
    if (video && model === "fixture-vision") return decide(messages)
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

function configure({ allow = false, interactive = false, plugins = [plugin.href], permissions }: {
  allow?: boolean; interactive?: boolean; plugins?: string[]; permissions?: object[]
} = {}) {
  writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
    plugins,
    permissions: permissions ?? [
      { action: "desktop", resource: "*", effect: "deny" },
      { action: "desktop_foreground", resource: "*", effect: "deny" },
      { action: "desktop_display", resource: "*", effect: "deny" },
      ...(allow ? [{ action: "desktop", resource: appId.replaceAll("\\", "/"), effect: "allow" }] : []),
      ...(interactive ? [
        { action: "desktop_foreground", resource: appId.replaceAll("\\", "/"), effect: "allow" },
        { action: "desktop_display", resource: "primary", effect: "allow" },
      ] : []),
    ],
    providers: { fixture: {
      name: "Local fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${model.url.origin}/v1`, apiKey: "fixture", encoding: "none" },
      models: { test: { capabilities: { tools: true, input: ["text", "image"], output: ["text"] } } },
    } },
    model: "fixture/test",
  }))
}

env.FIXTURE_BASE_URL = `${model.url.origin}/v1`
env.FIXTURE_API_KEY = "fixture"
configure()
const server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { ...opts, timeout: 90_000 })
server.stderr.resume()
let fronted = false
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
  const click = (mode: string) => `return await tools.desktop.click({
    target:${JSON.stringify(target)}, snapshotId:"denied", elementToken:"denied", mode:"${mode}"
  })`
  const initial = await pair.state()
  assert.match(await run(`${list} return list`), /Permission denied: desktop/)
  assert.match(await run(click("background")), /Permission denied: desktop/)
  if (video) {
    assert.match(await run(`return await tools.desktop.stream_start({target:${JSON.stringify(target)}})`), /Permission denied: desktop/)
    assert.match(await run(`return await tools.desktop.realtime_run({target:${JSON.stringify(target)}, goal:"检查测试窗口",
      model:{providerID:"fixture",modelID:"fixture-vision"}})`), /Permission denied: desktop/)
    assert.equal(decisions, 0)
  }
  assert.deepEqual(await pair.state(), initial)
  console.log("PASS desktop 同时拒绝读取和后台点击")
  configure({ allow: true })
  await invoke("api", "post", "/api/location/reload")
  const display = `return await tools.desktop.screenshot({mode:"foreground", display:"primary"})`
  assert.match(await run(display), /Permission denied: desktop_display/)
  if (video) assert.match(await run(`return await tools.desktop.stream_start({display:"primary"})`), /Permission denied: desktop_display/)
  assert.match(await run(click("foreground")), /Permission denied: desktop_foreground/)
  console.log("PASS desktop 允许时，主屏截图和前台输入仍可独立拒绝")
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
  async function checkBackground() {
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
  }
  if (foreground) {
    configure({ allow: true, interactive: true })
    await invoke("api", "post", "/api/location/reload")
  }
  await checkBackground()
  if (video) {
    const before = await pair.state()
    const outcome = await run(`
      const decode = value => typeof value === "string" ? JSON.parse(value) : value;
      const result = decode(await tools.desktop.realtime_run({
        target:${JSON.stringify(target)}, goal:"单击 B 窗按钮一次，把 Edit-B 整个值替换成 视频 987，再向下翻一页。",
        model:{providerID:"fixture",modelID:"fixture-vision"}, maxSteps:5, timeoutMs:18000, fps:4,
      }));
      if (result.status !== "done") return result;
      const status = decode(await tools.desktop.realtime_status({runId:result.runId}));
      const {streams} = decode(await tools.desktop.stream_status({}));
      return {result, status:status.run.status, phase:streams[0].phase, sent:streams[0].stats.framesSent}`)
    const report = JSON.parse(outcome)
    assert.equal(report.status, "done", outcome)
    assert.equal(decisions, 4)
    assert.equal(report.result.steps, 3)
    assert(report.sent > 0 && report.phase === "stopped")
    const { A, B } = await pair.state()
    assert.deepEqual(A, before.A)
    assert.equal(B.presses, before.B.presses + 1, outcome)
    assert.equal(B.text, "视频 987")
    assert(B.top! > before.B.top!)
    console.log("PASS 实时 Agent：本地模型收到 B 窗 JPEG，视频坐标单击、UIA 整值替换和翻页均已回读，流已停止")
  }
  if (release) {
    const catalog = `return search({namespace:"desktop", limit:30}).items.map(item => item.path).sort()`
    const expected = [...(windows ? ["activate"] : []), "click", "key", "launch", "realtime_run", "realtime_status", "realtime_stop", "screenshot", "scroll", "set_value", "stream_start", "stream_status", "stream_stop", "type", "window_state", "windows"]
      .map(name => `tools.desktop.${name}`)
    assert.deepEqual(JSON.parse(await run(catalog)), expected)
    // Non-interactive `opencode run` rejects ask requests and prints their exact resources.
    const guide = readFileSync(new URL("README.md", plugin), "utf8")
    const { permissions } = JSON.parse(guide.match(/```json\r?\n([\s\S]+?)\r?\n```/)![1])
    const ask = async (program: string, action: string, resource: string) => {
      code = program
      const { stderr } = await invoke("run", "--format", "json", "-m", "fixture/test", "--title", "Ask test", "Observe fixture")
      assert(stderr.includes(`permission requested: ${action} (${resource}); auto-rejecting`), stderr)
    }
    assert.deepEqual(permissions.at(-1), { action: "desktop_display", resource: "primary", effect: "ask" })
    configure({ permissions })
    await invoke("api", "post", "/api/location/reload")
    await ask(`${list} return list`, "desktop", appId)
    await ask(click("background"), "desktop", appId)
    await ask(display, "desktop_display", "primary")
    configure({ permissions: [...permissions, { action: "desktop", resource: appId.replaceAll("\\", "/"), effect: "allow" }] })
    await invoke("api", "post", "/api/location/reload")
    await ask(click("foreground"), "desktop_foreground", appId)
    console.log("PASS 安装指南 ask：观察与后台点击共用 appId，前台输入和主屏单独询问")
    configure({ plugins: [] })
    await invoke("api", "post", "/api/location/reload")
    assert.deepEqual(JSON.parse(await run(catalog)), [])
    configure({ allow: true })
    await invoke("api", "post", "/api/location/reload")
    assert.deepEqual(JSON.parse(await run(catalog)), expected)
    const restored = JSON.parse(await run(`${list} return list`))
    assert(restored.windows.some((w: { target: typeof target }) => w.target.windowId === target.windowId))
    console.log(`PASS 发布包 ${expected.length} 个工具、卸载后目录清空、重新加载后读取原窗口`)
  }
  if (foreground) {
    // Unlike a physical click, a programmatic activation is considered self-activation
    // by 0.76.2's key_focus_guard during its 2500 ms post-action order watch.
    if (!windows) await Bun.sleep(2500)
    await pair.state("front-A")
    fronted = true
    assert.equal((await helper.verify(apps, ids.A.windowId, signal))[0].focused, true, "未取得 A 窗焦点")
    const { A, B } = await pair.state()
    const setup = `
      const target = ${JSON.stringify(target)};
      const mode = "foreground";
      const read = async (includeScreenshot=false) => {
        const result = await tools.desktop.window_state({target, includeScreenshot});
        return typeof result === "string" ? JSON.parse(result) : result;
      };
      const address = async label => {
        const frame = await read();
        return {target, mode, snapshotId:frame.snapshotId, elementToken:frame.elements.find(e => e.label === label).elementToken};
      };`
    const refused = await run(`${setup} return await tools.desktop.click(await address("Action-B"))`)
    assert.equal(JSON.parse(refused).code, "target_focus_unconfirmed", refused)
    assert.deepEqual(await pair.state(), { A, B })
    console.log("PASS 同进程 A 窗置前时拒绝向 B 窗投递")

    await pair.state("front-B")
    const [front] = await helper.verify(apps, ids.B.windowId, signal)
    assert.equal(front.focused, true, "前台验收需要 B 窗为当前焦点")
    const output = await run(`${setup}
      const current = await read();
      if (!current.focused) return {code:"not_focused", current};
      const click = await tools.desktop.click(await address("Action-B"));
      const typed = await tools.desktop.type({...await address("Edit-B"), text:"字"});
      const key = await tools.desktop.key({...await address("Edit-B"), combo:"shift+left"});
      const pad = await read(true);
      const padScale = pad.image.width / ${ids.B.contentWidth};
      const shifted = await tools.desktop.click({target, mode, snapshotId:pad.snapshotId, modifiers:["shift"],
        x:Math.round(200*padScale), y:Math.round(pad.image.height-35*padScale)});
      const frame = await read(true);
      const scale = frame.image.width / ${ids.B.contentWidth};
      const scroll = await tools.desktop.scroll({target, mode, snapshotId:frame.snapshotId,
        x:Math.round(${windows ? 72 : 200}*scale), y:Math.round(frame.image.height-35*scale), direction:"down", by:"line", amount:1});
      return [click, typed, key, shifted, scroll].map(v => typeof v === "string" ? JSON.parse(v) : v)`)
    const results = JSON.parse(output)
    assert.equal(results.length, 5, output)
    for (const result of results) {
      assert.deepEqual(result.target, target)
      assert.equal(result.mode, "foreground")
      assert(!result.code && result.delivery?.mode !== "background", output)
    }
    const after = await pair.state()
    assert.deepEqual(after.A, A)
    assert.equal(after.B.presses, B.presses + 1)
    assert(after.B.text.includes("字"), JSON.stringify(after.B))
    assert.equal(after.B.shifted, B.shifted! + 1)
    assert.equal(after.B.shiftedDowns, B.shiftedDowns! + 1)
    assert.equal(after.B.downs, B.downs! + 1)
    assert.equal(after.B.ups, B.ups! + 1)
    if (windows) assert(after.B.top! > B.top!, JSON.stringify(after.B))
    else assert(after.B.wheels! > B.wheels!)
    console.log("PASS 同一实例后台转前台，点击、插入、组合键、Shift 单击和滚动", results.map((r: {route: string}) => r.route))

    await pair.state("cover")
    const info = JSON.parse(await run(display))
    await pair.state("uncover")
    assert.equal(info.image?.coordinateSpace, "desktop-image", JSON.stringify(info))
    assert(!info.snapshotId && !info.target)
    const uri = answer.flatMap(m => Array.isArray(m.content) ? m.content : []).find(p => p.type === "image_url")?.image_url?.url
    assert(uri && uri.startsWith("data:image/"))
    const image = sharp(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"))
    const { width, height } = await image.metadata()
    assert.equal(width, info.image.width)
    assert.equal(height, info.image.height)
    assert(Math.max(width, height) <= 1280)
    for (const left of [0, width >> 1, width - 1]) {
      const [r,g,b] = await image.clone().extract({ left, top: height >> 1, width: 1, height: 1 }).raw().toBuffer()
      assert(Math.max(r,g,b) - Math.min(r,g,b) < 8 && r > 30 && r < 140, `遮罩颜色异常 ${r},${g},${b}`)
    }
    console.log(`PASS 主屏 ${width}×${height}，无窗口快照，边缘未混入蓝光`)
  }
} finally {
  server.kill()
  model.stop(true)
  await pair.close(fronted)
}
