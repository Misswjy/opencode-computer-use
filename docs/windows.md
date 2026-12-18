# opencode-computer-use · Windows 11 x64

这是 [OpenCode V2](https://opencode.ai/docs/plugins) 的本地目录插件。已在 Windows 11 x64、OpenCode 2.6.0、[Bun](https://bun.sh) 1.3.11、Cua Driver 0.76.2 上验证。使用当前登录用户的 Windows 交互桌面，在同一桌面中原生运行 OpenCode 服务。不要从 WSL、系统服务或会话 0 运行。

## 1. 安装与构建

从仓库安装时，直接在仓库根目录运行下方构建命令。使用源码包时，从 [GitHub Release v0.5.0](https://github.com/Misswjy/opencode-computer-use/releases/tag/v0.5.0) 下载 Windows ZIP 和同名 `.sha256`，放在同一目录。在 **64 位 PowerShell** 中校验后解压到新目录：

```powershell
$name = "opencode-computer-use-0.5.0-win32-x64"
$expected = ((Get-Content "$name.zip.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash "$name.zip" -Algorithm SHA256).Hash -ne $expected) { throw "SHA-256 mismatch" }
$dest = Join-Path $env:LOCALAPPDATA "opencode-plugins"
Expand-Archive "$name.zip" -DestinationPath $dest
Set-Location (Join-Path $dest $name)
```

安装需要联网。请保留可选依赖，Driver 和 sharp 都需要 Windows x64 原生包。构建脚本使用系统的 .NET Framework 4.x C# 编译器和 Windows 自带的 WinMetadata，无需安装 Visual Studio。

```powershell
bun install --production --frozen-lockfile
bun run build:windows
.\bin\cua-helper.exe status
bun -e "console.log(Bun.pathToFileURL(process.cwd()).href)"
```

确认 `interactive` 为 `true`，保存最后输出的 `file:` URL。若下载的脚本被系统拦截，先核对来源、校验值及脚本内容，按组织的 PowerShell 策略处理。插件目录、`node_modules` 和 `bin` 需长期保留。

**仅视频流和实时 Agent 需要 FFmpeg。** 可将带 `libx264` 的 [FFmpeg Windows 静态构建](https://ffmpeg.org/download.html#build-windows)中的 `ffmpeg.exe` 放入插件的 `bin` 目录，无需修改系统环境变量。编码与解码依次查找服务环境变量 `FFMPEG_PATH`、插件目录下的 `bin\ffmpeg.exe` 和服务的 `PATH`。也可以在启动服务的 PowerShell 中指定绝对路径：

```powershell
$env:FFMPEG_PATH = "C:\Tools\ffmpeg\bin\ffmpeg.exe"
& $env:FFMPEG_PATH -hide_banner -encoders | Select-String 'libx264\s'
```

FFmpeg 由用户单独安装，源码包不包含 FFmpeg、原生二进制文件或凭证。窗口采集需要 Windows Graphics Capture 和 Direct3D 11。

## 2. 加载与授权

合并到项目的 `opencode.json` / `opencode.jsonc` 或用户级 `$HOME\.config\opencode\opencode.jsonc`，已有数组请追加，示例 URL 换成上一步的输出。权限匹配以最后一条为准，将这些规则放在通配允许规则之后。重载 OpenCode 服务，打开新会话。

```json
{
  "plugins": ["file:///C:/opencode-computer-use"],
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" },
    { "action": "desktop_foreground", "resource": "*", "effect": "ask" },
    { "action": "desktop_display", "resource": "primary", "effect": "ask" }
  ]
}
```

- `desktop` 按应用授权，覆盖启动、控件树、单窗口截图、后台输入、窗口视频和单窗口实时 Agent。已有授权同样生效。经典应用按 `win32:exe:<绝对路径>`，打包应用按 `win32:aumid:<AppUserModelID>` 区分。手写路径匹配规则时用 `/` 分隔目录；传给工具的 `target` 始终原样保留。
- `desktop_foreground` 是前台操作的额外授权，会使用真实键鼠。前台期间请暂停操作。`desktop_display` 独立授权主屏截图和视频，可能包含其他应用。非交互 `opencode run` 会自动拒绝 `ask`。
- 后台操作及窗口流显示蓝色边缘和提示，前台操作及主屏流显示红色。带像素坐标的点击或滚动会在提示浮层上显示虚拟鼠标指针的移动与波纹，不移动系统真实光标；提示窗口和虚拟指针都不接收输入，主屏截图时暂时隐藏，Windows 视频采集会排除它们。Windows 可能另外显示系统采集边框。
- 配套技能位于 `skills/computer-use/SKILL.md`（基础窗口、按需截图和操作）和 `skills/computer-use-realtime/SKILL.md`（视频流、视频帧坐标和实时 Agent）。可将这两个目录复制到 `$HOME\.config\opencode\skills\` 或项目的 `.opencode\skills\`，已有同名技能时先合并修改。

## 3. 首次验证与限制

先手动打开一个不含敏感信息的记事本窗口，在 OpenCode 中要求：“只列出记事本窗口，读取指定窗口的控件树和窗口截图。”核对授权应用、窗口标题和控件。Code Mode 中使用 `tools.desktop.windows({app:"记事本"})`，再使用 `tools.desktop.window_state({target, includeScreenshot:true})`。本机显示名称不同可改用 PID。

共 16 个工具，以下省略 `tools.desktop.` 前缀：

| 用途 | 工具与限制 |
|---|---|
| 启动与观察 | `launch` 优先复用应用，未启动的打包应用请手动打开。`windows` 选窗口；`window_state` 返回 UIA 控件及最新 `snapshotId`，可选窗口截图。 |
| 默认后台输入 | `click` 单次左击，优先控件令牌；Chromium 窗口拒绝后台点击。`key` 仅单键且需令牌。`scroll` 用可滚动控件令牌、`by:"page", amount:1`。`set_value` 仅在明确要求时替换整个值。后台 `type` 不支持，不能擅自改用赋值。 |
| 微信窗口置前 | `activate({target, mode:"foreground"})` 按指定 HWND 还原最小化的桌面版微信并请求置前，返回新快照。需 `desktop` 和 `desktop_foreground` 授权。 |
| 显式前台输入 | 用户同意后先将目标窗口置前，重新观察确认 `focused:true`，再传 `mode:"foreground"`。`click` 像素单击可加 `modifiers:["shift"]`。普通 `type` 需 UIA Edit 令牌，微信逐字输入见下文。一批最多 16 个 UTF-16 单元，禁用回车、换行和 Tab。`key` 需令牌，另支持 Ctrl+A/C/V/X/Y/Z 和 Shift+方向键/Home/End。`scroll` 需窗口图或视频帧内的像素坐标，`amount:1`。 |
| 主屏只读 | `screenshot({mode:"foreground", display:"primary"})` 返回 `desktop-image`，不能用于输入。 |
| 视频 | `stream_start({target})` 或 `stream_start({display:"primary"})`；`stream_status` 查连接和发送统计，`stream_stop` 释放流。 |
| 实时 Agent | `realtime_run` 操作指定窗口，默认后台，微信逐字输入需前台授权。`realtime_status` 查询，`realtime_stop` 终止。 |

输入须传同一窗口的原始 `target` 和最新 `snapshotId`。使用控件令牌或图像坐标，不能混用。每次投递后重新观察。失焦、窗口变化、取消或效果未知时停止并核对结果，不自动切换前台或重放。拖拽和连击未开放。权限较高的目标可能被 Windows UIPI 阻止，请用相同的普通用户权限运行。

### 微信自绘输入框

桌面版微信（`win32:exe:` 对应 `Weixin.exe` 或 `WeChat.exe`）需用户同意前台操作。先用 `windows` 选定窗口。若微信最小化或在后台，可在建流前单独调用 `await tools.desktop.activate({target, mode:"foreground"})`，也可手动置前。Windows 可能拒绝置前；焦点核对失败时立即停止并请用户操作。隐藏到托盘且未最小化的微信需手动打开。

没有可用的编辑控件时，用最新视频帧或窗口图核对聊天对象、已有草稿和输入光标。用 `activate` 或 `window_state({target})` 返回的新快照确认 `focused:true`，即便 `elements:[]`，也可用返回的 `snapshotId` 逐字输入。省略 `elementToken` 和坐标：

```js
await tools.desktop.type({
  target, snapshotId, mode: "foreground", method: "unicode", text: "中文测试",
})
```

helper 每个字符投递前检查前台 HWND 和进程，使用 `SendInput` 的 `KEYEVENTF_UNICODE`，不操作剪贴板或按回车。`posted` 只统计已完整投递的字符；`partial:true` 表示还投递了下一个字符的部分事件。窗口焦点无法证明光标所在位置。请用输入后的画面核对草稿，失焦或投递中断立即停止。只有用户明确要求发送且对象和草稿相符时，才另行点击一次“发送”并确认新增消息气泡。

## 4. 视频与模型

窗口流按 HWND 采集。启动后在本机浏览器打开 `previewUrl`，或用下列命令订阅；不要分享含 token 的 URL。无音频，默认 15 fps、最大 1280×720。每个流只保留一个接收端。`phase:"waiting"` 表示尚未传输；连接后检查 `stats.framesSent`。同一会话新流替换旧流。窗口关闭、最小化、尺寸或 DPI 改变时停止并重新观察。会话空闲时普通流会释放。

```powershell
bun run stream:client "<previewUrl>" --duration 5 --output capture.h264 --ping --json
bun run stream:frames "<previewUrl>" --duration 5 --fps 2 --latest latest.jpg --json
```

只有已连接的窗口流支持 `coordinateSpace:"video-frame"`。从最新原始帧定位，调用 `window_state({target})` 刷新快照后传入 `x,y`。插件按物理像素和 DWM 边界换算，必要时在本机补取 Driver 定位所需的窗口图，不向模型附加该图。主屏流不能定位输入。

实时 Agent 会把目标窗口 JPEG、控件摘要、任务和最近动作发送给配置的视觉模型，使用前请确认提供方和内容范围。支持兼容 OpenAI Chat Completions 的图像模型，使用 OpenCode 的 provider 配置或服务环境变量 `OPENCODE_REALTIME_BASE_URL`、`OPENCODE_REALTIME_API_KEY`。不要在任务文字中填写密钥。示例：

```js
await tools.desktop.realtime_run({
  target, goal: "检查此窗口中的列表，向下翻一页后报告第一项。",
  model: { providerID: "你的提供方", modelID: "你的视觉模型" }, maxSteps: 3,
})
```

开始时一次性授权，后续动作不逐步询问。后台允许单击、控件翻页、单键、明确要求的整值替换、等待和结束。微信运行启动时还会申请 `desktop_foreground`，仅允许 `type` 搭配 `method:"unicode"` 使用前台，用户需保持目标窗口在前台。Windows 微信点击或逐字输入后，模型会收到新的画面以核对光标或草稿。默认上限 30 步、120 秒、2 fps 送模。`background:true` 在首帧后返回 `runId`，普通会话空闲时仍会运行，完成时唤醒原会话；可用 `realtime_stop({runId})` 提前停止。

若提示 `driver_unavailable`，检查 `@trycua/cua-driver` 与 `@trycua/cua-driver-win32-x64-msvc` 均为 0.76.2。`helper_failed` 时先确认构建结果、交互会话和采集支持。视频不可用时先检查服务继承的 FFmpeg 路径、编码器及窗口可见性。卸载时从配置中移除插件 URL 及专属规则，重载服务。
