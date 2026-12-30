---
id: dsh-antigravity-acp-design
title: '@pianner/dsh-antigravity-acp 系统设计文档'
status: active
version: 0.4.0-rc.1.5
target_host: 'DeepSeek Harness ^0.4.0-rc.1 (verified on 0.4.0-rc.1 / 0.4.1-alpha.1)'
upstream_protocol: 'Official agy acp >=1.5.28 (verified on 1.6.5, @agentclientprotocol/sdk@2.9.1)'
updated: 2026-12-30
---

# `@pianner/dsh-antigravity-acp` 系统设计文档

> **文档规范声明**：本文档参照 Google Engineering Design Doc 与 Apache Hadoop Specification 结构编写。文中 **MUST / MUST NOT / SHOULD / MAY** 遵循 RFC 2119 规范语义。各核心子系统的协议状态机、数据结构与边界矩阵独立成章，见 [design/](README.md#文档地图)。

---

## 1. 背景与定位（Context & Scope）

DeepSeek Harness（DSH）的主对话运行时以无状态模型流接口 `LlmAdapter` 为核心抽象；而 Google Antigravity CLI（`agy`）通过 `agy acp` 原生提供基于 stdio JSON-RPC 的 **Agent Client Protocol（ACP v1）有状态服务端**，内置完整的工具执行、技能、规则、模型路由、上下文压缩与会话持久化能力。

`@pianner/dsh-antigravity-acp` 的职责是在 **localhost DSH** 与本机官方 **`agy acp`** 之间建立一层**轻量、专精、可恢复、零侵入**的协议适配层，使用户在 DSH 界面内直接复用既有 `agy` 登录态与原生 Agent 能力，同时保留 DSH 独有的工作台交互体验（多目录工作区、权限预设、UI 卡片、Timeline、OpenIDEA、跨模型家族子代理）。

### 1.1 目标（Goals）
- **G1 — 纯正官方 ACP 客户端**：严格遵循 ACP v1 stdio 协议与官方 `agy usage --json`，完整保留 `agy` 原生工具、技能、钩子、插件与真实提示词缓存命中率。
- **G2 — 故障隔离与抗假死**：每活跃会话独立 `agy acp` 子进程；覆盖笔记本合盖休眠、网络切换、进程挂死与 Cordis 热重载场景，所有等待与清理操作均有明确时间上界。
- **G3 — 稳定会话连续性**：支持同家族任意模型与思考档位热切、两阶段游标防重发/防吞消息、DSH 0.4 多目录 `additionalDirectories`、文件附件 `resource_link`、DSH fork → ACP `session/fork` 以及旧插件会话无损接管。
- **G4 — DSH 原生体验与安全对齐**：遵循 DSH `/permission` 预设与 `never` fail-closed 语义；零覆盖 DSH 原生 UI 槽位；通过最小精选回环 MCP 桥补齐 DSH 独有工具，避免与 `agy` 原生工具冲突。
- **G5 — 跨小版本容错**：版本号沿用 `<基准 DSH 版本>.<迭代号>`（`0.4.0-rc.1.3`），同时 `engines.dsh` 与 DSH `peerDependencies` 声明 `^0.4.0-rc.1`，在 `0.4.x` 线内具备小版本升级容错与实验 API 防御降级能力。

### 1.2 非目标（Non-Goals）
- **NG1 — 不做通用多 Agent 接入平台**：仅专精 `agy acp`，不适配 Codex / Claude Code / Devin / CodeBuddy / OpenCode，不自建半 GB 级的独立 SQLite 旁路审计库。
- **NG2 — 不做 MCP 工具停泊续轮或反代**：不架空 `agy` 原生工具，不提取/托管 OAuth 令牌，不做多账号号池轮换，`LlmAdapter.stream` 不承接宿主非对话后台 `utility()` 请求，仅在可选 `webSearchDrivers` 服务触发时拉起独立临时只读进程 `web-search-driver.js`（`sandbox: false`、`dangerouslySkipPermissions: false` + 严格只读 `onPermission` 白名单）执行单次搜索并立即销毁进程。
- **NG3 — 不替换 DSH 全局运行时插槽**：不注册全局 `AgentFactory`，不使用已弃用的 `agent/request`，不覆盖原生 `tool-call` / `usage` / `conversation.input.model.label` / 审批卡片。
- **NG4 — 不桥接 DSH Agent Teams 任务板**：不暴露 `team_task_*` 或原生 `subagent` / `subagent_fork` 给 `agy`；会话内多智能体编排由 `agy` 原生 Orchestrator（`invoke_subagent`）承担，跨家族委派由单一 `dsh_subagents` 桥承担。
- **NG5 — 不支持非本机远端宿主部署**：进程拉起、回环 MCP 桥与诊断/配额路由严格限定在 localhost 环境。

### 1.3 外部参考来源（References）
- **DSH 插件与架构谱系**：主要工程基线参考 [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native)（MIT），并参考 [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter)、[`dsh-bundle-antigravity-acp`](https://github.com/AlaIchhe/dsh-antigravity-acp) 与 `dsh-connect-workbuddy` 的 DSH 宿主接入范式。
- **`agy` 专用 ACP 生态实践**：`120s` 控制面超时、进展看门狗与无条件回环 `NO_PROXY`（含 `::1`）参考 [`zacbemis/pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider)；`-32603` 瞬时错误重试、丢失模型与带内 `⚠` 伪 `end_turn` 拦截参考 [`stablyai/orca`](https://github.com/stablyai/orca)、[`weijiafu14/dsh-agy-native`](https://github.com/weijiafu14/dsh-agy-native) 与 [`SenCha930511/omp-antigravity-acp-provider`](https://github.com/SenCha930511/omp-antigravity-acp-provider)；`_meta.antigravity.eagerMcpServers` 与磁盘满归因参考 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code)；长思考取消与 `config_option_update` 语义参考 [`zed-industries/zed`](https://github.com/zed-industries/zed)。具体源码文件与采纳细节见 [专题一](design/01-protocol-and-lifecycle.md)。

---

## 2. 系统全景架构与模块拓扑

### 2.1 系统架构图

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness Host (^0.4.0-rc.1)"]
    LLM["LlmRuntime / models.catalog()"]
    LOOP["dsh-agent-loop + agent/pre-step"]
    WS["workspaceRegistry (0.4 Multi-Dir)"]
    ATT["attachments (Image + FileBlock)"]
    PERM["permissionPresets (opt) + approval"]
    SUB["dsh-subagent (spawn)"]
    STORE["dsh-storage-domain"]
    FETCH["ctx.connection.fetch (Web + Electron IPC)"]
  end

  subgraph HOST["@pianner/dsh-antigravity-acp Host (Pure ESM)"]
    ADAPTER["AntigravityAcpAdapter<br/>SWR Catalog · Session Pool · 2-Phase Cursor"]
    GUARD["ModelFamilyGuard<br/>Thin agent/pre-step Lock"]
    BSTORE["BindingStore<br/>bindings · windows · quota · catalog"]
    SESSION["NativeAcpSession<br/>2-Stage Watchdog · Permission · Tool Detail"]
    PROC["AcpProcess<br/>stdio JSON-RPC · Stderr Ring · Bounded Kill"]
    MCP1["dsh_tools MCP Bridge (127.0.0.1)"]
    MCP2["dsh_subagents MCP Bridge (127.0.0.1; non-Orchestrator)"]
    INSPECT["Cross-Session Inspect Tools + redact.js"]
    CTRL["RuntimeStatus · Diagnostics · Quota · LegacyTakeover · /compact"]
  end

  subgraph AGY["Official Local CLI (agy >=1.5.28, verified 1.6.5)"]
    AGYACP["agy acp (1 process / active session)"]
    AGYUSAGE["agy usage --json"]
  end

  subgraph CLIENT["Client Extension (src/client/index.js)"]
    LOCK["input.dock: Family Lock & Rewind Guard"]
    SANDBOX["input.left: Sandbox Chip"]
    DOCK["composer.dock: Status Pill"]
    RING["input.right: Quota Bolt"]
    TURN["assistant-actions: Unified Turn Usage"]
    NODES["chat.node (own keys): tool-activity · plan · commands · model-switch"]
    INTERLEAVE["conversation.view/flow: Defensive Timeline Interleaver (fail-open)"]
    SET["plugins.bundle.config + shell.overlay"]
  end

  LLM <--> ADAPTER
  LOOP <--> ADAPTER
  LOOP --> GUARD
  ADAPTER --> WS
  ADAPTER --> ATT
  ADAPTER --> BSTORE --> STORE
  ADAPTER --> SESSION --> PROC <--> AGYACP
  SESSION --> PERM
  SESSION --> MCP1
  SESSION -->|"ordinary models only"| MCP2 --> SUB
  ADAPTER --> INSPECT
  CTRL --> ADAPTER
  CTRL --> AGYUSAGE
  FETCH <--> CTRL
  CLIENT <--> FETCH
```

### 2.2 模块职责映射表

| 模块文件 | 职责边界 | 所属专题 |
|---|---|---|
| `src/host/index.js` | Cordis 具名导出入口（`name` / `inject` / `Config` / `apply`）、路由注册、串行有界 teardown | 总览 / 专题一 |
| `src/host/config.js` | Schemastery `.volatile()` 配置（3 项开关）与全链路超时常量 | 专题一 / 专题四 |
| `src/host/acp-process.js` | `agy acp` 子进程封装、双轨断连、无条件回环 `NO_PROXY`、`additionalDirectories` / `_meta.antigravity`（`systemPrompt.append` + `eagerMcpServers`） / `session/close` / `fork` / `list`、8 KiB `stderr` 环形缓冲、`forceTerminate()` | [专题一](design/01-protocol-and-lifecycle.md) |
| `src/host/native-session.js` | 单会话状态机、双段看门狗、统一回合生命周期（`prompt`/`compact`）、`loadSession` 回放门禁、两步切模、优雅 `session/close` | [专题一](design/01-protocol-and-lifecycle.md) |
| `src/host/permission-policy.js` | DSH 权限预设与审批裁决矩阵（`evaluatePermissionRequest` / 占位过滤 / 审计回调） | [专题四](design/04-permissions-and-mcp-bridges.md) |
| `src/host/elicitation-bridge.js` | ACP `elicitation/create` (`form`) 与 DSH `ctx.userQuestions.ask()` 双向桥接（单/多选、布尔、数值、文本、确认） | [专题四](design/04-permissions-and-mcp-bridges.md) |
| `src/host/dynamic-commands.js` | 按会话将 `agy` `available_commands_update` 动态注册进 `agent.ctx.commands`（跳过保留/冲突命令） | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/errors.js` & `redact.js` | `agy` 专用错误码表（`-32000` / `-32002` / `-32603 CatalogNotReady` & `session_busy` / 磁盘满 `ACP_STORAGE_FULL` / 明确额度耗尽 `ACP_QUOTA_EXCEEDED` / `429`/`5xx`/`UNAVAILABLE` / `ACP_DISPOSED` / `ACP_REWIND_UNSUPPORTED` / 脱敏 `stderr`）、带内 `⚠` 伪 `end_turn` 拦截器（`ACP_MEDIA_BUDGET_EXCEEDED` / `ACP_CORRUPTED_THOUGHT_SIGNATURE` 等）与共享脱敏裁剪工具 | [专题一](design/01-protocol-and-lifecycle.md) |
| `src/host/binding-store.js` | `dsh-storage-domain` 四表持久化、宽容 Zod Schema、进程级 `storageGate` | [专题二](design/02-session-cursor-and-recovery.md) |
| `src/host/adapter.js` | `LlmAdapter` 主干、有界进程池（默认上限 `4`）与休眠探测、有界会话审计表（200 条 LRU）、阶段化 `streamWithConfig` 与防御性日志记录 | [专题二](design/02-session-cursor-and-recovery.md) / [专题三](design/03-catalog-and-model-routing.md) |
| `src/host/catalog-manager.js` | SWR 模型目录缓存（内存+磁盘）、后台单飞探活、2.5s 冷启动上界与模型上下文窗口管理（覆盖 `-vision` 路由） | [专题三](design/03-catalog-and-model-routing.md) |
| `src/host/model-utils.js` | 消息边界定位（`MessageId` + `compact-checkpoint`）、Rewind 标记检测、图片 + `FileBlock` (`resource_link`) 编码、Usage 归一化与 `scaleUsageToContextWindow()` | [专题二](design/02-session-cursor-and-recovery.md) |
| `src/host/fork-source.js` & `fork-resolver.js` | DSH fork 继承前缀解析、多候选消歧与最新切点门禁 | [专题二](design/02-session-cursor-and-recovery.md) |
| `src/host/agy-state.js` | `HOME` / `XDG_DATA_HOME` / `XDG_CONFIG_HOME` 快照与目录恢复覆盖 | [专题二](design/02-session-cursor-and-recovery.md) |
| `src/host/legacy-takeover.js` | 只读扫描 `@zaimokuza/dsh-acp-adapter` `sidecar.sqlite` 并经用户确认后接管 | [专题二](design/02-session-cursor-and-recovery.md) |
| `src/host/catalog.js` | `availableModels` 精确逐模型建档、`none/low/medium/high/xhigh/max` 映射与 `prepareCall` 宽容集 | [专题三](design/03-catalog-and-model-routing.md) |
| `src/host/model-family-guard.js` | 极薄 `agent/pre-step` 跨家族锁与 `acp-*antigravity*` 旧源识别 | [专题三](design/03-catalog-and-model-routing.md) |
| `src/host/loopback-mcp-server.js` | 共享本地回环 HTTP JSON-RPC MCP 传输基座（`127.0.0.1:0`、Bearer `timingSafeEqual` 鉴权、并发限制、`beginPrompt`/`close`） | [专题四](design/04-permissions-and-mcp-bridges.md) |
| `src/host/dsh-tool-bridge.js` | 精选非重叠 DSH 工具桥（白名单分组含 `antigravity_*`、永久屏蔽清单、宿主桥接调用审计 `bridge-call`，复用 `loopback-mcp-server.js`） | [专题四](design/04-permissions-and-mcp-bridges.md) |
| `src/host/subagent-bridge.js` | 全模型跨家族/同家族 One-Context 子代理桥（`alwaysLoad` + `eagerMcpServer` + `DSH_SUBAGENT_SYSTEM_PROMPT_APPEND` + `executionSummary` + `bridge-call` 审计；仅非 Orchestrator 挂载，复用 `loopback-mcp-server.js`） | [专题四](design/04-permissions-and-mcp-bridges.md) |
| `src/host/compact-command.js` | 按会话注册的 `/compact [focus]` 透传（覆盖 `-vision` 与全模型优先级，含 `{ global: true }` 遮蔽原生命令）与看门狗保护 | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/process-updates.js` & `event-mapper.js` | `interaction_<hex8>` 过滤、按新工具调用切分 `reasoning`/`text` 块与 `contentIndex` 追踪、`file://` 链接改写、`<= 2 KiB` `lastSummary` | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/tool-activity.js` & `acp-snapshots.js` | 有界只读快照（轻量 `tool-activity` ≤ 4 KiB、终态详尽 `tool-detail` ≤ 32 KiB 含脱敏入参/出参/Diff 及活跃工具看门狗查询、`bridge-call` ≤ 16 KiB、命令目录 ≤ 16 KiB、按轮隔离 Plan） | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/session-inspect-tools.js` | 同 workspace 鉴权的跨会话只读检查工具（`antigravity_session_list` / `antigravity_session_trace` / `antigravity_tool_call_read`）与轨迹折叠器 | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/usage-projection.js` | 单轮与会话累计真实用量投影（`antigravityAcpTurnUsage` `stateVersion: 2`） | [专题五](design/05-observability-and-client-ui.md) |
| `src/host/runtime-status.js`、`diagnostics.js`、`quota-service.js` | 基于 `ctx.connection.fetch` 的 `/status`（JSON/NDJSON）、`/diagnostics`（支持 `?sessionId=<id>` 及 `&includeTrace=1`）与 `/quota`（SWR） | [专题五](design/05-observability-and-client-ui.md) |
| `src/client/index.js` | 零内部依赖的单文件 Web/Desktop 扩展（跨家族发送前锁定、ACP 会话 Rewind 禁用接管、合并单轮真实用量胶囊、隐藏启动命令卡片、原生质感工具行、容错时间线交错投影、诊断与沙箱芯片、插件页配置表单） | [专题五](design/05-observability-and-client-ui.md) |

---

## 3. 核心系统不变量（Core Invariants）

所有代码变更 **MUST** 保持以下系统不变量（由 `scripts/check.mjs` 与 `tests/*.test.js` 持续守卫）：

1. **进程隔离不变量**：每个活跃 DSH Session **MUST** 绑定独立的 `AcpProcess`；任意单个进程挂死或崩溃 **MUST NOT** 影响其他会话或阻塞 DSH 主事件循环。
2. **有界终止不变量**：所有 `waitForExit()`、探针发现、取消等待与 `session/close` **MUST** 绑定有限 `AbortSignal` 超时；插件 `dispose()` **MUST** 在关闭 `BindingStore` 前完成全部子任务收敛。
3. **两阶段游标不变量**：binding 游标（`lastForwardedMessageId` / `forwardedUserCount`）**MUST NOT** 在收到首个实质活动帧（thought / text / tool / plan）或 `prompt` 正常完成前推进；控制帧（`usage_update` / `config_option_update` / `available_commands_update`）**MUST NOT** 推进游标。
4. **预检防吞消息不变量**：`resolveModel()` **MUST** 返回逐模型精确思考档位，而 `prepareCall()` **MUST** 返回宽容并集，防止 DSH 在 `step/start` 后抛 `UNSUPPORTED_REASONING_EFFORT` 吞掉已 claim 的用户消息；实际档位裁决由 `applySelection()` 在活会话上降级完成。
5. **权限最小化与 Fail-Closed 不变量**：`approvalPolicy === 'never'` **MUST** 映射为 `reject_once`；受限 DSH `/permission` 预设（非 `danger-full-access`）**MUST** 自动剥离 `--dangerously-skip-permissions` 并回落 `onPermission` 裁决。
6. **零侵入渲染与容错投影不变量**：Client 仅可消费 `dsh.client.inject` 声明的 `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-store`，**MUST NOT** 依赖未声明的内部 `@deepseek-ai/dsh-client-*` 模块，**MUST NOT** shadow 原生 `conversation.chat.node` key、`usage` 或 `conversation.input.model.label`；可选的 `conversation.view` (`chat`) / `conversation.chat.flow` 时间线交错投影 **MUST** 对非 Antigravity 会话零开销直通、遇异常或未知视图结构自动 fail-open 回退、且在插件停用时全量注销；`LlmAdapter.stream()` 在多步累计计费大于实时窗口占用时发射 `[billedUsage, contextUsage]` 解耦计费与压力，单步轮次仅发单条 `usage` chunk。
7. **跨小版本容错不变量**：宿主可选服务 **MUST** 走 `ctx.get?.(...)` 或独立 `ctx.inject([...])`；实验性 `appendPluginRecord` **MUST** 经命名空间防御性读取，缺失时静默降级而非阻断插件加载。

---

## 4. 核心子系统专题索引

每个核心关键机制的详细设计、状态机、数据结构与边界行为矩阵见以下独立专题章节：

1. **[专题一：ACP 协议连接、休眠自愈、看门狗与有界生命周期](design/01-protocol-and-lifecycle.md)** — 进程隔离、无条件回环 `NO_PROXY`、时钟跳变探测、120s 控制面与 180s/300s（工具/压缩期 600s）双段看门狗、零副作用/瞬时错误透明重连、有界 `session/close` 与 `forceTerminate()`、`agy` 专用错误与带内 `⚠` 归因矩阵。
2. **[专题二：去指纹存储、两阶段游标、多目录/附件、Fork/Rewind 与旧会话接管](design/02-session-cursor-and-recovery.md)** — `BindingStore` 宽容 Schema 与 `storageGate`、`MessageId`/`compact-checkpoint` 边界解析、DSH 0.4 `additionalDirectories` 与 `FileBlock` (`resource_link`)、`session/fork` 切点保护、DSH rewind 禁用与 fail-closed 拦截、旧 `sidecar.sqlite` 只读接管。
3. **[专题三：SWR 非阻塞模型目录、思考档位容错与跨家族守卫](design/03-catalog-and-model-routing.md)** — 三级目录缓存与 2.5s 冷启动上界、逐模型 `availableModels` 建档与 `none..max` 降级梯子、`prepareCall` 防吞消息机制、极薄 `agent/pre-step` 守卫。
4. **[专题四：DSH 权限裁决矩阵、回环 MCP 桥与 Orchestrator 原生编排](design/04-permissions-and-mcp-bridges.md)** — `dangerouslySkipPermissions` 与受限 `/permission` 自动降级、4 档预设裁决优先级、`dsh_tools` 永久屏蔽表与 Timeline Eager/静态 `systemPromptAppend` 协同、`timeline-priority` 通知透传，以及 `dsh_subagents` 按模型动态门控。
5. **[专题五：真实用量解耦、有界工具活动快照、流式状态与零侵入 Client UI](design/05-observability-and-client-ui.md)** — `billedUsage` 单发、`antigravityAcpTurnUsage` 投影、`ToolActivityTracker` 4 KiB 裁剪、Plan/Commands 快照、`/status` NDJSON、`/quota` SWR、`/diagnostics` 与 Client 槽位规范。
6. **[专题六：配置收敛、会话级 `agy` 沙箱、概述瘦身与对话框精细 UX](design/06-composer-ux-and-config-simplification.md)** — 设置页收敛至 1 项环境开关、方案 B 输入栏会话级沙箱芯片与 `409` 并发保护、7 态底栏与 Bento 双指标卡会话面板、配额去圆环预警色、零发版本地打包安装与 HMR 窗口期风险约束。

---

## 5. 安全、隐私与风控模型（Security, Privacy & Compliance）

- **本机边界**：`deployment.js` 以 `isLoopbackHost(webServer.host)` 校验部署范围；非 localhost 部署拒绝启动 `agy acp`、拒绝挂载回环 MCP 桥，且所有 HTTP 路由返回 `403 ACP_NON_LOCALHOST_DISABLED`。
- **回环 MCP 鉴权**：`dsh_tools` 与 `dsh_subagents` 仅绑定 `127.0.0.1:0` 临时端口，每个会话生成独立随机 Bearer Token 并使用 `timingSafeEqual` 校验；单请求体限制 `128 KiB`，并发调用限制 `8`。
- **零凭据触碰与合规姿态**：不读取、不复制、不代理任何 Google OAuth 令牌或刷新凭据；认证完全委托本机官方 `agy` CLI；拒绝宿主后台 `utility()` 杂项调用，避免异常空会话与类反代遥测特征。
- **权限安全边界**：`Config.dangerouslySkipPermissions` 默认 `false`（安全优先、遵循 DSH `/permission` 与审批流程；仅在显式配置 `cordis.patch.yml` 时开启 `--dangerously-skip-permissions`），且任何显式受限的 DSH `/permission` 预设或 `approvalPolicy === 'never'` 均自动剥离 `--dangerously-skip-permissions` 并回落 DSH 审批与审计日志。
- **会话级沙箱边界**：`--sandbox` 不在设置页全局暴露，改由输入栏芯片按会话控制；子智能体继承父会话或全局默认值且不可交互放宽。切换仅在空闲态生效（运行中 `409 ACP_TURN_IN_PROGRESS`），只回收目标会话进程并复用同一 `agySessionId`，不影响其他会话。
- **隐私脱敏门禁**：`scripts/check.mjs` 自动拦截源码与文档中的本机绝对家目录路径；诊断接口不返回令牌或文件内容。

---

## 6. 架构决策记录（ADRs & Alternatives Considered）

| ADR | 决策 | 否决的备选方案与原因 |
|---|---|---|
| **ADR-001** | 锚定公开 `LlmAdapter` + 保留 `agy` 原生工具 | 否决 **MCP 工具停泊续轮**（架空 `agy` 原生工具/插件、跨步停泊遇休眠/长审批极易失步、具类反代风控信号）；否决 **替换全局 `AgentFactory`**（独占全局插槽、破坏生态共存）；否决 **已弃用 `agent/request`**（随 DSH 升级断裂） |
| **ADR-002** | `dsh-storage-domain` 轻量存储 + 有界只读日志卡片 | 否决 **自建独立 SQLite 旁路全量日志库**（如 `@zaimokuza/dsh-acp-adapter` 的 `activity_journal` 可膨胀至 500+ MB，且重复存储 `agy` 自身已有历史，引入空间回收与独立数据库运维负担） |
| **ADR-003** | 双轨委派：Orchestrator 走原生编排（不挂 `dsh_subagents`）；普通模型通过 `dsh_subagents` Eager 预加载 + ACP `_meta.antigravity.systemPrompt.append` 统一保持 DSH One Context | 否决 **全模型无条件挂载 DSH 委派/Teams 工具**（会抢占 Orchestrator 原生 `invoke_subagent` 编排语义）；否决 **静默改写用户 `~/.gemini/config/hooks.json`**（侵入全局环境并误伤 Orchestrator/终端 `agy`）。在普通模型下利用 `agy` 原生能力探测到的 `_meta.antigravity.systemPrompt.append` 与工具 `_meta['antigravity/alwaysLoad'] = true` 组合引导，无论子代理选用其他 DSH 供应商还是同家族 Antigravity 模型，均统一落为 DSH 可见子会话并消除 schema 懒加载往返消耗 |
| **ADR-004** | 同家族自由热切，跨家族在 `agent/pre-step` 锁定 | 否决 **同会话跨 provider 强切**（`agy` 内部工具轨迹未写入 DSH 原生 `tool/call`，跨家族切换必致上下文残缺与分叉）；同家族内通过 `setConfigOption` 原地热切，跨家族经 `dsh_subagents` 委派或新开 Session |
| **ADR-005** | 保留 `<基准 DSH 版本>.<迭代号>` 版本规则，但 `engines.dsh` 放宽为 `^0.4.0-rc.1` | 否决 **精确钉死单一小版本**（避免每个 `0.4.x` patch/rc 都被 `incompatible-version` 拒载强制重发）；配合 `appendPluginRecord` 命名空间防御性导入与 `@deepseek-ai/dsh-storage-domain` peer 外部化实现 `0.4.x` 线平滑容错 |

---

## 7. 兼容性、迁移与回滚设计（Compatibility, Migration & Rollback）

- **向后兼容存储**：`BindingStore` 保持 `version: 1` 与 `single` 布局，所有新增字段（`sandbox`、`lastForwardedMessageId`、`lastSummary`、`agyHome`、`useRecordedAgyHome`、`forkedFrom`、`legacyTakeover`）均为可选且带 `.catch(undefined)` 宽容兜底，旧版本落盘数据零迁移即可读取。
- **旧插件迁移**：支持只读扫描 `@zaimokuza/dsh-acp-adapter` 的 `dsh-acp/sidecar.sqlite`，经首次 `shell.overlay` 弹窗确认后写入本插件 binding 并降级旧 `reasoningEffort`；旧库只读不改，可随时切回旧插件零损失回滚。
- **停用与回滚**：插件停用时按序释放 `/compact` 命令、配额子进程、状态流、诊断服务、所有 `AcpProcess`（优雅关闭时发有界 `session/close`）及 `BindingStore`，不残留孤儿进程与界面元素，保留 DSH 原生会话日志与磁盘 binding。

---

## 8. 测试与验收策略（Testing & Verification Strategy）

### 8.1 自动化门禁（`npm run check`）
每次改动 **MUST** 通过 `npm run check`（`node scripts/check.mjs && npm test`）：
1. **静态守卫（`scripts/check.mjs`）**：校验 `package.json`、`cordis.patch.yml`、Client 模块 ID 与零原生槽位覆盖、禁止未声明的内部 `@deepseek-ai/dsh-client-*` 依赖、`appendPluginRecord` 单点限定、文档完整与本地链接有效性、本机绝对路径防泄漏及全量 JS 语法检查。
2. **单元测试矩阵（`tests/*.test.js`，195 用例）**：覆盖存储与游标恢复、休眠/看门狗（含活跃内部工具与压缩期放宽）/热重载生命周期、SWR 目录与冷启动空目录自愈、无条件回环 `NO_PROXY`、权限矩阵与会话级沙箱、Orchestrator 桥门控、ACP `_meta.antigravity.systemPrompt.append` / `eagerMcpServers` 与 `dsh_subagents` Eager 预加载、`agy` 专用带内 `⚠` 伪 `end_turn` 拦截与 `-32603 CatalogNotReady` 重试、`session/fork` 与切点保护、DSH rewind Client 接管禁行与 Host `ACP_REWIND_UNSUPPORTED` 拦截、`FileBlock` `resource_link` 与 `none/max` 档位、分段思考/时间线交错投影、跨家族发送前锁定、单轮计费合并、`tool-detail` / `bridge-call` 审计与跨会话只读检查工具、旧会话接管、诊断恢复与 Client 卸载清理。

### 8.2 实机与集成验收
- **真机协议 E2E（opt-in）**：`AGY_LIVE_E2E=1 node scripts/e2e-live.mjs`（连接本机真实 `agy acp` 验证建会话、目录发现、fork、`session/list`、`session/close`）。
- **隔离 DSH Web/Desktop 验收**：在独立 `DSH_HOME` 中链接插件，验证插件页启用/停用热重载、主设置与插件行配置渲染、`/status` / `/diagnostics` / `/quota` 路由、受限 `/permission` 切换、多目录工作区与旧会话接管弹窗。
