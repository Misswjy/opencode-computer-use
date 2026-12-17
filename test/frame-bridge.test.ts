import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { FrameBridge, createJpegParser, parseJpegSize, type FrameSource, type JpegFrame } from "../src/frame-bridge"
import { ffmpegPath } from "../src/helper"
import type { ReceivedFrame } from "../src/stream-client"

function buildJpeg(width: number, height: number): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ])
}

function splitStartCodes(data: Buffer) {
  const chunks: { offset: number; nalType: number }[] = []
  for (let index = 0; index + 3 < data.length; index++) {
    if (data[index] !== 0 || data[index + 1] !== 0) continue
    let prefix = 0
    if (data[index + 2] === 1) prefix = 3
    else if (index + 4 <= data.length && data[index + 2] === 0 && data[index + 3] === 1) prefix = 4
    if (!prefix) continue
    chunks.push({ offset: index, nalType: data[index + prefix]! & 0x1f })
    index += prefix - 1
  }
  return chunks
}

function splitAccessUnits(annexB: Buffer) {
  const chunks = splitStartCodes(annexB)
  const frames: Buffer[] = []
  let currentStart = -1
  for (const chunk of chunks) {
    if (chunk.nalType === 9) {
      if (currentStart >= 0) frames.push(annexB.subarray(currentStart, chunk.offset))
      currentStart = chunk.offset
    }
  }
  if (currentStart >= 0) frames.push(annexB.subarray(currentStart))
  return frames
}

class FakeSource implements FrameSource {
  private readonly listeners = new Set<(frame: ReceivedFrame) => void>()
  on(_event: "frame", listener: (frame: ReceivedFrame) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(frame: ReceivedFrame) {
    for (const listener of this.listeners) listener(frame)
  }
  get size() { return this.listeners.size }
}

async function waitFor<T>(check: () => T | undefined | false, timeout = 8000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error("等待条件超时")
    await Bun.sleep(20)
  }
}

function receivedFrame(seq: number, data: Buffer, keyframe: boolean): ReceivedFrame {
  return {
    seq, keyframe, rtpTimestamp: seq * 9000, receivedAt: new Date().toISOString(),
    bytes: data.length, packets: 1, data,
  }
}

test("parseJpegSize and createJpegParser parse split and concatenated JPEGs", () => {
  const first = buildJpeg(160, 120)
  const second = buildJpeg(640, 360)
  expect(parseJpegSize(first)).toEqual({ width: 160, height: 120 })
  expect(parseJpegSize(second)).toEqual({ width: 640, height: 360 })
  expect(parseJpegSize(Buffer.from([0, 1, 2]))).toBeUndefined()

  const parsed: Buffer[] = []
  const parser = createJpegParser(jpeg => parsed.push(jpeg))
  const all = Buffer.concat([first, second])
  parser(all.subarray(0, 7))
  parser(all.subarray(7, first.length + 5))
  parser(all.subarray(first.length + 5))
  expect(parsed).toHaveLength(2)
  expect(parsed[0]).toEqual(first)
  expect(parsed[1]).toEqual(second)
})

const ffmpeg = Bun.which(ffmpegPath())
const ffmpegTest = ffmpeg ? test : test.skip

function makeH264Frames() {
  const output = execFileSync(ffmpeg!, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=0.5",
    "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "5",
    "-x264-params", "aud=1:repeat-headers=1", "-f", "h264", "pipe:1",
  ], { maxBuffer: 8 * 1024 * 1024 })
  return splitAccessUnits(output)
}

ffmpegTest("FrameBridge decodes H264 into throttled JPEG frames and scales width", async () => {
  const h264Frames = makeH264Frames()
  expect(h264Frames.length).toBeGreaterThanOrEqual(3)

  const source = new FakeSource()
  const outputs: JpegFrame[] = []
  const bridge = new FrameBridge(source, {
    fps: 60, maxWidth: 80, quality: 8,
    onFrame: frame => outputs.push(frame),
  })
  try {
    await bridge.start()
    for (const [index, data] of h264Frames.entries()) {
      source.emit(receivedFrame(index + 1, data, index === 0))
      await Bun.sleep(60)
    }
    // 原始 H.264 解析器需要下一帧起始码才能冲掉当前帧，最后 1 帧在连续流中会随下一帧输出。
    await waitFor(() => outputs.length >= h264Frames.length - 1)
    expect(outputs.length).toBeGreaterThanOrEqual(h264Frames.length - 1)
    const first = outputs[0]!
    expect(first.sourceSeq).toBe(1)
    expect(first.keyframe).toBe(true)
    expect(first.width).toBe(80)
    expect(first.height).toBe(60)
    expect(first.data.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(first.data.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
    expect(bridge.latest).toBe(outputs.at(-1))
    expect(bridge.stats.framesIn).toBe(h264Frames.length)
    expect(bridge.stats.framesOut).toBeGreaterThanOrEqual(h264Frames.length - 1)
    expect(bridge.stats.bytesOut).toBeGreaterThan(0)
  } finally {
    await bridge.close()
    await bridge.close()
  }
  expect(source.size).toBe(0)

  const slowSource = new FakeSource()
  const slowOutputs: JpegFrame[] = []
  const slowBridge = new FrameBridge(slowSource, { fps: 0.5, onFrame: frame => slowOutputs.push(frame) })
  try {
    await slowBridge.start()
    for (const [index, data] of h264Frames.entries()) {
      slowSource.emit(receivedFrame(index + 1, data, index === 0))
      await Bun.sleep(20)
    }
    await waitFor(() => slowBridge.stats.framesOut + slowBridge.stats.framesSkipped >= h264Frames.length - 1)
    expect(slowOutputs).toHaveLength(1)
    expect(slowBridge.stats.framesSkipped).toBeGreaterThanOrEqual(h264Frames.length - 2)
  } finally {
    await slowBridge.close()
  }
})

test("FrameBridge validates options and reports missing ffmpeg", async () => {
  const source = new FakeSource()
  expect(() => new FrameBridge(source, { fps: 0, onFrame() {} })).toThrow("fps")
  expect(() => new FrameBridge(source, { quality: 1, onFrame() {} })).toThrow("quality")
  expect(() => new FrameBridge(source, { maxWidth: 8, onFrame() {} })).toThrow("maxWidth")
  const bridge = new FrameBridge(source, {
    ffmpegPath: "/nonexistent/definitely-no-ffmpeg",
    onFrame() {},
  })
  expect(() => bridge.setFps(0)).toThrow("fps")
  expect(() => bridge.setFps(61)).toThrow("fps")
  bridge.setFps(4)
  await expect(bridge.start()).rejects.toThrow("ffmpeg")
  await bridge.close()
})
