export class DesktopError extends Error {
  constructor(readonly code: string, reason: string) {
    super(reason)
  }
}

export function checkCancelled(signal: AbortSignal) {
  if (signal.aborted) throw new DesktopError("cancelled", "桌面操作已取消。")
}
