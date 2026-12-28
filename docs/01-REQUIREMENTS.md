---
id: dsh-antigravity-acp-requirements
title: '01 — 产品需求梳理、演进脉络与核心约束'
status: final
version: 0.2.0
audience: [human, agent]
depends_on: [README.md]
updated: 2026-12-28
---

# 01 — 产品需求梳理、演进脉络与核心约束

> 返回 [文档集总索引](README.md) ｜ 下一篇：[02 — 生态竞品调研与架构决策记录](02-ECOSYSTEM-AND-ADR.md)

---

## 1. 产品定位与核心价值

`@pianner/dsh-antigravity-acp` 是面向 **DeepSeek Harness（DSH）** 的**官方 Google Antigravity CLI（`agy acp`）专精轻量集成插件**。

在 DSH 生态中，接入本机 `agy` 能力的核心诉求不是将其改造成廉价的通用 API 反代，而是让用户能够在熟悉的 DSH 工作台内，以**接近 Zed / JetBrains IDEA / VS Code 官方 ACP 客户端的标准体验**直接驱动本机已登录的 Antigravity Agent：

1. **零额外鉴权与合规安全**：直接复用本机官方 `agy` 登录态，通过标准 ACP（JSON-RPC over stdio）通信，不触碰 OAuth 令牌，不破坏服务条款边界。
2. **发挥双方各自所长**：完整保留 `agy` 原生工具、内置插件（如 `agy-fast`）、规则与多模型（Gemini / Claude / Orchestrator）推理能力，同时通过精选回环 MCP 桥接入 DSH 独有的交互卡片、Session 检索、Goal/Timeline、Worktree 及全模型 Subagent 调度能力。
3. **长期可用且足够克制**：在日常笔记本高频合盖休眠、网络/代理切换、多会话并行、插件热重载等真实环境下保持稳定抗卡死，且对 DSH 原生界面保持零侵入。

---

## 2. 从 `v0.1.0` 到 `v0.2.0` 的演进脉络

### 2.1 `v0.1.0` 已奠定的基础能力
在 `v0.1.0`（含历史 `DESIGN-lifecycle` v6 终审落地）中，插件已验证并交付了核心基础框架：
- 每会话持久化绑定 `agySessionId`（基于 `@deepseek-ai/dsh-storage-domain` 与进程级 `storageGate`）；
- 会话内原地热切 `agy` 模型与 `thought_level`（按 base model 折叠推理档位并支持优雅降级）；
- 回环 HTTP MCP 桥（`dsh_tools` 永久屏蔽重叠文件/终端/搜索工具 + `dsh_subagents` 全模型委派；后者只对非 Orchestrator 模型挂载）；
- Subagent 入口兼容（识别 `source.kind === 'agent-message'`，允许主会话向 `antigravity-acp/*` 委派子代理）；
- 基于官方 `agy usage --json` 的 SWR 磁盘/内存配额胶囊（零空会话探测）；
- 面向 `file://` Markdown 链接的流式重写与会话级 `/compact` 透传；
- 公开包规范化命名 `@pianner/dsh-antigravity-acp` 与 `scripts/check.mjs` 静态边界守卫。

### 2.2 真实使用中暴露的六大核心痛点（`v0.2` 重构动因）

| # | 痛点现象 | 深层根因 | `v0.2` 解决方向 |
|---|---|---|---|
| **T1** | **合盖休眠、IP 漂移、切网或 `agy` 无响应后会话假死，甚至迫使重启 DSH** | 缺少休眠跳变探测、IP/代理错误归因与双段看门狗；`cancel` 无响应时 `waitForExit()` 无界阻塞；`discover()` 同步等待会通过 `Promise.all` 卡死整个 DSH 模型菜单，且缺少明确的状态标识（正常/缓存/断连/异常）。 | SWR 非阻塞目录（带 `Cached` 角标）+ 休眠跳变检测 + 首包 20s / 运行期 120s 双段看门狗 + 零副作用透明重连 + 有界强杀释放锁 + 清晰状态胶囊。 |
| **T2** | **重启、图片 offload 或首轮失败后误报 `ACP_HISTORY_DIVERGED` / `ACP_DUPLICATE_PROMPT`** | `v0.1.0` 使用 `sha256(message.content)` 的 `lastUserSignature` 强校验；且在 `session.prompt()` 执行**前**就提前推进了 `forwardedUserCount`。 | 废除内容哈希，改为基于 `Message.id` 的 `lastForwardedMessageId` 两阶段提交游标，兼容宿主独立压缩。 |
| **T3** | **DSH 全权限预设下工具仍被拒绝、审批繁琐或与 `/permission` 割裂** | 误将 `approvalPolicy === 'never'` 行为等同于 `'unavailable'` 或盲目放行；开启 `--dangerously-skip-permissions` 后导致会话内切换 `read-only` 失效；缺少流畅的无审批路径。 | 精确映射 DSH 原生权限预设（在 `danger-full-access` 下真正做到无审批零弹窗）与 fail-closed 策略，默认通过 `onPermission` 动态响应 `/permission` 0 重启切换。 |
| **T4** | **原生渲染冲突（决策选项重复 3 变 6）与用量/上下文指标失真** | Client 侧存在 `usage` 槽位 shadow 与 `conversation.chat.node` 注册；Host 连发真实计费与合成上下文两个 `usage` chunk 污染原生缓存命中率。 | 彻底移除全部原生槽位覆盖与 `chat.node` 注册；Host 只发真实 `billedUsage`，实时状态与上下文 `used/size` 走独立状态通道。 |
| **T5** | **`agy` 工具执行过程黑盒化且思考区混杂碎屑** | `▸ [tool]` 文本直接插入 `reasoning` 块中，且存在 `interaction_<hex8>` 占位调用噪声；DSH 侧与子代理调用方拿不到结构化执行摘要。 | 过滤占位噪声，分离思考与执行摘要，沉淀 `<= 2 KiB` 的 `lastSummary`，dock 展示极简实时状态胶囊。 |
| **T6** | **跨家族守卫机制过重且依赖脆弱私有 API** | `v0.1.0` 通过 `session/event` 微任务 + `appendPluginRecord`（拼接 `app.asar` 路径绕过私有字段 `#appendRecord`）+ `saveSelection` FIFO 实现即时回滚，维护成本高且升级脆弱。 | 收敛为极薄 `agent/pre-step` 拦截器（单会话拉回 + 清晰 `LlmError`），彻底删除 `notice.js` 与 `appendPluginRecord` 依赖。 |

---

## 3. 八条不可违背的核心产品约束（红线）

以下约束贯穿 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) 的全部模块设计，任何实现细节不得与之冲突：

| 编号 | 约束名称 | 验收标准 |
|---|---|---|
| **P1** | **纯官方 ACP，零类反代特征** | 仅走官方 `agy acp` 与 `agy usage --json`；零 OAuth 令牌操作、零账号池、零 MCP 停泊架空原生工具、零 `utility()` 后台裸模型调用、零无谓空会话探测。 |
| **P2** | **抗卡死与故障隔离** | 每会话独立进程；模型菜单 0ms 命中缓存（冷启动前台等待 `<= 2.5s`）；单会话卡死在有界时间内必释放锁与资源，绝不影响其他会话或阻塞热重载。 |
| **P3** | **合盖休眠与断网丝滑自愈** | 休眠唤醒后不盲发半开连接；复用进程零活动失败最多自动重建重发 1 次；首轮/中途零活动失败绝不推进游标导致 `ACP_DUPLICATE_PROMPT`。 |
| **P4** | **去指纹与安全恢复** | 彻底移除 `lastUserSignature` 哈希校验；`resume` → `load`（带回放门禁）两级恢复；瞬态故障保留 `agySessionId`，确认失效时不静默覆盖。 |
| **P5** | **同家族自由切，跨家族清晰守卫** | `antigravity-acp` 内任意模型与 `thought_level` 随时原地热切；已锚定会话跨家族切换在 `agent/pre-step` 阻断并拉回当前会话；Subagent 自由委派任意 `antigravity-acp/<model>`。 |
| **P6** | **DSH 风格权限与安全默认** | 尊重 `read-only` / `workspace-write` / `danger-full-access` / `auto` 预设；严格保持 `approvalPolicy === 'never'` 的 fail-closed 语义，绝不绕过 `auto-review`。 |
| **P7** | **可观测与上下文透明** | 过滤 `interaction_<hex8>`；沉淀结构化 `lastSummary`（同步服务于交接与 Subagent 回传）；原生 `usage` 保留真实缓存命中，状态胶囊 0 延迟反映活跃工具与 `used/size`（含 `/compact` 后即时刷新）。 |
| **P8** | **零侵入 DSH 原生渲染** | Client 侧零 `conversation.chat.node`、零 `usage` shadow、零 `conversation.input.model.label` 抢占、零决策/审批/问答卡片覆盖；模型展示纯数据驱动且不堆砌冗余选项。 |

---

## 4. 明确的非目标边界（Explicit Non-Goals）

为防止架构膨胀与定位偏移，`v0.2` 明确**不做**以下事项：
- **不做通用多 Agent 接入平台**：不适配 Claude Code / Codex / Kimi 等其他 CLI，不引入独立 sidecar 守护进程或外部 SQLite 审计平台。
- **不做自研聊天流节点卡片**：不在 `conversation.chat.node` 自绘工具调用卡、Diff 卡或 Plan 卡。
- **不做多账号管理与号池轮换**：不提供账号切换器、自动换号或凭证托管功能。
- **不替换 DSH 全局 `AgentFactory` 或 `ctx.compaction`**：保持与其他官方及第三方插件完全和平共存。
- **不支持非本机部署（Remote / Non-Localhost Host）**：`agy acp` 与回环 MCP 桥严格限定在 localhost 环境运行。
- **不桥接 DSH Agent Teams 任务板**：不把 `team_task_*`、DSH 原生 `subagent` / `subagent_fork` 工具桥接给 agy，也不做团队成员模型选择。ACP 会话的「开启智能体团队协作」只保存 DSH 的 `team/mode`，agy 主代理拿不到团队任务工具；多模型编排由 agy 自带的 Orchestrator（planner + executor 配对）与 agy 原生子代理承担，需要跨模型家族委派时用 `dsh_subagents` 的 `start_subagent`（可显式指定 `provider` / `model` / `reasoningEffort`）。

## 5. v0.3 范围调整（2026-12-18）

- 原 P8 / 非目标中的「零 `conversation.chat.node`」是 v0.2 的约束。v0.3 起允许**自有新 key** 的只读 conversation chat node 来呈现 ACP 工具活动（`antigravity-tool-activity`），并允许经 `appendPluginRecord` 写 `plugin:antigravity-acp/tool-activity` 仅日志事件。
- 原意「禁止 shadow 原生槽位 / 卡片」不变：仍禁止覆盖 `tool-call` 等原生 key、`usage` shadow、`conversation.input.model.label` 抢占与任何决策/审批/问答卡片；工具活动节点纯展示、无审批/重试/执行。
- **DSH 回退只提示、不锁死会话**：回退后 `rebaseBindingAfterRewind` 重锚游标，继续同一个 agy 会话，并在状态胶囊提示「Antigravity ACP 模式不支持回退」；agy 上下文实际未回退。不自动 fork、不拒发。
- **首次确认后接管旧 Antigravity ACP 会话**：读旧插件 `sidecar.sqlite` 的 bindings；首次经 `shell.overlay` 弹窗确认，确认后才自动写 binding、切换模型；首次 `stream()` 由 `legacyTakeover.promptOrdinal` 转游标，继续原 agy 会话。无设置开关、无逐条选择；确认后不再提示。

- **reasoning 档位失配的自动防护**：DSH 会在 `prepareCall` 预检时用 `resolveModel()` 的 reasoning 目录严格校验；不匹配抛 `UNSUPPORTED_REASONING_EFFORT`，且此刻已 claim 的用户消息会被 DSH 吞掉。`resolveModel()` 保持逐模型精确；`prepareCall` 用 `withDispatchCompatibleReasoning` 返回宽容档位（真实集合 ∪ low/medium/high/xhigh/max/minimal/off）让预检放行；`applySelection` 再按 agy 活会话的 `thought_level` 降级。接管复制 effort 按当前目录校验/降级。不提供手动「重新检查 ACP」。

- **DSH fork 接入 agy session/fork**：fork 子会话（`isSeeded` + `inheritedEventCount`）在首次 `stream()` 时找到父 ACP binding，调用 ACP `session/fork` 建立子 binding（`forkedFrom`），游标设为继承的 prompt 数，只转发新 prompt；找不到父会话返回 `ACP_FORK_SOURCE_NOT_FOUND`，不跨家族。
- **原生命令与计划只读快照**：agy 的 `available_commands_update` 与 `plan` / `plan_update` 记录为 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan` 仅日志事件，并用自有只读节点 `antigravity-commands` / `antigravity-plan` 展示；prompt 原样交给 agy，不拦截同名 DSH 命令、不进模型上下文、不触发审批。
- **默认 dangerous 免审批配置**：`Config.dangerouslySkipPermissions` 默认 true，`acpArguments` 追加 `--dangerously-skip-permissions`；显式设为 false 时不传，由 DSH `/permission` 的 `onPermission` 裁决。`agy` 的 `mode` 选项有意不暴露。
- **无启动指纹门禁**：binding 只按 DSH session id + `agySessionId` / cwd 关联；`sandbox` / `stripHostProxyEnv` / `dangerouslySkipPermissions` / `AGY_PATH` 等启动环境变化只重启进程、resume 同一个 agy 会话；旧适配器 `launchFingerprint` 不参与接管比较。

- **默认 dangerous 与受限 `/permission` 的一致性**：`dangerouslySkipPermissions` 默认 true，但会话显式进入受限预设（`read-only` / `workspace-write` / `auto` / `custom`）或 `approvalPolicy === 'never'` 时，插件对该会话自动关闭该参数并重建 ACP 进程，禁止静默绕过 DSH 权限边界；状态与诊断显示 `permissionBypassed`，每次 `onPermission` 决策保留审计记录。
- **诊断与会话级数据目录恢复**：设置页提供「Antigravity 会话诊断」，可查看 binding 摘要/在线状态/最近错误/`agyHome`，在运行中安全保护下 `reconnect`（409 除非显式 force）、用 binding 记录的 `agyHome`（含 XDG 覆盖）持久化恢复（`useRecordedAgyHome`，直到 `clearRecoverState`）、以及用 `session/list` 探活远端会话。
- **Orchestrator 原生编排优先**：选中 agy Orchestrator 模型时不挂 `dsh_subagents` MCP 桥，委派只走 agy 原生 `invoke_subagent`，避免被 DSH Agent Teams 接管；agy 原生子代理不继承 DSH 的 MCP 工具（无 Timeline 等）属预期取舍。普通模型保留 `dsh_subagents` 跨家族/多模型委派。模型切换（Orchestrator ↔ 普通）关闭并重开同一 agy 会话以更新桥，不新建会话。
- **并发与状态边界**：同一 Session 同时只允许一个运行中 prompt；`reconnect` 默认保护活跃轮次；自动重连冷却按 session 记录；`RuntimeStatusService` 状态表有界（200 条，优先回收空闲无订阅条目）。

- **DSH 0.4.0-rc.1 兼容（2026-12-28）**：版本对齐 DSH `0.4.0-rc.1`（插件 `0.4.0-rc.1.1`），依赖 cohort 同步 Cordis `4.3.0` / Schemastery `3.21.0`；compaction checkpoint 识别真实 `compact-checkpoint`；`settings.section` 带 module 归属以在 0.4 插件页显示；不引入 0.4 新增的多目录工作区/辅助模型等能力。
