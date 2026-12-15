# macOS 后台操作实验记录

**2026-12-15 · macOS 27.2.1（Apple Silicon）· Electron 45.7.0**

本次验证了在用户继续使用前台应用时，能否观察并操作另一个应用的窗口。计算器可以完全通过公开 API 在后台完成计算。原生 AppKit 和 Electron 测试窗口都能后台改写文本、滚动和点击，但 **Electron 画布拖拽未通过**。部分坐标操作依赖未公开的 macOS 接口。

实验使用独立测试程序。当前插件仍通过 `screencapture -D` 截取显示器，通过 `CGEvent` 向全局输入流发送键鼠事件。`desktop_ax_tree` 能读取指定应用，但尚未提供按控件执行操作的工具。

## 验证方法

1. 授予辅助功能和屏幕录制权限。使用 `NSWorkspace.OpenConfiguration`，设置 `activates = false` 启动目标，记录 PID。Electron 测试窗口用 `showInactive()` 显示。
2. 监听 `NSWorkspace.didActivateApplicationNotification`，在启动、操作和截图时检查前台 PID。用户可以自行切换应用；判断标准是**测试应用没有成为前台**。实验没有向系统全局投递键鼠事件。
3. 通过 `AXUIElementCreateApplication(pid)` 读取目标控件树。优先使用控件动作或写入属性；另用自绘区域测试不依赖 AX 控件的坐标操作。
4. 从 `SCShareableContent` 按 PID 和窗口标题定位目标，使用 `SCContentFilter(desktopIndependentWindow:)` 和 `SCScreenshotManager` 单独截图。对照截图、AX 回读值和应用事件日志判断结果，不能只看 API 返回码。

首次直接运行原生测试程序时，它曾成为前台，脚本在发送输入前停止。改用上述后台启动方式后，最终测试未观察到目标应用抢占焦点。仅按 PID 和窗口尺寸选择截图还曾选中透明辅助窗口，因此测试增加了标题匹配。

## 计算器：只用公开 API

从显示 `0` 的系统计算器开始，依次按 AX 标识符找到 `One → Two → Three → Add → Four → Five → Six → Equals`，逐个执行 `AXPress`。计算及截图期间前台保持为 Chrome。控件树回读 `123 + 456 | 579`，窗口截图显示相同结果。

<img src="./images/background/calculator.png" alt="后台计算器显示 123 + 456 = 579" width="230">

## AppKit 与 Electron 对照

两套独立测试窗口均包含输入框、滑块、可滚动列表和自绘区域。Electron 另有确认按钮，点击后把输入内容显示在按钮上。画布分别记录按下、按住移动、释放和滚轮事件。

| 操作 | 原生 AppKit | Electron |
|---|---|---|
| 文本写入、改写 | `AXValue` 两次写入均生效 | 两次写入均触发页面 `input` 事件 |
| 列表滚动 | 设置滚动条到 60%，再发送滚轮，首行从 1 变到 35 | 对第 41 行执行 `AXScrollToVisible`，截图可见第 39–43 行 |
| 滑块 | `AXValue` 从 10 改到 75 | 写属性后仍为 10；窗口定向点击后为 76 |
| 按钮 | 系统计算器的 `AXPress` 生效 | `AXPress` 返回成功但未触发回调；窗口定向点击后按钮显示 `Pressed` 及输入内容 |
| 自绘区域滚轮 | 收到 1 次 | 收到 1 次 |
| 自绘区域拖拽 | 按下 1 次、拖动 6 次、释放 1 次，圆点横坐标从 30 变到 300 | 按下与释放各 1 次，移动时 `buttons=0`，拖拽计数为 0，圆点未移动 |

### 原生窗口

| 操作前 | 操作后 |
|---|---|
| ![原生窗口：列表首行 1，圆点在左侧](./images/background/native-before.png) | ![原生窗口：列表首行 35，圆点移至右侧，拖拽计数 6](./images/background/native-after.png) |

### Electron 窗口

| 操作前 | 操作后 |
|---|---|
| ![Electron：初始文本 AX draft，按钮 Confirm](./images/background/electron-before.png) | ![Electron：确认按钮显示改写后的文本，第 41 行可见，拖拽计数 0](./images/background/electron-after.png) |

## 哪些能力可以复用

- **先查 AX 支持。** Electron 默认只暴露了窗口按钮。按 [Electron 官方说明](https://www.electronjs.org/docs/latest/tutorial/accessibility#macos) 对测试应用设置 `AXManualAccessibility = true` 后，才读到网页内的输入框、按钮和滑块。文本实验验证的是写入控件值，不代表已支持任意后台按键、输入法或快捷键。
- **进程、窗口和坐标缺一不可。** 单用 `CGEvent.postToPid`，原生应用收到事件，但窗口编号是 `0`。用 `NSEvent` 指定窗口后，窗口编号正确，局部坐标仍然错误。本次通过未公开的 `CGEventSetWindowLocation` 补齐窗口坐标。原生画布拖拽还需要在定向鼠标事件上带 Command 标志；无该标志时，应用收到事件但画布未响应。这个组合可能改变其他应用的点击语义，不能视为通用实现。
- **按可观察结果验收。** Electron 返回成功的 `AXPress` 和滑块写入都没有产生预期效果。对按钮检查回调或界面状态，对拖拽检查目标位置及按键状态。仅收到按下和释放不能算作拖拽成功。

结论仅覆盖上述系统计算器和两个受控窗口。若接入插件，建议先实现按授权应用定位窗口、单窗口截图和 AX 控件操作，保留结果验证；后台动作不受支持时明确返回原因，避免自动切换为全局键鼠输入。

## 与 trycua/cua 的关系

截至仓库版本 `eb2bb10`，本插件和上述实验均未使用 [trycua/cua](https://github.com/trycua/cua)。`cua-helper` 是本仓库的可执行文件名：[build.sh](../build.sh) 将 [helper/main.swift](../helper/main.swift) 编译为 `bin/cua-helper`，[index.ts](../index.ts) 通过 `execFile` 调用它。

后续使用 [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) 单独复测了同一批测试窗口。它解决了本实验中的 Electron 画布拖拽问题，但拒绝了画布滚轮请求。详见 [Cua Driver 源码与对照实验](./cua-driver-macos.md)。
