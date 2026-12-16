# 桌面操作期间的蓝光提示

**状态：设计草案，计划在 [P3](./rewrite-plan.md) 实施。** 重写前的插件只在点击、拖拽、输入、按键和滚动前刷新 3 秒计时；原 Swift 浮层在计时到期后淡出。当前后台操作阶段尚未接入浮层。

## 什么时候亮，什么时候灭

蓝光表示 AI 正处于一段连续的桌面操作中。两次操作之间，即使模型思考超过 3 秒，蓝光也应持续呼吸。熄灭表示这一段操作结束；同一轮任务稍后仍可再次使用桌面。

| 信号 | 处理 |
|---|---|
| `desktop_*` 已获目标应用授权，即将执行 | 亮起或保持，包括截图和读取控件树。首次等待授权时不点亮 |
| 单次桌面操作完成、模型思考、输出 `commentary` | 保持当前状态 |
| Code Mode 外层 `execute` 开始或结束 | 忽略包装层，按内部实际调用判断 |
| 同一会话开始执行非桌面工具 | 结束本段桌面操作；若仍有并行桌面动作，等动作结束再淡出 |
| 收到明确的 `final_answer` | 开始淡出，无需等长回复输出完毕 |
| 等待用户接管，或本轮成功、失败、中断、进入空闲 | 结束该会话的桌面提示 |

按 `sessionID` 记录操作阶段，用调用 `id` 配对正在执行的动作。浮层是全局的，只有所有会话都已退出桌面阶段且没有桌面动作在执行时才淡出。下一次授权后的桌面操作可重新点亮。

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

因此，使用 `ctx.tool.hook("execute.before", …)` 判断工具切换；点亮放在插件内部授权通过后。`execute.after` 用来标记动作结束，单独收到它不能证明 AI 已经用完桌面。

**实测：进度说明。** 当前 OpenAI 模型的会话历史包含 `native.phase`，取值包括 `commentary` 和 `final_answer`。一次 HTTP 流式进度说明的顺序为：

```text
response.output_item.added  item.phase = commentary
session.text.started        无 phase
response.output_item.done   item.phase = commentary
session.text.ended          native.phase = commentary
```

**待验证：提前关灯。** 在主请求（`kind === "primary"`）中检查 `response.output_item.added` 的消息项是否已带 `phase: "final_answer"`。HTTP 可通过 `http.response` 观察响应副本，WebSocket 可通过实验性的 `experimental.ws.receive` 观察入站帧。两种传输都需要验证最终回复首帧时序，避免消费或延迟原始响应流。

没有明确的 `phase` 时，不根据 `session.text.started` 或文字内容猜测。若最后一次调用是桌面工具，监听同一会话的 `session.execution.succeeded`、`session.execution.failed`、`session.execution.interrupted` 和 `session.idle` 关闭提示。此时蓝光可能持续到最终回复结束。

## 落地与验收

- `index.ts`：在 `setup` 注册工具 Hook 和会话事件订阅，维护桌面阶段；插件卸载时清理订阅和光晕状态。先验证工具切换和会话结束，再验证按 `phase` 提前关闭。
- `helper/main.swift`：参考旧版呼吸动画，支持显式淡出。桌面阶段由插件定期续期，超时仅用于插件意外退出后的清理。
- 验收：截图 → 长时间思考 → 进度说明 → 点击应持续亮；切到 Shell 应淡出；再次截图应重新亮。分别验证最后一次截图后直接长回复、用户中断、执行失败，以及另一会话仍在操作的情况。
