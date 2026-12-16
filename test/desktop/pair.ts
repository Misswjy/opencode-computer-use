import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

type PairKind = "native" | "wpf" | "winui" | { electron: string }

function preparePair(cwd: string, kind: PairKind) {
  if (typeof kind === "object") {
    const exe = realpathSync.native(kind.electron)
    const args = [`--user-data-dir=${cwd}`, join(import.meta.dir, "ElectronPair.cjs")]
    return { exe, appId: process.platform === "darwin" ? "com.github.Electron" : `win32:exe:${exe}`, args }
  }
  if (kind === "winui") {
    const dotnet = Bun.which("dotnet")
    assert(dotnet, "WinUI 3 验收需要把 .NET 10 SDK 的 dotnet.exe 加入 PATH。")
    const project = join(import.meta.dir, "winui", "WinUiPair.csproj")
    const output = join(cwd, "winui")
    execFileSync(dotnet, ["build", project, "--artifacts-path", join(cwd, "artifacts"), "--output", output, "--nologo"],
      { windowsHide: true, stdio: "inherit" })
    const exe = join(output, "WinUiPair.exe")
    return { exe, appId: `win32:exe:${exe}` }
  }
  if (process.platform === "win32") {
    const wpf = kind === "wpf"
    const name = wpf ? "WpfPair" : "WindowPair"
    const exe = join(cwd, `${name}.exe`)
    const framework = join(process.env.WINDIR!, "Microsoft.NET/Framework64/v4.0.30319")
    const references = wpf ? ["System.Xaml", "WPF/PresentationCore", "WPF/PresentationFramework", "WPF/WindowsBase",
      "WPF/UIAutomationTypes"] : ["System.Windows.Forms", "System.Drawing"]
    execFileSync(join(framework, "csc.exe"), ["/nologo", "/platform:x64", "/reference:System.Web.Extensions.dll",
      ...references.map(lib => `/reference:${join(framework, lib)}.dll`), `/out:${exe}`, join(import.meta.dir, `${name}.cs`)],
    { windowsHide: true })
    return { exe, appId: `win32:exe:${exe}` }
  }
  const appId = `local.computer-use.pair-${process.pid}`
  const bundle = join(cwd, "WindowPair.app")
  const contents = join(bundle, "Contents")
  const exe = join(contents, "MacOS", "WindowPair")
  mkdirSync(join(contents, "MacOS"), { recursive: true })
  writeFileSync(join(contents, "Info.plist"), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${appId}</string>
    <key>CFBundleExecutable</key><string>WindowPair</string>
    <key>CFBundleName</key><string>WindowPair</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>NSHighResolutionCapable</key><true/>
  </dict></plist>`)
  execFileSync("swiftc", [join(import.meta.dir, "WindowPair.swift"), "-o", exe])
  execFileSync("codesign", ["--force", "--sign", "-", bundle])
  return { exe, appId }
}

type WindowInfo = { windowId: string; dpi: number; secondary: boolean; contentWidth: number; contentHeight: number }
type WindowState = {
  presses: number; text: string; top?: number; downs?: number; arrows?: number; slider?: number; edits?: number
  shifted?: number; wheels?: number; moves?: number; ups?: number
  shiftedDowns?: number; shiftedMoves?: number; lastX?: number
  shiftHeld?: boolean; mouseHeld?: boolean; arrowHeld?: boolean
}
type PairCommand = "state" | "resize" | "watch-edit" | "front-A" | "front-B" | "cover" | "uncover"
  | "watch-down" | "watch-move" | "watch-text" | "watch-arrow" | "input-state"

export async function startPair(kind: PairKind = "native") {
  assert(["win32-x64", "darwin-arm64"].includes(`${process.platform}-${process.arch}`))
  assert(kind === "native" || typeof kind === "object" || process.platform === "win32")
  const parent = join(tmpdir(), "opencode")
  mkdirSync(parent, { recursive: true })
  const cwd = mkdtempSync(join(parent, "computer-use-"))
  const { exe, appId, args = [] } = preparePair(cwd, kind)
  const pair = spawn(exe, args, { cwd, windowsHide: true, timeout: 90_000 })
  const finished = once(pair, "exit")
  pair.stderr.pipe(process.stderr)
  const lines = createInterface({ input: pair.stdout })[Symbol.asyncIterator]()
  const read = async <T>() => {
    // The Windows Electron executable emits an empty line on attaching stdio.
    let line = await lines.next()
    while (!line.done && !line.value.trim()) line = await lines.next()
    assert(!line.done, "测试窗口意外退出")
    return JSON.parse(line.value) as Record<"A" | "B", T>
  }
  return {
    cwd, appId, pid: pair.pid!, ids: await read<WindowInfo>(),
    state(command: PairCommand = "state") {
      pair.stdin.write(`${command}\n`)
      return read<WindowState>()
    },
    async cancelOnEdit(controller: AbortController) {
      const event = await lines.next()
      assert.equal(event.value, "edited")
      controller.abort()
      pair.stdin.write("resume\n")
    },
    async close(expectForeground = false) {
      pair.stdin.end(expectForeground ? "quit-foreground\n" : "quit\n")
      const [status] = await finished
      assert.equal(status, 0, "测试应用的前台状态与预期不符或测试程序异常退出")
    },
  }
}
