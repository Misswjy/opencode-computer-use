# opencode-computer-use

[OpenCode V2](https://opencode.ai) 的本地桌面插件。按应用授权，在后台启动应用、观察指定窗口并操作控件。

**当前提供 8 个工具：2 个观察工具和 6 个后台操作工具。** macOS Apple Silicon 已通过 OpenCode 2.5.1 服务的读写验收；Windows 11 x64 已验证服务读取及独立进程中的部分后台动作，新增工具的服务验收待补。

设计和验收标准见[macOS 与 Windows 桌面操作重写方案](./docs/rewrite-plan.md)。Cua Driver 是唯一执行引擎，旧版工具接口已移除。

## 构建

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

在 OpenCode 的 `opencode.json` 或 `opencode.jsonc` 中合并以下配置，路径指向构建好的**插件目录**。macOS 示例路径为 `file:///Users/me/opencode-computer-use`。

```json
{
  "plugins": ["file:///C:/opencode-computer-use"],
  "permissions": [
    { "action": "desktop", "resource": "*", "effect": "ask" }
  ]
}
```

插件 ID 为 `computer-use`。若已放在自动发现的插件目录中，只需配置权限。**启动、观察和后台输入共用 `desktop` 应用授权。** 每次调用都由 OpenCode 按规则决定是否询问。之前保存的允许或拒绝规则也适用于新增的后台工具；选择“仅本次”只授权当前调用。授权资源是已核实的 `appId`：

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
| `desktop_window_state` | 必填 `target`。默认读取 AX / UIA 树；可选 `query`、`maxDepth`、`maxElements`。设置 `includeScreenshot: true` 同时取图，再设置 `includeTree: false` 则只取图。 |
| `desktop_launch` | `app` 为应用名称或 `appId`，优先复用运行中的实例并列出窗口。Windows 打包应用须先手动打开。不接受 PID、裸路径或启动参数。 |
| `desktop_click` | 左键单击，指定 `elementToken` 或窗口截图像素 `x,y`。macOS Electron 仅支持令牌，Windows Chromium 拒绝后台点击。 |
| `desktop_type` | 用 `elementToken` 指定编辑控件，在插入点输入 `text`。仅 macOS 支持，网页输入框可能拒绝。 |
| `desktop_set_value` | 用 `elementToken` 指定控件，以字符串 `value` 替换整个值。支持滑块等控件；macOS 原生单行文本框暂不支持。 |
| `desktop_key` | 指定 `elementToken` 和 `combo`，如 `left`、`return`。macOS 还支持 `shift+left` 等组合键，Windows 仅支持单键。 |
| `desktop_scroll` | 指定 `elementToken` 或窗口截图像素 `x,y`，`direction` 为 `up/down/left/right`，`amount:1`，`by` 为 `line` 或 `page`。Windows 仅支持可滚动控件令牌和 `page`。 |

点击、插入、赋值、按键、滚动都必须传入同一窗口的 `target` 和最新 `snapshotId`，`mode` 可省略或设为 `"background"`。控件令牌和坐标不能混用。拖拽、前台接管和主屏截图尚未开放。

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
- `window_not_ready` 表示应用暂无可用窗口；`target_changed` 时请重新列出窗口。窗口截图不可用时不会自动还原窗口。`driver_unavailable` 会列出宿主架构和所需包版本，请在对应平台重新检查依赖。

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
- `test:background` 在独立 Bun 进程中调用已注册的工具，操作测试程序的 B 窗口，核对应用回调、控件回读和 A 窗口状态。Windows 分别运行 WinForms 与 WPF，包含长文本赋值中断；macOS 使用 AppKit，需另核对运行 Bun 的宿主权限。AppKit 内部激活通知只计数；若 NSWorkspace 确认测试应用成为系统前台，验收失败。
- macOS 真实并行输入：运行 `bun run test:typing`，在专用窗口中用英文输入法手打 `1234567890`，连续重复 30 秒。首个数字开始计时，不回车、不粘贴、不移动鼠标。脚本比对按键和文本，核对后台操作回读。前台编辑器失焦、鼠标移动或后台窗口置前均判失败。详见 [macOS 验收记录](./docs/rewrite-plan.md#macos-真机验收2026-12-16)。
- Windows 上，若已安装 .NET 10 x64 SDK，可用 `bun run test:background --winui` 单独验证 WinUI 3。首次运行从 NuGet 还原依赖，测试程序构建到临时目录。
- Windows 可另运行 `bun run test:electron "C:\path\to\electron.exe"`。传入独立的 Electron x64 运行时（已验证 45.7.0），脚本使用临时用户目录，创建两个重叠窗口，检查遮挡下的截图、焦点、输入事件和实际滚动位置。
- macOS 可运行 `bun run test:electron "/path/to/Electron.app/Contents/MacOS/Electron"`，使用独立的 Electron 45.7.0 arm64 运行时。两个窗口分开放置，核对 AX、截图、网页事件、列表滚动和焦点。

`bun test` 不会启动这些窗口。当前 Windows 实测结果和限制见[重写方案](./docs/rewrite-plan.md#可复现验收与-p2-限制2026-12-15)。

`index.ts` 负责插件生命周期，`src/desktop.ts` 负责工具契约、授权和队列，`src/driver.ts` 负责 SDK、窗口观察与快照，`src/actions.ts` 负责后台动作的参数和结果映射。平台 helper 负责身份、窗口尺寸及权限核对。构建产物位于 `bin/`。

历史实验：[macOS 后台操作](./docs/background-computer-use.md) · [Cua Driver 对照](./docs/cua-driver-macos.md) · [蓝光设计](./docs/activity-glow.md)

## 许可

[MIT](./LICENSE) · [Cua Driver 与原生运行时许可说明](./THIRD_PARTY_NOTICES.md)
