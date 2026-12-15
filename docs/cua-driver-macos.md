# Cua Driver：macOS 后台操作源码与对照实验

**结论：可以直接使用 Cua Driver。建议先在现有 OpenCode 插件内接入它的 TypeScript SDK，作为按窗口操作的可选后端。** 本机实测解决了[先前实验](./background-computer-use.md)的 Electron 画布拖拽问题。它仍有兼容边界：依赖 Electron 主进程调试能力，且在同一画布上拒绝了后台滚轮。

本次是插件引入该依赖之前的独立实验。最终采用的单引擎方案见[重写方案](./rewrite-plan.md)。文中的“窗口”均指本机登录桌面上的真实应用窗口，不是虚拟机。

## 版本与验证范围

- 2026-12-15，Apple Silicon，macOS 27.2.1。沿用上次的 AppKit 测试程序和同一份 Electron 45.7.0 画布代码。用 `NSWorkspace` 后台启动测试程序，Driver 只操作测试进程的指定窗口。
- 源码：[cua-driver-rs-v0.76.4，提交 65c84a9](https://github.com/trycua/cua/tree/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver)。运行：[npm `@trycua/cua-driver@0.76.2`](https://www.npmjs.com/package/@trycua/cua-driver/v/0.76.2)。[两版本差异](https://github.com/trycua/cua/compare/cua-driver-rs-v0.76.2...cua-driver-rs-v0.76.4)中，macOS 平台代码只有 `tools/press_key.rs` 变化，涉及系统打开面板的按键路由，未修改拖拽实现。
- Node 25.6.1 和 Bun 1.3.11 均能创建、关闭进程内 SDK。下列 GUI 实验使用独立 Bun 进程，非 OpenCode 服务进程。没有安装全局 CLI、启动 Cua Spaces 或改动 OpenCode 配置。

## 一、Electron 拖拽为什么这次能成功

之前的 Swift 实验把鼠标事件投递到正确窗口，页面也收到了按下、移动和释放。但 Chromium 在生成移动事件时会查询系统鼠标按键状态。定向事件没有改变真实鼠标的按下状态，所以移动时 `buttons=0`。画布的逻辑是 `if (event.buttons)` 才移动圆点；修正窗口坐标仍然无法解决。

Driver 对 Electron 使用了另一条路径：

1. [drag.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/tools/drag.rs#L290-L365) 把截图像素换算成窗口逻辑坐标，两个端点使用同一窗口几何信息；识别为 Electron 后进入专用分支。
2. [electron_js.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/browser/electron_js.rs#L54-L76) 通过目标进程的 Node Inspector 在主进程执行操作。它会尝试启用尚未运行的 Inspector。若应用构建禁用了该能力，Driver 会返回 `background_unavailable`。这条路径涉及主进程脚本执行，不能把它等同于只读 AX 访问。
3. [electron_drag.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/input/electron_drag.rs#L108-L200) 用窗口编号匹配 `BrowserWindow`，扣除标题栏偏移并处理页面缩放。首选 `webContents.debugger` 的 CDP 输入，在左键移动期间显式传递 `buttons=1`。若调试器无法附加，代码还有 `webContents.sendInputEvent` 路径，但它仍要求能进入主进程。HTML5 拖放另有拦截和投递逻辑。

**实测命中 CDP 路径。** 窗口 410 × 420 点，截图 820 × 840 像素。按截图坐标从 `(100,706)` 拖到 `(640,706)`，420 ms、6 步。分别用 SDK 的 `drag()` 和显式 `delivery_mode:"background"` 的 `callTool("drag", …)` 各做一次。两次日志均为：按下 1 次，按住移动 6 次，释放 1 次。画布内横坐标从 30 变到 300。没有验证禁用 Inspector 的发行版、备用输入路径或 HTML5 文件拖放。

| 先前 Swift 定向事件 | Cua Driver 拖拽后 |
|---|---|
| ![原实验：画布 drag 为 0，圆点仍在左侧](./images/background/electron-after.png) | ![Driver：画布 drag 为 6，圆点在右侧](./images/background/driver-electron-drag.png) |

## 二、同一批窗口的其他结果

| 操作 | 实测结果 | 对插件的影响 |
|---|---|---|
| Electron 可访问性树 | 默认获取窗口状态时已读到 `Confirm`、输入框及可用的元素令牌 | 可以优先使用窗口快照，不用只凭全屏截图定位 |
| Electron 按钮和滑块 | 后台坐标点击触发 `Pressed · AX draft`，滑块从 10 变到 76 | 解决之前单用 `AXPress` 或写滑块属性时界面不变的问题；没有验证令牌点击能否达到相同效果 |
| Electron 中文输入 | `type_text` 指向网页输入框令牌时返回 `background_unavailable`；`set_value` 写入“后台编辑完成 · 579”，页面触发 `input`，截图一致 | 赋值和逐键输入语义不同；不要把插入文本自动替换为覆盖整个输入框 |
| Electron 列表与画布滚动 | 列表通过 AX 滚到第 20–24 行；画布返回 `background_unavailable`，`wheel:0` | 先前 Swift 实验中画布收到过滚轮。Driver 并非对所有动作都更强 |
| AppKit | 画布收到 6 次拖动和 3 次滚轮；中文 `type_text` 回读正确，`set_value` 返回已提交 | 测试窗口支持这些动作。系统级文件拖放仍需单独验证 |

| Electron 点击、调值、列表滚动后 | AppKit 拖拽、编辑、滚轮后 |
|---|---|
| ![Electron 的按钮回调已触发，列表显示第 20 至 24 行](./images/background/driver-electron-controls.png) | ![AppKit 中文输入、拖动和滚轮计数](./images/background/driver-native-controls.png) |

**焦点证据有边界。** 三轮运行中 `NSWorkspace` 都没有报告测试应用成为前台，开始和结束时的前台 PID 相同。但原生测试程序记录了 `NSApplication.didBecomeActiveNotification`，Electron 的点击测试也记录了 `browser-window-focus`。目标应用内部认为自己获得焦点，与系统切换前台应用是两件事。未验证操作期间用户连续打字是否丢键，也未逐帧核对窗口层级。

**投递不等于业务成功。** 拖拽返回 `effect:"unverifiable"`，实际已成功。结论来自控件回调、事件计数和截图。若业务动作可能产生副作用，应读回结果，不能因为返回值为 `unverifiable` 就重复操作。

## 三、macOS 源码路径

以下文件位于上游 `libs/cua-driver/rust/crates/platform-macos/src/`，另注明的共享模块除外。

| 环节 | 实现与限制 |
|---|---|
| 窗口观察 | [capture.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/capture.rs#L4-L45) 优先用 ScreenCaptureKit 独立窗口捕获，缓存捕获配置而非图片。兼容路径包括按窗口编号调用 `screencapture`，跨 Space 另有私有接口。此次只测当前桌面。 |
| AX 与窗口归属 | [ax/enablement.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/ax/enablement.rs#L4-L19) 请求开启 `AXManualAccessibility`，等待树生成，按 PID 和进程启动时间缓存；[ax/window_scope.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/ax/window_scope.rs) 在窗口匹配失败时不拿其他界面的树替代。 |
| 定向点击与原生拖拽 | [input/mouse.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/input/mouse.rs#L595-L675) 准备目标窗口的内部焦点，按 PID、窗口编号和局部坐标投递。使用与前次实验相同的非公开 `CGEventSetWindowLocation`，并区分 macOS 27 前后的坐标语义。[input/skylight.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/input/skylight.rs#L4-L20) 动态解析私有接口，部分路径可退回公开的进程投递 API，效果不保证等价。 |
| 文字和按键 | [tools/type_text.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/tools/type_text.rs#L899-L918) 区分网页控件、原生控件和坐标目标；[tools/set_value.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/tools/set_value.rs#L242-L266) 不把网页 AX 回显直接视为页面已提交。键盘事件另走 [input/keyboard.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/input/keyboard.rs)，不等于所有组合键均可后台使用。 |
| 滚动 | [tools/scroll.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/tools/scroll.rs#L198-L243) 对后台 Electron 优先走语义滚动。[ax/reveal_scroll.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/ax/reveal_scroll.rs#L4-L12) 查找视口外的目标元素并让它可见，不能等同于精确像素滚轮，因此没有子元素的 Canvas 和虚拟列表可能失败。 |
| 焦点保护 | [focus_steal.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/focus_steal.rs#L8-L24) 处理应用自激活，必要时恢复原前台；[focus_arbiter.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/focus_arbiter.rs#L4-L25) 尝试辨别用户主动切换。菜单的键盘焦点和窗口排序由 [key_focus_guard.rs](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/platform-macos/src/key_focus_guard.rs#L4-L27) 单独处理。这些机制包括事后恢复，并不承诺永远没有短暂变化。 |

## 四、怎么接入 OpenCode

| 路径 | 适用情况 | 代价 |
|---|---|---|
| **插件内调用 TypeScript SDK** | 保留 `desktop_*`、逐应用授权、动作串行化、停止机制和[蓝光设计](./activity-glow.md) | SDK 依赖原生绑定；本次验证了独立 Bun，仍需在实际插件进程验证加载、授权归属和中断 |
| 独立 `cua-driver mcp` | 想直接把上游工具提供给支持 MCP 的客户端 | 另一套工具入口，不会自动经过本插件的 `prepareApp`、敏感应用规则或蓝光逻辑。上游默认 `standard` 对普通操作不提示 |
| 复制底层实现 | 仅需要个别能力且必须自管实现 | 需要自行跟进系统私有 API、Electron 差异和焦点恢复，维护成本最高 |

SDK 包名为 `@trycua/cua-driver`，不是沙箱 SDK `@trycua/cua`。按 [TypeScript 初始化源码](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/typescript/src/daemon.ts)，macOS 默认优先连接可用的 Driver 服务；本次显式用 `CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })` 在进程内运行。该模式沿用宿主权限，不能直接绘制上游代理光标；而现有 Swift helper 可以继续负责蓝光。独立安装和 MCP 的权限归属见[上游说明](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/README.md#macos-process-identity-and-permissions)。

### 推荐的最小接入范围

1. **先选应用和窗口。** 将目标应用授权从“当前前台”扩展到明确的 Bundle ID、PID 和 `windowId`。授权后核对实际窗口归属。仅开放插件需要的动作，避免模型直接传入任意 Driver 工具名。
2. **窗口截图和动作共用上下文。** 用 `listWindows`、`getWindowState` 取得窗口快照和元素令牌。坐标使用该窗口最新截图的像素，不能再走已有的显示器 `scaleCoord`，否则重复缩放。SDK 的 `windowId` 是 `bigint`，对外 JSON 可用十进制字符串。
3. **显式后台操作。** 对支持的动作使用 `delivery_mode:"background"` 和窗口目标。按[共享投递规则](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/rust/crates/cua-driver-core/src/delivery.rs#L17-L85)，省略模式是后台优先，显式指定才禁止自动升级到前台。0.76.2 的类型化 `DragInput` 没有 `deliveryMode` 字段，本次通过 SDK `callTool("drag", …)` 验证了显式后台模式。拒绝时向用户说明原因，不能悄悄换成插件原来的全局点击。
4. **再验证投产条件。** 按 OpenCode 会话管理快照和 Driver 生命周期。将工具 `AbortSignal` 传入 SDK，检查取消拖拽后是否已释放按键；验证用户持续打字、窗口被遮挡、应用拒绝 Inspector、切换 Space 和插件卸载。测试结果决定是否扩大默认使用范围。

Driver 核心采用 [MIT 许可证](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/LICENSE.md)，允许使用、修改和分发，分发副本或实质代码时保留版权及许可声明。本实验不需要 Cua Spaces、虚拟机或另行授权的可选视觉扩展。上游的[平台测试记录](https://github.com/trycua/cua/blob/65c84a97cd518173aab66e9f4b4189cd1a353f92/libs/cua-driver/docs/action-support.md)包含预期拒绝，不能把测试通过率解读成任意应用的动作成功率。
