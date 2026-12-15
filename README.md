# opencode-computer-use

为 [OpenCode](https://opencode.ai) 提供 macOS 桌面操作能力的本地 Computer-Use 插件：截图、无障碍控件树、鼠标点击/拖拽、键盘输入、按键组合、滚轮，以及屏幕边缘呼吸光晕提示。

> 状态：MVP / 早期版本。已在本机 macOS + Apple Silicon + OpenCode v2.5.1 上实测，其他环境欢迎反馈。

下一版设计见[后台优先的 macOS 桌面操作重写方案](./docs/rewrite-plan.md)，包含 Cua Driver 接入、工具接口、蓝光、迁移与验收标准。下文描述当前版本。

## 功能

插件在 `desktop` 命名空间下注册 7 个工具：

| 工具 | 作用 |
|---|---|
| `desktop_screenshot` | 截取指定显示器，返回压缩后的 JPEG（最长边 ≤ 1280，质量自适应压到目标 ≤ 80KB） |
| `desktop_ax_tree` | 读取前台应用（或指定应用）的 macOS 无障碍控件树，返回控件文本与中心全局坐标（默认最多 120 节点、约 30KB） |
| `desktop_click` | 鼠标点击（左/右/中键，单击/双击/三击，支持 `modifiers` 修饰键） |
| `desktop_drag` | 鼠标拖拽（选文本、拖滑块/滚动条、移动窗口、拖文件），支持 `modifiers` 修饰键 |
| `desktop_type` | 输入任意 Unicode 文本，换行符发送回车 |
| `desktop_key` | 发送按键或组合键（`Return`、`cmd+c`、`cmd+shift+4` 等） |
| `desktop_scroll` | 滚轮滚动（`dy` 正数向下） |

附加能力：

- **应用级授权**：任何 `desktop_*` 操作前，按目标 App 的 Bundle ID 通过 `ctx.permission.assert` 向用户请求授权；helper 执行前用 `--expect-bundle` 二次校验前台/目标应用，防止授权后应用被切换；密码管理器、Keychain Access、系统设置、Wallet 等敏感 App 默认拒绝
- **紧急停止与残留清理**：OpenCode 停止工具调用时会把 AbortSignal 传给 helper 子进程；helper 收到 SIGTERM/SIGINT 会释放已按下的鼠标按键和修饰键，插件在异常结束/超时后还会 best-effort 执行 `release-all` 兜底
- **动作串行化**：插件层互斥锁保证同一时刻只执行一个 `desktop_*` 动作；权限等待、helper 失败、超时、取消或异常退出时都会释放锁，排队中取消也会立即返回
- **屏幕边缘呼吸光晕**：每次主动操作时，所有显示器四周出现从边缘向内衰减的微蓝色渐变光晕，带呼吸脉动，最后一次触发约 3 秒后淡出；独立透明浮层，不拦截鼠标、不抢焦点。持续显示方案见[蓝光设计草案](./docs/activity-glow.md)
- **截图压缩与坐标换算**：截图默认最长边 ≤ 1280、JPEG quality 0.45，超过 80KB 时自动降质量；返回值带 `scale` / `scaleX` / `scaleY`，使用截图坐标点击/拖拽/滚动时带上同一个 `display`，插件自动换算逻辑坐标
- **多显示器支持**：副屏使用 `display` + 该显示器截图内坐标；主显示器使用截图坐标时也要传 `display`
- **AX 树定位**：返回元素中心全局坐标，可直接传给 `click` / `drag`
- **修饰键**：`cmd` / `ctrl` / `alt` / `shift` / `fn`，例如 `modifiers: ["ctrl"]` 左键点击模拟 macOS 右键菜单
- **单二进制 helper**：全部桌面动作在同一个 Swift 二进制中，ad-hoc 签名

## 后台操作实验

当前插件可以读取指定应用的 AX 树，截图和键鼠操作仍面向前台桌面。[macOS 后台操作实验记录](./docs/background-computer-use.md) 包含计算器、AppKit 和 Electron 的实测截图、焦点检查及拖拽限制。实验能力尚未接入插件。

后续的 [Cua Driver 源码与对照实验](./docs/cua-driver-macos.md) 验证了 Electron 画布拖拽，记录了后台输入、滚动的适用范围及 OpenCode 接入建议。

## 环境要求

- macOS（已在 macOS 27 / Apple Silicon 验证）
- 用于编译 helper 的 Swift 工具链（Xcode Command Line Tools）
- [Bun](https://bun.sh)
- OpenCode V2（依赖 `@opencode/plugin@2.5.1`）

## 安装

克隆到 OpenCode 全局插件目录：

```sh
git clone https://github.com/Misswjy/opencode-computer-use.git ~/.config/opencode/plugins/computer-use
cd ~/.config/opencode/plugins/computer-use
bun install
./build.sh
```

`~/.config/opencode/plugins/` 下的插件包目录会被 OpenCode 自动发现并加载（本插件 `id` 为 `computer-use`）。`bin/` 与 `node_modules/` 不纳入版本控制，首次使用需要执行 `bun install` 和 `./build.sh`。

## 系统权限

需要给运行 OpenCode 的应用授予两项权限：

- 系统设置 → 隐私与安全性 → 辅助功能
- 系统设置 → 隐私与安全性 → 屏幕与系统音频录制

helper 提供检查和触发授权的命令：

```sh
./bin/cua-helper status              # 查看两项权限状态
./bin/cua-helper request-permissions # 触发系统授权提示
```

如果重新编译 helper 后系统重新弹权限，重新授权即可。

## 应用级授权

每次 `desktop_*` 操作前，插件会解析目标 App 的 Bundle ID（截图、鼠标、键盘、滚动取当前前台 App；`desktop_ax_tree` 取 `app` 参数指定的 App 或前台 App），并调用 OpenCode 权限系统请求授权：

- 权限 `action` 为 `desktop`，`resource` 为 App 的 Bundle ID（如 `com.google.Chrome`）
- 授权一次后可选择保存；也可在 OpenCode 配置的 `permissions` 中预先配置，例如：

```json
{
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" },
    { "action": "desktop", "resource": "com.google.Chrome", "effect": "allow" }
  ]
}
```

- 密码管理器（1Password、Bitwarden 等）、Apple Passwords、Keychain Access、系统设置、Wallet 等敏感 App 会在请求授权前直接拒绝（完整列表见 `index.ts` 的 `SENSITIVE_BUNDLES`）
- 授权通过后，helper 会再以 `--expect-bundle` 校验当前前台/目标应用是否与授权时一致；**如果授权弹窗或用户操作把前台应用切走了，请切回目标 App 后重试**，helper 会返回 `bundle_mismatch` 而不会操作错误的应用
- 停止当前工具调用（OpenCode 的停止/中断操作）会终止正在执行的 helper，并清理它已按下的鼠标按键和修饰键

## 坐标约定

- 截图会先将 Retina 物理像素缩放到显示器逻辑尺寸的范围内，再按最长边 ≤ 1280 压缩，返回的 `width` / `height` 是压缩后的图像尺寸，`scaleX` / `scaleY` 是「逻辑坐标 ÷ 图像像素」。
- 使用 `desktop_screenshot` 返回的图像坐标调用 `desktop_click` / `desktop_drag` / `desktop_scroll` 时，**必须传入该截图返回的 `display` 序号（主显示器也要传）**；插件会按该显示器最近一次截图的 `scale` 自动换算。如果该显示器还没有缓存过截图，会返回 `screenshot_scale_missing`，先调用 `desktop_screenshot` 即可。
- 不传 `display` 时，`x/y` 一律视为**全局逻辑坐标**，不做缩放换算；例如 `desktop_ax_tree` 返回的 `@(x,y)` 直接传给 `desktop_click` / `desktop_drag`，不要传 `display`。
- AX 树默认最多返回 120 个节点，单次输出限制在约 30KB 内；Electron / 浏览器类应用可能只暴露少量顶层节点，此类应用优先用截图定位。

## 使用建议

- 连续操作时尽量批量执行，只在关键节点截屏确认，避免同一会话堆积几十张截图；工作一段后新建会话。
- 不要把本地 `/tmp/*.jpg` 等大图反复 `read` 进上下文；优先使用 `desktop_screenshot` 返回的压缩图。

## 手动测试 helper

```sh
./bin/cua-helper status
./bin/cua-helper app-info        # 查看当前前台应用的 name / bundleId / pid
./bin/cua-helper screenshot --out /tmp/shot.jpg --expect-bundle <bundleId>
./bin/cua-helper ax-tree --app TextEdit --expect-bundle com.apple.TextEdit
./bin/cua-helper click --x 300 --y 200 --mods ctrl --expect-bundle com.apple.TextEdit
./bin/cua-helper drag --from-x 200 --from-y 200 --to-x 400 --to-y 300 --mods shift --expect-bundle com.apple.TextEdit
./bin/cua-helper type --text "hello 你好" --expect-bundle com.apple.TextEdit
./bin/cua-helper key --combo "cmd+shift+4" --expect-bundle com.apple.TextEdit
./bin/cua-helper scroll --dy 400 --x 300 --y 300 --expect-bundle com.apple.TextEdit
./bin/cua-helper release-all
./bin/cua-helper overlay --show --ttl 3000
```

> 手动调用 helper 时，`--expect-bundle` 用于校验目标 App；不传则跳过二次校验。插件调用时始终会传。

## 项目结构

```text
.
├── index.ts              # OpenCode V2 server 插件，注册 desktop 工具并回传截图 data URL
├── helper/
│   └── main.swift        # Swift helper：截屏、AX 树、CGEvent 鼠标键盘、拖拽、光晕浮层
├── build.sh              # 编译并 ad-hoc 签名 helper
├── package.json
├── bun.lock
├── LICENSE               # MIT
└── README.md
```

## 已知限制

- 仅支持 macOS
- 已完成 P0 安全基线（中断清理、逐 App 授权、敏感 App 默认拒绝）与动作串行化；全局紧急中断热键、权限向导、输入可靠性兜底等 P1 能力尚未实现
- `desktop_type` 通过 CGEvent 注入 Unicode，极少数应用或安全输入框可能不生效
- Electron / Chromium 类应用的 AX 树节点有限，通常需要配合截图使用
- 辅助功能/屏幕录制权限归属于运行 OpenCode 的应用进程；更换启动方式后可能需要重新授权

## License

[MIT](./LICENSE)
