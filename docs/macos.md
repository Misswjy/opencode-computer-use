# opencode-computer-use · macOS Apple Silicon

这是 [OpenCode V2](https://opencode.ai/docs/plugins) 的本地目录插件。安装需要联网下载依赖，并在本机编译 Swift helper。已验证环境：macOS 27.2.1 arm64、OpenCode 2.5.1、[Bun](https://bun.sh) 1.3.11、Cua Driver 0.76.2。

## 1. 安装

使用 Apple Silicon 原生终端，准备好 Xcode Command Line Tools（缺少时运行 `xcode-select --install`）。从 [GitHub Release](https://github.com/Misswjy/opencode-computer-use/releases/tag/v0.5.0) 下载以下两个附件，放在同一目录，先校验，再解压到要长期保留的位置：

```sh
shasum -a 256 -c opencode-computer-use-0.5.0-darwin-arm64.tar.gz.sha256
mkdir -p "$HOME/.local/share/opencode-plugins"
tar -xzf opencode-computer-use-0.5.0-darwin-arm64.tar.gz -C "$HOME/.local/share/opencode-plugins"
cd "$HOME/.local/share/opencode-plugins/opencode-computer-use-0.5.0-darwin-arm64"
```

从 Git 安装可直接进入仓库根目录，从这里开始：

```sh
bun install --production --frozen-lockfile
./build.sh
./bin/cua-helper status
bun -e 'console.log(Bun.pathToFileURL(process.cwd()).href)'
```

保留可选依赖，Driver 和 sharp 都需要平台原生包。`build.sh` 编译 `bin/cua-helper` 并验证 ad-hoc 签名。最后一条命令输出插件目录的 `file:` URL，包含中文或空格的路径也可直接复制。

## 2. 配置与授权

将下列内容合并到 `~/.config/opencode/opencode.jsonc`（全局）或项目的 `opencode.jsonc`，把示例 URL 换成上一步输出。已有 `opencode.json` 时直接合并到该文件。若已有 `plugins` 或 `permissions`，向数组追加条目。权限按最后一条匹配规则生效，把这三条放在通配允许规则之后。

```json
{
  "plugins": ["file:///Users/me/.local/share/opencode-plugins/opencode-computer-use-0.5.0-darwin-arm64"],
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" },
    { "action": "desktop_foreground", "resource": "*", "effect": "ask" },
    { "action": "desktop_display", "resource": "primary", "effect": "ask" }
  ]
}
```

- `desktop` 按 Bundle ID 授权，**启动、观察、后台输入和窗口视频流共用同一授权**。允许某个应用也允许对它执行后台动作。
- `desktop_foreground` 是指定应用的额外前台输入授权，可能使用真实键鼠。`desktop_display` 单独授权整个主屏截图和主屏视频流，可能包含其他应用。
- 实时视频流只包含视频轨（H.264，无音频），不申请麦克风权限；本机信令和预览页仅监听 `127.0.0.1` 并校验随机 token。
- 在“系统设置 → 隐私与安全性”中，为实际运行 OpenCode 服务的宿主开启辅助功能（控件树和输入）和屏幕录制（截图）。`status` 只说明 helper 的权限，最终以服务内调用为准。

### 安装配套技能

发布包和仓库包含两个配套技能：`skills/computer-use/SKILL.md` 约束“控件树优先、必要时截图、操作后回读”的基础工作流，`skills/computer-use-realtime/SKILL.md` 约束 WebRTC 视频流、视频帧坐标和实时 Agent 工作流，推荐一起安装。复制到 OpenCode 全局技能目录，或项目内的 `.opencode/skills/`：

```sh
plugin_dir="$HOME/.local/share/opencode-plugins/opencode-computer-use-0.5.0-darwin-arm64"
skills_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills"
mkdir -p "$skills_dir"
cp -R "$plugin_dir/skills/computer-use" "$skills_dir/"
cp -R "$plugin_dir/skills/computer-use-realtime" "$skills_dir/"
```

从 Git 安装时将 `plugin_dir` 换为仓库根目录。若已有同名技能，先备份或合并，保留用户修改。重载后新会话可发现 `computer-use` 和 `computer-use-realtime` 技能；也可检查 `opencode api get /api/skill` 的 `data` 中是否同时包含这两个 `id`。

## 3. 首次验证

打开计算器，在 OpenCode 交互会话中提出：“请只列出计算器的窗口，读取一个窗口的控件并附上该窗口截图。”核对授权中的应用和返回的窗口。再试：“请在后台用计算器算 123 + 456，读回结果并附上窗口截图。”结果应为 `579`。非交互式 `opencode run` 默认会自动拒绝需要询问的请求。

在 Code Mode 中用 `tools.desktop.windows({app:"com.apple.calculator"})` 选取 `target`，再用 `tools.desktop.window_state({target, includeScreenshot:true})` 获取控件和窗口截图。共 15 个工具：

| 用途 | 工具与限制 |
|---|---|
| 启动与观察 | `launch`、`windows`、`window_state`。启动优先复用实例；读取每次生成新的 `snapshotId`。 |
| 指定窗口输入 | `click` 左键单击、`type` 插入、`set_value` 整值替换、`key` 按键、`scroll` 单单位滚动。传回原始 `target` 和最新 `snapshotId`，优先用 `elementToken`。macOS 的 `key` 可省略 `elementToken`，向后台指定窗口发送窗口级按键或快捷键（如 `cmd+t`）；Windows 必须提供控件令牌。坐标仅限点击、滚动，使用这次窗口截图内的像素。原生单行文本框不支持整值替换。 |
| 主屏观察 | `screenshot({mode:"foreground", display:"primary"})` 仅返回主屏图，不能作为输入快照。 |
| 实时视频流 | `stream_start({target})` 或 `stream_start({display:"primary"})` 启动无音频 H.264 WebRTC 流并返回 `previewUrl`；可选 `adaptiveBitrate` 开启自动码率。连接后附带 `control` DataChannel，可请求关键帧、设置码率或查询统计。窗口流返回 `coordinateSpace` 映射，连接后可用最新视频帧坐标配 `coordinateSpace:"video-frame"` 操作，并用无截图 `window_state` 刷新 `snapshotId`。`stream_status` 查看状态、控制通道与吞吐；`stream_stop` 停止并释放资源。同一会话新流替换旧流，目标变化、会话结束或插件卸载时自动停止。 |
| 实时 Agent Runtime | `realtime_run({target, goal, model})` 在单次调用内持续看帧、由视觉模型输出 JSON 动作并后台执行。macOS 支持 `click`、`scroll`、`type`、`key`、`wait`、`done`。开始时一次性申请 `desktop` 授权，之后每步无截图刷新快照，像素坐标走 `video-frame` 映射；默认 5 fps、30 步、120 秒。每次只操作一个窗口；模型输出非法或越界时拒绝并重试一次，连续失败、窗口变化、敏感应用、超时或取消立即停止。默认启用画面去重：画面未变化时不重复向模型附图片。视频解码直接跟随画面变化帧，模型单步延迟主要取决于模型接口本身与思考长度；思考模式保持默认启用。`realtime_status` 查看运行状态，`realtime_stop` 停止并清理流、ffmpeg 与模型请求。 |

实时 Agent Runtime 的模型凭证不落盘、不写入日志，通过环境变量或插件选项复用：`OPENCODE_REALTIME_BASE_URL`、`OPENCODE_REALTIME_API_KEY`，或 `<PROVIDER_ID>_BASE_URL`、`<PROVIDER_ID>_API_KEY`（如 `OPENAI_API_KEY`、`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY`）。插件选项可配置 `realtime.defaultModel` 与 `realtime.providers`。第一版仅支持兼容 OpenAI Chat Completions 的图像输入接口，且仅后台操作。

输入默认在后台执行。每步后重新观察，效果未知或取消时先回读，避免重复输入。需前台接管时，先征得用户同意，仅对 `click`、`type`、`key`、`scroll` 显式传 `mode:"foreground"`；插件会在独立的 `desktop_foreground` 授权后置前目标窗口并重新核对焦点，失败则返回 `target_focus_unconfirmed` 并停止。前台像素单击可传 `modifiers:["shift"]`。前台文本限 16 个 UTF-16 单元且不含回车、换行或 Tab。拖拽未开放。遇到 `target_focus_unconfirmed` 时立即停止输入并请用户点击目标窗口，不要连续截图或自动重试；弹窗或搜索结果可能是同一应用的另一个窗口，需要重新列出窗口并单独观察。

微信（`com.tencent.xinWeChat`）的自绘输入框没有编辑控件时，先确认目标输入框已有光标。使用最新快照的 `AXWindow` 令牌调用 `tools.desktop.type({target, snapshotId, elementToken, mode:"foreground", method:"unicode", text:"中文测试"})`。每个字符间隔 150 毫秒，失焦即停，不使用剪贴板或发送消息。`posted` 仅表示投递的字符数，请核对草稿，不自动重放。

本机查看实时流：在浏览器打开 `previewUrl`，或使用附带 CLI 订阅并保存 H.264 Annex B 文件：

```sh
bun run stream:client "http://127.0.0.1:<port>/?token=<token>" --duration 5 --output capture.h264 --request-keyframe --ping --json
```

只读看屏桥接（需要本机 PATH 中有 `ffmpeg`，或用 `--ffmpeg`/`FFMPEG_PATH` 指定）：

```sh
bun run stream:frames "http://127.0.0.1:<port>/?token=<token>" --fps 2 --max-width 960 --duration 5 --latest latest.jpg --out-dir frames --json
```

CLI 与帧桥接仅接收视频流和控制事件，不会执行键鼠动作；`capture.h264` 和 `latest.jpg` 可分别用 `ffprobe` 检查。

## 4. 排查和升级

**从旧版迁移：** 过去保存的 `desktop` 应用授权也适用于后台输入。升级前请核对已有规则，按需撤销不再需要的授权，并补上第 2 节的前台输入和主屏截图规则。旧版工具接口已移除；使用旧调用方式的提示词和脚本需改为先列出窗口、选取 `target`，再通过 `window_state` 获取最新 `snapshotId` 后操作。

- 找不到工具：确认 `plugins` 指向含 `package.json` 和 `index.ts` 的**目录**。保存配置后可在 TUI 执行 `/reload`。不要把压缩包传给 `opencode plugin add`。
- `driver_unavailable`：在安装目录运行 `bun -p 'process.arch'`，应为 `arm64`。重新执行上述依赖安装命令，确认装入 `@trycua/cua-driver-darwin-arm64@0.76.2`。
- `helper_failed`：在当前安装目录重新执行 `./build.sh`。`system_permission_missing`：按返回信息核对服务宿主的系统权限。
- 升级：在新目录完成安装，替换原 `plugins` 条目，重新验证后再移除旧目录。卸载：移除该目录配置和仅为本插件添加的权限规则，重载并确认 `desktop` 工具已消失，再删除安装目录。

项目采用 MIT 许可。发布包内附 `LICENSE` 和 `THIRD_PARTY_NOTICES.md`，后者包含 Cua Driver 及 Node 原生运行时声明。
