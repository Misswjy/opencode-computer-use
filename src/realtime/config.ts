import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { RealtimeOptions, RealtimeProviderOptions } from "./types"

type UnknownRecord = Record<string, unknown>

const REALTIME_OPTION_KEYS = [
  "defaultModel", "providers", "baseUrl", "apiKey", "apiKeyEnv", "jsonMode", "timeoutMs",
  "thinking", "reasoningEffort", "decodeFps",
  "headers", "maxTokens", "temperature", "extraBody", "env",
  "modelAdapter", "modelAdapterFactory", "frameSourceFactory",
  "firstFrameTimeoutMs", "verificationFrameTimeoutMs", "verificationSettleMs", "maxConsecutiveFailures",
  "frameDedupe", "frameDiffThreshold", "unchangedWaitMs", "dynamicFps", "minDynamicFps",
]

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pickProvider(settings: unknown): Pick<RealtimeProviderOptions, "baseUrl" | "apiKey"> {
  if (!isRecord(settings)) return {}
  const baseUrl = typeof settings.baseURL === "string" ? settings.baseURL
    : typeof settings.baseUrl === "string" ? settings.baseUrl
    : undefined
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : undefined
  return {
    ...(baseUrl && { baseUrl }),
    ...(apiKey && { apiKey }),
  }
}

function mergeProvider(target: Record<string, RealtimeProviderOptions>, id: string, value: unknown) {
  const picked = pickProvider(value)
  if (!picked.baseUrl && !picked.apiKey) return
  target[id] = { ...(target[id] ?? {}), ...picked }
}

function readConfigDocument(): unknown {
  const candidates: string[] = []
  if (process.env.OPENCODE_CONFIG) candidates.push(process.env.OPENCODE_CONFIG)
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  candidates.push(join(configHome, "opencode", "opencode.json"))
  for (const path of [...new Set(candidates)]) {
    try {
      return JSON.parse(readFileSync(path, "utf8"))
    } catch {
      // 配置文件不存在或不可读时继续尝试其他候选路径。
    }
  }
  return undefined
}

function collectConfigProviders(document: unknown, target: Record<string, RealtimeProviderOptions>) {
  if (!isRecord(document)) return
  for (const section of ["providers", "provider"]) {
    const providers = document[section]
    if (!isRecord(providers)) continue
    for (const [id, provider] of Object.entries(providers)) {
      if (!isRecord(provider)) continue
      mergeProvider(target, id, isRecord(provider.settings) ? provider.settings : provider)
    }
  }
}

function collectListProviders(list: unknown, target: Record<string, RealtimeProviderOptions>) {
  const rows = Array.isArray(list)
    ? list
    : isRecord(list) && Array.isArray(list.data) ? list.data : []
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string") continue
    mergeProvider(target, row.id, row.settings)
  }
}

/**
 * 合并插件选项中的 realtime 配置与 OpenCode provider 的 baseURL/apiKey。
 * 显式插件选项优先；不记录或输出凭证。
 */
export function resolveRealtimeOptions(
  rawOptions: unknown,
  providerList?: unknown,
  configDocument: unknown = readConfigDocument(),
): RealtimeOptions | undefined {
  const options = isRecord(rawOptions) ? rawOptions : {}
  const rawRealtime = isRecord(options.realtime)
    ? options.realtime
    : REALTIME_OPTION_KEYS.some(key => key in options)
      ? options
      : undefined
  const base: UnknownRecord = rawRealtime ? { ...rawRealtime } : {}
  const discovered: Record<string, RealtimeProviderOptions> = {}
  collectConfigProviders(configDocument, discovered)
  collectListProviders(providerList, discovered)

  const explicit = isRecord(base.providers) ? base.providers : undefined
  const providers: Record<string, RealtimeProviderOptions> = { ...discovered }
  if (explicit) {
    for (const [id, value] of Object.entries(explicit)) {
      if (!isRecord(value)) continue
      providers[id] = { ...(providers[id] ?? {}), ...(value as RealtimeProviderOptions) }
    }
  }
  if (Object.keys(providers).length) base.providers = providers
  return Object.keys(base).length ? base as RealtimeOptions : undefined
}
