# 实时视频流方案：无音频 WebRTC 演进

**状态：macOS Apple Silicon 和 Windows 11 x64 已提供本机窗口流、主屏流与[实时 Agent](./realtime-agent-runtime.md)。** 两端共享控制通道、动态码率、吞吐指标、订阅客户端、JPEG 解码和帧坐标映射。视频流不生成输入快照，窗口像素操作仍须配最新 `window_state` 的 `snapshotId`。Windows 的后台滚动仅支持 UIA 控件翻页。

## 1. 目标与非目标

### 目标

- 把“按需截图／快照”扩展为**可持续的实时视频流**：指定窗口或主屏 → 原生采集 → H.264 编码 → WebRTC 发送。
- 全链路**不创建音频轨、不请求麦克风权限**，SDP 中不出现 audio m-line。
- 复用现有应用授权、敏感应用拦截、目标身份复核、排队和会话清理机制。
- 本机可自测：插件在 `127.0.0.1` 上启动带随机令牌的信令端点和预览页，浏览器可实时播放画面。
- 为后续实时模型／Agent 消费端提供稳定的 WebRTC 发布端和可观测的状态接口。

### 非目标（P0 不做）

- 不做语音输入、不采集麦克风、不做音频回传。
- 不直接对接某一家云模型；P0 只交付通用发布端，模型桥接放到 P1。
- 不替换 `window_state`、`screenshot` 或现有输入工具：动作仍必须携带同一窗口的最新 `snapshotId`。
- P0 先实现 macOS，Windows 采集与编码见第 8 节。
- 不做远程公网接入所需的 TURN 和中继鉴权；P0 只监听本机回环地址。

## 2. 总体架构

```text
OpenCode / Code Mode
  └─ tools.desktop.stream_start / stream_status / stream_stop
       ├─ 复用应用解析、desktop / desktop_display 授权与目标复核
       └─ StreamManager（src/stream.ts）
            ├─ Swift helper：stream-window / stream-display
            │    ScreenCaptureKit 采集 → VideoToolbox H.264
            │    二进制 stdout：config + SPS/PPS + AVCC 访问单元
            ├─ WebRTC Publisher（Bun 进程内使用 werift）
            │    H264Packetizer → RTP → ICE / DTLS-SRTP
            │    control DataChannel：帧元数据/关键帧/码率/统计
            └─ 本地信令服务（127.0.0.1 + 每次随机 token）
                 ├─ WebSocket：SDP offer/answer + trickle ICE
                 └─ 预览页：仅 <video> 的观察端，无音频

消费端（src/stream-client.ts / src/frame-bridge.ts / scripts/stream-*.ts）
  └─ WebRTC answerer → H264 RTP 重组为 Annex B 访问单元
       ├─ control DataChannel：ready/frame 元数据、关键帧/码率/统计 API
       ├─ stream:client：保存 .h264 / JSON 元数据
       └─ FrameBridge（ffmpeg 单线程低延迟解码，首帧立即、后续限速）
            └─ 最新 JPEG 帧 → 视觉模型或 stream:frames CLI
```

WebRTC 本身只负责把连续画面低延迟、加密地送到接收端。要复刻“模型持续看屏幕、边看边操作”的完整体验，还需要 P1 的模型消费端和指令回传桥接。

## 3. 关键技术选型

| 项 | 选择 | 理由 |
|---|---|---|
| 采集 | macOS `ScreenCaptureKit` / Windows `WGC` | 事件驱动，仅画面变化时编码并主动推送新帧；支持单窗口和主屏，复用屏幕录制权限 |
| 编码 | `VideoToolbox`，H.264 Constrained Baseline | 硬件编码、CPU 占用低；WebRTC 客户端普遍支持 |
| 输出规格 | 默认在 1280×720 内等比缩放，15 fps，可配置 1–30 fps | 控制码率与延迟，兼容 `profile-level-id=42e01f` |
| 码率 | 默认约 2.5 Mbps，可配置 | 在文字清晰度与带宽之间折中 |
| 传输 | WebRTC（`werift`，纯 TypeScript） | 可在 Bun 进程内运行，提供 ICE、DTLS-SRTP、RTP/RTCP |
| 音频 | **不创建 audio transceiver／m-line** | 彻底不做音频，无需麦克风权限 |
| 信令 | 本地 WebSocket，插件为 offerer，客户端为 answerer | 浏览器预览和后续模型桥接都容易实现 |
| 网络暴露 | 仅绑定 `127.0.0.1`，每条流一个随机 token | 避免无意暴露桌面流；远程场景后续再引入 TURN 与鉴权 |

## 4. 对外工具接口草案

在 `desktop` 命名空间新增 3 个工具，macOS 工具总数由 9 变为 12：

| 工具 | 输入 | 返回／行为 |
|---|---|---|
| `stream_start` | 二选一：`target`（窗口）或 `display:"primary"`；可选 `fps`、`maxWidth`、`maxHeight`、`bitrateKbps`、`adaptiveBitrate` | 返回 `streamId`、`codec:"h264"`、`audio:false`、`signalingUrl`、`previewUrl`、`token`、目标与参数；立即返回，不阻塞 |
| `stream_status` | 可选 `streamId` | 返回当前会话的活跃流及最近一次状态：连接状态、控制通道状态、分辨率、当前码率、实测吞吐（`throughput`）、已发送帧／字节、关键帧数、停止原因 |
| `stream_stop` | 可选 `streamId` | 停止指定流或本会话全部流，释放采集进程、PeerConnection 和本地端口 |

约束：

- 同一会话默认最多 1 条活跃流；同一会话再次调用 `stream_start` 时先停止旧流。
- 窗口流复用 `desktop` 应用授权；主屏流复用 `desktop_display` 的 `primary` 授权。
- 流与 `sessionID` 绑定：会话结束／删除、插件卸载、目标身份变化或窗口消失时自动停止。
- 流停止或失败后保留最后的 `stream_status` 结果，便于模型和用户排查。
- 工具只在 macOS 注册；其他平台保持现有工具集合。

## 5. 采集与发送细节

### 5.1 Swift helper

- 新增 `helper/Stream.swift`，`helper/main.swift` 增加子命令：
  - `stream-window <pid> <windowId> <fps> <maxWidth> <maxHeight> <bitrateKbps>`
  - `stream-display primary <fps> <maxWidth> <maxHeight> <bitrateKbps>`
- 通过 `SCShareableContent.current` 定位目标：
  - 窗口：匹配 `windowID` 且 `owningApplication.processID` 一致，使用 `SCContentFilter(desktopIndependentWindow:)`；
  - 主屏：`CGMainDisplayID()` 对应的 `SCDisplay`，使用 `SCContentFilter(display:excludingWindows: [])`。
- `SCStreamConfiguration` 设置 420v 像素格式、帧间隔、等比缩放、显示光标；输出宽高取偶数并限制在 720p 级别。只编码 `complete`/`started` 帧，丢弃 `idle` 等无新内容帧；缓存最近一帧，关键帧请求时立即用缓存画面补发。
- `VideoToolbox` 输出带 4 字节长度前缀的 AVCC H.264 样本和 SPS/PPS；关键帧间隔约 1 秒，关闭帧重排，设置实时模式和目标码率。
- stdout 使用二进制帧协议：`[u32 长度][u8 类型][payload]`：
  - 类型 1：配置 JSON（宽高、fps、编码）；
  - 类型 2：视频样本（8 字节 PTS 微秒、1 字节关键帧标记、AVCC 数据）；
  - 类型 3：参数集 JSON（SPS/PPS，base64）。
- 启动失败时在输出二进制前写一行 JSON 错误，沿用现有错误码风格（如 `system_permission_missing`、`window_not_visible`、`invalid_arguments`）。

### 5.2 WebRTC 发送

- 用 `werift` 创建只含一个 video sendonly transceiver 的 `RTCPeerConnection`。
- 使用 `H264Packetizer`（`profile-level-id=42e01f;packetization-mode=1`，随关键帧携带 SPS/PPS）把访问单元封成 RTP，再写入 `MediaStreamTrack`。
- 对端未连接或尚未收到首个关键帧时丢弃样本；连接建立后请求关键帧并从关键帧开始发送，避免花屏。静态画面没有变化时不重复编码推送；新接收端连接或关键帧请求会立即用缓存画面补发当前帧。
- 监听 RTCP PLI／FIR 触发关键帧（helper stdin 控制）。
- 帧队列只保留最新帧，禁止积压造成延迟；WebRTC 发送队列设置合理上限。

### 5.3 control DataChannel

WebRTC 对端建立后，服务端打开名为 `control` 的有序可靠 DataChannel：

- 服务端 → 客户端：`ready`（流参数与能力）、`frame`（`seq`、`keyframe`、`ptsUs`、`bytes`、`packets`、宽高）、`pong`、`bitrate`、`stats`、`error`。
- 客户端 → 服务端：`request_keyframe`、`set_bitrate`（`bitrateKbps`，手动设置后关闭自动码率）、`ping`、`get_stats`。
- `adaptiveBitrate: true` 时，根据 WebRTC 发送端带宽估计在 300 kbps 与初始码率之间调节；helper 通过 stdin 的 `bitrate <kbps>` 动态更新 VideoToolbox 码率。手动 `set_bitrate` 或关闭自适应后保持固定码率。
- 控制通道目前只控制视频流本身，不执行键鼠输入；需要操作桌面时继续走带最新 `snapshotId` 和既有授权的桌面工具。
- 窗口流的 `ready` 消息及 `stream_start`/`stream_status` 返回 `coordinateSpace: { frame:"video-frame", width, height, windowImage:{width,height}, scale:{x,y} }`；`click`/`scroll` 使用 `coordinateSpace:"video-frame"` 时由插件按该映射换算到 Driver 窗口图像网格，`window_state`（无截图）仍负责刷新 `snapshotId` 与控件令牌。

### 5.4 消费端订阅客户端

`src/stream-client.ts` 提供 answerer 侧客户端，供本机 CLI 和后续实时模型桥接复用：

- `connectStream({ url, token?, onFrame?, onControl?, onError?, ... })` 接受 `previewUrl` 或 `signalingUrl`；只协商视频 H.264 与 `control` DataChannel，不请求音频。
- `H264RtpPayload` 按 RTP marker 重组访问单元，输出带 Annex B 起始码的 `ReceivedFrame`（`keyframe`、`rtpTimestamp`、字节数、包数），兼容单 NAL、STAP-A 与 FU-A。
- 提供 `requestKeyframe()`、`setBitrate(kbps)`、`getStats()`、`ping(timeoutMs)`、`latestFrame` 和 `on("frame" | "frameMeta" | "control" | "state" | "error")` 订阅。
- `scripts/stream-client.ts`（`bun run stream:client`）可设置时长/帧数、写入 `.h264`、设置码率、请求关键帧、测延迟并输出 JSON Lines；不执行键鼠动作。

### 5.5 只读 JPEG 看屏桥接

`src/frame-bridge.ts` 的 `FrameBridge` 把 `StreamClient` 的 Annex B 帧送入长驻 `ffmpeg` 进程（`-threads 1 -probesize 32 -analyzeduration 0` 降低单线程解码缓冲），输出 MJPEG 流并按墙钟节流为 JPEG 最新帧：

- 首帧立即输出，后续按 `fps`（默认 2）限制；可设 `maxWidth` 等比缩放不放大，`quality` 为 2–31。
- `stats` 记录输入/输出/跳过帧数与字节数，`latest` 保存最新 `JpegFrame`，`onError` 上报 ffmpeg 或回调错误。
- 只读而非直接驱动模型：模型侧只需取最新 JPEG（或等回调）即可构造视觉输入；不会执行任何键鼠动作。
- 依赖本机 `ffmpeg`（可用 `FFMPEG_PATH`/`--ffmpeg` 指定）；未安装时启动报错。后续可替换为原生 VideoToolbox 解码以减少外部依赖。
- CLI：`bun run stream:frames <url> --fps 2 --latest latest.jpg --out-dir frames --json`。

### 5.6 信令协议

插件作为 offerer，本地 WebSocket 连接后推送：

```json
{ "type": "offer", "sdp": "..." }
{ "type": "candidate", "candidate": "..." }
```

客户端返回：

```json
{ "type": "answer", "sdp": "..." }
{ "type": "candidate", "candidate": "..." }
```

HTTP 根路径提供带 token 校验的预览页，WebSocket 路径校验 token 后建立唯一活跃对端；重复连接替换旧对端或拒绝，行为在实现时固定并测试。

## 6. 安全与隐私

- **窗口流**：开始前和运行中周期性复核进程身份、启动时间、窗口归属、窗口存在与可见状态；失败立即停止流并记录原因。
- **敏感应用**：继续在授权前拒绝密码管理器、系统设置等敏感应用。
- **主屏流**：明确提示“持续读取整个主屏，可能包含其他应用”，走 `desktop_display` 授权；任意时刻可 `stream_stop`。
- **本地信令**：只监听回环地址，校验随机 token；流停止即失效。预览页不依赖外部资源。
- **活动指示**：推流期间通过现有 `Activity` 机制显示蓝色光晕（后台／主屏观察语义）；主屏流需确保蓝光不叠入画面或明确提示。
- **音频隔离**：不访问麦克风，不创建音频 transceiver；通过测试断言 SDP 不含 audio m-line。

## 7. 文件改动范围

P0 已按以下范围落地：`helper/Stream.swift`（ScreenCaptureKit + VideoToolbox）、`src/stream.ts`、`src/stream-page.ts`、`src/desktop.ts`、`build.sh`、`package.json`/`bun.lock`、发布清单、第三方便携声明、文档与 `test/stream.test.ts`。

| 文件 | 改动 |
|---|---|
| `helper/Stream.swift` | 新增：ScreenCaptureKit 采集、VideoToolbox H.264 编码、二进制输出 |
| `helper/main.swift` | 分发 `stream-window` / `stream-display` 子命令 |
| `build.sh` | 编译新 Swift 文件并链接 ScreenCaptureKit、VideoToolbox 等框架 |
| `src/stream.ts`、`src/stream-page.ts` | 采集进程封装、H.264 RTP 打包（显式 AVCC 输入格式）、WebRTC PeerConnection、本地信令／预览页、生命周期与统计 |
| `src/stream-client.ts`、`scripts/stream-client.ts` | 消费端 WebRTC 订阅客户端（H.264 RTP 重组、控制通道 API、帧事件）与命令行工具 |
| `src/frame-bridge.ts`、`scripts/stream-frames.ts` | 只读帧桥接：ffmpeg 解码为限速 JPEG 最新帧，供视觉模型/CLI 使用 |
| `src/desktop.ts` | 注册 3 个流工具，接入解析、授权、目标复核、排队与会话清理 |
| `package.json` / `bun.lock` | 增加 `werift` 依赖 |
| `THIRD_PARTY_NOTICES.md` | 补充 werift 等第三方许可说明 |
| `scripts/release.ts` | 两端源码包分别包含平台 helper 及共享代码 |
| `README.md`、`docs/macos.md`、`skills/computer-use/SKILL.md`、`skills/computer-use-realtime/SKILL.md` | 更新工具数量、接口说明、权限与使用约束 |
| `test/stream.test.ts` 等 | 新增单元与 loopback 验收测试 |

## 8. 实施阶段

### P0：最小完整闭环（本次演进）

1. 增加 `werift` 依赖并更新许可说明。
2. 实现 Swift 采集编码 helper，验证本机真实窗口与主屏输出。
3. 实现 `src/stream.ts`：采集进程、H.264 RTP 打包、WebRTC 发送、本地信令和预览页。
4. 在 `src/desktop.ts` 注册 3 个流工具，接入授权、复核和会话清理。
5. 更新打包清单、文档和技能说明。

### P1：实时模型／Agent 消费端

已实现：
- `control` DataChannel 提供帧元数据/关键帧索引、关键帧请求、动态码率、自适应码率和状态查询。
- `throughput` 实测吞吐（fps/kbps）和 helper 动态码率控制。
- 消费端 `StreamClient` 与 `bun run stream:client` CLI：把 H.264 RTP 重组为 Annex B 访问单元并输出帧事件/控制 API，可保存 `.h264` 交给 ffmpeg 或模型侧解码。
- 只读 `FrameBridge` 与 `bun run stream:frames` CLI：把实时流解码为限速 JPEG 最新帧（默认 2 fps，首帧立即输出），已完成真机窗口流 → JPEG → 当前模型识别验证。
- 修复 `H264Packetizer` 自动格式判断把长度前缀 `00 00 01 xx`（256–511 字节 AVCC 样本）误认成 Annex B 起始码的问题，改为显式声明 4 字节长度前缀。

待实现：
- 对接具体实时模型提供商（把帧事件转成各家 API/解码器所需的图像或视频输入）以及经授权回传桌面输入动作（需要新的授权策略和坐标/快照映射，不在本轮引入隐式键鼠通道）。
- 视需要增加 VP8／VP9／AV1 编码选项。

> 后续进展：上述消费端闭环已由[实时 Agent Runtime 设计方案](./realtime-agent-runtime.md) 落地为 `desktop_realtime_run` / `realtime_status` / `realtime_stop`；第一版使用 OpenAI 兼容图像输入接口与后台白名单动作，仍未增加隐式键鼠通道或主屏自动操作。

### P2：Windows 与远程接入

- Windows 11 已实现：[WGC 采集](../helper/windows/Stream.cs)通过 `CreateForWindow` 绑定 HWND 或 `CreateForMonitor` 绑定主屏，不采集光标。通过 `FrameArrived` 事件等待新画面，只编码变化帧并主动推送，静态窗口不重复编码；关键帧请求立即用缓存画面补发当前帧。按 DWM 物理边界裁去窗口外沿，尺寸变化时结束采集。隐藏、最小化、归属或 DPI 变化后停止流。
- [编码器](../helper/windows/Encoder.cs)把 BGRA 通过管道送入用户安装的 FFmpeg `libx264`，从 FLV 视频标签提取 AVC 参数集、关键帧标志和 AVCC 访问单元。FFmpeg 命令行无法在线指定下一个 IDR 或重设码率，收到请求时在帧边界重建编码器，保持流 ID、时间基准和 WebRTC 连接。没有临时视频文件。
- Windows 定位图使用内缩一像素的物理窗口尺寸和 Driver 缩放规则。仅控件树快照缺少原生截图上下文时，像素投递前本机补取窗口图并核对尺寸，不返给客户端或模型。主屏流无输入映射。
- 远程消费场景增加 STUN／TURN、鉴权和更细的访问控制。

## 9. 验收标准

- **单元测试**：参数校验、权限拒绝、敏感应用拒绝、会话结束自动停流、token 校验、SDP 无音频、生命周期与统计。
- **WebRTC loopback**：两个 werift 对端完成 ICE／DTLS，接收端收到 H.264 RTP、关键帧及 SPS/PPS。
- **真机采集**：测试窗口验证 helper 输出分辨率、SPS/PPS、关键帧间隔；窗口关闭或尺寸变化时正确停止／处理。
- **预览页**：本机浏览器可实时播放；停止流后端口、进程和灯效全部清理。
- **回归**：全量 `bun test`、`bun run typecheck`、macOS 打包与发布验收全部通过。
- **消费端解码**：`bun run stream:client` 输出的真实主屏 `.h264` 经 `ffprobe` 识别为 H.264 Constrained Baseline，`ffmpeg` 完整解码且无警告。

## 10. 风险与取舍

1. **P0 只交付发布端**：OpenCode 自身还没有实时视频消费端；模型侧接入属于 P1，不应把“有 WebRTC 流”误认为“模型已能实时看屏”。
2. **werift 兼容性**：需在 Bun 下用 loopback 和真实浏览器验证 ICE／DTLS／H.264 协商；若存在阻塞，可替换为其他 WebRTC 栈，工具接口和采集层保持不变。
3. **H.264 720p 是兼容性折中**：若后续消费端只支持 VP8／AV1 或需要更高分辨率，需要扩展编码器和 SDP profile 协商。
4. **远程模型需要 TURN**：P0 仅回环，适合本地浏览器和本机桥接；跨网络需额外配置 STUN／TURN 和鉴权。
5. **主屏流包含其他应用**：无法像窗口流那样天然隔离内容，只能通过独立授权、明显提示和随时停止来控制风险。
6. **持续采集成本**：流的生命周期比单次截图长，需要依靠会话绑定、单会话单流和定期目标复核对资源与隐私做约束。
