import { z } from "zod"
import { isUnicodeText } from "../actions"
import type { InputAction, Target } from "../desktop"
import { DesktopError } from "../errors"
import { isWeChat } from "../helper"
import type {
  RealtimeAction,
  RealtimeActResult,
  RealtimeActionLogEntry,
  RealtimeControlSummary,
} from "./types"

const thought = z.string().max(500).optional()
const pixel = z.int().nonnegative()
const name = z.string().trim().min(1).regex(/^[^\0]+$/)
const text = z.string().min(1).max(20_000).regex(/^[^\0]*$/)

const click = z.strictObject({ thought, action: z.literal("click"), x: pixel, y: pixel })
const clickControl = z.strictObject({ thought, action: z.literal("click"), elementToken: name })
const setValue = z.strictObject({
  thought, action: z.literal("set_value"), elementToken: name, value: z.string().max(20_000).regex(/^[^\0]*$/),
})
const scroll = z.strictObject({
  thought,
  action: z.literal("scroll"),
  x: pixel,
  y: pixel,
  direction: z.enum(["up", "down", "left", "right"]),
  by: z.enum(["line", "page"]),
})
const type = z.strictObject({
  thought, action: z.literal("type"), text, elementToken: name.optional(), method: z.literal("unicode").optional(),
})
const scrollControl = scroll.omit({ x: true, y: true }).extend({ elementToken: name, by: z.literal("page") })
const key = z.strictObject({ thought, action: z.literal("key"), combo: name, elementToken: name.optional() })
const wait = z.strictObject({ thought, action: z.literal("wait"), ms: z.int().min(1).max(2000) })
const done = z.strictObject({ thought, action: z.literal("done"), summary: z.string().max(2000) })

export const realtimeActionSchema = z.union([click, scroll, clickControl, scrollControl, setValue, type, key, wait, done])

export class InvalidRealtimeAction extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidRealtimeAction"
  }
}

/** 严格解析模型输出并校验白名单字段；越界坐标同样视为非法动作。 */
export function parseRealtimeAction(raw: unknown, frame: { width: number; height: number }): RealtimeAction {
  let value = raw
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) throw new InvalidRealtimeAction("动作输出为空，需要单个 JSON 对象。")
    try {
      value = JSON.parse(trimmed)
    } catch {
      throw new InvalidRealtimeAction("动作必须是单个合法 JSON 对象，不能包含 Markdown 或额外文字。")
    }
  }
  const parsed = realtimeActionSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue.path.length ? issue.path.join(".") : "根对象"
    throw new InvalidRealtimeAction(`动作非法（${path}）：${issue.message}`)
  }
  const action = parsed.data as RealtimeAction
  if ("x" in action && (action.x >= frame.width || action.y >= frame.height)) {
    throw new InvalidRealtimeAction(
      `坐标 (${action.x}, ${action.y}) 越界，必须在当前视频帧 ${frame.width}×${frame.height} 内。`,
    )
  }
  return action
}

/** 与目标应用相关的附加白名单校验；失败按非法动作处理并重试一次。 */
export function validateRealtimeAction(action: RealtimeAction, target: { appId: string }) {
  const windows = target.appId.startsWith("win32:")
  if (action.action === "type" && action.method === "unicode") {
    if (!isWeChat(target.appId, !windows) || (windows ? !!action.elementToken : !action.elementToken))
      throw new InvalidRealtimeAction("微信前台逐字输入在 Windows 上须省略 elementToken，在 macOS 上须传 AXWindow 令牌。")
    if (!isUnicodeText(action.text))
      throw new InvalidRealtimeAction("微信逐字输入仅支持 1–16 个 UTF-16 单元的普通文本。")
    return
  }
  if (windows) {
    if (action.action === "type")
      throw new InvalidRealtimeAction("Windows 实时运行仅支持微信前台逐字输入。仅在明确要求替换整个值时使用 set_value。")
    if (action.action === "scroll" && !("elementToken" in action))
      throw new InvalidRealtimeAction("Windows 后台滚动需要可滚动的控件令牌和 by:page。")
    if (action.action === "key" && (!action.elementToken || action.combo.includes("+")))
      throw new InvalidRealtimeAction("Windows 后台按键需要控件令牌，仅支持单键。")
  } else if (action.action === "set_value" ||
      ((action.action === "click" || action.action === "scroll") && "elementToken" in action)) {
    throw new InvalidRealtimeAction("该实时控件动作仅支持 Windows。")
  }
}

/** 把白名单动作转换为现有 Driver 输入契约；不复制任何模型提供的额外字段。 */
export function toInputAction(
  action: Exclude<RealtimeAction, { action: "done" | "wait" }>,
  target: Target,
  snapshotId: string,
): InputAction {
  const common = { target, snapshotId, mode: "background" as const }
  switch (action.action) {
    case "click":
      if ("elementToken" in action) return { ...common, tool: "click", elementToken: action.elementToken }
      return { ...common, tool: "click", x: action.x, y: action.y, coordinateSpace: "video-frame" }
    case "scroll":
      if ("elementToken" in action)
        return { ...common, tool: "scroll", elementToken: action.elementToken, direction: action.direction, by: "page", amount: 1 }
      return {
        ...common,
        tool: "scroll",
        x: action.x,
        y: action.y,
        coordinateSpace: "video-frame",
        direction: action.direction,
        by: action.by,
        amount: 1,
      }
    case "set_value":
      return { ...common, tool: "set_value", elementToken: action.elementToken, value: action.value }
    case "type":
      if (action.method === "unicode") {
        validateRealtimeAction(action, target)
        return {
          ...common, mode: "foreground", tool: "type", method: "unicode", text: action.text,
          ...(action.elementToken && { elementToken: action.elementToken }),
        }
      }
      if (!action.elementToken)
        throw new DesktopError("target_focus_unconfirmed", "后台输入文字需要最新控件树中的编辑控件 elementToken。")
      return { ...common, tool: "type", elementToken: action.elementToken, text: action.text }
    case "key":
      return {
        ...common,
        tool: "key",
        combo: action.combo,
        ...(action.elementToken && { elementToken: action.elementToken }),
      }
  }
}

export function actionLogEntry(
  action: Exclude<RealtimeAction, { action: "done" }>,
  step: number,
  result: RealtimeActResult,
): RealtimeActionLogEntry {
  const entry: RealtimeActionLogEntry = { step, action: action.action, result: result.result }
  if (result.code) entry.code = result.code
  if (result.reason) entry.reason = result.reason
  if (result.route) entry.route = result.route
  if (result.next) entry.next = result.next
  if (result.posted !== undefined) entry.posted = result.posted
  if ("elementToken" in action && action.elementToken) entry.elementToken = action.elementToken
  if ("x" in action) {
    entry.x = action.x
    entry.y = action.y
  }
  switch (action.action) {
    case "scroll":
      entry.direction = action.direction
      entry.by = action.by
      break
    case "type":
      // Window-scoped Windows drafts stay out of the action log and subsequent model requests.
      if (action.elementToken) entry.text = action.text.length > 120 ? `${action.text.slice(0, 120)}…` : action.text
      if (action.method) entry.method = action.method
      break
    case "key":
      entry.combo = action.combo
      break
    case "wait":
      entry.ms = action.ms
      break
  }
  return entry
}

/** 裁剪控件树上下文，避免每步把完整树和历史帧塞进模型请求。 */
export function trimControls(controls: RealtimeControlSummary[], maxItems = 60, maxBytes = 8000) {
  const result: RealtimeControlSummary[] = []
  let bytes = 2
  for (const control of controls) {
    if (result.length >= maxItems) break
    const item: RealtimeControlSummary = {}
    if (control.elementToken) item.elementToken = control.elementToken
    if (control.role) item.role = control.role
    if (control.label) item.label = control.label.length > 180 ? `${control.label.slice(0, 180)}…` : control.label
    if (control.value) item.value = control.value.length > 180 ? `${control.value.slice(0, 180)}…` : control.value
    if (control.enabled !== undefined) item.enabled = control.enabled
    if (control.actions?.length) item.actions = control.actions.slice(0, 8)
    if (control.depth !== undefined) item.depth = control.depth
    const size = Buffer.byteLength(JSON.stringify(item)) + 1
    if (result.length > 0 && bytes + size > maxBytes) break
    bytes += size
    result.push(item)
  }
  return result
}
