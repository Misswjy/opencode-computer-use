import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DesktopDriver } from "../src/driver"

const supported = ["win32-x64", "darwin-arm64"].includes(`${process.platform}-${process.arch}`)

test.skipIf(process.platform !== "win32" || !supported)("WeChat Unicode batches use paired UTF-16 events and stop at the first failed check", () => {
  const parent = join(tmpdir(), "opencode")
  mkdirSync(parent, { recursive: true })
  const temp = mkdtempSync(join(parent, "unicode-test-"))
  const exe = join(temp, "UnicodeInput.exe")
  const csc = join(process.env.WINDIR!, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
  try {
    execFileSync(csc, [
      "/nologo", "/platform:x64", "/codepage:65001", `/out:${exe}`,
      join(import.meta.dir, "../helper/windows/WeChat.cs"), join(import.meta.dir, "../helper/windows/Unicode.cs"),
      join(import.meta.dir, "desktop/UnicodeInput.cs"),
    ], { windowsHide: true, stdio: "inherit" })
    execFileSync(exe, { windowsHide: true, stdio: "inherit" })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test.skipIf(!supported)("listing the test process leaves no implicit Driver session behind", async () => {
  const { CuaDriver, DriverExecutionMode } = await import("@trycua/cua-driver")
  const client = CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })
  const driver = new DesktopDriver(client)
  const app = { pid: process.pid, name: "test", appId: "test", started: "test" }
  const sessions = async () => JSON.parse(await client.listHostSessionsJson()).sessions
  try {
    expect(client.executionMode()).toBe(DriverExecutionMode.Embedded)
    await driver.windows("test-session", [app], new AbortController().signal)
    expect(await sessions()).toEqual([expect.objectContaining({ implicit: false, session: expect.stringMatching(/^oc-/) })])
    await driver.endSession("test-session")
    expect(await sessions()).toEqual([])
  } finally {
    await driver.shutdown()
  }
})
