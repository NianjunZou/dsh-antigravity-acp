---
id: dsh-antigravity-acp-architecture-v0.2
title: '04 — v0.2 系统架构与详细模块设计'
status: final
version: 0.2.0
audience: [human, agent]
source_of_truth: true
depends_on: [01-REQUIREMENTS.md, 02-ECOSYSTEM-AND-ADR.md, 03-DSH-CONTRACTS.md]
updated: 2026-12-28
---

# 04 — `v0.2` 系统架构与详细模块设计

> 上一篇：[03 — DSH `0.4.0-rc.1` 与 ACP 宿主契约真源](03-DSH-CONTRACTS.md) ｜ 返回 [文档集总索引](README.md) ｜ 下一篇：[05 — `v0.1 → v0.2` 代码审计与闭环档案](05-AUDIT-v0.1-TO-v0.2.md)

本章给出 `@pianner/dsh-antigravity-acp` `v0.2` 的完整系统架构、文件拓扑、六大核心子系统设计以及确定性边界行为矩阵。本设计完整吸收 [05 — 审计档案](05-AUDIT-v0.1-TO-v0.2.md) 中的全部 P0/P1/P2 修正，并严格遵循 [03 — 宿主契约真源](03-DSH-CONTRACTS.md)。

> 更新说明（2026-12-28）：§1–§8 为 `v0.2` 基线设计；§9–§13 为 `v0.3.0-rc.4.1` 的增量设计；§13.8 为 `v0.4.0-rc.1` 宿主迁移。当前宿主为 DSH `0.4.0-rc.1`、插件 `0.4.0-rc.1.1`。与基线正文冲突之处，以 §9–§13 为准。

---

## 1. 系统全景架构与模块拓扑

### 1.1 系统全景图

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness Host (0.4.0-rc.1)"]
    LLM["LlmRuntime / models.catalog()"]
    LOOP["dsh-agent-loop + agent/pre-step"]
    PERM["permissionPresets (opt) + approval"]
    SUB["dsh-subagent (spawn)"]
    STORE["dsh-storage-domain"]
    FETCH["ctx.connection.fetch (Web + Electron IPC)"]
  end

  subgraph PLUGIN["@pianner/dsh-antigravity-acp Host"]
    ADAPTER["AntigravityAcpAdapter (SWR Catalog + Session Pool)"]
    GUARD["ModelFamilyGuard (thin pre-step only)"]
    STATUS["RuntimeStatusService (/api/.../status NDJSON)"]
    DIAG["DiagnosticsService (/api/.../diagnostics)"]
    QUOTA["AntigravityQuotaService (/api/.../quota SWR)"]
    COMPACT["AntigravityCompactCommand (/compact)"]
    BSTORE["BindingStore (bindings + models + catalog)"]
    SESSION["NativeAcpSession (2-Stage Watchdog + Cursor)"]
    PROC["AcpProcess (Sleep Detector + Stderr Ring + Force Kill)"]
    MCP1["dsh_tools MCP Bridge (127.0.0.1)"]
    MCP2["dsh_subagents MCP Bridge (127.0.0.1; ordinary models only)"]
  end

  subgraph AGY["Official Local CLI"]
    AGYACP["agy acp (1 proc / session)"]
    AGYUSAGE["agy usage --json"]
  end

  subgraph CLIENT["Client Extension (src/client/index.js)"]
    DOCK["composer.dock: Status Pill (unique id)"]
    RING["input.right: Quota Ring (unique id)"]
    TURN["chat.assistant-actions: Turn Usage"]
    SET["settings.section: Minimal Config + Quota Card"]
  end

  LLM <--> ADAPTER
  LOOP <--> ADAPTER
  LOOP --> GUARD
  ADAPTER --> BSTORE --> STORE
  ADAPTER --> SESSION --> PROC <--> AGYACP
  SESSION --> PERM
  SESSION --> STATUS
  SESSION --> MCP1
  SESSION -->|"ordinary models only"| MCP2 --> SUB
  COMPACT --> ADAPTER
  QUOTA --> AGYUSAGE
  QUOTA --> BSTORE
  FETCH <--> STATUS
  FETCH <--> DIAG
  DIAG --> ADAPTER
  FETCH <--> QUOTA
  CLIENT <--> FETCH
```

### 1.2 文件职责与重构变更清单

| 模块文件 | 变更类型 | 职责摘要 |
|---|---|---|
| `src/host/index.js` | 改造 | 命名导出入口、挂载 `/quota`、`/status`、`/legacy-takeover` 与 `/diagnostics` 路由、`ctx.emit('llm/models-updated')`、串行有界 teardown |
| `src/host/adapter.js` | 改造 | `LlmAdapter` 主干、SWR 目录调度、会话进程池、两阶段游标、零副作用透明重连、拒绝 `utility()` |
| `src/host/catalog.js` | 改造 | `buildCatalogFromSession`、`resolveTargetEffort`、主力系列排序、简洁描述、SWR 缓存与 `badge` |
| `src/host/native-session.js` | 改造 | 单会话执行状态机、双段看门狗、DSH 权限预设裁决、`loadSession` 回放门禁、单真实 `billedUsage` 发射 |
| `src/host/acp-process.js` | 改造 | `agy acp` 进程封装、`connection.closed` 联动、`requestPermission.signal` 透传、休眠跳变感知、8 KiB `stderr` 环形缓冲、`forceTerminate()` |
| `src/host/binding-store.js` | 改造 | `version: 1` 宽容兼容 schema、`lastSummary`（`<= 2 KiB`）、`catalog_cache` 持久化、进程级 `storageGate` |
| `src/host/model-family-guard.js` | 瘦身 | 仅保留 `agent/pre-step` 拦截，阻断时拉回当前会话模型（不写全局默认），彻底移除微任务回滚 |
| `src/host/process-updates.js` | 改造 | 过滤 `interaction_<hex8>`、提取命令/路径/Diff/Plan、生成 `<= 2 KiB` `lastSummary`、推送运行态事件 |
| `src/host/event-mapper.js` | 改造 | 思考与正文清晰分段，不再向思考段落内插 `▸ [tool]` 碎屑 |
| `src/host/runtime-status.js` | **新增** | 会话级瞬态运行态中心，通过 `ctx.connection.fetch` 提供 `/api/antigravity-acp/status`（JSON 快照 + NDJSON 实时流） |
| `src/host/dsh-tool-bridge.js` | 改造 | 移除白名单中与 `dsh_subagents` 重叠的 `delegate_with_choice` / `list_subagent_routes`；暴露 `activeCallCount` |
| `src/host/subagent-bridge.js` | 改造 | 普通模型挂载；Orchestrator 模型不挂载（用 agy 原生 `invoke_subagent`）；暴露 `activeCallCount`；`settle()` 附带子代理结构化 `lastSummary` |
| `src/host/compact-command.js` | 改造 | 会话级 `/compact` 透传（支持可选聚焦参数），纳入看门狗保护并即时刷新状态胶囊 |
| `src/host/quota-service.js` | 改造 | 保留 SWR 配额服务；`dispose()` 改为可 `await` 等待子进程退出与写盘收敛 |
| `src/host/errors.js` | 改造 | 规范化错误码表与归因辅助函数 |
| `src/host/fork-source.js` | **新增** | `inheritedForkCount` / `forkPromptCursor` / `forkPrefixMatches`：DSH fork 继承前缀解析、prompt 游标与摘要匹配 |
| `src/host/acp-snapshots.js` | **新增** | `commandsSnapshot` / `planSnapshot`：agy `available_commands_update` 与 plan 的有界只读快照（命令 16 KiB 上限，事件 version 1） |
| `src/host/tool-activity.js` | **新增** | `ToolActivityTracker`：ACP `tool_call` / `tool_call_update` 合并、有界快照与 turn 结束收口 |
| `src/host/agy-state.js` | **新增** | `agyStateSnapshot` / `recordedAgyStateFields` / `buildRecordedStateEnvOverrides`：记录 HOME/XDG 数据目录并用于恢复 |
| `src/host/diagnostics.js` | **新增** | `DiagnosticsService`：本地 `/api/antigravity-acp/diagnostics`（列表、reconnect、recoverState、clearRecoverState、probeSessions） |
| `src/host/usage-projection.js` | 精简 | 保留 `antigravityAcpTurnUsage` 单轮明细投影；移除不再需要的 `antigravityAcpUsage` 重复投影 |
| `src/host/notice.js` | **删除** | 彻底移除 `appendPluginRecord` 私有字段 Hack 与 `antigravityAcpNotice` 投影，解除对 `@deepseek-ai/dsh-session-store` 的直接依赖 |
| `src/client/index.js` | 改造 | 删除 `registerFailedReasoning`（`conversation.chat.node`）、`usage` shadow 与 `notice` 桥；新增 dock 极简实时状态胶囊（唯一 ID） |

---

## 2. 模块一：ACP 连接、合盖/断网自愈与抗卡死

### 2.1 进程隔离与生命周期治理
- **一会话一进程**：每个活跃 DSH Session 独享一个 `AcpProcess`，绝不跨无关会话复用，确保故障完全隔离。
- **统一子代理判定**：全链路统一使用 `isSubagentSession(agent, ctx)`（综合判定 `header.origin === 'subagent'`、`header.delegationDepth > 0` 与 `subagents.rootOf(agent) !== agent`）。
- **有界空闲回收**：根会话空闲 TTL `15m`，子代理空闲 TTL `3m`，进程池上限 `maxCachedSessions = 6`（LRU 淘汰且优先淘汰空闲子代理）。

### 2.2 合盖休眠与断网自愈状态机

```mermaid
stateDiagram-v2
  [*] --> Ready: initialize + new/resume/load
  Ready --> StaleAfterSleep: Sleep/Wake clock drift (>25s)
  StaleAfterSleep --> Reconnecting: Next prompt arrives
  Ready --> WaitingFirstActivity: send session/prompt (20s TTFT)
  WaitingFirstActivity --> Streaming: First session/update (Commit Cursor)
  WaitingFirstActivity --> AutoHeal: Disconnect / RPC err / 20s timeout (0 updates)
  AutoHeal --> Reconnecting: 1st retry allowed (forceTerminate old proc)
  Reconnecting --> WaitingFirstActivity: resume/load + align model + replay prompt
  Streaming --> Streaming: session/update (refresh 120s watchdog)
  Streaming --> WatchdogPaused: pendingPermissions > 0 or MCP activeCalls > 0
  WatchdogPaused --> Streaming: All approvals & MCP calls settled
  Streaming --> Cancelling: 120s stall or user AbortSignal
  Cancelling --> ForceKill: session/cancel -> wait 2.5s unsettled
  ForceKill --> [*]: child.terminate() + bounded waitForExit + release lock
  Streaming --> Ready: prompt settled (persist lastSummary)
```

核心工程机制：
1. **双轨断连监控**：`AcpProcess` 同时监听 `child.done` 与 `@agentclientprotocol/sdk` 的 `connection.closed`，任一触发即执行断连回调与清理。
2. **休眠时钟跳变探测**：适配器挂载 `10_000ms` 的 `setInterval(...).unref()` 心跳，当 `Date.now() - prevTick > 25_000ms` 时判定系统经历过休眠唤醒，立即将所有空闲 `NativeAcpSession` 标记为 `staleAfterSleep = true`，下次使用前主动平滑关闭并走 `resume/load` 重建，彻底避开 TCP half-open 假死连接。
3. **双段看门狗与合法等待免误杀**：
   - **首包超时（`firstActivityTimeoutMs = 20_000ms`）**：覆盖 `session/prompt` 发出至首个 `session/update` 或 `requestPermission` 到达，快速识破合盖/切网/IP 漂移后的静默假死；
   - **运行期看门狗（`stallTimeoutMs = 120_000ms`，可配置）**：每次收到 `session/update`、审批结算或 MCP 桥回调均刷新 `lastActivityAt`；
   - **暂停保护**：只要 `pendingPermissions > 0`（等待用户点击审批）或任一 MCP 桥 `activeCallCount > 0`（如 `dsh_tools` 165s 软超时内或 `dsh_subagents` 执行中），**暂停看门狗超时触发**，杜绝误杀合法长任务。
4. **零副作用最多 1 次透明自愈**：复用进程在尚未收到任何 `session/update` 且未产生工具/审批副作用（`receivedAnyActivity === false`）前发生断连、非鉴权 RPC 错误或首包 20s 超时时，自动销毁旧进程 → 启动新 `agy acp` → `resume/load` 恢复 → 对齐模型/档位 → 透明重发该次 prompt（单次请求严格限 1 次）。
5. **有界强杀升级与热重载零死锁**：
   - 取消或停滞超时：发 `session/cancel` → 最多等待 `2_500ms`；
   - 仍未 settle：执行 `proc.forceTerminate()`——跳过 `stdin.end()` 常规等待，直接 `connection.close()` + `child.terminate()`（`graceMs = 2_000ms`），随后 `await child.waitForExit(AbortSignal.timeout(5_000))`；
   - `discover()` 探针、`quotaService`、`RuntimeStatusService` 全部挂入插件生命周期 `AbortController` 与 `dispose()` 串行汇合，确保在 `BindingStore.close()` 前全部有界收敛，热重载零 `already-open` 故障。

### 2.3 `stderr` 环形缓冲与错误归因
将 `child.stderr` 接入 **8 KiB 有界环形尾缓冲（`stderrTail`）**，与 ACP RPC 错误码协同归类：

| 错误码 | 判定依据 | 用户提示要点 |
|---|---|---|
| `ACP_AUTH_REQUIRED` | RPC `-32000` 或 `authentication required` | 请在终端使用官方 `agy` 完成登录后重试。 |
| `ACP_NETWORK_OR_PROXY` | `stderrTail` 或异常含 HTTP 400、地区/IP 漂移、`ECONNRESET`/`ETIMEDOUT`/代理特征 | 网络、IP 或代理异常，请检查网络/TUN 节点或开启「清理代理环境变量」。 |
| `ACP_STALL_TIMEOUT` | 双段看门狗触发强杀 | `agy` 无响应超时，已安全终止并释放会话锁，可直接重试。 |
| `ACP_SESSION_NOT_FOUND` | `resume`/`load` 明确返回上游会话不存在（严禁将普通断连归入此类） | 上游 `agy` 会话已过期；保留上次执行摘要，可新开会话带摘要续聊。 |
| `ACP_UTILITY_DISABLED` | 非对话 `purpose` 或缺失 `sessionId` | Antigravity ACP 仅服务主对话与子代理，不承接宿主后台杂项调用。 |

---

## 3. 模块二：非阻塞 SWR 模型目录与克制展示

### 3.1 SWR 零阻塞目录流转
1. **三级来源**：内存 `this.catalog` → 磁盘 `BindingStore`（`modelContextDomain.table('catalog_cache')`，key `'latest'`）→ 存活会话 `configOptions` → 一次性探针（硬绑 `AbortSignal.timeout(15_000)` + 强杀，且纳入 `dispose()` 跟踪）。
2. **`listModels(provider)` 执行路径**：
   - 启动时同步加载磁盘 `lastGoodCatalog` 至内存；
   - **命中新鲜缓存（TTL 10min）或有活跃会话**：0ms 直接返回（无降级角标）；
   - **命中陈旧缓存**：0ms 立即返回缓存目录（附 `badge: { text: { en: 'Cached', zh: '缓存' }, tone: 'warning' }`），同时后台单飞刷新；成功后更新内存/磁盘缓存、清除角标，并调用 **`ctx.emit('llm/models-updated', PROVIDER)`** 静默刷新已打开的模型菜单；
   - **首次全新冷启动无任何缓存**：前台最多等待 **`2_500ms`**，超时立刻放行（绝不拖慢 `models.catalog()` 中其他 provider），后台探针继续跑满 15s 并在成功后发 `ctx.emit('llm/models-updated', PROVIDER)`。
3. **残缺目录自愈**：运行中发现请求模型缺失于当前进程 `configOptions` 时，允许触发最多 1 次退位重连（`60s` 冷却防风暴）。

### 3.2 克制优雅的模型展示规范
- **零客户端槽位抢占**：只通过 `LlmModelInfo.badge` 传递状态角标，绝不碰 `conversation.input.model.label`。
- **单模型至多 1 个短角标**：正常态留白，降级态显示 `Cached / 缓存`，绝不把高频波动指标放入目录角标。
- **折叠聚合与简洁命名**：按 base model 聚合 `-low/-medium/-high/-xhigh` 至原生 `reasoning.efforts` 并通过 `defaultEffort` 物化默认值（Orchestrator 等无思考模型省略 `reasoning`）；按主力系列稳定排序（Gemini → Claude → Orchestrator → 其他），将 `description` 精简为简洁标签（如 `ACP · Native tools`）；绝不堆砌每模型开关或菜单子页。

---

## 4. 模块三：去指纹存储、两阶段游标与安全恢复

### 4.1 兼容 Schema 设计（`binding-store.js`）
`bindingDomain` 保持 `version: 1` 与默认 `single` 布局，100% 兼容 `v0.1.0` 已有数据文件；通过 Zod 字段级宽容校验代替在 `single`/SQLite 下无效的 `backup-and-skip`：

```js
const bindingSchema = z.object({
  agySessionId: z.string().min(1),
  cwd: z.string().min(1),
  forwardedUserCount: z.number().int().nonnegative(),
  lastForwardedMessageId: z.string().min(1).optional().catch(undefined),
  lastUserSignature: z.string().optional().catch(undefined), // 仅向后兼容旧数据，不再校验
  lastAgyModel: z.string().min(1).optional().catch(undefined),
  lastReasoningEffort: z.string().min(1).optional().catch(undefined),
  lastSummary: z.string().max(2048).optional().catch(undefined),
  updatedAt: z.number().int().nonnegative().optional().catch(undefined),
})
```

### 4.2 消息边界定位（`resolvePendingMessages`）与两阶段游标提交
1. **无指纹边界定位**：
   - 优先按 `binding.lastForwardedMessageId` 在 `options.messages` 中精确定位索引 `idx`，仅向后提取新出现的 prompt 消息及其伴随上下文（跳过上一轮尾随 `runtime-context`）；
   - 若因宿主独立 `summarizationProvider` 压缩导致找不到该 `id`：检测 `source.kind === 'compaction-checkpoint'`，定位最后一个 checkpoint 索引 `cpIdx` 并仅取其后新增消息（不误报 `ACP_HISTORY_DIVERGED`）；
   - 若为无 `lastForwardedMessageId` 的旧绑定记录，回退至 `forwardedUserCount` 计数切片；
   - 彻底移除 `messageSignature` 哈希校验，免疫图片 `offloaded: true` 与重启重序列化。
2. **两阶段游标提交**：
   - `session/new` 成功时可落盘初始 `agySessionId`（**不推进游标**）；
   - 仅当 `session.prompt()` 收到**首个有效 `session/update`** 或 **正常完成**时，才提交更新 `lastForwardedMessageId`、`forwardedUserCount`、`lastAgyModel` 与 `lastReasoningEffort`；
   - 零活动失败时游标纹丝不动，用户或自动自愈重试绝不再撞上 `ACP_DUPLICATE_PROMPT`。

### 4.3 两级恢复与 `loadSession` 回放门禁
- 恢复已有 `binding.agySessionId` 时，依次尝试 `proc.resumeSession(...)` →（非鉴权失败且 `proc.supportsLoadSession === true` 时）`proc.loadSession(...)`。
- 调用 `loadSession` 期间开启 **`this.replaying = true` 门禁**：仅放行 `config_option_update`，丢弃所有历史回放的 `tool_call` / `usage_update` / 文本块，防止污染实时状态胶囊与 `lastUsage`。
- **失败保护**：瞬态故障保留原 `agySessionId`；确认 `ACP_SESSION_NOT_FOUND` 时保留 `lastSummary` 并在错误提示中内联摘要引导用户新开会话续聊。

---

## 5. 模块四：同家族热切、极薄守卫与单一 Subagent 路由

1. **同家族自由热切**：会话仅锚定 `provider === 'antigravity-acp'`，完全剥离 `model` 与 `thought_level`；每次 `prompt()` 前及重连后均执行两步 `applySelection(options.model, options.reasoningEffort)` 并同步落盘。
2. **极薄 `ModelFamilyGuard`**：删除 `session/event` 监听、微任务回滚、`saveSelection()` 与 `notice.js`；仅保留 `ctx.on('agent/pre-step', ...)`：
   - 锚定依据：`store.hasSnapshot(session.id)` 或 `session.requestHeader()?.config?.provider`；
   - 命中跨家族切换时：调用单会话 `agent.model.select(lastValid)` 拉回 UI 选择（不修改全局默认），抛出清晰 `LlmError('ACP_MODEL_FAMILY_LOCKED')`（按根会话与子代理区分提示文案）。
3. **单一无冲突 Subagent 通道**：
   - 普通模型挂载 `dsh_subagents`（支持按次指定任意 `antigravity-acp/<model>` + `reasoningEffort` 或其他 DSH 模型）；选中 Orchestrator 模型时不挂载该桥，委派走 agy 原生 `invoke_subagent`；`subagentBridgeRequested` 记录当前会话模式，模型在 Orchestrator ↔ 普通之间切换时会重开同一 agy 会话以更新 MCP 桥；
   - 从 `dsh-tool-bridge.js` 白名单移除重叠的 `list_subagent_routes` 与 `delegate_with_choice`，消除双套 MCP 委派指令打架；`list_agents` / `send_message` / `wait_agent`、`enter_worktree` / `exit_worktree` 也在 `PERMANENT_BLOCKLIST`（避免与 DSH 子代理通道重叠，或切换工作区造成 `ACP_WORKSPACE_CHANGED` 锁死）；
   - `SubagentBridge.settle()` 自动读取 `store.snapshotBinding(record.childId)?.lastSummary` 作为 `executionSummary` 字段随结果返回。
   - **不接 DSH Agent Teams 任务板**：`dsh-tools` 的 `TOOL_GROUP_MATCHERS` 不含 `team_task_*`，`subagent` / `subagent_fork` 仍在 `PERMANENT_BLOCKLIST`；ACP 会话的「开启智能体团队协作」只写 `team/mode`，agy 主代理拿不到团队任务工具。会话内编排走 agy 自带的 Orchestrator 模型（planner + executor）与 agy 原生子代理；跨家族委派走 `dsh_subagents`。
4. **拒绝后台 `utility()`**：凡 `options.purpose !== undefined || options.sessionId === undefined` 一律以 `ACP_UTILITY_DISABLED` 快速拒绝，零一次性空会话与裸模型代理行为。

---

## 6. 模块五：DSH 风格权限预设与审批裁决

### 6.1 确定性裁决矩阵（`NativeAcpSession.onPermission(request, rpcSignal)`）

先读取可选宿主预设 `preset = ctx.get?.('permissionPresets')?.current?.(agent.session)` 与公开审批策略 `policy = ctx.approval?.overrideOf?.(agent.session) ?? ctx.approval?.config?.policy ?? 'ask'`，按如下严格优先级裁决：

| 优先级 | 判定条件 | 动作 | 设计说明 |
|---|---|---|---|
| **1** | 命中 `interaction_<hex8>` 占位调用 | 返回 `cancelled` | 静默过滤，不弹窗、不记 `permissionDenied` |
| **2** | `preset === 'danger-full-access'` | 自动返回 `allow_once` | 满足无审批零弹窗体验，与 DSH 全权限预设完全对齐（用户将 DSH 默认预设设为 `danger-full-access` 即可全程免审批） |
| **3** | `preset === 'read-only'` | `kind` 严格属于 `read` / `search` → `allow_once`；其余（含空/未知 `kind`）→ **`reject_once`** | 严守只读边界，防止写/命令操作越权 |
| **4** | `preset === 'workspace-write'` / `'auto'` / `'custom'` / 无预设 | 若 `policy === 'never'` → **`reject_once`**；否则调 `ctx.approval.request(...)`（携带合并信号 `AbortSignal.any([promptSignal, rpcSignal])` 与含命令/路径摘要的 `reason`），仅 `outcome === 'allowed-once'` 返回 `allow_once` | 严格遵守 DSH `never -> rejected` fail-closed 语义；不绕过 `auto-review`；支持 `$/cancel_request` 即时撤回审批弹窗 |

### 6.2 会话内 `/permission` 生效与配置精简（v0.4.0-rc.1.1 现状）
- **移除插件侧 `autoApproveTools` 开关**，保留 3 项配置开关：`sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`（默认开启；Schemastery 解析时自动忽略旧配置残留的 `autoApproveTools` 字段）。
- 默认开启 `dangerouslySkipPermissions` 时向 `agy acp` 传递 `--dangerously-skip-permissions`，并在状态胶囊与诊断面板标记「免审批」；**当会话显式切换到受限的 DSH `/permission` 预设（如 `read-only`、`workspace-write`、`auto`、`custom`）或 `approvalPolicy === 'never'` 时，`#effectiveSessionConfig` 自动剥离 `--dangerously-skip-permissions` 并平滑重建会话，交由 `onPermission` 裁决与 `plugin:antigravity-acp/permission` 审计兜底**。关闭该设置后始终经 `onPermission` 裁决。
- `onPermission` 的对外结果仍只映射 `allow_once` / `reject_once`；仅当显式 `danger-full-access` 且 agy 只提供 `allow_always`（无 `allow_once`）时采用后者，不用于普通 `/permission` 询问。每次决策经 `onPermissionDecision` 写 `plugin:antigravity-acp/permission` 并累计到诊断区。

---

## 7. 模块六：可观测性、上下文占用、压缩与零侵入 Client UI

### 7.1 轨迹降噪与结构化 `lastSummary`
- 过滤 `interaction_<hex8>` 占位调用；
- `EventMapper` 保证纯思考（`agent_thought_chunk`）与正文（`agent_message_chunk`）分段清晰，不再向思考段落内插 `▸ [tool]` 碎屑；
- `ProcessTracker` 结构化采集工具名、`kind`、`title`、关键 `rawInput`（命令/路径/检索词）、`diff` 路径、`rawOutput.exit_code`、耗时与 `plan` 进度，并在每轮结束沉淀 `<= 2 KiB` 的精炼 `lastSummary` 写入 `BindingStore`。

### 7.2 真实计费与上下文占用解耦 + `RuntimeStatusService`
- **`stream()` 只发真实 `billedUsage`**：彻底停发第二个合成 `contextUsage` chunk，使 DSH 原生 `tokenUsage` 投影与原生 `usage` 胶囊天然呈现准确的累计用量与缓存命中率，**彻底消除 Client 侧 `usage` shadow 的存在前提**。
- **`RuntimeStatusService`（`/api/antigravity-acp/status`）**：经 `ctx.connection.fetch.register` 注册（Web + Electron IPC 双端通用、自带 owner 鉴权）：
  - `GET /api/antigravity-acp/status?sessionId=<id>`：返回当前会话运行态 JSON 快照；
  - `GET /api/antigravity-acp/status?sessionId=<id>&stream=1`：返回 `application/x-ndjson` 实时流，推送 `{ phase, activeTool, elapsedMs, contextUsed, contextSize, catalogStale, lastErrorCode, updatedAt }`；客户端断开即中止释放，空闲零连接。
- **`/compact` 透传增强**：保留会话级 `/compact`（支持可选聚焦参数 `/compact [focus]`），接入看门狗与强杀保护；压缩结束后立刻推送最新 `after.used / after.size` 至 `RuntimeStatusService`，状态胶囊 **0 延迟刷新**上下文占用。

### 7.3 零侵入 Client 侧槽位清单

| 槽位 | `v0.1.0` | `v0.2` 最终状态 | 唯一 ID |
|---|---|---|---|
| `conversation.chat.node` | 注册了 `FAILED_REASONING_KIND` | **移除** | — |
| `conversation.composer.dock` (`id: 'usage'`) | Shadow 原生 `usage` | **移除**（由原生 `usage` 直接显示真实计费与缓存命中） | — |
| `conversation.composer.dock` (`antigravity-acp-notice`) | 消费 `notice` 投影 | **移除** | — |
| `conversation.composer.dock` | 无 | **新增极简状态胶囊**（运行态动作 + 耗时 + 实时 `used/size` + 缓存/异常状态） | `antigravity-acp-status` |
| `conversation.input.right` | 配额圆环 | **保留**（SWR `agy usage --json`） | `antigravity-acp-quota` |
| `conversation.chat.assistant-actions` | 单轮真实用量 Popover | **保留**（读取 `antigravityAcpTurnUsage`） | `antigravity-acp-turn-usage` |
| `settings.section` | 插件设置页与配额卡片 | **保留并精简**（3 项配置：`sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`（默认开）；另有旧会话接管区与「Antigravity 会话诊断」区） | `antigravity-acp` |
| `conversation.chat.node` | — | **v0.3 新增自有只读节点**（不 shadow 原生 key） | `antigravity-tool-activity`、`antigravity-plan`、`antigravity-commands` |
| `shell.overlay` | — | **v0.3 新增**旧会话接管一次性确认弹窗 | `antigravity-acp-legacy-takeover-confirm` |

---

## 8. 确定性边界行为矩阵

| 场景 | `v0.2` 确定行为 |
|---|---|
| `agy` 挂起或离线时打开模型菜单 | 命中 `lastGoodCatalog` 0ms 返回并带 `Cached` 角标；后台 15s 超时强杀；无缓存冷启动最多前台等 2.5s 即放行其他 provider |
| Mac 合盖休眠唤醒 / 切网 / IP 漂移后发消息 | 时钟跳变探测将空闲会话标为 `staleAfterSleep` 并平滑重建；若未命中跳变，首包 20s 零活动触发最多 1 次透明重建重发 |
| 发送失败（网络/超时）后用户手动重试 | 游标采用两阶段提交（零活动未推进），重试正常发送，绝不触发 `ACP_DUPLICATE_PROMPT` 锁死 |
| 等待人工审批 3 分钟或 `dsh_tools` 执行 150s | 看门狗感知 `pendingPermissions > 0` / `activeCallCount > 0` 自动暂停，绝不误杀 |
| `agy` 真卡死超 120s 或用户点停止 | `session/cancel` → 等 2.5s → `forceTerminate()` + 5s 有界 `waitForExit`，必定释放会话锁，DSH 无需重启 |
| Cordis 热重载 / 禁用插件 | 统一中止探针、看门狗、配额子进程、活跃会话与状态流，全部有界收敛后再关闭 `BindingStore`，零 `already-open` |
| 图片 `offloaded: true` / 重启 / 独立压缩 | 按 `lastForwardedMessageId` 定位；遇 `compaction-checkpoint` 仅取其后新消息；无内容哈希误报 |
| `resumeSession` 失败 | 非鉴权瞬态错且支持 `loadSession` 时降级加载（开启 `replaying` 门禁）；瞬态失败保留原 `agySessionId`；确认不存在时附 `lastSummary` 提示新建 |
| 同家族切模或切 `thought_level` | 随时原地热切；重连后自动通过 `setConfigOption` 对齐 |
| 已锚定会话尝试跨家族切换 | `agent/pre-step` 拦截，单会话拉回合法模型（不改全局默认）并抛清晰 `LlmError` |
| 会话内 `/permission` 切换权限预设 | 默认 dangerous 模式下切到受限预设时，自动撤销 `--dangerously-skip-permissions` 并重建同一 agy 会话（binding 不变）；其后预设间切换 0 重启：`danger-full-access` 自动放行、`read-only` 仅放行 `read/search`、`workspace-write`/`auto` 严格按策略裁决且支持 `$/cancel_request` 撤回 |
| 执行 `/compact [focus]` | 透传 `agy` 原生压缩（受看门狗保护），完成后状态胶囊 0 延迟更新 `used/size` |
| 主会话委派不同 `antigravity-acp/*` 子代理（普通模型） | 单一 `dsh_subagents` 通道可用，独立绑定、3m 短 TTL，结算附带 `lastSummary` |
| 选择 Orchestrator 模型 | 不挂 `dsh_subagents` MCP 桥，委派走 agy 原生 `invoke_subagent`（原生子代理不继承 DSH MCP 工具，无 Timeline/RenderUI）；切回普通模型时关闭并用同一 `agySessionId` 重开 ACP 进程以重挂桥 |
| 运行中调用诊断 `reconnect` | 默认返回 `409 ACP_TURN_IN_PROGRESS`；`force: true` 才强制关闭实时进程并保留 binding |
| HOME / XDG 数据目录变化后恢复 | binding 记录 `agyHome` / `agyXdgDataHome` / `agyXdgConfigHome`；诊断 `recoverState` 置 `useRecordedAgyHome: true`（跨重连持久生效），`clearRecoverState` 撤销；只影响该会话的 spawn env |
| 宿主触发后台 `purpose`（标题/压缩/自动审阅） | 快速返回 `ACP_UTILITY_DISABLED`，零一次性空 `agy` 进程 |

---

## 9. v0.3：ACP 工具活动只读可见性

v0.2 的 `EventMapper` 只输出 reasoning/text；ACP `tool_call` / `tool_call_update` 只进 `ProcessTracker`（状态胶囊与 `lastSummary`）。v0.3 在不改执行面的前提下补一条只读过程记录：

- **Host**：`src/host/tool-activity.js` 的 `ToolActivityTracker` 按 `toolCallId` 合并 ACP 部分更新，产出**完整展示快照**（`v`、`toolCallId`、`name`/`kind`/`title`/`status`、`inputSummary`、`outputSummary`、`content`、`locations`、`exitCode`、`error`、`startedAt`/`updatedAt`/`durationMs`、派生 `ended`）。仅在快照变化时，`adapter` 用 `appendPluginRecord(agent.session, TOOL_ACTIVITY_EVENT, snapshot)` 落盘；`try/catch` 包住，失败不影响 prompt。
- **事件**：`plugin:antigravity-acp/tool-activity`，自动带 `ignorable:true`、非 surface（`deriveEventMessage === null`）。**不能**改回普通 `session.append` 写未知 type：rc.4 的 `validateStoredEvents` 会在读回时拒绝该会话。
- **生命周期**：`NativeAcpSession.prompt` / `compact` 的 `finally` 对所有未到 `completed` / `failed` 的 tool call 补 `ended:true`（不改 `status`，不伪造 `cancelled`）；`finishTurn` 后清空 in-memory tracker。
- **状态**：Client 按 ACP v1 四态 `pending` / `in_progress` / `completed` / `failed` 显示；缺失或未知显示「未知」；`ended:true` 显示「已中断」；不向 ACP 回写状态。
- **Client**：`src/client/index.js` 的 `toolActivityDefinition` 使用 kind `antigravity-tool-activity`，以 `conversation.chat.node` **新 key** + `ctx.effect` 注册只读 renderer。`match` 对每条快照事件都返回 `{ id: toolCallId, role: 'start' }`（每条都是完整快照，后到 start 按 DSH 规则仍走 update）。不注册、不覆盖原生 `tool-call` key。
- **边界**：不进 `deriveMessages()`、不发给 agy、不花 token；不加 `agent/pre-step` 守卫、不动 `activePrompts` / watchdog / 审批；单事件 ≤4 KiB（content ≤2 KiB/8 项，locations ≤5）。
- **依赖**：`@deepseek-ai/dsh-session-store` 同时声明为 `peerDependencies`（运行期与宿主共享实例，`appendPluginRecord` 需要同模块实例）与 `devDependencies`（测试）。
- **测试**：`tests/tool-activity.test.js` 覆盖合并、截断、`ended` 补写、rc.4 真 `Session` 的 `appendPluginRecord` 与 `NativeAcpSession` 回调。

### 9.1 DSH 回退：提示不支持，不锁死 ACP 会话

- **背景**：`dsh-rewind-plugin@0.28.1` 追加 `user/message`（`source.kind === 'dsh-rewind'`, `surfaceOp.replace`）遮蔽 DSH surface；它改不了 agy 的上下文。ACP v1 没有 `session/rewind`；agy 的 `session/fork` 会丢父会话 prompt cache，因此不自动 fork。
- **处理**：`adapter.stream()` 先正常 `resolvePendingMessages`；仅当 `diverged` 且 `hasDshRewindMarker(options.messages)` 时，用 `rebaseBindingAfterRewind` 把 `forwardedUserCount` 重锚为回退标记前 `isPromptMessage` 的数量，`lastForwardedMessageId` 设为其中最后一个 prompt id（无则删掉），再重新 resolve；成功则继续使用**同一个** `agySessionId`（不新建、不 fork），`pending` 里的新区块只取 `pendingPrompts` 发给 agy，回退标记不会发给 agy。
- **幂等**：仅 `diverged` 时重锚；写入游标后（`forwardedUserCount` + `lastForwardedMessageId` 更新）下一轮直接按 `message-id` 匹配，不会再次重锚。没有 rewind 标记的 `diverged` 仍抛 `ACP_HISTORY_DIVERGED`。
- **提示**：重锚成功时 `RuntimeStatusService.update(sessionId, { rewindNotice: true })`，快照多一个 `rewindNotice`；Client 在 composer 状态胶囊显示「Antigravity ACP 模式不支持回退」，tooltip 说明「DSH 回退仅隐藏对话显示，Antigravity 的上下文没有被回退」。下一个普通轮次置回 false。
- **代价**：DSH 显示已回退，但 agy 上下文保留回退前全部内容（可能引用被隐藏内容）——这是有意的「提醒继续」，不是真正的上下文回退。

---

## 10. 首次确认后接管其他 Antigravity ACP 插件旧会话（v0.3）

**目标**：用户从 `@zaimokuza/dsh-acp-adapter` 等旧 Antigravity ACP 插件迁来时，旧 DSH 会话（provider `acp-antigravity-acp`）无需新建即可继续使用原 agy 会话。

- **读取旧绑定**：`src/host/legacy-takeover.js` 的 `LegacyTakeoverService` 只读打开旧插件 sidecar：`dshHomePath('dsh-acp')/sidecar.sqlite` 的 `bindings` 表（`dsh_session_id`, `time`, `acp_provider_id`, `acp_session_id`, `payload`）；不写、不删旧库。过滤 `acp_provider_id` 或 `payload.provider` 含 `antigravity` 且 `payload.agentSessionId`、`canonicalCwd` 齐全的行。
- **首次确认（用户有感知）**：`GET /api/antigravity-acp/legacy-takeover` **只读**返回候选；Client 通过 `shell.overlay` 的 `LegacyTakeoverConfirm` 在存在 pending（未接管且未绑定）时弹一次确认框：写明数量/标题、说明会继续原 agy 会话并切换到新的 Antigravity ACP。用户点「确认接管」→ `POST {}` → `autoAdopt()`；「暂不」只关闭当前弹窗，不写 binding。**默认即首次弹窗，无设置开关、无逐条选择**。
- **确认后才接管**：`autoAdopt()` 遍历候选，未绑定的写入我们的 BindingStore：`agySessionId = payload.agentSessionId`、`cwd = canonicalCwd`、`forwardedUserCount = 0`、`legacyTakeover = { promptOrdinal: committedPromptOrdinal, fromProvider, at }`，并尝试 `agent.model.select({ provider: 'antigravity-acp', model: <原模型>, reasoningEffort? })`；原模型不在我们目录或 session 不可唤醒时失败不中断。重复调用幂等（已接管跳过）；成功后 pending 归零，后续不再弹窗（已切换好，无需再感知）。
- **首次 stream 转游标**：`adoptLegacyTakeoverBinding(messages, binding, isPromptMessage)` 用 `promptOrdinal` 找到应视为已发送的最后一个 prompt：`forwardedUserCount = ordinal`（若 ordinal 不在 `0..prompts.length-1` 则回退 `prompts.length-1`），`lastForwardedMessageId = prompts[ordinal-1].id`（无则删除），随后删除 `legacyTakeover`。新 prompt 才作为 pending 发给同一个 `agySessionId`（继续 resume 原 agy 会话，不 fork、不新建）。
- **设置页**：`LegacyTakeoverSection` 只做只读状态：「N 个待确认 / 已接管 N 个 / 无」；**没有开关，没有候选操作按钮**。旧插件数据仍原样保留。
- **边界**：只在 localhost 启用；无旧 sidecar 时 `available:false` 无副作用；模型切换失败时不改全局默认；如果用户想手选，只需在会话模型菜单选 `antigravity-acp`。`legacyTakeover` 是 `bindingSchema` 的可选字段（version 1 不变）。
- **验证**：`tests/legacy-takeover.test.js`：读候选、GET 只读、takeOver 建 binding 并切模型、旧库不变、非 Antigravity 行不接管、autoAdopt 幂等/全量、local 403；`tests/binding-and-recovery.test.js`：带 `legacyTakeover` 的 binding 首次 stream 只发新 prompt 且 resume 原 agy session、游标变成 `forwardedUserCount=3`/`lastForwardedMessageId=u3`。`tests/client-cleanup.test.js` 断言 `shell.overlay` 确认框已注册。Node 22/24/26 `npm run check` 79/79。


---

## 12. reasoning 档位失配（UNSUPPORTED_REASONING_EFFORT）与自动降级（v0.3）

### 12.1 现象、根因与「吞消息」

旧 ACP 插件偶发 `provider "acp-antigravity-acp" model "gemini-4-hydrogen" does not support reasoning effort "medium"`（`UNSUPPORTED_REASONING_EFFORT`），其他会话仍正常。问题会话 `session-ebe7153c-799b-4bc8-baa4-d5b97f0c7d55` 的事件证据：

- seq 725 用户消息「感觉还是在罗列…」只出现在 `agent/inbox/spliced` 的 inserted；727 被 claim（removedCount 1）；728 `step/start`；729 `step/end`；730 `turn/end` reason error。**没有 `user/message` surface 事件**，消息 id 在整份会话里只出现这一次 → 被吞了。
- turn 75/76 的「继续」「可读性还是差…」同样被吞；seq 743 重发同文才在 747 成为 `user/message` 并完成。
- `model/selection` 长期带 `reasoningEffort: medium`；agy 1.6.0 实测 `gemini-4-hydrogen` 的 `thought_level` 有 low/medium/high/xhigh。所以不是模型真不支持，而是旧插件 `resolveModel` 的目录/缓存和已选档位脱节。

机制：DSH core `LlmRuntime.prepareCall()` → `adapter.prepareCall()` → `normalizeModelInfo()` → `resolveCallWithInfo()` 用 adapter 返回的 `reasoning.efforts` 严格校验，不匹配（或 reasoning 缺省）就在 adapter `stream()` 之前抛 `UNSUPPORTED_REASONING_EFFORT`。agent-loop 在 `preStep` claim 完消息、`prepareRequest` 之前已 append `step/start`，而 inbox projection 在 `step/start` 结算 claim（`claim.pending=[]`）；出错后 `inbox.returnClaims()` 已无事可做 → 用户消息从 transcript 消失。旧插件的「重新检查」只是把目录刷回来，不解决同款风险；用户明确拒绝「重新检查」作为答案。

### 12.2 我们的修复（已实现）

1. **dispatch 宽容、picker 精确**：`resolveModel()`（模型选择器、`sessionController.selectModel` 的 `resolveCallConfig`）保持逐模型精确 efforts。`adapter.prepareCall` 返回的 model 用 `withDispatchCompatibleReasoning` 扩成真实集合 ∪ `low/medium/high/xhigh/max/minimal/off`；无 reasoning 的模型也给该 union 且不设 `defaultEffort`（避免凭空默认档位）。这样 Session 里旧 effort、冷启动空目录、过期缓存都不会再让 DSH 预检提前抛错。
2. **真正下发前降级**：`NativeAcpSession.applySelection(model, effort)` 切模型后用该 agy 会话最新的 `thought_level` 选项走 `resolveTargetEffort`；新增 `max→xhigh→high→…`、`minimal/off→low→…` 映射；未知档位优先保留 `currentValue`。不会把不支持的档位送进 agy。
3. **接管仍降级**：`legacy-takeover` 复制旧 `reasoningEffort` 前按目标模型当前目录校验/降级，无档位就省略；运行时 `applySelection` 二次兜底。
4. **移除手动 recheck**：上一轮加入的设置页「重新检查 ACP」按钮、`/api/antigravity-acp/recheck` 路由和 `adapter.recheckCatalog()` 已删除——不只是提供一个按钮。

### 12.3 验证

- 新增 `tests/reasoning-effort-compat.test.js`：用安装版 rc.4 的 `LlmRuntime` 复现「严格 metadata → `resolveCallWithInfo` 抛 `UNSUPPORTED_REASONING_EFFORT`」；断言 `adapter.prepareCall` 的宽容集合让 `medium/xhigh/max/off`（以及目录外模型）通过 `runtime.prepareCall`；`resolveModel` 仍只有 low/high；`withDispatchCompatibleReasoning` 去重并保留 defaultEffort；`resolveTargetEffort` 的 max/minimal/off 映射。
- `tests/legacy-takeover.test.js` 保留降级测试（xhigh→high、medium 保留、无档位省略）。
- Node 22/24/26 `npm run check`、`git diff --check`（结果见交付说明）；真机 DSH agent-loop 未跑，避免动用户会话。

---

## 13. v0.3.0-rc.4.1 增补：session/fork、原生命令/计划快照、免审批与无指纹恢复

### 13.1 session/fork

- `AcpProcess.supportsSessionFork` 读 `initialize.agentCapabilities.sessionCapabilities.fork`（agy 1.6.1 已公布）；`AcpProcess.forkSession()` 发 `session/fork`，返回新的 `sessionId` + configOptions。
- `fork-source.js`：`inheritedForkCount(session)`（`header.isSeeded && inheritedEventCount > 0`）、`forkPromptCursor(events)`（继承 prefix 内的 prompt 计数 + lastPromptId）、`forkEventDigest` / `forkPrefixMatches`（比对最后 1–2 个继承事件）。
- `adapter.#resolveForkSource()`：有 `header.parentSession`（侧聊）直接查 binding；普通 fork 用 `sessionQuery.readEvent` 对 `store.listBindings()` 的候选逐个比对继承 prefix 摘要。命中后构造临时 cursor binding，`acquireSession({ forkFromSessionId })` → `NativeAcpSession.start` 调 `session/fork` → 写真实 `agySessionId`、`forkedFrom`，随后只转发新 prompt。无匹配抛 `ACP_FORK_SOURCE_NOT_FOUND`。
- 新 binding 字段 `forkedFrom` 为可选 schema 字段（version 仍 1）。
- 多候选同时匹配时按 `latest → exact forwardedUserCount → 根 binding 优于 forkedFrom → updatedAt 较早` 排序；`#forkCutsAtLatestBoundary` 优先 live session 的 `readEvents(inheritedCount)` 尾部，其次 `sessionQuery.readEvent` 的 `after: 64` 增量窗口，最后 `readSession` 兜底；读取失败或无法证明没有后续轮次时 fail-closed（按不满足最新切点处理）。
- agy 1.6.1 不发送 `cursor_update`，`session/fork` 没有历史 cursor：`#forkCutsAtLatestBoundary` 读父会话事件，若继承 prefix 之后还有 `user/message` / `assistant/message` 则抛 `ACP_FORK_POINT_UNSUPPORTED`，只允许从最新状态 fork。

### 13.2 原生命令与计划只读快照

- `acp-snapshots.js`：`commandsSnapshot()` 规范化 `availableCommands`（name/description/input hint，去重、最多 200 条）；`planSnapshot()` 处理 `plan.entries` 与 `plan_update` 的 items/markdown。
- `NativeAcpSession.handleUpdate` 在收到 `available_commands_update` 时 `#observeCommands`（含 `session` 尚未构造时 `NativeAcpSession.start` 的 early buffer），收到 plan 更新时 `#observePlan`（`replaying` 时跳过）；都按快照去重后回调。
- Adapter 用 `#pluginRecordSink` 写 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan`（仅日志，不进 surface）；Client 注册 `antigravity-commands` / `antigravity-plan` 两个自有只读 conversation node，与 `antigravity-tool-activity` 一样不 shadow 原生 key。
- 现有 `ProcessTracker.planSummary` 仍写入 `lastSummary`；原生命令目录只读，不拦截 DSH 同名命令。
- 边界：`commandsSnapshot` 除 `MAX_COMMANDS=200` 外还执行 16 KiB 总字节预算（超限置 `truncated: true`）；Adapter 对命令快照按 session 去重，跨进程重连不重复写。Plan 快照在每轮开始清空 `activePlanId`，本轮首次 plan 生成 `planId`，`plan_removed` 带同一 `planId` 并置 `kind: 'removed'`；Client 按 planId 渲染/折叠。

### 13.3 免审批与无启动指纹

- `Config.dangerouslySkipPermissions`（默认 true）→ `acpArguments` 追加 `--dangerously-skip-permissions`；`RESTART_CONFIG_KEYS` 包含它，改值只重启进程，binding 保留。显式 false 时不传参数。
- 当会话显式选择受限的 DSH `/permission` 预设（非 `danger-full-access`）或 `approvalPolicy === 'never'` 时，`adapter.#effectiveSessionConfig` 自动关闭该会话的 `--dangerously-skip-permissions` 并平滑重建进程，避免静默绕过 DSH 只读/审批边界。
- 没有任何 launch/env 指纹比较；`syncConfig` 不删 binding；`resumeSession` 失败按既有 `loadSession` 回退与 `lastSummary` 提示。
- 旧插件 `launchFingerprint` 只在其 sidecar；`legacy-takeover` 不比较它。

### 13.4 验证

- 新增 `tests/session-fork.test.js`、`tests/commands-plan.test.js`、`tests/fingerprint-resume.test.js`、`tests/optimizations-audit.test.js`；
- 新增 opt-in 真实 E2E 脚本 `scripts/e2e-live.mjs`（需显式设置 `AGY_LIVE_E2E=1` 执行，不进默认 CI）。
- 当前 `npm run check`（含 `node scripts/check.mjs && npm test`）：117/117 通过；GitHub Actions Node 22 / 24 均通过（2026-12-24 的状态，对应提交 `ed0862e` / `ee630b0`）。

### 13.5 诊断/恢复、并发保护与可观测性增强

- `agy-state.js`：`agyStateSnapshot()` / `recordedAgyStateFields()` 记录 `HOME`、`XDG_DATA_HOME`、`XDG_CONFIG_HOME`；新会话、fork 子会话与旧会话接管均记录 `agyHome`（fork 继承父 binding 的 `agyHome`）。
- `DiagnosticsService`（`src/host/diagnostics.js`）：`DIAGNOSTICS_ROUTE` 本地 GET 列表 / POST `reconnect`（运行中默认 409，支持 `force: true`）/ `recoverState`（持久化 `binding.useRecordedAgyHome: true`，跨休眠/淘汰/重启持续生效）/ `clearRecoverState` / `probeSessions`（调用 `AcpProcess.listSessions` 探活远端 `agySessionId`）。
- 权限审计与控制帧隔离：`onPermissionDecision` 写 `plugin:antigravity-acp/permission` 并聚合计数给诊断面板；`NativeAcpSession.prompt` 仅在实质活动帧（thought/text/tool/plan）才推进游标，`delivery` 细分 `sending` / `in-flight` / `delivered` / `uncertain` / `not-delivered`；用户主动取消且服务端正常 settle 时保留健康进程。
- 客户端增强：Plan 按轮次生成独立 `planId` 锚定当前轮；命令快照受 16 KiB 上限约束并在 Adapter 跨重连去重；`ToolActivityRow` 同时渲染 diff `oldText`（`-`）与 `newText`（`+`）；旧会话接管弹窗记忆推迟签名，并在设置页提供「立即接管」与逐条失败原因。


### 13.6 Orchestrator 原生编排与 `dsh_subagents` 门控（2026-12-23 实现）

**背景**：agy Orchestrator（`gemini-pro-orchestrator` / `gemini-pro-orchestrator-neon`）在 ACP 内自带原生 `invoke_subagent`，可派出多个 agy 原生子代理；它不需要客户端桥接委派工具。若把 DSH 的委派工具同时暴露给它（旧适配器桥接 `subagent` / `team_task_*` 的做法），模型会退化为 DSH Agent Teams 的 Lead，编排语义被 DSH 接管。

**设计规则**：

- `catalog.js#isOrchestratorModel(model)`：字符串模型 id 匹配 `/orchestrator/i`。
- `adapter.streamWithConfig` 计算 `wantsSubagentBridge = !isOrchestratorModel(options.model)`；`acquireSession({ model })` 同理。`sessionMeta.subagentBridgeRequested` 记录该会话当前采用哪种桥模式。
- `#openBridges({ agent, sessionId, model })`：`dsh_tools`（`render_ui` / `present` / timeline / session / openidea 等）始终可选挂载；Orchestrator 模型在挂 `dsh_subagents` 之前提前返回（不创建该 MCP server），其余模型保持原行为（`dsh_subagents` + 共享 `subagentRecordsBySession`）。
- **模型切换**：`wasReused` 额外要求 `sessionMeta.subagentBridgeRequested === wantsSubagentBridge`；不等时 `acquireSession` 的 `bridgeMismatch` 分支关闭旧 `NativeAcpSession` / `AcpProcess`，删除 sessionMeta，然后以同一个 `agySessionId` 走 `resumeSession`（保留 binding、游标与上下文）重开 ACP 进程并按新模式重新挂桥。仅 `new` 模型首次创建会话时自然只有 `dsh_tools`。`compactSession` 在 acquire 前从 `agent.model.current()` 取得同一模型 id 传入，避免 `/compact` 触发反向重建。
- **子代理工具能见度**：agy 原生 `invoke_subagent` 派出的子代理运行在 agy 内部，不继承主会话的 DSH MCP server，因此**看不到** DSH Timeline / `render_ui` / `session_*` 等 `dsh_tools`，也不在 DSH 子代理列表中；这是选择原生编排的已知取舍。会话内主代理本身仍可通过 `dsh_tools` 使用 timeline 等。
- **不桥接 DSH Agent Teams**：`team_task_*`、DSH 原生 `subagent` / `subagent_fork` 等仍在 `PERMANENT_BLOCKLIST` 或不在 `TOOL_GROUP_MATCHERS`；DSH「开启智能体团队协作」的 `team/mode` 不改变上述规则。
- **跨家族委派**：仅普通（非 Orchestrator）模型暴露 `dsh_subagents`（`list_dsh_models` / `start_subagent` / `send_subagent_message` / `subagent_status`）；使用 Orchestrator 时如果确实要跨模型家族委派，需要切回普通模型或新开 Session。MCP 说明也限定该桥用于指定 DSH 模型或需要出现在 DSH 子代理列表的子代理。

**模型 ↔ 子代理路径矩阵**：

| 模型 | `dsh_subagents` MCP | 委派路径 | 子代理可见 DSH 工具 |
|---|---|---|---|
| Orchestrator（`-neon` / `-carbon`） | 不挂载 | agy 原生 `invoke_subagent` | 否（无 Timeline / `render_ui`） |
| 其他 agy 模型（Gemini / Claude 等） | 挂载 | `dsh_subagents.start_subagent`，可指定 DSH provider/model；也可使用 agy 原生工具 | DSH 子代理按 DSH 自身会话能力；与 agy 原生子代理区分 |

**验证**：`tests/permissions-and-subagents.test.js` Case 6 断言：普通模型两种 MCP server 都存在 → 切到 Orchestrator 只剩 `dsh_tools` → 切回普通模型恢复两者；每次切换均保留同一个 `agySessionId`。协议探针实测（agy 1.6.1）在挂载真实 `dsh_subagents` 桥时，Orchestrator 仍调用两次原生 `invoke_subagent`，未调用 `start_subagent`。

### 13.7 工作树验证结论（2026-12-24）

- `npm run check` 通过：`scripts/check.mjs` 静态边界 + 117 个 `node:test` 用例全绿（Node 26.5.0，本地）；GitHub Actions 的 Node 22 / 24 矩阵对 `ed0862e` + `ee630b0` 通过。
- 近期提交：`ed0862e`（生命周期/权限/fork/恢复等 P0–P2 收口）、`ee630b0`（Orchestrator 不挂 `dsh_subagents` 桥）。
- 尚未在本次自动化中执行：`scripts/e2e-live.mjs`（opt-in，需 `AGY_LIVE_E2E=1` 与本机登录的 agy；默认跳过）；真实桌面 DSH 端到端验收仍属于发布前事项。

### 13.8 DSH 0.4.0-rc.1 迁移（2026-12-28）

- **依赖 cohort**：`package.json` 的 `engines.dsh` / `peerDependencies` / `@deepseek-ai/dsh-storage-domain` 精确到 `0.4.0-rc.1`，`@deepseek-ai/cordis` `4.3.0`，`@deepseek-ai/schemastery` `3.21.0`；重新生成 `package-lock.json`，无旧 `0.3.0-rc.4` 残留。插件版本按规则变为 `0.4.0-rc.1.1`。
- **compaction checkpoint 修复**：DSH `CompactionCheckpointSource.kind` 实际为 `compact-checkpoint`；`model-utils.js#resolvePendingMessages` 现同时接受 `compact-checkpoint` 与旧拼写 `compaction-checkpoint`，`matchedBy` 返回 `compact-checkpoint`，`tests/binding-and-recovery.test.js` 更新为真实 source shape（带 `compactionId`）。
- **插件页设置归属**：`src/client/index.js` 的 `settings.section` 注册增加 `module: '@pianner/dsh-antigravity-acp'`；0.4 插件页 row 详情按 `section.module === row.moduleName` 匹配。`tests/client-cleanup.test.js` 增加 module 断言。
- **兼容性核验**：按 0.4 升级指南核对了 Cordis EventOptions、关联服务冒号键、Agent/SubAgent 重构、LLM 类型声明、Session fork 行为、Client 槽位/事件注册与 manifest 契约；本插件只使用仍保留的公开接口（详见 [03 §9](03-DSH-CONTRACTS.md)）。
- **验证**：`npm run check` 在 0.4.0-rc.1 依赖下 117/117 通过；另在隔离 worktree `~/dsh-build/harness-0.4.0-rc.1`（tag `dsh-v0.4.0-rc.1`）构建并在独立 `DSH_HOME` 启动 Web 实例：插件页显示 `Antigravity ACP v0.4.0-rc.1.1` 运行中，主设置对话框与插件行「配置 Antigravity ACP」均渲染插件设置区（三个开关、配额、旧会话接管、诊断），`/api/antigravity-acp/status` 与 `/diagnostics` 返回 200；浏览器控制台无本插件相关报错。未执行真实 agy 对话 E2E（仍按既定范围暂缓）。
