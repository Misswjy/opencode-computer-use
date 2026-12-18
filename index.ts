import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { Activity } from "./src/activity"
import { createDesktop } from "./src/desktop"
import { loadDriver } from "./src/driver"
import { resolveRealtimeOptions } from "./src/realtime/config"
import type {
  RealtimeHooks,
  RealtimeModelRef,
  RealtimeRunUpdateNotice,
} from "./src/realtime/types"

const computerUseRpc = Rpc.define({
  id: "computer-use",
  methods: {
    runs: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          runs: { type: "array", items: { type: "object", additionalProperties: true } },
        },
        required: ["runs"],
        additionalProperties: false,
      },
    },
    stop: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          runId: { type: "string" },
        },
        required: ["sessionID", "runId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          stopped: { type: "array", items: { type: "string" } },
        },
        required: ["stopped"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          run: { type: "object", additionalProperties: true },
        },
        required: ["sessionID", "run"],
        additionalProperties: false,
      },
    },
  },
})

function modelRef(value: unknown): RealtimeModelRef | undefined {
  if (!value || typeof value !== "object") return
  const model = value as { providerID?: unknown; modelID?: unknown; id?: unknown }
  const providerID = typeof model.providerID === "string" ? model.providerID : undefined
  const modelID = typeof model.modelID === "string"
    ? model.modelID
    : typeof model.id === "string"
      ? model.id
      : undefined
  return providerID && modelID ? { providerID, modelID } : undefined
}

export default Plugin.define({
  id: "computer-use",
  async setup(ctx) {
    const activity = new Activity()
    let providerList: unknown
    try {
      providerList = await ctx.provider.list()
    } catch (error) {
      console.error("[computer-use] 读取 OpenCode provider 配置失败", error)
    }
    const realtime = resolveRealtimeOptions(ctx.options, providerList)
    let emitChanged: ((notice: RealtimeRunUpdateNotice) => void) | undefined
    const realtimeHooks: RealtimeHooks = {
      onRealtimeUpdate(notice) {
        emitChanged?.(notice)
      },
      async resolveModel({ sessionID }) {
        try {
          const session = await ctx.session.get({ sessionID })
          const current = modelRef(session?.model)
          if (current) return current
        } catch (error) {
          console.error("[computer-use] 读取当前会话模型失败", error)
        }
        try {
          const messages = await ctx.session.context({ sessionID })
          for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index] as { type?: string; model?: unknown }
            if (message.type !== "assistant" && message.type !== "model-switched") continue
            const found = modelRef(message.model)
            if (found) return found
          }
        } catch (error) {
          console.error("[computer-use] 从会话历史读取当前模型失败", error)
        }
      },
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
    const registerRpc = () => ctx.rpc.register(computerUseRpc, {
      runs: async (input) => {
        const { sessionID } = input as { sessionID?: string }
        return {
          runs: desktop.realtimeRuns(sessionID) as unknown as Record<string, unknown>[],
        }
      },
      stop: async (input) => {
        const { sessionID, runId } = input as { sessionID: string; runId: string }
        return {
          stopped: (await desktop.realtimeStopRpc(sessionID, runId)).stopped,
        }
      },
    })
    let rpcRegistration: Awaited<ReturnType<typeof registerRpc>> | undefined
    try {
      rpcRegistration = await registerRpc()
      emitChanged = notice => {
        void rpcRegistration?.events.emit("changed", {
          sessionID: notice.sessionID,
          run: { ...notice.record } as unknown as Record<string, unknown>,
        }).catch(error => console.error("[computer-use] 实时运行事件推送失败", error))
      }
      await ctx.tool.transform(desktop.register)
    } catch (error) {
      await rpcRegistration?.dispose().catch(() => {})
      await desktop.dispose()
      throw error
    }

    const hook = await ctx.tool.hook("execute.before", event => activity.before(event))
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
        const sessionID = event.data.sessionID
        await activity.end(sessionID)
        if (event.type === "permission.asked") continue
        const deleted = event.type === "session.deleted"
        if (!deleted && await desktop.hasActiveRealtime(sessionID)) continue
        await desktop.endSession(sessionID, deleted).catch(() => console.error("[computer-use] Driver session cleanup failed"))
      }
    })().catch(error => {
      if (!subscription.signal.aborted) console.error("[computer-use] Session event subscription failed", error)
    })

    return async () => {
      subscription.abort()
      await Promise.allSettled([watching, hook.dispose(), rpcRegistration?.dispose(), desktop.dispose()])
        .finally(() => activity.close())
    }
  },
})
