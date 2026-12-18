import { DesktopError } from "../errors"
import { FrameBridge, type JpegFrame } from "../frame-bridge"
import { connectStream, type StreamClient } from "../stream-client"
import type {
  RealtimeFrameSource,
  RealtimeFrameSourceInput,
} from "./types"

type Waiter = {
  afterSeq: number
  resolve: (frame: JpegFrame) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

function asDesktopError(error: unknown, fallbackCode: string, fallbackPrefix: string) {
  if (error instanceof DesktopError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new DesktopError(fallbackCode, `${fallbackPrefix}：${message}`)
}

/** 插件进程内的最新帧源：StreamClient 订阅 + FrameBridge 解码，不写磁盘。 */
export class ProcessRealtimeFrameSource implements RealtimeFrameSource {
  private latestFrame?: JpegFrame
  private readonly waiters = new Set<Waiter>()
  private readonly bridge: FrameBridge
  private failure?: DesktopError
  private closed = false
  private closing = false
  private started = false

  constructor(private readonly client: StreamClient, options: { fps: number; decodeFps?: number; maxWidth?: number }) {
    // 上游流本身已按变化推送且最高 30 fps；解码侧默认不再抽帧，避免同帧率节流抖动丢掉变化帧。
    const decodeFps = Math.min(60, Math.max(options.decodeFps ?? 60, options.fps))
    this.bridge = new FrameBridge(client, {
      fps: decodeFps,
      maxWidth: options.maxWidth,
      quality: 6,
      onFrame: frame => this.acceptFrame(frame),
      onError: error => this.fail(new DesktopError("frame_decode_failed", `视频帧解码失败：${error.message}`)),
    })
  }

  async start() {
    if (this.started) return
    this.started = true
    try {
      await this.bridge.start()
    } catch (error) {
      await this.client.close().catch(() => {})
      throw asDesktopError(error, "stream_unavailable", "无法启动视频帧解码")
    }
    if (!this.closed) this.client.requestKeyframe()
  }

  latest() {
    return this.latestFrame
  }

  setFps(fps: number) {
    if (!Number.isFinite(fps)) return
    this.bridge.setFps(Math.min(60, Math.max(0.25, fps)))
  }

  waitForNext(afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<JpegFrame> {
    if (signal?.aborted) return Promise.reject(new DesktopError("cancelled", "实时操作已取消。"))
    if (this.failure) return Promise.reject(this.failure)
    if (this.closed) return Promise.reject(new DesktopError("stream_closed", "帧源已关闭。"))
    if (this.latestFrame && this.latestFrame.seq > afterSeq) return Promise.resolve(this.latestFrame)
    return new Promise<JpegFrame>((resolve, reject) => {
      const waiter: Waiter = {
        afterSeq,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.settle(waiter)
          reject(new DesktopError("frame_timeout", "等待下一帧超时。"))
        }, Math.max(1, timeoutMs)),
        signal,
      }
      if (signal) {
        waiter.onAbort = () => {
          this.settle(waiter)
          reject(new DesktopError("cancelled", "实时操作已取消。"))
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true })
      }
      this.waiters.add(waiter)
    })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.closing = true
    for (const waiter of [...this.waiters]) {
      this.settle(waiter)
      waiter.reject(new DesktopError("stream_closed", "帧源已关闭。"))
    }
    await this.bridge.close().catch(() => {})
    await this.client.close().catch(() => {})
  }

  private settle(waiter: Waiter) {
    if (!this.waiters.delete(waiter)) return
    clearTimeout(waiter.timer)
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort)
  }

  private acceptFrame(frame: JpegFrame) {
    if (this.closed || this.closing) return
    this.latestFrame = frame
    for (const waiter of [...this.waiters]) {
      if (frame.seq > waiter.afterSeq) {
        this.settle(waiter)
        waiter.resolve(frame)
      }
    }
  }

  fail(error: DesktopError) {
    if (this.closed || this.closing || this.failure) return
    this.failure = error
    for (const waiter of [...this.waiters]) {
      this.settle(waiter)
      waiter.reject(error)
    }
  }
}

export async function createRealtimeFrameSource(input: RealtimeFrameSourceInput): Promise<RealtimeFrameSource> {
  const url = input.previewUrl ?? input.signalingUrl
  if (!url) throw new DesktopError("invalid_arguments", "缺少视频流 previewUrl 或 signalingUrl。")
  const connection: { source?: ProcessRealtimeFrameSource } = {}
  let client: StreamClient
  try {
    client = await connectStream({
      url,
      ...(input.token && { token: input.token }),
      connectTimeoutMs: input.connectTimeoutMs ?? 8000,
      onError(error) {
        connection.source?.fail(new DesktopError("stream_unavailable", `视频流错误：${error.message}`))
      },
      onState(state) {
        if (state === "failed" || state === "closed" || state === "disconnected") {
          connection.source?.fail(new DesktopError("stream_unavailable", `视频流连接状态：${state}。`))
        }
      },
    })
  } catch (error) {
    throw asDesktopError(error, "stream_unavailable", "无法连接视频流")
  }
  const source = new ProcessRealtimeFrameSource(client, {
    fps: input.fps, ...(input.decodeFps !== undefined && { decodeFps: input.decodeFps }), maxWidth: input.maxWidth,
  })
  connection.source = source
  try {
    await source.start()
  } catch (error) {
    await source.close().catch(() => {})
    throw error
  }
  return source
}
