import { randomUUID } from "node:crypto"
import type { JpegFrame } from "../frame-bridge"
import { DesktopError } from "../errors"
import { isWeChat } from "../helper"
import {
  actionLogEntry, InvalidRealtimeAction, parseRealtimeAction, trimControls, validateRealtimeAction,
} from "./actions"
import {
  AdaptiveFrameRate, compareFrameSignatures, fingerprintFrame, type FrameSignature,
} from "./dedupe"
import { createRealtimeFrameSource } from "./frames"
import { resolveModelAdapter } from "./model"
import type {
  ModelAdapter,
  RealtimeActResult,
  RealtimeAction,
  RealtimeActionResult,
  RealtimeActionLogEntry,
  RealtimeFrameSource,
  RealtimeFrameSourceFactory,
  RealtimeHooks,
  RealtimeModelRef,
  RealtimeOptions,
  RealtimeRunHandle,
  RealtimeRunInput,
  RealtimeRunResult,
  RealtimeRunStatus,
  RealtimeStartCall,
  RealtimeStatusRecord,
  RealtimeTarget,
  RealtimeWindowSession,
} from "./types"

type StopKind = "cancelled" | "stopped" | "timeout"

type RunEntry = {
  sessionID: string
  target: RealtimeTarget
  record: RealtimeStatusRecord
  finished: boolean
  stop: (kind: StopKind, message?: string) => void
  done: Promise<RealtimeRunResult>
  resolveDone: (result: RealtimeRunResult) => void
}

export class RealtimeRunStore {
  private readonly runs = new Map<string, RunEntry>()

  add(entry: RunEntry) {
    this.runs.set(entry.record.runId, entry)
  }

  get(sessionID: string, runId: string): RealtimeStatusRecord {
    const entry = this.runs.get(runId)
    if (!entry || entry.sessionID !== sessionID)
      throw new DesktopError("run_not_found", "找不到该实时运行，可能已结束或不属于当前会话。")
    return { ...entry.record }
  }

  list(sessionID: string): RealtimeStatusRecord[] {
    return [...this.runs.values()]
      .filter(entry => entry.sessionID === sessionID)
      .map(entry => ({ ...entry.record }))
  }

  active(sessionID: string) {
    return [...this.runs.values()].filter(entry => entry.sessionID === sessionID && !entry.finished)
  }

  activeById(sessionID: string, runId: string) {
    const entry = this.runs.get(runId)
    if (!entry || entry.sessionID !== sessionID) return []
    return entry.finished ? [] : [entry]
  }

  allActive() {
    return [...this.runs.values()].filter(entry => !entry.finished)
  }

  prune(sessionID: string) {
    const records = [...this.runs.values()].filter(entry => entry.sessionID === sessionID)
    if (records.length <= 20) return
    const removable = records.filter(entry => entry.finished).slice(0, records.length - 20)
    for (const entry of removable) this.runs.delete(entry.record.runId)
  }
}

export type RealtimeRuntimeDependencies = {
  bridge: (
    call: RealtimeStartCall,
    target: RealtimeTarget,
    runId: string,
    signal: AbortSignal,
  ) => Promise<RealtimeWindowSession>
  options?: RealtimeOptions
  store?: RealtimeRunStore
  hooks?: RealtimeHooks
}

function nowIso() {
  return new Date().toISOString()
}

function parseErrorCode(error: unknown) {
  if (error instanceof DesktopError) return { code: error.code, reason: error.message }
  if (error instanceof Error) return { code: "realtime_error", reason: error.message }
  return { code: "realtime_error", reason: String(error) }
}

function waitDelay(ms: number, signal: AbortSignal) {
  if (ms <= 0) return Promise.resolve()
  if (signal.aborted) return Promise.reject(new DesktopError("cancelled", "实时操作已取消。"))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DesktopError("cancelled", "实时操作已取消。"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** 单次工具调用内的实时观察—决策—操作—验证循环与运行状态管理。 */
export class RealtimeRuntime {
  readonly store: RealtimeRunStore
  private readonly options: RealtimeOptions

  constructor(private readonly deps: RealtimeRuntimeDependencies) {
    this.options = deps.options ?? {}
    this.store = deps.store ?? new RealtimeRunStore()
  }

  status(sessionID: string, runId?: string) {
    if (runId) return { run: this.store.get(sessionID, runId) }
    return { runs: this.store.list(sessionID) }
  }

  /** 当前活跃运行记录；省略 sessionID 时返回所有会话的活跃运行。 */
  active(sessionID?: string) {
    const entries = sessionID ? this.store.active(sessionID) : this.store.allActive()
    return entries.map(entry => ({ ...entry.record }))
  }

  async stop(sessionID: string, runId?: string) {
    let entries: RunEntry[]
    if (runId) {
      this.store.get(sessionID, runId)
      entries = this.store.activeById(sessionID, runId)
    } else {
      entries = this.store.active(sessionID)
    }
    for (const entry of entries) entry.stop("stopped", "收到 realtime_stop 停止请求。")
    const results = await Promise.all(entries.map(entry => entry.done))
    return {
      stopped: entries.map(entry => entry.record.runId),
      runs: results,
    }
  }

  async stopSession(sessionID: string) {
    const entries = this.store.active(sessionID)
    for (const entry of entries) entry.stop("stopped", "会话已结束或已删除。")
    await Promise.all(entries.map(entry => entry.done))
  }

  async dispose() {
    const entries = this.store.allActive()
    for (const entry of entries) entry.stop("stopped", "插件已卸载。")
    await Promise.all(entries.map(entry => entry.done))
  }

  start(call: RealtimeStartCall, input: RealtimeRunInput): RealtimeRunHandle {
    const runId = `run-${randomUUID()}`
    const ready = Promise.withResolvers<void>()
    const done = this.executeRun(runId, call, input, () => ready.resolve())
    return { runId, ready: ready.promise, done }
  }

  async run(call: RealtimeStartCall, input: RealtimeRunInput): Promise<RealtimeRunResult> {
    return await this.start(call, input).done
  }

  private async executeRun(
    runId: string, call: RealtimeStartCall, input: RealtimeRunInput, onReady: () => void,
  ): Promise<RealtimeRunResult> {
    const startedAtMs = Date.now()
    const startedAt = nowIso()
    const timeoutMs = input.timeoutMs ?? 120_000
    const maxSteps = input.maxSteps ?? 30
    const fps = input.fps ?? 5
    const maxConsecutiveFailures = this.options.maxConsecutiveFailures ?? 2
    const verificationTimeoutMs = this.options.verificationFrameTimeoutMs ?? 2000
    const verificationSettleMs = this.options.verificationSettleMs ?? 120
    const firstFrameTimeoutMs = this.options.firstFrameTimeoutMs ?? 15_000
    const dedupeEnabled = this.options.frameDedupe !== false
    const frameDiffThreshold = this.options.frameDiffThreshold ?? 0.01
    const unchangedWaitMs = this.options.unchangedWaitMs ?? 400
    const dynamicFps = this.options.dynamicFps !== false
    const adaptive = new AdaptiveFrameRate(fps, this.options.minDynamicFps)
    let lastDecisionAt = 0
    let lastSentSignature: FrameSignature | undefined
    let signedSeq = -1
    let currentSignature: FrameSignature | undefined
    const signatureFor = async (frame: JpegFrame) => {
      if (currentSignature && signedSeq === frame.seq) return currentSignature
      currentSignature = await fingerprintFrame(frame)
      signedSeq = frame.seq
      return currentSignature
    }
    const controller = new AbortController()
    let stopKind: StopKind | undefined
    const actions: RealtimeActionLogEntry[] = []
    const recentUnicodeInputs: Array<{ step: number; text: string }> = []
    let steps = 0
    let lastFrameSeq = 0
    let summary = ""
    let errorInfo: { code: string; reason: string } | undefined

    const record: RealtimeStatusRecord = {
      runId,
      phase: "running",
      steps: 0,
      target: input.target,
      lastFrameSeq: 0,
      modelConnected: false,
      startedAt,
      updatedAt: startedAt,
    }

    let resolveDone!: (result: RealtimeRunResult) => void
    const done = new Promise<RealtimeRunResult>(resolve => { resolveDone = resolve })
    const requestStop = (kind: StopKind, message?: string) => {
      if (controller.signal.aborted) return
      stopKind = kind
      controller.abort(new DesktopError(kind, message ?? kind))
    }
    const entry: RunEntry = {
      sessionID: call.sessionID,
      target: input.target,
      record,
      finished: false,
      stop: (kind, message) => requestStop(kind, message),
      done,
      resolveDone: result => resolveDone(result),
    }
    this.store.add(entry)

    const touch = () => { record.updatedAt = nowIso() }
    const notifyUpdate = () => {
      const hook = this.deps.hooks?.onRealtimeUpdate
      if (!hook) return
      try {
        const pending = hook({ sessionID: call.sessionID, runId, record: { ...record } })
        if (pending && typeof pending.then === "function")
          pending.catch(error => console.error("[computer-use] 实时运行状态回调失败", error))
      } catch (error) {
        console.error("[computer-use] 实时运行状态回调失败", error)
      }
    }
    const setRecord = (patch: Partial<RealtimeStatusRecord>) => {
      Object.assign(record, patch)
      touch()
      if (patch.steps !== undefined || patch.lastAction !== undefined || patch.phase !== undefined ||
          patch.status !== undefined || patch.stopReason !== undefined || patch.error !== undefined ||
          patch.modelConnected !== undefined) notifyUpdate()
    }

    const onCancel = () => requestStop("cancelled", "实时操作已取消。")
    if (call.signal.aborted) onCancel()
    else call.signal.addEventListener("abort", onCancel, { once: true })
    const timeoutTimer = setTimeout(() => requestStop("timeout", "实时运行超时。"), Math.max(1, timeoutMs))

    const buildResult = (
      status: RealtimeRunStatus,
      stopReason: string,
      finalSummary = summary,
    ): RealtimeRunResult => ({
      runId,
      status,
      steps,
      summary: finalSummary,
      lastFrameSeq,
      stopReason,
      actions: actions.map(action => ({ ...action })),
      ...(errorInfo && { error: { ...errorInfo } }),
    })

    let result: RealtimeRunResult
    let session: RealtimeWindowSession | undefined
    let frames: RealtimeFrameSource | undefined
    try {
      let finalStatus: RealtimeRunStatus = "failed"
      let finalReason = "failed"

      try {
        const model: RealtimeModelRef | undefined = input.model ?? this.options.defaultModel
        if (!model)
          throw new DesktopError("invalid_arguments", "需要提供 model，或配置 realtime.defaultModel。")
        const adapter: ModelAdapter = resolveModelAdapter(model, this.options)

        session = await this.deps.bridge(call, input.target, runId, controller.signal)
        const frameFactory: RealtimeFrameSourceFactory =
          this.options.frameSourceFactory ?? createRealtimeFrameSource
        frames = await frameFactory({
          previewUrl: session.stream.previewUrl,
          signalingUrl: session.stream.signalingUrl,
          token: session.stream.token,
          fps: adaptive.fps,
          ...(this.options.decodeFps !== undefined && { decodeFps: this.options.decodeFps }),
          signal: controller.signal,
        })

        let currentFrame!: JpegFrame
        try {
          currentFrame = await frames.waitForNext(0, firstFrameTimeoutMs, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) throw error
          if (error instanceof DesktopError && error.code === "frame_timeout")
            throw new DesktopError("stream_failed", "等待首帧超时，实时视频流未产生可用画面。")
          throw error
        }
        lastFrameSeq = currentFrame.seq
        setRecord({ lastFrameSeq })
        onReady()
        notifyUpdate()

        let consecutiveFailures = 0
        for (;;) {
          if (controller.signal.aborted) throw new DesktopError(stopKind ?? "cancelled", "实时运行已停止。")
          if (steps >= maxSteps) {
            finalStatus = "max_steps"
            finalReason = "maxSteps"
            break
          }
          if (dynamicFps) await waitDelay(adaptive.remainingDelay(lastDecisionAt), controller.signal)
          const latest = frames.latest() ?? currentFrame
          if (latest.seq > currentFrame.seq) currentFrame = latest
          lastFrameSeq = Math.max(lastFrameSeq, currentFrame.seq)
          setRecord({ lastFrameSeq, steps })

          let frameChanged = true
          let omitFrame = false
          let frameDiff = 0
          if (dedupeEnabled) {
            const signature = await signatureFor(currentFrame)
            if (lastSentSignature) {
              let comparison = compareFrameSignatures(lastSentSignature, signature, frameDiffThreshold)
              frameDiff = comparison.diff
              if (!comparison.changed) {
                const deadline = Date.now() + Math.max(0, unchangedWaitMs)
                for (;;) {
                  const remaining = deadline - Date.now()
                  if (remaining <= 0) break
                  if (controller.signal.aborted)
                    throw new DesktopError(stopKind ?? "cancelled", "实时运行已停止。")
                  let nextFrame: JpegFrame
                  try {
                    nextFrame = await frames.waitForNext(currentFrame.seq, remaining, controller.signal)
                  } catch (error) {
                    if (controller.signal.aborted) throw error
                    if (error instanceof DesktopError && error.code === "frame_timeout") break
                    throw error
                  }
                  currentFrame = nextFrame
                  lastFrameSeq = Math.max(lastFrameSeq, nextFrame.seq)
                  setRecord({ lastFrameSeq })
                  comparison = compareFrameSignatures(
                    lastSentSignature, await signatureFor(currentFrame), frameDiffThreshold,
                  )
                  frameDiff = comparison.diff
                  if (comparison.changed) break
                }
                if (comparison.changed) frameChanged = true
                else {
                  frameChanged = false
                  omitFrame = true
                }
              }
            }
            if (!omitFrame) lastSentSignature = await signatureFor(currentFrame)
          }

          const observation = await session.observe(controller.signal)
          let action: RealtimeAction | undefined
          let feedback: string | undefined
          for (let attempt = 0; attempt < 2; attempt++) {
            const decisionInput = {
              goal: input.goal,
              step: steps,
              maxSteps,
              remainingMs: Math.max(0, startedAtMs + timeoutMs - Date.now()),
              target: input.target,
              ...(session.appName && { appName: session.appName }),
              focused: observation.focused,
              frame: {
                ...(!omitFrame && { data: currentFrame.data }),
                width: currentFrame.width,
                height: currentFrame.height,
                seq: currentFrame.seq,
                capturedAt: currentFrame.capturedAt,
                mime: "image/jpeg" as const,
                ...(dedupeEnabled && {
                  changed: frameChanged,
                  diff: frameDiff,
                  ...(omitFrame && { omitted: true }),
                }),
              },
              recentActions: actions.slice(-8).map(item => ({ ...item })),
              controls: trimControls(observation.controls),
              ...(feedback && { feedback }),
            }
            let raw: unknown
            const decisionStartedAt = Date.now()
            lastDecisionAt = decisionStartedAt
            try {
              raw = await adapter.decide(decisionInput, controller.signal)
              setRecord({ modelConnected: true })
              if (dynamicFps) {
                adaptive.observe(frameChanged && !omitFrame, Date.now() - decisionStartedAt)
              }
            } catch (error) {
              if (controller.signal.aborted) throw error
              setRecord({ modelConnected: false })
              throw error instanceof DesktopError
                ? error
                : new DesktopError("model_error", `实时模型决策失败：${error instanceof Error ? error.message : String(error)}`)
            }
            try {
              const parsed = parseRealtimeAction(raw, { width: currentFrame.width, height: currentFrame.height })
              validateRealtimeAction(parsed, input.target)
              action = parsed
              break
            } catch (error) {
              if (!(error instanceof InvalidRealtimeAction)) throw error
              if (attempt === 0) {
                feedback = `上一次输出非法：${error.message}。请只输出一个符合规则且不含未知字段的 JSON 对象。`
                continue
              }
              finalStatus = "failed"
              finalReason = "invalid_action"
              errorInfo = { code: "invalid_action", reason: error.message }
              summary = error.message
            }
          }
          if (!action) break

          if (action.action === "done") {
            finalStatus = "done"
            finalReason = "done"
            summary = action.summary
            break
          }

          if (action.action === "wait") {
            steps++
            const before = currentFrame.seq
            try {
              const next = await frames.waitForNext(before, action.ms, controller.signal)
              currentFrame = next
              lastFrameSeq = Math.max(lastFrameSeq, next.seq)
            } catch (error) {
              if (controller.signal.aborted) throw error
              if (!(error instanceof DesktopError && error.code === "frame_timeout")) throw error
              const fallback = frames.latest()
              if (fallback) {
                currentFrame = fallback
                lastFrameSeq = Math.max(lastFrameSeq, fallback.seq)
              }
            }
            const log = actionLogEntry(action, steps, { result: "confirmed" })
            actions.push(log)
            setRecord({ steps, lastFrameSeq, lastAction: { ...log } })
            consecutiveFailures = 0
            if (steps >= maxSteps) {
              finalStatus = "max_steps"
              finalReason = "maxSteps"
              break
            }
            continue
          }

          const stepNumber = steps + 1
          const unicodeText = action.action === "type" && action.method === "unicode" ? action.text : undefined
          const unicode = unicodeText !== undefined
          const macTarget = !input.target.appId.startsWith("win32:")
          const wechatTarget = isWeChat(input.target.appId, macTarget)
          let guard: RealtimeActResult | undefined
          if (unicodeText !== undefined) {
            const normalized = unicodeText.trim()
            const prior = recentUnicodeInputs.find(item => item.text === normalized && stepNumber - item.step <= 4)
            if (prior) guard = {
              result: "refused", code: "duplicate_input",
              reason: "相同文字刚输入过，请核对最新画面中的草稿或已发送气泡；不要重复输入、删除或重来。",
            }
          }
          if (!guard && action.action === "key" && wechatTarget) {
            const combo = action.combo.toLowerCase().replace(/\s+/g, "")
            const destructive = combo === "delete" || combo === "backspace" || combo === "cmd+a" ||
              combo === "ctrl+a" || combo === "cmd+delete"
            if (destructive) {
              const prior = actions.slice(-3).find(entry =>
                entry.action === "key" && typeof entry.combo === "string" &&
                entry.combo.toLowerCase().replace(/\s+/g, "") === combo &&
                entry.result !== "refused" && entry.result !== "error")
              if (prior) guard = {
                result: "refused", code: "duplicate_edit_key",
                reason: `按键 ${action.combo} 最近已执行过，请不要反复删除或清空；先观察最新画面再决定。`,
              }
            }
          }
          let actResult: {
            result: RealtimeActionResult; code?: string; reason?: string; route?: string; next?: string; posted?: number
          }
          if (guard) {
            actResult = guard
          } else {
            try {
              actResult = await session.act(
                action,
                observation.snapshotId,
                { width: currentFrame.width, height: currentFrame.height },
                controller.signal,
              )
            } catch (error) {
              if (controller.signal.aborted || (error instanceof DesktopError &&
                  ["cancelled", "stream_unavailable", "target_changed", "window_not_visible", "sensitive_app"].includes(error.code)))
                throw error
              const details = parseErrorCode(error)
              actResult = {
                result: ["driver_error", "helper_failed", "model_error"].includes(details.code) ? "error" : "refused",
                code: details.code,
                reason: details.reason,
              }
            }
          }
          if (unicodeText !== undefined && !guard && actResult.result !== "refused" && actResult.result !== "error")
            recentUnicodeInputs.push({ step: stepNumber, text: unicodeText.trim() })
          const log = actionLogEntry(action, stepNumber, actResult)
          actions.push(log)
          steps = stepNumber
          setRecord({ steps, lastAction: { ...log } })
          if (!guard && unicode && (actResult.code || actResult.result === "refused" || actResult.result === "error"))
            throw new DesktopError(actResult.code ?? "helper_failed", actResult.reason ?? "微信逐字输入中断，请核对草稿。")
          if (actResult.result === "refused" || actResult.result === "error") {
            if (!guard) consecutiveFailures++
          } else consecutiveFailures = 0

          // A caret or a short draft can disappear in the 32×32 dedupe thumbnail.
          // Those paths wait for the next frame immediately; other actions let the next
          // iteration observe the latest live frame and wait only for visible change.
          const returns = action.action === "key" && action.combo.toLowerCase() === "return"
          const checkDraft = !guard && (unicode || (wechatTarget && (action.action === "click" || returns)))
          if (checkDraft) lastSentSignature = undefined
          let verifiedSeq = currentFrame.seq
          if (checkDraft) {
            if (verificationSettleMs > 0) await waitDelay(verificationSettleMs, controller.signal)
            const after = frames.latest()?.seq ?? currentFrame.seq
            const next = await frames.waitForNext(after, verificationTimeoutMs, controller.signal)
            currentFrame = next
            verifiedSeq = next.seq
          }
          log.verifiedFrameSeq = verifiedSeq
          lastFrameSeq = Math.max(lastFrameSeq, verifiedSeq)
          setRecord({ lastFrameSeq })

          if (consecutiveFailures >= maxConsecutiveFailures) {
            finalStatus = "failed"
            finalReason = "consecutive_failures"
            errorInfo = {
              code: "consecutive_failures",
              reason: `连续 ${consecutiveFailures} 次动作失败，已停止实时运行。`,
            }
            summary = errorInfo.reason
            break
          }
          if (steps >= maxSteps) {
            finalStatus = "max_steps"
            finalReason = "maxSteps"
            break
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          finalStatus = stopKind === "timeout" ? "timeout" : "stopped"
          finalReason = stopKind === "timeout" ? "timeout" : stopKind === "stopped" ? "stopped" : "cancelled"
        } else if (error instanceof DesktopError) {
          finalStatus = "failed"
          finalReason = error.code
          errorInfo = { code: error.code, reason: error.message }
          summary = error.message
        } else {
          // 权限拒绝等非 DesktopError 保持原样抛给调用方，不被吞成模型错误。
          throw error
        }
      }

      result = buildResult(finalStatus, finalReason)
    } catch (error) {
      result = buildResult("failed", "error", "")
      result.error = parseErrorCode(error)
      record.phase = "finished"
      record.status = "failed"
      record.stopReason = "error"
      record.error = result.error
      record.finishedAt = nowIso()
      touch()
      notifyUpdate()
      entry.finished = true
      entry.resolveDone(result)
      this.store.prune(call.sessionID)
      clearTimeout(timeoutTimer)
      call.signal.removeEventListener("abort", onCancel)
      await frames?.close().catch(() => {})
      await session?.close().catch(() => {})
      throw error
    } finally {
      clearTimeout(timeoutTimer)
      call.signal.removeEventListener("abort", onCancel)
      await frames?.close().catch(() => {})
      await session?.close().catch(() => {})
    }

    record.phase = "finished"
    record.status = result.status
    record.stopReason = result.stopReason
    record.steps = result.steps
    record.lastFrameSeq = result.lastFrameSeq
    if (result.error) record.error = result.error
    record.finishedAt = nowIso()
    touch()
    notifyUpdate()
    entry.finished = true
    entry.resolveDone(result)
    this.store.prune(call.sessionID)
    return result
  }
}
