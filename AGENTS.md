---
id: dsh-antigravity-acp-agents-guide
title: 'AGENTS.md — @pianner/dsh-antigravity-acp 工程协作指南'
status: active
version: 0.4.0-rc.1.3
audience: [agent, human]
source_of_truth: true
updated: 2026-12-29
---

# AGENTS.md — `@pianner/dsh-antigravity-acp`

> 本文档为面向 AI 编程代理与开发者的**机器优先工程边界与文档路由指南**。完整系统设计见 [docs/DESIGN.md](docs/DESIGN.md)，文档地图见 [docs/README.md](docs/README.md)。

---

## 1. 运行环境与常用命令

- **技术栈**：Pure ESM（`"type": "module"`），Node.js `>=22.19`，零构建直跑（`src/` 直接执行）。
- **目标宿主与版本策略**：DeepSeek Harness `^0.4.0-rc.1`（在 `0.4.0-rc.1` 基准核验，自动容错 `0.4.x` 小版本）+ 官方 `agy acp >=1.5.28`（已在 `1.6.5` 核验，`@agentclientprotocol/sdk@2.9.1`）。本插件定位为 **`agy` 专用适配器**（不做通用多 Agent ACP 客户端）；插件版本号维持 `<基准 DSH 版本>.<插件迭代号>`（当前 `0.4.0-rc.1.3`）。
- **常用命令**：
  - 安装依赖：`npm ci`
  - 完整检查（manifest、patch、Client 边界、文档链接与防泄漏、JS 语法及全部单测）：`npm run check`
  - 仅运行单元测试：`npm test`

---

## 2. 按需文档路由（不要全量通读）

1. **全局架构、目标/非目标、核心不变量与 ADR**：[docs/DESIGN.md](docs/DESIGN.md)
2. **协议连接、休眠自愈、看门狗、有界回收与错误归因**：[docs/design/01-protocol-and-lifecycle.md](docs/design/01-protocol-and-lifecycle.md)
3. **存储、两阶段游标、多目录/附件、Fork/Rewind 与旧会话接管**：[docs/design/02-session-cursor-and-recovery.md](docs/design/02-session-cursor-and-recovery.md)
4. **SWR 模型目录、思考档位容错（防吞消息）与跨家族守卫**：[docs/design/03-catalog-and-model-routing.md](docs/design/03-catalog-and-model-routing.md)
5. **DSH `/permission` 权限裁决、回环 MCP 桥与 Orchestrator 原生编排**：[docs/design/04-permissions-and-mcp-bridges.md](docs/design/04-permissions-and-mcp-bridges.md)
6. **真实用量解耦、有界只读卡片、流式状态与零侵入 Client UI**：[docs/design/05-observability-and-client-ui.md](docs/design/05-observability-and-client-ui.md)
7. **配置收敛、会话级 `agy` 沙箱、概述瘦身与对话框 UX**：[docs/design/06-composer-ux-and-config-simplification.md](docs/design/06-composer-ux-and-config-simplification.md)
8. **DSH 宿主与 `agy` 外部契约真源**：[docs/CONTRACTS.md](docs/CONTRACTS.md)
9. **合规基线、DoR/DoD 门禁与升级 SOP**：[docs/STANDARDS.md](docs/STANDARDS.md)
10. **宿主边界契约、安全策略与插件管理器概述**：[PLUGIN-CONTRACT.md](PLUGIN-CONTRACT.md)、[SECURITY.md](SECURITY.md)、[docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.zh.md](docs/DETAIL.zh.md)

---

## 3. 工程红线（Boundaries）

### Always（必须遵守）
- 任何代码、manifest 或文档改动收尾前 **MUST** 运行 `npm run check` 且全部通过。
- `cordis.patch.yml` 中带 scope 的包名 **MUST** 加引号：`name: '@pianner/dsh-antigravity-acp'`。
- Host 入口 **MUST** 使用具名导出（`export const name`、`export const inject`、`export { Config }`、`export async function apply`），绝不使用 `export default`。
- `listModels()` **MUST** 保持 SWR 缓存 0ms 响应，目录变更经 `ctx.emit('llm/models-updated', PROVIDER)` 发布。
- 游标更新 **MUST** 采用两阶段提交（仅在收到首个实质活动帧或 `prompt` 正常完成时推进；控制帧、瞬时 `⚠` 重连噪声及零副作用带内报错均 **MUST NOT** 推进游标）。
- `AcpProcess` **MUST** 无条件确保子进程 `NO_PROXY` 与 `no_proxy` 包含 `localhost,127.0.0.1,::1`（防御宿主代理与 macOS 系统代理自动发现劫持回环 MCP 桥）；`NativeAcpSession.prompt()` **MUST** 经 `detectAgyInBandNotice()` 拦截 `agy` 带内 `⚠` 伪 `end_turn` 报错。
- 所有 `SubprocessHandle.waitForExit()` 与优雅 `session/close` **MUST** 绑定有限 `AbortSignal` 超时上限，绝不阻塞 `dispose()` 或 `BindingStore.close()`。
- 保留的 `sessionProjections`（`antigravityAcpTurnUsage`）**MUST** 具备 `stateSchema`、`stateVersion`、纯同步不抛错的 `apply(state, event)`，无变化时复用原引用。
- ACP 工具活动、命令目录与计划仅经 `plugin:antigravity-acp/*` 仅日志记录与自有 key（`antigravity-tool-activity` / `antigravity-commands` / `antigravity-plan`）的只读节点呈现；`adapter.js` **MUST** 通过命名空间导入 `import * as sessionStore` 防御性读取 `appendPluginRecord`。`EventMapper` 在新非占位 `tool_call` 处切分 `reasoning`/`text` 块并锚定稳定 `contentIndex`；Client 可选时间线交错投影 **MUST** 仅作用于含带 `contentIndex` 活动节点的会话、遇异常 fail-open 回退且停用全量清理。
- Orchestrator 模型 **MUST NOT** 挂载 `dsh_subagents` 桥也不注入 `_meta.antigravity.systemPrompt.append`（走 agy 原生 `invoke_subagent`）；普通模型挂载 `dsh_subagents`（4 个工具附加 `_meta['antigravity/alwaysLoad'] = true`，并在 `agy >= 1.5.26` 通过 `_meta.antigravity.eagerMcpServers` 声明 `['dsh_subagents']`；`dsh_tools` 保持 Lazy 并仅对 3 个 Timeline 工具附加 `alwaysLoad`）并按能力探测注入 One-Context 提示词（`maxDepth === 0` 或桥未挂载时不注入）；Orchestrator ↔ 普通切换时重开进程并保留同一 `agySessionId`。
- DSH fork 仅在父会话最新切点执行 ACP `session/fork`；无父 binding 抛 `ACP_FORK_SOURCE_NOT_FOUND`，较早切点抛 `ACP_FORK_POINT_UNSUPPORTED`。
- 多目录工作区经可选 `ctx.get?.('workspaceRegistry')` 解析附加目录，仅在 `agy` 公布 `additionalDirectories` 且列表非空时透传；目录变化保留同一 `agySessionId` 重连。
- DSH `FileBlock` 附件经可选 `attachments.fileHostPath()` 转 ACP `resource_link`（无本地路径时降级只读文本提示），不静默丢弃。
- **不保存、不比较 launch/env 指纹**；环境或配置变化仅重开进程并 resume 同一 `agySessionId`。
- DSH rewind 对 Antigravity ACP 会话默认禁用：Client 侧接管 `dshRewind` 按钮/命令面并隐藏单消息回退触发器，Host 侧遇到 `dsh-rewind` 分叉标记 fail-closed 拒绝并返回 `ACP_REWIND_UNSUPPORTED`（绝不伪装回退或静默 fork）。
- 旧 Antigravity ACP 会话接管须先经 `shell.overlay` 确认后才 `autoAdopt()`；`isLegacyAntigravityProvider()` 覆盖 `acp-*antigravity*` 命名。
- `resolveModel()` 保持逐模型精确，`prepareCall()` **MUST** 通过 `withDispatchCompatibleReasoning` 放宽调度档位防吞消息，再由 `applySelection()` 按活会话 `thought_level` 降级。

### Ask First（先确认再动）
- 新增运行时依赖，或修改 `package.json` 中的 `dsh` / `engines` 字段。
- 修改 `BindingStore` 的 `version`、布局（`single` / `per-record`）或删除已有表键。
- 调整 `Config` 暴露给用户的设置项集合或变更安全默认值。

### Never（绝对禁止）
- **禁止**在 `src/client/index.js` 中直接 `require` 未经 `dsh.client.inject` 声明的内部 `@deepseek-ai/dsh-client-*` 模块（仅限 `react`、`react-dom`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-store`），或将 `sessions`、`conversation`、`modelDirectories` 放入 Client 根 `inject`。
- **禁止**在 Client 侧 shadow 原生 `conversation.chat.node` key（如 `tool-call`）、`conversation.input.model.label`、原生 `usage` 槽位以及任何决策/审批/问答卡片。
- **禁止**将 `approvalPolicy === 'never'` 或 `preset === 'auto'` 视为无审批自动放行；**禁止**调用私有 `ctx.approval.effectivePolicy()`；**禁止**将 `permissionPresets` 放入 Host 根 `inject`。
- **禁止**新增 `agent/request` 监听器或调用已弃用的 `eventAt()` / `snapshotEvents()` / `ownEvents()`；除 `src/host/adapter.js` 防御性写 `plugin:antigravity-acp/*` 外，禁止在其他文件引用 `appendPluginRecord`。
- **禁止**承接非对话 `purpose` 的 `utility()` 后台请求，或实施任何 OAuth 令牌提取、多账号号池、MCP 停泊架空原生工具等类反代行为。
- **禁止**在仓库提交 `docs/archive/` 临时草稿、本机绝对家目录路径、凭据或令牌。

---

## 4. Git 提交与文档维护规范

- 采用 Conventional Commits：`type(scope): short summary`（例如 `feat(acp): support DSH 0.4 additionalDirectories and bounded session/close`），按逻辑关注点拆分为可独立通过 `npm run check` 的原子提交。
- 架构、契约或公共行为调整 **MUST** 同步更新 [docs/DESIGN.md](docs/DESIGN.md)、对应 `docs/design/*.md` 专题、[docs/CONTRACTS.md](docs/CONTRACTS.md)、[docs/DETAIL.md](docs/DETAIL.md)、[docs/DETAIL.zh.md](docs/DETAIL.zh.md) 与 [CHANGELOG.md](CHANGELOG.md)。
