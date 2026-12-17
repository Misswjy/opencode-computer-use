# opencode-computer-use

[OpenCode V2](https://opencode.ai) 的本地桌面插件。按应用授权，在后台启动应用、观察指定窗口并操作控件。

**macOS Apple Silicon** 提供 15 个工具：窗口观察和后台操作共 8 个，另有独立的主屏截图、3 个无音频 WebRTC 实时视频流工具，以及 3 个单次调用内闭环的实时 Agent Runtime 工具。点击、插入、按键和滚动支持显式前台模式。Windows 11 x64 暂未发布。

## 让 AI 帮你安装

把下面的提示词复制给能操作本机终端和配置文件的 AI：

```text
请阅读 https://raw.githubusercontent.com/Misswjy/opencode-computer-use/main/docs/install-ai.md
并按文档在这台 Mac 上安装 opencode-computer-use，配置到当前用户的 OpenCode V2。
如果已在项目仓库中，直接读取本地 docs/install-ai.md。请保留现有配置和权限，安装后验证插件加载，告诉我还需要手动开启哪些系统权限。
```

[查看 AI 安装指南](./docs/install-ai.md) · [手动安装与首次验证](./docs/macos.md)

## 用 npm 安装

需要原生 arm64 Node.js、npm、Xcode Command Line Tools 和 OpenCode V2。**请使用下方完整 GitHub Release URL**。npm 上的无作用域同名包属于其他项目，不要直接运行 `npm install opencode-computer-use`。

```sh
(
  set -e
  dest="$HOME/.local/share/opencode-plugins/opencode-computer-use-0.4.1-npm"
  npm install --prefix "$dest" --no-save --include=optional --ignore-scripts --no-audit --no-fund \
    https://github.com/Misswjy/opencode-computer-use/releases/download/v0.4.1/opencode-computer-use-0.4.1-darwin-arm64.tar.gz
  cd "$dest/node_modules/opencode-computer-use"
  ./build.sh
  ./bin/cua-helper status
  node -p 'require("node:url").pathToFileURL(process.cwd()).href'
)
```

把最后输出的 `file:` URL 填入[加载与授权](#加载与授权)的 `plugins` 数组，再合并三条权限规则。保留整个 `dest` 目录，插件依赖也安装在其中。此方式不需要单独安装 Bun。

也可[下载 macOS 发布包和 SHA-256 校验文件](https://github.com/Misswjy/opencode-computer-use/releases/latest)，按[手动安装指南](./docs/macos.md)使用 Bun 锁定依赖。从旧版升级时，请先核对已保存的 `desktop` 应用授权，它们也适用于后台输入。

设计和验收标准见[macOS 与 Windows 桌面操作重写方案](./docs/rewrite-plan.md)。常规桌面操作使用 Cua Driver，macOS 微信前台逐字输入由 Swift helper 执行。无音频 WebRTC 实时视频流的演进方案见[实时视频流方案](./docs/realtime-video-webrtc.md)；单次工具调用内的实时观察—决策—操作—验证闭环见[实时 Agent Runtime 设计方案](./docs/realtime-agent-runtime.md)。

## 从仓库构建

安装 [Bun](https://bun.sh)（验证版本 1.3.11）和 OpenCode V2。在仓库根目录安装依赖，保留与系统和架构匹配的可选原生包：

```sh
bun install --frozen-lockfile
```

### Windows 11 x64

使用本机交互桌面中的 Windows 版 OpenCode 服务。构建脚本使用 Windows 自带的 .NET Framework 4.x C# 编译器和 Win32 API。

```powershell
.\build.ps1
.\bin\cua-helper.exe status
```

如果 PowerShell 默认禁止直接运行本地脚本，可用 `bun run build:windows`。`status` 返回交互桌面状态、会话编号和进程完整性级别。`interactive` 应为 `true`。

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

插件 ID 为 `computer-use`。若已放在自动发现的插件目录中，只需配置权限。**启动、观察、后台输入和窗口视频流共用 `desktop` 应用授权。** 过去保存的应用规则也适用于后台操作。macOS 前台输入额外检查 `desktop_foreground`，主屏截图和主屏视频流只检查 `desktop_display`。OpenCode 使用最后一条匹配的规则，以上三条应放在通配允许规则之后。应用权限的资源是已核实的 `appId`：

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
| `desktop_click` | 左键单击，指定 `elementToken` 或像素 `x,y`。像素默认是窗口截图坐标（`window-image`）；该窗口视频流已连接时也可传 `coordinateSpace:"video-frame"`，用最新视频帧原生像素坐标配最新无截图快照的 `snapshotId`。macOS 前台像素单击可加 `modifiers:["shift"]`。macOS Electron 后台仅支持令牌，Windows Chromium 拒绝后台点击。 |
| `desktop_type` | 用 `elementToken` 指定编辑控件，在插入点输入 `text`。仅 macOS 支持，网页输入框可能拒绝。微信前台可显式选择 `method:"unicode"` 逐字输入。 |
| `desktop_set_value` | 用 `elementToken` 指定控件，以字符串 `value` 替换整个值。支持滑块等控件；macOS 原生单行文本框暂不支持。 |
| `desktop_key` | 指定 `combo` 和 `elementToken`，如 `left`、`return`；macOS 可省略 `elementToken`，向后台指定窗口发送窗口级按键或快捷键（如 `cmd+t`）。macOS 还支持 `shift+left` 等组合键，Windows 仅支持单键且必须提供控件令牌。 |
| `desktop_scroll` | 指定 `elementToken` 或像素 `x,y`（同样支持 `coordinateSpace:"video-frame"`），`direction` 为 `up/down/left/right`，`amount:1`，`by` 为 `line` 或 `page`。Windows 仅支持可滚动控件令牌和 `page`。 |
| `desktop_screenshot` | 仅 macOS。必须指定 `mode:"foreground", display:"primary"`，返回整个主屏的 `desktop-image`，可能包含其他应用。没有窗口快照，不能用于输入。 |
| `desktop_stream_start` | 仅 macOS。二选一：`target` 或 `display:"primary"`；可选 `fps`（1–30，默认 15）、`maxWidth`/`maxHeight`（偶数，最大 1280×720）、`bitrateKbps`（默认 2500）、`adaptiveBitrate`（默认 false）。启动无音频的 H.264 实时视频流，返回 `streamId`、`signalingUrl`、`previewUrl`、`token`；窗口流还返回 `coordinateSpace`（`frame:"video-frame"`、帧 `width/height`、窗口图像网格 `windowImage` 与映射 `scale`）。立即返回，不创建快照。窗口流复用 `desktop` 授权，主屏流复用 `desktop_display` 授权。同一会话的新流会替换旧流，目标变化或会话结束时自动停止。 |
| `desktop_stream_status` | 仅 macOS。可选 `streamId`。返回当前会话的视频流状态、连接状态、分辨率、当前码率、控制通道状态、实测吞吐（`throughput.sentFps`/`sentKbps`）与发送统计；流停止或失败后保留最后状态。 |
| `desktop_stream_stop` | 仅 macOS。可选 `streamId`。停止指定流或当前会话全部活跃流，并释放采集进程、WebRTC 连接和本机信令端口。 |
| `desktop_realtime_run` | 仅 macOS。必填 `target`、`goal`，`model` 为 `{ providerID, modelID }`（可省略并使用插件选项 `realtime.defaultModel`）；可选 `fps`（默认 2）、`maxSteps`（默认 30）、`timeoutMs`（默认 120000）、`background`（默认 false）。在单次工具调用内启动窗口流与进程内帧源，循环执行“取最新帧 → 模型输出 JSON 动作 → 校验白名单/边界 → 无截图 `window_state` 刷新 `snapshotId` → 后台执行 → 等待下一帧验证”。`background:true` 时在授权、建流和首帧完成后立即返回 `{ runId, status:"running" }`，结束时由插件向原会话注入 synthetic 结果消息自动唤醒，运行不再随工具调用或 `session.idle` 清理而终止，可用 `realtime_status`/`realtime_stop` 管理；默认 false 则等待结束。开始时一次性申请该窗口的 `desktop` 授权，后续动作不重复询问；像素动作使用 `video-frame` 坐标并复用现有坐标映射。返回 `runId`、`status`（`done`/`stopped`/`timeout`/`max_steps`/`failed`）、`steps`、`summary`、`lastFrameSeq`、`stopReason` 与动作日志。支持 `click`、`scroll`、`type`、`key`、`wait`、`done`，仅后台操作，非法动作会要求模型重试一次且不执行输入。 |
| `desktop_realtime_status` | 仅 macOS。可选 `runId`；按运行返回阶段、步数、最近动作、帧序号、模型连接状态与停止原因，省略时列出当前会话的运行记录。 |
| `desktop_realtime_stop` | 仅 macOS。可选 `runId`；停止指定运行或当前会话全部活跃实时运行，并释放视频流、ffmpeg 解码进程与模型请求。工具调用取消、会话删除、插件卸载、超时、窗口变化、敏感应用和连续动作失败也会触发清理。 |

点击、插入、赋值、按键、滚动都必须传入同一窗口的 `target` 和最新 `snapshotId`。省略 `mode` 即后台操作。控件令牌和坐标不能混用。拖拽尚未开放。

实时视频流只包含视频轨（H.264 Constrained Baseline），**不创建音频轨，也不请求麦克风权限**。信令服务和预览页只监听 `127.0.0.1` 并使用每次启动随机生成的 token；在浏览器打开 `previewUrl` 即可查看画面与连接指标。视频流不会生成 `snapshotId`，输入仍须通过 `window_state` 获取最新快照。窗口流连接后，画面核对使用最新视频帧；`window_state` 不带截图即可刷新 `snapshotId`，`click`/`scroll` 传 `coordinateSpace:"video-frame"` 和最新帧内的 `x,y`，插件按 `coordinateSpace` 元数据换算到窗口图像网格，因此有视频流时不再需要窗口截图。流与 `sessionID` 绑定；运行中会定期复核窗口身份，目标关闭、更换或应用变为敏感应用时停止。主屏流会持续读取整个主屏，可能包含其他应用，不能用于窗口输入。

WebRTC 对端建立后会打开 `control` DataChannel：服务端发送 `ready`、`frame`（帧序号、关键帧标记、时间戳、字节数）等 JSON 事件；客户端可发送 `request_keyframe`、`set_bitrate`（`bitrateKbps`，手动设置后关闭自动码率）、`ping`、`get_stats`。`adaptiveBitrate: true` 时按 WebRTC 带宽估计在 300 kbps 到初始码率之间自动调整。

**实时 Agent Runtime（仅 macOS）** 使用 `desktop_realtime_run` 把“观察最新 JPEG 帧 → 模型输出单个 JSON 动作 → 校验并执行后台输入 → 等待下一帧”放在同一次工具调用内。它复用窗口流、`StreamClient`、`FrameBridge`、`coordinateSpace` 与现有 Driver 快照机制，不经过外部 `stream:frames` 进程，也不新增隐式键鼠通道。模型仅能输出 `click`、`scroll`、`type`、`key`、`wait`、`done` 之一，字段严格校验；每步在动作前用不带截图的 `window_state` 刷新 `snapshotId` 和控件令牌，坐标按 `video-frame` 映射。授权在开始时一次性申请并绑定本次 `sessionID`、`target` 与 `runId`；运行期间保持后台蓝光提示，停止时统一关闭帧源、ffmpeg、窗口流与模型请求。

第一版模型适配器为 OpenAI 兼容 Chat Completions 图像输入接口。凭证不落盘、不写入日志，按以下顺序读取：`realtime.providers[providerID]` 或 `realtime.{baseUrl,apiKey}`、OpenCode 已配置 provider 的 `baseURL/apiKey`（来自插件 provider inventory 与 `opencode.json`）、`OPENCODE_REALTIME_BASE_URL`/`OPENCODE_REALTIME_API_KEY`、`<PROVIDER_ID>_BASE_URL`/`<PROVIDER_ID>_API_KEY`（如 `OPENAI_API_KEY`、`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY` 等常见 provider 密钥）。默认模型可在插件选项中配置 `realtime.defaultModel`。`background:true` 的实时运行由插件进程持有，授权、窗口流与结果唤醒均不依赖外部 shell；`session.idle` 等普通生命周期事件不会终止活跃后台运行，`session.deleted`、插件卸载或 `realtime_stop` 会统一停止并清理。实时循环遇到 `target_focus_unconfirmed`、`target_changed`、`window_not_visible`、敏感应用、流/解码失败、模型错误、连续两次动作失败或非法动作重试仍失败时立即停止并如实返回；第一版仅支持后台操作。

为降低视觉模型成本，运行时每步只保留最新一帧 JPEG，并用 32×32 灰度缩略图差异（默认阈值 `0.01`，无法解码时回退 JPEG 字节哈希）做帧去重：画面未变化时先等待最多 `realtime.unchangedWaitMs`（默认 1200ms）的新变化帧；仍无变化则不重复向模型附图片，只发送文本状态与最近动作结果。动态帧率默认开启，画面静止或模型延迟升高时逐步降低送模频率并同步调整 `FrameBridge` 解码输出帧率（下限默认 0.5 fps），画面恢复变化且响应较快时逐步回升到请求的 `fps` 上限；可用插件选项 `realtime.frameDedupe:false`、`realtime.dynamicFps:false` 或对应阈值/等待时间选项调整。

`src/stream-client.ts` 提供可复用的 WebRTC 订阅客户端（H.264 RTP 重组为 Annex B 访问单元、控制通道 API、帧事件与状态）；仓库附带本机 CLI：

```sh
# 保存原始 H.264 Annex B 流
bun run stream:client "http://127.0.0.1:<port>/?token=<token>" \
  --duration 5 --output capture.h264 --request-keyframe --ping --json

# 只读看屏桥接：解码为限速 JPEG 最新帧（需要 PATH 中的 ffmpeg）
bun run stream:frames "http://127.0.0.1:<port>/?token=<token>" \
  --fps 2 --max-width 960 --duration 5 --latest latest.jpg --out-dir frames --json
```

`src/frame-bridge.ts` 的 `FrameBridge` 接收 `StreamClient` 帧，经 `ffmpeg` 单线程低延迟解码为 JPEG（首帧立即输出、后续按 `fps` 节流，可限制最大宽度），适合把最新截图交给视觉模型或调试画面；未安装 `ffmpeg` 时可通过 `FFMPEG_PATH` 或 `--ffmpeg` 指定。输出文件也可用 `ffprobe` 检查。`StreamClient` 与 `FrameBridge` 只消费视频流与控制事件，不执行键鼠输入。

仓库附带配套技能 [`skills/computer-use/SKILL.md`](./skills/computer-use/SKILL.md)，约定“控件树优先、必要时截图、操作后回读”的工作流。将 `skills/computer-use` 复制到 OpenCode 全局或项目的 `skills/` 目录即可使用，步骤见[安装配套技能](./docs/macos.md#安装配套技能)。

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

### macOS 前台操作和红蓝光提示

后台操作失败时先回读。用户同意接管后，向 `click`、`type`、`key` 或 `scroll` 显式传入 `mode:"foreground"`；插件会在独立的 `desktop_foreground` 授权和排队后置前目标窗口，重新核对进程身份、窗口尺寸、系统前台 PID 与 AX 焦点窗口，再投递输入。置前或焦点复核失败时返回 `target_focus_unconfirmed` 并停止。前台输入可能移动鼠标或使用真实键盘，前台插入限一批普通文本（最多 16 个 UTF-16 单元，不含回车、换行、Tab）。

插件在获得独立前台授权并排队后，会尝试把目标窗口置前，再核对系统前台 PID 和 AX 焦点窗口；后台操作永远不会自动切前台。遇到 `target_focus_unconfirmed` 时立即停止输入，手动点击目标窗口的标题栏，再重新观察；同应用的另一个窗口也不算匹配。不要自动重放、连续截图或改用其他方式重试。同一应用可能返回多个窗口，弹窗和搜索结果是独立窗口，需要单独观察并使用自己的快照。

**微信逐字输入。** 微信（`com.tencent.xinWeChat`）的自绘聊天框没有暴露编辑控件时，先确认光标在目标输入框。用最新控件树中 `AXWindow` 的 `elementToken` 调用：

```js
await tools.desktop.type({
  target, snapshotId, elementToken, mode: "foreground", method: "unicode", text: "中文测试",
})
```

Swift helper 按字符发送 Unicode 键盘事件，间隔 150 毫秒，每个字符前复核前台进程和窗口。它不使用剪贴板，不按回车。窗口焦点不能证明光标在哪个控件；`posted` 仅表示已投递的字符数，结果为 `unverifiable` 时请核对草稿，尤其是中途失焦或取消时。省略 `method` 仍要求编辑控件，不自动切换输入方式。

Shift 单击仅支持 `mode:"foreground"`、`modifiers:["shift"]` 和当前窗口截图的 `x,y`，不能搭配控件令牌。拖拽和多批次前台文本在 Driver 0.76.2 取消后仍会继续投递，见[前台中断验收记录](./docs/rewrite-plan.md#macos-p3-验收2026-12-16)。

后台操作时屏幕边缘冒柔和蓝光，并在屏幕中间上方显示“opencode正在后台使用你的电脑，不影响你的使用”；前台操作或主屏观察时冒红光，并显示“opencode正在使用你的电脑，请不要操作”。连续操作间保持提示，切换工具、等待授权或会话结束时淡出。主屏截图采集期间暂时隐藏提示。

## macOS 打包与发布验收

在已安装开发依赖的仓库根目录运行：

```sh
bun run pack:macos
bun run test:release:macos
```

第一条命令在 `dist/` 生成版本化源码包和 SHA-256 校验文件。包内保留 `bun.lock`、插件源码、Swift helper 源码、构建脚本、许可声明和[安装指南](./docs/macos.md)。安装机本地编译签名。分发时将两个文件一起提供。

第二条命令验收已有包：核对校验和与文件清单，在独立目录安装生产依赖、编译签名，启动隔离 OpenCode 服务验证后台读写、权限、十二个工具、卸载及重载，再移除临时副本的原生包检查诊断。需要可交互的 macOS 桌面和下述真机测试权限。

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
- `bun run test:foreground` 仅在 macOS 主动运行。使用同一个 AppKit 实例先完成后台操作，再验证前台切换、错窗拒绝和 Shift 单击等输入；临时用灰色测试板覆盖主屏，核对模型桩收到的主屏截图及边缘颜色。
- `bun run test:foreground:driver` 仅在 macOS 主动运行。直接在专用测试窗口测量 Driver 普通拖拽、Shift 拖拽和 512 字输入的取消行为，再通过已注册工具验证 Shift 单击、单批文本和组合键中断。`LIMIT` 表示底层仍有后续输入，相关路径继续禁用。两项前台测试都会使用真实键鼠，运行期间请暂停操作。
- `test:background` 在独立 Bun 进程中调用已注册的工具，操作测试程序的 B 窗口，核对应用回调、控件回读和 A 窗口状态。Windows 分别运行 WinForms 与 WPF，包含长文本赋值中断；macOS 使用 AppKit，需另核对运行 Bun 的宿主权限。AppKit 内部激活通知只计数；若 NSWorkspace 确认测试应用成为系统前台，验收失败。
- macOS 真实并行输入：运行 `bun run test:typing`，在专用窗口中用英文输入法手打 `1234567890`，连续重复 30 秒。首个数字开始计时，不回车、不粘贴、不移动鼠标。脚本比对按键和文本，核对后台操作回读。前台编辑器失焦、鼠标移动或后台窗口置前均判失败。详见 [macOS 验收记录](./docs/rewrite-plan.md#macos-真机验收2026-12-16)。
- Windows 上，若已安装 .NET 10 x64 SDK，可用 `bun run test:background --winui` 单独验证 WinUI 3。首次运行从 NuGet 还原依赖，测试程序构建到临时目录。
- Windows 可另运行 `bun run test:electron "C:\path\to\electron.exe"`。传入独立的 Electron x64 运行时（已验证 45.7.0），脚本使用临时用户目录，创建两个重叠窗口，检查遮挡下的截图、焦点、输入事件和实际滚动位置。
- macOS 可运行 `bun run test:electron "/path/to/Electron.app/Contents/MacOS/Electron"`，使用独立的 Electron 45.7.0 arm64 运行时。两个窗口分开放置，核对 AX、截图、网页事件、列表滚动和焦点。

`bun test` 会运行流协议解析、WebRTC loopback、权限和生命周期单元测试，以及实时 Agent Runtime 的假模型闭环、非法动作重试、停止/超时清理、坐标映射与无截图断言；不会启动真实窗口；真实屏幕采集需要本机屏幕录制权限。当前 Windows 实测结果和限制见[重写方案](./docs/rewrite-plan.md#可复现验收与-p2-限制2026-12-15)。

`index.ts` 负责插件生命周期，`src/desktop.ts` 负责工具契约、授权和队列，`src/driver.ts` 负责 SDK、图像与快照，`src/actions.ts` 负责动作参数和结果映射，`src/stream.ts` 负责无音频 WebRTC 视频流、会话生命周期和发送统计，`src/stream-client.ts` 负责消费端订阅与控制通道，`src/frame-bridge.ts` 负责把视频帧解码为限速 JPEG 最新帧。`src/realtime/` 承载实时 Agent Runtime：`frames.ts` 进程内最新帧源、`dedupe.ts` 画面指纹去重与动态帧率、`model.ts` 模型适配器、`actions.ts` 动作解析与白名单、`loop.ts` 运行循环与 RunStore、`types.ts` 共享类型。平台 helper 核对身份、窗口尺寸及权限；macOS 还核对焦点、处理微信逐字输入和 ScreenCaptureKit/VideoToolbox 视频流，配合 `src/activity.ts` 绘制红蓝光和文字提示。构建产物位于 `bin/`。

历史实验：[macOS 后台操作](./docs/background-computer-use.md) · [Cua Driver 对照](./docs/cua-driver-macos.md) · [桌面提示设计](./docs/activity-glow.md)

## 许可

[MIT](./LICENSE) · [Cua Driver 与原生运行时许可说明](./THIRD_PARTY_NOTICES.md)
