import { randomUUID } from "node:crypto"
import type {
  CuaDriverLike, MacOsPermissionStatus, WindowElement, WindowObservation, WindowStateOutput,
} from "@trycua/cua-driver"
import type { Target, WindowRequest } from "./desktop"
import type { App } from "./helper"
import { checkCancelled, DesktopError } from "./errors"
import { dependencies } from "../package.json"

const VERSION = dependencies["@trycua/cua-driver"]
const MAX_DIMENSION = 1280
const TREE_BYTES = 30 * 1024

type Client = Pick<CuaDriverLike, "startSession" | "endSession" | "callTool" | "getWindowState" | "shutdown"> & {
  uniffiDestroy?(): void
}

type Snapshot = {
  id: string
  driverId?: string
  target: Target
  started: string
  dpi?: number | null
  size?: { width: number; height: number }
  tokens: Set<string>
  image?: { width: number; height: number; coordinateSpace: "window-image" }
}

type Session = { name: string; snapshots: Map<string, Snapshot> }

function windowKey(pid: number, windowId: string) {
  return `${pid}:${windowId}`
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

function driverError(reason: string, code?: string) {
  if (/window_target_(mismatch|not_found)/.test(code ?? "") || /window_id .*belongs to|no window with window_id/i.test(reason)) {
    return new DesktopError("target_changed", "窗口已关闭或更换，请重新列出窗口。")
  }
  if (/timed? ?out/i.test(reason)) return new DesktopError("timeout", "读取窗口超时。")
  return new DesktopError(code ?? "driver_error", reason)
}

// The generated UniFFI bindings put the actual refusal in DriverError.Tool.inner.
function mapFailure(error: unknown): never {
  const failure = error as { tag?: string; inner?: { message: string; errorCode?: string } }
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
  const tokens = new Set<string>()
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
      if (item.elementToken) tokens.add(item.elementToken)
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

async function windowImage(state: WindowStateOutput) {
  const source = state.images[0]
  const width = state.screenshotWidth
  const height = state.screenshotHeight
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
    image: { width, height, coordinateSpace: "window-image" as const },
    file: {
      type: "file" as const, mime: mimeType, uri: `data:${mimeType};base64,${dataBase64}`,
      name: mimeType === "image/jpeg" ? "window.jpg" : "window.png",
    },
  }
}

export class DesktopDriver {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly client: Client, private readonly macPermissions?: () => MacOsPermissionStatus) {}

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

  async windows(id: string, apps: App[], signal: AbortSignal) {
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
        if (!win || snapshot.started !== started || (snapshot.size &&
          (win.bounds.width !== snapshot.size.width || win.bounds.height !== snapshot.size.height))) {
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
    return { content: JSON.stringify(windows.length ? { windows } : {
      code: "window_not_ready", reason: "应用暂无可用窗口。", appId: apps[0].appId, windows,
    }) }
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
    const capture = includeScreenshot ? await windowImage(state) : undefined
    checkCancelled(signal)
    const screenshotError = includeScreenshot && !capture ? "未取得窗口图像，请检查窗口是否已最小化及系统录屏权限。" : undefined
    if (!tree && screenshotError) throw new DesktopError("background_unavailable", screenshotError)

    // Screenshot-only reads may reuse the Driver's tree ID. Issue a fresh observation either way.
    const snapshotId = `obs-${randomUUID()}`
    session.snapshots.set(key, {
      id: snapshotId, driverId: state.snapshotId, target, started: app.started, dpi: app.dpi,
      size: state.windowBounds, tokens: tree?.tokens ?? new Set(),
      image: state.screenshotFrameValid === false ? undefined : capture?.image,
    })
    const text = JSON.stringify({
      target, snapshotId, treeSource: tree ? (this.macPermissions ? "AX" : "UIA") : undefined,
      ...tree?.data, image: capture?.image, screenshotError,
    })
    return { content: capture ? [{ type: "text" as const, text }, capture.file] : text }
  }

  snapshot(id: string, app: App, windowId: string, snapshotId: string) {
    const latest = this.sessions.get(id)?.snapshots.get(windowKey(app.pid, windowId))
    if (!latest || latest.id !== snapshotId || latest.target.appId !== app.appId ||
        latest.started !== app.started || latest.dpi !== app.dpi) {
      throw new DesktopError("stale_snapshot", "窗口快照已失效，请重新观察该窗口。")
    }
    return latest
  }

  async endSession(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.snapshots.clear()
    await this.client.endSession({ session: session.name })
  }

  async shutdown() {
    const ended = await Promise.allSettled(Array.from(this.sessions.keys(), id => this.endSession(id)))
    await this.client.shutdown().finally(() => this.client.uniffiDestroy?.())
    const failed = ended.find(result => result.status === "rejected")
    if (failed) throw failed.reason
  }
}
