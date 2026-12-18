const plugin = require("@opencode/plugin")

function payloadRuns(response) {
  if (!response || !response.ok) return undefined
  const body = response.json
  if (Array.isArray(body?.runs)) return body.runs
  if (Array.isArray(body?.data?.runs)) return body.data.runs
  if (Array.isArray(body)) return body
  return undefined
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()
  const bySession = new Map()
  let disposed = false

  function put(sessionID, run) {
    if (!sessionID || !run || typeof run.runId !== "string") return
    const exists = bySession.get(sessionID) || []
    if (run.phase !== "running") {
      const next = exists.filter(item => item.runId !== run.runId)
      if (next.length) bySession.set(sessionID, next)
      else bySession.delete(sessionID)
      return
    }
    const next = exists.filter(item => item.runId !== run.runId)
    next.push(run)
    bySession.set(sessionID, next)
  }

  function replaceAll(runs) {
    bySession.clear()
    for (const run of runs) {
      if (!run || typeof run.sessionID !== "string" || run.phase !== "running") continue
      put(run.sessionID, run)
    }
  }

  function refresh() {
    if (disposed) return
    task.spawn(async () => {
      try {
        const response = await Server.RpcAsync("computer-use", "runs", {})
        if (disposed) return
        const runs = payloadRuns(response)
        if (!runs) return
        replaceAll(runs)
        changed.Fire()
      } catch {
        // The plugin can be disabled or the server may still be starting.
      }
    })
  }

  Server.OnEvent("rpc.computer-use.changed").Connect((event) => {
    const data = event && typeof event === "object" ? event.data : undefined
    if (!data || typeof data.sessionID !== "string" || !data.run) {
      refresh()
      return
    }
    put(data.sessionID, data.run)
    changed.Fire()
  })

  Server.OnEvent("session.deleted").Connect((event) => {
    const sessionID = event && typeof event === "object" ? event.data?.sessionID : undefined
    if (typeof sessionID === "string" && bySession.delete(sessionID)) changed.Fire()
  })

  refresh()

  ctx.AddComposerPill({
    id: "realtime",
    order: 0,
    show(props) {
      changed.Version()
      const sessionID = props.sessionId
      if (!sessionID) return
      const runs = (bySession.get(sessionID) || []).filter(run => run && run.phase === "running")
      if (!runs.length) return
      const primary = runs[0]
      const label = runs.length === 1
        ? `后台实时运行 · ${primary.steps ?? 0} 步`
        : `后台实时运行 ×${runs.length}`
      const rows = runs.slice(0, 5).map((run) => {
        const action = run.lastAction && run.lastAction.action ? ` · ${run.lastAction.action}` : ""
        return {
          id: run.runId,
          label: `停止 ${run.runId}`,
          detail: `${run.steps ?? 0} 步${action}`,
          tone: "danger",
          run: () => {
            task.spawn(async () => {
              try {
                await Server.RpcAsync("computer-use", "stop", { sessionID, runId: run.runId })
                put(sessionID, { ...run, phase: "finished" })
                changed.Fire()
              } catch {
                // The run may have finished between opening the menu and clicking.
              }
            })
          },
        }
      })
      return {
        label,
        title: primary.target && primary.target.appId
          ? `Computer Use 后台实时运行：${primary.target.appId}`
          : "Computer Use 后台实时运行",
        tone: "accent",
        rows,
      }
    },
  })

  ctx.Disposing.Connect(() => {
    disposed = true
  })
})
