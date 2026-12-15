export class DesktopError extends Error {
  constructor(readonly code: string, reason: string) {
    super(reason)
  }
}

export function checkCancelled(signal: AbortSignal) {
  if (signal.aborted) throw new DesktopError("cancelled", "桌面操作已取消。")
}

export function driverError(reason: string, code?: string) {
  if (/^window_(target_(mismatch|not_found)|id_not_found|owner_pid_mismatch)$/.test(code ?? "") ||
      /window_id \d+ (belongs to|is owned by|is not a live window)|no window with window_id/i.test(reason)) {
    return new DesktopError("target_changed", "窗口已关闭或更换，请重新列出窗口。")
  }
  if (code === "session_not_started") return new DesktopError("stale_snapshot", "Driver 会话已结束，请重新观察窗口。")
  if (code === "stale_element_token" || code === "stale_revision")
    return new DesktopError("stale_snapshot", "控件或窗口快照已失效，请重新观察窗口。")
  if (code === "timeout" || /timed? ?out/i.test(reason)) return new DesktopError("timeout", "Driver 调用超时。")
  return new DesktopError(code || "driver_error", reason)
}
