import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import pkg from "../package.json"

const [, , target, action, ...acceptArgs] = process.argv
const windows = target === "windows"
assert(windows || target === "macos", "需选择 windows 或 macos。")
const os = windows ? "win32" : "darwin"
const cpu = windows ? "x64" : "arm64"
const platform = `${os}-${cpu}`
const root = join(import.meta.dir, "..")
const dist = join(root, "dist")
const name = `${pkg.name}-${pkg.version}-${platform}`
const archive = `${name}.${windows ? "zip" : "tar.gz"}`
const guide = join(root, `docs/${target}.md`)
// Preserve the dependency sections for bun.lock, but expose only commands shipped here.
const manifest = {
  ...pkg, os: [os], cpu: [cpu],
  scripts: {
    ...(windows ? { "build:windows": pkg.scripts["build:windows"] } : { build: pkg.scripts.build }),
    "stream:client": pkg.scripts["stream:client"],
    "stream:frames": pkg.scripts["stream:frames"],
  },
  description: `Window-scoped computer use for OpenCode on ${windows ? "Windows 11 x64" : "macOS Apple Silicon"}, powered by Cua Driver.`,
}
const files = [
  "README.md", "package.json",
  "LICENSE", "THIRD_PARTY_NOTICES.md", "bun.lock", "index.ts",
  ...(windows
    ? ["build.ps1", "helper/windows/Program.cs", "helper/windows/WeChat.cs", "helper/windows/Unicode.cs",
      "helper/windows/Glow.cs", "helper/windows/Stream.cs", "helper/windows/Encoder.cs"]
    : ["build.sh", "helper/main.swift", "helper/Glow.swift", "helper/Stream.swift"]),
  "src/actions.ts", "src/activity.ts", "src/desktop.ts", "src/driver.ts", "src/errors.ts", "src/helper.ts",
  "src/stream.ts", "src/stream-page.ts", "src/stream-client.ts", "src/frame-bridge.ts",
  "src/realtime/types.ts", "src/realtime/actions.ts", "src/realtime/config.ts", "src/realtime/dedupe.ts", "src/realtime/frames.ts",
  "src/realtime/model.ts", "src/realtime/loop.ts",
  "scripts/stream-client.ts", "scripts/stream-frames.ts",
  "gui/plugin.toml", "gui/init.js",
  "skills/computer-use/SKILL.md",
  "skills/computer-use-realtime/SKILL.md",
]
const parent = join(tmpdir(), "opencode")
mkdirSync(parent, { recursive: true })
// swift-driver traps with a non-ASCII TMPDIR. Exercise Unicode in the install path only.
const temp = mkdtempSync(join(parent, "release-"))
const staging = join(temp, "插件安装 Plugin")
const plugin = join(staging, name)

function content(file: string) {
  if (file === "package.json") return JSON.stringify(manifest, null, 2) + "\n"
  // The source packages contain text only. A Windows checkout may have CRLF, even in build.sh.
  return readFileSync(file === "README.md" ? guide : join(root, file), "utf8").replaceAll("\r\n", "\n")
}

function checksum() {
  return `${createHash("sha256").update(readFileSync(join(dist, archive))).digest("hex")}  ${archive}\n`
}

function pack() {
  mkdirSync(dist, { recursive: true })
  const source = join(temp, "source")
  // Both platforms ship bsdtar. An mtree manifest preserves the executable bit across hosts.
  const entries = ["#mtree"]
  for (const file of files) {
    mkdirSync(dirname(join(source, file)), { recursive: true })
    writeFileSync(join(source, file), content(file))
    const mode = file === "build.sh" ? "0755" : "0644"
    entries.push(`${name}/${file} type=file mode=${mode} uid=0 gid=0 contents=${file}`)
  }
  execFileSync("tar", ["-acf", join(dist, archive), "@-"], {
    cwd: source, input: entries.join("\n") + "\n", env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  const hash = checksum()
  writeFileSync(join(dist, `${archive}.sha256`), hash)
  console.log(`dist/${archive}\n${hash.trim()}`)
}

function verifyArchive() {
  assert.equal(readFileSync(join(dist, `${archive}.sha256`), "utf8").trim(), checksum().trim(), "SHA-256 校验失败")
  const entries = execFileSync("tar", ["-tf", archive], { cwd: dist, encoding: "utf8" }).trim().split(/\r?\n/)
  const expected = files.map(file => `${name}/${file}`)
  assert.deepEqual(entries.filter(file => !file.endsWith("/")).sort(), expected.sort())
  if (!windows) {
    const modes = execFileSync("tar", ["-tvf", archive, `${name}/build.sh`], { cwd: dist, encoding: "utf8" })
    assert.match(modes, /^-rwxr-xr-x/, "build.sh 必须可执行")
  }
  mkdirSync(staging)
  execFileSync("tar", ["-xf", archive, "-C", staging], { cwd: dist })
  for (const file of files) assert.equal(readFileSync(join(plugin, file), "utf8"), content(file), file)
  console.log(`PASS SHA-256、${expected.length} 个文件及解包内容`)
}

async function verify() {
  assert.equal(`${process.platform}-${process.arch}`, platform, `请在 ${platform} 上使用原生 Bun。`)
  const opts = { cwd: plugin, stdio: "inherit" } as const
  execFileSync(process.execPath, ["install", "--production", "--frozen-lockfile"], opts)
  execFileSync(process.execPath, ["--no-install", "-e", `
    import sharp from "sharp"
    console.log("sharp", sharp.versions.sharp, "libvips", sharp.versions.vips)
  `], opts)
  if (windows) execFileSync(process.execPath, ["run", "build:windows"], opts)
  else execFileSync("./build.sh", [], opts)
  execFileSync(join(plugin, windows ? "bin/cua-helper.exe" : "bin/cua-helper"), ["status"], opts)
  console.log()
  execFileSync(process.execPath, ["--no-install", join(root, "test/desktop/accept.ts"), ...acceptArgs], {
    ...opts, env: { ...process.env, TEST_PLUGIN_DIR: plugin, TMPDIR: temp },
  })

  // Remove only the extracted copy. Load in a process that has never imported the native SDK.
  const native = windows ? "@trycua/cua-driver-win32-x64-msvc" : "@trycua/cua-driver-darwin-arm64"
  renameSync(join(plugin, "node_modules", native), join(temp, "missing-native"))
  const { loadDriver }: typeof import("../src/driver") = await import(pathToFileURL(join(plugin, "src/driver.ts")).href)
  const driver = await loadDriver()
  assert(driver instanceof Error && driver.code === "driver_unavailable")
  assert(driver.message.includes(`${native}@${pkg.optionalDependencies[native]}`))
  console.log(`PASS 缺少 ${native} 时返回架构和版本`)
}

try {
  assert(action === "pack" || action === "verify", "Usage: bun scripts/release.ts windows|macos pack|verify [CLI]")
  if (action === "pack") pack()
  verifyArchive()
  if (action === "verify") await verify()
} finally {
  rmSync(temp, { recursive: true, force: true })
}
