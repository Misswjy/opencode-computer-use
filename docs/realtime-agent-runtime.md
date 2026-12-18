# 实时 Agent Runtime 设计方案（插件内闭环）

**状态：macOS Apple Silicon 和 Windows 11 x64 已实现单窗口实时 Agent。** 提供 OpenAI 兼容图像模型适配器与 `desktop_realtime_run`、`desktop_realtime_status`、`desktop_realtime_stop` 三个工具，支持画面去重和动态降帧。Windows 需要含 `libx264` 的 FFmpeg，详见[安装指南](./windows.md)。

目标：在 `opencode-computer-use` 插件内增加一个由单次工具调用承载的实时观察—决策—操作—验证闭环，让模型可以持续看窗口画面并操作，接近 “freefall” 式体验。现有按需截图、视频流和 `video-frame` 坐标输入能力保持不变，作为底层设施复用。

## 1. 背景与现状

已有基础：

- `helper/Stream.swift`、`helper/windows/Stream.cs` 与 `src/stream.ts`：窗口/主屏无音频 H.264 WebRTC 推流；窗口流返回 `coordinateSpace` 映射（`video-frame` 帧像素 → `window-image` 网格）。Windows 0.76.2 的控件树读取无法保证保留原生截图上下文，投递帧像素前会按需在本机刷新该上下文，不向模型附加定位图。
- `src/stream-client.ts`：WebRTC answerer 客户端，重组 H.264 Annex B 帧。
- `src/frame-bridge.ts` + `scripts/stream-frames.ts`：`ffmpeg` 解码为最新 JPEG，当前由外部 CLI 进程消费。
- `src/desktop.ts` / `src/driver.ts`：`window_state` 无截图读取可刷新 `snapshotId` 与控件令牌；`click`/`scroll` 支持 `coordinateSpace:"video-frame"`，用最新视频帧坐标操作窗口。
- `index.ts`：注册 `desktop` 工具，监听 `session.idle` 等事件；一轮回复结束时会 `endSession` 停流。

缺口：

- 模型只看当前这次工具返回的图，无法在单次调用中持续“看帧 → 动作 → 再看帧”。
- 没有模型消费与决策循环、动作验证、停止条件和运行状态管理。
- `stream:frames` 是外部进程，不适合每次循环启停。
- 连续自动操作缺少“一次授权、全程受控”的权限模型。

## 2. 设计原则

1. **单次工具调用或插件后台 Run 承载闭环**：`realtime_run` 在工具调用内部循环；`background:true` 时改为插件进程内后台 Run，启动后立即返回 `runId`，不随工具调用结束或 `session.idle` 清理而停止。结束（完成、超时、停止或失败）时通过 `session.synthetic` 向原会话注入结果并自动唤醒。返回或取消时统一停止流与采集资源。
2. **模型只产出结构化动作**：不让模型生成自由脚本，不允许任意命令、任意应用或窗口切换。
3. **复用现有坐标与令牌机制**：动作执行必须使用最新无截图 `window_state` 刷新的 `snapshotId`，像素坐标走 `video-frame` 映射，不新增第二套坐标逻辑。
4. **不做隐式键鼠通道**：所有动作经过统一动作执行器、权限策略和动作日志。
5. **KISS + 可停止**：第一版只支持单窗口、单模型适配器、有限动作集、步数与超时上限。
6. **不破坏现有工具契约**：`stream_start`、`window_state`、`click` 等按需工具继续可用。

## 3. 总体架构

```text
OpenCode 会话
  └─ tools.desktop.realtime_run({ target, goal, model, ... })
       │
       └─ RealtimeRuntime（插件进程内）
            ├─ StreamManager：启动/停止窗口流，读取 coordinateSpace
            ├─ RealtimeFrameSource（新，进程内）
            │    StreamClient → FrameBridge → 最新 JPEG + seq + capturedAt
            ├─ ModelAdapter（新）
            │    最新帧 + 目标 + 最近动作/结果 → JSON 动作
            ├─ ActionExecutor（新，复用 DesktopDriver/权限策略）
            │    刷新无截图快照 → 执行动作 → 返回结果
            ├─ Verifier（新，轻量）
            │    下一帧/窗口变化/模型自检判断是否生效
            ├─ SafetyPolicy（新）
            │    动作白名单、边界、超时、步数、敏感应用、停止信号
            └─ RunStore
                 运行状态、动作日志、当前帧序号、停止原因
```

外部 CLI `stream:frames` / `stream:client` 继续保留用于调试。

## 4. 工具接口草案

在 `desktop` 命名空间提供以下工具，复用现有 `target` 结构：

### 4.1 `realtime_run`

```ts
realtime_run({
  target: { appId, pid, windowId },
  goal: string,                    // 用户任务描述
  model: { providerID, modelID },  // 可省略：默认当前对话模型，再回退到 realtime.defaultModel
  fps?: number,                    // 送给模型的帧率上限，默认 5
  maxSteps?: number,               // 默认 30
  timeoutMs?: number,              // 默认 120000
  stopOn?: "done" | "timeout" | "maxSteps",
  background?: boolean,            // true 时授权、建流和首帧完成后立即返回 runId
})
```

返回：

```json
{
  "runId": "run-...",
  "status": "done | stopped | timeout | max_steps | failed",
  "steps": 12,
  "summary": "模型给出的完成摘要",
  "lastFrameSeq": 48,
  "stopReason": "done",
  "actions": [
    { "step": 1, "action": "click", "x": 512, "y": 344, "result": "unverifiable" },
    { "step": 2, "action": "type", "text": "你好", "result": "unverifiable" }
  ]
}
```

### 4.2 `realtime_status`（可选，第一版可后置）

按 `runId` 返回阶段、步数、最近动作、帧序号、是否连接到模型、停止原因。

### 4.3 `realtime_stop`（可选，第一版可通过 tool `signal` 取消）

停止指定 run 或当前会话所有 run，释放流与模型请求。

## 5. 模型适配层

### 5.1 输入

每次决策发送：

- 目标 `goal`；
- 当前窗口信息（标题可由 `windows` 结果附带，第一版可只传 target 与尺寸）；
- 最新 JPEG 帧（优先最近 1 帧；需要连拍时传最近 2–3 帧，控制 token 与延迟）；
- 最近 N 步动作与结果摘要（默认 6–10 步）；
- 可选最近一次窗口控件树摘要（仅当模型需要控件令牌输入时）。

上下文必须裁剪，不能把完整历史帧全部堆入请求。

### 5.2 输出

严格 JSON（结构化输出或 schema 校验）：

```json
{ "thought": "简短理由", "action": "click", "x": 512, "y": 344 }
```

第一版动作白名单：

| 动作 | 字段 | 执行方式 |
|---|---|---|
| `click` | `x,y` 或 Windows `elementToken` | 视频帧像素或控件单击，Windows Chromium 拒绝后台点击 |
| `scroll` | `direction,by` 和对应定位 | macOS 使用 `x,y`；Windows 使用可滚动控件 `elementToken` 和 `by:"page"` |
| `type` | `text, elementToken?, method?` | macOS 编辑控件需要令牌。微信前台 `method:"unicode"` 需额外授权，macOS 传 `AXWindow` 令牌，Windows 桌面版省略令牌 |
| `set_value` | `value, elementToken` | Windows，仅在用户明确要求时替换整个控件值 |
| `key` | `combo, elementToken?` | macOS 窗口级按键或控件令牌；Windows 需控件令牌且仅单键 |
| `wait` | `ms`（上限如 2000） | 等待下一帧 |
| `done` | `summary` | 结束 run |

模型输出非法动作、越界坐标或未知字段时直接拒绝并要求重试一次，不执行任何输入。

### 5.3 模型接入方式

- 第一版提供 `ModelAdapter` 接口与一个具体提供商实现（建议直接用支持图像输入的低延迟 HTTP API，避免每次动作都开一个 OpenCode 子会话）；
- 模型解析顺序：显式工具参数 `providerID/modelID`、当前对话模型、插件配置 `realtime.defaultModel`；凭证复用插件上下文可用的 provider credential，不落盘、不进日志；
- 适配器负责图片编码（JPEG base64 / provider 文件格式）、超时、取消信号、结构化输出解析；
- 后续可扩展原生视频/实时 API 适配器，不改变 Runtime 与 ActionExecutor。

## 6. 帧源

新增 `src/realtime/frames.ts`（名称暂定）：

- 输入 `previewUrl` 或 `signalingUrl`、`fps`、`maxWidth`；
- 内部使用现有 `StreamClient` + `FrameBridge`；
- 暴露 `latest(): { data, seq, capturedAt, width, height } | undefined` 与 `waitForNext(afterSeq, timeoutMs)`；
- 不做磁盘写入（除非调试开关需要）；
- 流停止、解码失败、超时时返回明确错误并让 run 结束。

这样实时循环不依赖外部 `bun run stream:frames` 进程，CLI 仍保留作为调试工具。

## 7. 动作执行与验证

### 7.1 执行

`ActionExecutor` 复用现有逻辑，但不经过公开工具参数校验的外部入口：

1. 检查 `run` 绑定窗口仍存在且身份未变化；
2. 调无截图 `window_state` 刷新 `snapshotId`（同时取得控件令牌，如需要）；
3. 映射 `video-frame` 坐标到窗口图像网格；
4. 通过现有桌面权限策略检查后调用 Driver 输入；
5. 记录动作结果：`confirmed / unverifiable / refused / error`。

禁止自动重放：`unverifiable` 时等待下一帧观察，由下一步模型决策处理；连续失败超过阈值（如 2 次）停止并返回 `failed`。

### 7.2 验证

第一版采用“轻量验证”：

- 普通动作后下一轮直接读取最新实时帧并等待可见变化，不再额外等待固定验证帧；微信草稿/短输入光标变化仍立即等待下一帧；
- 记录帧序号/像素变化或窗口状态；
- 把最新帧和执行结果喂回模型，由模型判断是否继续/重试/完成；
- 对 `type` 可通过后续 `window_state` 控件值或帧草稿核对；
- 不要求每步做复杂 CV 判断。

## 8. 权限与安全

实时循环不能每步弹权限询问，建议：

- `realtime_run` 开始时一次性向用户申请授权，metadata 明确说明：持续观察该窗口画面并自动执行键鼠操作直到任务结束或停止；
- 授权范围绑定 `sessionID` + `target` + `runId`；不跨窗口、不跨应用；
- 后台操作为默认；如需前台模式，仍需单独 `desktop_foreground` 授权，并明确说明会操作真实鼠标键盘；
- 每次动作前检查敏感应用、窗口身份、窗口可见性、坐标边界、动作白名单；
- 运行中 UI/活动指示保持可见（复用 `Activity` 蓝色光晕表示后台观察/操作）；Desktop 通过 `rpc.computer-use.changed` 事件在会话输入框上方显示后台实时运行胶囊、步数和停止菜单；
- 强制停止条件：tool `signal` 取消、`realtime_stop`、超时、`maxSteps`、窗口关闭/变化、敏感应用、连续失败；
- 动作日志只记录动作类型、参数摘要和结果，不记录密码/敏感字段。

## 9. 生命周期与代码位置

### 9.1 文件改动建议

| 文件 | 改动 |
|---|---|
| `src/realtime/model.ts` | 新增：`ModelAdapter` 接口、提供商实现、JSON schema 校验、取消/超时 |
| `src/realtime/frames.ts` | 新增：进程内 `StreamClient` + `FrameBridge` 最新帧源 |
| `src/realtime/loop.ts` | 新增：`RealtimeRuntime` 循环、上下文裁剪、步数/超时/停止条件 |
| `src/realtime/actions.ts` | 新增：动作 JSON 解析、白名单校验、执行封装（复用 Driver） |
| `src/realtime/types.ts` | 新增：run、动作、结果、配置类型 |
| `src/desktop.ts` | 注册 `realtime_run`、`realtime_status`、`realtime_stop`；抽出内部桌面控制器供 Runtime 调用；开始/停止流复用 `StreamManager` |
| `src/driver.ts` | 暴露客户端内部执行入口和当前窗口网格/令牌读取；保持原有 `input` 行为不变 |
| `src/stream.ts` | 可选：给 `StreamManager` 增加进程内帧消费附着点或导出挂接 `StreamClient` 的连接信息；复用已有 `coordinateSpace` |
| `index.ts` | 会话删除/插件卸载时停止活跃 run；现有 `session.idle` 清理保持，tool 阻塞期间不会误触发 |
| `test/realtime.test.ts` | 新增：假模型适配器驱动闭环、停止清理、非法动作、超时、坐标映射、无截图断言 |
| `README.md`、`docs/macos.md`、`docs/realtime-video-webrtc.md`、`skills/computer-use-realtime/SKILL.md` | 更新实时 run 工具与安全说明 |

### 9.2 生命周期

```text
realtime_run 调用
  → 权限申请（一次性）
  → 校验 target 身份/可见性
  → streamManager.start(window stream)
  → 连接 StreamClient/FrameBridge
  → 循环 { 取最新帧 / 等下一帧 → 模型决策 → 校验动作 → 权限策略 → 执行 → 验证 }
  → 停止流、关闭解码与模型请求
  → 返回结构化结果
```

异常路径同样必须执行清理：取消、超时、模型错误、流失败、窗口消失、插件卸载、会话删除。

## 10. 第一版 MVP 范围

- macOS Apple Silicon、Windows 11 x64；
- 仅单窗口 `target`，不支持主屏流自动操作；
- 一个模型适配器实现；
- 动作按平台白名单校验，见上表；
- 默认最多 30 步、120 秒、5 fps 送模；
- 不开放任意脚本、拖拽、多窗口切换、跨应用操作；
- 不修改 OpenCode 核心。

## 11. 测试与验收

单元测试：

- 动作 JSON 校验与非法输出拒绝；
- 坐标映射（视频帧 → 窗口图像网格）与越界拒绝；
- 步数/超时/取消/窗口变化停止；
- 停止后流与解码资源清理、无常驻进程。

集成测试（假模型适配器 + 现有 fake capture/driver）：

- 第 1 帧模型决策 `click(video-frame 坐标)` → 验证无截图 `window_state` 刷新 `snapshotId` → 以映射坐标调用 Driver click；
- 后续模型决策 `type`/`key`/`done`；
- 全程断言未调用带截图 `window_state`，且每次动作都有最新快照。

真机验收（手动）：

- 简单窗口任务如“在计算器算 123+456 并读回结果”、微信窗口“在指定联系人输入但不发送”等只读/低风险任务；
- 记录端到端决策延迟、帧延迟、步数、失败率、错误停止原因；
- 验证用户取消后流和输入立即停止。

## 12. 风险与待确认问题

1. **模型选择与延迟**：需要选定第一个支持的图像输入模型/API，以及请求格式、图片尺寸和结构化输出能力；这是 MVP 前必须确定的外部依赖。
2. **原生视频/实时 API**：当前方案用周期性 JPEG 帧；若后续改用 provider 原生视频流，只替换 `ModelAdapter`，不改 Runtime。
3. **权限交互**：一次性授权在 OpenCode 当前权限提示体系中的呈现方式需要确认（按 `realtime_run` 工具动作还是合并进 `desktop`/`desktop_foreground` 授权）。
4. **安全边界**：自动操作涉及发送消息、提交表单等不可逆动作，第一版是否默认禁止发送类操作，或要求任务 prompt 明确包含“允许发送”才放行？
5. **上下文与成本**：每步传帧的成本较高，需要帧去重（画面未变化时不重复送模）、动态降帧、必要时只传最新帧。**已实现：** 运行时始终只保留最新 1 帧；`src/realtime/dedupe.ts` 用 32×32 灰度缩略图差异（解码失败回退 JPEG 字节哈希）判定画面是否变化，未变化时先等待变化帧（默认 400ms），仍无变化则以省略图片的文本决策请求送模；解码默认不额外抽帧（`realtime.decodeFps`，默认 60 上限，跟随上游变化帧），不随送模帧率降低。`AdaptiveFrameRate` 仅在模型单步延迟超过 2 秒时降低送模间隔，画面静止不降帧；动作后不等待额外验证帧，由下一轮直接读取最新帧，只有微信草稿核对才等待下一帧。思考模式保持模型/接口默认启用，可用 `realtime.thinking`、`realtime.reasoningEffort` 或 `realtime.extraBody` 显式调整；默认 `max_tokens` 为 2048，避免推理占满导致动作内容为空；阈值、等待时长、上下限及开关见 `RealtimeOptions`。
6. **前台模式**：仅微信逐字输入可在额外授权后使用前台。Windows 微信可在运行前手动置前或单独调用 `desktop_activate`；实时模型不能调用该工具，须确认 `window.focused:true` 和光标位置。每批至多 16 个 UTF-16 单元，输入中断即停止。Windows 微信点击和逐字输入后等待新帧并跳过一次画面去重，便于核对光标和短草稿。其他动作无法后台执行时停止，不自动切前台。
