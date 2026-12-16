---
name: computer-use
description: 使用 OpenCode computer-use 插件按应用授权观察和操作本机窗口。当用户要求在桌面应用或浏览器中点击、输入、按键、滚动、读取控件、核对页面或截图时使用。
---

# Computer Use

使用 Code Mode 的 `tools.desktop` 操作本机窗口。以下工具名省略 `tools.desktop.` 前缀。不要用 shell 脚本模拟键鼠。

## 1. 观察与截图策略

用 `windows({ app })` 选定窗口，原样保留 `target`，包括十进制字符串 `windowId`。多个候选无法区分时询问用户，微信优先直接传 `com.tencent.xinWeChat`。`launch({ app })` 只按应用名或 `appId` 启动或复用实例，不抢前台、不自动显示窗口。优先选择 `visible:true` 且未最小化的窗口；只有 `visible:false` / `minimized:true` 窗口时，请用户先手动显示或恢复窗口，不要反复读取。

同一应用可能有多个窗口（搜索结果、弹窗、独立面板或隐藏辅助窗口）。若主窗口截图没有出现预期的搜索结果或新界面，先重新调用 `windows` 检查是否出现新窗口，不要反复截主窗口。每个弹窗都使用它自己的 `target` 和最新 `snapshotId`。

| 需要确认什么 | 怎样观察 |
| --- | --- |
| 窗口焦点、控件、值、令牌 | 默认 `window_state({ target })`，不截图。`truncated:true` 且缺少目标时，用 `query`、`maxDepth`、`maxElements` 缩小范围。 |
| 控件树无法判断的画面、像素坐标，或用户要求的窗口图 | `window_state({ target, includeScreenshot:true, includeTree:false })`。同一张图合并核对多个视觉项。 |
| 确实需要整个主屏 | macOS `screenshot({ mode:"foreground", display:"primary" })` 需独立授权，返回的 `desktop-image` 不能用于窗口输入。 |

**同一窗口的同一画面默认只截一次。** 已有证据足够就直接使用。只有预期画面变化、需要重新定位已失效的像素目标，或用户明确要求时才重截。确认置前、刷新控件令牌时不截图，等待结果时不连续截图。

## 2. 快照与操作规则

同一会话、同一窗口只保留最新快照，主窗口和弹窗的快照互不通用。每次 `window_state` 都会替换旧快照，包括只读控件树、只截图和带 `query` 的读取。各步串行执行，输入必须使用同一 `target` 和最新 `snapshotId`；切换到新窗口后必须对该窗口重新观察。

| 操作方式 | 正确顺序 |
| --- | --- |
| 控件操作 | 读控件树 → 用该快照的 `elementToken` 调用 `click`、`scroll`、`type`、`key` 或 `set_value`。仅截图的快照没有控件令牌。macOS 的 `key` 发送窗口级快捷键（如 `cmd+t`、`cmd+w`）时可省略 `elementToken`，仍要传同一 `target` 和最新 `snapshotId`；不要用 `AXWindow` 令牌冒充可聚焦控件。 |
| 像素操作 | 取窗口图 → 从图中定位 → **直接用该图的 `snapshotId` 和 `x,y` 调用 `click` 或 `scroll`**。不传 `elementToken`，坐标以 `window-image` 左上角为原点。 |

- **定位后、点击前不要再读同一窗口。** 截图结果已含 `focused`。若中途读了控件树、列表重排或窗口尺寸变化，丢弃旧坐标；仍需像素操作时重新取图定位。禁止把旧图坐标配给新快照。
- 每步投递后重新观察。让这次回读同时为下一步提供令牌或坐标，避免先读一遍再重复读取。`value_readback` 只证明写入，`confirmed` 不代表已提交或发送。

## 3. 前后台操作与异常处理

- 默认后台，失败先回读。macOS 前台操作可能使用真实键鼠，须经用户明确同意。用户同意接管并授予前台授权后，显式传 `mode:"foreground"`；插件会在投递前把指定窗口置前并复核焦点，置前失败则停止。不要用 shell 命令代为置前或模拟键鼠。仅 `click`、`scroll`、`type`、`key` 支持显式 `mode:"foreground"`。
- 前台 `type` 每次最多 16 个 UTF-16 单元，不含回车、换行或 Tab。Shift 单击仅限前台像素点击，传 `modifiers:["shift"]`。不支持拖拽。
- `target_focus_unconfirmed`：**停止条件**。置前或焦点确认失败后停止输入，向用户说明卡在焦点确认，并请用户手动点击目标窗口或输入框；不要重试、不要连续截图、不要改用后台或粘贴重放。`target_changed` 或窗口消失：重新列出窗口。`window_not_visible`：重新列出窗口；若仍是 `visible:false`，请用户先手动显示窗口，不要用 shell 命令代为置前或模拟键鼠。`window_geometry_unavailable`：窗口可能被移出屏幕或隐藏，停止输入并请用户把窗口移回屏幕后重新观察；这不是可重试的 `stale_snapshot`。`stale_snapshot`、`coordinate_mismatch`：按第 2 节重新选择定位方式。
- `effect:"unverifiable"`、取消或超时：先核实实际结果，不自动重放、改用粘贴或再次提交。`degraded:true` 且关键状态无法确认时用窗口图核对。遵循工具返回的错误提示，不绕过权限或敏感应用限制。
- **失败升级。** 同一阻塞连续失败两次就停止操作，直接告知用户卡在哪一步、需要用户做什么；不要继续反复观察、截图或换方式重试。
- Code Mode 中工具返回可能是 JSON 字符串，按 `typeof value === "string" ? JSON.parse(value) : value` 处理；不要依赖 `setTimeout` 等待，也不要靠连续截图等待。

## 4. 微信等自绘应用的专项流程

macOS 微信使用 `com.tencent.xinWeChat`。优先用编辑控件；仅微信未暴露编辑控件时可用下列 `AXWindow` 逐字输入方式。其他应用缺少可用控件时，说明卡在哪一步，请用户协助定位或输入。

1. **定位聊天。** 已在目标聊天就不再点击联系人。先在 `windows` 中确认选择的是可见的主窗口（标题为“微信”且 `visible:true`），不要操作隐藏窗口。需要切换时，用联系人列表截图直接点击目标。搜索结果是独立弹窗时，搜索后重新调用 `windows`，对该弹窗取最新快照并用后台点击结果，不要反复截主窗口。若仍需确认聊天对象、已有草稿或光标，用一张聊天窗口图合并核对；需要点击输入框时直接用这张图的快照。`key` 被拒时检查是否需要最新控件令牌或焦点，不要盲目反复回车。
2. **输入文字。** `focused:true` 只证明窗口在前台。点击输入框后用一张聊天窗口图确认输入框已有光标；不能确认时停止并请用户点击输入框。确认后从最新无截图控件树取 `AXWindow` 的 `elementToken`，调用 `type({ target, snapshotId, elementToken, mode:"foreground", method:"unicode", text })`。不使用剪贴板，不按回车。`posted` 只表示已投递字符数。遇到 `target_focus_unconfirmed` 立即停止，请用户点击输入框后再核对，不要重复截图或重试。
3. **核对草稿。** 控件树无法回读时，用一张图同时核对聊天标题和完整草稿。与原有草稿对比，避免把旧文字当作本次结果。只要求输入或测试时到此停止；对象或内容不符时不要发送。
4. **核对发送结果。** 仅在用户要求发送且已核对草稿时提交一次。若用发送按钮，直接用核对草稿的截图定位；若用 `key`，提交回车使用窗口级按键，省略 `elementToken`，只传最新 `target` 和 `snapshotId`（即使传了 `AXWindow` 令牌也会按窗口级按键处理）。界面更新后核对新增的己方消息气泡，必要时截图一次；已有同文气泡不能证明本次发送成功。
