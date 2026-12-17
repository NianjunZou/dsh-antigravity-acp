# DSH `0.3.0-rc.4` 宿主契约速查

> 本文档整理了 `@pianner/dsh-antigravity-acp` 在开发与维护中直接依赖的 DeepSeek Harness (`dsh-v0.3.0-rc.4`) 核心包契约、已弃用接口与边界限制，避免重复翻查宿主源码。

---

## 1. `@deepseek-ai/dsh-llm`（模型路由与流式契约）

- **源码位置（DSH 仓）**：`packages/llm/llm/src/types.ts`、`packages/llm/llm/README.zh.md`
- **`LlmAdapter`**：
  - `listModels(provider)`：GUI 模型选择器要求模型出现在此目录中（`isModelInCatalog`）。条目支持可选 `badge`（文案 + `neutral | info | success | warning` 语调），可通过 `ctx.emit('llm/models-updated', provider)` 触发目录刷新。
  - `prepareCall(provider, model, signal)`：在步骤准备阶段锁定路由与控制项。
  - `stream(options)`：产出 `StreamChunk`：
    - `block-start`（`blockType`: `'text' | 'reasoning' | 'tool-call' | ...`）
    - `text-delta` / `reasoning-delta` / `tool-call-delta`
    - `block-end` / `usage` / `finish`
  - **关键约束**：若 `stream()` 吐出 `blockType: 'tool-call'`，`dsh-agent-loop` 会接管并尝试在本地执行该工具。因此保留 `agy` 原生工具自执行时，**不得**通过 `StreamChunk` 吐出 `tool-call`。

---

## 2. `@deepseek-ai/dsh-agent`（生命周期与事件拦截）

- **源码位置（DSH 仓）**：`packages/core/agent/README.zh.md`
- **`agent/pre-step`**（推荐）：
  - 返回 `PreStepDecision`：`{ kind: 'reject' }` 或 `{ kind: 'enter', messages, startsRequestSeries? }`。
  - 在步骤准备前运行，适合做跨家族切换拦截、工作目录校验与前置门禁。
  - 注意：`reject` 时无自定义错误消息；若需向用户展示明确报错并把 claimed 消息退回 inbox，应直接抛出 `LlmError`。
- **`agent/request`**（**已弃用**）：
  - 文档明确说明：「`agent/request` 已弃用，仅为现有监听器保留。不要添加新监听器。」
- **`agent.model`**：
  - `current()` 依次读取待生效选择、最近请求选择与 `agent.options`。
  - `select({ provider, model, reasoningEffort? })` 完整赋值，从下一个未开始准备的步骤生效。
  - 与 `agentDefaultModel.saveSelection()` 配合时，注意 `saveSelection` 为 FIFO 异步队列。

---

## 3. `@deepseek-ai/dsh-session-store` & `dsh-session-projection`

- **源码位置（DSH 仓）**：`packages/core/session-store/README.zh.md`
- **已弃用读取方法**：`eventAt()`、`snapshotEvents()`、`ownEvents()` 已弃用，禁止新增生产调用；改用 `session.seq`、`session.requestHeader()`、`session.readEvents()`。
- **`deriveMessages()` 可见性**：
  - 模型可见上下文由 `user/message`、`assistant/message`（`text` 块）、`tool/call`、`tool/result` 推导；**`reasoning` 块与 `ignorable` plugin record 不进入后续轮次的模型可见历史**。
- **`sessionProjections` 约束**：
  - 必须提供 `stateSchema`、`stateVersion`（非负整数）、`init()`、纯同步 `apply(state, event)`、`wire: { viewSchema, view }`；
  - `apply` 遇到畸形数据时必须返回原 `state`（禁止抛异常导致投影停止）；无变化时复用原引用。
- **`appendPluginRecord`（experimental）**：
  - `#appendRecord` 为私有字段，绑定宿主 `Session` 类；外部插件若调用，必须从宿主进程动态解析 `@deepseek-ai/dsh-session-store` 实例。

---

## 4. 权限预设与审批（`dsh-user-approval` / `ui-permission-presets`）

- **源码位置（DSH 仓）**：`packages/client/ui-permission-presets/`
- **DSH 原生权限预设**：`read-only`、`workspace-write`、`danger-full-access`、`auto`。
- **`approvalPolicy = 'never'` 陷阱**：
  - 在 `danger-full-access`（Operator Mode）等不询问策略下，调用 `ctx.approval.request()` 会直接返回 `'unavailable'`（而非 `'allowed-once'`）。
  - 插件必须在处理 `session/request_permission` 前先读取当前权限预设/审批策略，不能将 `'unavailable'` 一律视为拒绝。

---

## 5. `@deepseek-ai/dsh-subagent`（子代理委派）

- **源码位置（DSH 仓）**：`packages/subagent/subagent/README.zh.md`、`packages/subagent/subagent-acp/src/index.ts`
- **关键契约**：
  - 子代理初始任务以 `role: 'user'` 且 `source.kind === 'agent-message'` 到达（而非 `source.kind === 'user'`）。
  - 进程内 `spawn` 子代理支持 `agentOptions` 指定不同 `provider` / `model` / `reasoningEffort`；进程外 `subagent-acp` 子代理 `inheritsParentContext = false` 且不支持 `agentOptions`。
  - **命名导出约束**：Cordis 插件包必须使用命名导出（`export const name`、`export const inject`、`export function apply`），使用默认导出会导致加载器丢失 `inject` 元数据。

---

## 6. Client 扩展与槽位边界（`packages/client/`）

- **源码校验**：`src/client/index.js` 禁止 `require('@deepseek-ai/dsh-client-*')` 内部包。
- **可选服务注入**：`sessions`、`conversation` 不应放入 Client 根 `inject`（应通过 `ctx.get` 或嵌套注入按需获取）。
- **渲染零侵入**：避免 shadow 原生槽位（如 `usage`、`conversation.chat.node`、审批/决策卡片），防止与宿主组件重复渲染或产生无效选项。
