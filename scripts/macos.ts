import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../package.json"

assert(process.platform === "darwin" && process.arch === "arm64", "请在 Apple Silicon 上使用原生 arm64 Bun。")
const root = join(import.meta.dir, "..")
const dist = join(root, "dist")
const name = `${pkg.name}-${pkg.version}-darwin-arm64`
const archive = `${name}.tar.gz`
// Preserve the dependency sections for bun.lock, but expose only commands shipped here.
const manifest = {
  ...pkg, os: ["darwin"], cpu: ["arm64"],
  scripts: {
    build: pkg.scripts.build,
    "stream:client": pkg.scripts["stream:client"],
    "stream:frames": pkg.scripts["stream:frames"],
  },
  description: "Window-scoped computer use for OpenCode on macOS Apple Silicon, powered by Cua Driver.",
}
const files = [
  "LICENSE", "THIRD_PARTY_NOTICES.md", "bun.lock", "build.sh", "index.ts",
  "helper/main.swift", "helper/Glow.swift", "helper/Stream.swift",
  "src/actions.ts", "src/activity.ts", "src/desktop.ts", "src/driver.ts", "src/errors.ts", "src/helper.ts",
  "src/stream.ts", "src/stream-page.ts", "src/stream-client.ts", "src/frame-bridge.ts",
  "src/realtime/types.ts", "src/realtime/actions.ts", "src/realtime/config.ts", "src/realtime/dedupe.ts", "src/realtime/frames.ts",
  "src/realtime/model.ts", "src/realtime/loop.ts",
  "scripts/stream-client.ts", "scripts/stream-frames.ts",
  "skills/computer-use/SKILL.md",
]
const parent = join(tmpdir(), "opencode")
mkdirSync(parent, { recursive: true })
// swift-driver traps with a non-ASCII TMPDIR. Exercise Unicode in the install path only.
const temp = mkdtempSync(join(parent, "release-"))
const staging = join(temp, "插件安装 Plugin")
const plugin = join(staging, name)

function pack() {
  mkdirSync(dist, { recursive: true })
  for (const dir of ["helper", "src", "src/realtime", "scripts", "skills/computer-use"]) mkdirSync(join(plugin, dir), { recursive: true })
  for (const file of files) copyFileSync(join(root, file), join(plugin, file))
  copyFileSync(join(root, "docs/macos.md"), join(plugin, "README.md"))
  writeFileSync(join(plugin, "package.json"), JSON.stringify(manifest, null, 2) + "\n")
  execFileSync("tar", ["-czf", archive, "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "wheel", "-C", staging, name], {
    cwd: dist, env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  const checksum = execFileSync("shasum", ["-a", "256", archive], { cwd: dist })
  writeFileSync(join(dist, `${archive}.sha256`), checksum)
  console.log(`dist/${archive}\n${checksum.toString().trim()}`)
}

async function verify() {
  execFileSync("shasum", ["-a", "256", "-c", `${archive}.sha256`], { cwd: dist, stdio: "inherit" })
  const entries = execFileSync("tar", ["-tzf", archive], { cwd: dist, encoding: "utf8" }).trim().split("\n")
  const expected = [...files, "README.md", "package.json"].map(file => `${name}/${file}`)
  assert.deepEqual(entries.filter(file => !file.endsWith("/")).sort(), expected.sort())
  mkdirSync(staging)
  execFileSync("tar", ["-xzf", archive, "-C", staging], { cwd: dist })
  for (const file of files) assert.deepEqual(readFileSync(join(plugin, file)), readFileSync(join(root, file)), file)
  assert.deepEqual(await Bun.file(join(plugin, "package.json")).json(), manifest)
  assert.deepEqual(readFileSync(join(plugin, "README.md")), readFileSync(join(root, "docs/macos.md")))

  const opts = { cwd: plugin, stdio: "inherit" } as const
  execFileSync(process.execPath, ["install", "--production", "--frozen-lockfile"], opts)
  execFileSync(process.execPath, ["--no-install", "-e", `
    import sharp from "sharp"
    console.log("sharp", sharp.versions.sharp, "libvips", sharp.versions.vips)
  `], opts)
  execFileSync("./build.sh", [], opts)
  execFileSync("./bin/cua-helper", ["status"], opts)
  console.log()
  execFileSync(process.execPath, ["--no-install", join(root, "test/desktop/accept.ts")], {
    ...opts, env: { ...process.env, TEST_PLUGIN_DIR: plugin, TMPDIR: temp },
  })

  // Remove only the extracted copy. Load in a process that has never imported the native SDK.
  const native = "@trycua/cua-driver-darwin-arm64"
  renameSync(join(plugin, "node_modules", native), join(temp, "missing-native"))
  const { loadDriver }: typeof import("../src/driver") = await import(join(plugin, "src/driver.ts"))
  const driver = await loadDriver()
  assert(driver instanceof Error && driver.code === "driver_unavailable")
  assert(driver.message.includes(`${native}@${pkg.optionalDependencies[native]}`))
  console.log(`PASS 缺少 ${native} 时返回架构和版本`)
}

try {
  if (process.argv[2] === "pack") pack()
  else if (process.argv[2] === "verify") await verify()
  else throw new Error("Usage: bun scripts/macos.ts pack|verify")
} finally {
  rmSync(temp, { recursive: true, force: true })
}
