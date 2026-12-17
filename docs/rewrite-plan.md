# OpenCode Computer Use 重写方案：后台优先的 macOS 与 Windows 桌面操作

**状态：macOS Apple Silicon 提供 15 个工具，Windows 11 x64 提供 16 个工具。** 两端都有后台应用授权、显式前台操作、主屏只读授权、红蓝光提示、无音频视频和实时 Agent。Windows 另支持显式还原并置前桌面版微信窗口。平台限制见 [README](../README.md#使用)。

## 1. 用户体验与核心决策

用户在编辑器里打字时，可以让 AI 在已打开的计算器中计算 `123 + 456`。AI 只观察获准的窗口，在后台按下按键，再读回 `579`。如果目标应用不支持某个后台动作，AI 说明卡在哪一步，用户决定是否交出前台。即使同意前台操作，目标仍是刚才选定的窗口。

| 决策 | 采用的做法 | 原因 |
|---|---|---|
| 执行引擎 | 插件内使用 `@trycua/cua-driver` 的进程内 SDK，前后台共用一个实例 | 复用窗口、快照和动作契约，在 `desktop` 入口统一授权和取消 |
| 投递方式 | 默认显式传 `background`；`foreground` 需要独立授权和新调用 | 后台失败不会触发鼠标移动、键盘接管或自动重放 |
| 观察与定位 | macOS 用 AX，Windows 用 UI Automation（UIA）；前后台共用控件令牌或窗口截图像素 | 切换投递方式不改变操作目标和坐标系 |
| 整屏观察 | 单独授权，只取主屏，不能用于输入 | 两个平台的 `get_desktop_state` 都没有指定副屏的参数 |
| 视觉反馈 | 插件按会话控制，macOS 和 Windows 分别绘制蓝光 | 用户能区分后台工作、前台接管和等待授权 |

首批验收环境是 **macOS Apple Silicon 和 Windows 11 x64**，使用本机已登录用户的交互桌面和 OpenCode V2。Windows 要在该桌面会话中原生运行 OpenCode 服务。上游也发布了 Windows ARM64 原生包，待真机验收后再列为支持平台。无需虚拟机、浏览器扩展、独立 MCP 服务或自研 Electron 调试通道。

## 2. 依据与已知边界

- **macOS 实测。** [Swift 后台实验](./background-computer-use.md)能完成计算器操作，但 Electron 拖拽的移动事件为 `buttons=0`。[Driver 对照实验](./cua-driver-macos.md)在同一画布上通过 Electron 主进程和 CDP 收到 6 次 `buttons=1` 的移动。该路径要求应用允许 Node Inspector，涉及在目标主进程执行脚本。普通列表滚动成功，Canvas 滚轮被拒绝。
- **Windows x64 实测（2026-12-15）。** 在独立临时目录加载 `@trycua/cua-driver@0.76.2` 和同版本的 [`@trycua/cua-driver-win32-x64-msvc`](https://registry.npmjs.org/@trycua%2Fcua-driver-win32-x64-msvc/0.76.2)。Bun 1.3.11 和 Node 22.23.5 均报告 `Embedded`，具名会话从 `active:true` 变为 `false`，`listHostSessionsJson()` 显示剩余会话为 0，随后 `shutdown()` 和 `uniffiDestroy()` 正常完成。Bun 的 `listToolsJson()` 确认 `click`、`drag`、`type_text`、`press_key`、`hotkey`、`scroll` 均声明两种 `delivery_mode`。本次只验证加载、接口和生命周期，未读取实际窗口或投递输入。
- **P0 + P1 Windows 11 x64 服务实测（2026-12-15）。** 用本机 OpenCode 2.5.1 独立服务、本地模拟的模型响应和 WinForms 双窗口验证 Code Mode。按 PID 列出两窗，选取 B 窗后读到 `Action-B` 和 1280 × 229 的窗口图；重载后可再次读取。拒绝授权时未调用 Driver 读取窗口。读取中断时 SDK 收到取消信号，结束会话后 `listHostSessionsJson()` 的 `count` 为 0；卸载时先 `shutdown()` 再释放绑定。
- **P1 身份核对。** 在独立 Bun 进程中运行插件，两个不同路径下的同名 Windows 测试程序返回两个 `appId` 候选，未询问授权或返回标题。分别按 `appId` 列出了各自的两个窗口，交换 HWND 后均返回 `target_changed`。本机 `MicrosoftWindows.Client.CBS` 包的 `CortanaUI` 和 `InputApp` 分别按具体 AUMID 匹配本地化名称、PID 和授权资源，交叉复核被拒绝；该项只核对身份，未读取两个系统应用的窗口内容。
- **上游契约。** [投递规则](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/cua-driver-core/src/delivery.rs#L16-L76)区分省略模式、严格后台和显式前台。[macOS](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/tools/get_desktop_state.rs#L42-L55) 与 [Windows](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/get_desktop_state.rs#L41-L53) 的整屏截图都限主屏。这不限制按窗口选择副屏上的应用。
- **上游测试。** [平台动作记录](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/docs/action-support.md)中的 Windows 用例包含预期拒绝。WPF、WinUI 3 的部分控件可后台操作；Electron 后台输入、滚动和被遮挡的拖拽可能被拒绝。不能把 macOS 的 Electron 结果外推到 Windows。
- [蓝光实验](./activity-glow.md)：OpenCode 2.5.1 的工具 Hook 能识别 Code Mode 内部调用。进度说明的首帧已验证，最终回复首帧和不同传输方式仍需验证。

**两端都要在真实 OpenCode 服务中验收。** 独立运行时能加载 SDK、系统前台 PID 不变、Driver 报告已投递，分别不足以证明插件能加载、用户打字不丢键、业务操作已完成。前台投递和执行中取消也需分别实测。

### Windows P3、P4 和实时视频验收（2026-12-17）

Windows 11 x64、单屏 96 DPI、OpenCode 2.6.0、Bun 1.3.11、Cua Driver 0.76.2。使用专用 WinForms 双窗口和本地模型响应桩。以下命令在构建 helper 后运行。

- `bun run test:foreground`：同一进程 A 窗拥有焦点时拒绝 B 窗输入；B 窗置前后，按钮单击、中文插入、Shift+左方向键、Shift 单击和滚动均走 `global_input` 且应用回读一致。灰色测试板覆盖主屏时，截图为 `1280×720`，边缘无提示色，未生成窗口快照。
- `bun run test:foreground:driver`：Shift 单击、16 个 UTF-16 单元的单批文本及组合键在应用回调中取消，返回 `cancelled` 和 `unverifiable`，旧快照失效，按键和鼠标已释放，Driver 会话数归零。已送入系统的一批文本仍可完整生效，不能重放。
- `bun run test:video:windows --display`：灰色测试板下的 B 窗流为 `960×150`，主屏流为 `960×540`，解码后分别为蓝窗和灰屏；验证控制通道、关键帧、调码率、窗口缩放失效和显式停流。Chrome 本机预览另验证 `1280×200` 实际播放且音轨为零。
- `bun run test:agent:windows`：隔离 OpenCode 服务验证窗口流与 Agent 拒绝、主屏独立拒绝、本地模型接收 JPEG、按帧坐标点击、UIA 替换和翻页、动作回读与停流。
- `bun run pack:windows`、`bun run test:release:windows`：按[安装指南](./windows.md)核对 ZIP、SHA-256 与 33 个文件，在含中文和空格的临时目录安装生产依赖、本机编译，核对 16 个工具、三类权限、卸载重载和缺失原生包诊断。源码包不捆绑 FFmpeg。

窗口缩放、上下文和坐标按物理像素处理。副屏及混合 DPI、真实用户并行打字和外部视觉模型未在本轮验证。

### macOS P4 安装与发布验收（2026-12-16）

在 macOS 27.2.1 arm64、OpenCode 2.5.1、Bun 1.3.11 下，按[安装指南](./macos.md)验证本地目录插件。验收对象是 `opencode-computer-use-0.1.0-darwin-arm64.tar.gz`，依赖联网安装，Swift helper 在安装机编译并做 ad-hoc 签名。

- **全新安装：** 分别使用独立空缓存。全新检出执行 `bun install --frozen-lockfile` 装入 230 个包；发布包在含中文和空格的目录执行 `bun install --production --frozen-lockfile` 装入 227 个包。Driver SDK 和 arm64 原生包均为 0.76.2，sharp 0.34.5、libvips 8.17.3 可加载。helper 通过 `codesign --verify --strict` 和标识符检查。移走临时副本的原生包后得到 `driver_unavailable` 和匹配的包名、架构及版本。
- **发布内容：** [打包与验收脚本](../scripts/release.ts)生成归档和 SHA-256 文件。当时核对 15 个文件，包括入口、源码、锁文件、构建脚本、安装指南、MIT 及原生运行时声明。未打入开发测试、历史截图、其他平台 helper、预编译二进制或 `node_modules`。
- **真实服务：** [隔离服务](../test/desktop/accept.ts)加载解压目录。Code Mode 实测 9 个工具，无拖拽或旧别名；移除配置并重载后为 0 个，恢复后为 9 个且能读取原窗口。读取安装指南中的 `ask` 规则，核对观察和后台点击询问同一 Bundle ID、前台输入单独询问该 ID、主屏询问 `primary`。非交互 CLI 自动拒绝询问，另用显式允许规则完成六个后台工具回读、快照失效和双窗隔离。测试应用未成为系统前台。
- **显示器：** 源码安装和首轮解包联测覆盖主屏 144 DPI、副屏 72 DPI；最终空缓存验收时为单屏，主屏 144 DPI。前台键鼠与主屏图像沿用下方 P3 专项验收，P4 默认仅检查其工具注册和授权。

复现：在仓库根目录安装开发依赖后，依次执行 `bun run pack:macos`、`bun run test:release:macos`。实际分发文件位于 `dist/`，发布验收命令直接检查已有归档。

### macOS P3 验收（2026-12-16）

- **权限和窗口。** 在 OpenCode 2.5.1 服务中允许测试应用的 `desktop` 后，分别拒绝 `desktop_foreground` 和 `desktop_display`，两者均未投递。独立放行这两项后，A 窗置前时发给 B 窗的点击返回 `target_focus_unconfirmed`。B 窗置前并重新观察后，按钮点击、中文插入、Shift+左方向键、Shift 像素单击和单次滚动均由应用回读确认，A 窗状态未变。按钮令牌点击报告 `accessibility`，其余四项报告 `global_input`。
- **同一实例切换通过。** 复现时，后台动作结束后测试程序调用 `NSApp.activate`，成为系统前台约 53 ms 后又失焦。0.76.2 的 [窗口顺序保护](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/key_focus_guard.rs#L270-L349)在后台动作结束后继续观察 2.5 秒，可能撤回应用自行激活；[真实用户切换另有判断](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/focus_arbiter.rs#L234-L246)。`bun run test:foreground` 等保护期结束后才让测试程序自行置前，同一实例连续完成后台动作、A 窗错窗拒绝和 B 窗前台操作，中间不重载插件。正式工具没有固定等待、自动置前或重试，仍要求观察和投递前的焦点都匹配。
- **主屏和蓝光。** 主屏返回 `1279×827`、`desktop-image`，没有窗口快照。另在双屏上验证亮度切换、13 秒续期、隐藏与恢复，灰色测试板截图未混入蓝光。详见[实测记录](./activity-glow.md#落地与验收)。

**前台中断。** [真机脚本](../test/desktop/foreground.ts)在测试应用首次回调时取消，对比回调时、Promise 结束时和随后 1.5 秒的应用状态，同时核对 Shift、左方向键、鼠标左键的系统按下状态和 A 窗隔离。

| 路径 | 实测结果 | 插件处理 |
|---|---|---|
| Driver 普通拖拽、Shift 拖拽 | 普通拖拽 800 ms、6 步到达 `x=320`。两种拖拽均在第 1 步取消，Promise 结束后仍收到 5 次移动及松开 | 取消不通过，`desktop_drag` 不注册 |
| Driver 512 字前台插入 | 首次回调和 Promise 结束时均为 16 字，之后仍写入 496 字 | 取消不通过，按 [Unicode 批次大小](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/input/keyboard.rs#L165-L204)限制为 16 个 UTF-16 单元，拒绝回车、换行和 Tab。512 字请求在投递前拒绝 |
| 正式工具 Shift 像素单击、16 字前台插入、Shift+左方向键 | 三项均返回 `cancelled`、`unverifiable`，旧快照失效，应用无后续输入，按键和鼠标已释放，会话数归零；下一次普通左方向键不带 Shift | 开放已验收路径，已送达的部分不视为撤销 |

### macOS 真机验收（2026-12-16）

环境：macOS 27.2.1 arm64、OpenCode 2.5.1、Bun 1.3.11、Cua Driver 0.76.2。`test:desktop` 用隔离的真实 OpenCode 服务和本地模型桩，`test:background`、`test:electron` 和 `test:typing` 在独立 Bun 进程中调用已注册工具。

- **Code Mode 读写联测通过。** 同一条 `desktop` 拒绝规则同时拦截窗口读取和点击。仅放行测试应用 `appId` 后，重载并在同一会话中调用六个后台工具：复用运行实例、令牌单击、中文插入、左方向键、滑块赋值和单次滚动。旧快照再次点击返回 `stale_snapshot`；应用只记录一次点击，B 窗 AX 与应用文本一致，A 窗未变。测试应用收到 5 次 AppKit 激活通知，未成为系统前台。
- **只读服务通过。** `bun run test:desktop` 核对拒绝授权、Code Mode、AX 按钮、图片尺寸与中心色、重载后重新观察。A 在 2× 主屏为 `768×444`，B 在 1× 副屏为 `1280×203`；单屏 2× 也通过。直接启动的 AppKit 应用可能没有 `NSRunningApplication.launchDate`，helper 现用 `proc_pidinfo` 的进程启动时间复核身份。
- **独立进程补测。** 两个具名会话串用快照返回 `stale_snapshot`，中断读取后能恢复观察，结束后 `listHostSessionsJson()` 计数为 0。隔离目录缺少 SDK 时返回 `driver_unavailable`，包含架构和版本。临时安装的测试应用按 Bundle ID 冷启动、再次调用分别返回 `started`、`reused`。
- **计算器通过。** 从清零后的 `0` 开始，每次重新获取 AX 按钮令牌，依次输入 `123 + 456 =`。AX 和 `460×816` 窗口截图均显示 `579`，NSWorkspace 未报告计算器成为前台。
- **AppKit 后台操作。** `bun run test:background` 验证 B 窗令牌及像素点击、缩放后旧快照失效、中文插入、Shift+左方向键与普通左方向键、单次滚动、滑块 `10 → 76`，A 窗状态未变。上游会[为后台 AXPress 设置应用内键窗口](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/tools/click.rs#L2302-L2326)。`applicationDidBecomeActive` 单独计数；若回调时 NSWorkspace 的前台 PID 属于测试应用，或 NSWorkspace 报告该应用成为前台，即使随后恢复也判失败。
- **真实并行打字。** `bun run test:typing` 在独立[前台编辑器](../test/desktop/Typing.swift)中手打 `1234567890`，持续 30 秒。68 次数字按键与 68 个字符逐字一致，序列无断点，其中 53 次按键落在后台动作调用期间。751 次采样未发现前台或编辑焦点丢失、鼠标位移、测试窗口置前；没有窗口或应用失焦通知。[后台测试](../test/desktop/typing.ts)读取 B 窗 AX 和截图 29 次，令牌点击 5 次、像素点击 4 次、中文插入 4 次、Shift+左和普通左方向键各 4 次、滚动和滑块赋值各 4 次，全部经应用回读，A 窗状态未变。每种动作都与打字有重叠。原测试因 AppKit 内部激活通知退出码为 1；按实际前台干扰标准复核本次记录，结果通过。未测试已拦截的拖拽和原生单行文本替换。
- **Electron 45.7.0 arm64。** `bun run test:electron` 分开放置 A、B，核对 B 的 AX 与 `720×488` 截图。列表实际滚动，中文赋值和按钮令牌点击各触发一次，A 窗和焦点未变；网页插入、自绘区滚动被拒绝。单独实测像素点击产生 `focus`，已在插件投递前拦截。A 完全遮挡 B 时，列表滚动被拒绝；拖拽返回 `electron_main_process_unavailable`，但页面已收到按下和一次移动，不能按未投递处理。

**执行中取消。** 以下是加限制前的真机记录。外层 Promise 已结束时，原生工作仍可能继续：

| 路径 | 中断与回读 | 当前内部入口 |
|---|---|---|
| AppKit 和 Electron 拖拽 | 800 ms、6 步，第一次移动后取消，最终各收到 6 次移动和松开 | 拒绝后台拖拽 |
| AppKit 连击、连续滚动 | 首次点击后取消仍有下一次；首个滚轮事件后取消，最终收到全部 10 次 | 只允许单击、`amount:1` |
| 原生单行 `set_value` | 第 1 个汉字时取消，调用返回时为 1 字，之后达到 100 字 | `AXTextField` 仅在快照能确认 `AXWebArea` 祖先时允许赋值，滑块可用 |
| AppKit `type_text`、组合键 | 观察到插入 30,000 字后取消，内容完整保留；收到 Shift+左方向键时取消，下一次普通左方向键不带 Shift | 返回 `cancelled`、`unverifiable`；重新观察 |

取消时 SDK 可能返回 `session_cleanup_pending`，表示最后一个执行中调用结束后由 SDK 清理。实测会话从 `ending` 变为 0 个，插件保留原取消结果，其他清理错误仍上报。

### 可复现验收与 P2 限制（2026-12-15）

- [只读服务验收](../test/desktop/accept.ts)：本机 Windows 11 单屏 96 DPI，`bun run test:desktop` 从模型收到的实际图片核对中心色、尺寸和窗口控件。A 为绿色 `384×220`，B 为蓝色 `1279×201`，重载后再读 A。Windows 混合 DPI 及副屏仍需真机运行。
- [内部后台动作验收](../test/desktop/background.ts)：`bun run test:background` 依次复用独立的 [WinForms](../test/desktop/WindowPair.cs) 和 [WPF](../test/desktop/WpfPair.cs) 双窗口实例；`bun run test:background --winui` 使用 [.NET 10 与 WinUI 3](../test/desktop/winui/WinUiPair.csproj) 单独验收。三组都按标签定位 B 窗按钮，令牌点击回调只触发一次，中文赋值经 UIA 和应用回读一致。A 窗状态未变，测试窗口未收到激活事件。Windows 真实用户并行输入和系统计算器尚待验收。
- **窗口与控件：** WinForms 依次读取 B、A 两张不同尺寸的图像后，使用 B 的像素坐标再次点击 B 按钮；缩小 B 窗后，旧快照返回 `stale_snapshot`。指定编辑框收到一次左方向键。WPF 和 WinUI 3 的滑块都由 10 变为 76；Driver 对这两种窗口的文本和滑块赋值均返回 `unverifiable`，实际效果由应用回读证实。
- **组合键：** `ctrl+a` 在 WinForms 被 Driver 拒绝。在 [WinUI 3](../test/desktop/winui/WinUiPair.cs) 中给 `Edit-B` 令牌发送同一组合键，`Action-B` 的按钮回调计数却从 0 变成 1。0.76.2 的 [Windows hotkey](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/hotkey.rs#L306-L329) 按整个窗口查找快捷键，无法限定到指定控件。插件在投递前拒绝 Windows 后台组合键，回归验证 `Ctrl+A` 不再触发按钮。
- **中键：** 在 Windows 上直接向 WinForms 按钮发送一次像素中键点击，Driver 走 [UIA Invoke](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/click.rs#L1393-L1406)，触发了普通按钮回调。内部入口在投递前拒绝 Windows 后台中键点击。
- **Windows Electron：** [遮挡验收](../test/desktop/electron.ts)使用 [Electron 双窗口程序](../test/desktop/ElectronPair.cjs)和 45.7.0 x64 运行时。A 完全遮挡 B，UIA 和截图边缘颜色分别匹配两窗，B 图像为 `360×243`。B 列表滚动位置从 0 变为 96，中文赋值触发一次 `input`，两次 Driver 结果均为 `unverifiable`。应用回读确认效果。插入、`ctrl+a` 和拖拽被拒绝，未收到相应页面事件。
- **Chromium 点击：** 单独实测 B 按钮令牌点击走 `synthetic_events`，回调触发一次，但 Electron 收到了 `focus` 事件。[令牌点击](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/click.rs#L1030-L1066)和[像素单击](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/click.rs#L1336-L1349)共用这条投递路径。按 [Driver 的窗口类判断](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/input/mouse.rs#L405-L427)，插件在授权后复核目标 HWND，对 `Chrome_WidgetWin_*` / `CefBrowser*` 顶层窗口拒绝后台点击。回归验收核对了两种定位的拒绝、窗口层级、`focus` 和 `WM_ACTIVATEAPP`，两窗均未激活。
- **启动：** `App Paths` 也包含新版记事本和画图等打包应用的 `WindowsApps` 路径，不能按经典应用启动。按本地化名称识别的未运行计算器返回 `background_unavailable`。另用临时测试程序注入安装记录，实测 `start_minimized:true` 未获前台锁时返回该错误，进程数为 0；成功冷启动仍待验收。
- **插入与按键：** 0.76.2 的 [UIA 树](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/get_window_state.rs#L207-L214)省略空值。实测 `verify_state` 对空编辑框的 `value_equals:""` 返回 `unknown`。未明确报告空值或无法确认插入点时返回 `target_focus_unconfirmed`，不会改为赋值。macOS 的[后台像素聚焦](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-macos/src/tools/mod.rs#L1033-L1046)在未确认焦点时也可能继续。当前内部插入和按键均要求控件令牌。
- **部分写入：** WinForms 编辑框收到 33,000 个字符的赋值请求，实际只保留 32,767 个。Driver 返回 `write_not_applied`，插件保留 `driverEffect:"mismatch"`、`route:"win32_edit"`，标记为 `unverifiable` 并要求回读。错误码本身不能证明原值仍在。
- **滚动：** Windows [UIA 路径](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/uia/scroll.rs#L167-L190)使用 `ScrollAmount_Large*`。直接传 `by:"line",amount:1` 时首行索引从 0 变为 6。内部入口仅接受可滚动控件的 `by:"page",amount:1`。

**Windows 执行中取消。** 下列 Driver 边界由独立 WinForms 测试窗口直接记录。插件在进入 SDK 前拦截有后续输入的路径；`test:background` 验证这些拒绝以及实际的赋值中断。

- **连击：** 三次像素点击在首对按下、松开后中断，约 63 ms 时 Promise 抛出 `AbortError`，窗口随后累计收到三对事件。Windows 后台拒绝连击。
- **翻页：** 收到第一次 `WM_VSCROLL` 后取消。请求一页时首行索引为 7，未激活；请求三页时仍收到后两次滚动，首行索引为 21，窗口被激活。Windows 后台拒绝一次多页。
- **文本插入：** 直接调用 `type_text`，可写编辑框一次收到 `WM_SETTEXT`，30,000 个字符已生效。只读框和可写框都报告 `Edit`、`enabled:true`、`isPassword:false`、`actions:["set_value"]`。只读框实际进入 [WM_CHAR 回退](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/type_text.rs#L594-L663)，256 条消息中有 240 条在 Promise 中断且测试窗口收到中断通知后才到达。即使控件树明确给出空值也无法排除这条路径，暂不开放 Windows 后台插入。
- **显式赋值：** `test:background` 在 B 窗口的 `TextChanged` 回调中暂停 `EM_REPLACESEL` 的返回。此时取消 30,000 个汉字的 `set_value`，插件报告 `cancelled`、`unverifiable`。应用只记录一次修改，内容完整保留；旧快照失效，随后可重新观察。
- **拖拽取消：** 在临时 WinForms 窗口上直接调用 0.76.2 的 `drag`，800 ms、20 步。第 7 次移动后中断，Promise 立即抛出 `AbortError`，但窗口仍收到其余 13 次移动及松开事件。因此 Windows 后台拖拽在投递前拒绝。

## 3. 架构与职责

```text
OpenCode / Code Mode → desktop_* 工具
└─ 插件：解析目标 → 授权 → 排队 → 复核目标 → 投递 → 读取证据
   ├─ Cua Driver SDK
   │  ├─ 应用与窗口、AX / UIA、窗口及主屏截图
   │  └─ 指定窗口输入：background / foreground
   └─ 平台 helper（macOS / Windows）
      ├─ 进程身份、系统权限与前台窗口核对
      └─ 光晕浮层 ← 插件根据会话事件和工具 Hook 控制
```

### 文件安排

| 文件 | 职责 |
|---|---|
| `index.ts` | 通过 `Plugin.define` 注册 `desktop` 命名空间和 Code Mode 工具；管理加载、卸载、会话事件及动作队列 |
| `src/desktop.ts` | 工具契约、应用与前台授权、目标复核、动作排队和结果判断 |
| `src/driver.ts`、`src/actions.ts` | SDK 加载、会话、观察、快照、输入参数与返回值映射。集中处理固定版本的 SDK 差异 |
| `src/helper.ts` | 按平台调用本地身份核对、权限检查和浮层命令 |
| `src/activity.ts` | 维护每个会话的桌面阶段、执行中调用和蓝光模式，驱动当前平台的浮层 |
| `helper/main.swift` | macOS 应用身份识别、系统权限检查、前台窗口核对和光晕浮层 |
| `helper/windows/`（新增） | 用 Win32 核对进程身份、窗口归属及当前前台 HWND，绘制不抢焦点的提示浮层 |
| `package.json`、`bun.lock`、`build.sh`、`build.ps1`（新增）、`README.md` | 锁定 SDK 和原生包，分别说明两端构建、权限和使用步骤 |

平台 helper 负责身份、权限、焦点、提示、视频和微信前台逐字输入。窗口枚举、控件树、截图和常规输入统一交给 Driver。macOS 构建 `bin/cua-helper`；Windows 独立构建 `bin/cua-helper.exe`，无需 Swift 或 `codesign`。

### SDK 生命周期

以 [`@trycua/cua-driver@0.76.2`](https://registry.npmjs.org/@trycua%2Fcua-driver/0.76.2) 为初始基线，锁定同版本的 `darwin-arm64`、`win32-x64-msvc` 原生包，安装时按宿主架构选择。两端都在插件初始化时加载 SDK，显式设置 `CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })`，避免本机是否安装 `CuaDriver.app` 改变路由和权限归属。

- 每个插件实例持有一个 Driver。每个 OpenCode `sessionID` 映射到独立、短且不含用户信息的 Driver 会话名。显式开始会话，观察和输入使用同一会话；切换前后台不切换 Driver。
- 0.76.2 的类型化 `listWindows` 不接受 `session`。Windows 实测在具名会话中调用它会额外创建匿名会话，故改用固定的 `callTool("list_windows", …)` 传入 `session` 和 `pid`，从原始 JSON 数字读取精确的窗口 ID。`getWindowState` 使用类型化接口。
- 同一会话切到其他工具时关灯，但保留窗口上下文。本轮完成、中断或失败时，等待正在执行的动作结束，再清除快照并结束对应 Driver 会话。会话失效后需要重新观察窗口。
- 卸载时停止订阅和续期，结束本实例的会话，等待 `shutdown()` 后释放原生绑定。加载失败时所有桌面工具均返回 `driver_unavailable`。
- macOS 在实际运行工具的服务中核实辅助功能和屏幕录制权限归属；Windows 核实交互会话和进程完整性级别，记录系统阻止投递的具体原因。分发时保留 Driver 的 MIT 声明和原生包随附的 Node 运行时许可说明。

## 4. 工具设计

两端在 `desktop` 命名空间共同注册 9 个按需工具、3 个[视频流工具](./realtime-video-webrtc.md)和 3 个[实时 Agent 工具](./realtime-agent-runtime.md)。Windows 额外注册 `desktop_activate`。`desktop_drag` 因取消后仍继续投递而未注册。模型不直接调用 SDK，也不能传入任意 Driver 方法名。

### 4.1 应用与窗口

| 工具 | 主要参数 | 行为 |
|---|---|---|
| `desktop_launch` | `app` | 按名称或 `appId` 解析已安装应用并授权，优先复用运行中的实例。只在可后台启动时调用 `launch_app` |
| `desktop_windows` | `app` | 支持应用名称、`appId` 或 PID。授权后只列该应用的窗口，返回 `target`、标题、尺寸、可见和最小化状态 |
| `desktop_activate` | `target`, `mode:"foreground"` | Windows 桌面版微信专用。核对进程和窗口身份，按需还原并请求置前，旧快照失效。核对前台 HWND 后返回新快照 |
| `desktop_window_state` | `target`, `includeTree?`, `includeScreenshot?`, `query?`, `maxDepth?`, `maxElements?` | 调用 `get_window_state`，默认只读 AX / UIA 树，可同时取图或只取窗口截图。返回快照及本次观察结果。树和截图不能同时关闭 |
| `desktop_screenshot` | `mode:"foreground", display:"primary"` | 独立授权后调用 `get_desktop_state`，只返回主屏图像和元数据 |

应用名称不唯一时只提供必要的身份候选，不读取窗口内容。`desktop_launch` 不接收命令行、启动参数或任意文件路径，启动标识来自本机安装记录。启动后还没有可用窗口时返回应用身份和 `window_not_ready`，不再次启动。

- **macOS：** 按已解析的 Bundle ID 后台启动。
- **Windows 经典桌面应用：** 使用已核实的可执行文件和 `start_minimized:true`。系统不授予前台锁时返回 `background_unavailable`。最小化后需手动恢复窗口，桌面版微信也可另行授权调用 `desktop_activate`。
- **Windows 打包应用：** 由系统代理激活，[不能保证冷启动不抢焦点](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/launch_app.rs#L453-L480)。首版只复用已运行实例，未运行时返回 `background_unavailable`，请用户打开。

### 4.2 输入与操作

| 工具 | 主要参数（另需窗口和快照） | 语义与路由 |
|---|---|---|
| `desktop_click` | `elementToken` 或 `x,y`，可选 `button:"left",count:1` | 仅左键单击，优先控件令牌；前台像素单击可加 `modifiers:["shift"]`，对应 Driver 的 `modifier` 数组 |
| `desktop_type` | `text,elementToken?,method?` | 向编辑位置插入文字。Windows 支持前台 UIA Edit 控件或微信专用 `method:"unicode"`，单批最多 16 个 UTF-16 单元 |
| `desktop_set_value` | `elementToken,value` | 仅后台，显式替换控件值。区分值已写入与业务已提交 |
| `desktop_key` | `combo,elementToken?` | macOS 可省略令牌发送窗口级按键。Windows 必须提供控件令牌，后台仅单键，前台另支持 Ctrl+A/C/V/X/Y/Z 和 Shift+方向键/Home/End |
| `desktop_scroll` | `direction,amount:1,by`，定位用 `elementToken` 或 `x,y` | macOS 按行或页滚动；Windows 后台仅控件令牌翻一页，前台仅像素定位 |

所有输入都要求 `target` 和 `snapshotId`，默认 `mode:"background"`。两端点击、插入、按键和滚动还接受显式 `mode:"foreground"`。不接受 `display`、全局坐标或未指定窗口的输入。控件令牌与坐标互斥。工具 schema 和运行入口都拒绝缺少必填项或带有未声明字段的调用。

普通 `desktop_type` 和 Windows 的 `desktop_key` 必须提供控件令牌。微信自绘输入框可在确认光标和前台授权后逐字输入：macOS 传 `AXWindow` 令牌，Windows 用最新快照绑定已置前的微信窗口，省略令牌。macOS 的 `desktop_key` 省略控件令牌时仅向获准的指定窗口发送窗口级按键或快捷键，不聚焦页面内某个控件。Windows 上仅凭应用处于前台不能确定编辑位置。[UIA 后台输入](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/type_text.rs#L1245-L1265)在读不到选区时可能追加文本；非空字段无法确认插入点时应在投递前拒绝。用户要替换整个值时才使用 `desktop_set_value`。

### 4.3 目标与坐标

```json
{
  "target": { "appId": "com.apple.calculator", "pid": 1234, "windowId": "884" },
  "snapshotId": "obs-7",
  "treeSource": "AX",
  "elements": [{ "role": "AXButton", "label": "1", "elementToken": "s0000002a:11" }],
  "image": { "width": 460, "height": 816, "coordinateSpace": "window-image" }
}
```

以上为 macOS 示例。Windows 使用相同结构，`treeSource` 为 `UIA`，`windowId` 对应 HWND。`appId` 的取值见第 5 节。截图作为文件内容返回，`image` 只在有图时出现。

1. `windowId` 对外是十进制字符串，类型化 SDK 使用 `bigint`，经 `callTool` 传 JSON 时保留整数精度。插件按实际进程和窗口校验归属，不信任调用方填写的身份。
2. `snapshotId` 是插件为本次窗口观察生成的标识，关联 Driver 的快照、返回的令牌及本次图像信息。只截图时上游可能沿用控件快照，插件仍要区分新旧图像。只接受本会话、该进程和窗口的最新观察；窗口重建、尺寸或 DPI 改变、快照过期时要求重读。
3. 前后台以窗口截图左上角为原点，按返回图像的像素定位。优先通过 SDK 限制图片尺寸，只重编码时直接传像素。若插件二次缩放，分别按 `Driver 原图宽高 ÷ 返回图宽高` 换算一次，由 Driver 处理 Retina、Windows DPI 和窗口偏移。
4. 无图快照只能用于控件或已确认焦点的动作。主屏截图标记 `coordinateSpace:"desktop-image"`，不签发窗口 `snapshotId`。不能拿整屏图像定位窗口输入，也不把副屏请求改成截主屏。
5. 截图最长边 1280，目标约 80 KB；控件树默认最多 120 个节点，文本预算约 30 KB。若被截断，返回 `truncated`，支持按需缩小查询范围。只允许使用本次实际返回的元素令牌。

### 4.4 调用示例

**后台计算。** 从本机实际窗口读取按钮令牌，按下按键后核对显示值。

```text
desktop_launch(app="com.apple.calculator")           → macOS 后台启动或复用
desktop_windows(app="com.apple.calculator")          → 选择实际计算器窗口
desktop_window_state(target)                         → 读取按钮和初始显示值
desktop_click(target, snapshotId, elementToken)       → 按下当前快照中的“1”
… 每次重新观察取得新快照，再依次按 2、3、+、4、5、6、=
desktop_window_state(target, includeScreenshot=true) → 核对显示值和截图为 579
```

Windows 从 `desktop_windows(app="计算器")` 选择已打开的计算器（名称以本机为准），后续步骤相同。布局改变、令牌失效或结果不明确时重新观察。成功的依据是显示值 `579`，不是点击调用返回成功。

**Windows 前台滚动。** 假设选定的 Electron 窗口拒绝后台滚动，且确认没有投递。用户同意前台操作并将该窗口置前后，重新从窗口截图定位，再单独发起前台调用：

```text
desktop_window_state(target, includeScreenshot=true) → 取得新 snapshotId 和窗口图中的 x,y
desktop_scroll(target, snapshotId, x, y, direction="down", amount=1, by="page", mode="foreground")
desktop_window_state(target, includeScreenshot=true) → 核对列表是否向下滚动
```

## 5. 授权、前台与中断

### 5.1 应用身份与权限资源

`appId` 是插件从本机解析出的授权资源。应用名称和 PID 只用于查找，不作为持久授权依据。启动前核实安装记录；应用运行后按实际进程重新核实，操作窗口时再校验 `pid + windowId`。

| 平台 | `appId` | 身份依据 |
|---|---|---|
| macOS | Bundle ID，如 `com.apple.calculator` | 按应用包和运行进程核对 |
| Windows 打包应用 | `win32:aumid:<AUMID>` | 使用具体应用的 AppUserModelID，同一包里的多个应用分别授权 |
| Windows 经典桌面应用 | `win32:exe:<规范化的可执行文件绝对路径>` | 从安装记录和进程映像核实，不按短文件名、窗口标题或快捷方式命令行授权 |

Windows 的 [`list_apps`](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/rust/crates/platform-windows/src/tools/list_apps.rs#L134-L168) 可能返回空 `bundle_id`，也可能按文件名关联安装记录，不能直接沿用 macOS 判断。身份无法确认时返回 `app_unidentified`。敏感应用在询问前拒绝：macOS 沿用 `SENSITIVE_BUNDLES`，Windows 按已核实的应用身份覆盖密码管理器、凭据界面和系统设置。

### 5.2 授权与前台接管

沿用 [OpenCode V2 的 `ctx.permission.assert`](https://opencode.ai/docs/build/plugins/server#permissions)。每次调用都按 `desktop` 和已核实的 `appId` 检查同一份应用授权，先前保存的规则也覆盖后台操作。权限元数据展示动作、应用和模式。窗口标题、控件树和图像均在授权后读取。下表的前台和主屏权限属于 P3。

| 操作 | 需要的权限 | 调用约束 |
|---|---|---|
| 启动、列出窗口、读窗口、后台输入、窗口视频和实时 Agent | `desktop`，资源为 `appId` | 只访问已授权应用 |
| 指定窗口前台输入或 Windows 微信置前 | `desktop` 和 `desktop_foreground`，资源均为 `appId` | 必须显式 `mode:"foreground"`，提示可能激活窗口、占用真实键鼠或改变焦点 |
| 主屏截图、主屏流 | `desktop_display`，资源为 `primary` | `display:"primary"`，截图另需 `mode:"foreground"`，不带窗口目标，不授予输入权 |

三种权限必须能独立询问和拒绝；如果宿主无法区分，暂不开放对应的前台或整屏入口。保留 OpenCode 的拒绝语义。

后台无法完成时，返回原因和当前效果。若可能已经投递，先观察结果。用户同意前台操作并授予 `desktop_foreground` 后，显式 `mode:"foreground"` 调用会在投递前重新核对焦点；失焦则拒绝并消耗旧快照，不转为后台或粘贴重放。

执行前核对实际前台窗口：macOS 在观察和投递前核对 NSWorkspace 前台 PID 及 AX 焦点窗口编号，在独立授权后由 helper 激活目标应用并提升指定窗口。Windows 需先由用户置前或对桌面版微信显式调用 `desktop_activate`，使用 `GetForegroundWindow` 和 `GetWindowThreadProcessId` 核对 HWND 与 PID；像素路径另用 `WindowFromPoint` 验证落点。同一应用的另一个窗口也不算匹配。后台路径不会自动置前。

### 5.3 排队与投递

1. **先授权，再排队。** 复用 `createDesktopMutex`，同一插件实例共享一个动作队列。等待授权时不占用队列，取得执行权后复核取消状态、身份、窗口和快照；前台输入另核对实际焦点。
2. **绑定窗口。** 将目标映射为 Driver 的精确窗口目标 `pid + window_id`，或按上游接口使用已核实属于该窗口的 `element_token`。`foreground` 只改变投递方式，不把窗口换为 `kind:"desktop"`，也不省略目标让 Driver 猜窗口。
3. **显式选模式。** 点击、拖拽、文本、单键、组合键和滚动逐次指定 `delivery_mode:"background"` 或 `"foreground"`。省略模式只是后台优先，不能代替严格后台。不开启短暂前台回退或 `run_steps` 的 `foreground_fallback`。`launch_app` 按第 4.1 节单独处理；`set_value` 只走控件，Windows 显式传后台，macOS 不传该接口没有的模式字段。
4. **按固定版本映射。** [0.76.2 的 TypeScript 契约](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/libs/cua-driver/typescript/src/native/cua_driver_contract.ts)中，`ClickInput` 和 `ScrollInput` 有 `deliveryMode`，`DragInput`、`TypeTextInput`、`PressKeyInput`、`HotkeyInput` 没有。需要补充模式、点击修饰键或滚动令牌时，在 `src/driver.ts` 通过固定白名单调用 `driver.callTool(name, argumentsJson, { signal })`。两端分别验证参数实际生效；无法表达的组合明确拒绝。
5. **返回证据。** 保留 Driver 报告的投递路径和效果。发送、保存、删除等动作结果未知时先回读，不因拒绝建议、超时或取消而自动重放。

### 5.4 中断语义

排队取消直接退出；执行中将 `toolCtx.signal` 传给 SDK 异步参数或平台 helper 子进程。收到取消立即停止后续动作，待当前动作结束并清理后释放队列。前后台输入都由 Driver 释放本次动作按下的按键和鼠标按钮，插件不发送全局释放事件。

`AbortSignal` 使 Promise 结束不代表原生动作已经停止。两端分别验证拖拽中断、长文本中断和修饰键释放；若取消后仍收到后续输入或出现残留按键，相关路径不开放。已经发出的动作不声称已撤销。

## 6. 返回契约与失败处理

动作返回 `mode`、`target`、`effect`、`route`，按需附 `evidence`、`committed`、`code`、`reason` 和 `next`。类型化 `click()` 直接返回 `ActionResult`，拒绝时抛出 `DriverError.Tool`；`callTool()` 返回的 `ToolResult` 则需检查 `isError` 和结构化结果。映射时保留判断所需的字段，不重复打印整个 SDK 响应或截图 Base64。

插件在将输入交给 SDK 时消耗该窗口的快照。即使 Driver 返回拒绝，也要重新观察才能发起下一次输入。若 Driver 报告 `partial`、`mismatch`、`no_drop`、`suspected_noop` 等效果，保留在 `driverEffect`，对外按 `unverifiable` 处理；只有 `background_unavailable` 错误码、没有明确拒绝证据时同样要求先回读。

| 情况 | 结果或错误码 | 后续行为 |
|---|---|---|
| 控件回读、页面回调或业务状态已证实目标变化 | `effect: confirmed` | 说明证据；输入框写入不等于表单已提交 |
| 已发送但无法证明应用效果 | `effect: unverifiable` | 请求最新窗口状态，确认后才决定下一步 |
| 确定未投递 | `effect: refused` | 返回具体原因，不隐式切换前台 |
| 身份不明、没有就绪的窗口或存在多个候选 | `app_unidentified` / `window_not_ready` / `window_ambiguous` | 补充身份或重新列出并选择窗口，不重复启动 |
| 窗口归属、前台窗口或输入焦点不符 | `target_changed` / `target_focus_unconfirmed` | 停止输入，重新确认目标 |
| 快照过期、坐标来自其他图像 | `stale_snapshot` / `coordinate_mismatch` | 重新观察正确的窗口 |
| 请求非主屏的整屏截图 | `unsupported_display` | 提示主屏限制，不改截其他显示器 |
| 应用或系统权限不足 | `sensitive_app` / `permission_denied` / `system_permission_missing` | 保留 OpenCode 原有拒绝语义；指明缺失的权限 |
| SDK 或原生绑定无法加载 | `driver_unavailable` | 报告宿主平台、架构及依赖版本，所有桌面工具均不可用 |
| 后台能力受限、窗口被遮挡或 Windows 完整性级别阻止输入 | `background_unavailable` / `background_occluded` / `background_uipi_blocked` | 保留具体原因，不自动置前或提升权限 |
| 系统拒绝前台激活或无法安全投递 | `foreground_unavailable` | 停止并提示用户检查目标窗口，不转为全局输入 |
| 已取消或超时 | `cancelled` / `timeout` | 若可能已投递，标明效果未知，禁止自动重放 |

## 7. 蓝光和控制权

插件通过[已验证的 Hook 与会话事件](./activity-glow.md)维护桌面活动状态。蓝光表示连续桌面操作阶段，不能用它推断 AI 此后一定不会再调用桌面工具。

| 场景 | 反馈 |
|---|---|
| 仅解析身份、等待首次授权、列举候选窗口 | 不点亮；从已亮阶段进入权限等待时结束该段提示 |
| 已授权的后台启动、读窗口、点击、输入 | 首版在屏幕边缘持续柔和呼吸，不拉起窗口。通过遮挡测试后再开放窗口跟随，避免把被遮挡窗口的轮廓画到前台 |
| 显式前台接管、主屏截图 | 所有显示器边缘使用更明显的呼吸光晕 |
| 思考、观察间隔、`commentary`、Code Mode 外层 `execute` | 保持当前提示，不因单次动作结束熄灭 |
| 实际切到非桌面工具、用户接管、明确的最终回复 | 结束该会话的桌面阶段；仍在执行的动作结束后淡出 |
| 会话完成、失败、中断、空闲或插件卸载 | 清理相应的活动状态，无其他活动后淡出 |

按 `sessionID` 和调用 `id` 区分活动。`execute.before` 识别实际工具切换，工具内部授权并复核成功后亮起。前台提示优先于后台，某个会话结束不能关闭其他会话的提示。macOS Swift 浮层和 Windows Win32 浮层共用显示、切换样式和淡出指令；插件在活动期间续期，TTL 仅处理宿主异常退出。

第一版用工具切换和会话结束事件关灯；只有验证了 `final_answer` 首帧的提供商才提前关灯。不能把 `session.text.started` 当成最终回复，不能靠文本关键词猜测。两端浮层均不得拦截鼠标、抢焦点或进入返回的窗口和主屏截图。Driver 的代理光标不能替代会话蓝光。

## 8. 实施与发布

从 P0 起直接替换当前实现。各阶段只注册已完成的工具，`mode` 仅表示单次调用的前后台选择。发布前必须从源码、构建产物和使用说明中清除以下内容：

- `index.ts` 中直接调用 Swift 执行桌面动作的工具实现、临时截图文件、显示器比例缓存、全局坐标换算和异常输入清理。
- `helper/main.swift` 中的显示器截图、AX 树遍历、CGEvent 键鼠输入、像素滚动和 `release-all` 命令及其实现，以及对应的构建依赖。
- 按当前焦点猜测目标、按应用直接读取控件树、按显示器序号输入和使用 `dx,dy` 滚动的参数及示例。

| 阶段 | 实施内容 | 进入下一阶段的条件 |
|---|---|---|
| P0：替换引擎 | 移除 Swift 桌面动作及插件调用链，锁定两端原生包，在 OpenCode 服务中创建 Driver，验证具名会话、取消、卸载和热重载 | 真实服务可加载且无遗留会话；缺包能定位到架构和版本，无法绕过 Driver 执行动作 |
| P1：只读窗口 | 应用身份与授权、窗口列表、AX / UIA、单窗口截图和快照 | 双窗口、跨会话、Retina、混合 DPI 和副屏窗口定位正确；拒绝授权未读取内容 |
| P2：后台动作 | 接入后台启动、点击、插入、赋值、按键、滚动和拖拽，验证串行与取消 | 两端计算器、原生控件和 Electron 用例按平台得出预期结果；不支持时明确拒绝，无前台副作用 |
| P3：前台与反馈 | 同一 Driver 显式前台输入、独立主屏观察、两端蓝光和取消清理 | 权限可独立拒绝；真实前台输入可回读；失焦停止；中断无残留；蓝光正确收尾 |
| P4：按平台发布 | 核对安装说明、工具描述、示例和实际发布产物；验证两端全新安装 | 两端工具契约一致，每个平台通过对应验收后再宣告支持 |

## 9. 验收清单

| 用例 | 通过标准 |
|---|---|
| 真实宿主 | 两端 `bun install`，macOS `./build.sh`、Windows `.\build.ps1`，各自完成 OpenCode 服务加载、Code Mode 调用、卸载和重载；缺少原生依赖时能识别故障 |
| 应用身份与启动 | macOS 核对 Bundle ID；Windows 区分同名不同路径的程序和同包不同 AUMID。经典应用无法获得前台锁时不启动，打包应用冷启动受限时提示用户打开 |
| 计算器 | 两端从 0 输入 `123 + 456 =`，AX 或 UIA 与窗口截图均为 `579`，前台应用未切到计算器 |
| 真实并行输入 | 用户在前台编辑器连续输入已知文本，后台执行受支持的动作。前台内容无丢字、串字或乱序，焦点不丢失，鼠标不移动，无意外置前或桌面切换。AppKit 内部激活通知仅记录 |
| 原生控件 | macOS AppKit、Windows Win32 / WPF 和 WinUI 3 验证中文插入与替换、滑块、列表和自绘区域；非空文本插入不误覆盖或追加；不支持的路径给出原因 |
| macOS Electron | 普通列表可滚动；允许 Inspector 的画布拖拽记录 6 次 `buttons=1`，圆点到目标位置。禁用 Inspector 或 Canvas 滚轮不支持时明确拒绝 |
| Windows Electron | 验证 UIA 点击、被遮挡窗口、文本、组合键、滚动和拖拽；记录实际效果或明确拒绝。后台拒绝后无前台输入，另行授权后验证前台路径 |
| 指定窗口前台 | 两端逐项验证点击、修饰键、拖拽、输入、单键、组合键、行页滚动。核对 Driver 路由和控件回读；授权期间换到同进程其他窗口、窗口被替换或系统拒绝激活时停止 |
| 快照与坐标 | 双窗口、重开、跨会话、截图缩放、Retina、Windows 100% / 150% 混合 DPI 和副屏窗口分别验证前后台落点；过期令牌及整屏坐标不能用于输入 |
| 权限和主屏 | 敏感应用默认拒绝；应用、前台、主屏权限能独立拒绝。主屏只读，副屏整屏请求明确拒绝；Windows UIPI 阻止输入时不自动提权 |
| 取消与退出 | 两端分别在排队、前后台拖拽、长文本输入和持有修饰键时停止；无后续输入、残留按键、会话或光晕。下一次调用正常 |
| 蓝光 | 截图 → 思考 10 秒 → 进度说明 → 点击持续亮；转 Shell 后灭；再次读窗口重亮。最后一步为截图、会话中断及多会话并发均正确收尾 |
| 单一执行引擎 | 仅注册第 4 节中本平台通过验收的工具，无别名或版本开关。平台 helper 不含截图、读树或输入命令。移除 Driver 依赖后，任何桌面调用均无法执行 |
| 参数约束 | 缺少目标或快照的输入、数字显示器序号和 `dx,dy` 滚动均在投递前拒绝，不推断当前焦点或自动换算 |

**后续验收：** Windows 混合 DPI、副屏和真实用户并行打字仍需对应环境。窗口跟随光晕和 Electron Canvas 定向滚轮留待后续评估。
