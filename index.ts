import { Plugin } from "@opencode/plugin"
import { Activity } from "./src/activity"
import { createDesktop } from "./src/desktop"
import { loadDriver } from "./src/driver"
import { resolveRealtimeOptions } from "./src/realtime/config"
import type { RealtimeHooks } from "./src/realtime/types"

export default Plugin.define({
  id: "computer-use",
  async setup(ctx) {
    const activity = process.platform === "darwin" ? new Activity() : undefined
    let providerList: unknown
    try {
      providerList = await ctx.provider.list()
    } catch (error) {
      console.error("[computer-use] 读取 OpenCode provider 配置失败", error)
    }
    const realtime = resolveRealtimeOptions(ctx.options, providerList)
    const realtimeHooks: RealtimeHooks = {
      async onRealtimeFinished(notice) {
        if (!notice.background) return
        const result = notice.result
        const lines = [
          `[computer-use] 后台实时运行 ${notice.runId} 已结束。`,
          `target: ${notice.target.appId} pid=${notice.target.pid} windowId=${notice.target.windowId}`,
          ...(result
            ? [
                `status: ${result.status}`,
                `stopReason: ${result.stopReason}`,
                `steps: ${result.steps}`,
                `lastFrameSeq: ${result.lastFrameSeq}`,
                `summary: ${result.summary || "（空）"}`,
                ...(result.error ? [`error: ${result.error.code}: ${result.error.reason}`] : []),
              ]
            : [`error: ${notice.error?.code ?? "realtime_error"}: ${notice.error?.reason ?? ""}`]),
          `如需查看完整动作日志可调用 desktop_realtime_status({ runId: "${notice.runId}" })；如任务要求根据结果继续操作或回复，请继续。`,
        ]
        try {
          await ctx.session.synthetic({
            sessionID: notice.sessionID,
            text: lines.join("\n"),
            description: "后台实时运行完成",
            delivery: "queue",
            resume: true,
          })
        } catch (error) {
          console.error("[computer-use] 后台实时运行结果唤醒失败", error)
        }
      },
    }
    const desktop = createDesktop(
      ctx.permission, await loadDriver(), undefined, [], activity, undefined, realtime, realtimeHooks,
    )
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
        if (event.type === "permission.asked") continue
        const sessionID = event.data.sessionID
        const deleted = event.type === "session.deleted"
        if (!deleted && await desktop.hasActiveRealtime(sessionID)) continue
        await activity?.end(sessionID)
        await desktop.endSession(sessionID, deleted).catch(() => console.error("[computer-use] Driver session cleanup failed"))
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
