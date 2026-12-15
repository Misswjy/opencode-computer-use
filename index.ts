import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdir, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPER = path.join(HERE, "bin", "cua-helper")
const SHOT_DIR = path.join(tmpdir(), "opencode-cua")
const SHOT_PATH = path.join(SHOT_DIR, "screenshot.jpg")

type HelperResult = Record<string, unknown> & { ok: boolean; error?: string; code?: string }

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type PermissionInput = Parameters<PluginContext["permission"]["assert"]>[0]
type ToolCallContext = {
  readonly signal: AbortSignal
  readonly sessionID: PermissionInput["sessionID"]
  readonly agent: PermissionInput["agent"]
  readonly messageID: string
  readonly id: string
}

type TargetApp = { name: string; bundleId: string; pid: number }
type AxisScale = { x: number; y: number }

const ACTIVE_ACTIONS = new Set(["click", "drag", "type", "key", "scroll"])

function scaleCoord(value: number, scale: number): number {
  return Math.round(value * scale * 100) / 100
}

// Sensitive applications are denied before any permission prompt. Bundle IDs are compared case-insensitively.
const SENSITIVE_BUNDLES = new Set(
  [
    // Password managers and credential stores
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.agilebits.onepassword4",
    "com.bitwarden.desktop",
    "com.lastpass.LastPass",
    "com.dashlane.Dashlane",
    "com.callpod.keeper",
    "org.keepassxc.keepassxc",
    "in.sinew.Enpass-Desktop",
    "com.nordpass.NordPass",
    "ch.protonpass.app",
    // Apple credential / system security surfaces
    "com.apple.Passwords",
    "com.apple.keychainaccess",
    "com.apple.systempreferences",
    "com.apple.Wallet",
    "com.apple.SecurityAgent",
  ].map((id) => id.toLowerCase()),
)

async function releaseStuckInputs() {
  // The helper also cleans up on SIGTERM; this covers SIGKILL, crashes and timeouts.
  try {
    await execFileAsync(HELPER, ["release-all"], { timeout: 2_000, maxBuffer: 64 * 1024 })
  } catch {
    // Best-effort cleanup must never hide the original error.
  }
}

async function runHelper(args: string[], signal?: AbortSignal): Promise<HelperResult> {
  if (signal?.aborted) return { ok: false, code: "cancelled", error: "desktop action cancelled" }
  if (ACTIVE_ACTIONS.has(args[0] ?? "")) {
    // Show/pulse the screen-edge glow indicator while any desktop action is happening.
    try {
      await execFileAsync(HELPER, ["overlay", "--show", "--ttl", "3000"], { timeout: 3_000, signal })
    } catch {
      // Indicator failure must never block the actual action.
    }
  }
  if (signal?.aborted) return { ok: false, code: "cancelled", error: "desktop action cancelled" }
  try {
    const { stdout } = await execFileAsync(HELPER, args, {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    })
    return JSON.parse(stdout.trim()) as HelperResult
  } catch (error) {
    const e = error as {
      name?: string
      code?: string | number
      killed?: boolean
      signal?: string | null
      stdout?: string
      stderr?: string
      message?: string
    }
    if (signal?.aborted || e.name === "AbortError" || e.code === "ABORT_ERR") {
      if (ACTIVE_ACTIONS.has(args[0] ?? "")) await releaseStuckInputs()
      return { ok: false, code: "cancelled", error: "desktop action cancelled" }
    }
    if (ACTIVE_ACTIONS.has(args[0] ?? "") && (e.killed || e.signal)) await releaseStuckInputs()
    if (e.killed) {
      return { ok: false, code: "timeout", error: "desktop action timed out" }
    }
    const raw = (e.stdout ?? "").trim()
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as HelperResult
        if (parsed && parsed.ok === false) return parsed
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      code: "helper_failed",
      error: e.stderr?.trim() || e.message || "helper failed",
    }
  }
}

async function resolveTargetApp(query: string | undefined, signal: AbortSignal): Promise<TargetApp> {
  const args = ["app-info"]
  if (query) args.push("--app", query)
  const result = await runHelper(args, signal)
  if (!result.ok) fail(result)
  const name = typeof result.name === "string" ? result.name : ""
  const bundleId = typeof result.bundleId === "string" ? result.bundleId : ""
  const pid = Number(result.pid ?? 0)
  if (!bundleId) {
    fail({
      ok: false,
      code: "app_unidentified",
      error: `Cannot determine bundle identifier for application "${name || query || "unknown"}"`,
    })
  }
  return { name, bundleId, pid }
}

async function authorizeApp(
  ctx: PluginContext,
  toolCtx: ToolCallContext,
  tool: string,
  app: TargetApp,
): Promise<void> {
  if (SENSITIVE_BUNDLES.has(app.bundleId.toLowerCase())) {
    fail({
      ok: false,
      code: "sensitive_app",
      error: `Access to sensitive application "${app.name}" (${app.bundleId}) is denied by default.`,
    })
  }
  await ctx.permission.assert({
    sessionID: toolCtx.sessionID,
    agent: toolCtx.agent,
    action: "desktop",
    resources: [app.bundleId],
    save: [app.bundleId],
    metadata: { app: app.name, bundleId: app.bundleId, pid: app.pid, tool },
    source: { type: "tool", messageID: toolCtx.messageID, id: toolCtx.id },
  })
}

async function prepareApp(
  ctx: PluginContext,
  toolCtx: ToolCallContext,
  tool: string,
  query?: string,
): Promise<TargetApp> {
  const app = await resolveTargetApp(query, toolCtx.signal)
  await authorizeApp(ctx, toolCtx, tool, app)
  return app
}

function fail(result: HelperResult): never {
  throw new Error(`[${result.code ?? "error"}] ${result.error ?? "desktop helper failed"}`)
}

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("[cancelled] desktop action cancelled"))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("[cancelled] desktop action cancelled"))
    signal.addEventListener("abort", onAbort, { once: true })
    previous.then(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    })
  })
}

function createDesktopMutex() {
  let tail: Promise<void> = Promise.resolve()

  return async function withDesktopLock<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new Error("[cancelled] desktop action cancelled")

    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = tail
    // Chain only non-rejecting turn promises so one failed action can never poison the queue.
    tail = previous.then(() => current)

    try {
      await waitForTurn(previous, signal)
      if (signal.aborted) throw new Error("[cancelled] desktop action cancelled")
      return await task()
    } finally {
      release()
    }
  }
}

export default Plugin.define({
  id: "computer-use",
  async setup(ctx) {
    const withDesktopLock = createDesktopMutex()
    const screenshotScales = new Map<number, AxisScale>()
    const getDisplayScale = (display: number | undefined): AxisScale => {
      if (display === undefined) return { x: 1, y: 1 }
      const scale = screenshotScales.get(display)
      if (!scale) {
        fail({
          ok: false,
          code: "screenshot_scale_missing",
          error: `No screenshot scale cached for display ${display}. Call desktop_screenshot with this display first, or omit display and use global logical coordinates.`,
        })
      }
      return scale
    }
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "desktop",
        description: "操作本机桌面（macOS）：截屏、读取无障碍控件树、鼠标点击/拖拽、键盘输入、按键组合、滚轮，用于操作浏览器之外的桌面应用。",
      })

      editor.add({
        name: "screenshot",
        description:
          "截取指定显示器的屏幕并返回压缩后的 JPEG 图像（最长边≤1280，质量自适应压到目标≤80KB）。" +
          "返回值 meta 包含 display.index、width/height 与 scale/scaleX/scaleY：" +
          "把图像上的坐标传给 desktop_click / desktop_drag / desktop_scroll 时必须带上同一个 display 序号（主显示器也要传），插件会按最近一次该显示器截图的缩放比例换算成逻辑坐标。" +
          "不传 display 时则视为全局逻辑坐标（例如 desktop_ax_tree 返回的坐标）。每次操作后重新截屏确认结果。",
        input: {
          type: "object",
          properties: {
            display: { type: "integer", minimum: 0, description: "显示器序号，默认 0（主显示器）。" },
          },
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { display } = input as { display?: number }
            const target = await prepareApp(ctx, toolCtx, "desktop_screenshot")
            await mkdir(SHOT_DIR, { recursive: true })
            const args = [
              "screenshot",
              "--out", SHOT_PATH,
              "--quality", "0.45",
              "--max-dim", "1280",
              "--expect-bundle", target.bundleId,
            ]
            if (display !== undefined) args.push("--display", String(display))
            const result = await runHelper(args, toolCtx.signal)
            if (!result.ok) fail(result)
            const bytes = await readFile(SHOT_PATH)
            const scaleX =
              typeof result.scaleX === "number"
                ? result.scaleX
                : typeof result.scale === "number"
                  ? result.scale
                  : 1
            const scaleY = typeof result.scaleY === "number" ? result.scaleY : scaleX
            const displayMeta = result.display as { index?: number } | undefined
            const displayIndex = typeof displayMeta?.index === "number" ? displayMeta.index : (display ?? 0)
            screenshotScales.set(displayIndex, { x: scaleX, y: scaleY })
            const meta = {
              width: result.width,
              height: result.height,
              logicalWidth: result.logicalWidth,
              logicalHeight: result.logicalHeight,
              scale: result.scale,
              scaleX,
              scaleY,
              quality: result.quality,
              bytes: result.bytes,
              display: result.display,
              displays: result.displays,
              note: "压缩截图：图像坐标与逻辑坐标按 scale 换算；用该图像坐标点击/拖拽/滚动时请传同一个 display 序号。操作后请再次截屏确认。",
            }
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(meta) },
                {
                  type: "file" as const,
                  uri: `data:image/jpeg;base64,${bytes.toString("base64")}`,
                  mime: "image/jpeg",
                  name: "screenshot.jpg",
                },
              ],
            }
          }),
      })

      editor.add({
        name: "ax_tree",
        description:
          "读取桌面应用（默认当前前台应用）的 macOS 无障碍控件树，返回角色、标题/描述/值/占位符以及每个控件中心点的全局逻辑坐标。" +
          "默认最多返回 120 个节点，单次输出限制在约 30KB 内。" +
          "坐标可直接传给 desktop_click 或 desktop_drag（不要传 display 参数）。" +
          "适合稳定定位按钮、输入框、菜单项；对 Electron/浏览器类应用可能只能拿到较少节点，此时改用 desktop_screenshot。" +
          "返回的节点是快照，操作后请重新获取。",
        input: {
          type: "object",
          properties: {
            app: { type: "string", description: "可选：应用名称、Bundle ID 或 PID，默认当前前台应用。" },
            depth: { type: "integer", minimum: 0, maximum: 30, description: "遍历最大深度，默认 8。" },
            maxNodes: { type: "integer", minimum: 1, maximum: 300, description: "返回节点上限，默认 120。" },
            all: { type: "boolean", description: "是否包含布局等非交互节点，默认 false。" },
          },
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { app, depth, maxNodes, all } = input as {
              app?: string
              depth?: number
              maxNodes?: number
              all?: boolean
            }
            const target = await prepareApp(ctx, toolCtx, "desktop_ax_tree", app)
            const args = ["ax-tree", "--app", String(target.pid), "--expect-bundle", target.bundleId]
            if (depth !== undefined) args.push("--depth", String(depth))
            if (maxNodes !== undefined) args.push("--max-nodes", String(maxNodes))
            if (all) args.push("--all")
            const result = await runHelper(args, toolCtx.signal)
            if (!result.ok) fail(result)
            return { content: String(result.text ?? "") }
          }),
      })

      editor.add({
        name: "drag",
        description:
          "按住鼠标从起点 (fromX, fromY) 拖到终点 (toX, toY)，用于选择文本、拖动滑块/滚动条、移动窗口或拖拽文件；可同时按住修饰键（modifiers，如 Ctrl 拖拽）。" +
          "坐标：传 display 时起终点使用该显示器最近一次 desktop_screenshot 的图像像素坐标，插件按截图 scale 自动换算为逻辑坐标；不传 display 时为全局逻辑坐标（可用 desktop_ax_tree 的坐标，不要传 display）。",
        input: {
          type: "object",
          properties: {
            fromX: { type: "number", description: "起点 X 坐标。" },
            fromY: { type: "number", description: "起点 Y 坐标。" },
            toX: { type: "number", description: "终点 X 坐标。" },
            toY: { type: "number", description: "终点 Y 坐标。" },
            display: { type: "integer", minimum: 0, description: "可选：起终点坐标来自该显示器最近一次 desktop_screenshot 时传入。" },
            durationMs: { type: "integer", minimum: 50, maximum: 10000, description: "拖动持续时间（毫秒），默认 500。" },
            button: { type: "string", enum: ["left", "right", "middle"], description: "鼠标按键，默认 left。" },
            modifiers: {
              type: "array",
              items: { type: "string", enum: ["cmd", "ctrl", "alt", "shift", "fn"] },
              description: "可选：拖拽过程中按住的修饰键，例如 [\"ctrl\"]、[\"shift\"]、[\"alt\"]；会在按下鼠标前按下，释放鼠标后松开。",
            },
          },
          required: ["fromX", "fromY", "toX", "toY"],
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { fromX, fromY, toX, toY, display, durationMs, button, modifiers } = input as {
              fromX: number
              fromY: number
              toX: number
              toY: number
              display?: number
              durationMs?: number
              button?: string
              modifiers?: string[]
            }
            const target = await prepareApp(ctx, toolCtx, "desktop_drag")
            const scale = getDisplayScale(display)
            const args = [
              "drag",
              "--from-x", String(scaleCoord(fromX, scale.x)),
              "--from-y", String(scaleCoord(fromY, scale.y)),
              "--to-x", String(scaleCoord(toX, scale.x)),
              "--to-y", String(scaleCoord(toY, scale.y)),
              "--expect-bundle", target.bundleId,
            ]
            if (display !== undefined) args.push("--display", String(display))
            if (durationMs !== undefined) args.push("--duration", String(durationMs))
            if (button) args.push("--button", button)
            if (modifiers && modifiers.length > 0) args.push("--mods", modifiers.join(","))
            const result = await runHelper(args, toolCtx.signal)
            if (!result.ok) fail(result)
            return {
              content: JSON.stringify({
                ok: true,
                from: result.from,
                to: result.to,
                durationMs: result.durationMs,
                button: result.button,
                modifiers: result.mods ?? [],
              }),
            }
          }),
      })

      editor.add({
        name: "click",
        description:
          "在桌面坐标 (x, y) 点击鼠标。若坐标来自 desktop_screenshot 的图像像素，必须传入该截图返回的 display 序号（主显示器也要传），x/y 用图像内坐标，插件按该显示器最近一次截图的 scale 自动换算成逻辑坐标。" +
          "不传 display 时 x/y 视为全局逻辑坐标（主显示器左上角为 0,0，desktop_ax_tree 返回的也是全局坐标，此时不要传 display）。" +
          "可传 modifiers 按住修饰键，例如 [\"ctrl\"] 左键点击模拟 macOS 右键菜单，[\"cmd\"] 点击链接/选择多项。",
        input: {
          type: "object",
          properties: {
            x: { type: "number", description: "X 坐标（传 display 时为截图图像像素，否则为全局逻辑坐标）。" },
            y: { type: "number", description: "Y 坐标（传 display 时为截图图像像素，否则为全局逻辑坐标）。" },
            display: { type: "integer", minimum: 0, description: "可选：坐标来自该显示器最近一次 desktop_screenshot 时传入（来自 display.index）。" },
            button: { type: "string", enum: ["left", "right", "middle"], description: "鼠标按键，默认 left。" },
            count: { type: "integer", minimum: 1, maximum: 3, description: "点击次数，默认 1；2 为双击。" },
            modifiers: {
              type: "array",
              items: { type: "string", enum: ["cmd", "ctrl", "alt", "shift", "fn"] },
              description: "可选：点击时按住的修饰键，例如 [\"ctrl\"]、[\"cmd\"]、[\"shift\"]；会在点击前按下，点击后松开。",
            },
          },
          required: ["x", "y"],
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { x, y, display, button, count, modifiers } = input as {
              x: number
              y: number
              display?: number
              button?: string
              count?: number
              modifiers?: string[]
            }
            const target = await prepareApp(ctx, toolCtx, "desktop_click")
            const scale = getDisplayScale(display)
            const args = [
              "click",
              "--x", String(scaleCoord(x, scale.x)),
              "--y", String(scaleCoord(y, scale.y)),
              "--expect-bundle", target.bundleId,
            ]
            if (display !== undefined) args.push("--display", String(display))
            if (button) args.push("--button", button)
            if (count) args.push("--count", String(count))
            if (modifiers && modifiers.length > 0) args.push("--mods", modifiers.join(","))
            const result = await runHelper(args, toolCtx.signal)
            if (!result.ok) fail(result)
            return {
              content: JSON.stringify({
                ok: true,
                x: result.x,
                y: result.y,
                button: result.button,
                count: result.count,
                modifiers: result.mods ?? [],
              }),
            }
          }),
      })

      editor.add({
        name: "type",
        description:
          "向当前获得焦点的应用输入文本（支持任意 Unicode，包括中文）；换行符会发送回车键。输入前先用 desktop_click 聚焦目标输入框。",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "要输入的文本。" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { text } = input as { text: string }
            const target = await prepareApp(ctx, toolCtx, "desktop_type")
            const result = await runHelper(["type", "--text", text, "--expect-bundle", target.bundleId], toolCtx.signal)
            if (!result.ok) fail(result)
            return { content: JSON.stringify({ ok: true, typed: result.typed }) }
          }),
      })

      editor.add({
        name: "key",
        description:
          '发送按键或组合键。combo 用 "+" 连接，例如 "Return"、"Tab"、"Escape"、"cmd+c"、"cmd+shift+4"、"ctrl+left"。' +
          "支持 cmd/ctrl/alt/shift/fn 修饰键和常用命名键（回车、方向键、F1-F12、删除、翻页等）。",
        input: {
          type: "object",
          properties: {
            combo: { type: "string", description: '按键组合，如 "Return"、"cmd+c"、"cmd+shift+4"。' },
          },
          required: ["combo"],
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { combo } = input as { combo: string }
            const target = await prepareApp(ctx, toolCtx, "desktop_key")
            const result = await runHelper(["key", "--combo", combo, "--expect-bundle", target.bundleId], toolCtx.signal)
            if (!result.ok) fail(result)
            return { content: JSON.stringify({ ok: true, combo: result.combo }) }
          }),
      })

      editor.add({
        name: "scroll",
        description:
          "在桌面滚动鼠标滚轮。dy 为正向下滚动（查看下方内容），为负向上滚动；dx 为正向右滚动。可传 x/y 先把光标移到目标位置再滚动；若 x/y 来自 desktop_screenshot，请传 display，插件按该显示器最近一次截图的 scale 自动换算为逻辑坐标。",
        input: {
          type: "object",
          properties: {
            dy: { type: "integer", description: "垂直滚动像素量；正数向下，负数向上。常见 300-800。" },
            dx: { type: "integer", description: "水平滚动像素量；正数向右。" },
            x: { type: "number", description: "可选：滚动前把光标移动到的 X 坐标（传 display 时为截图图像像素）。" },
            y: { type: "number", description: "可选：滚动前把光标移动到的 Y 坐标（传 display 时为截图图像像素）。" },
            display: { type: "integer", minimum: 0, description: "可选：x/y 来自该显示器最近一次 desktop_screenshot 时传入。" },
          },
          additionalProperties: false,
        },
        options: { namespace: "desktop", codemode: true },
        execute: (input, toolCtx) =>
          withDesktopLock(toolCtx.signal, async () => {
            const { dy, dx, x, y, display } = input as {
              dy?: number
              dx?: number
              x?: number
              y?: number
              display?: number
            }
            const target = await prepareApp(ctx, toolCtx, "desktop_scroll")
            const args = ["scroll", "--dy", String(dy ?? 0), "--dx", String(dx ?? 0), "--expect-bundle", target.bundleId]
            if (x !== undefined && y !== undefined) {
              const scale = getDisplayScale(display)
              args.push("--x", String(scaleCoord(x, scale.x)), "--y", String(scaleCoord(y, scale.y)))
            }
            if (display !== undefined) args.push("--display", String(display))
            const result = await runHelper(args, toolCtx.signal)
            if (!result.ok) fail(result)
            return { content: JSON.stringify({ ok: true, dx: result.dx, dy: result.dy }) }
          }),
      })
    })
  },
})
