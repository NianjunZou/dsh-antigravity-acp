---
id: design-03-catalog-and-model-routing
title: '专题三：SWR 非阻塞模型目录、思考档位容错与跨家族守卫'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题三：SWR 非阻塞模型目录、思考档位容错与跨家族守卫

> 上一篇：[专题二：存储、游标与恢复](02-session-cursor-and-recovery.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ 下一篇：[专题四：权限与 MCP 桥](04-permissions-and-mcp-bridges.md)

**涉及源码**：`src/host/catalog.js`、`src/host/catalog-manager.js`、`src/host/adapter.js`、`src/host/native-session.js`、`src/host/model-family-guard.js`

---

## 1. SWR 非阻塞模型目录架构

DSH 的 `buildModelCatalog()` 以 `Promise.all` 并行调用所有已注册 provider 的 `listModels()`。若任一适配器在 `listModels()` 中同步启动子进程并阻塞等待，会卡死全局模型选择器。

### 1.1 三级来源与响应时序

```mermaid
flowchart TD
  REQ["listModels('antigravity-acp')"] --> LIVE{"存在可复用活跃会话?"}
  LIVE -->|是| FAST1["0ms 直接从活会话建档<br/>无角标"]
  LIVE -->|否| MEM{"内存 / 磁盘 lastGoodCatalog 存在?"}
  MEM -->|新鲜 <=10m| FAST2["0ms 直接返回<br/>无角标"]
  MEM -->|陈旧 >10m| STALE["0ms 返回缓存 + Cached(warning) 角标<br/>后台单飞探针(15s 超时)"]
  STALE --> NOTIFY["探活成功 -> 落盘缓存 -> ctx.emit('llm/models-updated')"]
  MEM -->|冷启动无缓存| COLD["前台最多等 2.5s"]
  COLD -->|2.5s 内返回| OK["返回真实目录"]
  COLD -->|超时| EMPTY["返回 [] 放行其他 provider<br/>后台继续跑满 15s -> 成功后 emit 更新"]
```

- **时间常量**：新鲜窗口 `CATALOG_FRESH_TTL_MS = 10 min`、冷启动前台等待上限 `COLD_START_WAIT_MS = 2.5 s`、一次性探针硬超时 `DISCOVERY_TIMEOUT_MS = 15 s`（超时立即 `forceTerminate()`）。
- **无角标污染与克制展示**：仅通过 `LlmModelInfo.badge` 传递降级状态（`Cached / 缓存`），严禁抢占 `conversation.input.model.label`；按家族排序 `Gemini → Claude → Orchestrator → 其他`，描述统一精简为 `ACP · Native tools`。
- **冷启动空目录自愈与瞬时重试**：`NativeAcpSession.start()` 缓冲建会前到达的 `config_option_update` 并在返回缺少 `model` 时自动合并；若仍缺失模型目录，等待 `DEFAULT_MODEL_CATALOG_WAIT_MS = 2.5 s`（`waitForModelCatalog`），超时仍为空则驱逐破损进程并透明重连 1 次（连续两次为空则清理缓存且不落盘孤儿 binding）。`acquireSession` 遇到 `-32603 CatalogNotReady` / `ServerUnavailable` / `session_busy`（参考 `stablyai/orca`）时延迟 `500 ms` 自动重试 1 次；复用进程若已载入目录但缺少用户新选模型，允许触发最多 1 次退位重连刷新目录（per-session `INCOMPLETE_RECONNECT_COOLDOWN_MS = 60 s` 防风暴）。

---

## 2. 逐模型精确建档与思考档位防吞消息机制

### 2.1 `availableModels` 一次 RPC 精确建档（`catalog.js#buildCatalogFromSession`）
`agy acp` 的 `session/new` 在返回 `configOptions` 的同时返回 `models.availableModels`（如 `gemini-4-neon-xhigh`、`claude-opus-5-5-high`、`gemini-pro-orchestrator-neon`）：
- 按 `EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max']` 精确匹配每个模型的 `${id}-${level}` 变体；
- 若精确匹配到无变体模型（如 Orchestrator），完全省略 `reasoning` 字段（满足 DSH 禁止 `efforts: []` 的校验）；
- 默认档位通过 `defaultEffort` 物化，优先级为 `当前会话值 → high → medium → 首个可用档位`。

### 2.2 根治 `UNSUPPORTED_REASONING_EFFORT` 吞消息问题

**背景机制**：DSH `LlmRuntime.prepareCall()` 在 `agent-loop` 写入 `step/start`（结算 inbox claim）之后，用 `adapter.prepareCall()` 返回的 `reasoning.efforts` 强校验 Session 持久化的 `reasoningEffort`。一旦缓存过期、切模残留或跨端词表差异（如 `max`/`minimal`/`off`）导致失配，DSH 会在 `stream()` 被调用前抛 `UNSUPPORTED_REASONING_EFFORT`，导致已 claim 的用户消息从 transcript 消失。

**双层解耦设计**：
1. **Picker 精确（`resolveModel()`）**：保持逐模型精确档位列表，确保 UI 菜单只展示该模型真实支持的思考级别。
2. **Dispatch 宽容（`prepareCall()`）**：通过 `withDispatchCompatibleReasoning(resolved.reasoning)` 将调度元数据扩展为 `真实集合 ∪ { none, low, medium, high, xhigh, max, minimal, off }`（不伪造 `defaultEffort`），让 DSH 预检安全放行。
3. **执行前实况降级（`NativeAcpSession.applySelection()`）**：
   - 第一步：若目标 `model` 与当前活会话不同，先调 `setConfigOption('model', model)` 并刷新最新的 `configOptions`；
   - 第二步：取新模型的 `thought_level` 选项，通过 `resolveTargetEffort()` 按 `EFFORT_FALLBACK_LADDER` 平滑降级（例如 `xhigh → high`、`max → xhigh → high`、`off → none → low`；Orchestrator 无 `thought_level` 时自动跳过）。

---

## 3. 同家族热切与极薄跨家族守卫

### 3.1 同家族自由热切
- Binding 仅锚定 `provider === 'antigravity-acp'`，完全剥离 `model` 与 `thought_level` 锁；
- 普通模型间切换直接原地 `setConfigOption`，零重启、不断会话；
- 普通模型 ↔ Orchestrator 切换自动保留同一 `agySessionId`，关闭旧进程并用新 MCP 桥组合重开（详见 [专题四](04-permissions-and-mcp-bridges.md)）。

### 3.2 极薄 `ModelFamilyGuard`（`agent/pre-step`）
- **同源家族识别**：`antigravity-acp` 与旧插件源（`acp-antigravity-acp`、`antigravity-native`、`antigravity` 及任意 `/^acp-.*antigravity/i`）同属 Antigravity 家族；未确认接管的旧源会话在 `adapter.streamWithConfig` 给出明确的 `ACP_LEGACY_TAKEOVER_REQUIRED`。
- **锚定事实来源**：仅依据已提交事实（`BindingStore.hasSnapshot(sessionId)` 或 `session.requestHeader().config.provider`），待发选择从不提前锚定家族。
- **拦截与无副作用恢复**：
  1. 命中跨家族切换时，定位锚定家族最近合法选择 `lastValid`；
  2. 仅调用单会话 `agent.model.select(lastValid)` 拉回 UI 选择（**绝不修改全局 `agentDefaultModel`**）；
  3. 清理本次被拒的 inbox claim（保留队列中其他排队消息），抛出含清晰引导的 `LlmError('ACP_MODEL_FAMILY_LOCKED')`（按根会话与子代理区分提示文案）。
