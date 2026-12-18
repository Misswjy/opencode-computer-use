---
name: computer-use
description: 使用 OpenCode computer-use 插件按应用授权观察和操作本机窗口。当用户要求点击、输入、按键、滚动、读取控件、核对页面或按需截图时使用；需要 WebRTC 视频流、视频帧坐标操作或连续自动化的实时 Agent 时改用 computer-use-realtime 技能。
---

# Computer Use

使用 Code Mode 的 `tools.desktop` 操作本机窗口。以下工具名省略 `tools.desktop.` 前缀。不要用 shell 脚本模拟键鼠。

本技能覆盖按需观察、截图和单步操作。窗口已连接实时视频流、需要持续观察画面或使用 `realtime_run` 时，改按 `computer-use-realtime` 技能执行帧定位、坐标和实时 Agent 规则。

## 1. 观察与截图策略

用 `windows({ app })` 选定窗口，原样保留 `target`，包括十进制字符串 `windowId`。多个候选无法区分时询问用户。macOS 微信优先传 `com.tencent.xinWeChat`，Windows 按进程名、PID 或 `win32:exe:` / `win32:aumid:` 开头的实际 `appId` 选择。`launch({ app })` 只按应用名或 `appId` 启动或复用实例，Windows 打包应用需先手动打开。优先选择 `visible:true` 且未最小化的窗口。已获前台操作同意时，可对已确认的 Windows 桌面版微信窗口调用一次 `activate({ target, mode:"foreground" })` 还原并置前，即使 `minimized:true` 且 `visible:false`。其他隐藏或最小化窗口请用户手动显示，不要反复读取。

同一应用可能有多个窗口（搜索结果、弹窗、独立面板或隐藏辅助窗口）。若主窗口截图没有出现预期的搜索结果或新界面，先重新调用 `windows` 检查是否出现新窗口，不要反复截主窗口。每个弹窗都使用它自己的 `target` 和最新 `snapshotId`。

| 需要确认什么 | 怎样观察 |
| --- | --- |
| 窗口焦点、控件、值、令牌 | 默认 `window_state({ target })`，不截图。`truncated:true` 且缺少目标时，用 `query`、`maxDepth`、`maxElements` 缩小范围。 |
| 控件树无法判断的画面、像素坐标，或用户要求的窗口图 | `window_state({ target, includeScreenshot:true })`（默认同时保留控件树和令牌；仅当不再需要该快照的控件令牌时才用 `includeTree:false`）。同一张图合并核对多个视觉项。 |
| 确实需要整个主屏 | `screenshot({ mode:"foreground", display:"primary" })` 需独立授权，返回的 `desktop-image` 不能用于窗口输入。 |

**观察按核对项合并，不按步骤机械截图。** 先列出当前要确认的事项（聊天对象、回复内容、草稿、光标、控件值、位置、令牌等），再选最少观察：一张图连同同一快照的控件树/令牌若能同时确认多项，就一次完成并供后续操作复用，不得拆成“确认 A 截一张、确认 B 再截一张”。同一窗口同一画面默认只截一次；已有截图已足够时直接使用。只有现有证据不足以确认某项、画面预期会变化、需要重新定位已失效的像素目标，或用户明确要求时才新增观察或截图；操作确实改变界面后仍须回读新状态，但新的回读也应同时覆盖后续能确认的多项，而不是每一步固定配一张图。确认置前、刷新控件令牌时不截图，等待结果时不连续截图。

## 2. 快照与操作规则

同一会话、同一窗口只保留最新快照，主窗口和弹窗的快照互不通用。每次 `window_state` 都会替换旧快照，包括只读控件树、只截图和带 `query` 的读取。各步串行执行，输入必须使用同一 `target` 和最新 `snapshotId`；切换到新窗口后必须对该窗口重新观察。

| 操作方式 | 正确顺序 |
| --- | --- |
| 控件操作 | 读控件树 → 用该快照的 `elementToken` 调用 `click`、`scroll`、`type`、`key` 或 `set_value`。仅截图的快照没有控件令牌。macOS 的 `key` 发送窗口级快捷键（如 `cmd+t`、`cmd+w`）时可省略 `elementToken`，仍要传同一 `target` 和最新 `snapshotId`；不要用 `AXWindow` 令牌冒充可聚焦控件。 |
| 像素操作（无视频流） | 取窗口图 → 从图中定位 → **直接用该图的 `snapshotId` 和 `x,y` 调用 `click` 或 `scroll`**。不传 `elementToken`，坐标以 `window-image` 左上角为原点。 |

- **定位后、点击前不要再读同一窗口。** 截图结果已含 `focused`。若中途读了控件树、列表重排或窗口尺寸变化，丢弃旧坐标；仍需像素操作时重新取图定位，禁止把旧图坐标配给新快照。
- 投递可能改变界面后，要基于新状态重新观察；但这次回读应合并核对本次效果与后续待确认项，并同时为下一步提供令牌或坐标，不要按步骤固定一图一次或先读一遍再重复读取。`value_readback` 只证明写入，`confirmed` 不代表已提交或发送。
- 该窗口已有已连接视频流时，不要再用截图定位或核对画面；加载 `computer-use-realtime` 技能，按其中的最新视频帧与 `coordinateSpace:"video-frame"` 规则操作。

## 3. 前后台操作与异常处理

- 默认后台，失败先回读。前台操作会改变焦点或使用真实键鼠，须经用户明确同意并取得额外授权。`click`、`scroll`、`type`、`key` 支持显式 `mode:"foreground"`。macOS 会尝试置前并复核窗口。Windows 需用户先将指定窗口置前，桌面版微信也可在输入前单独调用 `activate({target, mode:"foreground"})`。成功时返回 `focused:true` 和新快照，旧快照失效。置前失败或后续失焦立即停止，不能反复抢焦点。同进程的其他窗口不能替代目标。不要用 shell 命令代为置前或模拟键鼠。
- Windows 后台 `click` 禁止 Chromium 窗口；`key` 必须有控件令牌且仅单键；`scroll` 只用可滚动控件令牌、`by:"page",amount:1`。后台 `type` 不可用，只有明确要求替换整个值时才用 `set_value`。前台 `type` 通常需 UIA Edit 令牌，桌面版微信自绘输入框可按第 4 节显式逐字输入。`key` 仍需控件令牌，另支持 Ctrl+A/C/V/X/Y/Z、Shift+方向键/Home/End，`scroll` 必须用窗口像素。
- 前台 `type` 每次最多 16 个 UTF-16 单元，不含回车、换行或 Tab。Shift 单击仅限前台像素点击，传 `modifiers:["shift"]`。不支持拖拽。
- `target_focus_unconfirmed`：**停止条件**。置前或焦点确认失败后停止输入，向用户说明卡在焦点确认，并请用户手动点击目标窗口或输入框；不要重试、不要连续截图、不要改用后台或粘贴重放。`target_changed` 或窗口消失：重新列出窗口。`window_not_visible`：重新列出窗口；若仍是 `visible:false`，请用户先手动显示窗口，不要用 shell 命令代为置前或模拟键鼠。`window_geometry_unavailable`：窗口可能被移出屏幕或隐藏，停止输入并请用户把窗口移回屏幕后重新观察；这不是可重试的 `stale_snapshot`。`stale_snapshot`、`coordinate_mismatch`：按第 2 节重新选择定位方式。
- `effect:"unverifiable"`、取消或超时：先核实实际结果，不自动重放、改用粘贴或再次提交。`degraded:true` 且关键状态无法确认时用窗口图核对。遵循工具返回的错误提示，不绕过权限或敏感应用限制。
- **失败升级。** 同一阻塞连续失败两次就停止操作，直接告知用户卡在哪一步、需要用户做什么；不要继续反复观察、截图或换方式重试。
- Code Mode 中工具返回可能是 JSON 字符串，按 `typeof value === "string" ? JSON.parse(value) : value` 处理；不要依赖 `setTimeout` 等待，也不要靠连续截图等待。

## 4. 微信等自绘应用的专项流程

优先用编辑控件。桌面版微信未暴露编辑控件时，可在用户同意前台操作并获授权后逐字输入。Windows 仅支持 `win32:exe:` 对应的 `Weixin.exe` 或 `WeChat.exe`，macOS 使用 `com.tencent.xinWeChat`。其他应用缺少可用控件时，请用户协助定位或输入。

如果该窗口已经连接视频流或正在使用 `realtime_run`，再加载 `computer-use-realtime` 技能，按其微信专项流程用最新视频帧核对画面和坐标；授权、逐字输入和发送约束仍适用本节。

1. **定位聊天。** 已在目标聊天就不再点击联系人。先在 `windows` 中确认选择的是可见的主窗口（标题为“微信”且 `visible:true`），不要操作隐藏窗口。用一张联系人列表/聊天窗口截图定位目标并点击。搜索结果是独立弹窗时，搜索后重新调用 `windows`，对该弹窗取最新快照并用后台点击结果，不要反复截主窗口。`key` 被拒时检查是否需要最新控件令牌或焦点，不要盲目反复回车。
2. **核对光标并输入。** `focused:true` 只证明窗口在前台。用窗口图同时核对聊天对象、已有草稿和输入光标。已有光标时不要再点击。看不到光标时，可按第 2 节点击输入框一次，再用更新后的窗口图确认；仍不能确认就停止并请用户点击输入框。不要向密码框、禁用控件或位置不明的光标输入。
   - **Windows：** 通过 `activate` 或由用户将微信目标窗口置前。用返回的快照或最新 `window_state({target})` 确认 `focused:true`，即便 `elements:[]`，也可调用 `type({ target, snapshotId, mode:"foreground", method:"unicode", text })`。省略 `elementToken`、`x` 和 `y`，不要编造令牌。
   - **macOS：** 用最新控件树中 `AXWindow` 的 `elementToken` 调用 `type({ target, snapshotId, elementToken, mode:"foreground", method:"unicode", text })`。
   - 每批最多 16 个 UTF-16 单元，不使用剪贴板，不按回车。`posted` 只表示已投递的字符数。失焦、部分投递或取消时停止，核对现有草稿，不重放、不发送。
3. **核对草稿。** 控件树无法回读时，用操作后的新窗口图同时核对聊天标题和完整草稿。与原有草稿对比，避免把旧文字当作本次结果；已有证据足够时不要额外重复截图。只要求输入或测试时到此停止；对象或内容不符时不要发送。
4. **核对发送结果。** 仅在用户要求发送且已核对草稿时提交一次。Windows 用最新窗口图定位“发送”按钮并点击；不可省略令牌发送回车。macOS 也可以用最新 `snapshotId` 发送窗口级回车，省略 `elementToken`。界面更新后用新窗口图核对新增的己方消息气泡；已有同文气泡不能证明本次发送成功。
