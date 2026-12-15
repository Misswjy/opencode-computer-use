import { Plugin } from "@opencode/plugin"
import { createDesktop } from "./src/desktop"
import { loadDriver } from "./src/driver"

export default Plugin.define({
  id: "computer-use",
  async setup(ctx) {
    const desktop = createDesktop(ctx.permission, await loadDriver())
    await ctx.tool.transform(desktop.register).catch(async error => {
      await desktop.dispose()
      throw error
    })

    const subscription = new AbortController()
    const events = ctx.event.subscribe({
      signal: subscription.signal,
      types: [
        "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
        "session.idle", "session.deleted",
      ],
    })
    const watching = (async () => {
      for await (const event of events) {
        await desktop.endSession(event.data.sessionID).catch(() => console.error("[computer-use] Driver session cleanup failed"))
      }
    })().catch(error => {
      if (!subscription.signal.aborted) console.error("[computer-use] Session event subscription failed", error)
    })

    return async () => {
      subscription.abort()
      await Promise.all([watching, desktop.dispose()])
    }
  },
})
