import type { Plugin } from "@opencode/plugin"
import type { ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { Activity } from "./activity"
import { windowImageSize, type DesktopDriver } from "./driver"
import { checkCancelled, DesktopError } from "./errors"
import { helper, isSensitive, type App, type Identity } from "./helper"
import { StreamManager } from "./stream"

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

const common = {
  target: targetInput,
  snapshotId: name.describe("该窗口最新一次 desktop_window_state 返回的 snapshotId。投递后重新观察。"),
  mode: z.literal("background").optional(),
}
const interactive = { ...common, mode: z.enum(["background", "foreground"]).optional() }
const screenshotInput = z.strictObject({ mode: z.literal("foreground"), display: z.literal("primary") })
const pixel = z.int().nonnegative()
const elementToken = name.describe("该快照 elements 中返回的控件令牌。")
const coordinateSpace = z.enum(["window-image", "video-frame"]).optional().describe("像素坐标空间：默认 window-image（窗口截图）；传 video-frame 表示 x、y 来自该窗口最新视频帧（latest.jpg 原生分辨率），插件会按流元数据换算。需配合最新 snapshotId。")
const location = { elementToken: elementToken.optional(), x: pixel.optional(), y: pixel.optional() }
const button = z.enum(["left", "middle", "right"]).optional()
const text = z.string().regex(/^[^\0]*$/)
const launchName = name.refine(value =>
  /^win32:exe:[a-z]:\\[^:*?"<>|\r\n]+\.exe$/i.test(value) ||
  /^win32:aumid:[^\\/:!\s]+![^\\/:!\s]+$/i.test(value) ||
  !/^\+?\d+$|^-|\s--?\w|[\\/:*?"<>|\r\n]/.test(value), "只接受应用名称或已核实的 appId。")

const launchInput = z.strictObject({ app: launchName })
const clickInput = z.strictObject({
  ...interactive, ...location, coordinateSpace, button: z.literal("left").optional(), count: z.literal(1).optional(),
})
const macClickInput = clickInput.extend({
  modifiers: z.array(z.literal("shift")).length(1).optional().describe("仅前台窗口截图坐标可用 [\"shift\"]。"),
})
const typeInput = z.strictObject({ ...interactive, elementToken, text: text.min(1) })
const macTypeInput = typeInput.extend({
  method: z.literal("unicode").optional().describe("仅微信前台：传 AXWindow 令牌，向已有光标逐字输入。省略时使用编辑控件。"),
})
const valueInput = z.strictObject({ ...common, elementToken, value: text })
const keyInput = z.strictObject({ ...interactive, elementToken, combo: name })
const macKeyInput = keyInput.extend({ elementToken: elementToken.optional() })
const scrollInput = z.strictObject({
  ...interactive, ...location, coordinateSpace, direction: z.enum(["up", "down", "left", "right"]),
  amount: z.literal(1), by: z.enum(["line", "page"]),
})
const evenWidth = z.int().min(320).max(1280).refine(value => value % 2 === 0, "宽度须为 320–1280 的偶数。")
const evenHeight = z.int().min(240).max(720).refine(value => value % 2 === 0, "高度须为 240–720 的偶数。")
const streamStartInput = z.strictObject({
  target: targetInput.optional(),
  display: z.literal("primary").optional(),
  fps: z.int().min(1).max(30).optional().describe("实时视频帧率，默认 15，范围 1–30。"),
  maxWidth: evenWidth.optional().describe("输出最大宽度，默认 1280，须为偶数。"),
  maxHeight: evenHeight.optional().describe("输出最大高度，默认 720，须为偶数。"),
  bitrateKbps: z.int().min(200).max(12000).optional().describe("目标码率 kbps，默认 2500。"),
  adaptiveBitrate: z.boolean().optional().describe("是否按 WebRTC 带宽估计自动调整码率，默认 false；客户端仍可通过 control DataChannel 手动设置码率。"),
}).refine(input => (input.target !== undefined) !== (input.display !== undefined), "必须且只能指定 target 或 display:\"primary\"。")
const streamIdInput = z.strictObject({
  streamId: name.optional().describe("desktop_stream_start 返回的 streamId；省略时操作当前会话的全部视频流。"),
})

// Only these operations are public. The internal test entry also exercises refused Driver paths.
const actionTools = {
  launch: {
    input: launchInput,
    description: "按应用名称或 appId 后台启动，优先复用已运行实例并返回窗口列表。不接受路径、PID 或启动参数。Windows 打包应用需先手动打开。window_not_ready 时重新列出窗口，不要重复启动。",
  },
  click: {
    input: clickInput,
    description: "左键单击。优先用 elementToken；或使用像素 x、y，不能混用。像素坐标默认来自最新窗口截图（coordinateSpace:\"window-image\"）；有该窗口已连接的视频流时，可用 coordinateSpace:\"video-frame\" 直接传最新视频帧（latest.jpg 原生尺寸）内的 x、y，并配最新无截图快照的 snapshotId。macOS 仅前台像素单击可加 modifiers:[\"shift\"]。macOS Electron 后台仅接受令牌，Windows Chromium 不支持后台点击。",
  },
  type: {
    input: typeInput,
    description: "向指定编辑控件的插入点输入原文，不替换整个字段。仅 macOS 支持；网页控件可能拒绝。微信前台自绘输入框已有光标时可使用 AXWindow 令牌和 method:\"unicode\" 逐字输入，投递后核对草稿。前台只接受单批普通文本（最多 16 个 UTF-16 单元，不含回车、换行或制表符）。不要将插入请求改成赋值。",
  },
  set_value: {
    input: valueInput,
    description: "按 elementToken 显式替换完整控件值，例如滑块或网页输入框，value 为字符串。macOS 原生单行文本框不支持。写入不等于业务提交。",
  },
  key: {
    input: keyInput,
    description: "向指定控件发送一次按键，如 left、return。macOS 可用 shift+left 等组合键，修饰键为 cmd、ctrl、shift、option；省略 elementToken 时向指定窗口发送窗口级按键或快捷键。Windows 仅支持单键且必须提供控件令牌。",
  },
  scroll: {
    input: scrollInput,
    description: "滚动一个单位，使用 elementToken 或像素 x、y。像素坐标默认为最新窗口截图内的坐标；有该窗口已连接的视频流时可用 coordinateSpace:\"video-frame\" 传最新视频帧内的 x、y，并配最新无截图快照的 snapshotId。Windows 只支持可滚动控件令牌和 by=page。回读窗口确认实际位置。",
  },
}

const actionInput = z.discriminatedUnion("tool", [
  launchInput.extend({ tool: z.literal("launch") }),
  macClickInput.extend({ tool: z.literal("click"), button, count: z.int().min(1).max(3).optional() }),
  macTypeInput.extend({ tool: z.literal("type"), ...location }),
  valueInput.extend({ tool: z.literal("set_value") }),
  keyInput.extend({ tool: z.literal("key"), elementToken: elementToken.optional() }),
  scrollInput.extend({ tool: z.literal("scroll"), amount: z.int().min(1).max(50) }),
  z.strictObject({
    tool: z.literal("drag"), ...common, fromX: pixel, fromY: pixel, toX: pixel, toY: pixel,
    durationMs: z.int().min(0).max(10_000).optional(), button,
  }),
]).refine(input => {
  if (input.tool !== "click" && input.tool !== "type" && input.tool !== "scroll") return true
  if (input.x !== undefined || input.y !== undefined)
    return input.x !== undefined && input.y !== undefined && !input.elementToken
  return !!input.elementToken || input.tool === "type"
}, "定位只能使用一个 elementToken 或一对 x、y。").refine(input =>
  !("coordinateSpace" in input) || input.coordinateSpace === undefined || input.x !== undefined,
  "coordinateSpace 仅用于带 x、y 的像素定位。").refine(input =>
  input.tool !== "click" || !input.modifiers || (input.mode === "foreground" && input.x !== undefined),
  "Shift 单击需要显式前台模式和窗口截图坐标。")

export type InputAction = Exclude<z.infer<typeof actionInput>, { tool: "launch" }> & {
  /** 由 desktop 在执行前按活跃视频流填入，调用方不能直接提供。 */
  videoFrame?: { width: number; height: number }
}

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
type Platform = Pick<typeof helper, "installed" | "resolve" | "verify"> & {
  activate?: (app: App, windowId: string, signal: AbortSignal) => Promise<unknown>
}

export function createDesktop(
  permission: Permission, driver: DesktopDriver | DesktopError, platform: Platform = helper,
  disabledElectronDragApps: readonly string[] = [], activity?: Activity, streams?: StreamManager,
) {
  const withDesktopLock = createDesktopMutex()
  const stop = new AbortController()
  const mac = driver instanceof DesktopError ? process.platform === "darwin" : driver.macOS
  const streamManager = mac ? streams ?? new StreamManager({ activity }) : undefined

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

  async function execute(tool: "windows" | "window_state" | "action" | "screenshot", input: unknown, call: Call) {
    const signal = AbortSignal.any([call.signal, stop.signal])
    let action: InputAction | undefined
    let launchId: string | undefined
    try {
      checkCancelled(signal)
      if (driver instanceof DesktopError) throw driver
      const auth = {
        sessionID: call.sessionID, agent: call.agent,
        source: { type: "tool" as const, messageID: call.messageID, id: call.id },
      }
      function queued<T>(client: DesktopDriver, task: () => Promise<T>) {
        return withDesktopLock(signal, () => task().finally(async () => {
          if (signal.aborted) {
            await activity?.end(call.sessionID)
            await client.endSession(call.sessionID)
          }
          await activity?.finish()
        }))
      }
      if (tool === "screenshot") {
        const parsed = screenshotInput.safeParse(input)
        if (!parsed.success) {
          if (typeof input === "object" && input && "display" in input && input.display !== "primary")
            throw new DesktopError("unsupported_display", "只支持主屏截图，不会转为截取其他屏幕。")
          throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
        }
        await permission.assert({
          ...auth, action: "desktop_display", resources: ["primary"], save: ["primary"],
          metadata: { tool: "desktop_screenshot", mode: "foreground", display: "primary", notice: "读取整个主屏，包括其他应用的可见内容。" },
        })
        return await queued(driver, async () => {
          await activity?.begin(call.sessionID, "foreground")
          await activity?.hideForCapture()
          return driver.screenshot(call.sessionID, signal)
        })
      }
      const parsed = ({ windows: windowsInput, window_state: windowInput, action: actionInput })[tool].safeParse(input)
      if (!parsed.success) throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
      const request = parsed.data
      const op = "tool" in request ? request.tool : tool
      if ("snapshotId" in request) action = request
      const mode = action?.mode ?? "background"
      if (mode === "foreground" && !mac)
        throw new DesktopError("invalid_arguments", "当前平台仅支持后台操作。")
      if (action?.tool === "type" && action.method === "unicode" &&
          (mode !== "foreground" || action.target.appId !== "com.tencent.xinWeChat" || !action.elementToken))
        throw new DesktopError("invalid_arguments", "逐字输入仅支持微信前台窗口，请指定 AXWindow 令牌。")
      // Both paths share the foreground text limit. Never turn text into a submit key.
      if (action?.tool === "type" && mode === "foreground" && (action.text.length > 16 || /[\r\n\t]/.test(action.text)))
        throw new DesktopError("foreground_unavailable", "前台插入只支持单批普通文本，已停止投递。")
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
      const metadata = {
        tool: `desktop_${op}`, mode, app: app.name, appId: app.appId,
        pid: target?.pid ?? (apps.length === 1 ? apps[0].pid : undefined), windowId: target?.windowId,
        includeScreenshot: "includeScreenshot" in request && request.includeScreenshot === true,
        ...(electronDrag && { electronDrag: "该动作可能通过 Node Inspector 在目标应用主进程中执行脚本。" }),
      }
      const grant = { ...auth, resources: [app.appId], save: [app.appId] }
      await permission.assert({ ...grant, action: "desktop", metadata })
      if (mode === "foreground") {
        checkCancelled(signal)
        await permission.assert({
          ...grant, action: "desktop_foreground",
          metadata: { ...metadata, notice: "前台操作可能移动真实鼠标、使用键盘或改变焦点。" },
        })
      }

      async function dispatch(client: DesktopDriver) {
        if (op === "launch") {
          await activity?.begin(call.sessionID, "background")
          launchId = app.appId
          return launch(client, call.sessionID, app, apps, signal)
        }
        if (mode === "foreground") await activity?.begin(call.sessionID, mode)
        let verified = await platform.verify(apps, target?.windowId, signal)
        checkCancelled(signal)
        if (mode === "background" && target) await activity?.begin(call.sessionID, mode)
        const activate = action && mode === "foreground" && target && platform.activate
          ? async () => {
              await platform.activate!(verified[0], target.windowId, signal)
              verified = await platform.verify(apps, target?.windowId, signal)
              checkCancelled(signal)
              return verified[0]
            }
          : undefined
        if (action) {
          if ("coordinateSpace" in action && action.coordinateSpace === "video-frame") {
            const stream = target && streamManager?.activeWindowStream(call.sessionID, {
              pid: target.pid, windowId: target.windowId,
            })
            if (!stream || stream.phase !== "connected" || !stream.connected || stream.framesSent <= 0 ||
                !stream.width || !stream.height)
              throw new DesktopError("stream_unavailable",
                "该窗口没有已连接并已发送画面的视频流，无法使用 video-frame 坐标；请先启动并连接该窗口的视频流，或改用窗口截图坐标。")
            action = { ...action, videoFrame: { width: stream.width, height: stream.height } }
          }
          return client.input(call.sessionID, verified[0], action, signal, activate)
        }
        if ("target" in request) {
          const result = await client.windowState(call.sessionID, verified[0], request, signal)
          const stream = target && streamManager?.activeWindowStream(call.sessionID, {
            pid: target.pid, windowId: target.windowId,
          })
          if (!stream || stream.phase !== "connected" || !stream.width || !stream.height) return result
          const hint = {
            streamId: stream.streamId, width: stream.width, height: stream.height, coordinateSpace: "video-frame" as const,
          }
          if (typeof result.content === "string") {
            try {
              return { ...result, content: JSON.stringify({ ...JSON.parse(result.content), videoFrame: hint }) }
            } catch {
              return result
            }
          }
          if (Array.isArray(result.content) && result.content[0]?.type === "text") {
            try {
              const first = result.content[0] as { type: "text"; text: string }
              return { ...result, content: [{ ...first, text: JSON.stringify({ ...JSON.parse(first.text), videoFrame: hint }) }, ...result.content.slice(1)] }
            } catch {
              return result
            }
          }
          return result
        }
        return client.windows(call.sessionID, verified, signal)
      }
      return await queued(driver, () => dispatch(driver))
    } catch (error) {
      await activity?.end(call.sessionID)
      if (signal.aborted && (error as Error).name === "AbortError") error = new DesktopError("cancelled", "桌面操作已取消。")
      if (!(error instanceof DesktopError)) throw error
      const next = error.code === "target_focus_unconfirmed"
        ? "停止输入：请用户手动点击目标窗口或输入框，确认焦点后再继续，不要自动重放或连续截图。"
        : error.code === "window_not_visible"
          ? "请重新列出窗口；若目标窗口仍是 visible:false，请用户先手动显示窗口，再继续观察。"
          : error.code === "window_geometry_unavailable"
            ? "请停止输入并请用户把窗口移回屏幕或显示窗口，然后重新观察；不要重复重试或连续截图。"
            : undefined
      return { content: JSON.stringify({
        ...(action && { target: action.target, mode: action.mode ?? "background", effect: "refused", route: "none" }),
        ...(launchId && { appId: launchId, mode: "background" }),
        ...(launchId && (error.code === "cancelled" || error.code === "timeout") && {
          effect: "unverifiable", next: "请先列出该应用的窗口核实启动结果，不要自动重启。",
        }),
        code: error.code, reason: error.message,
        ...(next && { next }),
      }) }
    }
  }

  async function executeStream(tool: "stream_start" | "stream_status" | "stream_stop", input: unknown, call: Call) {
    const signal = AbortSignal.any([call.signal, stop.signal])
    try {
      checkCancelled(signal)
      if (!streamManager) throw new DesktopError("unsupported_platform", "实时视频流仅支持 macOS。")
      if (tool === "stream_start") {
        const parsed = streamStartInput.safeParse(input)
        if (!parsed.success) throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
        const request = parsed.data
        if (driver instanceof DesktopError) throw driver
        const auth = {
          sessionID: call.sessionID, agent: call.agent,
          source: { type: "tool" as const, messageID: call.messageID, id: call.id },
        }
        if (request.display === "primary") {
          await permission.assert({
            ...auth, action: "desktop_display", resources: ["primary"], save: ["primary"],
            metadata: {
              tool: "desktop_stream_start", mode: "foreground", display: "primary",
              notice: "持续读取整个主屏并发送实时视频流（无音频），可能包含其他应用。",
            },
          })
          checkCancelled(signal)
          const result = await streamManager.start({
            sessionID: call.sessionID, source: { kind: "display", display: "primary" },
            fps: request.fps, maxWidth: request.maxWidth, maxHeight: request.maxHeight,
            bitrateKbps: request.bitrateKbps, adaptiveBitrate: request.adaptiveBitrate,
          })
          return { content: JSON.stringify(result) }
        }
        const target = request.target!
        const apps = await platform.resolve(String(target.pid), signal)
        checkCancelled(signal)
        if (!apps.length) throw new DesktopError("target_changed", "目标进程已退出或无法核实，请重新列出窗口。")
        if (apps.some(isSensitive)) throw new DesktopError("sensitive_app", "默认禁止访问此敏感应用。")
        const app = apps[0]
        if (app.pid !== target.pid || app.appId !== target.appId)
          throw new DesktopError("target_changed", "PID 的实际应用身份与目标不符，请重新列出窗口。")
        const metadata = {
          tool: "desktop_stream_start", mode: "background", app: app.name, appId: app.appId,
          pid: target.pid, windowId: target.windowId,
          notice: "持续读取该窗口并发送实时视频流（无音频）。",
        }
        const grant = { ...auth, resources: [app.appId], save: [app.appId] }
        await permission.assert({ ...grant, action: "desktop", metadata })
        checkCancelled(signal)
        const verifiedApps = await platform.verify(apps, target.windowId, signal)
        checkCancelled(signal)
        const verifiedApp = verifiedApps[0] ?? app
        const windowSize = verifiedApp.windowSize ?? app.windowSize
        const windowImage = windowSize
          ? windowImageSize(windowSize.width, windowSize.height, (verifiedApp.dpi ?? app.dpi ?? 72) / 72)
          : undefined
        const result = await streamManager.start({
          sessionID: call.sessionID,
          source: {
            kind: "window",
            target: { appId: app.appId, pid: app.pid, windowId: target.windowId },
            appId: app.appId, appName: app.name,
            ...(windowImage && { windowImage }),
            verify: async verifySignal => { await platform.verify([app], target.windowId, verifySignal) },
          },
          fps: request.fps, maxWidth: request.maxWidth, maxHeight: request.maxHeight,
          bitrateKbps: request.bitrateKbps, adaptiveBitrate: request.adaptiveBitrate,
        })
        return { content: JSON.stringify(result) }
      }
      const parsed = streamIdInput.safeParse(input)
      if (!parsed.success) throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
      checkCancelled(signal)
      if (tool === "stream_status") {
        return { content: JSON.stringify(await streamManager.status(call.sessionID, parsed.data.streamId)) }
      }
      return { content: JSON.stringify(await streamManager.stop(call.sessionID, parsed.data.streamId)) }
    } catch (error) {
      if (error instanceof DesktopError) return { content: JSON.stringify({ code: error.code, reason: error.message }) }
      throw error
    }
  }

  return {
    background: (input: unknown, call: Call) => execute("action", input, call),

    register(editor: Pick<ToolEditor, "namespace" | "add">) {
      editor.namespace({
        name: "desktop",
        description: "按应用授权，默认后台观察和操作指定窗口。先选窗口再读快照，逐步操作并回读。效果未知时禁止自动重放或切换前台。",
      })
      const options = { namespace: "desktop", codemode: true }
      editor.add({
        name: "windows", options,
        description: "按应用名称、appId 或 PID 查找正在运行的应用。授权后只列该应用的窗口，选择一个 target 交给 desktop_window_state。",
        input: z.toJSONSchema(windowsInput, { target: "draft-7" }),
        execute: (input, call) => execute("windows", input, call),
      })
      editor.add({
        name: "window_state", options,
        description: "观察指定窗口，默认只读控件树并刷新 snapshotId。已有窗口视频流时，用不带截图的读取刷新令牌，再以 coordinateSpace:\"video-frame\" 传最新帧内的像素 x、y；includeScreenshot=true 仅在需要窗口截图定位或核对、且无可用视频帧时使用，搭配 includeTree=false 可只取图。truncated 时请缩小查询范围。",
        input: {
          ...z.toJSONSchema(windowInput, { target: "draft-7" }),
          anyOf: [
            { properties: { includeTree: { const: true } } },
            { required: ["includeScreenshot"], properties: { includeScreenshot: { const: true } } },
          ],
        },
        execute: (input, call) => execute("window_state", input, call),
      })
      if (mac) editor.add({
        name: "screenshot", options,
        description: "经独立授权，仅观察整个主屏，可能包含其他应用。返回 desktop-image，不能用于窗口输入。只需目标窗口时使用 window_state。",
        input: z.toJSONSchema(screenshotInput, { target: "draft-7" }),
        execute: (input, call) => execute("screenshot", input, call),
      })
      if (mac && streamManager) {
        editor.add({
          name: "stream_start", options,
          description: "开始无音频的 H.264 实时视频流，经本机回环 WebRTC 发布到 signalingUrl/previewUrl；附带 control DataChannel 用于关键帧请求、动态码率和统计查询。指定 target 复用该应用的 desktop 授权；指定 display:\"primary\" 走 desktop_display 授权。立即返回，不创建快照；窗口流返回 coordinateSpace 映射（frame/windowImage/scale），有已连接视频流时可用最新帧内像素 x、y 加 coordinateSpace:\"video-frame\" 操作，并用无截图 window_state 刷新 snapshotId。同一会话新流会替换旧流，目标变化或会话结束时自动停止。",
          input: z.toJSONSchema(streamStartInput, { target: "draft-7" }),
          execute: (input, call) => executeStream("stream_start", input, call),
        })
        editor.add({
          name: "stream_status", options,
          description: "查看当前会话的视频流状态、连接状态、分辨率与发送统计。省略 streamId 返回本会话的全部记录；停止或失败后保留最后状态。",
          input: z.toJSONSchema(streamIdInput, { target: "draft-7" }),
          execute: (input, call) => executeStream("stream_status", input, call),
        })
        editor.add({
          name: "stream_stop", options,
          description: "停止指定视频流；省略 streamId 时停止当前会话全部活跃视频流，并释放采集进程、WebRTC 连接和本地信令端口。",
          input: z.toJSONSchema(streamIdInput, { target: "draft-7" }),
          execute: (input, call) => executeStream("stream_stop", input, call),
        })
      }
      for (const [tool, definition] of Object.entries(actionTools)) {
        const positioned = tool === "click" || tool === "scroll"
        const supportsForeground = tool !== "set_value" && tool !== "launch"
        const schema = mac && tool === "click" ? macClickInput
          : mac && tool === "type" ? macTypeInput
          : mac && tool === "key" ? macKeyInput
          : supportsForeground && !mac ? definition.input.extend({ mode: common.mode }) : definition.input
        editor.add({
          name: tool, options, description: definition.description + (mac && supportsForeground
            ? " 默认后台。用户同意接管并授予前台授权后，显式传 mode:\"foreground\"；投递前会置前并复核目标窗口焦点，失败则停止。" : ""),
          input: {
            ...z.toJSONSchema(schema, { target: "draft-7" }),
            ...(mac && tool === "click" && {
              if: { required: ["modifiers"] },
              then: { required: ["mode", "x", "y"], properties: { mode: { const: "foreground" } } },
            }),
            ...(mac && tool === "type" && {
              if: { required: ["method"] },
              then: { required: ["mode"], properties: { mode: { const: "foreground" } } },
            }),
            ...(positioned && { oneOf: [
              { required: ["elementToken"], not: { anyOf: [{ required: ["x"] }, { required: ["y"] }] } },
              { required: ["x", "y"], not: { required: ["elementToken"] } },
            ] }),
          },
          execute: async (input, call) => {
            const parsed = schema.safeParse(input)
            if (!parsed.success) return { content: JSON.stringify({ code: "invalid_arguments", reason: parsed.error.issues[0].message }) }
            return execute("action", { ...parsed.data, tool }, call)
          },
        })
      }
    },

    async endSession(id: string) {
      if (streamManager) await streamManager.endSession(id)
      if (driver instanceof DesktopError || stop.signal.aborted) return
      await withDesktopLock(undefined, () => driver.endSession(id))
    },

    async dispose() {
      stop.abort()
      if (streamManager) await streamManager.dispose()
      if (!(driver instanceof DesktopError)) await withDesktopLock(undefined, () => driver.shutdown())
    },
  }
}
