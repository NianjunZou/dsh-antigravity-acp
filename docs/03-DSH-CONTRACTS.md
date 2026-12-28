---
id: dsh-antigravity-acp-host-contracts
title: '03 — DSH 0.4.0-rc.1 与 ACP SDK 2.9.1 宿主契约真源'
status: final
version: 0.2.0
target_host: 'dsh-v0.4.0-rc.1'
audience: [agent, human]
source_of_truth: true
depends_on: [README.md]
updated: 2026-12-24
---

# 03 — DSH `0.4.0-rc.1` 与 ACP SDK `2.9.1` 宿主契约真源

> 上一篇：[02 — 生态竞品调研与架构决策记录](02-ECOSYSTEM-AND-ADR.md) ｜ 返回 [文档集总索引](README.md) ｜ 下一篇：[04 — `v0.2` 系统架构与详细模块设计](04-ARCHITECTURE-v0.2.md)

本文档汇总 `@pianner/dsh-antigravity-acp` 直接依赖的 DeepSeek Harness（核验标签：`dsh-v0.4.0-rc.1`）与 `@agentclientprotocol/sdk@2.9.1` 核心接口契约、已弃用项与高危陷阱。所有结论均经宿主源码逐行核验，作为编码与评审的唯一契约真源。

---

## 1. `@deepseek-ai/dsh-llm` 与模型目录（`settings-controller`）

- **源码位置**：`packages/llm/llm/src/types.ts`、`packages/llm/llm/src/index.ts`、`packages/llm/llm/src/message.ts`、`packages/api/settings-controller/src/models.ts`
- **关键契约**：
  1. **并发目录阻塞风险**：`buildModelCatalog()` 通过 `await Promise.all(providers.map(p => ctx.llm.listModels(p.id)))` 拉取全部提供方目录。任一适配器若在 `listModels()` 内执行耗时探测，将直接阻塞整个 DSH 模型菜单，令用户无法选择其他正常模型。
  2. **原生角标与增量刷新**：`LlmModelInfo.badge` 支持 `{ text: string | Record<string, string>, tone: 'neutral' | 'info' | 'success' | 'warning' }`（译文须包含 `en`）。目录或角标变化时，适配器应发出 `ctx.emit('llm/models-updated', provider)` 触发模型菜单轻量重载；**避免**滥用 `registration.replace([provider])`，因后者发布全局拓扑事件 `llm/adapters-updated`，会迫使设置页、凭据页与全量目录重新加载。
  3. **不可变消息标识**：`MessageBase`（涵盖 `UserMessage`、`AssistantMessage` 等）均强制携带 `readonly id: MessageId`（UUID），跨持久化与进程重启保持稳定不变。
  4. **工具流边界**：`LlmAdapter.stream()` 若吐出 `blockType: 'tool-call'`，`dsh-agent-loop` 将接管并尝试在本地执行该工具。保留 `agy` 原生工具自执行时，严禁通过 `StreamChunk` 发射 `tool-call`。
  5. **空推理档位校验**：`LlmResolvedModelInfo.reasoning` 禁止包含空数组 `efforts: []`；不支持思考档位的模型（如 Orchestrator）须完全省略 `reasoning` 字段。

---

## 2. `@deepseek-ai/dsh-agent` 与 `dsh-agent-loop`

- **源码位置**：`packages/core/agent/src/runtime-types.ts`、`packages/core/agent/README.zh.md`、`packages/core/agent-loop/src/agent.ts`
- **关键契约**：
  1. **`agent/pre-step` 准入拦截**：在 `inbox.claim()` 领取消息后、提交本步前执行瀑布链。返回 `{ kind: 'reject' }` 会以 `blocked` 静默结束轮次且无错误文案；**抛出 `LlmError`** 则会写入结构化 `turn/end` 错误供前端展示，同时 `agent-loop` 在 `catch` 块中自动调用 `this.inbox.returnClaims()` 将已领取消息退回队列（若不希望后续切回合法模型时把被拦截消息按旧队列顺序重放并排在报错卡片之后，须在抛出 `LlmError` 前通过 `agent.inbox.clear()` 丢弃本次 claim 并保留其余排队消息）。
  2. **`agent/request` 已弃用**：官方明确禁止新增监听器，仅保留给历史消费者。
  3. **模型选择与全局默认**：`agent.model.select(selection)` 仅修改当前会话待生效选择；`ctx.agentDefaultModel.saveSelection(selection)` 为 FIFO 异步队列并影响新会话全局默认。在 `agent/pre-step` 阻断跨家族切换时，应仅调用单会话 `agent.model.select(lastValid)` 拉回 UI，避免污染其他新会话的默认模型。
  4. **单播独占 `AgentFactory`**：`ctx.agents.setFactory()` 为全局单例，不可由普通模型插件替换。

---

## 3. 权限预设与审批（`dsh-permission-presets` / `dsh-user-approval` / `auto-review`）

- **源码位置**：`packages/interaction/permission-presets/src/index.ts`、`packages/interaction/user-approval/src/index.ts`、`packages/experimental/auto-review/src/index.ts`
- **核心契约与高危陷阱**：
  1. **`approvalPolicy === 'never'` 的真实返回值**：在 `ApprovalService.decide()` 中，当有效审批策略为 `'never'` 时，**确定性返回 `'rejected'`**（而非 `'unavailable'`）。`'unavailable'` 仅在策略为 `'ask'` 且无可用 answerer 或 answerer 抛异常时 fail-closed 返回。
  2. **`approvalPolicy === 'never'` 的安全语义**：`'never'` 表示“从不弹窗询问，凡需审批的操作一律自动拒绝”，常用于无头 CI 与受限子代理（如 `{ sandbox: 'workspace-write', approval: 'never' }`）。`danger-full-access` 预设之所以免弹窗，是因为其 `sandbox === 'danger-full-access'` 允许全部操作无需发起审批，**绝非因为 `'never'` 代表自动批准**。
  3. **`auto` 预设的真实机制**：`AUTO_PRESET_SPEC` 为 `{ sandbox: 'danger-full-access', approval: 'ask' }`，安全门禁由 `experimental-auto-review` 在 **`tools/pre-execute`** 钩子上执行 AI 风险审阅。由于 `agy` 原生工具不经过 DSH `tools/pre-execute` 管线，**严禁将 `preset === 'auto'` 静默视为无审批全放行**。
  4. **API 可见性与可选注入**：
     - `ctx.permissionPresets` 属于可选宿主服务，严禁放入插件根 `inject`，须通过 `ctx.get?.('permissionPresets')?.current?.(agent.session)` 读取；
     - `ApprovalService.effectivePolicy()` 为 `private` 方法，外部插件须通过公开接口 `ctx.approval.overrideOf(session) ?? ctx.approval.config?.policy ?? 'ask'` 读取；
     - `ctx.approval.request()` 必须在打开的 turn 内调用，否则直接抛错。

---

## 4. 用量投影、上下文占用与压缩（`dsh-token-meter` / `dsh-compaction-basic`）

- **源码位置**：`packages/llm/token-meter/src/usage-projection.ts`、`packages/compaction/compaction-basic/src/index.ts`、`packages/compaction/compaction-basic/src/region.ts`
- **关键契约**：
  1. **双投影共用单一样本**：`tokenUsage`（累计计费与缓存命中率）与 `contextPressure`（`ContextMeter` 圆环分子）均读取每条 `assistant/message` 流中的**最后一个 `usage` chunk**（last-wins）。若适配器在真实计费 chunk 后追加无缓存字段的合成上下文 chunk，会直接破坏原生 `tokenUsage` 的缓存命中统计与累计值。
  2. **独立压缩提供方**：`compaction-basic` 允许在 `modelPolicies` 中配置独立的 `summarizationProvider` / `summarizationModel`，从而绕过当前会话适配器的 `purpose === 'compaction'` 拦截，并用一条 `source.kind === 'compaction-checkpoint'` 的 `user/message` 替换（`surfaceOp: 'replace'`）历史 surface 区间。
  3. **已弃用的日志读取接口**：`eventAt()`、`snapshotEvents()`、`ownEvents()` 已弃用，统一改用 `session.seq`、`session.requestHeader()`、`session.readEvents()`。
  4. **`deriveMessages()` 可见性**：`reasoning` 块与 `ignorable` plugin record 均不进入后续轮次的模型可见上下文。
  5. **`appendPluginRecord`（experimental）限制**：其内部调用 `Session.#appendRecord` 私有字段，严格绑定宿主模块实例；非必要严禁依赖，瞬态运行状态应走 `ctx.connection.fetch`。

---

## 5. 持久化存储、子进程与通信通道

### 5.1 `@deepseek-ai/dsh-storage-domain`
- **源码位置**：`packages/storage/storage-domain/src/index.ts`、`spec.ts`、`domain.ts`、`packages/storage/storage-json/src/per-record-unit.ts`、`packages/storage/storage-sqlite/src/index.ts`
- **关键契约**：
  - 同名 domain 在关闭完成前保持 `reserved`，并发打开抛 `already-open`；插件须维护进程级 `storageGate`（`globalThis[Symbol.for(...)]`）以跨 HMR 热重载串行化 `close → open`。
  - **`invalidRecords: 'backup-and-skip'` 生效边界**：仅当底层 backend unit 实现 `backupRecord()` 时才跳过损坏记录；目前仅 `storage-json` 的 **`per-record` 布局**实现了该方法，默认的 `single` 布局与 `storage-sqlite` 后端遇到非法记录仍会直接抛 `invalid-record` 中止打开。因此 `single` 布局下须通过字段级宽容 Zod Schema（`.optional().catch(undefined)`）保障升级兼容。

### 5.2 `@deepseek-ai/dsh-subprocess`
- **源码位置**：`packages/subprocess/subprocess/src/types.ts`、`packages/subprocess/subprocess-local/src/spawn.ts`
- **关键契约**：
  - 唯一终止动词为 `child.terminate()`：POSIX 下向进程组发送 `SIGTERM`，经过 spawn 参数指定的 `graceMs` 后自动升级 `SIGKILL`；Windows 下通过 `taskkill` 立即终止。
  - `child.waitForExit(signal?)` 追踪整个受管进程树清空状态（返回 `boolean`，非退出码；退出码位于 `child.done`）。若不传 `AbortSignal`，异常进程树可能导致 `waitForExit()` 永不返回，进而阻塞插件 `dispose()` 与存储关闭。

### 5.3 `ctx.connection.fetch`（Web HTTP + Electron IPC）
- **源码位置**：`packages/client/connection/src/rpc-host.ts`、`packages/client/connection/src/http-bridge.ts`、`packages/account/deepseek-chat-import/README.zh.md`
- **关键契约**：
  - 精确路由（`ctx.connection.fetch.register`）自动校验 `peer.principal.kind === 'owner'`，同时覆盖浏览器 HTTP 与 Electron 桌面端 `globalThis.__DSH_TRANSPORT__.fetch`。
  - 当桌面端因 Tailscale 等配置了 `trustedHosts` 时，`ctx.connection.allowsRemoteAuthorities` 为 `true`，但 `webServer.host` 仍绑定 `127.0.0.1`；插件的本机判定应以 `isLoopbackHost(webServer.host)` 为准，而非拒绝 `allowsRemoteAuthorities`。
  - 响应体完整支持 `ReadableStream` 流式逐块输出（例如 `application/x-ndjson`），并在客户端断开连接时经 `res.on('close')` 自动中止 `request.signal`，是瞬态运行状态与配额服务的官方推荐载体。

### 5.4 `@deepseek-ai/dsh-subagent` 与 Cordis 插件导出
- **源码位置**：`packages/subagent/subagent-spawn-in-process/src/index.ts`、`packages/subagent/subagent/README.zh.md`
- **关键契约**：
  - 进程内 `spawn` 后端支持 `agentOptions`（跨模型/推理强度指定）且 `continuable: true`；子代理初始任务以 `role: 'user'` 且 `source.kind === 'agent-message'` 到达。
  - Cordis 插件必须使用具名导出（`export const name`、`export const inject`、`export function apply`），使用 `export default` 会导致加载器丢失 `inject` 元数据。

---

## 6. Client 侧槽位与安全边界

- **源码位置**：`packages/client/ui-chat/README.zh.md`、`packages/client/ui-model-selection/src/client/slots.ts`、`scripts/check.mjs`
- **关键契约**：
  - 禁止在 `src/client/index.js` 中 `require('@deepseek-ai/dsh-client-*')`；
  - `sessions`、`conversation`、`modelDirectories` 均不得放入 Client 根 `inject`，须按需可选获取；
  - `conversation.input.model.label` 为全局 `single` 槽位，抢占极易与宿主及其他插件冲突；模型角标应通过 `LlmModelInfo.badge` 数据驱动；
  - `conversation.composer.dock`、`conversation.input.right` 与 `conversation.chat.assistant-actions` 均为列表型槽位，注册插件专属唯一 `id` 即可安全挂载，绝不覆盖原生条目。

---

## 7. `@agentclientprotocol/sdk@2.9.1` 协议契约要点

- **源码位置**：`node_modules/@agentclientprotocol/sdk/dist/core/jsonrpc.d.ts`、`dist/v2/acp.d.ts`
- **关键契约**：
  1. **连接生命周期**：`connection.closed`（`Promise<void>`）与 `connection.signal` 在 JSON-RPC 传输终止时必定 settle/abort，必须与 `child.done` 双轨联动监控断连。
  2. **权限取消信号**：`onRequest(methods.client.session.requestPermission, ({ params, signal }) => ...)` 提供每请求独立的 `AbortSignal`；当 agent 在 `session/cancel` 后发出 `$/cancel_request` 时该信号立即中止，客户端须据此撤销审批弹窗并返回 `cancelled`。
  3. **会话加载回放**：调用 `session/load`（能力标识为 `initializeResult.agentCapabilities.loadSession === true`）时，agent 会通过 `session/update` 通知流重放历史记录，客户端必须在加载期间屏蔽历史回放对实时状态与用量指标的污染。

---

## 8. v0.3 增补：rc.4 工具活动可见性的扩展点（2026-12-18）

- **插件记录必须是 ignorable**：`dsh-session-persistence` 的 `validateStoredEvents` 拒绝未知类型且未带 `ignorable:true` 的已存事件，抛 `SessionFormatUnsupportedError`。`@deepseek-ai/dsh-session-store` 导出的 `appendPluginRecord(session, type, data)` 写 `ignorable:true` 并返回 seq，type 必须符合 `plugin:` 语法（`plugin:antigravity-acp/tool-activity`）；`pluginRecordOf(event)` 可读回。
- **模块实例**：`appendPluginRecord` 使用模块私有的 Session 品牌；`@deepseek-ai/dsh-session-store` 必须同时声明 `peerDependencies` 与 `devDependencies`，运行期由 profile resolution 提供宿主同一实例，devDependency 供测试。
- **不是 surface**：该事件 `isSurfaceEligibleType === false`、`deriveEventMessage` 返回 `null`；不能带 `surfaceOp`，也不进 `deriveMessages()`。
- **Client 扩展点**：`ctx.uiConversation.events.register(definition)` 支持业务自定义 `ConversationNodeDefinition`（`kind`、`target:'chat'`、`match/start/update/buildViewNode`）；`conversation.chat.node` 的 keyed 槽位按 `key` 注册渲染器。必须使用**新 key**（本插件 `antigravity-tool-activity`、`antigravity-plan`、`antigravity-commands`），不得覆盖原生 `tool-call`、`assistant-step`、`turn-error` 等 key；`uiConversation` 放入 Client `inject`。
- **快照事件的自愈性**：事件若都是“完整快照”，`match` 对每条都返回 `{ id, role: 'start' }` 即可：最早 start 初始化 State，后续匹配（含其他 start）都走 `update`；历史分页只剩尾部也能渲染。
- **类型层**：业务可用声明合并扩展 `SessionEventMap` / `ChatNodeDataMap`（TypeScript only；运行时纯 JS 注册不需要编译）。
- **回退标记**：`dsh-rewind-plugin@0.28.1` 以 `user/message`（`source.kind === 'dsh-rewind'`, `surfaceOp: {op:'replace', startSeq, endSeq}`）遮蔽 surface；DSH 无 append 前否决钩子，rewind 插件没有 per-provider 准入。我们在 `stream()` 发现该标记且游标 `diverged` 时重锚 binding 游标并继续同一 agy 会话，不是回退 agy 上下文。
- **旧 ACP 绑定**：`@zaimokuza/dsh-acp-adapter` 存于 `dshHomePath('dsh-acp')/sidecar.sqlite` 的 `bindings` 表（JSON `payload`: `agentSessionId`, `canonicalCwd`, `committedPromptOrdinal`, `provider` 等）。我们用只读方式读它并写自己的 `legacyTakeover` binding → 首次 `stream()` 再把旧 ordinal 转成 `lastForwardedMessageId` 游标。

- **reasoning 校验与「吞消息」**：`@deepseek-ai/dsh-llm` 的 `LlmRuntime.prepareCall` 用 `adapter.prepareCall(...).model.reasoning.efforts` 严格校验 Session 的 `reasoningEffort`，不在列表就**在 `stream()` 被调用前**抛 `UNSUPPORTED_REASONING_EFFORT`。agent-loop 先 append `step/start`，inbox projection 在 `step/start` 结算 claim（`claim.pending=[]`），随后 `prepareRequest` 抛错；catch 里的 `inbox.returnClaims()` 已无消息可还 → 用户消息从 transcript 消失（`session-ebe7153c…` turn 74–76 实证：inbox removed 后无 `user/message`，直接 `turn/end` error）。因此：`resolveModel()` / picker 保持逐模型精确，而 `adapter.prepareCall` 用 `withDispatchCompatibleReasoning` 把 efforts 扩成真实集合 ∪ `low/medium/high/xhigh/max/minimal/off`（无 reasoning 模型也给 union、不设 defaultEffort），预检放行后 `applySelection` 按该 agy 会话 `thought_level` 允许值用 `resolveTargetEffort` 降级（含 max/minimal/off 映射）。不要把手动 recheck 当解法。

- **DSH fork → ACP `session/fork`**：`sessionController.fork` 创建的子 Session 带 `header.isSeeded = true` 与 `inheritedEventCount`；普通 fork **不写 `parentSession`**（侧聊 `origin: 'side'` 才写）。我们的 `fork-source.js` 用继承前缀最后 1–2 个事件摘要（`sessionQuery.readEvent`）匹配带 binding 的父会话；找到后用 agy 1.6.1 的 `agentCapabilities.sessionCapabilities.fork` 调 `session/fork`，新 `sessionId` 写子 binding 的 `agySessionId` + `forkedFrom`，`forwardedUserCount` 设为继承 prefix 内 prompt 数。找不到父 binding 抛 `ACP_FORK_SOURCE_NOT_FOUND`；不能用普通「新会话」路径把非 ACP 历史带进 ACP。 agy 1.6.1 不发 `cursor_update`（也没有可用的历史 fork 游标），`session/fork` 只会整段复制父会话；`#forkCutsAtLatestBoundary` 优先 `liveSession.readEvents(inheritedCount)` 尾部，再以 `sessionQuery.readEvent({seq:inheritedCount, before:0, after:64})` 增量窗口判断，最后才用 `sessionQuery.readSession` 兜底；若继承 prefix 之后仍有 `user/message` / `assistant/message` 则抛 `ACP_FORK_POINT_UNSUPPORTED`（从更早轮次 fork 目前不支持，避免 DSH 截断历史与 agy 上下文不一致）。多个候选同时匹配时按 `latest → exact forwardedUserCount → 根 binding 优先于 forkedFrom → updatedAt 较早` 消歧；读取失败时 fail-closed。
- **`available_commands_update` / plan**：agy 在 `session/new` 后立即发 `available_commands_update`（实测 73 条，含 skills / `teamwork` / `boost` / `learn`）以及 prompt 内的 `plan` / `plan_update`。它们是只读元数据，记录为 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan`（`appendPluginRecord`，仅日志）；Client 注册自有 key `antigravity-commands` / `antigravity-plan` 的只读节点。不得据此改写 prompt、审批或进模型上下文。
- **无启动指纹**：我们不持久化、不比较 launch/env 指纹；`syncConfig` 在 `RESTART_CONFIG_KEYS`（`sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`）变化时只 retire 进程，`BindingStore` 的 binding 保留，下一次 `stream()` 用同一 `agySessionId` 走 `resumeSession` → `loadSession` 回退。旧插件的 `launchFingerprint` 只存在于其 sidecar，接管时不参与比较。
- **免审批参数与受限预设保护**：`Config.dangerouslySkipPermissions` 默认 true；为 true 时在 `acpArguments()` 追加 `--dangerously-skip-permissions`（`scripts/check.mjs` 约束该条件），显式 false 时不传。默认下 agy 原生工具自动批准，绕过 DSH `/permission`；但 `adapter.#effectiveSessionConfig` 会在会话显式选择受限预设（非 `danger-full-access`，如 `read-only` / `workspace-write` / `auto` / `custom`）或 `approvalPolicy === 'never'` 时，对该会话强制关掉该参数，进程因 `configMismatch` 重开并回到 `onPermission` 裁决。状态快照与诊断列表以 `permissionBypassed` 标识当前是否仍免审批；每次 `onPermission` 决策写 `plugin:antigravity-acp/permission`。`onPermission` 结果仍只映射 `allow_once` / `reject_once`；仅显式 `danger-full-access` 且 agy 只提供 `allow_always`（无 `allow_once`）时接受后者。

- **诊断路由**：`GET /api/antigravity-acp/diagnostics` 只读列出 binding 摘要（agySessionId/cwd/模型/档位/agyHome/currentAgyHome/homeChanged/useRecordedAgyHome/hasLiveSession/phase/lastErrorCode/delivery/permissionBypassed/permissionAudit/commandsCount/legacyTakeover/forkedFrom），不返回 token 或文件内容。`POST {sessionId, action}`：`reconnect` 关闭实时进程但保留 binding（默认在有活跃轮次时返回 `409 ACP_TURN_IN_PROGRESS`，需 `force: true`）；`recoverState` 持久化 `binding.useRecordedAgyHome: true`（并 pin `agyHome` / `agyXdgDataHome` / `agyXdgConfigHome` 作为后续 spawn 的 env override），跨重连持续生效；`clearRecoverState` 撤销该标记；`probeSessions` 用 `session/list` 检查远端 agy 会话是否存在。仅 localhost。
- **送达状态与实质活动**：`NativeAcpSession` 只把 `agent_thought_chunk` / `agent_message_chunk` / `tool_call` / `tool_call_update` / `plan` / `plan_update` / `plan_removed` 视为实质活动；`usage_update` / `available_commands_update` / `config_option_update` 等控制帧不调用 `onFirstActivity`、也不推进 binding 游标。`RuntimeStatusService` 的 `delivery` 为 `sending` / `in-flight` / `delivered` / `uncertain` / `not-delivered`：prompt 开始 `sending`，首个实质活动 `in-flight`，cursor 提交完成 `delivered`，失败按是否已有实质活动或 `error.zeroActivity === false` 标 `uncertain` / `not-delivered`。
- **权限决策审计**：`NativeAcpSession.onPermission` 通过 `onPermissionDecision` 回调上报每次决策（toolName/toolKind/offeredKinds/selected/reason/preset/policy），Adapter 写 `plugin:antigravity-acp/permission` 仅日志事件；普通询问仍只返回 `allow_once` / `reject_once`（DSH `ApprovalOutcome` 只有 `allowed-once` 是授权）；仅当显式 `danger-full-access` 预设且 agy 只提供 `allow_always`（无 `allow_once`）时选 `allow_always`，不用于普通 `/permission` 询问。
- **agy session/list & session/close**：`AcpProcess` 增加 `listSessions({cwd,cursor})`、`closeSession(sessionId)` 与 capability 查询（`sessionCapabilities.list` / `.close`）；当前仅协议能力，未接 DSH UI。

- **Orchestrator 模型不挂 `dsh_subagents` 桥**：`catalog.isOrchestratorModel()` 按 `/orchestrator/i` 识别；`adapter.#openBridges` 对 Orchestrator 只挂 `dsh_tools`，不启动/不传给 `session/new` 的 MCP server 列表 `dsh_subagents`。`sessionMeta.subagentBridgeRequested` 记录当前桥模式；模型在 Orchestrator ↔ 普通之间切换时 `acquireSession` 判定 `bridgeMismatch`，关闭旧 ACP 进程后以同一个 `agySessionId` 重开（保留 binding、历史与上下文），不新建 agy 会话。agy 原生 `invoke_subagent` 子代理不继承主会话 MCP 桥，故没有 DSH Timeline / `render_ui` 等工具（符合预期）。
- **旧同源 provider 的家族识别**：`ModelFamilyGuard` 把旧 `acp-antigravity-acp` 也视为 Antigravity 同源家族；未确认旧会话接管时返回 `ACP_LEGACY_TAKEOVER_REQUIRED` 而不是笼统的 `ACP_MODEL_FAMILY_LOCKED`。`dsh_tools` 永久屏蔽 `enter_worktree` / `exit_worktree` 及 `list_agents` / `send_message` / `wait_agent`（避免双通道与不可换工作区）。
- **并发与恢复边界**：同一 Session 同时只允许一个 `activePrompt`（重复进入抛 `ACP_TURN_IN_PROGRESS`）；自动重建只在重连后无实质活动时触发（最多一次，冷却按 session 记录）；用户主动取消且服务端正常 settle 时保留健康 ACP 进程不强制重启。`RuntimeStatusService` 最多保留 200 个状态条目，优先回收非活跃、无订阅者的旧条目。

## 9. v0.4.0-rc.1 宿主迁移（2026-12-28）

- **版本 cohort**：DSH `0.4.0-rc.1`、`@deepseek-ai/cordis@4.3.0`、`@deepseek-ai/schemastery@3.21.0`；`@deepseek-ai/dsh-llm`、`dsh-session-store`、`dsh-storage-domain`、`dsh-session`、`dsh-session-data` 等均为 `0.4.0-rc.1`。插件 `peerDependencies` / `engines.dsh` 已改为精确 `0.4.0-rc.1`，lockfile 中无旧 `0.3.0-rc.4` cohort。
- **Cordis 事件监听**：`ctx.on()` / `ctx.once()` 第三参数改为 `EventOptions` 对象（不再接受 boolean `prepend`）；本插件没有传 boolean 第三参数的监听器。`ctx.effect`、`registerAdapter`、`sessionProjections.register` 的调用形态保持不变。
- **关联服务键**：Cordis 关联服务键从 `remote.<ns>` / `connection.authentication` 改为冒号形式；本插件仅使用 `ctx.get?.('permissionPresets')`、`ctx.get?.('subagents')` 等顶层服务与属性访问，无受影响键。
- **DSH 0.4 重构但本插件未使用**：`AgentFactory.start` / `agents.create` 取代 `agentLoop.create`、移除 `agentCarrier` / `parentAgentOptionsForDelegation`、移除 workflow/Ralph 工具与子代理结构化输出、`MessageSourceMap` 合并声明改到 `@deepseek-ai/dsh-llm/types`（JS 插件无类型声明影响）。本插件只调用 `ctx.agents.get/list`、`agent.model.current/select`、`ctx.subagents.startActivation/sendMessage/getProvider/resolveMaxDepth/rootOf`、`ctx.tools.getAll/execute` 等仍然存在的公开接口。
- **Session fork 行为**：0.4 统一了 fork 创建流程，子 Session 仍带 `isSeeded` / `inheritedEventCount`，且可以继承首个完成轮之前的未完成事件（例如排队输入）。我们的 `fork-source.js` 只依赖这两个 header 字段与继承前缀事件摘要匹配父 binding，不依赖 fork 的内部实现；ACP `session/fork` 仍在最新边界校验后调用。
- **Compaction checkpoint 的真实 source kind 是 `compact-checkpoint`**（`@deepseek-ai/dsh-compaction` 的 `CompactionCheckpointSource`）；本插件 `resolvePendingMessages` 已修正为同时接受 `compact-checkpoint` 与历史拼写 `compaction-checkpoint`，并更新回归测试。
- **`settings.section` 与插件页归属**：0.4 插件管理器的 row 详情按 `section.module === row.moduleName` 关联设置页；我们的 `settings.section` 注册显式带 `module: '@pianner/dsh-antigravity-acp'`，因此主设置对话框与插件页「配置 Antigravity ACP」两处都能渲染。注册仍使用自有 id `antigravity-acp`，不 shadow 任何原生 section。
- **Client 0.4 契约核验**：`uiConversation.events.register` 的 `ConversationNodeDefinition`（`kind` / `target: 'chat'` / `match` / `start` / `update` / `buildViewNode`）形态未变；`conversation.chat.node` 仍为 keyed/session 槽位；`conversation.composer.dock`、`conversation.input.right`、`conversation.chat.assistant-actions`、`shell.overlay`、`settings.section` 仍在 slot catalog 中；`configForms.get` 与 `hooks: { settings }` 注入仍有效；`__ModuleLoader__.load` 与 `dsh.client` manifest 仍被 `dsh-client-modules` 接受。0.4 的 transcript 宽度变量调整不影响我们（未使用 `--dsh-chat-content-width`）。
- **0.4 新能力（本插件暂未接入）**：多本地目录工作区、会话全文搜索、辅助模型（auxiliary-model）、workspace 身份按 id 等；是否使用 `additionalDirectories` / 多目录由后续需求决定。
