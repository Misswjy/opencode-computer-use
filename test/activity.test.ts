import { expect, test } from "bun:test"
import { Activity } from "../src/activity"

test("glow follows active sessions, survives execute and drains the last in-flight action", async () => {
  const commands: string[] = []
  const activity = new Activity(() => ({
    async send(command) { commands.push(command) },
    close() { commands.push("close") },
  }))
  await activity.begin("A", "background")
  await activity.pointer(100.4, 200.6, "click")
  await activity.finish()
  await activity.before({ sessionID: "A", tool: "execute" })
  await activity.before({ sessionID: "A", tool: "desktop_click" })
  expect(commands).toEqual(["background", "pointer 100 201 click"])
  await activity.begin("B", "foreground")
  await activity.end("B")
  expect(commands.at(-1)).toBe("foreground")
  await activity.finish()
  expect(commands.at(-1)).toBe("background")
  await activity.begin("A", "foreground")
  await activity.hideForCapture()
  await activity.finish()
  await activity.before({ sessionID: "A", tool: "shell" })
  activity.close()
  expect(commands).toEqual([
    "background", "pointer 100 201 click", "foreground", "background", "foreground", "hide", "foreground", "off", "close",
  ])
})
