---
name: computer-use
description: 使用 OpenCode computer-use 插件按应用授权观察和操作本机窗口。当用户要求在桌面应用或浏览器中点击、输入、按键、滚动、读取控件、核对页面或截图时使用。
---

# Computer Use

使用 Code Mode 的 `tools.desktop` 操作本机窗口。以下工具名省略 `tools.desktop.` 前缀。不要用 shell 脚本模拟键鼠。

## 1. 观察与截图策略

用 `windows({ app })` 选定窗口，原样保留 `target`，包括十进制字符串 `windowId`。多个候选无法区分时询问用户。macOS 微信优先传 `com.tencent.xinWeChat`，Windows 按进程名、PID 或 `win32:exe:` / `win32:aumid:` 开头的实际 `appId` 选择。`launch({ app })` 只按应用名或 `appId` 启动或复用实例，Windows 打包应用需先手动打开。优先选择 `visible:true` 且未最小化的窗口。已获前台操作同意时，可对已确认的 Windows 桌面版微信窗口调用一次 `activate({ target, mode:"foreground" })` 还原并置前，即使 `minimized:true` 且 `visible:false`。其他隐藏或最小化窗口请用户手动显示，不要反复读取。

同一应用可能有多个窗口（搜索结果、弹窗、独立面板或隐藏辅助窗口）。若主窗口截图没有出现预期的搜索结果或新界面，先重新调用 `windows` 检查是否出现新窗口，不要反复截主窗口。每个弹窗都使用它自己的 `target` 和最新 `snapshotId`。

| 需要确认什么 | 怎样观察 |
| --- | --- |
| 窗口焦点、控件、值、令牌 | 默认 `window_state({ target })`，不截图。`truncated:true` 且缺少目标时，用 `query`、`maxDepth`、`maxElements` 缩小范围。 |
| 控件树无法判断的画面、像素坐标，或用户要求的窗口图 | 该窗口已有已连接视频流时，画面核对一律用最新视频帧（`latest.jpg`，可裁剪放大），不要为看图再调 `window_state` 截图；仅当需要 `window-image` 像素坐标或没有可用视频帧时才用 `window_state({ target, includeScreenshot:true })`（默认同时保留控件树和令牌；仅当不再需要该快照的控件令牌时才用 `includeTree:false`）。同一张图合并核对多个视觉项（如微信的聊天对象、回复内容、草稿和输入光标）。 |
| 确实需要整个主屏 | `screenshot({ mode:"foreground", display:"primary" })` 需独立授权，返回的 `desktop-image` 不能用于窗口输入。 |

**观察按核对项合并，不按步骤机械截图。** 先列出当前要确认的事项（聊天对象、回复内容、草稿、光标、控件值、位置、令牌等），再选最少观察：一张图连同同一快照的控件树/令牌若能同时确认多项，就一次完成并供后续操作复用，不得拆成“确认 A 截一张、确认 B 再截一张”。同一窗口同一画面默认只截一次；已有截图已足够时直接使用（例如查看回复的图同时确认聊天对象、回复内容和输入光标）。只有现有证据不足以确认某项、画面预期会变化、需要重新定位已失效的像素目标，或用户明确要求时才新增观察或截图；操作确实改变界面后仍须回读新状态，但新的回读也应同时覆盖后续能确认的多项，而不是每一步固定配一张图。确认置前、刷新控件令牌时不截图，等待结果时不连续截图。

## 2. 快照与操作规则

同一会话、同一窗口只保留最新快照，主窗口和弹窗的快照互不通用。每次 `window_state` 都会替换旧快照，包括只读控件树、只截图和带 `query` 的读取。各步串行执行，输入必须使用同一 `target` 和最新 `snapshotId`；切换到新窗口后必须对该窗口重新观察。

| 操作方式 | 正确顺序 |
| --- | --- |
| 控件操作 | 读控件树 → 用该快照的 `elementToken` 调用 `click`、`scroll`、`type`、`key` 或 `set_value`。仅截图的快照没有控件令牌。macOS 的 `key` 发送窗口级快捷键（如 `cmd+t`、`cmd+w`）时可省略 `elementToken`，仍要传同一 `target` 和最新 `snapshotId`；不要用 `AXWindow` 令牌冒充可聚焦控件。 |
| 像素操作（无视频流） | 取窗口图 → 从图中定位 → **直接用该图的 `snapshotId` 和 `x,y` 调用 `click` 或 `scroll`**。不传 `elementToken`，坐标以 `window-image` 左上角为原点。 |
| 视频帧像素操作（该窗口视频流已连接） | 看最新视频帧定位 → `window_state({ target })` **不带截图**只刷新 `snapshotId`（响应里的 `videoFrame` 提示当前帧尺寸）→ 用该 `snapshotId` 调 `click` 或 `scroll`，传 `x,y, coordinateSpace:"video-frame"`。`x,y` 以 `latest.jpg` 原生像素尺寸为准（等于流元数据的 `coordinateSpace.width×height`，接收端不要用 `--max-width` 缩小后再量坐标）。插件按流元数据把坐标映射到 `window-image` 网格。 |

- **定位后、点击前不要再读同一窗口。** 截图结果已含 `focused`。若中途读了控件树、列表重排或窗口尺寸变化，丢弃旧坐标；仍需 `window-image` 像素操作时重新取图定位，禁止把旧图坐标配给新快照。视频帧像素操作不同：位置来自持续更新的 `latest.jpg`，可以用随后一次无截图 `window_state` 刷新的 `snapshotId` 配 `coordinateSpace:"video-frame"`；若窗口尺寸变化后视觉位置已变，以最新帧为准。
- 投递可能改变界面后，要基于新状态重新观察；但这次回读应合并核对本次效果与后续待确认项，并同时为下一步提供令牌或坐标，不要按步骤固定一图一次或先读一遍再重复读取。`value_readback` 只证明写入，`confirmed` 不代表已提交或发送。

## 3. 前后台操作与异常处理

- 默认后台，失败先回读。前台操作会改变焦点或使用真实键鼠，须经用户明确同意并取得额外授权。`click`、`scroll`、`type`、`key` 支持显式 `mode:"foreground"`。macOS 会尝试置前并复核窗口。Windows 需用户先将指定窗口置前，桌面版微信也可在输入前单独调用 `activate({target, mode:"foreground"})`。成功时返回 `focused:true` 和新快照，旧快照失效。置前失败或后续失焦立即停止，不能反复抢焦点。同进程的其他窗口不能替代目标。不要用 shell 命令代为置前或模拟键鼠。
- Windows 后台 `click` 禁止 Chromium 窗口；`key` 必须有控件令牌且仅单键；`scroll` 只用可滚动控件令牌、`by:"page",amount:1`。后台 `type` 不可用，只有明确要求替换整个值时才用 `set_value`。前台 `type` 通常需 UIA Edit 令牌，桌面版微信自绘输入框可按第 6 节显式逐字输入。`key` 仍需控件令牌，另支持 Ctrl+A/C/V/X/Y/Z、Shift+方向键/Home/End，`scroll` 必须用窗口或帧像素。
- 前台 `type` 每次最多 16 个 UTF-16 单元，不含回车、换行或 Tab。Shift 单击仅限前台像素点击，传 `modifiers:["shift"]`。不支持拖拽。
- `target_focus_unconfirmed`：**停止条件**。置前或焦点确认失败后停止输入，向用户说明卡在焦点确认，并请用户手动点击目标窗口或输入框；不要重试、不要连续截图、不要改用后台或粘贴重放。`target_changed` 或窗口消失：重新列出窗口。`window_not_visible`：重新列出窗口；若仍是 `visible:false`，请用户先手动显示窗口，不要用 shell 命令代为置前或模拟键鼠。`window_geometry_unavailable`：窗口可能被移出屏幕或隐藏，停止输入并请用户把窗口移回屏幕后重新观察；这不是可重试的 `stale_snapshot`。`stale_snapshot`、`coordinate_mismatch`：按第 2 节重新选择定位方式。
- `effect:"unverifiable"`、取消或超时：先核实实际结果，不自动重放、改用粘贴或再次提交。`degraded:true` 且关键状态无法确认时用窗口图核对。遵循工具返回的错误提示，不绕过权限或敏感应用限制。
- **失败升级。** 同一阻塞连续失败两次就停止操作，直接告知用户卡在哪一步、需要用户做什么；不要继续反复观察、截图或换方式重试。
- Code Mode 中工具返回可能是 JSON 字符串，按 `typeof value === "string" ? JSON.parse(value) : value` 处理；不要依赖 `setTimeout` 等待，也不要靠连续截图等待。

## 4. 实时视频流

Windows 视频流和实时 Agent 需要含 `libx264` 的 FFmpeg，依次查找 `FFMPEG_PATH`、插件的 `bin/ffmpeg.exe` 和 `PATH`。Windows 窗口流按 HWND 采集，尺寸或 DPI 变化后旧流失效。请重新观察和建流，丢弃旧帧坐标。不要向其他人转发预览地址或 token。

需要持续观察画面时使用无音频 WebRTC 视频流。**`stream_start` 只启动发布端，不会自己发送帧；必须同时启动并保持一个 WebRTC 接收端，否则状态会一直是 `phase:"waiting"`、`peer.connectionState:"none"`、`framesSent:0`。**

- **启动推流**：窗口流用 `stream_start({ target, fps?, maxWidth?, maxHeight?, bitrateKbps? })`，复用 `desktop` 应用授权；主屏流用 `stream_start({ display:"primary" })`，复用 `desktop_display` 授权。解析返回的 `streamId`、`previewUrl`、`signalingUrl` 和 `token`。
- **立即启动接收端并保持运行**：在后台运行 `bun run stream:frames <previewUrl> --fps 2 --duration 0 --latest <latest.jpg> --json`（需要原始 H.264 时用 `bun run stream:client <previewUrl> --duration 0 --output <out.h264> --json`；也可在浏览器打开 `previewUrl` 供人查看，但模型仍应使用 `stream:frames` 写出的最新帧）。`--duration 0` 表示持续接收，直至任务结束或用户要求停止，不要使用默认的 5 秒时长；用户要求持续监控时，启动后让推流和接收端保持运行，不要提前停止。
- **确认真正传输**：调用 `stream_status({ streamId })`，应看到 `phase:"connected"`、`peer.connected:true`、`peer.connectionState:"connected"`、`peer.controlState:"open"`、`framesSent` 持续增长且 `bytesSent > 0`；接收端 `--json` 输出应有 `ready` 与递增的 `frame` 事件。仅有 `framesCaptured` 增长或 `phase:"waiting"` 不算成功。使用 `read` 读取 `latest.jpg` 确认能拿到最新画面。
- **画面与坐标用途**：视频流仅含 H.264 视频轨（默认 15 fps、最大 1280×720），不创建 `snapshotId`。窗口流返回 `coordinateSpace`，判断画面用 `latest.jpg`。最新帧坐标 `x,y,coordinateSpace:"video-frame"` 配一次无截图 `window_state` 刷新的 `snapshotId`；Windows 按需在本机补取 Driver 定位图，无需另行请求截图。`type` 和 `key` 不接收帧坐标，微信逐字输入见第 6 节。主屏流不能用于窗口输入。
- **生命周期与停止**：同一会话再次 `stream_start` 会替换旧流；流停止、失败、目标更换、应用变为敏感应用或会话结束时自动清理采集进程和本地端口。**当前插件监听 `session.idle`，助手一轮回复结束时会调用 `endSession` 停止视频流，因此视频流只在一轮对话内保持；需要跨多轮持续推流时必须先调整插件清理策略，不能只靠等待或反复检查 `stream_status`。** 任务结束或用户要求停止时，停止后台接收端并调用 `stream_stop({ streamId? })` 或 `stream_stop({})`。
- 可传 `adaptiveBitrate:true` 开启自动码率；对端建立 WebRTC 后可通过 `control` DataChannel 发送 `request_keyframe`、`set_bitrate`、`ping`、`get_stats`，服务端推送 `ready` 与 `frame` 元数据事件。控制通道不替代桌面输入授权，也不执行键鼠动作。主屏流可能包含其他应用；目标窗口不可见、身份变化或应用为敏感应用时会停止流。不要循环轮询 `stream_status` 等待画面，也不要绕过停止或权限提示。

## 5. 实时 Agent Runtime

需要模型在**单次工具调用内**持续观察、操作和验证时使用 `realtime_run`。目标窗口 JPEG、控件摘要、任务和最近动作会发给所选视觉模型，先核对授权与内容范围。

- `realtime_run({ target, goal, model: { providerID, modelID }, fps?, maxSteps?, timeoutMs?, background? })`：开始时申请 `desktop` 授权并绑定当前会话、目标窗口与 `runId`。微信会额外申请 `desktop_foreground` 以便逐字输入，须先取得用户同意。Windows 微信可在启动实时运行前用 `activate` 置前，运行中不自动置前。其余动作使用后台模式。默认 2 fps、30 步、120 秒。`background:true` 时在授权、建流、首帧完成后立即返回 `{ runId, status:"running", background:true, target }`，运行由插件进程持有；结束后插件自动通过 `session.synthetic` 向原会话注入结果（状态、步数、摘要、错误及 `runId`）并唤醒会话继续处理，运行期间不随工具调用取消或 `session.idle` 清理而停止；`session.deleted`、插件卸载或 `realtime_stop` 会停止并清理。
- 模型每步只能输出一个严格 JSON 动作。两端均可用 `click`（帧像素）、`wait`（最多 2000 ms）和 `done`。Windows 可用 `click` 控件令牌、`scroll` 控件翻页、`key` 控件单键，以及用户明确要求的 `set_value` 整值替换；`type` 仅支持桌面版微信的 `method:"unicode"`，省略 `elementToken`。不支持组合键和像素滚动。macOS 可用像素 `scroll`、`type` 和 `key`。未知字段、Markdown 或越界坐标都会被拒绝，非法动作不会执行。
- 每步动作前由 Runtime 自动调用**不带截图**的 `window_state` 刷新 `snapshotId` 与控件令牌，像素动作传 `coordinateSpace:"video-frame"` 并由现有 Driver 映射到窗口图像网格。模型上下文只包含最新一帧、最近动作摘要与裁剪后的控件树，不会堆叠全部历史帧。默认启用画面去重与动态降帧：画面未变化时等待变化，仍无变化则不重复向模型附图片（`frame.omitted:true`）；静止或模型变慢时自动降低送模与解码帧率，无需也不应在提示词里手动绕过。
- 仅当用户明确要求自动完成目标任务时才调用；不要把发送消息、提交表单等不可逆操作写进 `goal`，除非用户明确要求发送。遇到敏感应用、窗口变化、连续失败、超时或非法动作重试失败会停止并返回 `failed`，不要自动重启或改用隐式键鼠。
- `realtime_status({ runId? })` 查看阶段、步数、最近动作、帧序号与停止原因；`realtime_stop({ runId? })` 立即停止指定运行或当前会话全部活跃运行，释放窗口流、ffmpeg 帧解码与模型请求。前台等待的运行会随工具调用取消、会话删除或插件卸载清理；后台运行的普通会话结束事件不会停掉它，仅在会话删除、插件卸载或显式停止时清理。完成后会自动唤醒当前会话，不要把轮询 `realtime_status` 当作等待方式；只需在收到 synthetic 结果消息后继续处理，必要时再用 `realtime_status` 查完整动作日志。
- 第一版模型适配为 OpenAI 兼容图像输入接口，凭证优先来自插件选项与环境变量（`OPENCODE_REALTIME_BASE_URL`、`OPENCODE_REALTIME_API_KEY` 或 provider 环境变量），插件也会复用 OpenCode 已配置 provider 的 `baseURL/apiKey`；不要自行读取或打印密钥。

## 6. 微信等自绘应用的专项流程

优先用编辑控件。桌面版微信未暴露编辑控件时，可在用户同意前台操作并获授权后逐字输入。Windows 仅支持 `win32:exe:` 对应的 `Weixin.exe` 或 `WeChat.exe`，macOS 使用 `com.tencent.xinWeChat`。其他应用缺少可用控件时，请用户协助定位或输入。

1. **定位聊天。** 已在目标聊天就不再点击联系人。先在 `windows` 中确认选择的是可见的主窗口（标题为“微信”且 `visible:true`），不要操作隐藏窗口。主窗口视频流已连接时，直接用最新视频帧定位联系人或输入框，点击时用无截图 `window_state` 刷新 `snapshotId` 并传 `coordinateSpace:"video-frame"`，不要为点击再截窗口图。没有可用视频流时才用一张联系人列表/聊天窗口截图点击目标。搜索结果是独立弹窗时，搜索后重新调用 `windows`，对该弹窗取最新快照并用后台点击结果，不要反复截主窗口。若仍需确认聊天对象、已有草稿或光标，优先用最新视频帧（可裁剪放大）合并核对；`key` 被拒时检查是否需要最新控件令牌或焦点，不要盲目反复回车。
2. **核对光标并输入。** `focused:true` 只证明窗口在前台。用最新视频帧或已有窗口图同时核对聊天对象、已有草稿和输入光标。已有光标时不要再点击。看不到光标时，可按第 2 节点击输入框一次，再用更新后的画面确认；仍不能确认就停止并请用户点击输入框。不要向密码框、禁用控件或位置不明的光标输入。
   - **Windows：** 通过 `activate` 或由用户将微信目标窗口置前。用返回的快照或最新 `window_state({target})` 确认 `focused:true`，即便 `elements:[]`，也可调用 `type({ target, snapshotId, mode:"foreground", method:"unicode", text })`。省略 `elementToken`、`x` 和 `y`，不要编造令牌。
   - **macOS：** 用最新控件树中 `AXWindow` 的 `elementToken` 调用 `type({ target, snapshotId, elementToken, mode:"foreground", method:"unicode", text })`。
   - 每批最多 16 个 UTF-16 单元，不使用剪贴板，不按回车。`posted` 只表示已投递的字符数。失焦、部分投递或取消时停止，核对现有草稿，不重放、不发送。
3. **核对草稿。** 控件树无法回读时，用最新视频帧（可裁剪放大）或已有截图同时核对聊天标题和完整草稿，不要为核对草稿新增窗口截图。与原有草稿对比，避免把旧文字当作本次结果。只要求输入或测试时到此停止；对象或内容不符时不要发送。
4. **核对发送结果。** 仅在用户要求发送且已核对草稿时提交一次。Windows 用最新视频帧定位“发送”按钮，配无截图快照和 `coordinateSpace:"video-frame"` 点击；没有视频流时用窗口截图坐标。Windows 不可省略令牌发送回车。macOS 也可以用最新 `snapshotId` 发送窗口级回车，省略 `elementToken`。界面更新后用最新视频帧核对新增的己方消息气泡；已有同文气泡不能证明本次发送成功。只有没有可用视频流或画面不足以判断时才补一张窗口截图。
