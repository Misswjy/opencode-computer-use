---
name: computer-use-realtime
description: 使用 OpenCode computer-use 插件的无音频 WebRTC 视频流和实时 Agent。当用户要求持续实时观察窗口或主屏、启动/停止视频流、按视频帧像素坐标点击滚动、使用 realtime_run 连续自动操作，或在视频流下核对微信画面、草稿和光标时使用；基础窗口观察、按需截图、快照和单步操作规则见 computer-use 技能。
---

# Computer Use Realtime

使用 Code Mode 的 `tools.desktop` 视频流与实时 Agent 工具。以下工具名省略 `tools.desktop.` 前缀。基础窗口选择、授权、快照、前后台操作、异常停止和微信逐字输入约束先遵循 `computer-use` 技能；本技能补充实时画面与连续自动操作规则。

## 1. 实时视频流

Windows 视频流和实时 Agent 需要含 `libx264` 的 FFmpeg，依次查找 `FFMPEG_PATH`、插件的 `bin/ffmpeg.exe` 和 `PATH`。Windows 窗口流按 HWND 采集，尺寸或 DPI 变化后旧流失效。请重新观察和建流，丢弃旧帧坐标。不要向其他人转发预览地址或 token。

需要持续观察画面时使用无音频 WebRTC 视频流。**`stream_start` 只启动发布端，不会自己发送帧；必须同时启动并保持一个 WebRTC 接收端，否则状态会一直是 `phase:"waiting"`、`peer.connectionState:"none"`、`framesSent:0`。** 发送端只在画面变化时主动推送新帧；静态画面没有新帧是正常现象，不要用连续截图或轮询代替接收端。

- **启动推流**：窗口流用 `stream_start({ target, fps?, maxWidth?, maxHeight?, bitrateKbps? })`，复用 `desktop` 应用授权；主屏流用 `stream_start({ display:"primary" })`，复用 `desktop_display` 授权。解析返回的 `streamId`、`previewUrl`、`signalingUrl` 和 `token`。
- **立即启动接收端并保持运行**：在后台运行 `bun run stream:frames <previewUrl> --fps 2 --duration 0 --latest <latest.jpg> --json`（需要原始 H.264 时用 `bun run stream:client <previewUrl> --duration 0 --output <out.h264> --json`；也可在浏览器打开 `previewUrl` 供人查看，但模型仍应使用 `stream:frames` 写出的最新帧）。`--duration 0` 表示持续接收，直至任务结束或用户要求停止，不要使用默认的 5 秒时长；用户要求持续监控时，启动后让推流和接收端保持运行，不要提前停止。
- **确认真正传输**：调用 `stream_status({ streamId })`，应看到 `phase:"connected"`、`peer.connected:true`、`peer.connectionState:"connected"`、`peer.controlState:"open"`、`framesSent` 持续增长且 `bytesSent > 0`；接收端 `--json` 输出应有 `ready` 与递增的 `frame` 事件。仅有 `framesCaptured` 增长或 `phase:"waiting"` 不算成功。使用 `read` 读取 `latest.jpg` 确认能拿到最新画面。
- **画面与坐标用途**：视频流仅含 H.264 视频轨（默认 15 fps、最大 1280×720），不创建 `snapshotId`。窗口流返回 `coordinateSpace`，判断画面用 `latest.jpg`。**视频帧像素操作**：看最新视频帧定位 → `window_state({ target })` **不带截图**只刷新 `snapshotId`（响应里的 `videoFrame` 提示当前帧尺寸）→ 用该 `snapshotId` 调 `click` 或 `scroll`，传 `x,y, coordinateSpace:"video-frame"`。`x,y` 以 `latest.jpg` 原生像素尺寸为准（等于流元数据的 `coordinateSpace.width×height`，接收端不要用 `--max-width` 缩小后再量坐标）。插件按流元数据把坐标映射到 `window-image` 网格；Windows 按需在本机补取 Driver 定位图，无需另行请求截图。`type` 和 `key` 不接收帧坐标，微信逐字输入见第 3 节。主屏流不能用于窗口输入。
- **快照配合**：视频帧位置来自持续更新的 `latest.jpg`，可以用随后一次无截图 `window_state` 刷新的 `snapshotId` 配 `coordinateSpace:"video-frame"`；若窗口尺寸变化后视觉位置已变，以最新帧为准。定位后、点击前不要再对同一窗口做其他读取。
- **生命周期与停止**：同一会话再次 `stream_start` 会替换旧流；流停止、失败、目标更换、应用变为敏感应用或会话结束时自动清理采集进程和本地端口。**当前插件监听 `session.idle`，助手一轮回复结束时会调用 `endSession` 停止普通视频流，因此视频流只在一轮对话内保持；需要跨多轮持续推流时必须先调整插件清理策略，不能只靠等待或反复检查 `stream_status`。** 后台 `realtime_run` 活跃期间不会因普通 `session.idle` 停流。任务结束或用户要求停止时，停止后台接收端并调用 `stream_stop({ streamId? })` 或 `stream_stop({})`。
- 可传 `adaptiveBitrate:true` 开启自动码率；对端建立 WebRTC 后可通过 `control` DataChannel 发送 `request_keyframe`、`set_bitrate`、`ping`、`get_stats`，服务端推送 `ready` 与 `frame` 元数据事件。控制通道不替代桌面输入授权，也不执行键鼠动作。主屏流可能包含其他应用；目标窗口不可见、身份变化或应用为敏感应用时会停止流。不要循环轮询 `stream_status` 等待画面，也不要绕过停止或权限提示。

## 2. 实时 Agent Runtime

需要模型在**单次工具调用内**持续观察、操作和验证时使用 `realtime_run`。目标窗口 JPEG、控件摘要、任务和最近动作会发给所选视觉模型，先核对授权与内容范围。

- `realtime_run({ target, goal, model?: { providerID, modelID }, fps?, maxSteps?, timeoutMs?, background? })`：开始时申请 `desktop` 授权并绑定当前会话、目标窗口与 `runId`。省略 `model` 时默认使用当前对话模型，再回退到 `realtime.defaultModel`。微信会额外申请 `desktop_foreground` 以便逐字输入，须先取得用户同意。Windows 微信可在启动实时运行前用 `activate` 置前，运行中不自动置前。其余动作使用后台模式。默认 5 fps、30 步、120 秒。`background:true` 时在授权、建流、首帧完成后立即返回 `{ runId, status:"running", background:true, target }`，运行由插件进程持有；结束后插件自动通过 `session.synthetic` 向原会话注入结果（状态、步数、摘要、错误及 `runId`）并唤醒会话继续处理，运行期间 Desktop 输入框上方显示可停止的后台实时运行胶囊，且不随工具调用取消或 `session.idle` 清理而停止；`session.deleted`、插件卸载或 `realtime_stop` 会停止并清理。
- 模型每步只能输出一个严格 JSON 动作。两端均可用 `click`（帧像素）、`wait`（最多 2000 ms）和 `done`。Windows 可用 `click` 控件令牌、`scroll` 控件翻页、`key` 控件单键，以及用户明确要求的 `set_value` 整值替换；`type` 仅支持桌面版微信的 `method:"unicode"`，省略 `elementToken`。不支持组合键和像素滚动。macOS 可用像素 `scroll`、`type` 和 `key`。未知字段、Markdown 或越界坐标都会被拒绝，非法动作不会执行。
- 每步动作前由 Runtime 自动调用**不带截图**的 `window_state` 刷新 `snapshotId` 与控件令牌，像素动作传 `coordinateSpace:"video-frame"` 并由现有 Driver 映射到窗口图像网格。模型上下文只包含最新一帧、最近动作摘要与裁剪后的控件树，不会堆叠全部历史帧。画面未变化时最多等待约 400ms 的新变化帧，仍无变化则不重复向模型附图片（`frame.omitted:true`）；解码直接跟随上游变化帧，静止或短暂停顿不会触发解码降帧，动态送模节流只在模型单步超过 2 秒时生效。无需也不应在提示词里手动绕过。
- 思考模式保持模型/接口默认启用；不同模型的推理耗时不同，实时速度主要取决于模型响应。不要为了追求速度擅自关闭思考或绕过动作校验。
- 仅当用户明确要求自动完成目标任务时才调用；不要把发送消息、提交表单等不可逆操作写进 `goal`，除非用户明确要求发送。遇到敏感应用、窗口变化、连续失败、超时或非法动作重试失败会停止并返回 `failed`，不要自动重启或改用隐式键鼠。
- `realtime_status({ runId? })` 查看阶段、步数、最近动作、帧序号与停止原因；`realtime_stop({ runId? })` 立即停止指定运行或当前会话全部活跃运行，释放窗口流、ffmpeg 帧解码与模型请求。前台等待的运行会随工具调用取消、会话删除或插件卸载清理；后台运行的普通会话结束事件不会停掉它，仅在会话删除、插件卸载或显式停止时清理。完成后会自动唤醒当前会话，不要把轮询 `realtime_status` 当作等待方式；只需在收到 synthetic 结果消息后继续处理，必要时再用 `realtime_status` 查完整动作日志。
- 模型适配为 OpenAI 兼容图像输入接口，凭证优先来自插件选项与环境变量（`OPENCODE_REALTIME_BASE_URL`、`OPENCODE_REALTIME_API_KEY` 或 provider 环境变量），插件也会复用 OpenCode 已配置 provider 的 `baseURL/apiKey`；不要自行读取或打印密钥。

## 3. 视频流与实时运行中的微信专项流程

微信的授权、前台逐字输入和发送约束以 `computer-use` 技能第 4 节为准。窗口视频流已连接或使用 `realtime_run` 时，画面核对优先用**最新视频帧**（可裁剪放大），不要为看图再调 `window_state` 截图：

1. **定位聊天。** 已在目标聊天就不再点击联系人。先在 `windows` 中确认选择可见主窗口（标题为“微信”且 `visible:true`）。用最新视频帧定位联系人/输入框，点击时用无截图 `window_state` 刷新 `snapshotId` 并传 `coordinateSpace:"video-frame"`。搜索结果是独立弹窗时，搜索后重新调用 `windows`，对该弹窗取最新快照并用后台点击结果，不要反复截主窗口。
2. **核对光标并输入。** `focused:true` 只证明窗口在前台。用最新视频帧同时核对聊天对象、已有草稿和输入光标；已有光标时不要再点击，看不到光标时可按基础技能点击输入框一次并再核对。Windows 通过 `activate` 或由用户置前，确认 `focused:true` 后用 `type({ target, snapshotId, mode:"foreground", method:"unicode", text })`，省略 `elementToken`；macOS 用最新控件树 `AXWindow` 的 `elementToken`。每批最多 16 个 UTF-16 单元，不使用剪贴板，不按回车。失焦、部分投递或取消时停止，不重放、不发送。
3. **核对草稿。** 用最新视频帧同时核对聊天标题和完整草稿，并与原有草稿对比；只要求输入或测试时到此停止。短草稿或光标变化可能不被缩略图去重捕获，Runtime 会在微信输入后等待新帧并绕过画面去重。
4. **核对发送结果。** 仅在用户要求发送且已核对草稿时提交一次。Windows 用最新视频帧定位“发送”按钮，配无截图 `snapshotId` 和 `coordinateSpace:"video-frame"` 点击；macOS 也可用最新 `snapshotId` 发送窗口级回车。界面更新后用最新视频帧核对新增的己方消息气泡；已有同文气泡不能证明本次发送成功。
