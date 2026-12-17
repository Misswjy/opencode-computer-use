#!/usr/bin/env bun
import { closeSync, openSync, writeSync } from "node:fs"
import { connectStream, type StreamClient } from "../src/stream-client"

const usage = `用法：bun run stream:client <previewUrl|signalingUrl> [选项]

选项：
  --duration <秒>           运行时长，默认 5；传 0 表示一直运行到 Ctrl+C
  --frames <数量>           收到指定帧数后停止
  --output <path.h264>      将收到的 Annex B 访问单元写入文件
  --bitrate <kbps>          连接后设置码率
  --request-keyframe        连接后请求关键帧
  --ping                    连接后测试控制通道往返延迟
  --token <token>           URL 未携带 token 时补充
  --timeout <毫秒>          连接超时，默认 8000
  --json                    以 JSON Lines 输出 ready/frame/control/summary 事件
  --help                    显示本帮助`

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
let durationSec = 5
let framesLimit = 0
let output: string | undefined
let bitrate: number | undefined
let requestKeyframe = false
let ping = false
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
    case "--duration":
      durationSec = parseNumber(args[++index], "--duration")
      break
    case "--frames":
      framesLimit = parseNumber(args[++index], "--frames")
      break
    case "--output":
      output = args[++index]
      if (!output) fail("--output 需要文件路径。")
      break
    case "--bitrate":
      bitrate = parseNumber(args[++index], "--bitrate")
      break
    case "--request-keyframe":
      requestKeyframe = true
      break
    case "--ping":
      ping = true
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

const outputFd = output ? openSync(output, "w") : undefined
let client: StreamClient | undefined
let frames = 0
let keyframes = 0
let bytes = 0
let finished = false
let resolveDone!: () => void
const done = new Promise<void>(resolve => { resolveDone = resolve })
const startedAt = Date.now()

function finish() {
  if (finished) return
  finished = true
  resolveDone()
}

function emitJson(value: Record<string, unknown>) {
  if (json) console.log(JSON.stringify(value))
}

try {
  client = await connectStream({
    url, token, connectTimeoutMs: timeoutMs,
    onFrame(frame) {
      frames++
      if (frame.keyframe) keyframes++
      bytes += frame.data.length
      if (outputFd !== undefined) writeSync(outputFd, frame.data)
      if (json) {
        console.log(JSON.stringify({
          type: "frame", seq: frame.seq, keyframe: frame.keyframe,
          bytes: frame.data.length, packets: frame.packets,
          rtpTimestamp: frame.rtpTimestamp, receivedAt: frame.receivedAt,
          meta: frame.meta ?? null,
        }))
      }
      if (framesLimit > 0 && frames >= framesLimit) finish()
    },
    onFrameMeta(meta) {
      emitJson({ ...meta, type: "frame_meta" })
    },
    onControl(message) {
      if (message.type !== "frame") emitJson({ ...message, type: "control", controlType: message.type })
    },
    onError(error) {
      console.error(`[stream-client] ${error.message}`)
    },
  })

  emitJson({
    type: "ready",
    signalingUrl: client.signalingUrl,
    ...client.readyInfo,
  })
  if (bitrate !== undefined) {
    const sent = client.setBitrate(bitrate)
    if (!sent) throw new Error("控制通道尚未打开，无法设置码率。")
    if (!json) console.log(`已请求码率：${bitrate} kbps`)
  }
  if (requestKeyframe) {
    if (!client.requestKeyframe()) throw new Error("控制通道尚未打开，无法请求关键帧。")
    if (!json) console.log("已请求关键帧")
  }
  if (ping) {
    const result = await client.ping()
    if (json) console.log(JSON.stringify({ type: "ping", ...result }))
    else console.log(`控制通道往返延迟：${result.rttMs} ms`)
  }

  const timer = durationSec > 0 ? setTimeout(finish, durationSec * 1000) : undefined
  process.once("SIGINT", finish)
  process.once("SIGTERM", finish)
  await done
  if (timer) clearTimeout(timer)

  const elapsedMs = Math.max(1, Date.now() - startedAt)
  const summary = {
    type: "summary",
    frames,
    keyframes,
    bytes,
    elapsedMs,
    fps: Math.round((frames / elapsedMs) * 1000 * 100) / 100,
    kbps: Math.round((bytes * 8 / elapsedMs) * 1000 / 1000),
    output: output ?? null,
  }
  if (json) console.log(JSON.stringify(summary))
  else console.log(`收到 ${frames} 帧（关键帧 ${keyframes}），${bytes} 字节，${(elapsedMs / 1000).toFixed(2)} 秒${output ? `，已写入 ${output}` : ""}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await client?.close().catch(() => {})
  if (outputFd !== undefined) closeSync(outputFd)
  process.exit(process.exitCode ?? 0)
}
