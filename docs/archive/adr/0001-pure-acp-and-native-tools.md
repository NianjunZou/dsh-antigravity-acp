# ADR-0001: 采用纯 `agy acp` + 保留 `agy` 原生工具 + 零侵入 DSH 原生渲染

- **Status**: Accepted（`v0.2` 基准决策）
- **Date**: 2026-12-18

## Context

在 DeepSeek Harness (`0.3.x`) 中接入 Google Antigravity CLI (`agy acp`) 时，生态中存在三条主要路线（详见 [COMPETITORS.md](../COMPETITORS.md)）：
1. **MCP 停泊续轮**：禁用 `agy` 原生工具，通过 MCP 挂起请求交由 DSH 执行与记录；
2. **替换 `AgentFactory`**：占住 DSH loop 插槽，用 ACP 进程替代原生循环；
3. **重型平台 + 自研 `conversation.chat.node`**：接管 `agent/request` 并在客户端重绘工具/Diff/Plan 卡片。

同时，我们实测发现：
- 在客户端 shadow 原生槽位会导致 DSH 决策选项重复（3 个变 6 个）；
- 禁用 `agy` 原生工具会失去 `agy` 自身的工具与插件优势，且需要维护复杂的 180s MCP 超时续轮状态机；
- DSH `0.3.0-rc.4` 已弃用 `agent/request`。

## Decision

1. **保留 `LlmAdapter` + `agy` 原生工具与技能**：仅将 DSH 独有能力通过 `dsh_tools` / `dsh_subagents` 桥接给 `agy`。
2. **轻量可观测性**：过滤 `interaction_<hex8>` 占位调用，在 `EventMapper` 分离思考与执行动作，提取结构化 `lastSummary` 写入绑定与交接上下文，并在 `conversation.composer.dock` 展示极简实时状态胶囊。
3. **零侵入 DSH 原生渲染**：Client 侧绝不 shadow 或覆盖 DSH 原生聊天节点、决策/审批/问答或 `usage` 槽位。
4. **DSH 风格审批**：直接映射 DSH 原生权限预设（`read-only` / `workspace-write` / `danger-full-access` / `auto`），支持无审批零弹窗。

## Consequences

- **Positive**：代码保持轻量易维护；保留 `agy` 原生工具速度与 DSH 工具桥；彻底消除原生渲染重影与已弃用 API 依赖。
- **Negative / Trade-off**：`agy` 自执行的工具不会以原生 `tool/call` 节点出现在 DSH 聊天流中，而是通过实时状态胶囊与结构化 `lastSummary` 提供可观测性与上下文延续。
