import { expect, test } from "bun:test"
import { DesktopDriver } from "../src/driver"

const supported = ["win32-x64", "darwin-arm64"].includes(`${process.platform}-${process.arch}`)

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
