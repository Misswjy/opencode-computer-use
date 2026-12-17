import type { ActionResult, ToolResult } from "@trycua/cua-driver"
import type { InputAction } from "./desktop"
import type { Snapshot } from "./driver"
import { DesktopError, driverError } from "./errors"
import { isWeChat } from "./helper"

export function isUnicodeText(text: string) {
  return text.length > 0 && text.length <= 16 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)
}

function unavailable(reason: string): never {
  throw new DesktopError("background_unavailable", reason)
}

function keys(combo: string, mac: boolean, foreground: boolean) {
  const parts = combo.toLowerCase().split("+").map(part => part.trim())
  const key = parts.pop()!
  const modifiers = mac ? ["cmd", "ctrl", "shift", "option"] : ["ctrl", "shift", "alt", "win"]
  if (parts.some(part => !modifiers.includes(part)) || new Set(parts).size !== parts.length ||
      !/^(?:[a-z0-9]|return|tab|escape|up|down|left|right|space|delete|home|end|pageup|pagedown|f[1-9]|f1[0-2])$/.test(key)) {
    throw new DesktopError("invalid_arguments", `无效的组合键，当前平台修饰键为 ${modifiers.join("、")}。`)
  }
  // Windows hotkey resolves accelerators across the entire HWND, ignoring the addressed element.
  if (!mac && parts.length && !foreground)
    unavailable("Windows Driver 0.76.2 无法将后台组合键限定到指定控件，可能触发同一窗口内的其他按钮。")
  if (!mac && parts.length && !/^(ctrl\+[acvxyz]|shift\+(left|right|up|down|home|end))$/.test([...parts, key].join("+")))
    throw new DesktopError("foreground_unavailable", "Windows 前台组合键仅支持 Ctrl+A/C/V/X/Y/Z 或 Shift+方向键/Home/End。")
  return parts.length ? { name: "hotkey", keys: [...parts, key] } as const : { name: "press_key", key } as const
}

function point(snapshot: Snapshot, x: number, y: number) {
  const image = snapshot.image
  if (!image || x < 0 || y < 0 || x >= image.width || y >= image.height)
    throw new DesktopError("coordinate_mismatch", "坐标必须在该快照实际返回的窗口截图内。")
  return { x, y }
}

// Only these literal operations can reach the native bindings. Never copy arbitrary input fields.
function parameters(action: InputAction, snapshot: Snapshot, mac: boolean) {
  const foreground = action.mode === "foreground"
  const token = "elementToken" in action ? action.elementToken : undefined
  const control = token ? snapshot.tokens.get(token) : undefined
  if (token && !control) throw new DesktopError("stale_snapshot", "该令牌不在本次返回的控件中，请重新观察。")
  if (control?.disabled || control?.password)
    throw new DesktopError(foreground ? "foreground_unavailable" : "background_unavailable", "不能向已禁用的控件或密码框投递此动作。")
  const location = "x" in action && action.x !== undefined
    ? point(snapshot, action.x, action.y!)
    : { element_token: token }

  switch (action.tool) {
    case "click":
      if (!mac && action.button === "middle")
        unavailable("Windows Driver 0.76.2 可能把中键点击转成 UIA 的普通按钮动作。")
      if ((action.count ?? 1) > 1)
        unavailable("Driver 0.76.2 在取消后仍继续发送连击，只支持单击。")
      if (token && action.button && action.button !== "left")
        unavailable("控件动作只支持一次左键点击，其他点击需使用窗口截图。")
      return { name: "click", ...location, button: action.button, count: action.count, modifier: action.modifiers } as const
    case "set_value":
      // Native AXTextField replacement is retyped one key at a time. Web fields use AXValue.
      if (mac && control?.role === "AXTextField" && !control.web)
        unavailable("macOS Driver 0.76.2 可能在取消后继续逐字替换原生单行文本，已停止赋值。")
      return { name: "set_value", element_token: action.elementToken, value: action.value } as const
    case "type":
      if (action.method === "unicode") {
        if (!foreground || !isWeChat(snapshot.target.appId, mac) || !isUnicodeText(action.text) ||
            action.x !== undefined || (mac ? control?.role !== "AXWindow" : token !== undefined))
          throw new DesktopError("invalid_arguments", "逐字输入仅支持微信前台窗口。macOS 需 AXWindow 令牌，Windows 不传控件令牌。")
        return { name: "unicode", text: action.text } as const
      }
      // macOS focus_by_pixel can proceed in background even when focus was not confirmed.
      if (!control) throw new DesktopError("target_focus_unconfirmed", "未能核实编辑焦点，请指定编辑控件令牌。")
      if (!mac) {
        if (foreground) {
          if (control.role !== "Edit")
            throw new DesktopError("target_focus_unconfirmed", "请选择可编辑的 UIA Edit 控件。")
          return { name: "type_text", element_token: token, text: action.text, literal: true, delay_ms: 0 } as const
        }
        if (!control.emptyEdit)
          throw new DesktopError("target_focus_unconfirmed", "无法确认 UIA 插入点或字段为空，已停止输入。")
        // Even a read-only Edit advertises set_value. Its WM_CHAR fallback outlives cancellation.
        unavailable("Windows Driver 0.76.2 无法排除取消后继续发送字符的输入路径，暂不支持后台插入。")
      }
      if (!["AXTextField", "AXTextArea", "AXComboBox"].includes(control.role))
        throw new DesktopError("target_focus_unconfirmed", "请选择可编辑的文本控件。")
      return { name: "type_text", element_token: token, text: action.text, literal: true } as const
    case "key": {
      const chord = keys(action.combo, mac, foreground)
      if (!token) {
        if (!mac) throw new DesktopError("target_focus_unconfirmed", "未能核实按键焦点，请指定窗口内的控件令牌。")
        return chord
      }
      // AXWindow is not a focusable control, so address the key at the window itself.
      if (mac && control?.role === "AXWindow") return chord
      return { ...chord, element_token: token }
    }
    case "scroll":
      // 0.76.2 uses ScrollAmount_Large* even for by=line, and refuses background x/y on Windows.
      if (!mac && foreground && action.x === undefined)
        throw new DesktopError("foreground_unavailable", "Windows 前台滚动须指定窗口图像或视频帧内的像素坐标。")
      if (!mac && !foreground && (!control?.scrollable || action.by !== "page"))
        unavailable("Windows 后台只支持对可滚动的 UIA 控件按页滚动。")
      if (action.amount !== 1)
        unavailable("Driver 0.76.2 在取消后仍继续滚动，每次只支持一个滚动单位。")
      return { name: "scroll", ...location, direction: action.direction, amount: action.amount, by: action.by } as const
    case "drag":
      point(snapshot, action.fromX, action.fromY)
      point(snapshot, action.toX, action.toY)
      unavailable("Driver 0.76.2 在取消后仍继续发送拖拽事件，暂不支持。")
  }
}

export function inputCall(action: InputAction, snapshot: Snapshot, session: string, mac: boolean) {
  const operation = parameters(action, snapshot, mac)
  if (operation.name === "unicode") return operation
  const { name, ...args } = operation
  // Bun 1.3 / Node 22 support rawJSON. windowId has already passed the decimal u64 schema.
  const { rawJSON } = JSON as JSON & { rawJSON(text: string): unknown }
  const window = { pid: snapshot.target.pid, window_id: rawJSON(snapshot.target.windowId) }
  const address = name === "set_value" ? window : { target: { kind: "window", ...window } }
  const delivery = mac && name === "set_value" ? {} : { delivery_mode: action.mode ?? "background" }
  return { name, json: JSON.stringify({ session, ...address, ...delivery, ...args }) }
}

const observe = "请先重新观察该窗口，核实实际效果，不要自动重放。"
const stopFocus = "停止输入：请用户手动点击目标窗口或输入框，确认焦点后再继续，不要自动重放或连续截图。"

// 0.76.2 UniFFI enum ordinals. Keep the native package lazy so a missing binding
// still goes through loadDriver's driver_unavailable path.
function typedAction(action: ActionResult) {
  const { delivery, committed } = action
  return {
    effect: ["confirmed", "partial", "unverifiable", "suspected_noop", "refused"][action.effect],
    route: ["accessibility", "synthetic_events", "global_input", "system_api", "dom", "trusted_input"][action.route],
    evidence: action.evidence?.map(({ kind, detail }) => ({ kind: ["value_readback", "window_change"][kind], detail })),
    committed: committed === undefined ? undefined : ["committed", "not_committed", "unproven"][committed],
    delivery: delivery && {
      mode: ["background", "foreground", "not_applicable", "unknown"][delivery.mode], delivered_count: delivery.deliveredCount,
    },
    error: action.error,
  }
}

export function uncertain(code: string, reason: string) {
  return { code, reason, effect: "unverifiable", next: observe }
}

export function inputFailure(message: string, raw?: string, reported?: string) {
  const { code, message: reason } = driverError(message.split(/\n| Retry /)[0].slice(0, 400), raw)
  if (code === "timeout") return uncertain(code, "投递超时，实际效果未知。")
  if (code === "write_not_applied") return uncertain(code, "控件回读与请求值不符，原值可能已被部分替换。")
  // A background_unavailable error can follow a gesture that already sent input.
  if (reported === "refused" || (!reported && [
    "stale_snapshot", "target_changed", "target_focus_unconfirmed", "permission_denied",
    "background_occluded", "background_uipi_blocked",
  ].includes(code))) {
    return {
      code, reason, effect: "refused",
      next: code === "stale_snapshot" ? observe : code === "target_focus_unconfirmed" ? stopFocus : undefined,
    }
  }
  return uncertain(code, reason)
}

export function inputOutcome(result: ToolResult) {
  // Structured refusals often lack ToolResult.action. Do not forward SDK replay suggestions.
  const wire = result.structuredJson ? JSON.parse(result.structuredJson) : {}
  const data = result.action && !wire.effect ? { ...typedAction(result.action), ...wire } : wire
  const { effect, route = data.path ?? "unknown", evidence, delivery, committed } = data
  const report = {
    route, evidence, delivery, committed,
    driverEffect: ["confirmed", "unverifiable", "refused"].includes(effect) ? undefined : effect,
    userDisturbance: data.user_disturbance,
  }
  if (result.isError || effect === "refused" || data.status === "refused") {
    const code = data.refusal?.code || data.error?.code || data.code || result.errorCode
    const reason = data.refusal?.message || data.reason || result.text
    return { ...report, ...inputFailure(reason, code, effect ?? data.status) }
  }
  const confirmed = effect === "confirmed" && evidence?.some(
    ({ kind }: { kind: string }) => kind === "value_readback" || kind === "window_change",
  )
  return {
    ...report, effect: confirmed ? "confirmed" : "unverifiable", next: confirmed ? undefined : observe,
  }
}
