---
id: design-04-permissions-and-mcp-bridges
title: '专题四：DSH 权限裁决矩阵、回环 MCP 桥与 Orchestrator 原生编排'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题四：DSH 权限裁决矩阵、回环 MCP 桥与 Orchestrator 原生编排

> 上一篇：[专题三：模型目录与路由](03-catalog-and-model-routing.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ 下一篇：[专题五：可观测性与 Client UI](05-observability-and-client-ui.md)

**涉及源码**：`src/host/config.js`、`src/host/permission-policy.js`、`src/host/native-session.js`、`src/host/adapter.js`、`src/host/loopback-mcp-server.js`、`src/host/dsh-tool-bridge.js`、`src/host/subagent-bridge.js`

---

## 1. DSH 权限预设与安全裁决

### 1.1 配置精简与受限预设自动降级
`Config` Schema 保留 3 个 `.volatile()` 布尔键以兼容旧 YAML：`sandbox`（默认 `false`）、`stripHostProxyEnv`（默认 `false`）、`dangerouslySkipPermissions`（默认 `true`）；但插件设置页 **MUST** 仅展示 `stripHostProxyEnv` 1 项环境开关。权限完全收口到输入框 `DSH /permission`，`sandbox` 下沉为输入框左下角会话级芯片（见 [专题六](06-composer-ux-and-config-simplification.md)）；若用户手写 `dangerouslySkipPermissions: false` 仍作为全局硬锁生效。

为避免默认的 `--dangerously-skip-permissions` 静默绕过用户在会话内设置的受限权限，`AntigravityAcpAdapter.#effectiveSessionConfig(config, agent)` 在每次获取会话前动态裁决，并叠加会话级 `effectiveSandbox`：
- 当会话显式选择非 `danger-full-access` 的 DSH `/permission` 预设（`read-only` / `workspace-write` / `auto` / `custom`）或 `approvalPolicy === 'never'` 时，**MUST** 强制对该会话关闭 `dangerouslySkipPermissions`；
- `effectiveSandbox` 按 `sandboxOverrideBySession > binding.sandbox > 父会话（子智能体）> config.sandbox` 解析；`setSessionSandbox()` 仅回收目标会话的 live 进程，运行中返回 `409 ACP_TURN_IN_PROGRESS`，下一轮通过 `session/resume` 复用同一 `agySessionId`；
- `acquireSession` 检测到 `dangerouslySkipPermissions` 或 `sandbox` 任一 `configMismatch` 时，平滑关闭旧进程并用同一 `agySessionId` 重启（不丢绑定与上下文），后续在各 `/permission` 预设间切换均为 **0 重启实时生效**；
- `RuntimeStatusService` 与 `DiagnosticsService` 同步输出 `permissionBypassed`、`sandbox` 与 `canToggleSandbox` 标志向用户透明呈现当前状态。

### 1.2 `onPermission(request, rpcSignal)` 确定性裁决矩阵

读取可选预设 `preset = ctx.get?.('permissionPresets')?.current?.(session)` 与公开策略 `policy = approval.overrideOf(session) ?? approval.config?.policy ?? 'ask'`，按严格优先级裁决：

| 优先级 | 条件 | 返回结果 | 设计依据 |
|---|---|---|---|
| **1** | 命中 `interaction_<hex8>` 占位调用 | `cancelled` | 静默过滤噪声，不弹窗、不置 `permissionDenied` |
| **2** | `preset === 'danger-full-access'` | `allow_once`（若 agy 仅提供 `allow_always` 则兜底选 `allow_always`） | 对齐 DSH 全权限免弹窗语义 |
| **3** | `preset === 'read-only'` | `kind` 为 `read`/`search` → `allow_once`；其余（含空/未知）→ `reject_once` | 严守只读边界 |
| **4** | `policy === 'never'` | `reject_once` | 严格遵守 DSH `never -> rejected` fail-closed 语义 |
| **5** | `workspace-write` / `auto` / `custom` / 无预设且 `policy !== 'never'` | 调 `ctx.approval.request({ agent, toolName, callId, reason, signal })`，仅 `allowed-once` → `allow_once`，否则 `reject_once` | 不绕过 DSH `auto-review`；合并 `AbortSignal.any([promptSignal, rpcSignal])` 响应 `$/cancel_request` 即时撤回审批卡片 |

每次非占位决策均通过 `onPermissionDecision` 记录至内存诊断统计与 `plugin:antigravity-acp/permission` 仅日志审计事件；普通询问绝不映射 `allow_always`。

---

## 2. 回环 Streamable HTTP MCP 桥设计

本插件通过两个职责严格互斥的本地回环 MCP Server（仅 localhost 启用，监听 `127.0.0.1:0`，每会话独立随机 Bearer Token + `timingSafeEqual` 校验，单请求 ≤ 128 KiB，并发上限 8），经 ACP `mcpServers` 按会话注入给 `agy acp`（会话隔离，不修改用户 `mcp_config.json`）。

### 2.1 `dsh_tools`：精选非重叠 DSH 工具桥（`dsh-tool-bridge.js`）
- **白名单分组（`TOOL_GROUP_MATCHERS`）**：
  - 交互呈现：`render_ui`、`validate_dsh_ui`、`present`
  - 目标与任务树：`timeline_*`、`create_goal`、`update_goal`、`get_goal`
  - 会话与轨迹检索：`session_*`、`antigravity_*`
  - IDE 与调度诊断：`openidea`、`cordis_inspect`、`plugin_manager`、`schedule_*`、`mcp__playwright__load_tools`
- **永久屏蔽清单（`PERMANENT_BLOCKLIST`）**：
  - 与 `agy` 原生重叠：`read` / `write` / `edit` / `apply_patch` / `read_image` / `glob` / `grep` / `bash` / `terminal_*` / `web_search` / `web_fetch` / `skill`
  - 与 `dsh_subagents` 重叠或破坏边界：`subagent` / `subagent_fork` / `list_subagent_routes` / `delegate_with_choice` / `list_agents` / `send_message` / `wait_agent` / `enter_worktree` / `exit_worktree` / `run_code`
- **边界保护与桥接审计**：检测到 PTC 根（仅含 `run_code`）自动返回空工具集；工具目录总字节上限 `16 KiB`；单结果截断 `32 KiB`；单调用软超时 `165 s`；暴露 `activeCallCount` 供看门狗暂停保护；所有工具执行仍经过 DSH 自身 `ctx.tools.execute` 审批与沙箱管线，并经 `onAudit` 写入 `plugin:antigravity-acp/bridge-call`（脱敏入参、结果摘要与耗时）。
- **Timeline 协同（Eager 核心工具 + 静态指引）**：当非子代理会话的 DSH 工具列表同时暴露 `timeline_tree` 与 `timeline_tasks`（启用 `@deepseek-ai/dsh-timeline`）时，`timeline_tree`、`timeline_tasks`、`timeline_pull` 在 `tools/list` 中携带 `_meta: { 'antigravity/alwaysLoad': true }`（约 `2.7 KiB`，其余工具包括 `timeline_read`、`timeline_reply`、`render_ui` 仍保持 Lazy 以控制常驻上下文），同时 `openDshToolBridge` 导出静态 `DSH_TIMELINE_SYSTEM_PROMPT_APPEND` 并在 MCP `initialize` `instructions` 中补充引导，经 `NativeAcpSession.start()` 合并注入 `_meta.antigravity.systemPrompt.append`（同时覆盖普通模型与 Orchestrator 模型）。

### 2.2 `dsh_subagents`：单一 DSH One-Context 子代理桥（`subagent-bridge.js`）
- 暴露 4 个简洁工具：`list_dsh_models`、`start_subagent`（支持任意 `provider` / `model` / `reasoningEffort`）、`send_subagent_message`、`subagent_status`；4 个工具在 `tools/list` 中统一携带 `_meta: { 'antigravity/alwaysLoad': true }`（总 schema ~2 KiB），同时当 `agy >= 1.5.26` 时在 `session/new` / `resume` / `load` / `fork` 携带 `_meta.antigravity.eagerMcpServers: ['dsh_subagents']`（参考 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的 `AntigravityAcpSupport.ts`），使 `mcp_dsh_subagents_*` 直接进入 `agy` 顶层工具声明，与内置 `invoke_subagent` 平级可见并省去每轮额外 `read_file` 或 `call_mcp_tool` 懒加载往返消耗（`dsh_tools` 仍仅对 3 个 Timeline 工具附加 `alwaysLoad`，避免大目录常驻上下文消耗额度）。
- **ACP 系统提示词级 One-Context 约束**：当 `agy acp` 在 `initialize` 中声明 `agentCapabilities._meta.antigravity.systemPrompt.append === true` 且本会话已挂载 `dsh_subagents`（仅非 Orchestrator 模型）时，`NativeAcpSession.start()` 自动将 `DSH_SUBAGENT_SYSTEM_PROMPT_APPEND` 经 `session/new` / `session/resume` / `session/load` / `session/fork` 的 `_meta.antigravity.systemPrompt.append` 注入系统提示词，并配合 MCP `instructions` 明确要求所有子代理委派一律使用 `mcp_dsh_subagents_start_subagent`（无论派发给 `dsf-1214` 等跨家族模型还是 `antigravity-acp/gemini-4-hydrogen` 等同家族低成本模型），禁止误调黑盒且高额度消耗的 `agy` 内置 `invoke_subagent` / `define_subagent` / `manage_subagents` / `run_workflow` / `swarm`，且不盲目为简单单轮读写拆分 subagent。
- **物理拦截边界**：`agy` 官方权限模型（`session/request_permission`）不覆盖 `invoke_subagent`。若用户在极端场景需要物理级硬阻断，可自行在用户级 `~/.gemini/config/hooks.json` 或仓库级 `.agents/hooks.json` 配置 `PreToolUse` hook；插件遵循零侵入原则，不静默修改外部 `hooks.json`（避免影响 Orchestrator 与独立终端 `agy`）。
- `subagentRecordsBySession` 在 Adapter 级别跨进程重连保留，重连不丢失子代理句柄；`settle()` 自动读取子代理绑定中的 `lastSummary` 作为 `executionSummary` 回传给主代理；同样暴露 `activeCallCount` 保护看门狗，并经 `onAudit` 写入 `plugin:antigravity-acp/bridge-call` 审计记录。

---

## 3. Orchestrator 原生编排深度集成（`orchestrator-policy.js` / `orchestrator-telemetry.js`）

`agy` 的 Orchestrator 模型（`isOrchestratorModel(model)` 匹配 `/orchestrator/i`，如 `gemini-pro-orchestrator-neon` / `gemini-pro-orchestrator`）内置 **Planner + Executor** 双阶段闭环；在 `agy acp` 中，两者分别运行在不同底层模型与两套独立 KV Cache 池上。

### 3.1 `orchestratorSubagentPolicy` 三档子智能体策略（默认 `restrict`）

| 策略 | `dsh_subagents` | `_meta.antigravity.systemPrompt.append` | 行为与适用场景 |
|---|---|---|---|
| **`restrict`（默认）** | **不挂载** | 注入 `ORCHESTRATOR_RESTRICT_SYSTEM_PROMPT_APPEND` | 收敛为 Planner ↔ Executor 双阶段闭环，默认禁止隐式 `invoke_subagent` / `swarm`（仅用户显式要求、`browser`、生图或批量图片审计放行），避免黑盒套娃烧额度与 KV Cache 抖动 |
| **`dsh-bridge`** | **挂载（`includeSystemPrompt: false`）** | 注入 `ORCHESTRATOR_DSH_BRIDGE_SYSTEM_PROMPT_APPEND` | 禁止原生黑盒 `invoke_subagent`，明确不以子智能体替代 Executor，仅将确需独立可续跑/跨家族的子任务统一桥接至 `mcp_dsh_subagents_*` |
| **`native`** | **不挂载** | 无 | 兼容旧行为：保留 `agy` 原生子智能体调用 |
| **普通模型（Gemini / Claude 等）** | **挂载（Eager `alwaysLoad`）** | 注入 `DSH_SUBAGENT_SYSTEM_PROMPT_APPEND` | 统一走 `mcp_dsh_subagents_start_subagent` 纳入 DSH One-Context 树 |

- **协议边界与策略同步**：`session/request_permission` 不拦截 `invoke_subagent`，插件也坚持不修改外部 `hooks.json`；`restrict` / `dsh-bridge` 通过 `systemPrompt.append` 约束并在运行态统计 `nativeSubagentCalls` 审计提示。切换 `orchestratorSubagentPolicy` 仅对 `orchestratorPolicyKey` 变化的 Orchestrator 会话重建连接，**不重启**普通模型会话；同时在 `#modeChangeSink` 中屏蔽 Orchestrator 内部 `plan` 切换向 DSH `ctx.planMode` 的反向镜像，避免误锁外部会话。
- **P0 优先级通知透传**：DSH `timeline` 通过 `agent.inject()` 写入的 `source.kind === 'timeline-priority'` 通知被 `isPromptMessage` 纳入可转发消息游标（仅非子代理会话），但不触发 `isSteerMessage` 回合中打断，避免 P0 变更强行取消正在执行的 `agy` 回合，而是在当前回合结束后随下一步自然送达 `agy`。
