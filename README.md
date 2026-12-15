# opencode-computer-use

为 [OpenCode](https://opencode.ai) 提供 macOS 桌面操作能力的本地 Computer-Use 插件：截图、无障碍控件树、鼠标点击/拖拽、键盘输入、按键组合、滚轮，以及屏幕边缘呼吸光晕提示。

> 状态：MVP / 早期版本。已在本机 macOS + Apple Silicon + OpenCode v2.5.1 上实测，其他环境欢迎反馈。

## 功能

插件在 `desktop` 命名空间下注册 7 个工具：

| 工具 | 作用 |
|---|---|
| `desktop_screenshot` | 截取指定显示器，返回按逻辑点 1:1 缩放后的 JPEG |
| `desktop_ax_tree` | 读取前台应用（或指定应用）的 macOS 无障碍控件树，返回控件文本与中心全局坐标 |
| `desktop_click` | 鼠标点击（左/右/中键，单击/双击/三击，支持 `modifiers` 修饰键） |
| `desktop_drag` | 鼠标拖拽（选文本、拖滑块/滚动条、移动窗口、拖文件），支持 `modifiers` 修饰键 |
| `desktop_type` | 输入任意 Unicode 文本，换行符发送回车 |
| `desktop_key` | 发送按键或组合键（`Return`、`cmd+c`、`cmd+shift+4` 等） |
| `desktop_scroll` | 滚轮滚动（`dy` 正数向下） |

附加能力：

- **屏幕边缘呼吸光晕**：每次主动操作时，所有显示器四周出现从边缘向内衰减的微蓝色渐变光晕，带呼吸脉动，动作结束约 3 秒后淡出；独立透明浮层，不拦截鼠标、不抢焦点
- **多显示器支持**：截图按逻辑点 1:1 输出，Retina 自动缩放；副屏使用 `display` + 截图内坐标即可
- **AX 树定位**：返回元素中心全局坐标，可直接传给 `click` / `drag`
- **修饰键**：`cmd` / `ctrl` / `alt` / `shift` / `fn`，例如 `modifiers: ["ctrl"]` 左键点击模拟 macOS 右键菜单
- **单二进制 helper**：全部桌面动作在同一个 Swift 二进制中，ad-hoc 签名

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

## 坐标约定

- 截图会从 Retina 物理像素缩放到显示器逻辑点，因此图像像素与 `click` / `scroll` 的 x/y 1:1 对应。
- 多显示器：截图返回 `display.index`，在非主显示器上点击/滚动/拖拽时传入相同的 `display`，x/y 使用该截图内的坐标（拖拽时起终点都用该显示器内的相对坐标）。
- AX 树返回的 `@(x,y)` 是元素中心点的**全局逻辑坐标**，直接传给 `desktop_click` / `desktop_drag`，不要传 `display`。
- Electron / 浏览器类应用的 AX 树可能只暴露少量顶层节点，此类应用优先用截图定位。

## 手动测试 helper

```sh
./bin/cua-helper status
./bin/cua-helper screenshot --out /tmp/shot.jpg
./bin/cua-helper ax-tree --app TextEdit
./bin/cua-helper click --x 300 --y 200 --mods ctrl
./bin/cua-helper drag --from-x 200 --from-y 200 --to-x 400 --to-y 300 --mods shift
./bin/cua-helper type --text "hello 你好"
./bin/cua-helper key --combo "cmd+shift+4"
./bin/cua-helper scroll --dy 400 --x 300 --y 300
./bin/cua-helper overlay --show --ttl 3000
```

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
- 还没有应用级授权确认、全局紧急中断热键、动作串行化等产品级安全能力；详细设计见 issue/后续迭代
- `desktop_type` 通过 CGEvent 注入 Unicode，极少数应用或安全输入框可能不生效
- Electron / Chromium 类应用的 AX 树节点有限，通常需要配合截图使用
- 辅助功能/屏幕录制权限归属于运行 OpenCode 的应用进程；更换启动方式后可能需要重新授权

## License

[MIT](./LICENSE)
