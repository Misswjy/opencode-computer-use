# opencode-computer-use

[OpenCode V2](https://opencode.ai) 的本地桌面插件。按应用授权，在后台启动应用、观察指定窗口并操作控件。

**Windows 11 x64 和 macOS Apple Silicon** 共有 15 个相同的工具：窗口观察和后台操作共 8 个，另有独立主屏截图、3 个无音频 WebRTC 视频流工具和 3 个实时 Agent 工具。Windows 另有微信窗口还原和置前工具 `activate`。点击、插入、按键和滚动支持显式前台模式。

**Windows 安装：** 从 [v0.5.1 发布页](https://github.com/Misswjy/opencode-computer-use/releases/tag/v0.5.1) 下载 `win32-x64.zip` 和对应的 `.sha256`，按 [Windows 安装指南](./docs/windows.md)校验并构建。视频流和实时 Agent 需要另外安装含 `libx264` 的 FFmpeg，普通窗口工具和截图可独立使用。

## 让 AI 帮你安装

把下面的提示词复制给能操作本机终端和配置文件的 AI：

```text
请阅读 https://raw.githubusercontent.com/Misswjy/opencode-computer-use/main/docs/install-ai.md
并按本机平台安装 opencode-computer-use v0.5.1，配置到当前用户的 OpenCode V2。
如果已在项目仓库中，直接读取本地 docs/install-ai.md。请保留现有配置和权限，安装后验证插件加载，告诉我还需要手动开启哪些系统权限。
```

[AI 安装指南](./docs/install-ai.md) · [Windows 手动安装](./docs/windows.md) · [macOS 手动安装](./docs/macos.md)

## 用 npm 安装（macOS）

需要原生 arm64 Node.js、npm、Xcode Command Line Tools 和 OpenCode V2。**请使用下方完整 GitHub Release URL**。npm 上的无作用域同名包属于其他项目，不要直接运行 `npm install opencode-computer-use`。

```sh
(
  set -e
  dest="$HOME/.local/share/opencode-plugins/opencode-computer-use-0.5.1-npm"
  npm install --prefix "$dest" --no-save --include=optional --ignore-scripts --no-audit --no-fund \
    https://github.com/Misswjy/opencode-computer-use/releases/download/v0.5.1/opencode-computer-use-0.5.1-darwin-arm64.tar.gz
  cd "$dest/node_modules/opencode-computer-use"
  ./build.sh
  ./bin/cua-helper status
  node -p 'require("node:url").pathToFileURL(process.cwd()).href'
)
```

把最后输出的 `file:` URL 填入[加载与授权](#加载与授权)的 `plugins` 数组，再合并三条权限规则。保留整个 `dest` 目录，插件依赖也安装在其中。此方式不需要单独安装 Bun。

也可[下载 macOS 发布包和 SHA-256 校验文件](https://github.com/Misswjy/opencode-computer-use/releases/latest)，按[手动安装指南](./docs/macos.md)使用 Bun 锁定依赖。从旧版升级时，请先核对已保存的 `desktop` 应用授权，它们也适用于后台输入。

设计和验收标准见[macOS 与 Windows 桌面操作重写方案](./docs/rewrite-plan.md)。常规桌面操作使用 Cua Driver，微信前台逐字输入由各平台的 helper 执行。无音频 WebRTC 实时视频流的演进方案见[实时视频流方案](./docs/realtime-video-webrtc.md)；单次工具调用内的实时观察—决策—操作—验证闭环见[实时 Agent Runtime 设计方案](./docs/realtime-agent-runtime.md)。

## 从仓库构建

安装 [Bun](https://bun.sh)（验证版本 1.3.11）和 OpenCode V2。在仓库根目录安装依赖，保留与系统和架构匹配的可选原生包：

```sh
bun install --frozen-lockfile
```

### Windows 11 x64

在当前登录用户的交互桌面中运行 Windows 版 OpenCode 服务。构建脚本使用 Windows 自带的 .NET Framework 4.x C# 编译器和 WinMetadata。

```powershell
bun run build:windows
.\bin\cua-helper.exe status
```

`status` 返回交互桌面状态、会话编号和进程完整性级别。`interactive` 应为 `true`。如需视频，可将 `ffmpeg.exe` 放入插件的 `bin` 目录。插件依次查找 `FFMPEG_PATH`、`bin/ffmpeg.exe` 和服务的 `PATH`。

### macOS Apple Silicon

需要 Xcode Command Line Tools。脚本编译 Swift helper 并执行 ad-hoc 签名。

```sh
./build.sh
./bin/cua-helper status
```

在“系统设置 → 隐私与安全性”中，为**实际运行 OpenCode 服务的宿主**授予辅助功能（控件树和输入）和屏幕录制（截图）权限。`status` 只反映 helper 的权限，插件通过 SDK 在服务进程内另行检查。

## 加载与授权

在 OpenCode 的 `opencode.json` 或 `opencode.jsonc` 中合并以下配置，路径指向构建好的**插件目录**。可在该目录运行 `bun -e 'console.log(Bun.pathToFileURL(process.cwd()).href)'` 获取 URL。Windows 示例路径为 `file:///C:/opencode-computer-use`。

```json
{
  "plugins": ["file:///Users/me/opencode-computer-use"],
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" },
    { "action": "desktop_foreground", "resource": "*", "effect": "ask" },
    { "action": "desktop_display", "resource": "primary", "effect": "ask" }
  ]
}
```

插件 ID 为 `computer-use`。若已放在自动发现的插件目录中，只需配置权限。**启动、观察、后台输入、窗口视频流和实时 Agent 共用 `desktop` 应用授权。** 过去保存的应用规则也适用于后台操作。前台输入额外检查 `desktop_foreground`，主屏截图和主屏视频流只检查 `desktop_display`。OpenCode 使用最后一条匹配的规则，以上三条应放在通配允许规则之后。应用权限的资源是已核实的 `appId`：

| 平台 | 资源 |
|---|---|
| macOS | Bundle ID，如 `com.apple.calculator` |
| Windows 打包应用 | `win32:aumid:<AppUserModelID>` |
| Windows 经典应用 | `win32:exe:<进程映像的规范化绝对路径>` |

应用名称和 PID 只用于查找。匹配到多个身份时返回候选，请指定 `appId` 或 PID。密码管理器、系统设置和凭据界面等[敏感应用](./src/helper.ts)在询问前被拒绝。授权通过后，插件排队并复核进程、启动时间和窗口归属。

## 使用

例如，打开计算器后向 OpenCode 提问：“请在后台用计算器算 123 + 456，读回结果并附上这个窗口的截图。” 如果有多个窗口，先从列表选择一个。

| 工具 | 参数与结果 |
|---|---|
| `desktop_windows` | 必填 `app`，支持运行中的应用名称、`appId` 或 PID。返回每个窗口的 `target`、标题、宽高、可见和最小化状态。 |
| `desktop_window_state` | 必填 `target`。默认读取 AX / UIA 树并刷新 `snapshotId`，不截图；可选 `query`、`maxDepth`、`maxElements`。设置 `includeScreenshot: true` 同时取图，再设置 `includeTree: false` 则只取图。该窗口视频流已连接时，响应会附带 `videoFrame` 帧尺寸提示，可用无截图快照配合 `video-frame` 坐标操作。 |
| `desktop_launch` | `app` 为应用名称或 `appId`，优先复用运行中的实例并列出窗口。Windows 打包应用须先手动打开。不接受 PID、裸路径或启动参数。 |
| `desktop_activate` | 仅 Windows 桌面版微信，传 `target` 和 `mode:"foreground"`。请求还原并置前指定窗口，核对焦点后返回最新快照。 |
| `desktop_click` | 左键单击，指定 `elementToken` 或像素 `x,y`。像素默认是窗口截图坐标（`window-image`）；窗口视频流已连接时也可传 `coordinateSpace:"video-frame"`，用最新视频帧原生像素坐标配最新 `snapshotId`。前台像素单击可加 `modifiers:["shift"]`。macOS Electron 后台仅支持令牌，Windows Chromium 拒绝后台点击。 |
| `desktop_type` | 用 `elementToken` 指定编辑控件，在插入点输入 `text`（Windows 仅前台 UIA Edit）。微信自绘输入框可显式选择前台 `method:"unicode"` 逐字输入，Windows 省略令牌，macOS 传 `AXWindow` 令牌。 |
| `desktop_set_value` | 用 `elementToken` 指定控件，以字符串 `value` 替换整个值。支持滑块等控件；macOS 原生单行文本框暂不支持。 |
| `desktop_key` | 指定 `combo` 和 `elementToken`，如 `left`、`return`。macOS 可省略令牌，向指定窗口发送窗口级按键或快捷键。Windows 必须提供控件令牌，后台仅单键，前台另支持 Ctrl+A/C/V/X/Y/Z 和 Shift+方向键/Home/End。 |
| `desktop_scroll` | `direction` 为 `up/down/left/right`，`amount:1`，`by` 为 `line` 或 `page`。Windows 后台仅支持可滚动控件令牌和 `page`，前台仅像素 `x,y`。macOS 两种定位均可用。像素也支持 `coordinateSpace:"video-frame"`。 |
| `desktop_screenshot` | 必须指定 `mode:"foreground", display:"primary"`，返回整个主屏的 `desktop-image`，可能包含其他应用。没有窗口快照，不能用于输入。 |
| `desktop_stream_start` | 二选一：`target` 或 `display:"primary"`；可选 `fps`（1–30，默认 15）、`maxWidth`/`maxHeight`（偶数，最大 1280×720）、`bitrateKbps`（默认 2500）、`adaptiveBitrate`（默认 false）。返回 `streamId`、`signalingUrl`、`previewUrl`、`token`；窗口流还返回 `coordinateSpace`（帧尺寸、窗口图像网格与映射比例）。同一会话的新流会替换旧流。 |
| `desktop_stream_status` | 可选 `streamId`。返回当前会话的视频流状态、连接状态、分辨率、当前码率、控制通道状态、实测吞吐（`throughput.sentFps`/`sentKbps`）与发送统计。 |
| `desktop_stream_stop` | 可选 `streamId`。停止指定流或当前会话全部活跃流，释放采集进程、WebRTC 连接和本机信令端口。 |
| `desktop_realtime_run` | 必填 `target`、`goal`；`model` 为 `{ providerID, modelID }`，省略时默认使用当前对话模型，再回退到插件选项 `realtime.defaultModel`；可选 `fps`（默认 5）、`maxSteps`（默认 30）、`timeoutMs`（默认 120000）、`background`（默认 false）。`background:true` 在授权、建流和首帧完成后返回 `{ runId, status:"running" }`，结束时向原会话注入 synthetic 结果并唤醒，运行期间在 Desktop 输入框上方显示可停止的“后台实时运行”胶囊；默认等待结束并返回状态、步数、摘要、停止原因与动作日志。 |
| `desktop_realtime_status` | 可选 `runId`；按运行返回阶段、步数、最近动作、帧序号、模型连接状态与停止原因，省略时列出当前会话的运行记录。 |
| `desktop_realtime_stop` | 可选 `runId`；停止指定运行或当前会话全部活跃实时运行，并释放视频流、ffmpeg 解码进程与模型请求。 |

点击、插入、赋值、按键、滚动都必须传入同一窗口的 `target` 和最新 `snapshotId`。省略 `mode` 即后台操作。控件令牌和坐标不能混用。拖拽尚未开放。

实时视频流只包含 H.264 视频轨，不请求麦克风权限。信令服务和预览页只监听 `127.0.0.1`，每次启动生成随机 token。在本机浏览器打开 `previewUrl` 查看画面和连接指标；请勿分享该地址。同一流只保留一个接收端。普通流在会话空闲、目标关闭或身份变化时停止。主屏流可能包含其他应用，不能用于窗口输入。

窗口流连接后，用 `window_state({ target })` 刷新 `snapshotId`，再传 `coordinateSpace:"video-frame"` 和最新原始帧内的 `x,y`。Windows Graphics Capture 按 HWND 采集窗口。Windows 使用 DWM 物理边界定位；若只有控件树快照，插件在像素投递前会补取一次 Driver 所需的窗口图，仅用于本机定位校验。窗口尺寸或 DPI 变化后须重新观察并启动流。

WebRTC 对端建立后会打开 `control` DataChannel：服务端发送 `ready`、`frame`（帧序号、关键帧标记、时间戳、字节数）等 JSON 事件；客户端可发送 `request_keyframe`、`set_bitrate`（`bitrateKbps`，手动设置后关闭自动码率）、`ping`、`get_stats`。`adaptiveBitrate: true` 时按 WebRTC 带宽估计在 300 kbps 到初始码率之间自动调整。

**实时 Agent** 在开始时一次性申请应用授权，随后每步刷新窗口快照，将目标窗口的 JPEG、控件摘要、目标和最近动作发送给配置的视觉模型。请先确认模型提供方及内容范围。模型每步只可输出一个白名单动作。两端支持 `click`、`scroll`、`key`、`wait`、`done`；macOS 另支持编辑控件 `type`。Windows 后台允许控件或帧像素单击、UIA 翻页、控件单键及明确要求的 `set_value` 整值替换。两端的微信实时运行在启动时额外申请 `desktop_foreground`，仅 `type` 的 `method:"unicode"` 使用前台，Windows 微信需在运行前置前。模型输出非法时运行时要求修正一次，未通过校验的动作不会投递。

第一版模型适配器为 OpenAI 兼容 Chat Completions 图像输入接口。凭证不落盘、不写入日志，按以下顺序读取：`realtime.providers[providerID]` 或 `realtime.{baseUrl,apiKey}`、OpenCode 已配置 provider 的 `baseURL/apiKey`（来自插件 provider inventory 与 `opencode.json`）、`OPENCODE_REALTIME_BASE_URL`/`OPENCODE_REALTIME_API_KEY`、`<PROVIDER_ID>_BASE_URL`/`<PROVIDER_ID>_API_KEY`（如 `OPENAI_API_KEY`、`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY` 等常见 provider 密钥）。默认模型解析顺序为：显式 `model`、当前对话模型、插件选项 `realtime.defaultModel`。`background:true` 的实时运行由插件进程持有，授权、窗口流与结果唤醒均不依赖外部 shell；Desktop 会在原会话输入框上方显示后台实时运行胶囊并可单独停止；`session.idle` 等普通生命周期事件不会终止活跃后台运行，`session.deleted`、插件卸载或 `realtime_stop` 会统一停止并清理。微信逐字输入后等待画面验证，重复输入或重复删除/清空会被拦截；中断时实时运行立即停止，已投递的文字可能仍在草稿中，请先核对。其他停止条件见[实时 Agent 设计](./docs/realtime-agent-runtime.md#8-权限与安全)。

为降低视觉模型成本，运行时每步只保留最新一帧 JPEG，并用 32×32 灰度缩略图差异（默认阈值 `0.01`，无法解码时回退 JPEG 字节哈希）做帧去重：画面未变化时先等待最多 `realtime.unchangedWaitMs`（默认 400ms）的新变化帧；仍无变化则不重复向模型附图片，只发送文本状态与最近动作结果。视频解码不再额外抽帧，跟随画面变化帧；动作后直接读取最新帧，只有微信草稿核对才额外等待下一帧。思考模式保持模型/接口默认开启，可用 `realtime.thinking`、`realtime.reasoningEffort` 或 `realtime.extraBody` 显式调整；`max_tokens` 默认 2048，避免推理占用导致没有动作输出；动态送模帧率只在模型本身很慢时降速，画面静止不再降帧；可用 `realtime.frameDedupe:false`、`realtime.dynamicFps:false` 或对应阈值/等待时间选项调整。

`src/stream-client.ts` 提供可复用的 WebRTC 订阅客户端（H.264 RTP 重组为 Annex B 访问单元、控制通道 API、帧事件与状态）；仓库附带本机 CLI：

```sh
# 保存原始 H.264 Annex B 流
bun run stream:client "http://127.0.0.1:<port>/?token=<token>" \
  --duration 5 --output capture.h264 --request-keyframe --ping --json

# 只读看屏桥接：解码为限速 JPEG 最新帧（需要 FFmpeg）
bun run stream:frames "http://127.0.0.1:<port>/?token=<token>" \
  --fps 2 --max-width 960 --duration 5 --latest latest.jpg --out-dir frames --json
```

`src/frame-bridge.ts` 的 `FrameBridge` 接收 `StreamClient` 帧，经 `ffmpeg` 单线程低延迟解码为 JPEG（首帧立即输出、后续按 `fps` 节流，可限制最大宽度），适合把最新截图交给视觉模型或调试画面；未安装 `ffmpeg` 时可通过 `FFMPEG_PATH` 或 `--ffmpeg` 指定。输出文件也可用 `ffprobe` 检查。`StreamClient` 与 `FrameBridge` 只消费视频流与控制事件，不执行键鼠输入。

仓库附带两个配套技能：基础窗口观察、按需截图和操作工作流 [`skills/computer-use/SKILL.md`](./skills/computer-use/SKILL.md)，以及 WebRTC 视频流、视频帧坐标和实时 Agent 工作流 [`skills/computer-use-realtime/SKILL.md`](./skills/computer-use-realtime/SKILL.md)。将 `skills/computer-use` 和 `skills/computer-use-realtime` 复制到 OpenCode 全局或项目的 `skills/` 目录即可使用，步骤见[安装配套技能](./docs/macos.md#安装配套技能)。

```text
desktop_windows(app="计算器")
desktop_window_state(target=<选中的 target>)
desktop_click(target=<同一 target>, snapshotId=<最新快照>, elementToken=<该快照中按钮的令牌>)
desktop_window_state(target=<同一 target>, includeScreenshot=true)
```

- 在 Code Mode 中使用 `tools.desktop.click({ target, snapshotId, elementToken })` 等具名工具。每次向 Driver 投递输入后重新观察，再进行下一步。`effect:"unverifiable"` 或取消、超时时先回读，不自动重放；`confirmed` 也不代表已保存或提交。
- `target` 包含 `appId`、`pid` 和十进制字符串 `windowId`。原样传递，不要把窗口 ID 转成 JavaScript 数字。
- `elements` 包含可定位的控件及其 `elementToken`，`observations` 包含只读文本等信息。默认最多 120 个节点，文本预算约 30 KB。若 `truncated` 为 `true`，可用 `query` 缩小范围；若 `degraded` 为 `true`，请结合截图核实。
- 每次读取都会生成新的 `snapshotId`，即使只截图也会替换本会话内该窗口的上次快照。截图以文件内容返回，最长边 1280 像素，以约 80 KB 为压缩目标。`image.coordinateSpace` 为 `window-image`，原点是窗口图像左上角。
- `window_not_ready` 表示应用暂无可用窗口；`target_changed` 时请重新列出窗口；`window_not_visible` 表示目标窗口已隐藏、最小化或不在当前屏幕，若窗口仍存在请用户先手动显示窗口；`window_geometry_unavailable` 表示无法核对窗口尺寸或所在屏幕 DPI，可能窗口被移出屏幕，应停止输入并请用户移回窗口。窗口截图不可用时不会自动还原窗口。`driver_unavailable` 会列出宿主架构和所需包版本，请在对应平台重新检查依赖。

### 前台操作和红蓝光提示

用户同意接管后，向 `click`、`type`、`key` 或 `scroll` 显式传入 `mode:"foreground"`，额外检查 `desktop_foreground`。前台输入可能移动鼠标或使用真实键盘，前台插入限一批普通文本（最多 16 个 UTF-16 单元，不含回车、换行、Tab）。

- Windows 由用户先将目标窗口置前。桌面版微信也可经授权后单独调用 `tools.desktop.activate({target, mode:"foreground"})` 还原最小化窗口并置前，成功返回 `focused:true` 和新快照。隐藏到托盘且未最小化的窗口需手动打开。插件在投递前核对前台 HWND、所属进程、快照和 DPI，像素操作还核对落点的顶层窗口。
- macOS 在获得独立前台授权并排队后，尝试把目标窗口置前，再核对系统前台 PID 和 AX 焦点窗口。
- 遇到 `target_focus_unconfirmed` 时立即停止输入，手动点击目标窗口，再重新观察；同应用的另一个窗口也不算匹配。不要自动重放、连续截图或改用其他方式重试。弹窗和搜索结果需要单独观察并使用自己的快照。

**微信逐字输入。** 自绘聊天框没有暴露编辑控件时，先从最新视频帧或窗口图核对聊天对象、草稿和光标位置。Windows 桌面版微信（`win32:exe:` 对应 `Weixin.exe` 或 `WeChat.exe`）置前后，取最新 `snapshotId`，确认 `focused:true`，省略 `elementToken`：

```js
await tools.desktop.type({
  target, snapshotId, mode: "foreground", method: "unicode", text: "中文测试",
})
```

macOS 微信（`com.tencent.xinWeChat`）需额外传入最新控件树中 `AXWindow` 的 `elementToken`：

```js
await tools.desktop.type({
  target, snapshotId, elementToken, mode: "foreground", method: "unicode", text: "中文测试",
})
```

两端 helper 按字符发送 Unicode 键盘事件，间隔 150 毫秒，每个字符前复核前台进程和窗口。Windows 使用 `SendInput`，同一字符的 UTF-16 代理对一起投递。全程不使用剪贴板，不按回车。`posted` 仅表示已完整投递的字符数；`partial:true` 表示最后一个字符的事件只投递了一部分。请用新画面核对草稿，失焦或中断后不要重放。仅在用户明确要求发送且对象和草稿无误时，另行提交一次；Windows 可用视频帧定位“发送”按钮。省略 `method` 仍要求编辑控件。

Shift 单击仅支持 `mode:"foreground"`、`modifiers:["shift"]` 和当前窗口截图的 `x,y`，不能搭配控件令牌。拖拽和多批次前台文本在 Driver 0.76.2 取消后仍会继续投递，见[前台中断验收记录](./docs/rewrite-plan.md#macos-p3-验收2026-12-16)。

后台操作或窗口流显示蓝色边缘和顶部提示；前台操作和主屏观察为红色。执行带像素坐标的点击或滚动时，提示浮层还会显示虚拟鼠标指针：箭头从上一个动作位置平滑移向目标并显示波纹，不移动系统真实光标、不抢焦点，也不出现在主屏截图中。切换工具、等待授权或会话结束时结束当前操作提示，仍在运行的视频流保留提示。主屏截图时暂时隐藏提示和虚拟指针。

## 打包与发布验收

在已安装开发依赖的仓库根目录运行：

```sh
# Windows 11 x64
bun run pack:windows
bun run test:release:windows

# macOS Apple Silicon
bun run pack:macos
bun run test:release:macos
```

`pack` 命令使用 Windows 或 macOS 自带的 bsdtar，在 `dist/` 生成目标平台源码包（Windows ZIP / macOS tar.gz）和 SHA-256 校验文件，并核对解包内容。两个源码包都包含锁文件、插件与平台 helper 源码、构建脚本、技能、许可声明和安装指南。编译与 `test:release` 需要在目标平台执行。

`test:release` 验收已有包：核对校验和与文件清单，在含中文和空格的独立目录安装生产依赖、编译，启动隔离 OpenCode 服务验证后台读写、权限、工具目录、卸载及重载，再移出临时副本的原生包检查诊断。可在命令后传 CLI 绝对路径。

## 开发与验证

```sh
bun run typecheck
bun test
```

在本机交互桌面构建好 helper 后，可分别运行真机验收：

```sh
bun run test:desktop
bun run test:background
```

- `test:desktop` 启动隔离的 OpenCode 服务和本地模型响应桩，验证共享授权拒绝和允许、Code Mode 读写、双窗口控件及截图、重载、快照失效和应用回读。若 `opencode` 不在 PATH，将 CLI 可执行文件的绝对路径作为第一个参数传入。接入副屏时 B 窗口放在副屏；缺少副屏、Retina 或 Windows 100% / 150% 混合 DPI 时会打印对应的 `SKIP`。
- `bun run test:foreground` 在同一个 WinForms 或 AppKit 实例上验证前后台操作、错窗拒绝、组合键、Shift 单击及滚动，再用灰色测试板覆盖主屏，核对模型桩收到的主屏截图及边缘颜色。
- `bun run test:foreground:driver` 验证 Shift 单击、单批文本和组合键中断及按键释放。macOS 另直接测量 Driver 拖拽和 512 字输入的取消行为。**两项前台测试都会使用真实键鼠，运行期间请暂停操作。**
- Windows 安装 FFmpeg 后，`bun run test:video:windows` 验证窗口流解码、关键帧、码率切换和缩放失效；显式加 `--display` 才会覆盖主屏并采集灰色测试板。`bun run test:agent:windows` 用隔离 OpenCode 服务和本地模型桩验证窗口 JPEG、帧坐标点击、UIA 赋值、翻页与清理，可在命令后传 CLI 路径。
- `test:background` 在独立 Bun 进程中调用已注册的工具，操作测试程序的 B 窗口，核对应用回调、控件回读和 A 窗口状态。Windows 分别运行 WinForms 与 WPF，包含长文本赋值中断；macOS 使用 AppKit，需另核对运行 Bun 的宿主权限。AppKit 内部激活通知只计数；若 NSWorkspace 确认测试应用成为系统前台，验收失败。
- macOS 真实并行输入：运行 `bun run test:typing`，在专用窗口中用英文输入法手打 `1234567890`，连续重复 30 秒。首个数字开始计时，不回车、不粘贴、不移动鼠标。脚本比对按键和文本，核对后台操作回读。前台编辑器失焦、鼠标移动或后台窗口置前均判失败。详见 [macOS 验收记录](./docs/rewrite-plan.md#macos-真机验收2026-12-16)。
- Windows 上，若已安装 .NET 10 x64 SDK，可用 `bun run test:background --winui` 单独验证 WinUI 3。首次运行从 NuGet 还原依赖，测试程序构建到临时目录。
- Windows 可另运行 `bun run test:electron "C:\path\to\electron.exe"`。传入独立的 Electron x64 运行时（已验证 45.7.0），脚本使用临时用户目录，创建两个重叠窗口，检查遮挡下的截图、焦点、输入事件和实际滚动位置。
- macOS 可运行 `bun run test:electron "/path/to/Electron.app/Contents/MacOS/Electron"`，使用独立的 Electron 45.7.0 arm64 运行时。两个窗口分开放置，核对 AX、截图、网页事件、列表滚动和焦点。

`bun test` 会运行流协议解析、WebRTC loopback、权限和生命周期单元测试，以及实时 Agent Runtime 的假模型闭环、非法动作重试、停止/超时清理、坐标映射与无截图断言；不会启动真实窗口；真实屏幕采集需要本机屏幕录制权限。当前 Windows 实测结果和限制见[重写方案](./docs/rewrite-plan.md#可复现验收与-p2-限制2026-12-15)。

`index.ts` 负责插件生命周期，`src/desktop.ts` 负责工具契约、授权和队列，`src/driver.ts` 负责 SDK、图像与快照，`src/actions.ts` 负责动作参数和结果映射，`src/stream.ts` 负责无音频 WebRTC 视频流、会话生命周期和发送统计，`src/stream-client.ts` 负责消费端订阅与控制通道，`src/frame-bridge.ts` 负责把视频帧解码为 JPEG。`src/realtime/` 包含模型适配、动作白名单、去重及实时循环。两端 helper 核对身份、窗口尺寸、焦点及权限，配合 `src/activity.ts` 绘制桌面提示。Windows 使用 WGC 和 FFmpeg，macOS 使用 ScreenCaptureKit 和 VideoToolbox。构建产物位于 `bin/`。

历史实验：[macOS 后台操作](./docs/background-computer-use.md) · [Cua Driver 对照](./docs/cua-driver-macos.md) · [桌面提示设计](./docs/activity-glow.md)

## 许可

[MIT](./LICENSE) · [Cua Driver 与原生运行时许可说明](./THIRD_PARTY_NOTICES.md)
