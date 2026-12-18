# AI 安装指南：opencode-computer-use v0.5.1

**Windows 11 x64**：按 [Windows 安装指南](https://github.com/Misswjy/opencode-computer-use/blob/v0.5.1/docs/windows.md)从 [v0.5.1 发布页](https://github.com/Misswjy/opencode-computer-use/releases/tag/v0.5.1) 下载 `win32-x64.zip` 和对应 `.sha256`，校验后解压、安装生产依赖并编译。实时视频和 Agent 还需含 `libx264` 的 FFmpeg，可放在插件的 `bin` 目录。备份用户配置，保留已有插件和权限，按 Windows 指南合并插件目录 URL 和三条询问规则，安装配套技能。按第 5 节核对插件、技能和工具；跳过下方 macOS 的安装命令和系统授权步骤。

当用户要求安装时，按以下步骤在**运行 OpenCode V2 服务的 Mac** 上完成安装、合并配置并验证。默认安装到当前用户；如果用户指定仅当前项目，只修改该项目的配置。

## 1. 检查环境和已有安装

```sh
uname -sm
node -p 'process.platform + "-" + process.arch'
npm --version
xcrun --find swiftc
opencode --version
```

预期为 `Darwin arm64`、`darwin-arm64`、可用的 npm 和 Swift 编译器、OpenCode 2.x。已验证 Node.js 25.6.1、npm 11.9.0、OpenCode 2.5.1。若使用 Rosetta，切换到原生 arm64 环境。缺少开发工具时，提示用户执行 `xcode-select --install` 并完成系统安装。缺少其他前提时，说明具体缺项再继续。此安装方式不需要 Bun、npm 登录或 `sudo`。

1. 全局配置在 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/` 下。先检查已有的 `opencode.jsonc` 和 `opencode.json`；项目安装还要检查项目根目录及 `.opencode/` 下的同名文件。优先修改已有文件，没有才新建 `opencode.jsonc`。多个文件同时生效时，先确认实际加载的插件与权限来自哪里。
2. 检查 `plugins` 中的字符串、对象的 `package` 字段，以及配置目录中自动发现的 `plugins/`。本插件 ID 为 `computer-use`。若同版本已能正常加载，跳过下载和构建，直接核对权限和验证。若已有不同来源、不同版本或显式禁用规则，先说明差异，请用户确认是否替换，避免重复加载。
3. 检查下面的 `dest`。这是本插件专用目录；已存在但来源不明或包含用户文件时，先询问用户。不要在用户项目根目录执行无 `--prefix` 的安装。

## 2. 通过 npm 安装并构建

**只使用下面的固定 GitHub Release URL。** npm 注册表中的无作用域同名包属于其他项目。不要用裸包名、`npx` 或 `opencode plugin add` 代替下面的命令。

```sh
(
  set -e
  dest="$HOME/.local/share/opencode-plugins/opencode-computer-use-0.5.1-npm"
  npm install --prefix "$dest" --no-save --include=optional --ignore-scripts --no-audit --no-fund \
    https://github.com/Misswjy/opencode-computer-use/releases/download/v0.5.1/opencode-computer-use-0.5.1-darwin-arm64.tar.gz
  cd "$dest/node_modules/opencode-computer-use"
  node -e 'const p = require("./package.json"); if (p.name !== "opencode-computer-use" || p.version !== "0.5.1") throw Error("Unexpected plugin package")'
  ./build.sh
  ./bin/cua-helper status
  node -p 'require("node:url").pathToFileURL(process.cwd()).href'
)
```

构建脚本在本机编译 helper 并校验签名。命令失败就停止，不要写入无效插件路径。最后一行是要填入配置的目录 URL，保留其中的路径编码。整个 `dest` 都需要保留，包括上层 `node_modules` 中的原生依赖。

## 3. 合并配置

修改前备份已有配置到自动发现目录之外并记下路径。按 JSONC 语法做局部编辑，保留注释、其他插件、供应商和模型设置。不要打印配置全文或凭据。下方只是新增内容示例，把 `plugins` 中的示例 URL 替换为刚才得到的真实 URL。

```json
{
  "plugins": ["file:///Users/me/.local/share/opencode-plugins/opencode-computer-use-0.5.1-npm/node_modules/opencode-computer-use"],
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" },
    { "action": "desktop_foreground", "resource": "*", "effect": "ask" },
    { "action": "desktop_display", "resource": "primary", "effect": "ask" }
  ]
}
```

- 向已有数组合并，不要覆盖整个数组或重复添加。OpenCode 使用最后一条匹配规则：将默认询问放在通配 `allow` 之后、已有具体应用例外之前。保留已有拒绝规则和用户明确设置的例外。若规则冲突或无法保证原有拒绝继续生效，先向用户确认。不要新增 `allow`。
- 告知用户：`desktop` 按应用授权，启动、观察、后台输入和窗口视频流共用同一授权，过去保存的应用许可也适用于后台输入。`desktop_foreground` 额外控制前台键鼠，`desktop_display` 单独控制整张主屏截图和主屏视频流；视频流只含 H.264 视频轨，不申请麦克风权限。

## 4. 安装配套技能

插件目录附带两个配套技能：`skills/computer-use/SKILL.md` 用于基础观察、按需截图和操作工作流，`skills/computer-use-realtime/SKILL.md` 用于 WebRTC 视频流、视频帧坐标和实时 Agent。全局安装复制到 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/computer-use` 与 `.../computer-use-realtime`；仅项目安装则复制到项目 `.opencode/skills/`。先检查目标是否已有同名技能：内容相同则跳过；不同则向用户说明差异，确认后再更新，不要覆盖用户自定义版本。

```sh
plugin_dir="$HOME/.local/share/opencode-plugins/opencode-computer-use-0.5.1-npm/node_modules/opencode-computer-use"
skills_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills"
mkdir -p "$skills_dir"
cp -R "$plugin_dir/skills/computer-use" "$skills_dir/"
cp -R "$plugin_dir/skills/computer-use-realtime" "$skills_dir/"
```

## 5. 验证并交付

1. 保存配置后，在目标项目和用户实际使用的 OpenCode 服务中验证。配置一般会自动重载。运行 `opencode plugin list` 核对 `computer-use` 的来源路径，并用下面的命令确认 `source.path` 指向安装目录、`state.status` 为 `active`：

   ```sh
   opencode api get /api/plugin | node -e '
     const data = JSON.parse(require("node:fs").readFileSync(0, "utf8")).data
     const plugin = data.find(p => p.id === "computer-use")
     console.log(plugin?.source?.path, plugin?.state?.status)
     if (plugin?.state?.status !== "active") process.exitCode = 1
   '
   ```

   服务刚启动时，列表可能暂时为空。让用户在目标项目打开交互会话，必要时在 TUI 输入 `/reload` 再核对。不要仅因空列表重新安装，也不要使用每次启动独立服务的 `--standalone` 来验证当前会话。
2. 确认配套技能已被发现：

   ```sh
   opencode api get /api/skill | node -e '
     const data = JSON.parse(require("node:fs").readFileSync(0, "utf8")).data
     const skills = data.filter(s => s.id === "computer-use" || s.id === "computer-use-realtime")
     console.log(JSON.stringify(skills.map(s => ({ id: s.id, path: s.path })), null, 2))
     if (skills.length !== 2) process.exitCode = 1
   '
   ```

3. 若当前会话支持 Code Mode，查询 `search({namespace:"desktop", limit:30})`，应有 `windows`、`window_state`、`launch`、`click`、`type`、`set_value`、`key`、`scroll`、`screenshot`、`stream_start`、`stream_status`、`stream_stop`、`realtime_run`、`realtime_status`、`realtime_stop` 共 15 个通用工具。使用本仓库含微信置前功能的 Windows 构建时，还应有 `activate`，共 16 个。仅验证注册即可；不要为了安装测试读取用户窗口、截图或发送键鼠输入。若无法查看工具目录，明确说明哪一步未验证。
4. 告知用户在“系统设置 → 隐私与安全性”中为实际运行 OpenCode 服务的宿主开启辅助功能（控件与输入）及屏幕录制（截图）。这些授权由用户手动完成。`cua-helper status` 仅反映 helper 的状态，不能代替服务内验证。
5. 报告版本、安装位置、修改的配置路径、配套技能路径、备份位置、验证结果和待办事项。建议用户打开计算器后，在交互会话中测试：“请列出计算器的窗口，读取其中一个窗口的控件并附上该窗口截图。”非交互 `opencode run` 默认会拒绝需要询问的请求。

若加载失败，先检查 URL 是否指向含 `index.ts` 的插件目录，以及 `bin/cua-helper` 是否存在。`driver_unavailable` 时检查 `dest/node_modules/@trycua/cua-driver-darwin-arm64` 是否安装。若需回退，仅撤销本次新增的配置项或恢复本次备份，不删除用户已有文件。
