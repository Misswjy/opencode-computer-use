# 桌面操作期间的红蓝光提示

**状态：macOS 和 Windows 11 x64 已接入 [P3](./rewrite-plan.md) 桌面提示。** [会话状态](../src/activity.ts)通过标准输入控制 [Swift 浮层](../helper/Glow.swift)或 [Windows 浮层](../helper/windows/Glow.cs)：

- 后台操作：屏幕边缘冒柔和蓝光，屏幕中间上方显示“opencode正在后台使用你的电脑，不影响你的使用”。
- 前台操作：屏幕边缘冒红光，屏幕中间上方显示“opencode正在使用你的电脑，请不要操作”。

浮层覆盖各显示器边缘，不接受鼠标事件，不抢占焦点。Windows 使用每屏一个分层窗口，按模式显示静态渐变和顶部提示，并用 `WDA_EXCLUDEFROMCAPTURE` 排除采集。每 4 秒续期，超过 12 秒没有续期则关闭。视频流单独持有提示，窗口流为蓝、主屏流为红，工具切换或其他应用的授权询问不会关掉流的提示。

## 虚拟鼠标指针

执行带像素 `x,y` 的 `click` 或 `scroll` 时，插件把窗口图像坐标或视频帧坐标换算为全局屏幕坐标，向提示浮层发送 `pointer <x> <y> <click|scroll>` 命令。浮层单独创建一个忽略鼠标事件、不抢焦点的置顶小窗口：箭头从上一动作位置平滑移到目标并显示点击/滚动波纹；后台为蓝色、前台为红色，不移动系统真实光标，也不阻塞实际输入。静态画面下指针停留在最后位置，活动提示结束、主屏截图隐藏或心跳超时后一起隐藏。仅带 `elementToken`、没有像素坐标的控件动作不会伪造指针位置。Windows 通过 `WDA_EXCLUDEFROMCAPTURE` 排除虚拟指针窗口的屏幕采集；macOS 主屏截图前随提示浮层一起隐藏。

## 什么时候亮，什么时候灭

红蓝光表示 AI 正处于一段连续的桌面操作中，后台为蓝光、前台为红光。两次操作之间，即使模型思考超过 3 秒，提示也应保持。熄灭表示这一段操作结束；同一轮任务稍后仍可再次使用桌面。

| 信号 | 处理 |
|---|---|
| 已获授权，即将启动、读取窗口、截图或输入 | 亮起或保持。仅列出窗口不点亮，收到 `permission.asked` 时结束相应会话的提示 |
| 单次桌面操作完成、模型思考、输出 `commentary` | 保持当前状态 |
| Code Mode 外层 `execute` 开始或结束 | 忽略包装层，按内部实际调用判断 |
| 同一会话开始执行非桌面工具 | 结束本段桌面操作；若仍有并行桌面动作，等动作结束再淡出 |
| 收到明确的 `final_answer` | 提前淡出仍待验证；当前以会话结束事件为准 |
| 等待用户接管，或本轮成功、失败、中断、进入空闲 | 结束该会话的桌面提示 |

按 `sessionID` 记录操作阶段。桌面队列每次只执行一个动作，队列中的 `finally` 负责结束执行中标志。只有所有会话都已退出桌面阶段且没有桌面动作在执行时才淡出。前台模式优先。主屏截图前发送 `hide`，收到浮层已移出屏幕的确认后才取图，完成后按会话状态恢复。

## OpenCode v2.5.1 的信号

**实测：工具切换。** 在同一个 Code Mode 脚本中先读取 Finder 控件树，再列出工作树，[工具 Hook](https://opencode.ai/docs/build/plugins/server#hooks) 的顺序如下。`session.tool.called` 在这次测试中只报告了外层调用。

```text
execute.before  execute                 codemode=false
execute.before  desktop_ax_tree         codemode=true
execute.after   desktop_ax_tree         codemode=true
execute.before  opencode_worktree_list  codemode=true
execute.after   opencode_worktree_list  codemode=true
execute.after   execute                 codemode=false
```

因此，使用 `ctx.tool.hook("execute.before", …)` 判断工具切换；点亮放在插件内部授权通过后。单独收到 `execute.after` 不能证明 AI 已经用完桌面。

**实测：进度说明。** 当前 OpenAI 模型的会话历史包含 `native.phase`，取值包括 `commentary` 和 `final_answer`。一次 HTTP 流式进度说明的顺序为：

```text
response.output_item.added  item.phase = commentary
session.text.started        无 phase
response.output_item.done   item.phase = commentary
session.text.ended          native.phase = commentary
```

**待验证：提前关灯。** 在主请求（`kind === "primary"`）中检查 `response.output_item.added` 的消息项是否已带 `phase: "final_answer"`。HTTP 可通过 `http.response` 观察响应副本，WebSocket 可通过实验性的 `experimental.ws.receive` 观察入站帧。两种传输都需要验证最终回复首帧时序，避免消费或延迟原始响应流。

没有明确的 `phase` 时，不根据 `session.text.started` 或文字内容猜测。若最后一次调用是桌面工具，监听同一会话的 `session.execution.succeeded`、`session.execution.failed`、`session.execution.interrupted` 和 `session.idle` 关闭提示。此时提示可能持续到最终回复结束。

## 落地与验收

- `index.ts` 在 `setup` 注册工具 Hook 和会话事件订阅，卸载时清理并关闭浮层进程的输入管道。活动期间每 4 秒续期；12 秒未收到续期则淡出，输入管道关闭则退出。
- 2026-12-16，macOS 27.2.1 双屏实测：两块屏幕各一个浮层，13 秒后仍在，前台模式亮度更高，系统前台 PID 未变。隐藏及切换到 Shell 后可见浮层数均为 0。主屏覆盖灰色测试板后从已亮状态截图，左右边缘和中心共 7 处均为 RGB `(85,85,85)`。2026-12-17 改为后台蓝光、前台红光，并在屏幕中间上方显示文字提示。
- 2026-12-18 新增虚拟鼠标指针：带像素坐标的 click/scroll 会触发指针平滑移动与波纹；macOS helper 协议已实测可接收并回显 `pointer` 命令。仅 `elementToken` 动作无坐标，不移动虚拟指针。
- `test/activity.test.ts` 覆盖工具切换、Code Mode 包装层、执行中断时延迟收尾、跨会话优先级与主屏取图隐藏恢复。不同提供商的最终回复首帧仍待验证。
