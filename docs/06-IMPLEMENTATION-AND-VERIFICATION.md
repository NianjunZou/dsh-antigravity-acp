---
id: dsh-antigravity-acp-implementation-plan
title: '06 — v0.2 实施路线图、测试矩阵与实机验收剧本'
status: final
version: 0.2.0
audience: [human, agent]
depends_on: [../AGENTS.md, 03-DSH-CONTRACTS.md, 04-ARCHITECTURE-v0.2.md, 05-AUDIT-v0.1-TO-v0.2.md]
updated: 2026-12-18
---

# 06 — `v0.2` 实施路线图、测试矩阵与实机验收剧本

> 注：本文是 v0.2 的历史验收记录。v0.3 起允许自有新 key 的只读工具活动节点与 `plugin:` 仅日志事件；以 [01 §5](01-REQUIREMENTS.md) 与 [04 §9](04-ARCHITECTURE-v0.2.md) 为准。

> 上一篇：[05 — `v0.1 → v0.2` 代码审计与闭环档案](05-AUDIT-v0.1-TO-v0.2.md) ｜ 返回 [文档集总索引](README.md)

本章将 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) 拆分为 5 个可独立验证、逐步收敛的实施里程碑（M1–M5），并定义自动化测试覆盖矩阵、真机联调剧本与风险回滚预案。

---

## 1. 分阶段实施路线图（M1–M5）

| 里程碑 | 实施目标 | 涉及文件 | 阶段完成门禁 |
|---|---|---|---|
| **M1：契约、存储与极薄守卫底座** | 升级 `BindingStore` 宽容 Schema 与 `catalog_cache`；实现 `resolvePendingMessages`（`lastForwardedMessageId` + `compaction-checkpoint` + 计数回退）；彻底移除 `lastUserSignature` 强校验；瘦身 `ModelFamilyGuard` 为纯 `agent/pre-step`；删除 `notice.js` 与 `dsh-session-store` 直接依赖；完善 `errors.js`。 | `src/host/errors.js`<br>`src/host/binding-store.js`<br>`src/host/model-utils.js`<br>`src/host/model-family-guard.js`<br>`src/host/notice.js`（删）<br>`package.json`（移除冗余依赖） | `npm run check` 全绿；M1 对应单测全通过 |
| **M2：合盖自愈、双段看门狗与有界释放** | `AcpProcess` 增加 `connection.closed` 联动、`requestPermission.signal` 透传、8 KiB `stderr` 环形缓冲、`supportsLoadSession`、`graceMs = 2000ms` 与 `forceTerminate()`；`NativeAcpSession` 实现双段看门狗（20s/120s + 审批/MCP 桥暂停）、`loadSession` 回放门禁；`Adapter` 实现休眠跳变检测、两阶段游标提交、零副作用 1 次透明重建、拒绝 `utility()`；`QuotaService` 与 `index.js` 全异步汇合 `dispose()`。 | `src/host/acp-process.js`<br>`src/host/native-session.js`<br>`src/host/adapter.js`<br>`src/host/quota-service.js`<br>`src/host/index.js` | `npm run check` 全绿；模拟合盖/断网/强杀/热重载单测全通过 |
| **M3：SWR 模型目录、DSH 权限与单一 Subagent** | `catalog.js` & `adapter.js` 实现磁盘+内存 SWR（0ms 返回、`Cached` 角标、2.5s 冷启动上限、`ctx.emit('llm/models-updated')`、60s 冷却退位重连、简洁排序与描述）；`NativeAcpSession` 落地 4 档 DSH 权限预设矩阵，`config.js` 与 `src/client/index.js` 精简移除 `autoApproveTools` 开关（忽略旧配置残留键）且不再传 `--dangerously-skip-permissions`；`dsh-tool-bridge.js` 移除重叠委派工具并暴露 `activeCallCount`；`subagent-bridge.js` 始终挂载、暴露 `activeCallCount` 并回传 `lastSummary`；`compact-command.js` 接看门狗并支持可选聚焦参数。 | `src/host/catalog.js`<br>`src/host/adapter.js`<br>`src/host/native-session.js`<br>`src/host/dsh-tool-bridge.js`<br>`src/host/subagent-bridge.js`<br>`src/host/compact-command.js`<br>`src/host/config.js` | `npm run check` 全绿；权限矩阵/SWR 目录/Subagent/压缩单测全通过 |
| **M4：可观测性解耦与零侵入 Client** | `process-updates.js` 过滤 `interaction_<hex8>` 并提取结构化 `lastSummary`（`<= 2 KiB`）；`event-mapper.js` 分离思考与正文；新增 `runtime-status.js` 注册 `/api/antigravity-acp/status`（快照 + NDJSON）；`native-session.js` 改为仅发射单真实 `billedUsage`；精简 `usage-projection.js`；改造 `src/client/index.js` 移除 `conversation.chat.node`、`usage` shadow 与 `notice` 桥，新增 `antigravity-acp-status` 胶囊；加固 `scripts/check.mjs` 静态断言。 | `src/host/process-updates.js`<br>`src/host/event-mapper.js`<br>`src/host/runtime-status.js`（新）<br>`src/host/usage-projection.js`<br>`src/host/index.js`<br>`src/client/index.js`<br>`scripts/check.mjs` | `npm run check` 全绿；静态守卫断言零原生槽位覆盖 |
| **M5：真机联调、文档同步与发布** | 在本机 DeepSeek Harness Desktop（`0.3.0-rc.4`）执行完整联调剧本；同步更新仓库 `README.md`、`AGENTS.md`、`docs/`、`locale/*.json` 与 `CHANGELOG.md`；发布 `v0.2.0`。 | `docs/*`<br>`AGENTS.md`<br>`CHANGELOG.md`<br>`package.json` | 全部真机联调项通过；`npm run check` 与隐私扫描零告警 |

---

## 2. 自动化测试覆盖矩阵（`tests/*.test.js`）

| 测试套件 | 必须覆盖的关键用例 |
|---|---|
| `tests/binding-and-recovery.test.js` | ① 读取 `v0.1.0` 遗留记录（含 `lastUserSignature`、缺新字段）正常打开；② 含图片 `offloaded: true` 与重启重序列化不再报 `ACP_HISTORY_DIVERGED`；③ 遇到 `compaction-checkpoint` 正确定位其后新消息；④ 两阶段游标：零活动失败时不推进游标、重试不报 `ACP_DUPLICATE_PROMPT`；⑤ `resume` → `load` 降级且 `replaying = true` 期间屏蔽历史 `tool_call`/`usage_update`；⑥ 瞬态失败保留 `agySessionId`，确认不存在保留 `lastSummary`。 |
| `tests/watchdog-and-lifecycle.test.js` | ① 时钟跳变 `>25s` 标记空闲会话 `staleAfterSleep` 并在下次发消息前重建；② 首包 20s 零活动失败自动透明重建重发最多 1 次；③ 等待人工审批或 MCP `activeCallCount > 0` 期间看门狗暂停不误杀；④ 运行期停滞 120s 或中止触发 `session/cancel` → 2.5s → `forceTerminate()` + 有界 `waitForExit` 必然释放 `activePrompts` 锁；⑤ `connection.closed` 单独触发断连；⑥ 热重载期间 `discover()` / `quotaService` / `status` 流有界收敛，`BindingStore.open()` 零 `already-open`。 |
| `tests/catalog-swr.test.js` | ① 命中 `lastGoodCatalog` 时 `listModels()` 0ms 同步返回；② 陈旧缓存返回带 `Cached` `warning` 角标并触发后台单飞刷新，成功后发 `ctx.emit('llm/models-updated', PROVIDER)` 并清除角标；③ 冷启动无缓存且探针挂起时 `<= 2.5s` 放行不阻塞其他 provider；④ 15s 探针超时强杀无残留进程；⑤ 残缺目录退位重连遵守 60s 冷却。 |
| `tests/permissions-and-subagents.test.js` | ① `danger-full-access` 直接 `allow_once`；② `read-only` 放行 `read`/`search`、拒绝 `write`/`execute`/空 `kind`；③ `workspace-write` 与 `auto` 在 `policy === 'never'` 时确定性返回 `reject_once`（绝不越权放行）；④ `policy === 'ask'` 时调用 `ctx.approval.request()`，且 ACP `rpcSignal` 中止（`$/cancel_request`）立即取消审批；⑤ `interaction_<hex8>` 静默取消；⑥ `dsh_subagents` 始终可用且 `dsh_tools` 不含重叠委派工具，`settle()` 携带 `executionSummary`；⑦ 拒绝 `utility()` 后台请求。 |
| `tests/observability-and-client.test.js` | ① `interaction_<hex8>` 过滤；② `EventMapper` 思考区不含 `▸ [tool]` 碎屑；③ `lastSummary` 严格 `<= 2 KiB`；④ `RuntimeStatusService` JSON 快照与 NDJSON 流推送及断连自动清理；⑤ `stream()` 只发单真实 `billedUsage`；⑥ 静态与运行态断言 `src/client/index.js` 零 `conversation.chat.node`、零 `usage` shadow、零 `conversation.input.model.label`、零 `dsh-client-*` 引用。 |

---

## 3. 真机联调验收剧本（DeepSeek Harness Desktop `0.3.0-rc.4`）

按以下 8 项逐一实测，全部通过方可签收发布：

1. **模型菜单防阻塞实测**：在断网或指向慢探针条件下打开 DSH 模型选择器，验证其他提供方模型 **秒开**，`antigravity-acp` 命中磁盘缓存立即可见并显示 `缓存` 角标；恢复网络后角标自动消失。
2. **合盖休眠 / 断网恢复实测**：建立活跃 AGY 会话并完成一轮对话 → 合盖休眠（或切换网络/代理节点）→ 唤醒后直接继续提问，验证插件自动重连并正常回复，无长期卡死、无 `ACP_DUPLICATE_PROMPT` 报错。
3. **卡死强杀与故障隔离实测**：在会话 A 触发长时间卡死或点击停止，验证 2.5s–5s 内干净释放会话锁并可立即重试，且会话 B（DSH 原生或其他 AGY 会话）全程不受影响、无需重启 DSH。
4. **同家族热切与跨家族守卫实测**：在 AGY 会话内依次切换不同 Gemini / Claude / Orchestrator 模型与推理档位，验证原地生效；切到非 AGY 模型提交时，`agent/pre-step` 拦截、拉回当前会话模型并显示清晰引导，且新开空白会话默认模型不受污染。
5. **DSH 权限预设零重启实测**：在同一 AGY 会话内依次执行 `/permission read-only` → `/permission workspace-write` → `/permission danger-full-access`，验证只读拒绝写入、写权限弹窗审批、`danger-full-access` 全程零弹窗顺畅执行，期间不重启 `agy` 进程。
6. **上下文占用、真实用量与 `/compact` 实测**：完成多轮工具调用后，核对原生 `usage` 胶囊显示真实缓存命中率、单轮用量 Popover 明细完整、dock 状态胶囊实时显示工具进度与 `used/size`；执行 `/compact` 后状态胶囊 `used/size` 0 延迟回落。
7. **多模型 Subagent 委派实测**：在 AGY 主会话中委派不同 `antigravity-acp/<model>` 与 DSH 原生模型子代理，确认无工具命名冲突且返回结果附带结构化执行摘要。
8. **零侵入渲染与热重载实测**：在决策/问答/审批卡片场景核对选项数量严格准确（零重影、零无效选项）；在设置页连续停用/启用热重载插件 3 次，确认控制台零 `already-open` 报错、系统进程表无残留孤儿 `agy` 进程。

---

## 4. 风险控制与回滚预案

- **变更前快照**：安装或重打包 DSH 插件配置前，先备份现有 profile 配置与 `BindingStore` 数据文件。
- **向后兼容回滚**：因 `v0.2` 保持 `bindingDomain` 与 `modelContextDomain` 均为 `version: 1` 且新增字段均为可选字段，若发布后发现不可预期回归，可直接回退至 `v0.1.0` 包版本而无需迁移磁盘数据（仅 `v0.2` 新建会话在回退至 `v0.1.0` 时因缺少 `lastUserSignature` 需重开会话）。
- **隐私脱敏检查**：每次提交与发布前执行 `scripts/check.mjs` 与正则扫描，确保仓库代码、文档与测试夹具中不存在本机绝对路径、个人账号信息、凭据或内部环境地址。
