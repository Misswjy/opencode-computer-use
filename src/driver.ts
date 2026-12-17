import { randomUUID } from "node:crypto"
import type {
  CuaDriverLike, MacOsPermissionStatus, ToolResult, WindowElement, WindowObservation, WindowStateOutput,
} from "@trycua/cua-driver"
import type { InputAction, Target, WindowRequest } from "./desktop"
import { isWeChat, postUnicode, type App, type Identity } from "./helper"
import { inputCall, inputFailure, inputOutcome, uncertain } from "./actions"
import { checkCancelled, DesktopError, driverError } from "./errors"
import { dependencies } from "../package.json"

const VERSION = dependencies["@trycua/cua-driver"]
const MAX_DIMENSION = 1280
const TREE_BYTES = 30 * 1024
const ACTIVE_SESSION = 0 // SessionLifecycleState.Active, without eagerly importing the native binding.

type Client = Pick<CuaDriverLike, "startSession" | "getSession" | "endSession" | "callTool" | "getWindowState" | "getDesktopState" | "shutdown"> & {
  uniffiDestroy?(): void
}

export type Snapshot = {
  id: string
  driverId?: string
  target: Target
  started: string
  focused?: boolean
  dpi?: number | null
  size?: { width: number; height: number }
  tokens: Map<string, { role: string; password: boolean; disabled: boolean; emptyEdit: boolean; scrollable: boolean; web: boolean }>
  image?: { width: number; height: number; coordinateSpace: "window-image" }
  /** 无截图快照也记录与窗口截图一致的像素网格，仅用于换算 video-frame 坐标。 */
  windowGrid?: { width: number; height: number }
}

/** 与 Driver 的 window_state 截图尺寸规则一致：按窗口点尺寸和 DPI 得到像素尺寸，再限制最长边到 MAX_DIMENSION。 */
export function windowImageSize(width: number, height: number, scale = 1) {
  const rawWidth = width * (scale > 0 ? scale : 1)
  const rawHeight = height * (scale > 0 ? scale : 1)
  const ratio = Math.min(1, MAX_DIMENSION / Math.max(rawWidth, rawHeight))
  return {
    width: Math.max(1, Math.round(rawWidth * ratio)),
    height: Math.max(1, Math.round(rawHeight * ratio)),
  }
}

// Windows already reports physical pixels. Cua crops one pixel off each DWM edge,
// rounds the enclosing box, then resizes to fit that box while preserving the aspect ratio.
export function windowsImageSize(width: number, height: number) {
  const w = Math.max(1, width - 2), h = Math.max(1, height - 2)
  const box = windowImageSize(w, h)
  return windowImageSize(w, h, Math.min(box.width / w, box.height / h))
}

type Session = { name: string; snapshots: Map<string, Snapshot> }

function windowKey(pid: number, windowId: string) {
  return `${pid}:${windowId}`
}

function resized(snapshot: Snapshot, size: App["windowSize"]) {
  return snapshot.size && size && (snapshot.size.width !== size.width || snapshot.size.height !== size.height)
}

type ListedWindow = {
  window_id: string
  pid: number
  kind?: string
  title: string
  bounds: { width: number; height: number }
  is_on_screen: boolean
  minimized?: boolean
}

export async function loadDriver(): Promise<DesktopDriver | DesktopError> {
  const host = `${process.platform}-${process.arch}`
  const binding = host === "win32-x64" ? "win32-x64-msvc" : host
  try {
    if (host !== "win32-x64" && host !== "darwin-arm64") throw new Error("Unsupported platform")
    const sdk = await import("@trycua/cua-driver")
    const client = sdk.CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })
    return new DesktopDriver(client, process.platform === "darwin" ? sdk.currentMacOsPermissionStatus : undefined)
  } catch (error) {
    return new DesktopError("driver_unavailable",
      `${host}: 请检查 @trycua/cua-driver@${VERSION} 和 @trycua/cua-driver-${binding}@${VERSION}。${(error as Error).message}`)
  }
}

// The generated UniFFI bindings put the actual refusal in DriverError.Tool.inner.
function mapFailure(error: unknown): never {
  const failure = error as { name?: string; tag?: string; inner?: { message: string; errorCode?: string } }
  if (failure.name === "TimeoutError") throw new DesktopError("timeout", "Driver 调用超时。")
  if (failure.tag === "Tool" && failure.inner) throw driverError(failure.inner.message, failure.inner.errorCode)
  throw error
}

function parseWindows(json: string): ListedWindow[] {
  const result = JSON.parse(json, (key, value, context?: { source?: string }) => {
    if (key !== "window_id") return value
    // The JSON reviver's source preserves u64 values even when JS has rounded `value`.
    const id = context?.source ?? (Number.isSafeInteger(value) ? String(value) : "")
    if (!/^[1-9]\d*$/.test(id)) throw new DesktopError("driver_error", "无法精确解析窗口 ID。")
    return id
  })
  if (!Array.isArray(result.windows)) throw new DesktopError("driver_error", "Driver 未返回窗口列表。")
  return result.windows
}

function projectTree(state: WindowStateOutput, limit: number) {
  let truncated = Boolean(state.truncated || state.observationsTruncated || state.elementsComplete === false)
  let remaining = TREE_BYTES
  let count = 0
  const tokens: Snapshot["tokens"] = new Map()
  const webElements = new Set<string>()
  function text(value?: string) {
    if (!value || value.length <= 2048) return value
    truncated = true
    return value.slice(0, 2048) + "…"
  }
  function rows(source: (WindowElement | WindowObservation)[]) {
    const result = []
    for (const row of source) {
      const control = "elementIndex" in row ? row : undefined
      const item = {
        role: row.role, depth: row.depth, label: text(row.label), automationId: row.automationId,
        value: control?.isPassword ? undefined : text(row.value),
        valueDescription: control?.isPassword ? undefined : text(control?.valueDescription),
        elementIndex: control?.elementIndex.toString(), parentIndex: row.parentIndex?.toString(),
        elementToken: control?.elementToken, enabled: control?.enabled, selected: control?.selected,
        isPassword: control?.isPassword, actions: control?.actions,
      }
      remaining -= Buffer.byteLength(JSON.stringify(item)) + 1
      if (count >= limit || remaining < 0) {
        truncated = true
        break
      }
      result.push(item)
      const web = item.role === "AXWebArea" || (item.parentIndex !== undefined && webElements.has(item.parentIndex))
      if (web && item.elementIndex) webElements.add(item.elementIndex)
      if (control && item.elementToken) tokens.set(item.elementToken, {
        role: control.role, password: !!control.isPassword, disabled: control.enabled === false, web,
        // Missing values can also mean the provider could not read the field.
        emptyEdit: control.role === "Edit" && control.isPassword === false && control.value === "",
        scrollable: control.actions?.includes("scroll") === true,
      })
      count++
    }
    return result
  }
  const elements = rows(state.elements ?? [])
  const observations = rows(state.observations ?? [])
  return {
    tokens,
    data: {
      elements, observations, truncated, truncationReason: state.truncationReason,
      degraded: state.degraded, degradedReason: state.degradedReason,
    },
  }
}

async function captureImage<Space extends "window-image" | "desktop-image">(
  source: ToolResult["images"][number] | undefined, width: number | undefined, height: number | undefined, coordinateSpace: Space,
) {
  if (!source || !width || !height) return
  if (Math.max(width, height) > MAX_DIMENSION) throw new DesktopError("coordinate_mismatch", "Driver 截图超出请求尺寸。")
  let { dataBase64, mimeType } = source
  // Keep the Driver's pixel grid. A change of encoding does not require a coordinate transform.
  if (Buffer.byteLength(dataBase64, "base64") > 80 * 1024) {
    const { default: sharp } = await import("sharp")
    const jpeg = await sharp(Buffer.from(dataBase64, "base64")).jpeg({ quality: 52, mozjpeg: true }).toBuffer()
    dataBase64 = jpeg.toString("base64")
    mimeType = "image/jpeg"
  }
  return {
    image: { width, height, coordinateSpace },
    file: {
      type: "file" as const, mime: mimeType, uri: `data:${mimeType};base64,${dataBase64}`,
      name: `${coordinateSpace === "window-image" ? "window" : "primary"}.${mimeType === "image/jpeg" ? "jpg" : "png"}`,
    },
  }
}

export class DesktopDriver {
  private readonly sessions = new Map<string, Session>()

  constructor(
    private readonly client: Client, private readonly macPermissions?: () => MacOsPermissionStatus,
    private readonly typeUnicode = postUnicode,
  ) {}

  get macOS() { return !!this.macPermissions }

  async screenshot(id: string, signal: AbortSignal) {
    if (this.macPermissions && !this.macPermissions().screenRecording)
      throw new DesktopError("system_permission_missing", "运行 OpenCode 服务的宿主缺少屏幕录制权限。")
    const session = await this.session(id, signal)
    checkCancelled(signal)
    const result = await this.client.getDesktopState({
      session: session.name, maxImageDimension: MAX_DIMENSION,
    }, { signal }).catch(mapFailure)
    checkCancelled(signal)
    if (result.isError) throw driverError(result.text, result.errorCode)
    const data = JSON.parse(result.structuredJson ?? "{}")
    if (data.display !== "primary") throw new DesktopError("unsupported_display", "无法确认截图来自主屏。")
    const capture = await captureImage(result.images[0], data.screenshot_width, data.screenshot_height, "desktop-image")
    checkCancelled(signal)
    if (!capture) throw new DesktopError("driver_error", "未取得主屏图像。")
    // Do not publish the SDK desktop capture ID or mint a window snapshot for this image.
    const text = JSON.stringify({ mode: "foreground", display: "primary", image: capture.image })
    return { content: [{ type: "text" as const, text }, capture.file] }
  }

  private async session(id: string, signal: AbortSignal) {
    checkCancelled(signal)
    const existing = this.sessions.get(id)
    if (existing) return existing
    const name = `oc-${randomUUID().slice(0, 12)}`
    const session: Session = { name, snapshots: new Map() }
    // An aborted start can still have created the native session. Track it before awaiting.
    this.sessions.set(id, session)
    try {
      const started = await this.client.startSession({ session: name }, { signal })
      if (!started.active) throw new DesktopError("driver_unavailable", "Driver 会话未启动。")
      return session
    } catch (error) {
      await this.endSession(id)
      mapFailure(error)
    }
  }

  async launch(id: string, app: Identity, signal: AbortSignal) {
    if (app.appId.startsWith("win32:aumid:"))
      throw new DesktopError("background_unavailable", "Windows 打包应用无法保证后台冷启动，请先手动打开。")
    if (!this.macPermissions && !app.appId.startsWith("win32:exe:"))
      throw new DesktopError("app_unidentified", "无法核实 Windows 可执行文件。")
    const session = await this.session(id, signal)
    checkCancelled(signal)
    const target = this.macPermissions
      ? { bundle_id: app.appId }
      : { path: app.appId.slice("win32:exe:".length), start_minimized: true }
    const result = await this.client.callTool("launch_app", JSON.stringify({ session: session.name, ...target }), { signal })
      .catch(mapFailure)
    checkCancelled(signal)
    const data = result.structuredJson ? JSON.parse(result.structuredJson) : {}
    if (result.isError) {
      const code = data.code || (typeof data.error === "string" ? data.error : result.errorCode)
      if (code === "LAUNCH_CALLBACK_TIMEOUT")
        throw new DesktopError("timeout", "macOS 启动回调超时，应用可能已启动。")
      if (code === "LAUNCH_RESULT_MISSING" && data.launch_state?.requested)
        throw new DesktopError("window_not_ready", "macOS 已收到启动请求，应用尚未就绪，请稍后列出窗口。")
      if (!this.macPermissions && code === "background_unavailable" && /foreground lock/i.test(result.text))
        throw new DesktopError(code, "Windows 未授予前台锁，未启动进程。请手动打开应用。")
      throw driverError(result.text, code)
    }
    if (data.self_activation_suppressed === false)
      throw new DesktopError("background_unavailable", "应用启动后自行切到前台，请检查已打开的窗口，不要重复启动。")
    return Number.isInteger(data.pid) && data.pid > 0 ? data.pid as number : undefined
  }

  async windows(id: string, apps: App[], signal: AbortSignal, launch?: "started" | "reused") {
    const session = await this.session(id, signal)
    const windows = []
    for (const { appId, pid, started } of apps) {
      checkCancelled(signal)
      // 0.76.2's typed listWindows has no session field and creates a second, implicit session.
      const result = await this.client.callTool(
        "list_windows", JSON.stringify({ pid, session: session.name }), { signal },
      ).catch(mapFailure)
      checkCancelled(signal)
      if (result.isError) throw driverError(result.text, result.errorCode)
      if (!result.structuredJson) throw new DesktopError("driver_error", "Driver 未返回窗口列表。")
      const listed = parseWindows(result.structuredJson).filter(win => win.pid === pid && win.kind !== "window_sharing_indicator")
      for (const [key, snapshot] of session.snapshots) {
        if (snapshot.target.pid !== pid) continue
        const win = listed.find(win => win.window_id === snapshot.target.windowId)
        if (!win || snapshot.started !== started || resized(snapshot, win.bounds)) {
          session.snapshots.delete(key)
        }
      }
      for (const win of listed) {
        windows.push({
          target: { appId, pid, windowId: win.window_id }, title: win.title,
          width: win.bounds.width, height: win.bounds.height, visible: win.is_on_screen, minimized: win.minimized ?? null,
        })
      }
    }
    const hidden = windows.filter(win => !win.visible || win.minimized)
    return { content: JSON.stringify({
      windows, launch,
      ...((launch || !windows.length) && { appId: apps[0].appId }),
      ...(!windows.length && { code: "window_not_ready", reason: "应用暂无可用窗口。" }),
      ...(hidden.length > 0 && {
        hint: !this.macOS && hidden.some(win => win.minimized && isWeChat(win.target.appId, false))
          ? "经用户同意后，可用 activate({target, mode:\"foreground\"}) 还原最小化的微信窗口并置前。不要反复读取 visible:false 的窗口。"
          : "存在隐藏或最小化窗口：优先选择 visible:true 且 minimized:false 的窗口；不要对 visible:false 的窗口反复重试。若没有可用可见窗口，请用户先手动显示窗口。",
      }),
    }) }
  }

  invalidateSnapshot(id: string, target: Target) {
    this.sessions.get(id)?.snapshots.delete(windowKey(target.pid, target.windowId))
  }

  async windowState(id: string, app: App, request: WindowRequest, signal: AbortSignal) {
    const { target, includeTree = true, includeScreenshot = false, maxElements = 120 } = request
    const permissions = this.macPermissions?.()
    if (permissions && includeTree && !permissions.accessibility)
      throw new DesktopError("system_permission_missing", "运行 OpenCode 服务的宿主缺少辅助功能权限。")
    if (permissions && includeScreenshot && !permissions.screenRecording)
      throw new DesktopError("system_permission_missing", "运行 OpenCode 服务的宿主缺少屏幕录制权限。")

    const session = await this.session(id, signal)
    checkCancelled(signal)
    const key = windowKey(app.pid, target.windowId)
    session.snapshots.delete(key)
    const state = await this.client.getWindowState({
      pid: app.pid, windowId: BigInt(target.windowId), session: session.name,
      includeAccessibilityTree: includeTree, includeScreenshot, maxImageDimension: MAX_DIMENSION,
      ...(includeTree && { treeFormat: "elements", query: request.query, maxDepth: request.maxDepth, maxElements }),
    }, { signal }).catch(mapFailure)
    checkCancelled(signal)
    if (state.pid !== app.pid || state.windowId.toString() !== target.windowId)
      throw new DesktopError("target_changed", "Driver 返回的窗口与目标不符。")

    const tree = includeTree ? projectTree(state, maxElements) : undefined
    const invalidFrame = includeScreenshot && state.screenshotFrameValid === false
    const capture = includeScreenshot && !invalidFrame
      ? await captureImage(state.images[0], state.screenshotWidth, state.screenshotHeight, "window-image") : undefined
    checkCancelled(signal)
    let screenshotError: string | undefined
    if (includeScreenshot && !capture) {
      screenshotError = invalidFrame ? "截图与窗口几何信息不匹配，请重新观察。" : "未取得窗口图像，请检查窗口是否已最小化及系统录屏权限。"
      if (!tree) throw new DesktopError(invalidFrame ? "coordinate_mismatch" : "background_unavailable", screenshotError)
    }

    // Screenshot-only reads may reuse the Driver's tree ID. Issue a fresh observation either way.
    const snapshotId = `obs-${randomUUID()}`
    const bounds = state.windowBounds ?? app.windowSize ?? undefined
    const windowGrid = capture?.image
      ? { width: capture.image.width, height: capture.image.height }
      : !bounds ? undefined : this.macOS
        ? windowImageSize(bounds.width, bounds.height, (app.dpi ?? 72) / 72)
        : windowsImageSize(bounds.width, bounds.height)
    session.snapshots.set(key, {
      id: snapshotId, driverId: state.snapshotId, target, started: app.started, dpi: app.dpi, focused: app.focused,
      // macOS only supplies windowBounds when a screenshot frame was captured.
      size: bounds, tokens: tree?.tokens ?? new Map(), image: capture?.image, windowGrid,
    })
    const text = JSON.stringify({
      target, snapshotId, focused: app.focused, treeSource: tree ? (this.macPermissions ? "AX" : "UIA") : undefined,
      ...tree?.data, image: capture?.image, screenshotError,
    })
    return { content: capture ? [{ type: "text" as const, text }, capture.file] : text }
  }

  snapshot(id: string, app: App, windowId: string, snapshotId: string) {
    const snapshots = this.sessions.get(id)?.snapshots
    const key = windowKey(app.pid, windowId)
    const latest = snapshots?.get(key)
    if (latest && latest.id === snapshotId) {
      if (latest.target.appId === app.appId && latest.started === app.started &&
          latest.dpi === app.dpi && !resized(latest, app.windowSize)) return latest
      snapshots?.delete(key)
    }
    throw new DesktopError("stale_snapshot", "窗口快照已失效，请重新观察该窗口。")
  }

  async input(id: string, app: App, action: InputAction, signal: AbortSignal,
    focus?: (point?: { x: number; y: number }) => Promise<App>) {
    checkCancelled(signal)
    const { target, snapshotId, mode = "background" } = action
    let snapshot = this.snapshot(id, app, target.windowId, snapshotId)
    const session = this.sessions.get(id)!
    let refreshWindowsFrame = false
    if ((action.tool === "click" || action.tool === "scroll") && action.coordinateSpace === "video-frame") {
      const frame = action.videoFrame
      const grid = snapshot.image ?? snapshot.windowGrid
      if (!frame || !grid || action.x === undefined || action.y === undefined)
        throw new DesktopError("invalid_arguments", "video-frame 坐标需要窗口视频帧尺寸和像素 x、y。")
      if (action.x >= frame.width || action.y >= frame.height)
        throw new DesktopError("coordinate_mismatch", `坐标必须在视频帧内（${frame.width}×${frame.height}）。`)
      const x = Math.min(grid.width - 1, Math.max(0, Math.round(action.x * grid.width / frame.width)))
      const y = Math.min(grid.height - 1, Math.max(0, Math.round(action.y * grid.height / frame.height)))
      const { coordinateSpace: _space, ...rest } = action
      refreshWindowsFrame = !this.macOS && !snapshot.image
      action = { ...rest, x, y }
      snapshot = { ...snapshot, image: { ...grid, coordinateSpace: "window-image" } }
    }
    if (this.macPermissions && !this.macPermissions().accessibility)
      throw new DesktopError("system_permission_missing", "运行 OpenCode 服务的宿主缺少辅助功能权限。")
    if (!this.macPermissions && (app.hostIntegrity == null || app.integrity == null))
      throw new DesktopError("system_permission_missing", "无法核对宿主与目标进程的完整性级别。")
    if (app.integrity != null && app.hostIntegrity != null && app.integrity > app.hostIntegrity)
      throw new DesktopError(mode === "foreground" ? "foreground_unavailable" : "background_uipi_blocked",
        "目标进程完整性级别高于宿主，Windows UIPI 阻止输入。")
    if (mode === "background" && this.macPermissions && app.electron && action.tool === "click" && !action.elementToken)
      throw new DesktopError("background_unavailable", "macOS Electron 后台像素点击可能改变窗口焦点，请使用控件令牌。")
    if (mode === "background" && !this.macOS && action.tool === "click") {
      if (!app.windowClass)
        throw new DesktopError("background_unavailable", "无法核对目标窗口类，请重新构建 Windows helper。")
      // Match 0.76.2's is_chromium_target_window. Both token and pixel clicks can focus the renderer.
      if (/^(Chrome_WidgetWin_|CefBrowser)/.test(app.windowClass))
        throw new DesktopError("background_unavailable", "Windows Driver 0.76.2 后台点击 Chromium 窗口可能改变焦点。")
    }
    const call = inputCall(action, snapshot, session.name, !!this.macPermissions)
    // The WeChat Unicode helper uses focused window-scoped key events without Driver geometry scaling.
    if (call.name !== "unicode" && (!app.windowSize || !snapshot.size || app.dpi == null))
      throw new DesktopError("window_geometry_unavailable", "无法核对窗口尺寸或所在屏幕的 DPI，窗口可能被移出屏幕、隐藏或最小化。请停止输入并请用户把窗口移回屏幕后重新观察，不要重复读取同一窗口。")
    // Windows 0.76.2 clears its native screenshot context on a tree-only read. Refresh just
    // that context for a video pixel; the image is never published or sent to the model.
    if (refreshWindowsFrame) {
      const frame = await this.client.getWindowState({
        pid: app.pid, windowId: BigInt(target.windowId), session: session.name,
        includeAccessibilityTree: false, includeScreenshot: true, maxImageDimension: MAX_DIMENSION,
      }, { signal }).catch(mapFailure)
      checkCancelled(signal)
      if (frame.pid !== app.pid || String(frame.windowId) !== target.windowId || resized(snapshot, frame.windowBounds) ||
          !frame.images.length || frame.screenshotFrameValid === false ||
          frame.screenshotWidth !== snapshot.image!.width || frame.screenshotHeight !== snapshot.image!.height)
        throw new DesktopError("coordinate_mismatch", "视频与 Driver 的窗口图像网格不一致，请重新观察。")
    }
    const live = await this.client.getSession({ session: session.name }, { signal }).catch(error => {
      if (error.inner?.errorCode === "session_not_started") this.sessions.delete(id)
      mapFailure(error)
    })
    checkCancelled(signal)
    if (live.session !== session.name || live.implicit || live.state !== ACTIVE_SESSION)
      throw new DesktopError("stale_snapshot", "Driver 会话已失效，请重新观察。")
    let targetApp = app
    let activated = false
    if (mode === "foreground") {
      if (!this.macOS && (!snapshot.focused || !app.focused)) {
        session.snapshots.delete(windowKey(app.pid, target.windowId))
        throw new DesktopError("target_focus_unconfirmed", "请用户先把目标窗口置前，再重新观察并确认 focused 为 true。")
      }
      if (focus && (!this.macOS || !targetApp.focused)) {
        let point
        if (!this.macOS && "x" in action && action.x !== undefined) {
          const ratio = (app.windowSize!.width - 2) / snapshot.image!.width
          point = { x: Math.floor(action.x * ratio), y: Math.floor(action.y! * ratio) }
        }
        try {
          targetApp = await focus(point)
          checkCancelled(signal)
          activated = this.macOS
        } catch (error) {
          session.snapshots.delete(windowKey(app.pid, target.windowId))
          throw error
        }
        if (targetApp.pid !== app.pid || targetApp.appId !== app.appId || targetApp.started !== app.started ||
            targetApp.dpi !== snapshot.dpi || resized(snapshot, targetApp.windowSize)) {
          session.snapshots.delete(windowKey(app.pid, target.windowId))
          throw new DesktopError("target_changed", "复核焦点时窗口身份或尺寸已变化，请重新列出窗口。")
        }
      }
      if (!targetApp.focused || (!snapshot.focused && !activated)) {
        session.snapshots.delete(windowKey(app.pid, target.windowId))
        throw new DesktopError("target_focus_unconfirmed", "请用户手动点击目标窗口，再重新观察并确认 focused 为 true。后台操作刚结束时，应用自行置前可能被系统或 Driver 撤回。")
      }
    }
    // Once sent, even an unconfirmed gesture can change the UI. A second input needs a fresh observation.
    session.snapshots.delete(windowKey(app.pid, target.windowId))
    if (call.name === "unicode") {
      const result = await this.typeUnicode(app.pid, target.windowId, call.text, signal).then(({ posted, partial, code, reason }) => {
        if (posted === 0 && !partial) return { route: "none", effect: "refused", posted, code, reason }
        return {
          route: "global_input", effect: "unverifiable", posted, partial, code, reason,
          next: code ? "已停止输入，请核对微信草稿，不要自动重放或发送。"
            : "请回读微信草稿核对实际输入，投递数量不代表写入成功，不要自动重放。",
        }
      }).catch(error => uncertain(signal.aborted ? "cancelled" : error.killed ? "timeout" : "helper_failed",
        "逐字输入已中断，可能已写入部分文字。"))
      return { content: JSON.stringify({ mode, target, method: "unicode", ...result }) }
    }
    const result = await this.client.callTool(call.name, call.json, { signal }).then(inputOutcome).catch(error => {
      const code = error.inner?.errorCode || (error.name === "TimeoutError" ? "timeout" : "driver_error")
      return { route: "unknown", ...inputFailure(error.inner?.message || "未能确认 Driver 投递结果。", code) }
    })
    const outcome = signal.aborted ? { ...result, ...uncertain("cancelled", "调用已中断，已发送的动作可能生效。") } : result
    return { content: JSON.stringify({ mode, target, ...outcome }) }
  }

  async endSession(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.snapshots.clear()
    await this.client.endSession({ session: session.name }).catch(error => {
      // 0.76.2 defers cleanup to the last in-flight call. Keep the original cancellation result.
      if (error.inner?.errorCode !== "session_cleanup_pending") throw error
    })
  }

  async shutdown() {
    const ended = await Promise.allSettled(Array.from(this.sessions.keys(), id => this.endSession(id)))
    await this.client.shutdown().finally(() => this.client.uniffiDestroy?.())
    const failed = ended.find(result => result.status === "rejected")
    if (failed) throw failed.reason
  }
}
