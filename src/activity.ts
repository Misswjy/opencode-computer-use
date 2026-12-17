import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { DesktopError } from "./errors"
import { binary } from "./helper"

type Mode = "background" | "foreground"
type Command = Mode | "off" | "hide" | "renew"

function openGlow() {
  const child = spawn(binary, ["glow"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true })
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  child.on("error", error => console.error("[computer-use] glow:", error.message))
  child.stdin.on("error", () => child.kill())
  return {
    async send(command: Command) {
      child.stdin.write(`${command}\n`)
      if ((await replies.next()).value !== command)
        throw new DesktopError("helper_failed", "桌面提示未就绪，请重新构建当前平台的 helper。")
    },
    close() { child.stdin.end() },
  }
}

// The desktop queue runs one action at a time; other sessions can remain in their thinking phase.
export class Activity {
  private phases = new Map<string, Mode>()
  private running?: Mode
  private capturing = false
  private shown: Command = "off"
  private glow?: ReturnType<typeof openGlow>
  private heartbeat?: ReturnType<typeof setInterval>

  constructor(private readonly open = openGlow) {}

  private async render() {
    const modes = [...this.phases.values()]
    if (this.running) modes.push(this.running)
    const next = this.capturing ? "hide" : modes.includes("foreground") ? "foreground" : modes[0] ?? "off"
    if (this.shown === next) return
    this.glow ??= this.open()
    this.shown = next
    clearInterval(this.heartbeat)
    if (next === "foreground" || next === "background") {
      this.heartbeat = setInterval(() => {
        this.glow?.send("renew").catch(error => console.error("[computer-use] glow:", error.message))
      }, 4000)
    }
    await this.glow.send(next)
  }

  async begin(sessionID: string, mode: Mode) {
    this.running = mode
    await this.hold(sessionID, mode)
  }

  async hold(id: string, mode: Mode) {
    this.phases.set(id, mode)
    await this.render()
  }

  async hideForCapture() {
    this.capturing = true
    await this.render()
  }

  async finish() {
    this.running = undefined
    this.capturing = false
    await this.render()
  }

  async end(sessionID: string) {
    if (this.phases.delete(sessionID)) await this.render()
  }

  async before({ sessionID, tool }: { sessionID: string; tool: string }) {
    if (tool !== "execute" && !tool.startsWith("desktop_")) await this.end(sessionID)
  }

  close() {
    clearInterval(this.heartbeat)
    this.phases.clear()
    this.glow?.close()
  }
}
