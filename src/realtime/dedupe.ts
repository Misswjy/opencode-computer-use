import { createHash } from "node:crypto"

export type FrameSignature = {
  hash: string
  width: number
  height: number
  /** 32×32 灰度缩略图；无法解码时退化为按 JPEG 字节哈希比较。 */
  thumb?: Buffer
}

export type FrameComparison = {
  changed: boolean
  diff: number
}

/** 为最新 JPEG 帧生成轻量指纹；优先使用缩略图像素差，解码失败时回退为字节哈希。 */
export async function fingerprintFrame(frame: { data: Buffer; width: number; height: number }): Promise<FrameSignature> {
  const hash = createHash("sha256").update(frame.data).digest("hex")
  let thumb: Buffer | undefined
  try {
    const { default: sharp } = await import("sharp")
    thumb = await sharp(frame.data)
      .resize(32, 32, { fit: "fill" })
      .removeAlpha()
      .greyscale()
      .raw()
      .toBuffer()
  } catch {
    // 测试假帧或解码器不可用时保留字节哈希比较，不中断运行。
  }
  return {
    hash,
    width: frame.width,
    height: frame.height,
    ...(thumb && { thumb }),
  }
}

/** 比较两帧，返回是否发生可见变化与归一化平均亮度差。 */
export function compareFrameSignatures(
  previous: FrameSignature | undefined,
  next: FrameSignature,
  threshold = 0.01,
): FrameComparison {
  if (!previous) return { changed: true, diff: 1 }
  if (previous.hash === next.hash) return { changed: false, diff: 0 }
  if (previous.thumb && next.thumb && previous.thumb.length === next.thumb.length &&
      previous.width === next.width && previous.height === next.height) {
    let total = 0
    for (let index = 0; index < previous.thumb.length; index++) {
      total += Math.abs(previous.thumb[index]! - next.thumb[index]!)
    }
    const diff = total / (previous.thumb.length * 255)
    return { changed: diff > threshold, diff }
  }
  return { changed: true, diff: 1 }
}

/** 动态送模帧率：画面不变或模型变慢时逐步降帧，恢复变化且响应快时逐步回升。 */
export class AdaptiveFrameRate {
  private readonly maximumFps: number
  private readonly minimumFps: number
  private currentFps: number

  constructor(
    maximumFps: number,
    minimumFps = Math.min(0.5, maximumFps),
    private readonly now: () => number = () => Date.now(),
  ) {
    const max = Number.isFinite(maximumFps) && maximumFps > 0 ? Math.min(60, maximumFps) : 2
    const min = Number.isFinite(minimumFps) && minimumFps > 0 ? Math.min(max, Math.max(0.25, minimumFps)) : Math.min(max, 0.5)
    this.maximumFps = max
    this.minimumFps = min
    this.currentFps = max
  }

  get fps() {
    return this.currentFps
  }

  get intervalMs() {
    return 1000 / this.currentFps
  }

  observe(changed: boolean, modelLatencyMs: number) {
    let next = this.currentFps
    const maximumInterval = 1000 / this.maximumFps
    if (!changed) {
      next *= 0.75
    } else if (modelLatencyMs <= Math.max(250, maximumInterval * 1.5)) {
      next *= 1.25
    } else if (modelLatencyMs > Math.max(2000, maximumInterval * 4)) {
      next *= 0.85
    }
    this.currentFps = Math.min(this.maximumFps, Math.max(this.minimumFps, next))
    return this.currentFps
  }

  remainingDelay(lastDecisionAt: number, now = this.now()) {
    if (!lastDecisionAt) return 0
    return Math.max(0, this.intervalMs - Math.max(0, now - lastDecisionAt))
  }
}
