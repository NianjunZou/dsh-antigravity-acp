---
id: dsh-antigravity-acp-contracts
title: '外部契约真源（DSH ^0.4.0-rc.1 & Antigravity ACP 1.6.5）'
status: active
version: 0.4.0-rc.1.5
target_host: 'DeepSeek Harness ^0.4.0-rc.1 (verified on 0.4.0-rc.1 / 0.4.1-alpha.1)'
upstream_protocol: 'Official agy acp >=1.5.28 (verified on 1.6.5, @agentclientprotocol/sdk@2.9.1)'
updated: 2026-12-30
---

# 外部契约真源（DSH `^0.4.0-rc.1` & Antigravity ACP `1.6.5`）

> 返回 [文档总目录](README.md) ｜ 主设计文档：[DESIGN.md](DESIGN.md)

本文档汇总本插件直接依赖的 DeepSeek Harness 宿主契约与官方 `agy acp`（专用适配器，不做通用 ACP 客户端）及 `@agentclientprotocol/sdk@2.9.1` 协议契约。所有条目均经运行版宿主源码、`cordis_inspect` 与本机 `agy 1.6.5` 实测核验。

---

## 1. DeepSeek Harness Host 契约（`^0.4.0-rc.1`）

### 1.1 `@deepseek-ai/dsh-llm` 与模型目录
- **并发目录风险**：`buildModelCatalog()` 通过 `Promise.all` 并行拉取所有 provider 的 `listModels()`；单适配器阻塞会卡死全局模型选择器。
- **增量刷新与角标**：目录或角标更新 **MUST** 使用 `ctx.emit('llm/models-updated', provider)`（避免 `registration.replace()` 引发全局拓扑重载）；`LlmModelInfo.badge` 支持 `{ text: Record<string, string>, tone }`（译文须含 `en`）。
- **严格档位预检**：`LlmRuntime.prepareCall()` 在 `agent-loop` 追加 `step/start`（结算 inbox claim）之后校验 Session 持久化的 `reasoningEffort`；若不在 `adapter.prepareCall()` 返回的 `reasoning.efforts` 中，会抛 `UNSUPPORTED_REASONING_EFFORT` 并吞掉用户消息。不支持思考的模型（如 Orchestrator）**MUST** 省略 `reasoning` 字段（禁止 `efforts: []`）。
- **工具流边界**：`LlmAdapter.stream()` 发射 `blockType: 'tool-call'` 会移交 `dsh-agent-loop` 本地执行；保留 `agy` 原生工具执行时 **MUST NOT** 发射该块类型。
- **消息标识**：`MessageBase.id`（UUID）跨重启保持不变，是游标定位的权威键。

### 1.2 `@deepseek-ai/dsh-agent` 与 `dsh-agent-loop`
- **`agent/pre-step`**：瀑布流准入拦截点；不拦截时 **MUST** 返回 `next()`。阻断时抛出 `LlmError` 写入可见错误，且在抛出前清掉本次 rejected claim 防止后续重放。
- **模型选择作用域**：`agent.model.select(selection)` 仅影响当前会话；绝不在拦截逻辑中调用 `ctx.agentDefaultModel.saveSelection()` 污染全局默认。
- **已弃用接口**：`agent/request` 已弃用；`eventAt()` / `snapshotEvents()` / `ownEvents()` 已弃用（统一使用 `session.seq`、`session.requestHeader()`、`session.readEvents()`）；`AgentFactory` 为全局独占槽位不可替换。
- **Cordis `4.3.0` 约束**：具名导出 `name` / `inject` / `Config` / `apply`（禁 `export default`）；`ctx.on()` 第三参数为 `EventOptions` 对象（不再接受 boolean）。

### 1.3 权限预设与审批（`permissionPresets` / `approval`）
- **可选服务**：`permissionPresets` 属于可选服务，**MUST NOT** 放入 Host 根 `inject`，须经 `ctx.get?.('permissionPresets')?.current?.(session)` 读取。
- **公开策略读取**：`ApprovalService.effectivePolicy()` 为私有方法；外部插件 **MUST** 使用 `ctx.approval.overrideOf(session) ?? ctx.approval.config?.policy ?? 'ask'`。
- **`never` 与 `auto` 语义**：
  - `approvalPolicy === 'never'` 确定性返回 `'rejected'`（fail-closed，绝非自动放行）；
  - `auto` 预设在 DSH 原生侧依赖 `tools/pre-execute` 的 AI 风险审阅，而 `agy` 原生工具不经过该钩子，**MUST NOT** 将 `auto` 视为免审批放行。
- **调用边界**：`ctx.approval.request()` 只能在活跃 turn 内调用，并须传递 `AbortSignal` 响应取消。

### 1.4 用量、压缩与持久化存储
- **计费与上下文占用解耦**：原生 `tokenUsage` 与 `contextPressure` 共读每条 `assistant/message` 流中的最后一个 `usage` chunk；单步轮次（计费 prompt ≤ `lastUsage.used`）仅发射单条 `usage` chunk；多步累计计费大于实时 `usage_update.used` 时，依次发射 `[billedUsage, contextUsage]`，后者按比例缩放到 `lastUsage.used` 以保持 `ContextMeter` 与 `compaction-basic` 口径准确并保留缓存命中率，同时 `antigravityAcpTurnUsage` 读取首条 `billedUsage`。
- **会话中补充插入（steering）**：监听 `session/event` 中的 `agent/inbox/spliced`（`target: 'next-step'` 且含人类/代理提示词）时，优雅调用 `session/cancel`、冲刷已产出分段并以 `{ kind: 'stop' }` 结步交由 `agent-loop` 立即进入下一步。
- **原生双向模式/交互/命令/标题集成**：
  - `session/set_mode` ↔ `ctx.planMode` & `ctx.permissionPresets`（`plan`、`auto`、`accept-edits`、`default`）及 `current_mode_update` 反向同步；
  - `clientCapabilities.elicitation.form` + `elicitation/create` ↔ `ctx.userQuestions.ask()`（仅非子代理会话启用）；
  - `available_commands_update` → `agent.ctx.commands.register()`（跳过保留/同名命令；不向聊天流插入启动命令目录卡片）；
  - `session_info_update` → `session/title`（`source.kind: 'provider'`，必须携带非空且指向更早人类 `user/message` 的 `messageSeqs`——优先复用当前 `sessionTitle.messageSeqs`，否则经 `session.readEvents()` 解析，无人类消息如子代理会话时跳过写入；不覆盖 `source.kind: 'user'`）；
  - `clientCapabilities.plan` / `session.compaction` / `session.notices` 与 `_meta.antigravity.tier` → `RuntimeStatusService` 状态浮层。
- **压缩检查点**：DSH `CompactionCheckpointSource.kind` 为 `compact-checkpoint`（同时兼容历史拼写 `compaction-checkpoint`）。
- **实验性插件日志记录**：`@deepseek-ai/dsh-session-store` 的 `appendPluginRecord(session, type, data)` 写入带 `ignorable: true` 的非 surface 记录（不进 `deriveMessages()`，DSH 原生 `session_search` 亦跳过它们）。该函数保留给 DSH 实验包且强绑定模块品牌：
  - 插件同时写入终态详尽工具轨迹（`plugin:antigravity-acp/tool-detail`，≤ `32 KiB`）与宿主桥接审计（`plugin:antigravity-acp/bridge-call`，≤ `16 KiB`），并通过可选 `ctx.tools.register` 暴露同 workspace 鉴权的只读工具 `antigravity_session_list`、`antigravity_session_trace`、`antigravity_tool_call_read`（且在 `dsh-tool-bridge.js` 中对 `antigravity_*` 放行），无需改动 DSH 本体即可供其他会话跨会话阅读与分析。
  - `@deepseek-ai/dsh-session-store` **MUST** 声明在 `peerDependencies`（运行期共享宿主实例）与 `devDependencies`（单测）；
  - `src/host/adapter.js` **MUST** 通过命名空间导入 `import * as sessionStore` 防御性读取，避免未来 `0.4.x` 变更导致插件无法加载。
- **`@deepseek-ai/dsh-storage-domain`**：声明于 `peerDependencies` + `devDependencies`；同名 domain 关闭前保持 `reserved`，须用进程级 `globalThis[Symbol.for(...)]` 串行化热重载 `close → open`；`single` 布局下依赖字段级 Zod `.optional().catch(undefined)` 保证向后兼容。

### 1.5 子进程、通信通道、多目录工作区与附件（DSH 0.4）
- **`@deepseek-ai/dsh-subprocess`**：终止动词为 `child.terminate()`（按 `graceMs` 从 `SIGTERM` 升级 `SIGKILL`）；`child.waitForExit(signal)` **MUST** 传有限 `AbortSignal`。
- **`ctx.connection.fetch`**：自动校验 `owner` 身份，同时覆盖浏览器 HTTP 与 Electron IPC（`__DSH_TRANSPORT__.fetch`），支持 `ReadableStream`（NDJSON）并在客户端断开时自动中止 `request.signal`。
- **多目录工作区（`workspaceRegistry`，可选）**：`ctx.get?.('workspaceRegistry')?.resolveBySession?.(sessionId)` 返回 `Workspace`，经 `environments.get(workspace.defaultEnvironmentId).resources` 读取 `{ kind: 'dir', path }` 列表。
- **附件服务（`attachments`，可选）**：图片通过 `readImageRequest()` / `readImage()` 读取；文件块 `FileBlock`（`{ type: 'file', attachment: { attachmentId, name, bytes } }`）通过 `fileHostPath(ref)` 获取本地绝对路径（非本地后端返回 `undefined`）。
- **子代理（`dsh-subagent`）**：进程内 `spawn` 支持跨模型/推理档位指定；子代理初始任务以 `role: 'user'`、`source.kind === 'agent-message'` 到达。

### 1.6 Client 侧契约
- 仅允许使用 `dsh.client.inject` 声明的官方 `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-store`，禁止直接依赖其他未声明的内部 `@deepseek-ai/dsh-client-*` 模块；禁止将 `sessions`、`conversation`、`modelDirectories` 放入 Client 根 `inject`。
- 公开槽位：`conversation.composer.dock`、`conversation.input.right`、`conversation.chat.assistant-actions`、`conversation.chat.node`（keyed，只允许自有新 key）、`shell.overlay`、`plugins.bundle.config`（keyed by `'@pianner/dsh-antigravity-acp'`，仅在插件详情页展示，不再挤占全局 `settings.section`）。
- 可选时间线交错投影：`conversation.view`（`id === 'chat'`）与 `conversation.chat.flow` 仅在宿主提供 `slots.entries` / `entriesOfSlot` / `subscribe` 与 `uiConversation.views` 时条件包装，将自有 `antigravity-tool-activity` 节点按 `contentIndex` 穿插到 `assistant-step` 的分段思考/正文之间；同时在包装 `conversation.view` 时对 `conversation.session.header` 的 `useConversationViews` 做按 `id` 去重（容错绕过宿主 `viewTabs()` 未去重 `slots.entries('conversation.view')` 导致的重复「对话」tab）；缺失或异常时自动 fail-open 回退到原生渲染。
- 浮层与控件优先复用 `@deepseek-ai/dsh-client-ui-primitives`（`Popover` / `Tooltip` / `Button` / `Switch` / `SegmentedControl` / `SettingsForm` 等）及槽位标准属性 `useDocumentPortal()`；持久化 UI 折叠偏好经 `@deepseek-ai/dsh-client-store`（`dsh-plugin:antigravity-acp:*`）读写；样式仅使用 `--dsw-*` 主题令牌；文案统一经 `ctx.locale` 注册。

### 1.7 可选 `webSearchDrivers` 联网搜索驱动（`dsh-web-tools >= 0.24.0`）
- **可选注入**：Host 不把 `webSearchDrivers` 放入根 `inject` 数组，而是经 `ctx.inject(['webSearchDrivers'], ...)` 按需注册 `[PROVIDER]` 驱动，无 `dsh-web-tools` 时零影响。
- **只读与进程生命周期边界**：仅允许在 localhost 部署调用；每次 `search()` 在 `os.tmpdir()` 拉起独立临时 `AcpProcess`（强制 `sandbox: false` 以兼容 `agy 1.6.5` 执行器初始化、`dangerouslySkipPermissions: false`、零 MCP 桥、无 `elicitation`），`onPermission` 仅放行只读搜索/抓取工具（`search` / `fetch` / `search_web`）并拒绝写入/命令执行，必须实际执行搜索工具并产出 ≥1 条 HTTP(S) 引用 URL 才视为成功，结束或中止后在 `finally` 中 `closeSession` + `dispose`/`forceTerminate`。

---

## 2. Antigravity ACP 协议契约（`@agentclientprotocol/sdk@2.9.1` & `agy 1.6.5`）

### 2.1 握手与能力实测矩阵（`agy 1.6.5`）
通过本机 `agy 1.6.5`（`Antigravity ACP Server`）实测 `initialize` 与 `session/new`：
- `protocolVersion`: `1`
- `loadSession` / `load_session`: `true`
- `promptCapabilities`: `{ image: true, audio: true, embeddedContext: true }`（ACP v1 基线同时强制支持 `text` 与 `resource_link`）
- `sessionCapabilities` / `session_capabilities`:
  - `resume: {}`、`load: {}`、`fork: {}`、`list: {}`、`close: {}`、`additionalDirectories: {}`
- `mcpCapabilities`: `{ http: true }`（editor-configured Streamable HTTP MCP 按会话隔离，不修改 `mcp_config.json`，独立处理 `Authorization` header；工具默认 Lazy 加载，单工具定义可附加 `_meta: { 'antigravity/alwaysLoad': true }` 提示 Eager 预加载，同时 `agy >= 1.5.26` 支持在会话请求携带 `_meta.antigravity.eagerMcpServers` 将整组服务直曝给模型；本插件对 `dsh_subagents` 同时启用两者，`dsh_tools` 仅对 3 个 Timeline 工具附加 `alwaysLoad`）
- `agentCapabilities._meta.antigravity`: `{ tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true }`
  - `systemPrompt.append`：已在本地 `agy 1.6.5` 实测 `session/new` 与 `session/resume` 均生效，通过在会话请求中携带 `_meta: { antigravity: { systemPrompt: { append: "<text>" } } }` 追加系统提示词（会话级运行时参数，切回 Orchestrator 重连时不携带即自动清除）
- `configOptions`:
  - `model`（如 `gemini-4-neon`、`gemini-4-carbon`、`gemini-helium`、`gemini-4-hydrogen`、`gemini-pro-orchestrator-neon`、`gemini-pro-orchestrator`、`claude-opus-5-5`、`claude-sonnet-5-5`）
  - `thought_level`（实测 `low` / `medium` / `high` / `xhigh`；官方文档亦列 `none` / `max`）
  - `mode`（`default` / `accept-edits` / `auto` / `plan`）
- `models.availableModels`: 带档位后缀的完整变体列表（如 `gemini-4-neon-xhigh`、`claude-opus-5-5-high`、`gemini-pro-orchestrator-neon`），可 1 次 RPC 精确建档。

### 2.2 协议语义与错误码
- **传输与断连**：JSON-RPC over stdio；`connection.closed` 与 `child.done` 双轨监控。
- **取消信号**：`requestPermission` 提供每请求独立 `AbortSignal`；服务端在 `session/cancel` 后发送 `$/cancel_request` 时中止该信号，客户端应撤回审批弹窗并返回 `cancelled`。
- **错误码**：
  - `-32000`：`Authentication required` → 映射为 `ACP_AUTH_REQUIRED`；
  - `-32002`：`Session not found` → 映射为 `ACP_SESSION_NOT_FOUND`（保留 `lastSummary` 引导新开会话）；
  - `-32603` 瞬时错误（`CatalogNotReady` / `ServerUnavailable` / `ServiceUnavailableError` / `session_busy`）→ `ACP_TEMPORARY_UNAVAILABLE`（`acquireSession` 与零活动 `prompt` 透明重试 1 次）。
- **带内伪 `end_turn` 报错**：`agy` 在上游 API 失败或内部流重连时，会通过 `agent_message_chunk` 吐出单段 `⚠ ...` 提示并随后以 `end_turn` 收尾；本插件专门拦截并区分瞬时噪音（静默忽略不推进游标）与真实失败（转为 `ACP_MEDIA_BUDGET_EXCEEDED` / `ACP_CORRUPTED_THOUGHT_SIGNATURE` / `ACP_MODEL_UNAVAILABLE` / `ACP_AUTH_REQUIRED` / `ACP_QUOTA_EXCEEDED` / `ACP_NETWORK_OR_PROXY` / `ACP_RPC_ERROR`）。
- **历史回放**：`session/load` 期间服务端通过 `session/update` 重放历史事件，客户端 **MUST** 开启 `replaying` 门禁仅放行 `config_option_update`。
- **Fork 边界**：`agy` 当前不发送 `cursor_update`，`session/fork` 整段复制父会话；因此仅允许在父会话最新切点执行 fork。
- **已知噪声**：`agy` 会发送 `interaction_<hex8>` 占位工具调用，客户端 **MUST** 静默取消并过滤。
- **外部参考实现**：`agy` 专用超时、代理隔离、临时错误重试与带内报错识别的完整参考来源（`pi-antigravity-acp-provider`、`orca`、`t3code`、`dsh-agy-native`、`omp-antigravity-acp-provider`、`zed`）详见 [专题一](design/01-protocol-and-lifecycle.md)。
