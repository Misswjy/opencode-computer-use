---
name: computer-use
description: 使用 OpenCode computer-use 插件按应用授权观察和操作本机窗口。当用户要求在桌面应用或浏览器中点击、输入、按键、滚动、读取控件、核对页面或截图时使用。
---

# Computer Use

工具由 `computer-use` 插件注册在 Code Mode 的 `tools.desktop` 下。需要操作本机窗口时优先使用这些工具，不要用 shell 脚本模拟键鼠。

## 基本流程

1. 定位窗口：调用 `desktop_windows({ app })`，原样保存返回的 `target`（`windowId` 保持十进制字符串）。有多个候选且无法判断目标时先询问用户；`desktop_launch` 只按应用名或 `appId` 启动并复用已有实例。
2. 先读控件树：`desktop_window_state({ target })` 默认返回控件树。用 `query`、`maxDepth`、`maxElements` 缩小范围；`truncated` 时继续缩小查询。
3. 操作后回读：`click`、`type`、`set_value`、`key`、`scroll` 都必须传同一个 `target`、最新 `snapshotId` 和该快照中的 `elementToken`。每一步投递后重新调用 `desktop_window_state`，核对控件值、窗口标题、选中状态或页面元素。`desktop.type` 的 `value_readback` 只证明写入，仍需回读控件值；`confirmed` 也不代表已保存或提交。提交表单或回车后要等页面/窗口状态更新再判断。
4. 截图按需：默认只读控件树。仅在以下情况截图：用户要求交付截图、控件树无法判断的视觉状态（渲染、布局、验证码、弹窗）、需要按像素坐标点击或滚动定位。窗口截图用 `desktop_window_state({ target, includeScreenshot: true, includeTree: false })`；只有确需主屏内容时才用 `desktop_screenshot`，它不含窗口快照，不能用于输入。
5. 每次观察（包括仅截图）都会刷新 `snapshotId`。截图后再操作必须重新观察拿新令牌；优先用 `elementToken`，坐标只能来自同一窗口的最新截图。

## 异常与边界

- 效果未知、被取消或超时：先重新观察，再决定下一步，不自动重放同一操作。`effect:"unverifiable"` 时以回读为准。
- `degraded: true`：控件树不可靠，结合截图核实。`target_changed` 或窗口消失：重新调用 `desktop_windows`。
- 敏感应用或凭据界面会被拒绝，不要绕过授权或改用其他应用间接操作。
- 默认后台操作。后台失败先回读；确需前台时，只有用户明确同意并已将目标窗口置前、重新观察到 `focused: true` 后，才对 `click`、`type`、`key`、`scroll` 显式传 `mode:"foreground"`。
- 前台输入可能使用真实键鼠并影响用户；`type` 单批最多 16 个 UTF-16 单元且不含回车、换行、Tab。Shift 单击仅支持前台、`modifiers:["shift"]` 和最新窗口截图的 `x,y`。遇到 `target_focus_unconfirmed` 时请用户点击目标窗口标题栏后重新观察，不自动切前台或重放。
- 拖拽未开放。工具返回的错误码和下一步提示优先于本技能；细节以插件 README 和各工具描述为准。
- macOS 微信（`com.tencent.xinWeChat`）没有可编辑控件时：用户同意前台操作且已确认光标在目标输入框后，读取无截图控件树，确认 `focused:true`，使用最新 `AXWindow` 的 `elementToken` 调用 `tools.desktop.type({target, snapshotId, elementToken, mode:"foreground", method:"unicode", text})`。逐字输入不使用剪贴板、不按回车，失焦即停。`posted` 是已投递字符数，不代表实际写入；效果未知或中断时先核对草稿，禁止自动重输或改用粘贴。发送前用一张截图同时核对收件人和草稿，发送后回读确认消息气泡。
