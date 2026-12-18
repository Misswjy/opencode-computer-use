import { DesktopError } from "../errors"
import { isWeChat } from "../helper"
import type {
  ModelAdapter,
  ModelDecisionInput,
  RealtimeModelRef,
  RealtimeOptions,
  RealtimeProviderOptions,
} from "./types"
import { trimControls } from "./actions"

type ResolvedProviderConfig = {
  baseUrl: string
  apiKey?: string
  headers: Record<string, string>
  jsonMode: boolean
  timeoutMs: number
  maxTokens: number
  temperature?: number
  thinking?: unknown
  reasoningEffort?: string
  extraBody?: Record<string, unknown>
}

const KNOWN_PROVIDERS: Record<string, { baseUrl: string; env: string }> = {
  openai: { baseUrl: "https://api.openai.com/v1", env: "OPENAI_API_KEY" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", env: "OPENROUTER_API_KEY" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", env: "DEEPSEEK_API_KEY" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", env: "GROQ_API_KEY" },
  xai: { baseUrl: "https://api.x.ai/v1", env: "XAI_API_KEY" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", env: "MISTRAL_API_KEY" },
}

function envKey(providerID: string) {
  return providerID.toUpperCase().replace(/[^A-Z0-9]/g, "_")
}

function isLocalUrl(url: string) {
  try {
    const host = new URL(url).hostname
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
  } catch {
    return false
  }
}

function hasAuthHeader(headers: Record<string, string>) {
  return Object.keys(headers).some(key => {
    const lower = key.toLowerCase()
    return lower === "authorization" || lower === "x-api-key"
  })
}

export function resolveProviderConfig(providerID: string, options: RealtimeOptions = {}): ResolvedProviderConfig {
  const env = options.env ?? process.env
  const providers = options.providers ?? {}
  const provider: RealtimeProviderOptions =
    providers[providerID] ?? providers[providerID.toLowerCase()] ?? {}
  const known = KNOWN_PROVIDERS[providerID.toLowerCase()] ?? KNOWN_PROVIDERS[providerID]
  const prefix = envKey(providerID)
  const pick = (...values: Array<string | undefined>) => values.find(value => typeof value === "string" && value.length > 0)
  const baseUrl = pick(
    provider.baseUrl,
    options.baseUrl,
    env[`${prefix}_BASE_URL`],
    env[`OPENCODE_REALTIME_${prefix}_BASE_URL`],
    env.OPENCODE_REALTIME_BASE_URL,
    known?.baseUrl,
  )
  if (!baseUrl) {
    throw new DesktopError(
      "model_unavailable",
      `未配置 ${providerID} 的实时模型接口地址。请设置 OPENCODE_REALTIME_BASE_URL 或插件选项 realtime.baseUrl。`,
    )
  }
  const apiKey = pick(
    provider.apiKey,
    provider.apiKeyEnv ? env[provider.apiKeyEnv] : undefined,
    options.apiKey,
    options.apiKeyEnv ? env[options.apiKeyEnv] : undefined,
    env[`${prefix}_API_KEY`],
    env[`OPENCODE_REALTIME_${prefix}_API_KEY`],
    env.OPENCODE_REALTIME_API_KEY,
    known?.env ? env[known.env] : undefined,
  )
  const headers: Record<string, string> = { ...(options.headers ?? {}), ...(provider.headers ?? {}) }
  if (!apiKey && !hasAuthHeader(headers) && !isLocalUrl(baseUrl)) {
    throw new DesktopError(
      "model_unavailable",
      `未配置 ${providerID} 的实时模型凭证。请设置 ${known?.env ?? `${prefix}_API_KEY`} 或 OPENCODE_REALTIME_API_KEY，复用现有 provider 密钥环境变量。`,
    )
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    ...(apiKey && { apiKey }),
    headers,
    jsonMode: provider.jsonMode ?? options.jsonMode ?? true,
    timeoutMs: provider.timeoutMs ?? options.timeoutMs ?? 30_000,
    maxTokens: provider.maxTokens ?? options.maxTokens ?? 2048,
    ...(provider.temperature ?? options.temperature) !== undefined && {
      temperature: provider.temperature ?? options.temperature,
    },
    ...(provider.thinking ?? options.thinking) !== undefined && {
      thinking: provider.thinking ?? options.thinking,
    },
    ...(provider.reasoningEffort ?? options.reasoningEffort) !== undefined && {
      reasoningEffort: provider.reasoningEffort ?? options.reasoningEffort,
    },
    ...(provider.extraBody ?? options.extraBody) && {
      extraBody: provider.extraBody ?? options.extraBody,
    },
  }
}

function systemPrompt(appId: string) {
  const windows = appId.startsWith("win32:")
  const wechat = isWeChat(appId, !windows)
  const actions = windows ? `{"action":"click","elementToken":"UIA 控件令牌"}
{"action":"scroll","elementToken":"可滚动控件令牌","direction":"up|down|left|right","by":"page"}
{"action":"set_value","elementToken":"可赋值控件令牌","value":"新的完整值"}
{"action":"key","combo":"left","elementToken":"UIA 控件令牌"}
Windows 优先用控件令牌点击，Chromium 窗口不能后台点击。按键仅支持控件单键。只在用户明确要求替换整个控件值时使用 set_value。
${wechat ? `{"action":"type","method":"unicode","text":"要输入的文字"}
仅在 window.focused 为 true 且当前画面确认目标和输入光标时，才可在微信前台逐字输入，省略 elementToken。窗口不在前台时停止并请用户置前。` : "不支持插入文本。"}`
    : `{"action":"scroll","x":123,"y":456,"direction":"up|down|left|right","by":"line|page"}
{"action":"type","text":"要输入的文字","elementToken":"编辑控件令牌"}
{"action":"key","combo":"cmd+t","elementToken":"可选控件令牌"}`
  return `你是一个在 ${windows ? "Windows" : "macOS"} 上操作单个桌面窗口的实时 Agent。每一步你会收到窗口最新视频帧和最近动作结果。
你只能输出一个 JSON 对象，不要 Markdown、代码块或额外文字；不要输出 thought、分析过程或未列出的字段。
允许的动作：
{"action":"click","x":123,"y":456}
${actions}
{"thought":"简短理由","action":"wait","ms":500}
{"action":"done","summary":"实际完成情况摘要"}
规则：
- ${wechat ? "除已获授权的微信前台逐字输入外，" : ""}所有动作都是后台操作，不切换窗口或应用。
- x、y 是当前这张视频帧的像素坐标，原点在左上角，必须在 width×height 范围内。
- 只输出上面列出的字段，不要添加未列出的字段。
- 需要控件令牌时只能从 controls 中选择 elementToken；不要编造令牌。
- 每次只做一个动作；界面可能需要时间变化，必要时使用 wait（毫秒，最多 2000）。
- 不要自动重放效果未知的动作，先观察最新画面再决定。
- 如果 frame.omitted 为 true，表示画面自上次送模后没有变化且本次未重复附图片；需要新画面时输出 wait，不要凭空猜测新坐标。
${wechat ? `- 微信自绘输入框使用 type 和 "method":"unicode"${windows ? "" : "，传最新控件树中的 AXWindow elementToken"}。先核对光标和已有草稿，单批最多 16 个 UTF-16 单元，不含控制字符或换行；超过 16 字时可分段追加输入，发送前核对完整草稿。
- posted 只表示投递数量，unverifiable 时不要重复输入。必须用输入后的画面核对聊天对象和完整草稿。若画面中草稿已是目标文字，只按一次 return；若新增的己方消息气泡已经出现，说明已发送，等待对方回复，绝不再输入、删除、清空或重发。禁止用 cmd+a、delete 反复重来。仅当 goal 明确要求发送且全部相符时，另行${windows ? "点击一次画面中的发送按钮" : '使用 key 动作 combo:"return"'}，再核对新增的己方消息气泡。` : ""}
- 不要执行与目标无关的动作；除非 goal 明确要求，否则不要发送消息或提交不可逆操作。
- 任务完成或无法继续时输出 done 并在 summary 说明实际结果。`
}

function userPrompt(input: ModelDecisionInput) {
  const payload = {
    goal: input.goal,
    step: input.step + 1,
    maxSteps: input.maxSteps,
    remainingMs: input.remainingMs,
    window: { target: input.target, focused: input.focused, ...(input.appName && { appName: input.appName }) },
    frame: {
      width: input.frame.width,
      height: input.frame.height,
      seq: input.frame.seq,
      capturedAt: input.frame.capturedAt,
      bytes: input.frame.data?.length ?? 0,
      ...(input.frame.changed !== undefined && { changed: input.frame.changed }),
      ...(input.frame.omitted && { omitted: true }),
      ...(input.frame.diff !== undefined && { diff: input.frame.diff }),
    },
    recentActions: input.recentActions.slice(-8),
    controls: trimControls(input.controls),
    ...(input.feedback && { feedback: input.feedback }),
  }
  const includesImage = !input.frame.omitted && input.frame.data !== undefined
  const textNotice = includesImage
    ? `当前最新画面是一张 ${input.frame.width}×${input.frame.height} JPEG 视频帧（帧序号 ${input.frame.seq}）。请基于这张图输出下一步 JSON 动作。`
    : `当前画面自上次送模后未检测到明显变化，本次未重复附上图片（帧序号 ${input.frame.seq}，${input.frame.width}×${input.frame.height}）。请结合最近动作结果决定 wait、done 或其他动作，不要凭空猜测新坐标。`
  return `${textNotice}\n${JSON.stringify(payload)}`
}

export class OpenAICompatibleModelAdapter implements ModelAdapter {
  constructor(
    private readonly model: RealtimeModelRef,
    private readonly config: ResolvedProviderConfig,
  ) {}

  async decide(input: ModelDecisionInput, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new DesktopError("cancelled", "实时模型请求已取消。")
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const combined = AbortSignal.any([signal, timeout])
    const prompt = userPrompt(input)
    const userContent = !input.frame.omitted && input.frame.data
      ? [
          { type: "text", text: prompt },
          {
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${input.frame.data.toString("base64")}` },
          },
        ]
      : prompt
    const body = {
      model: this.model.modelID,
      messages: [
        { role: "system", content: systemPrompt(input.target.appId) },
        { role: "user", content: userContent },
      ],
      ...(this.config.jsonMode && { response_format: { type: "json_object" } }),
      ...(this.config.maxTokens > 0 && { max_tokens: this.config.maxTokens }),
      ...(this.config.temperature !== undefined && { temperature: this.config.temperature }),
      ...(this.config.reasoningEffort !== undefined && { reasoning_effort: this.config.reasoningEffort }),
      ...(this.config.thinking !== undefined && { thinking: this.config.thinking }),
      ...(this.config.extraBody ?? {}),
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.config.apiKey && { authorization: `Bearer ${this.config.apiKey}` }),
      ...this.config.headers,
    }
    let response: Response
    try {
      response = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: combined,
      })
    } catch (error) {
      if (signal.aborted) throw new DesktopError("cancelled", "实时模型请求已取消。")
      if (timeout.aborted || (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError")
        throw new DesktopError("model_timeout", "实时模型请求超时。")
      throw new DesktopError(
        "model_error",
        `实时模型请求失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new DesktopError(
        "model_error",
        `实时模型返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 300)}` : ""}`,
      )
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new DesktopError("model_error", "实时模型响应不是有效 JSON。")
    }
    const message = (data as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message
    const content = message?.content
    if (typeof content === "string") return content
    if (Array.isArray(content)) {
      const text = content.map(part => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text
        return ""
      }).join("")
      if (text) return text
    }
    throw new DesktopError("model_error", "实时模型响应缺少动作内容。")
  }
}

export function resolveModelAdapter(model: RealtimeModelRef, options: RealtimeOptions = {}): ModelAdapter {
  if (!model.providerID || !model.modelID)
    throw new DesktopError("invalid_arguments", "model 需要 providerID 和 modelID。")
  if (options.modelAdapter) return options.modelAdapter
  if (options.modelAdapterFactory) return options.modelAdapterFactory(model)
  return new OpenAICompatibleModelAdapter(model, resolveProviderConfig(model.providerID, options))
}
