import type { Plugin } from "@opencode/plugin"
import type { ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { DesktopDriver } from "./driver"
import { checkCancelled, DesktopError } from "./errors"
import { helper, isSensitive, type App, type Identity } from "./helper"

const pid = z.int().positive().max(0x7fffffff)
const name = z.string().trim().min(1).regex(/^[^\0]+$/)
const windowsInput = z.strictObject({
  app: z.union([name, pid]).describe("运行中的应用名称、appId 或 PID。"),
})
const targetInput = z.strictObject({
  appId: name,
  pid,
  windowId: z.string().regex(/^[1-9]\d{0,19}$/).refine(id => id.length < 20 || id <= "18446744073709551615"),
}).describe("从 desktop_windows 返回值选定的窗口，windowId 为十进制字符串。")
const windowInput = z.strictObject({
  target: targetInput,
  includeTree: z.boolean().optional().describe("读取 AX / UIA 控件树，默认 true。"),
  includeScreenshot: z.boolean().optional().describe("同时返回单窗口截图，默认 false。"),
  query: name.optional().describe("按文本筛选控件，可用 | 分隔多个关键词。"),
  maxDepth: z.int().min(1).max(25).optional(),
  maxElements: z.int().min(1).max(300).optional().describe("最多返回的节点数，默认 120。"),
}).refine(input => input.includeTree !== false || input.includeScreenshot === true, "控件树和截图不能同时关闭。")

export type WindowRequest = z.infer<typeof windowInput>
export type Target = WindowRequest["target"]

const common = { target: targetInput, snapshotId: name, mode: z.literal("background").optional() }
const pixel = z.int().nonnegative()
const location = { elementToken: name.optional(), x: pixel.optional(), y: pixel.optional() }
const button = z.enum(["left", "middle", "right"]).optional()
const text = z.string().regex(/^[^\0]*$/)
const launchName = name.refine(value =>
  /^win32:exe:[a-z]:\\[^:*?"<>|\r\n]+\.exe$/i.test(value) ||
  /^win32:aumid:[^\\/:!\s]+![^\\/:!\s]+$/i.test(value) ||
  !/^\+?\d+$|^-|\s--?\w|[\\/:*?"<>|\r\n]/.test(value), "只接受应用名称或已核实的 appId。")

const backgroundInput = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("launch"), app: launchName }),
  z.strictObject({ tool: z.literal("click"), ...common, ...location, button, count: z.int().min(1).max(3).optional() }),
  z.strictObject({ tool: z.literal("type"), ...common, ...location, text: text.min(1) }),
  z.strictObject({ tool: z.literal("set_value"), ...common, elementToken: name, value: text }),
  z.strictObject({ tool: z.literal("key"), ...common, elementToken: name.optional(), combo: name }),
  z.strictObject({
    tool: z.literal("scroll"), ...common, ...location, direction: z.enum(["up", "down", "left", "right"]),
    amount: z.int().min(1).max(50), by: z.enum(["line", "page"]),
  }),
  z.strictObject({
    tool: z.literal("drag"), ...common, fromX: pixel, fromY: pixel, toX: pixel, toY: pixel,
    durationMs: z.int().min(0).max(10_000).optional(), button,
  }),
]).refine(input => {
  if (input.tool !== "click" && input.tool !== "type" && input.tool !== "scroll") return true
  if (input.x !== undefined || input.y !== undefined)
    return input.x !== undefined && input.y !== undefined && !input.elementToken
  return !!input.elementToken || input.tool === "type"
}, "定位只能使用一个 elementToken 或一对 x、y。")

export type InputAction = Exclude<z.infer<typeof backgroundInput>, { tool: "launch" }>

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  checkCancelled(signal)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DesktopError("cancelled", "桌面操作已取消。"))
    signal.addEventListener("abort", onAbort, { once: true })
    previous.then(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    })
  })
}

function createDesktopMutex() {
  let tail: Promise<void> = Promise.resolve()
  return async function withDesktopLock<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    const previous = tail
    // Keep the previous turn in the chain even if a waiting caller cancels.
    tail = previous.then(() => current)
    try {
      if (signal) {
        await waitForTurn(previous, signal)
        checkCancelled(signal)
      } else {
        await previous
      }
      return await task()
    } finally {
      release()
    }
  }
}

type Permission = Pick<Plugin.Context["permission"], "assert">
type Call = Pick<ToolContext, "signal" | "sessionID" | "id" | "messageID" | "agent">

export function createDesktop(
  permission: Permission, driver: DesktopDriver | DesktopError, platform = helper,
  disabledElectronDragApps: readonly string[] = [],
) {
  const withDesktopLock = createDesktopMutex()
  const stop = new AbortController()

  async function launch(client: DesktopDriver, id: string, app: Identity, running: App[], signal: AbortSignal) {
    const live = running.length ? running : await platform.resolve(app.appId, signal)
    if (live.length) {
      if (live.some(other => other.appId !== app.appId)) throw new DesktopError("target_changed", "应用身份与授权不匹配。")
      const verified = await platform.verify(live, undefined, signal)
      return client.windows(id, verified, signal, "reused")
    }
    const installed = await platform.installed(app.appId, signal)
    if (!installed.some(candidate => candidate.appId === app.appId))
      throw new DesktopError("target_changed", "安装记录已改变，请重新选择应用。")
    const launched = await client.launch(id, app, signal)
    const current = await platform.resolve(String(launched ?? app.appId), signal)
    if (!current.length) {
      return { content: JSON.stringify({
        code: "window_not_ready", appId: app.appId, reason: "已发出启动请求，应用尚未就绪，请稍后列出窗口。",
      }) }
    }
    if (current.some(other => other.appId !== app.appId))
      throw new DesktopError("target_changed", "启动后进程与获准的应用不匹配。")
    return client.windows(id, await platform.verify(current, undefined, signal), signal, "started")
  }

  async function execute(tool: "windows" | "window_state" | "background", input: unknown, call: Call) {
    const signal = AbortSignal.any([call.signal, stop.signal])
    let action: InputAction | undefined
    let launchId: string | undefined
    try {
      checkCancelled(signal)
      if (driver instanceof DesktopError) throw driver
      const parsed = ({ windows: windowsInput, window_state: windowInput, background: backgroundInput })[tool].safeParse(input)
      if (!parsed.success) throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
      const request = parsed.data
      const op = "tool" in request ? request.tool : tool
      if ("snapshotId" in request) action = request
      const target = "target" in request ? request.target : undefined
      const query = String("app" in request ? request.app : request.target.pid)
      const apps = await platform.resolve(query, signal)
      // A running instance and a different installed app may share a display name.
      const identities = op === "launch" && !apps.some(app => app.appId === query)
        ? [...apps, ...await platform.installed(query, signal)] : apps
      checkCancelled(signal)
      if (!identities.length) {
        if (target) throw new DesktopError("target_changed", "目标进程已退出或无法核实，请重新列出窗口。")
        if (op === "launch") throw new DesktopError("app_unidentified", "找不到可核实的应用安装记录。")
        throw new DesktopError("app_unidentified", "无法核实运行中的应用，请提供准确名称、appId 或 PID。")
      }
      if (identities.some(isSensitive)) throw new DesktopError("sensitive_app", "默认禁止访问此敏感应用。")
      const app = identities[0]
      if (target && (apps[0].pid !== target.pid || app.appId !== target.appId))
        throw new DesktopError("target_changed", "PID 的实际应用身份与目标不符，请重新列出窗口。")
      if (identities.some(other => other.appId !== app.appId)) {
        const candidates = [...new Map(identities.map(({ appId, name }) => [appId, { appId, name }])).values()]
        const reason = op === "launch" ? "有多个同名应用，请指定 appId。" : "有多个同名应用，请指定 appId 或 PID。"
        return { content: JSON.stringify({ code: "window_ambiguous", reason, candidates }) }
      }
      const electronDrag = op === "drag" && app.electron
      if (electronDrag && disabledElectronDragApps.includes(app.appId))
        throw new DesktopError("background_unavailable", "已为该应用关闭 Electron 主进程脚本拖拽。")

      // Asking must not hold the desktop lock. Propagate OpenCode permission rejections unchanged.
      await permission.assert({
        sessionID: call.sessionID, agent: call.agent,
        source: { type: "tool", messageID: call.messageID, id: call.id },
        action: "desktop", resources: [app.appId], save: [app.appId],
        metadata: {
          tool: `desktop_${op}`, mode: "background", app: app.name, appId: app.appId,
          pid: target?.pid ?? (apps.length === 1 ? apps[0].pid : undefined), windowId: target?.windowId,
          includeScreenshot: "includeScreenshot" in request && request.includeScreenshot === true,
          ...(electronDrag && { electronDrag: "该动作可能通过 Node Inspector 在目标应用主进程中执行脚本。" }),
        },
      })

      async function dispatch(client: DesktopDriver) {
        if (op === "launch") {
          launchId = app.appId
          return launch(client, call.sessionID, app, apps, signal)
        }
        const verified = await platform.verify(apps, target?.windowId, signal)
        checkCancelled(signal)
        if (action) return client.input(call.sessionID, verified[0], action, signal)
        return "target" in request
          ? client.windowState(call.sessionID, verified[0], request, signal)
          : client.windows(call.sessionID, verified, signal)
      }
      return await withDesktopLock(signal, () =>
        dispatch(driver).finally(async () => {
          if (signal.aborted) await driver.endSession(call.sessionID)
        }))
    } catch (error) {
      if (signal.aborted && (error as Error).name === "AbortError") error = new DesktopError("cancelled", "桌面操作已取消。")
      if (!(error instanceof DesktopError)) throw error
      return { content: JSON.stringify({
        ...(action && { target: action.target, mode: "background", effect: "refused", route: "none" }),
        ...(launchId && { appId: launchId, mode: "background" }),
        ...(launchId && (error.code === "cancelled" || error.code === "timeout") && {
          effect: "unverifiable", next: "请先列出该应用的窗口核实启动结果，不要自动重启。",
        }),
        code: error.code, reason: error.message,
      }) }
    }
  }

  return {
    // Internal P2 entry point: the OpenCode registry stays read-only until both hosts pass P1.
    background: (input: unknown, call: Call) => execute("background", input, call),

    register(editor: Pick<ToolEditor, "namespace" | "add">) {
      editor.namespace({ name: "desktop", description: "在后台只读观察本机已授权应用的指定窗口（macOS / Windows）。" })
      const options = { namespace: "desktop", codemode: true }
      editor.add({
        name: "windows", options,
        description: "按应用名称、appId 或 PID 查找正在运行的应用。授权后只列该应用的窗口，选择一个 target 交给 desktop_window_state。",
        input: z.toJSONSchema(windowsInput, { target: "draft-7" }),
        execute: (input, call) => execute("windows", input, call),
      })
      editor.add({
        name: "window_state", options,
        description: "观察指定窗口，默认只读控件树。includeScreenshot=true 可取图，搭配 includeTree=false 可只取图。每次刷新 snapshotId；truncated 时请缩小查询范围。",
        input: {
          ...z.toJSONSchema(windowInput, { target: "draft-7" }),
          anyOf: [
            { properties: { includeTree: { const: true } } },
            { required: ["includeScreenshot"], properties: { includeScreenshot: { const: true } } },
          ],
        },
        execute: (input, call) => execute("window_state", input, call),
      })
    },

    async endSession(id: string) {
      if (driver instanceof DesktopError || stop.signal.aborted) return
      await withDesktopLock(undefined, () => driver.endSession(id))
    },

    async dispose() {
      stop.abort()
      if (!(driver instanceof DesktopError)) await withDesktopLock(undefined, () => driver.shutdown())
    },
  }
}
