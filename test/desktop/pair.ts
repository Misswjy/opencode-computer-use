import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

function buildPair(cwd: string, wpf: boolean) {
  if (process.platform === "win32") {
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
type WindowState = { presses: number; text: string; top?: number; downs?: number; arrows?: number; slider?: number }

export async function startPair(kind: "native" | "wpf" = "native") {
  assert(["win32-x64", "darwin-arm64"].includes(`${process.platform}-${process.arch}`))
  const parent = join(tmpdir(), "opencode")
  mkdirSync(parent, { recursive: true })
  const cwd = mkdtempSync(join(parent, "computer-use-"))
  const { exe, appId } = buildPair(cwd, kind === "wpf")
  const pair = spawn(exe, [], { cwd, windowsHide: true, timeout: 90_000 })
  const finished = once(pair, "exit")
  pair.stderr.pipe(process.stderr)
  const lines = createInterface({ input: pair.stdout })[Symbol.asyncIterator]()
  const read = async <T>() => {
    const line = await lines.next()
    assert(!line.done, "测试窗口意外退出")
    return JSON.parse(line.value) as Record<"A" | "B", T>
  }
  return {
    cwd, appId, pid: pair.pid!, ids: await read<WindowInfo>(),
    state(command: "state" | "resize" = "state") {
      pair.stdin.write(`${command}\n`)
      return read<WindowState>()
    },
    async close() {
      pair.stdin.end("quit\n")
      const [status] = await finished
      assert.equal(status, 0, "测试窗口曾被激活或异常退出")
    },
  }
}
