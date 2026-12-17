import { Plugin } from "@opencode/plugin"
import { Activity } from "./src/activity"
import { createDesktop } from "./src/desktop"
import { loadDriver } from "./src/driver"
import type { RealtimeOptions } from "./src/realtime/types"

export default Plugin.define({
  id: "computer-use",
  async setup(ctx) {
    const activity = process.platform === "darwin" ? new Activity() : undefined
    const rawOptions = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const realtime = (
      rawOptions.realtime && typeof rawOptions.realtime === "object" ? rawOptions.realtime :
      ["defaultModel", "providers", "baseUrl", "apiKey", "apiKeyEnv", "jsonMode", "timeoutMs"].some(key => key in rawOptions)
        ? rawOptions : undefined
    ) as RealtimeOptions | undefined
    const desktop = createDesktop(ctx.permission, await loadDriver(), undefined, [], activity, undefined, realtime)
    await ctx.tool.transform(desktop.register).catch(async error => {
      await desktop.dispose()
      throw error
    })

    const hook = activity && await ctx.tool.hook("execute.before", event => activity.before(event))
    const subscription = new AbortController()
    const events = ctx.event.subscribe({
      signal: subscription.signal,
      types: [
        "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
        "session.idle", "session.deleted", "permission.asked",
      ],
    })
    const watching = (async () => {
      for await (const event of events) {
        await activity?.end(event.data.sessionID)
        if (event.type === "permission.asked") continue
        await desktop.endSession(event.data.sessionID).catch(() => console.error("[computer-use] Driver session cleanup failed"))
      }
    })().catch(error => {
      if (!subscription.signal.aborted) console.error("[computer-use] Session event subscription failed", error)
    })

    return async () => {
      subscription.abort()
      await Promise.all([watching, hook?.dispose(), desktop.dispose()]).finally(() => activity?.close())
    }
  },
})
