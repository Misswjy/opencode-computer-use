---
name: computer-use
description: 使用 OpenCode computer-use 插件按应用授权观察和操作本机窗口。当用户要求在桌面应用或浏览器中点击、输入、按键、滚动、读取控件、核对页面或截图时使用。
---

# Computer Use

使用 Code Mode 的 `tools.desktop` 操作本机窗口。以下工具名省略 `tools.desktop.` 前缀。不要用 shell 脚本模拟键鼠。

## 1. 观察与截图策略

用 `windows({ app })` 选定窗口，原样保留 `target`，包括十进制字符串 `windowId`。多个候选无法区分时询问用户。`launch({ app })` 只按应用名或 `appId` 启动或复用实例。

| 需要确认什么 | 怎样观察 |
| --- | --- |
| 窗口焦点、控件、值、令牌 | 默认 `window_state({ target })`，不截图。`truncated:true` 且缺少目标时，用 `query`、`maxDepth`、`maxElements` 缩小范围。 |
| 控件树无法判断的画面、像素坐标，或用户要求的窗口图 | `window_state({ target, includeScreenshot:true, includeTree:false })`。同一张图合并核对多个视觉项。 |
| 确实需要整个主屏 | macOS `screenshot({ mode:"foreground", display:"primary" })` 需独立授权，返回的 `desktop-image` 不能用于窗口输入。 |

**同一窗口的同一画面默认只截一次。** 已有证据足够就直接使用。只有预期画面变化、需要重新定位已失效的像素目标，或用户明确要求时才重截。确认置前、刷新控件令牌时不截图，等待结果时不连续截图。

## 2. 快照与操作规则

同一会话、同一窗口只保留最新快照。每次 `window_state` 都会替换旧快照，包括只读控件树、只截图和带 `query` 的读取。各步串行执行，输入必须使用同一 `target` 和最新 `snapshotId`。

| 操作方式 | 正确顺序 |
| --- | --- |
| 控件操作 | 读控件树 → 用该快照的 `elementToken` 调用 `click`、`scroll`、`type`、`key` 或 `set_value`。仅截图的快照没有控件令牌。 |
| 像素操作 | 取窗口图 → 从图中定位 → **直接用该图的 `snapshotId` 和 `x,y` 调用 `click` 或 `scroll`**。不传 `elementToken`，坐标以 `window-image` 左上角为原点。 |

- **定位后、点击前不要再读同一窗口。** 截图结果已含 `focused`。若中途读了控件树、列表重排或窗口尺寸变化，丢弃旧坐标；仍需像素操作时重新取图定位。禁止把旧图坐标配给新快照。
- 每步投递后重新观察。让这次回读同时为下一步提供令牌或坐标，避免先读一遍再重复读取。`value_readback` 只证明写入，`confirmed` 不代表已提交或发送。

## 3. 前后台操作与异常处理

- 默认后台，失败先回读。macOS 前台操作可能使用真实键鼠，须经用户明确同意。用户明确要求或允许代为置前时可激活目标应用；随后用无截图状态确认指定窗口 `focused:true`，再按需定位。仅 `click`、`scroll`、`type`、`key` 支持显式 `mode:"foreground"`。
- 前台 `type` 每次最多 16 个 UTF-16 单元，不含回车、换行或 Tab。Shift 单击仅限前台像素点击，传 `modifiers:["shift"]`。不支持拖拽。
- `target_focus_unconfirmed`：停止输入，按提示请用户点击目标窗口或输入框，再核对焦点。`target_changed` 或窗口消失：重新列出窗口。`stale_snapshot`、`coordinate_mismatch`：按第 2 节重新选择定位方式。
- `effect:"unverifiable"`、取消或超时：先核实实际结果，不自动重放、改用粘贴或再次提交。`degraded:true` 且关键状态无法确认时用窗口图核对。遵循工具返回的错误提示，不绕过权限或敏感应用限制。

## 4. 微信等自绘应用的专项流程

macOS 微信使用 `com.tencent.xinWeChat`。优先用编辑控件；仅微信未暴露编辑控件时可用下列 `AXWindow` 逐字输入方式。其他应用缺少可用控件时，说明卡在哪一步，请用户协助定位或输入。

1. **定位聊天。** 已在目标聊天就不再点击联系人。需要切换时，用联系人列表截图直接点击目标。若仍需确认聊天对象、已有草稿或光标，用一张聊天窗口图合并核对；需要点击输入框时直接用这张图的快照。
2. **输入文字。** `focused:true` 只证明窗口在前台。确认目标输入框已有光标后，从最新无截图控件树取 `AXWindow` 的 `elementToken`，调用 `type({ target, snapshotId, elementToken, mode:"foreground", method:"unicode", text })`。不使用剪贴板，不按回车。`posted` 只表示已投递字符数。
3. **核对草稿。** 控件树无法回读时，用一张图同时核对聊天标题和完整草稿。与原有草稿对比，避免把旧文字当作本次结果。只要求输入或测试时到此停止；对象或内容不符时不要发送。
4. **核对发送结果。** 仅在用户要求发送且已核对草稿时提交一次。若用发送按钮，直接用核对草稿的截图定位；若用 `key`，先取新的控件令牌。界面更新后核对新增的己方消息气泡，必要时截图一次；已有同文气泡不能证明本次发送成功。
