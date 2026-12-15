import type { Plugin } from "@opencode/plugin"
import type { ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { DesktopDriver } from "./driver"
import { checkCancelled, DesktopError } from "./errors"
import { helper, isSensitive } from "./helper"

const pid = z.int().positive().max(0x7fffffff)
const name = z.string().trim().min(1).regex(/^[^\0]+$/)
const windowsInput = z.strictObject({
  app: z.union([name, pid]).describe("运行中的应用名称、appId 或 PID。"),
})
const windowInput = z.strictObject({
  target: z.strictObject({
    appId: name,
    pid,
    windowId: z.string().regex(/^[1-9]\d{0,19}$/).refine(id => id.length < 20 || id <= "18446744073709551615"),
  }).describe("从 desktop_windows 返回值选定的窗口，windowId 为十进制字符串。"),
  includeTree: z.boolean().optional().describe("读取 AX / UIA 控件树，默认 true。"),
  includeScreenshot: z.boolean().optional().describe("同时返回单窗口截图，默认 false。"),
  query: name.optional().describe("按文本筛选控件，可用 | 分隔多个关键词。"),
  maxDepth: z.int().min(1).max(25).optional(),
  maxElements: z.int().min(1).max(300).optional().describe("最多返回的节点数，默认 120。"),
}).refine(input => input.includeTree !== false || input.includeScreenshot === true, "控件树和截图不能同时关闭。")

export type WindowRequest = z.infer<typeof windowInput>
export type Target = WindowRequest["target"]

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  checkCancelled(signal)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DesktopError("cancelled", "桌面操作已取消。"))
    signal.addEventListener("abort", onAbort, { once: true })
    previous.then(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    })
  })
}

function createDesktopMutex() {
  let tail: Promise<void> = Promise.resolve()
  return async function withDesktopLock<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    const previous = tail
    // Keep the previous turn in the chain even if a waiting caller cancels.
    tail = previous.then(() => current)
    try {
      if (signal) {
        await waitForTurn(previous, signal)
        checkCancelled(signal)
      } else {
        await previous
      }
      return await task()
    } finally {
      release()
    }
  }
}

type Permission = Pick<Plugin.Context["permission"], "assert">
type Call = Pick<ToolContext, "signal" | "sessionID" | "id" | "messageID" | "agent">

export function createDesktop(permission: Permission, driver: DesktopDriver | DesktopError, platform = helper) {
  const withDesktopLock = createDesktopMutex()
  const stop = new AbortController()

  async function execute(tool: "windows" | "window_state", input: unknown, call: Call) {
    const signal = AbortSignal.any([call.signal, stop.signal])
    try {
      checkCancelled(signal)
      if (driver instanceof DesktopError) throw driver
      const parsed = (tool === "windows" ? windowsInput : windowInput).safeParse(input)
      if (!parsed.success) throw new DesktopError("invalid_arguments", parsed.error.issues[0].message)
      const request = parsed.data
      const target = "target" in request ? request.target : undefined
      const query = "app" in request ? request.app : request.target.pid
      const apps = await platform.resolve(String(query), signal)
      checkCancelled(signal)
      if (!apps.length) {
        if (target) throw new DesktopError("target_changed", "目标进程已退出或无法核实，请重新列出窗口。")
        throw new DesktopError("app_unidentified", "无法核实运行中的应用，请提供准确名称、appId 或 PID。")
      }
      if (apps.some(isSensitive)) throw new DesktopError("sensitive_app", "默认禁止访问此敏感应用。")
      const app = apps[0]
      if (target && (app.pid !== target.pid || app.appId !== target.appId))
        throw new DesktopError("target_changed", "PID 的实际应用身份与目标不符，请重新列出窗口。")
      if (apps.some(other => other.appId !== app.appId)) {
        const candidates = [...new Map(apps.map(({ appId, name }) => [appId, { appId, name }])).values()]
        return { content: JSON.stringify({ code: "window_ambiguous", reason: "有多个同名应用，请指定 appId 或 PID。", candidates }) }
      }

      // Asking must not hold the desktop lock. Propagate OpenCode permission rejections unchanged.
      await permission.assert({
        sessionID: call.sessionID, agent: call.agent,
        source: { type: "tool", messageID: call.messageID, id: call.id },
        action: "desktop", resources: [app.appId], save: [app.appId],
        metadata: {
          tool: `desktop_${tool}`, mode: "background", app: app.name, appId: app.appId,
          pid: target?.pid ?? (apps.length === 1 ? app.pid : undefined), windowId: target?.windowId,
          includeScreenshot: "target" in request && request.includeScreenshot === true,
        },
      })

      return await withDesktopLock(signal, async () => {
        const verified = await platform.verify(apps, target?.windowId, signal)
        checkCancelled(signal)
        const observation = "target" in request
          ? driver.windowState(call.sessionID, verified[0], request, signal)
          : driver.windows(call.sessionID, verified, signal)
        return observation.finally(async () => {
          if (signal.aborted) await driver.endSession(call.sessionID)
        })
      })
    } catch (error) {
      if (error instanceof DesktopError) return { content: JSON.stringify({ code: error.code, reason: error.message }) }
      if (signal.aborted && (error as Error).name === "AbortError")
        return { content: JSON.stringify({ code: "cancelled", reason: "桌面操作已取消。" }) }
      throw error
    }
  }

  return {
    register(editor: Pick<ToolEditor, "namespace" | "add">) {
      editor.namespace({ name: "desktop", description: "在后台只读观察本机已授权应用的指定窗口（macOS / Windows）。" })
      const options = { namespace: "desktop", codemode: true }
      editor.add({
        name: "windows", options,
        description: "按应用名称、appId 或 PID 查找正在运行的应用。授权后只列该应用的窗口，选择一个 target 交给 desktop_window_state。",
        input: z.toJSONSchema(windowsInput, { target: "draft-7" }),
        execute: (input, call) => execute("windows", input, call),
      })
      editor.add({
        name: "window_state", options,
        description: "观察指定窗口，默认只读控件树。includeScreenshot=true 可取图，搭配 includeTree=false 可只取图。每次刷新 snapshotId；truncated 时请缩小查询范围。",
        input: {
          ...z.toJSONSchema(windowInput, { target: "draft-7" }),
          anyOf: [
            { properties: { includeTree: { const: true } } },
            { required: ["includeScreenshot"], properties: { includeScreenshot: { const: true } } },
          ],
        },
        execute: (input, call) => execute("window_state", input, call),
      })
    },

    async endSession(id: string) {
      if (driver instanceof DesktopError || stop.signal.aborted) return
      await withDesktopLock(undefined, () => driver.endSession(id))
    },

    async dispose() {
      stop.abort()
      if (!(driver instanceof DesktopError)) await withDesktopLock(undefined, () => driver.shutdown())
    },
  }
}
