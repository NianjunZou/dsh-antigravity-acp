---
id: dsh-antigravity-acp-audit-archive
title: '05 — v0.1.0 代码审计与 v0.2 评审结论档案'
status: final
version: 0.2.0
audience: [human, agent]
depends_on: [03-DSH-CONTRACTS.md, 04-ARCHITECTURE-v0.2.md]
updated: 2026-12-18
---

# 05 — `v0.1.0` 代码审计与 `v0.2` 评审结论档案

> 上一篇：[04 — `v0.2` 系统架构与详细模块设计](04-ARCHITECTURE-v0.2.md) ｜ 返回 [文档集总索引](README.md) ｜ 下一篇：[06 — `v0.2` 实施路线图与验证验收剧本](06-IMPLEMENTATION-AND-VERIFICATION.md)

本章系统归档两阶段评审脉络：其一为 `v0.1.0` 生命周期设计（`DESIGN-lifecycle` v6 四轮终审）沉淀的底层经验；其二为本次面向 `v0.2` 初稿与 `v0.1.0` 存量代码开展的严格代码级与宿主契约级评审结论，以及每项缺陷在 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) 中的闭环方案。

---

## 1. `v0.1.0` 历史评审遗产（`v0.2` 继承与扬弃对照）

| 历史结论（`v0.1.0` v6 终审） | `v0.2` 处置决策 | 理由 |
|---|---|---|
| 进程级 `storageGate`（`globalThis[Symbol.for(...)]`）防止 HMR `already-open` | **保留并强化** | 跨模块重载仍需串行 `close → open`，`v0.2` 补齐有界 `waitForExit` 确保永不卡死 |
| 复合串行卸载（`guard → compact → adapter.dispose → store.close`） | **保留并补全** | 纳入 `discover()` 探针、`quotaService` 与 `RuntimeStatusService` 汇合 |
| Client 侧 `sessions` / `conversation` / `modelDirectories` 延迟可选读取 | **保留** | 服务缺席时仅局部降级，不影响设置页与主功能加载 |
| `session/event` 微任务回滚 + `saveSelection` FIFO + `appendPluginRecord`（`notice.js`） | **彻底废弃** | 依赖 `app.asar` 路径拼接绕过 `#appendRecord` 过于脆弱，改用极薄 `agent/pre-step` 拦截 |
| `conversation.composer.dock` 替换原生 `usage` 槽位以对抗双 `usage` chunk 污染 | **彻底废弃** | 改为 Host 仅发单真实 `billedUsage`，原生 `usage` 胶囊天然准确，实现零 shadow |

---

## 2. 本次 `v0.2` 代码级与契约级审计问题清单（全部已闭环）

本次评审对照 `dsh-v0.3.0-rc.4` 与 `@agentclientprotocol/sdk@2.9.1` 源码，共识别 **4 项 P0、6 项 P1、4 项 P2** 问题，原始裁决为「有条件通过」，全部必改项现已合入 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md)。

### 2.1 P0 阻断级问题（4 项）

| ID | 问题摘要 | 存量/初稿证据位置 | 宿主源码依据（`dsh-v0.3.0-rc.4`） | 闭环位置 |
|---|---|---|---|---|
| **P0-1** | **DSH 审批策略误判导致越权放行与绕过 `auto-review`**（误以为 `never -> 'unavailable'`，且把 `never` 与 `auto` 均当成自动放行） | `docs/archive/DESIGN-v0.2.md` §2 F6、§3.5；`src/host/native-session.js#L116-L138` | `packages/interaction/user-approval/src/index.ts#L64-L71,L289-L295`（`never` 返回 `'rejected'`，`effectivePolicy` 为 `private`）；`packages/interaction/permission-presets/src/index.ts#L88-L94`（`auto` 底层是 `approval: 'ask'` + `tools/pre-execute` 审阅） | [04 §6](04-ARCHITECTURE-v0.2.md#6-模块五dsh-风格权限预设与审批裁决) |
| **P0-2** | **`discover()` 15s 同步等待将阻塞整个 DSH 模型菜单 15 秒** | `docs/archive/DESIGN-v0.2.md` §3.1.2；`src/host/adapter.js#L318-L361` | `packages/api/settings-controller/src/models.ts#L21-L64`（`models.catalog()` 对全量 provider 执行 `Promise.all`） | [04 §3.1](04-ARCHITECTURE-v0.2.md#31-swr-零阻塞目录流转) |
| **P0-3** | **`invalidRecords: 'backup-and-skip'` 在 `single` 布局和 SQLite 下不生效**，无法兜底损坏记录 | `docs/archive/DESIGN-v0.2.md` §3.2.1；`src/host/binding-store.js#L38-L52` | `packages/storage/storage-domain/src/index.ts#L131`（仅当 `unit.backupRecord` 存在时生效，全仓仅 `storage-json` 的 `per-record` 布局实现） | [04 §4.1](04-ARCHITECTURE-v0.2.md#41-兼容-schema-设计binding-storejs) |
| **P0-4** | **零侵入清理遗漏 `conversation.chat.node`（`registerFailedReasoning`），且直接删 `usage` shadow 将暴露双 `usage` chunk 导致的原生指标失真** | `docs/archive/DESIGN-v0.2.md` §3.6；`src/client/index.js#L945,L1362-L1413`；`src/host/native-session.js#L247-L263` | `packages/llm/token-meter/src/usage-projection.ts#L110-L235`（`tokenUsage` 与 `contextPressure` 共用最后一个 `usage` chunk） | [04 §7.2–7.3](04-ARCHITECTURE-v0.2.md#72-真实计费与上下文占用解耦--runtimestatusservice) |

### 2.2 P1 高优先级可靠性与并发问题（6 项）

| ID | 问题摘要 | 证据位置 | 闭环方案与位置 |
|---|---|---|---|
| **P1-1** | **合盖/断网半开连接假死 + 未监听 `connection.closed` / `requestPermission.signal` + 提前写游标锁死 `ACP_DUPLICATE_PROMPT`** | `src/host/adapter.js#L489-L498,L535`；`src/host/acp-process.js#L44-L54,L79`；`@agentclientprotocol/sdk@2.9.1` | 休眠跳变探测 + 首包 20s 零活动透明重建重发 + 两阶段游标提交 + SDK 双信号监听（[04 §2.2](04-ARCHITECTURE-v0.2.md#22-合盖休眠与断网自愈状态机)、[04 §4.2](04-ARCHITECTURE-v0.2.md#42-消息边界定位resolvependingmessages与两阶段游标提交)） |
| **P1-2** | **看门狗误杀长审批/165s MCP 调用 + 无界 `waitForExit()` 导致热重载 `already-open` 永久死锁 + `discover()`/`quotaService` 未纳入 `dispose()`** | `src/host/acp-process.js#L107,L187-L202`；`src/host/dsh-tool-bridge.js#L14`；`src/host/index.js#L76-L88` | 审批/MCP 活跃期暂停看门狗；`forceTerminate()` + `graceMs = 2000ms` + 有界 `waitForExit`；全异步任务接入 `dispose()`（[04 §2.2](04-ARCHITECTURE-v0.2.md#22-合盖休眠与断网自愈状态机)） |
| **P1-3** | **宿主独立 `summarizationProvider` 压缩后 `lastForwardedMessageId` 与计数双失效；`lastSummary` 缺少消费通路** | `src/host/adapter.js#L438-L464`；`packages/compaction/compaction-basic/src/region.ts#L416` | 显式识别 `compaction-checkpoint`；`SubagentBridge.settle()` 附带 `executionSummary`；`ACP_SESSION_NOT_FOUND` 内联摘要（[04 §4.2–4.3](04-ARCHITECTURE-v0.2.md#42-消息边界定位resolvependingmessages与两阶段游标提交)、[04 §5](04-ARCHITECTURE-v0.2.md#5-模块四同家族热切极薄守卫与单一-subagent-路由)） |
| **P1-4** | **`dsh_subagents` 与 `dsh_tools.delegate_with_choice` 同时暴露造成双工具引导冲突；`isSubagentSession` / `isSubagentAgent` 判定不统一** | `src/host/adapter.js#L437,L521-L529,L567`；`src/host/dsh-tool-bridge.js#L48,L183` | 从 `dsh_tools` 白名单移除重叠委派工具；全链路统一 `isSubagentSession`（[04 §2.1](04-ARCHITECTURE-v0.2.md#21-进程隔离与生命周期治理)、[04 §5](04-ARCHITECTURE-v0.2.md#5-模块四同家族热切极薄守卫与单一-subagent-路由)） |
| **P1-5** | **`acp-process.js` 直接丢弃 `stderr`，无法落地 IP/代理/400 错误归因** | `src/host/acp-process.js#L72`；`src/host/adapter.js#L62-L72` | 增加 8 KiB 有界环形尾缓冲并与 RPC 错误码协同归类（[04 §2.3](04-ARCHITECTURE-v0.2.md#23-stderr-环形缓冲与错误归因)） |
| **P1-6** | **缺少 `supportsLoadSession` 检测，且 `loadSession` 历史回放未设门禁会污染实时状态与 `lastUsage`** | `src/host/acp-process.js#L148-L171`；`src/host/native-session.js#L84-L88` | 探测 `agentCapabilities.loadSession` 并引入 `replaying = true` 门禁（[04 §4.3](04-ARCHITECTURE-v0.2.md#43-两级恢复与-loadsession-回放门禁)） |

### 2.3 P2 优化与边界收敛项（4 项）

| ID | 优化项 | 闭环位置 |
|---|---|---|
| **P2-1** | 目录更新改用 `ctx.emit('llm/models-updated', PROVIDER)` 替代触发全局重载的 `registration.replace([PROVIDER])` | [04 §3.1](04-ARCHITECTURE-v0.2.md#31-swr-零阻塞目录流转) |
| **P2-2** | 精简移除 `autoApproveTools` 开关且不传 `--dangerously-skip-permissions`，完全由 DSH 原生 `/permission` 在 `onPermission` 层动态控制并 0 重启生效 | [04 §6.2](04-ARCHITECTURE-v0.2.md#62-会话内-permission-零重启生效与配置精简) |
| **P2-3** | `agent/pre-step` 拦截时拉回单会话 `agent.model.select(lastValid)`（不写全局默认），避免 UI 滞留非法模型 | [04 §5](04-ARCHITECTURE-v0.2.md#5-模块四同家族热切极薄守卫与单一-subagent-路由) |
| **P2-4** | `EventMapper` 剥离思考区工具碎屑、`lastSummary` 限长 `<= 2 KiB`、拒绝 `utility()` 后台裸模型请求 | [04 §5](04-ARCHITECTURE-v0.2.md#5-模块四同家族热切极薄守卫与单一-subagent-路由)、[04 §7.1](04-ARCHITECTURE-v0.2.md#71-轨迹降噪与结构化-lastsummary) |
