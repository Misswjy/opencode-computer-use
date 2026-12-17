import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { ffmpegPath } from "./helper"
import type { ReceivedFrame } from "./stream-client"

export interface FrameSource {
  on(event: "frame", listener: (frame: ReceivedFrame) => void): () => void
}

export type JpegFrame = {
  seq: number
  sourceSeq: number
  keyframe: boolean
  width: number
  height: number
  capturedAt: string
  data: Buffer
}

export type FrameBridgeOptions = {
  /** 输出 JPEG 的最大帧率，默认 2。首帧会立即输出。 */
  fps?: number
  /** 可选最大宽度，保持比例缩放且不放大。 */
  maxWidth?: number
  /** JPEG 质量 2（最好）–31（最差），默认 5。 */
  quality?: number
  ffmpegPath?: string
  onFrame: (frame: JpegFrame) => void
  onError?: (error: Error) => void
}

export type FrameBridgeStats = {
  framesIn: number
  framesOut: number
  framesSkipped: number
  bytesIn: number
  bytesOut: number
  lastError?: string
}

const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])

export function parseJpegSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 3 < data.length) {
    if (data[offset] !== 0xff) {
      offset++
      continue
    }
    let marker = data[offset + 1]!
    while (marker === 0xff && offset + 2 < data.length) {
      offset++
      marker = data[offset + 1]!
    }
    offset += 2
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > data.length) break
    const length = data.readUInt16BE(offset)
    if (length < 2) break
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof && offset + 7 <= data.length) {
      return { height: data.readUInt16BE(offset + 3), width: data.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return undefined
}

export function createJpegParser(onJpeg: (jpeg: Buffer) => void) {
  let buffer: Buffer = Buffer.alloc(0)
  return (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    for (;;) {
      const start = buffer.indexOf(SOI)
      if (start < 0) {
        buffer = buffer.subarray(Math.max(0, buffer.length - 1))
        return
      }
      if (start > 0) buffer = buffer.subarray(start)
      const end = buffer.indexOf(EOI, 2)
      if (end < 0) return
      const jpeg = Buffer.from(buffer.subarray(0, end + 2))
      buffer = buffer.subarray(end + 2)
      onJpeg(jpeg)
    }
  }
}

export class FrameBridge {
  readonly stats: FrameBridgeStats = {
    framesIn: 0, framesOut: 0, framesSkipped: 0, bytesIn: 0, bytesOut: 0,
  }
  latest?: JpegFrame
  private child?: ChildProcessWithoutNullStreams
  private fps: number
  private readonly maxWidth?: number
  private readonly quality: number
  private readonly ffmpegPath: string
  private readonly onFrame: FrameBridgeOptions["onFrame"]
  private readonly onError?: FrameBridgeOptions["onError"]
  private readonly parser: (chunk: Buffer) => void
  private readonly pendingMeta: { seq: number; keyframe: boolean }[] = []
  private offFrame?: () => void
  private stderr = ""
  private closing = false
  private started = false
  private lastEmitAt = 0
  private outputSeq = 0

  constructor(private readonly source: FrameSource, options: FrameBridgeOptions) {
    const fps = options.fps ?? 2
    const quality = options.quality ?? 5
    if (!Number.isFinite(fps) || fps <= 0 || fps > 60) throw new Error("fps 必须在 (0, 60] 范围内。")
    if (!Number.isFinite(quality) || quality < 2 || quality > 31) throw new Error("quality 必须在 2–31 范围内。")
    if (options.maxWidth !== undefined && (!Number.isInteger(options.maxWidth) || options.maxWidth < 16)) {
      throw new Error("maxWidth 必须是不小于 16 的整数。")
    }
    this.fps = fps
    this.maxWidth = options.maxWidth
    this.quality = Math.round(quality)
    this.ffmpegPath = options.ffmpegPath ?? ffmpegPath()
    this.onFrame = options.onFrame
    this.onError = options.onError
    this.parser = createJpegParser(jpeg => this.handleJpeg(jpeg))
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    const filters: string[] = []
    if (this.maxWidth) filters.push(`scale=w=min(iw\\,${this.maxWidth}):h=-2`)
    const args = [
      "-hide_banner", "-loglevel", "error",
      "-threads", "1",
      "-probesize", "32", "-analyzeduration", "0",
      "-f", "h264", "-i", "pipe:0",
      "-an",
      ...(filters.length ? ["-vf", filters.join(",")] : []),
      "-pix_fmt", "yuvj420p",
      "-q:v", String(this.quality),
      "-threads", "1",
      "-flush_packets", "1",
      "-f", "image2pipe", "-vcodec", "mjpeg",
      "pipe:1",
    ]
    const child = spawn(this.ffmpegPath, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams
    this.child = child
    child.stdout.on("data", chunk => this.parser(chunk))
    child.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000) })
    child.stdin.on("error", () => {})
    child.on("error", error => {
      if (this.closing) return
      this.reportError(new Error(`ffmpeg 启动失败：${error.message}`))
    })
    child.on("exit", (code, signal) => {
      if (this.closing) return
      const detail = this.stderr.trim() || `code=${code}, signal=${signal}`
      this.reportError(new Error(`ffmpeg 已退出：${detail}`))
    })
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError)
        resolve()
      }
      const onError = (error: Error) => {
        child.off("spawn", onSpawn)
        reject(new Error(`无法启动 ffmpeg（${this.ffmpegPath}）：${error.message}`))
      }
      child.once("spawn", onSpawn)
      child.once("error", onError)
    }).catch(error => {
      this.closing = true
      try { child.kill("SIGKILL") } catch { /* 已退出 */ }
      throw error
    })
    this.offFrame = this.source.on("frame", frame => this.writeFrame(frame))
  }

  /** 动态调整输出 JPEG 帧率；首帧仍立即输出，后续按新间隔节流。 */
  setFps(fps: number) {
    if (!Number.isFinite(fps) || fps <= 0 || fps > 60) throw new Error("fps 必须在 (0, 60] 范围内。")
    this.fps = fps
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.offFrame?.()
    this.offFrame = undefined
    const child = this.child
    this.child = undefined
    if (!child) return
    try { child.stdin.end() } catch { /* 已关闭 */ }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL") } catch { /* 已退出 */ }
        resolve()
      }, 1000)
      child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
      try { child.kill("SIGTERM") } catch { /* 已退出 */ }
    })
  }

  private writeFrame(frame: ReceivedFrame) {
    const child = this.child
    if (this.closing || !child || child.stdin.destroyed) return
    this.stats.framesIn++
    this.stats.bytesIn += frame.data.length
    this.pendingMeta.push({ seq: frame.seq, keyframe: frame.keyframe })
    if (this.pendingMeta.length > 120) this.pendingMeta.shift()
    try {
      child.stdin.write(frame.data)
    } catch (error) {
      this.reportError(new Error(`写入 ffmpeg 失败：${error instanceof Error ? error.message : String(error)}`))
    }
  }

  private handleJpeg(jpeg: Buffer) {
    const meta = this.pendingMeta.shift()
    const now = Date.now()
    const interval = 1000 / this.fps
    if (this.lastEmitAt && now - this.lastEmitAt < interval) {
      this.stats.framesSkipped++
      return
    }
    this.lastEmitAt = now
    const size = parseJpegSize(jpeg)
    if (!size) {
      this.reportError(new Error("ffmpeg 返回了无法解析尺寸的 JPEG 帧。"))
      return
    }
    const output: JpegFrame = {
      seq: ++this.outputSeq,
      sourceSeq: meta?.seq ?? 0,
      keyframe: meta?.keyframe ?? false,
      width: size.width,
      height: size.height,
      capturedAt: new Date(now).toISOString(),
      data: jpeg,
    }
    this.latest = output
    this.stats.framesOut++
    this.stats.bytesOut += jpeg.length
    try {
      this.onFrame(output)
    } catch (error) {
      this.reportError(new Error(`帧回调失败：${error instanceof Error ? error.message : String(error)}`))
    }
  }

  private reportError(error: Error) {
    this.stats.lastError = error.message
    this.onError?.(error)
  }
}
