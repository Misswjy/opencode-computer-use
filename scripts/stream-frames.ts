#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { FrameBridge } from "../src/frame-bridge"
import { connectStream, type StreamClient } from "../src/stream-client"

const usage = `用法：bun run stream:frames <previewUrl|signalingUrl> [选项]

把实时 H.264 视频流解码为限速 JPEG 最新帧（只读，不执行键鼠动作）。

选项：
  --fps <帧率>            输出 JPEG 最大帧率，默认 2
  --duration <秒>         运行时长，默认 5；传 0 表示一直运行到 Ctrl+C
  --frames <数量>         输出指定张 JPEG 后停止
  --max-width <像素>      限制 JPEG 最大宽度并保持比例
  --quality <2-31>        JPEG 质量，默认 5
  --out-dir <目录>        每张 JPEG 保存为 frame-000001.jpg
  --latest <路径>         每次输出覆盖写入最新 JPEG
  --ffmpeg <路径>         指定 ffmpeg 路径，默认依次查找 FFMPEG_PATH、Windows 插件 bin 目录和 PATH
  --token <token>         URL 未携带 token 时补充
  --timeout <毫秒>        WebRTC 连接超时，默认 8000
  --json                  以 JSON Lines 输出 ready/frame/summary
  --help                  显示本帮助`

function fail(message: string): never {
  console.error(message)
  process.exit(2)
}

function parseNumber(value: string | undefined, name: string): number {
  const parsed = Number(value)
  if (!value || !Number.isFinite(parsed) || parsed < 0) fail(`${name} 需要非负数字。`)
  return parsed
}

const args = process.argv.slice(2)
let url = ""
let fps = 2
let durationSec = 5
let framesLimit = 0
let maxWidth: number | undefined
let quality = 5
let outDir: string | undefined
let latestPath: string | undefined
let ffmpegPath: string | undefined
let token: string | undefined
let timeoutMs = 8000
let json = false

for (let index = 0; index < args.length; index++) {
  const arg = args[index]!
  switch (arg) {
    case "--help":
    case "-h":
      console.log(usage)
      process.exit(0)
    case "--fps":
      fps = parseNumber(args[++index], "--fps")
      if (fps <= 0) fail("--fps 必须大于 0。")
      break
    case "--duration":
      durationSec = parseNumber(args[++index], "--duration")
      break
    case "--frames":
      framesLimit = parseNumber(args[++index], "--frames")
      break
    case "--max-width":
      maxWidth = parseNumber(args[++index], "--max-width")
      if (!Number.isInteger(maxWidth) || maxWidth < 16) fail("--max-width 必须是不小于 16 的整数。")
      break
    case "--quality":
      quality = parseNumber(args[++index], "--quality")
      if (!Number.isInteger(quality) || quality < 2 || quality > 31) fail("--quality 必须是 2–31 的整数。")
      break
    case "--out-dir":
      outDir = args[++index]
      if (!outDir) fail("--out-dir 需要目录路径。")
      break
    case "--latest":
      latestPath = args[++index]
      if (!latestPath) fail("--latest 需要文件路径。")
      break
    case "--ffmpeg":
      ffmpegPath = args[++index]
      if (!ffmpegPath) fail("--ffmpeg 需要路径。")
      break
    case "--token":
      token = args[++index]
      if (!token) fail("--token 需要值。")
      break
    case "--timeout":
      timeoutMs = parseNumber(args[++index], "--timeout")
      break
    case "--json":
      json = true
      break
    default:
      if (arg.startsWith("-")) fail(`未知选项：${arg}`)
      if (url) fail("只能指定一个视频流地址。")
      url = arg
  }
}
if (!url) fail(usage)

function emitJson(value: Record<string, unknown>) {
  if (json) console.log(JSON.stringify(value))
}

let client: StreamClient | undefined
let bridge: FrameBridge | undefined
let finished = false
let resolveDone!: () => void
const done = new Promise<void>(resolve => { resolveDone = resolve })
let timer: ReturnType<typeof setTimeout> | undefined
const startedAt = Date.now()

function finish() {
  if (finished) return
  finished = true
  resolveDone()
}

if (outDir) mkdirSync(outDir, { recursive: true })

try {
  client = await connectStream({
    url, token, connectTimeoutMs: timeoutMs,
    onError(error) { console.error(`[stream-frames] ${error.message}`) },
  })
  emitJson({ type: "ready", signalingUrl: client.signalingUrl, ...client.readyInfo })
  bridge = new FrameBridge(client, {
    fps, maxWidth, quality, ffmpegPath,
    onFrame(frame) {
      if (outDir) writeFileSync(join(outDir, `frame-${String(frame.seq).padStart(6, "0")}.jpg`), frame.data)
      if (latestPath) writeFileSync(latestPath, frame.data)
      emitJson({
        type: "frame", seq: frame.seq, sourceSeq: frame.sourceSeq, keyframe: frame.keyframe,
        width: frame.width, height: frame.height, bytes: frame.data.length, capturedAt: frame.capturedAt,
      })
      if (!json && (frame.seq === 1 || framesLimit > 0)) {
        console.log(`JPEG #${frame.seq}：${frame.width}×${frame.height}，${frame.data.length} 字节${framesLimit > 0 ? `（${frame.seq}/${framesLimit}）` : ""}`)
      }
      if (framesLimit > 0 && frame.seq >= framesLimit) finish()
    },
    onError(error) {
      console.error(`[stream-frames] ${error.message}`)
    },
  })
  await bridge.start()
  client.requestKeyframe()
  process.once("SIGINT", finish)
  process.once("SIGTERM", finish)
  if (durationSec > 0) timer = setTimeout(finish, durationSec * 1000)
  await done
  if (timer) clearTimeout(timer)
  const elapsedMs = Math.max(1, Date.now() - startedAt)
  const summary = {
    type: "summary",
    framesOut: bridge.stats.framesOut,
    framesSkipped: bridge.stats.framesSkipped,
    framesIn: bridge.stats.framesIn,
    bytesOut: bridge.stats.bytesOut,
    elapsedMs,
    fps: Math.round((bridge.stats.framesOut / elapsedMs) * 1000 * 100) / 100,
    outDir: outDir ?? null,
    latest: latestPath ?? null,
  }
  if (json) console.log(JSON.stringify(summary))
  else console.log(`输出 ${summary.framesOut} 张 JPEG（跳过 ${summary.framesSkipped}，输入 ${summary.framesIn} 帧），${elapsedMs} 毫秒`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  if (timer) clearTimeout(timer)
  await bridge?.close().catch(() => {})
  await client?.close().catch(() => {})
  process.exit(process.exitCode ?? 0)
}
