---
id: dsh-antigravity-acp-architecture-v0.2
title: '04 — v0.2 系统架构与详细模块设计'
status: final
version: 0.2.0
audience: [human, agent]
source_of_truth: true
depends_on: [01-REQUIREMENTS.md, 02-ECOSYSTEM-AND-ADR.md, 03-DSH-CONTRACTS.md]
updated: 2026-12-18
---

# 04 — `v0.2` 系统架构与详细模块设计

> 上一篇：[03 — DSH `0.3.0-rc.4` 与 ACP 宿主契约真源](03-DSH-CONTRACTS.md) ｜ 返回 [文档集总索引](README.md) ｜ 下一篇：[05 — `v0.1 → v0.2` 代码审计与闭环档案](05-AUDIT-v0.1-TO-v0.2.md)

本章给出 `@pianner/dsh-antigravity-acp` `v0.2` 的完整系统架构、文件拓扑、六大核心子系统设计以及确定性边界行为矩阵。本设计完整吸收 [05 — 审计档案](05-AUDIT-v0.1-TO-v0.2.md) 中的全部 P0/P1/P2 修正，并严格遵循 [03 — 宿主契约真源](03-DSH-CONTRACTS.md)。

---

## 1. 系统全景架构与模块拓扑

### 1.1 系统全景图

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness Host (0.3.0-rc.4)"]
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
    QUOTA["AntigravityQuotaService (/api/.../quota SWR)"]
    COMPACT["AntigravityCompactCommand (/compact)"]
    BSTORE["BindingStore (bindings + models + catalog)"]
    SESSION["NativeAcpSession (2-Stage Watchdog + Cursor)"]
    PROC["AcpProcess (Sleep Detector + Stderr Ring + Force Kill)"]
    MCP1["dsh_tools MCP Bridge (127.0.0.1)"]
    MCP2["dsh_subagents MCP Bridge (127.0.0.1)"]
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
  SESSION --> MCP2 --> SUB
  COMPACT --> ADAPTER
  QUOTA --> AGYUSAGE
  QUOTA --> BSTORE
  FETCH <--> STATUS
  FETCH <--> QUOTA
  CLIENT <--> FETCH
```

### 1.2 文件职责与重构变更清单

| 模块文件 | 变更类型 | 职责摘要 |
|---|---|---|
| `src/host/index.js` | 改造 | 命名导出入口、挂载 `/quota` 与 `/status` 路由、`ctx.emit('llm/models-updated')`、串行有界 teardown |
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
| `src/host/subagent-bridge.js` | 改造 | 始终挂载；暴露 `activeCallCount`；`settle()` 附带子代理结构化 `lastSummary` |
| `src/host/compact-command.js` | 改造 | 会话级 `/compact` 透传（支持可选聚焦参数），纳入看门狗保护并即时刷新状态胶囊 |
| `src/host/quota-service.js` | 改造 | 保留 SWR 配额服务；`dispose()` 改为可 `await` 等待子进程退出与写盘收敛 |
| `src/host/errors.js` | 改造 | 规范化错误码表与归因辅助函数 |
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
   - 始终挂载 `dsh_subagents`（支持按次指定任意 `antigravity-acp/<model>` + `reasoningEffort` 或其他 DSH 模型）；
   - 从 `dsh-tool-bridge.js` 白名单移除重叠的 `list_subagent_routes` 与 `delegate_with_choice`，消除双套 MCP 委派指令打架；
   - `SubagentBridge.settle()` 自动读取 `store.snapshotBinding(record.childId)?.lastSummary` 作为 `executionSummary` 字段随结果返回。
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

### 6.2 会话内 `/permission` 零重启生效与配置精简
- **移除插件侧 `autoApproveTools` 开关**，插件配置收敛为仅保留 2 项与宿主无重叠的底层参数（`sandbox`、`stripHostProxyEnv`；Schemastery 解析时自动忽略旧配置中残留的 `autoApproveTools` 字段，保证升级平滑兼容）。
- `acpArguments(config)` **不传递 `--dangerously-skip-permissions`**，全部权限决策统一经 `onPermission` 实时执行，确保用户在会话内随时执行 `/permission` 在 `read-only` ↔ `workspace-write` ↔ `danger-full-access` 间切换时**无需重启 `agy` 进程即刻生效**，全 DSH 保持单一权限真源。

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
| `settings.section` | 插件设置页与配额卡片 | **保留并精简**（仅 2 项开关：`sandbox`、`stripHostProxyEnv`；彻底移除 `autoApproveTools` 及其风险确认弹窗） | `antigravity-acp` |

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
| 会话内 `/permission` 切换权限预设 | 0 重启生效：`danger-full-access` 自动放行、`read-only` 仅放行 `read/search`、`workspace-write`/`auto` 严格按策略裁决且支持 `$/cancel_request` 撤回 |
| 执行 `/compact [focus]` | 透传 `agy` 原生压缩（受看门狗保护），完成后状态胶囊 0 延迟更新 `used/size` |
| 主会话委派不同 `antigravity-acp/*` 子代理 | 单一 `dsh_subagents` 通道可用，独立绑定、3m 短 TTL，结算附带 `lastSummary` |
| 宿主触发后台 `purpose`（标题/压缩/自动审阅） | 快速返回 `ACP_UTILITY_DISABLED`，零一次性空 `agy` 进程 |
