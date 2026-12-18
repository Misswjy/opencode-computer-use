import { execFile } from "node:child_process"
import { win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { z } from "zod"
import { checkCancelled, DesktopError } from "./errors"

const execute = promisify(execFile)
export const binary = fileURLToPath(new URL(
  process.platform === "win32" ? "../bin/cua-helper.exe" : "../bin/cua-helper", import.meta.url,
))

export function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  if (process.platform === "win32")
    return Bun.which(fileURLToPath(new URL("../bin/ffmpeg.exe", import.meta.url))) ?? "ffmpeg"
  return "ffmpeg"
}

const identity = z.object({
  appId: z.string().min(1),
  name: z.string().min(1),
  executable: z.string().optional(),
  electron: z.boolean().optional(),
})
const running = identity.extend({
  pid: z.int().positive(),
  started: z.string().min(1),
  focused: z.boolean().optional(),
  windowFound: z.boolean().optional(),
  integrity: z.int().nullish(),
  hostIntegrity: z.int().nullish(),
  dpi: z.number().positive().nullish(),
  windowClass: z.string().min(1).nullish(),
  windowSize: z.object({ width: z.number().positive(), height: z.number().positive() }).nullish(),
  windowBounds: z.object({
    x: z.number(), y: z.number(),
    width: z.number().positive(), height: z.number().positive(),
  }).nullish(),
})

export type Identity = z.infer<typeof identity>
export type App = z.infer<typeof running>

export function isWeChat(appId: string, mac: boolean) {
  if (mac) return appId === "com.tencent.xinWeChat"
  return /^win32:exe:[a-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*(?:Weixin|WeChat)\.exe$/i.test(appId)
}

const SENSITIVE_BUNDLES = new Set([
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
  "com.apple.Passwords",
  "com.apple.keychainaccess",
  "com.apple.systempreferences",
  "com.apple.Wallet",
  "com.apple.SecurityAgent",
].map(id => id.toLowerCase()))

const SENSITIVE_EXECUTABLES = new Set([
  "1password.exe", "agile1pagent.exe", "bitwarden.exe", "lastpass.exe", "dashlane.exe",
  "keeper.exe", "keeperpasswordmanager.exe", "keepass.exe", "keepassxc.exe", "enpass.exe",
  "nordpass.exe", "proton pass.exe", "protonpass.exe",
  "credentialuibroker.exe", "credui.exe", "logonui.exe", "consent.exe", "vaultcmd.exe",
  "systemsettings.exe", "useraccountcontrolsettings.exe", "control.exe",
])

export function isSensitive(app: Identity) {
  const id = app.appId.toLowerCase()
  if (SENSITIVE_BUNDLES.has(id)) return true
  if (id.startsWith("win32:exe:")) return SENSITIVE_EXECUTABLES.has(win32.basename(id))
  if (!id.startsWith("win32:aumid:")) return false
  const aumid = id.slice("win32:aumid:".length)
  return SENSITIVE_EXECUTABLES.has(app.executable?.toLowerCase() ?? "")
    || /^(windows\.immersivecontrolpanel|microsoft\.windows\.creddialoghost|microsoft\.accountscontrol)/.test(aumid)
    || /1password|bitwarden|lastpass|dashlane|keeperpassword|keepass|enpass|nordpass|protonpass/.test(aumid)
}

async function run(args: string[], signal: AbortSignal): Promise<unknown> {
  checkCancelled(signal)
  let stdout: string
  try {
    const result = await execute(binary, args, { encoding: "utf8", signal, timeout: 10_000, windowsHide: true })
    stdout = result.stdout
  } catch (error) {
    checkCancelled(signal)
    if ((error as { killed?: boolean }).killed) throw new DesktopError("timeout", "核对应用身份超时。")
    throw new DesktopError("helper_failed", `无法运行 ${binary}，请先构建当前平台的 helper。`)
  }
  const result = JSON.parse(stdout)
  if (result.code) throw new DesktopError(result.code, result.reason)
  if (result.interactive === false)
    throw new DesktopError("system_permission_missing", "请在本机交互桌面会话中运行 OpenCode 服务。")
  return result.apps
}

const unicodeResult = z.object({
  posted: z.int().nonnegative(), partial: z.boolean().optional(), code: z.string().optional(), reason: z.string().optional(),
})

export async function postUnicode(pid: number, windowId: string, text: string, signal: AbortSignal) {
  checkCancelled(signal)
  // Keep draft text out of argv and permission metadata.
  const task = execute(binary, ["type-unicode", String(pid), windowId], {
    encoding: "utf8", signal, timeout: 10_000, windowsHide: true,
  })
  task.child.stdin!.end(text)
  const { stdout } = await task
  return unicodeResult.parse(JSON.parse(stdout))
}

export const helper = {
  async checkDesktop(signal: AbortSignal) {
    await run(["status"], signal)
  },

  async installed(query: string, signal: AbortSignal) {
    return z.array(identity).parse(await run(["installed", query], signal))
  },

  async resolve(query: string, signal: AbortSignal) {
    return z.array(running).parse(await run(["resolve", query], signal))
  },

  async verify(apps: App[], windowId: string | undefined, signal: AbortSignal, point?: { x: number; y: number }) {
    const args = ["verify", apps.map(app => app.pid).join(",")]
    if (windowId) args.push(windowId)
    if (point) args.push(String(point.x), String(point.y))
    const current = z.array(running).parse(await run(args, signal))
    const verified = current.filter(app => apps.some(
      before => before.pid === app.pid && before.appId === app.appId && before.started === app.started,
    ))
    if (!verified.length) throw new DesktopError("target_changed", "进程已更换或窗口不再属于目标应用，请重新列出窗口。")
    if (windowId && verified.some(app => app.windowFound === false))
      throw new DesktopError("window_not_visible", "目标窗口已隐藏、最小化或不在当前屏幕。请重新列出窗口；若仍是 visible:false，请用户先手动显示窗口，再继续观察。")
    if (verified.some(app => app.integrity === null))
      throw new DesktopError("system_permission_missing", "Windows 拒绝读取目标进程的完整性级别。")
    return verified
  },

  async activate(app: App, windowId: string, signal: AbortSignal) {
    if (app.appId.startsWith("win32:")) {
      await run(["activate", String(app.pid), windowId, app.appId, app.started], signal)
      return
    }
    const current = z.array(running).parse(await run(["activate", String(app.pid), windowId], signal))
    const target = current.find(item =>
      item.pid === app.pid && item.appId === app.appId && item.started === app.started && item.focused === true)
    if (!target)
      throw new DesktopError("target_focus_unconfirmed", "无法确认目标窗口已置前并聚焦，请用户手动点击目标窗口标题栏后再继续。")
    return target
  },
}
