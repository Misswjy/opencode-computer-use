import type { JpegFrame } from "../frame-bridge"

export type RealtimeTarget = { appId: string; pid: number; windowId: string }
export type RealtimeModelRef = { providerID: string; modelID: string }

export type RealtimeAction =
  | { thought?: string; action: "click"; x: number; y: number }
  | { thought?: string; action: "click"; elementToken: string }
  | { thought?: string; action: "scroll"; elementToken: string; direction: "up" | "down" | "left" | "right"; by: "page" }
  | { thought?: string; action: "set_value"; elementToken: string; value: string }
  | {
      thought?: string
      action: "scroll"
      x: number
      y: number
      direction: "up" | "down" | "left" | "right"
      by: "line" | "page"
    }
  | { thought?: string; action: "type"; text: string; elementToken?: string; method?: "unicode" }
  | { thought?: string; action: "key"; combo: string; elementToken?: string }
  | { thought?: string; action: "wait"; ms: number }
  | { thought?: string; action: "done"; summary: string }

export type RealtimeActionResult = "confirmed" | "unverifiable" | "refused" | "error"

export type RealtimeActionLogEntry = {
  step: number
  action: string
  result: RealtimeActionResult
  x?: number
  y?: number
  direction?: string
  by?: string
  text?: string
  method?: string
  combo?: string
  elementToken?: string
  ms?: number
  code?: string
  reason?: string
  route?: string
  next?: string
  posted?: number
  verifiedFrameSeq?: number
}

export type RealtimeControlSummary = {
  elementToken?: string
  role?: string
  label?: string
  value?: string
  enabled?: boolean
  actions?: string[]
  depth?: number
}

export type RealtimeObservation = {
  snapshotId: string
  focused?: boolean
  controls: RealtimeControlSummary[]
  truncated?: boolean
}

export type ModelDecisionInput = {
  goal: string
  step: number
  maxSteps: number
  remainingMs: number
  target: RealtimeTarget
  appName?: string
  focused?: boolean
  frame: {
    data?: Buffer
    width: number
    height: number
    seq: number
    capturedAt: string
    mime: "image/jpeg"
    /** 是否检测到画面变化；画面未变化时可省略图片以降低成本。 */
    changed?: boolean
    /** true 表示本次决策未附图片（与上次送模画面重复）。 */
    omitted?: boolean
    /** 归一化画面差异，约 0–1。 */
    diff?: number
  }
  recentActions: RealtimeActionLogEntry[]
  controls: RealtimeControlSummary[]
  feedback?: string
}

/** 模型适配器只返回动作 JSON（字符串或已解析对象），由 actions.ts 统一校验。 */
export interface ModelAdapter {
  decide(input: ModelDecisionInput, signal: AbortSignal): Promise<unknown>
}

export interface RealtimeFrameSource {
  latest(): JpegFrame | undefined
  waitForNext(afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<JpegFrame>
  /** 动态调整解码输出帧率（可选；测试假帧源可不实现）。 */
  setFps?(fps: number): void
  close(): Promise<void>
}

export type RealtimeFrameSourceInput = {
  previewUrl?: string
  signalingUrl?: string
  token?: string
  fps: number
  /** 解码输出帧率上限（默认 60，且不低于 fps），用于动作后的画面反馈。 */
  decodeFps?: number
  maxWidth?: number
  connectTimeoutMs?: number
  signal?: AbortSignal
}

export type RealtimeFrameSourceFactory = (
  input: RealtimeFrameSourceInput,
) => Promise<RealtimeFrameSource>

export type RealtimeActResult = {
  result: RealtimeActionResult
  code?: string
  reason?: string
  route?: string
  effect?: string
  next?: string
  posted?: number
}

export type RealtimeWindowSession = {
  readonly appName?: string
  readonly stream: {
    streamId: string
    previewUrl: string
    signalingUrl: string
    token: string
    width?: number
    height?: number
    coordinateSpace?: unknown
  }
  observe(signal: AbortSignal): Promise<RealtimeObservation>
  act(
    action: Exclude<RealtimeAction, { action: "done" | "wait" }>,
    snapshotId: string,
    frameSize: { width: number; height: number },
    signal: AbortSignal,
  ): Promise<RealtimeActResult>
  verify(signal: AbortSignal): Promise<void>
  close(): Promise<void>
}

export type RealtimeStartCall = {
  sessionID: string
  agent?: string
  messageID: string
  id: string
  signal: AbortSignal
}

export type RealtimeRunInput = {
  target: RealtimeTarget
  goal: string
  model?: RealtimeModelRef
  fps?: number
  maxSteps?: number
  timeoutMs?: number
  stopOn?: "done" | "timeout" | "maxSteps"
  background?: boolean
}

export type RealtimeRunHandle = {
  runId: string
  /** 启动阶段（授权、建流、首帧）完成后 resolve；启动前失败时保持 pending，由 done 返回失败结果。 */
  ready: Promise<void>
  done: Promise<RealtimeRunResult>
}

export type RealtimeRunFinishedNotice = {
  sessionID: string
  runId: string
  target: RealtimeTarget
  background: boolean
  result?: RealtimeRunResult
  error?: { code: string; reason: string }
}

export type RealtimeRunUpdateNotice = {
  sessionID: string
  runId: string
  record: RealtimeStatusRecord
}

export type RealtimeHooks = {
  /** 后台实时运行状态变化（开始、步骤更新、结束）时回调，用于事件推送与 UI 展示。 */
  onRealtimeUpdate?: (notice: RealtimeRunUpdateNotice) => void | Promise<void>
  /** 后台实时运行结束（成功、超时、停止或失败）时回调，用于唤醒原会话。 */
  onRealtimeFinished?: (notice: RealtimeRunFinishedNotice) => void | Promise<void>
  /** 未显式指定 model 时解析当前对话使用的模型。 */
  resolveModel?: (call: RealtimeStartCall) => RealtimeModelRef | undefined | Promise<RealtimeModelRef | undefined>
}

export type RealtimeRunStatus = "done" | "stopped" | "timeout" | "max_steps" | "failed"

export type RealtimeRunResult = {
  runId: string
  status: RealtimeRunStatus
  steps: number
  summary: string
  lastFrameSeq: number
  stopReason: string
  actions: RealtimeActionLogEntry[]
  error?: { code: string; reason: string }
}

export type RealtimeStatusRecord = {
  runId: string
  phase: "running" | "finished"
  status?: RealtimeRunStatus
  steps: number
  target: RealtimeTarget
  lastAction?: RealtimeActionLogEntry
  lastFrameSeq: number
  modelConnected: boolean
  stopReason?: string
  startedAt: string
  updatedAt: string
  finishedAt?: string
  error?: { code: string; reason: string }
}

export type RealtimeProviderOptions = {
  baseUrl?: string
  apiKey?: string
  apiKeyEnv?: string
  /** 透传给接口的 `thinking` 字段；默认不发送，由模型/接口决定是否启用思考。 */
  thinking?: unknown
  /** 透传给接口的 `reasoning_effort` 字段；默认不发送。 */
  reasoningEffort?: string
  headers?: Record<string, string>
  jsonMode?: boolean
  timeoutMs?: number
  maxTokens?: number
  temperature?: number
  extraBody?: Record<string, unknown>
}

export type RealtimeOptions = RealtimeProviderOptions & {
  defaultModel?: RealtimeModelRef
  providers?: Record<string, RealtimeProviderOptions>
  env?: Record<string, string | undefined>
  modelAdapter?: ModelAdapter
  modelAdapterFactory?: (model: RealtimeModelRef) => ModelAdapter
  frameSourceFactory?: RealtimeFrameSourceFactory
  firstFrameTimeoutMs?: number
  verificationFrameTimeoutMs?: number
  maxConsecutiveFailures?: number
  /** 画面去重：未变化帧等待变化，仍无变化则不重复附图片送模。默认 true。 */
  frameDedupe?: boolean
  /** 帧变化阈值（32×32 灰度平均差，约 0–1）。默认 0.01。 */
  frameDiffThreshold?: number
  /** 实时解码输出帧率上限；默认 60（流本身最高 30 fps，实际按收到的新帧解码，不额外抽帧）。 */
  decodeFps?: number
  /** 画面未变化时等待变化帧的最长毫秒数。默认 400。 */
  unchangedWaitMs?: number
  /** 微信输入/点击后等待界面渲染再取核对帧的毫秒数。默认 120。 */
  verificationSettleMs?: number
  /** 按画面变化与模型延迟动态调整送模/解码帧率。默认 true。 */
  dynamicFps?: boolean
  /** 动态降帧下限。默认 0.5 fps。 */
  minDynamicFps?: number
}
