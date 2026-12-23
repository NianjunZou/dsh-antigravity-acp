---
id: dsh-antigravity-acp-ecosystem-adr
title: '02 — 生态竞品调研、执行切面论证与架构决策记录（ADR）'
status: final
version: 0.2.0
audience: [human, agent]
depends_on: [01-REQUIREMENTS.md]
updated: 2026-12-24
---

# 02 — 生态竞品调研、执行切面论证与架构决策记录（ADR）

> 上一篇：[01 — 产品需求梳理与核心约束](01-REQUIREMENTS.md) ｜ 返回 [文档集总索引](README.md) ｜ 下一篇：[03 — DSH `0.3.0-rc.4` 与 ACP 宿主契约真源](03-DSH-CONTRACTS.md)

---

## 1. 调研背景

在 DeepSeek Harness（`0.3.x`）生态中，围绕纯 ACP 协议（不含 OAuth 反代/号池方案）接入外部 Agent CLI 已演化出四种代表性架构范式。同时，生态内成熟模型插件（如 `dsh-connect-workbuddy`）与主流 IDE 的 ACP 客户端实现（Zed、JetBrains IDEA、VS Code）也在模型展示克制性与断网/休眠自愈上沉淀了关键工程经验。本章系统梳理横向对比结论，并沉淀为正式的架构决策记录（ADR）。

---

## 2. 生态竞品与四大范式横向对比

### 2.1 四大架构范式总览

| 范式 | 代表实现 | 核心宿主接入机制 | 工具执行归属与 UI 呈现 |
|---|---|---|---|
| **A. 纯 `LlmAdapter` + 原生工具（轻量化）** | `vaspike/dsh-antigravity-native`（`0.4.0`）<br>`@pianner/dsh-antigravity-acp`（`v0.1 → v0.2`） | `ctx.llm.registerAdapter()` + `agent/pre-step` + 轻量只读 HTTP 路由 | 保留 `agy` 原生工具自执行；`v0.2` 升级为结构化 `lastSummary` + dock 极简实时状态胶囊，零侵入原生渲染 |
| **B. `LlmAdapter` + MCP 工具停泊续轮** | `AlaIchhe/dsh-antigravity-acp`（`dsh-bundle-antigravity-acp@2.3.0`，基于 `KouzakiUmi`）<br>`dannndouglas/dsh-antigravity-acp`（`5.5.13`） | `LlmAdapter.stream()` + MCP 请求内存挂起（park）+ `RoundOrchestrator` 续轮状态机 | 禁用或架空 `agy` 原生工具，将所有工具调用停泊并转回 DSH 执行，吐出原生 `tool-call` 块 |
| **C. 替换全局 `AgentFactory`** | `pzc2004/dsh-frostfin`（`0.2.0`）<br>`GDWhisper/dsh-ntr`（`0.7.1`） | `ctx.agents.setFactory()` 独占 loop 插槽，按 preset 分发到 ACP 或影子原生 loop | 由 ACP 进程直接取代 DSH Agent Loop |
| **D. `agent/request` 接管 + 原生活动投影** | `zaimokuza-yoshiteru/dsh-acp-adapter`（`0.3.0-rc.2.1`） | `AcpStubAdapter` + `agent/pre-step` / `agent/request` / `StreamHandoff` 接管回合 | 保留原生工具执行；通过 `sessionProjections` + 自研 `conversation.chat.node` 卡片与 sidecar SQLite 渲染活动流 |

*(注：官方 `@deepseek-ai/dsh-subagent-acp` 与 `dsh-plugin-product-subagents` 专注 `ctx.subagents` 子代理委派通道，不负责主会话直连，定位与本插件互补。)*

### 2.2 关键工程维度深度对比

| 维度 | `dsh-bundle-antigravity-acp`（范式 B） | `@zaimokuza/dsh-acp-adapter`（范式 D） | `@pianner/dsh-antigravity-acp`（`v0.2` 目标态） |
|---|---|---|---|
| **多会话进程隔离** | 按账号共享常驻进程（单会话崩溃易连坐同账号会话） | 按会话/profile 管理运行时 | **每会话独立 `AcpProcess`**（带空闲 TTL 与 LRU 上限），故障绝对隔离 |
| **切模与游标机制** | `routeSystemFingerprint` 剥离模型/档位/瞬态上下文，热切免重放 | `agent/pre-step` 拦跨后端；支持交接与 `session/fork` | **废除内容哈希**，改用 `lastForwardedMessageId` 两阶段游标 + 剥离模型/档位锁 |
| **合盖/断网抗假死** | 跨步 MCP 停泊遇 180s 超时或合盖极易两边状态机失步，触发全量重放 | 取消宽限后关闭连接 | **休眠时钟跳变探测 + 首包 20s / 运行期 120s 双段看门狗 + 零副作用透明重建重发** |
| **审批体验** | 完全走 DSH 侧工具审批与沙箱 | 隐藏 DSH 权限预设，改用 Agent 菜单切 `auto`/`default` | **保留并精确映射 DSH 原生权限预设**，严格保持 `never -> rejected` 与 `auto-review` 边界 |
| **类反代风控风险** | **高**（剥离原生工具 + 灌入外部系统提示 + 停泊重放 + 多账号管理） | 低（标准 ACP 客户端行为） | **极低**（严格对标官方 IDE ACP 客户端，单账号，拒绝后台 `utility()` 与无谓空会话） |
| **长期维护复杂度** | 高（~800 行跨步停泊状态机 + 账号管理） | 极高（多 Agent 平台 + sidecar + 自研节点 UI + 已弃用 `agent/request`） | **低且收敛**（单协议专精、零构建、零原生槽位侵入） |

---

## 3. 专题剖析：`dsh-bundle-antigravity-acp`（范式 B）的利弊与风控边界

范式 B 之所以在社区中有代表性，是因为它用巧妙的“MCP 停泊续轮”绕开了 `LlmAdapter` 的单步边界：
- **核心收益**：DSH 原生工具卡、Diff/终端展示、原生沙箱与 `auto-review` 审批、以及跨模型完全透明的历史重放均天然可用。
- **结构性硬伤**：
  1. **丧失 `agy` 原生能力**：必须禁用或架空 `agy` 内置工具、内置插件与多步优化，使其退化为无状态 LLM 推理壳。
  2. **合盖与长耗时场景极易状态撕裂**：单个 `session/prompt` 横跨多个 DSH step，挂起的 MCP 请求一旦遭遇 Mac 合盖休眠、切网或超过 180s 的人工审批/长测试，两端状态机瞬间失步，只能强杀并全量重放历史。
  3. **显著的类反代风控信号**：剥离官方 Agent 工具链、注入完整第三方 Harness 提示词与工具目录、叠加长停泊与多账号轮换，在服务端遥测视角中与“订阅套壳反代（subscription arbitrage）”高度重合，存在较高的账号风控与封禁风险。

**借鉴取舍**：吸收其**剥离模型/档位锁的轻量游标思想**与对 `agy` 新版本特性的关注；**坚决不采用** MCP 停泊续轮、共享常驻进程与多账号池。

---

## 4. 外部优秀工程实践借鉴

### 4.1 借鉴 `dsh-connect-workbuddy`：优雅的模型展示与克制选项
通过审读本机 `dsh-connect-workbuddy` 实现与 DSH `0.3.0-rc.4` 的 `ModelSelect.tsx`，提炼出 4 条直接落入 `v0.2` 的准则：
1. **纯数据驱动 `LlmModelInfo.badge`，严禁抢占 `conversation.input.model.label`**：该槽位为全局 `single` 槽位，极易与其他插件发生 priority 冲突并吞掉其他 provider 的官方角标；DSH `0.3.0-rc.4` 原生支持在无占位时自动渲染 `LlmModelInfo.badge`。
2. **单模型至多 1 个短角标，绝不塞高频指标**：仅在目录降级时标示 `Cached / 缓存`（`warning` 语调），正常态保持留白；避免高频触发 `llm/models-updated` 引发宿主全量 `resolveModelInfo()`。
3. **聚合折叠 + `defaultEffort` 物化**：将 `-low/-medium/-high/-xhigh` 折叠进 DSH 原生 `reasoning.efforts` 二级菜单，并用 `defaultEffort` 固定默认档位；无思考模型（如 Orchestrator）直接省略 `reasoning` 字段。
4. **选项极简化**：不往模型菜单注入额外选项页，不做每模型独立开关，清洗 `description` 提升搜索可读性。

### 4.2 借鉴 Zed / JetBrains IDEA / VS Code 的 ACP 客户端抗断连实践
1. **将本地子进程存活与远端链路存活解耦**：休眠唤醒后本地 stdio 管道虽未断开，但远端连接往往已成 TCP half-open，须通过时钟跳变检测与短首包超时主动识别并平滑重建。
2. **严格遵守 ACP 协议取消与回放语义**：监听 JSON-RPC `connection.closed`；向审批层透传 `requestPermission` 的 `signal` 以响应 `$/cancel_request`；在 `session/load` 历史回放期间隔离运行态更新，避免旧工具事件污染实时 UI。

---

## 5. 架构决策记录（ADR）

### ADR-0001：采用纯 `agy acp` + 保留 `agy` 原生工具 + 零侵入原生渲染
- **状态**：Accepted（`v0.2` 基准决策）
- **决策**：
  1. 坚持官方 `agy acp` 协议直连，完整保留 `agy` 原生工具、技能与会话状态；仅通过回环 MCP 桥补充 DSH 独有能力与全模型 Subagent 调度。
  2. 不走 MCP 停泊续轮，不引入 OAuth 令牌操作或账号池，拒绝宿主非对话 `utility()` 后台调用。
  3. Client 侧绝不注册或覆盖 `conversation.chat.node`、`conversation.input.model.label`、原生 `usage` 槽位或任何决策/审批/问答卡片。（v0.2 口径；v0.3 起允许自有新 key 的只读工具活动节点，见 [01 §5](01-REQUIREMENTS.md) 与 [04 §9](04-ARCHITECTURE-v0.2.md)）
- **权衡**：`agy` 原生执行的工具不以原生 `tool/call` 节点进入 DSH 聊天流，改由“结构化 `lastSummary` + 独立实时状态胶囊”弥补可观测性与上下文透明度。

### ADR-0002：锚定 `LlmAdapter` + 极薄 `agent/pre-step` + `ctx.connection.fetch` 执行切面
- **状态**：Accepted（`v0.2` 审稿定型）
- **决策**：
  1. 执行主干锚定在 `LlmAdapter`（稳定的一等公开契约），绝不替换全局独占的 `AgentFactory`，绝不使用已弃用的 `agent/request`。
  2. 跨家族切模守卫收敛为极薄 `agent/pre-step` 拦截器（阻断时仅拉回单会话模型并抛 `LlmError`），彻底移除 `session/event` 微任务回滚与基于私有字段 Hack 的 `appendPluginRecord` / `notice.js`。
  3. 实时运行态（活跃工具、耗时、实时 `used / size`）与配额查询统一走 `ctx.connection.fetch` 路由（覆盖 Web 与 Electron IPC），与持久 Session 日志彻底解耦；`LlmAdapter.stream()` 仅发射真实 `billedUsage`，不再发射合成 `contextUsage` 污染原生 `tokenUsage` 投影。
- **收益**：彻底消除跨版本升级断裂风险、原生 UI 重影风险、磁盘日志膨胀风险与热重载死锁隐患。

### ADR-0003：Orchestrator 模型优先 agy 原生编排，不挂 `dsh_subagents` 桥
- **状态**：Accepted（2026-12-23）
- **背景**：旧 `@zaimokuza/dsh-acp-adapter` 把 DSH 的 `subagent` / `subagent_fork` / `team_task_*` 等 `TEAM_TOOLS` 桥接给 agy。实测选择 `gemini-pro-orchestrator-neon` 后，模型会调用这些 DSH 工具派生 DSH 子代理（`rm-developer` / `console-developer` 等），agy 自带的 `invoke_subagent` 原生编排被 DSH Agent Teams 取代。我们的新插件虽然已屏蔽 `subagent` / `team_task_*`，但仍无条件挂载 `dsh_subagents`（`start_subagent` 等）。
- **决策**：
  1. `isOrchestratorModel(model)` 匹配 `/orchestrator/i`；选中 Orchestrator 时 `#openBridges` 不启动/不传给 agy `dsh_subagents` MCP，只保留 `dsh_tools`（timeline / session / openidea / UI 卡片等）。
  2. 普通（非 Orchestrator）模型保留 `dsh_subagents`，用于跨模型家族/指定 DSH 模型的委派。
  3. 模型在 Orchestrator ↔ 普通之间切换时，关闭并用**同一个 `agySessionId`** 重开 ACP 进程，按新模式重新挂桥；`sessionMeta.subagentBridgeRequested` 记住会话模式。绝不新建 agy 会话或丢绑定。
  4. 仍不桥接 DSH Agent Teams 任务板（`team_task_*` 不在白名单，`subagent` / `subagent_fork` 在 `PERMANENT_BLOCKLIST`）。
- **权衡**：agy 原生 `invoke_subagent` 子代理运行在 agy 内部，不继承主会话 MCP 桥，不能使用 DSH Timeline / `render_ui` / `session_*` 等工具；Orchestrator 下要跨家族委派需切回普通模型或新开 Session。以「编排不被 DSH 桥抢占、保持 agy 原生 planner+executor 语义」优先。
- **验证**：`tests/permissions-and-subagents.test.js` Case 6 覆盖普通模型双桥、Orchestrator 仅 `dsh_tools`、来回切换保留同一 agy 会话；真实 agy 1.6.1 探针在挂载真实 `dsh_subagents` 桥时仍由 Orchestrator 调用两次原生 `invoke_subagent`、未调用 `start_subagent`。
