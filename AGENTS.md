---
id: dsh-antigravity-acp-agents-guide
title: 'AGENTS.md — @pianner/dsh-antigravity-acp 工程协作指南'
status: final
version: 0.2.0
audience: [agent, human]
source_of_truth: true
updated: 2026-12-24
---

# AGENTS.md — `@pianner/dsh-antigravity-acp`

> 本文档为面向 AI 编程代理与开发者的**机器优先路由指南**。完整背景、设计细节与宿主契约请按需查阅 [文档集总索引](docs/README.md)。

---

## 1. 运行环境与常用命令

- **技术栈**：Pure ESM（`"type": "module"`），Node.js `>=22.19`，零构建直跑（`src/` 直接执行）。
- **目标宿主**：DeepSeek Harness `0.3.0-rc.4`（精确版本，`engines.dsh = 0.3.0-rc.4`）+ 官方 `agy acp >=1.5.28`（`@agentclientprotocol/sdk@2.9.1`）。
- **版本规则（参考 `@zaimokuza/dsh-acp-adapter`）**：插件版本 = DSH 的完整版本（含 `rc.N` 后缀）+ 插件迭代号，例：DSH `0.3.0-rc.4` → 插件 `0.3.0-rc.4.1`。`engines.dsh` 与 DSH peerDependencies 固定为对应 DSH 的精确版本；同一 DSH 版本上的改动递增最后一段。`0.1/0.2` 为旧独立编号。
- **常用命令**：
  - 安装依赖：`npm ci`
  - 完整检查（manifest、patch、Client 边界、语法与全部单测）：`npm run check`
  - 仅运行单元测试：`npm test`

---

## 2. 按需文档路由（不要全量通读）

1. 修改宿主交互逻辑（模型目录、审批、子代理、存储、压缩）前，必读 [docs/03-DSH-CONTRACTS.md](docs/03-DSH-CONTRACTS.md)。
2. 实施具体模块改造前，按模块定位查阅 [docs/04-ARCHITECTURE-v0.2.md](docs/04-ARCHITECTURE-v0.2.md) 与 [docs/06-IMPLEMENTATION-AND-VERIFICATION.md](docs/06-IMPLEMENTATION-AND-VERIFICATION.md)。
3. 遇到“为何不采用 MCP 停泊 / 替换 AgentFactory / 自研聊天卡片”的架构疑问时，查阅 [docs/02-ECOSYSTEM-AND-ADR.md](docs/02-ECOSYSTEM-AND-ADR.md)。
4. 核对历史遗留缺陷与审计闭环依据时，查阅 [docs/05-AUDIT-v0.1-TO-v0.2.md](docs/05-AUDIT-v0.1-TO-v0.2.md)。

---

## 3. 代码架构拓扑（`v0.2` 基线 + `v0.3.0-rc.4.1` 增补）

- `src/host/index.js` — Cordis 命名导出入口（`name`、`inject`、`apply`）、路由注册与串行有界 teardown。
- `src/host/adapter.js` & `catalog.js` — `LlmAdapter` 主干、SWR 非阻塞模型目录、每会话进程池、两阶段游标与零副作用透明重连。
- `src/host/native-session.js` & `acp-process.js` — 单会话 `agy acp` 状态机、休眠跳变感知、双段看门狗、有界强杀、`stderr` 环形缓冲、DSH 权限裁决与 `loadSession` 回放门禁。
- `src/host/binding-store.js` — `dsh-storage-domain` 持久化（`bindings` / `context_windows` / `quota_cache` / `catalog_cache`）与进程级 `storageGate`（`globalThis[Symbol.for(...)]`）。
- `src/host/model-family-guard.js` — 极薄 `agent/pre-step` 跨家族切换守卫（阻断时仅拉回当前会话模型，不写全局默认）。
- `src/host/process-updates.js` & `event-mapper.js` — `interaction_<hex8>` 过滤、思考/正文分离与 `<= 2 KiB` 结构化 `lastSummary` 生成。
- `src/host/runtime-status.js`, `diagnostics.js` & `quota-service.js` — 基于 `ctx.connection.fetch` 的 `/api/antigravity-acp/status`（JSON/NDJSON）、`/api/antigravity-acp/diagnostics`（binding 摘要、reconnect、恢复、探活）与 `/api/antigravity-acp/quota`（SWR）。
- `src/host/agy-state.js` — `HOME` / `XDG_DATA_HOME` / `XDG_CONFIG_HOME` 数据目录快照及恢复 env override。
- `src/host/fork-source.js` — DSH fork 继承前缀解析、prompt 游标与事件摘要匹配。
- `src/host/acp-snapshots.js` & `tool-activity.js` — agy 原生命令/plan 与 ACP 工具活动的有界只读快照。
- `src/host/dsh-tool-bridge.js` & `subagent-bridge.js` — 回环 HTTP MCP 桥（`127.0.0.1` + Bearer Token），职责互斥无重叠；`dsh_tools` 始终仅暴露精选非重叠工具，`dsh_subagents` 只在非 Orchestrator 模型挂载。
- `src/host/compact-command.js` — 会话级 `/compact` 透传与看门狗保护。
- `src/client/index.js` — 零内部依赖的单文件 Web/Desktop UI 扩展（`window.__ModuleLoader__.load`）。
- `scripts/check.mjs` & `tests/*.test.js` — 静态边界守卫与 `node:test` 测试套件。

---

## 4. 工程红线（Boundaries）

### Always（必须遵守）
- 任何代码或 manifest 改动收尾前必须运行 `npm run check` 且全部通过。
- `cordis.patch.yml` 中带 scope 的包名必须加引号：`name: '@pianner/dsh-antigravity-acp'`。
- Host 入口必须使用具名导出（`export const name`、`export const inject`、`export function apply`），绝不使用 `export default`。
- `listModels()` 必须保持 SWR 缓存 0ms 响应，目录变更通过 `ctx.emit('llm/models-updated', PROVIDER)` 发布。
- 游标更新（`lastForwardedMessageId` / `forwardedUserCount`）必须采用两阶段提交（仅在收到首个有效 `session/update` 或 `prompt` 正常结束时推进）。
- 所有 `SubprocessHandle.waitForExit()` 调用必须附带有限 `AbortSignal` 超时上限，绝不允许无界等待阻塞 `dispose()` 或 `BindingStore.close()`。
- 保留的 `sessionProjections`（如 `antigravityAcpTurnUsage`）必须具备 `stateSchema`、`stateVersion`、纯同步不抛错的 `apply(state, event)`，并在无变化时复用原状态引用。
- ACP 工具活动只经 `plugin:antigravity-acp/tool-activity` 仅日志记录与自有 key `antigravity-tool-activity` 的只读节点呈现；不得进入 surface，不得发 `tool-call` StreamChunk。
- 选中 Orchestrator 模型时不得挂载 `dsh_subagents` MCP 桥（委派走 agy 原生 `invoke_subagent`）；普通模型才挂载。模型在 Orchestrator ↔ 普通切换时须重开 ACP 进程保持同一 agy 会话并更新桥；`sessionMeta.subagentBridgeRequested` 记录当前模式。
- agy 原生命令与计划只经 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan` 仅日志记录与自有 key `antigravity-commands` / `antigravity-plan` 的只读节点呈现；prompt 原样交 agy，不拦截同名 DSH 命令、不进模型上下文。
- DSH fork 子会话（`isSeeded` + `inheritedEventCount`）首次 `stream()` 必须走 ACP `session/fork` 并写 `forkedFrom`；普通 fork 不写 `parentSession`，需用继承 prefix 摘要匹配父 binding；无父 binding 抛 `ACP_FORK_SOURCE_NOT_FOUND`，不得走新会话路径。agy 1.6.1 无历史 fork 游标：继承 prefix 之后父会话若还有 user/assistant message 抛 `ACP_FORK_POINT_UNSUPPORTED`，只允许最新状态 fork。
- 诊断路由 `GET/POST /api/antigravity-acp/diagnostics` 只读列出 binding 摘要并可 `reconnect`/`recoverState`；`agyHome` 是可选 binding 字段，只在用户触发恢复时作为 env override，不得自动改 HOME。
- 权限决策审计写 `plugin:antigravity-acp/permission` 仅日志事件；仍只回 `allow_once`/`reject_once`。
- **不保存、不比较 launch/env 指纹**：启动环境/配置变化只重启进程、保留 binding 并 resume 同一个 `agySessionId`；旧插件 `launchFingerprint` 不参与接管比较。
- DSH rewind 只有 DSH surface 效果：遇 `dsh-rewind` 标记时重锚游标、继续同一个 agy 会话，并在状态胶囊提示「Antigravity ACP 模式不支持回退」；不得拒发锁死会话，也不得静默 fork。
- 旧 Antigravity ACP 会话首次接管必须先弹确认（`shell.overlay`），确认后才 `autoAdopt()` 写 `legacyTakeover` 可选 binding 字段；不加设置开关、不提供逐条选择。

### Ask First（先确认再动）
- 新增运行时依赖，或修改 `package.json` 中的 `dsh` / `engines` 字段。
- 修改 `BindingStore` 的 `version`、布局（`single` / `per-record`）或删除已有表键。
- 调整 `Config` 暴露给用户的设置项集合。

### Never（绝对禁止）
- **禁止**在 `src/client/index.js` 中 `require('@deepseek-ai/dsh-client-*')`，或将 `sessions`、`conversation`、`modelDirectories` 放入 Client 根 `inject`。
- **禁止**在 Client 侧 shadow 原生 `conversation.chat.node` key（如 `tool-call`）、`conversation.input.model.label`、原生 `usage` 槽位以及任何决策/审批/问答卡片；允许以**自有新 key**只读呈现自有数据（如 `antigravity-tool-activity`）。
- **禁止**将 `approvalPolicy === 'never'` 或 `preset === 'auto'` 直接等同于无审批自动放行；**禁止**调用宿主私有方法 `ctx.approval.effectivePolicy()`；**禁止**将 `permissionPresets` 放入 Host 根 `inject`（须通过 `ctx.get?.('permissionPresets')` 可选读取）。
- **禁止**新增 `agent/request` 监听器，或调用已弃用的 `eventAt()` / `snapshotEvents()` / `ownEvents()`。**唯一例外**：`src/host/adapter.js` 可通过 `@deepseek-ai/dsh-session-store` 的公开导出 `appendPluginRecord` 写 `plugin:antigravity-acp/*`（`tool-activity` / `commands` / `plan`）的 `ignorable` 仅日志记录；不得写 surface 或原生 `tool/call`。
- **禁止**对 `agy acp` 承接非对话 `purpose` 的 `utility()` 后台请求，或实施任何形式的 OAuth 令牌提取、多账号号池、MCP 停泊架空原生工具等类反代逻辑。
- **禁止**提交本机绝对路径（含用户家目录或应用安装路径）、凭据、令牌或临时调试文件。

---

## 5. Git 提交与变更规范

- 采用 Conventional Commits：`type(scope): short summary`（例如 `feat(session): add sleep-wake reconnect and two-stage cursor`）。
- 架构或契约调整须同步更新 [docs/](docs/README.md) 对应文档与 `CHANGELOG.md`。
- `UNSUPPORTED_REASONING_EFFORT` 是 DSH 在 `adapter.prepareCall` 预检阶段抛出的错误（发生在 `step/start` 之后，已 claim 的用户消息会被吞掉）：`resolveModel()` 保持逐模型精确，但 `prepareCall` 必须用 `withDispatchCompatibleReasoning` 返回宽容档位（真实集合 ∪ low/medium/high/xhigh/max/minimal/off），再由 `applySelection` 按 agy 活会话的 `thought_level` 用 `resolveTargetEffort` 降级。不要再加手动「重新检查」当作解法；接管复制 effort 仍按当前目录校验/降级。
