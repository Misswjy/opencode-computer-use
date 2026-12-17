import { expect, test } from "bun:test"
import { StreamManager, type CaptureCallbacks, type CaptureConfig, type CaptureFactory } from "../src/stream"
import {
  connectStream, resolveSignalingUrl, type ReceivedFrame, type StreamControlMessage, type StreamFrameMeta,
} from "../src/stream-client"

const CONFIG: CaptureConfig = {
  codec: "h264", width: 640, height: 360, fps: 15, bitrateKbps: 2500, profileLevelId: "42e01f",
}
const PARAMS = [Buffer.from([0x67, 0x42, 0xe0, 0x1f, 0xaa]), Buffer.from([0x68, 0xce, 0x3c, 0x80])]
const KEYFRAME = Buffer.from([0, 0, 0, 4, 0x65, 0x11, 0x22, 0x33])
const DELTA = Buffer.from([0, 0, 0, 3, 0x41, 0x11, 0x22])

async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeout = 5000,
): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error("等待条件超时")
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function fakeCapture() {
  const calls: {
    callbacks: CaptureCallbacks
    keyframeRequests: number
    bitrates: number[]
    stopped: boolean
  }[] = []
  const factory: CaptureFactory = (_args, callbacks) => {
    const entry = { callbacks, keyframeRequests: 0, bitrates: [] as number[], stopped: false }
    calls.push(entry)
    callbacks.onMessage({ type: "config", config: CONFIG })
    return {
      requestKeyframe() { entry.keyframeRequests++ },
      setBitrate(kbps) { entry.bitrates.push(kbps) },
      stop() { entry.stopped = true },
    }
  }
  return { calls, factory }
}

test("resolveSignalingUrl accepts preview and signaling URLs and requires a token", () => {
  expect(resolveSignalingUrl("http://127.0.0.1:1234/?token=abc")).toBe("ws://127.0.0.1:1234/signal?token=abc")
  expect(resolveSignalingUrl("http://127.0.0.1:1234/preview?token=a b")).toBe("ws://127.0.0.1:1234/signal?token=a+b")
  expect(resolveSignalingUrl("https://example.test/?token=abc")).toBe("wss://example.test/signal?token=abc")
  expect(resolveSignalingUrl("http://127.0.0.1:1234/?token=old", "new")).toBe("ws://127.0.0.1:1234/signal?token=new")
  expect(resolveSignalingUrl("ws://127.0.0.1:1234/signal?token=x")).toBe("ws://127.0.0.1:1234/signal?token=x")
  expect(resolveSignalingUrl("ws://127.0.0.1:1234/signal", "tok")).toBe("ws://127.0.0.1:1234/signal?token=tok")
  expect(() => resolveSignalingUrl("http://127.0.0.1:1234/")).toThrow("缺少视频流访问令牌")
  expect(() => resolveSignalingUrl("ftp://127.0.0.1/stream?token=x")).toThrow("仅支持")
  expect(() => resolveSignalingUrl("not a url")).toThrow("无效的视频流地址")
})

test("connectStream receives Annex B frames, control events, and cleans up", async () => {
  const { calls, factory } = fakeCapture()
  const manager = new StreamManager({ captureFactory: factory, verifyIntervalMs: 0 })
  try {
    const started = await manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" }, fps: 10, maxWidth: 640, maxHeight: 360, bitrateKbps: 1000,
    })
    const frames: ReceivedFrame[] = []
    const metas: StreamFrameMeta[] = []
    const messages: StreamControlMessage[] = []
    const states: string[] = []
    let frameResolve: (() => void) | undefined
    const client = await connectStream({
      url: started.previewUrl,
      connectTimeoutMs: 5000,
      onFrame(frame) {
        frames.push(frame)
        if (frames.length >= 3) frameResolve?.()
      },
      onFrameMeta(meta) { metas.push(meta) },
      onControl(message) { messages.push(message) },
      onState(state) { states.push(state) },
    })
    try {
      expect(client.signalingUrl).toBe(started.signalingUrl)
      expect(client.readyInfo).toMatchObject({
        type: "ready", streamId: started.streamId, codec: "h264", audio: false,
        width: 640, height: 360, fps: 10, bitrateKbps: 1000, adaptiveBitrate: false,
      })
      expect(client.state).toBe("connected")
      expect(client.controlOpen).toBe(true)

      calls[0].callbacks.onMessage({ type: "params", parameterSets: PARAMS })
      calls[0].callbacks.onMessage({ type: "sample", ptsUs: 1_000_000n, keyframe: true, data: KEYFRAME })
      calls[0].callbacks.onMessage({ type: "sample", ptsUs: 1_100_000n, keyframe: false, data: DELTA })
      const large = Buffer.alloc(352, 0x5a)
      large[0] = 0x41
      const largeAvcc = Buffer.alloc(4 + large.length)
      largeAvcc.writeUInt32BE(0x160, 0) // 00 00 01 60 会被 Packetizer 的自动格式误判为 Annex B 起始码。
      large.copy(largeAvcc, 4)
      const allFrames = new Promise<void>(resolve => { frameResolve = resolve })
      calls[0].callbacks.onMessage({ type: "sample", ptsUs: 1_200_000n, keyframe: false, data: largeAvcc })
      await allFrames
      await waitFor(() => metas.length >= 3)

      expect(frames).toHaveLength(3)
      expect(frames[0]!.keyframe).toBe(true)
      expect(frames[0]!.data.subarray(0, 4)).toEqual(Buffer.from([0, 0, 0, 1]))
      expect(frames[0]!.data.includes(Buffer.from([0x67, 0x42, 0xe0, 0x1f, 0xaa]))).toBe(true)
      expect(frames[0]!.data.includes(Buffer.from([0x65, 0x11, 0x22, 0x33]))).toBe(true)
      expect(frames[1]!.keyframe).toBe(false)
      expect(frames[1]!.data.includes(Buffer.from([0x41, 0x11, 0x22]))).toBe(true)
      expect(frames[2]!.keyframe).toBe(false)
      expect(frames[2]!.data).toEqual(Buffer.concat([Buffer.from([0, 0, 0, 1]), large]))
      expect(client.latestFrame?.seq).toBe(3)
      expect(metas[0]).toMatchObject({ type: "frame", seq: 1, keyframe: true, width: 640, height: 360 })
      expect(messages.some(message => message.type === "frame")).toBe(true)

      const beforeKeyframe = calls[0].keyframeRequests
      expect(client.requestKeyframe()).toBe(true)
      await waitFor(() => calls[0].keyframeRequests > beforeKeyframe)

      expect(client.setBitrate(1200)).toBe(true)
      await waitFor(() => calls[0].bitrates.includes(1200))
      expect(client.setBitrate(Number.NaN)).toBe(false)

      expect(client.getStats()).toBe(true)
      await waitFor(() => client.lastStatus)
      expect(client.lastStatus).toMatchObject({ streamId: started.streamId, bitrateKbps: 1200 })

      const pong = await client.ping(2000)
      expect(pong.id.startsWith("ping-")).toBe(true)
      expect(pong.rttMs).toBeGreaterThanOrEqual(0)
      expect(pong.serverTime).toBeGreaterThan(0)
    } finally {
      await client.close()
    }
    await waitFor(async () => {
      const status = await manager.status("S")
      return status.streams[0].phase === "waiting" ? status : undefined
    })
    expect(client.state).toBe("closed")
    expect(states).toContain("connected")
    expect(states).toContain("closed")

    const stopped = await manager.stop("S")
    expect(stopped.streams[0].phase).toBe("stopped")
    expect(calls[0].stopped).toBe(true)
  } finally {
    await manager.dispose()
  }
})

test("connectStream rejects wrong tokens and cleans up", async () => {
  const { factory } = fakeCapture()
  const manager = new StreamManager({ captureFactory: factory, verifyIntervalMs: 0 })
  try {
    const started = await manager.start({
      sessionID: "S", source: { kind: "display", display: "primary" }, maxWidth: 640, maxHeight: 360,
    })
    const base = started.previewUrl.replace(/\?.*/, "")
    await expect(connectStream({ url: base, token: "wrong", connectTimeoutMs: 1500 })).rejects.toThrow()
    expect((await manager.status("S")).streams[0].phase).toBe("waiting")
  } finally {
    await manager.dispose()
  }
})
