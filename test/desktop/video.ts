// Opt-in Windows capture test. Only --display opens a primary stream, under a verified grey cover.
import assert from "node:assert/strict"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import sharp from "sharp"
import { Activity } from "../../src/activity"
import { createDesktop } from "../../src/desktop"
import { loadDriver } from "../../src/driver"
import { DesktopError } from "../../src/errors"
import { ProcessRealtimeFrameSource } from "../../src/realtime/frames"
import { connectStream } from "../../src/stream-client"
import { startPair } from "./pair"

assert.equal(process.platform, "win32")
const display = process.argv.includes("--display")
const driver = await loadDriver()
if (driver instanceof DesktopError) throw driver
const pair = await startPair()
const target = { appId: pair.appId, pid: pair.pid, windowId: pair.ids.B.windowId }
const activity = new Activity()
let covered = false
const desktop = createDesktop({
  async assert(request) {
    if (request.action === "desktop_display") {
      assert(display && covered)
      assert.deepEqual(request.resources, ["primary"])
    } else {
      assert.equal(request.action, "desktop")
      assert.deepEqual(request.resources, [target.appId])
      assert.equal(request.metadata?.windowId, target.windowId)
    }
  },
}, driver, undefined, [], activity)
const tools: Record<string, Info> = {}
desktop.register({ namespace() {}, add(tool) { tools[tool.name] = tool as Info } })
const call = { sessionID: "video", agent: "test", id: "fixture", messageID: "message",
  signal: AbortSignal.timeout(30000) } as ToolContext
async function invoke(tool: string, args: object) {
  const { content } = await tools[tool].execute(args, call)
  assert(typeof content === "string")
  const result = JSON.parse(content)
  assert(!result.code, result.reason)
  return result
}

async function checkStream(primary: boolean) {
  const stream = await invoke("stream_start", {
    ...(primary ? { display: "primary" } : { target }), maxWidth: 960, maxHeight: 540, fps: 10,
  })
  assert.equal(stream.audio, false)
  assert.equal(stream.codec, "h264")
  assert.equal(stream.phase, "waiting")
  assert.equal(stream.source.kind, primary ? "display" : "window")
  const id = { streamId: stream.streamId }
  const client = await connectStream({ url: stream.previewUrl })
  const source = new ProcessRealtimeFrameSource(client, { fps: 10 })
  try {
    await source.start()
    const first = await source.waitForNext(0, 5000)
    assert.deepEqual([first.width, first.height], [stream.width, stream.height])
    assert(client.setBitrate(900))
    assert(client.requestKeyframe())
    await client.ping()
    const second = await source.waitForNext(first.seq + 2, 5000)
    for (const image of [first, second]) {
      const { width, height } = image
      for (const left of primary ? [1, width >> 1, width - 2] : [width >> 1]) {
        const [r, g, b] = await sharp(image.data).extract({ left, top: height >> 1, width: 1, height: 1 }).raw().toBuffer()
        if (primary) assert([r, g, b].every(v => Math.abs(v - 80) < 10), "画面应仅包含灰色测试板")
        else assert(b > Math.max(r, g) + 100, "画面应来自 B 窗")
      }
    }
    const [live] = (await invoke("stream_status", id)).streams
    assert.equal(live.phase, "connected")
    assert.equal(live.bitrateKbps, 900)
    assert(live.stats.keyframes >= 2)
    if (!primary) {
      await pair.state("resize")
      // Give WGC a frame and the periodic verifier an observation to detect the size change.
      await Bun.sleep(2300)
      const [ended] = (await invoke("stream_status", id)).streams
      assert.equal(ended.phase, "failed")
    } else {
      const [ended] = (await invoke("stream_stop", id)).streams
      assert.equal(ended.phase, "stopped")
    }
    console.log(`PASS ${primary ? "灰色主屏" : "B 窗"} ${first.width}×${first.height}，H.264、关键帧、码率切换与${primary ? "停止" : "缩放失效"}`)
  } finally {
    await source.close()
  }
}

try {
  if (display) {
    await pair.state("cover")
    covered = true
  }
  await checkStream(false)
  if (display) await checkStream(true)
} finally {
  await desktop.dispose()
  activity.close()
  await pair.close(display)
}
