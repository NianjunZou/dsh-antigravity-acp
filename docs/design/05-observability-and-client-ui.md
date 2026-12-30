---
id: design-05-observability-and-client-ui
title: '专题五：真实计费解耦、有界工具活动快照、流式状态与零侵入 Client UI'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题五：真实计费解耦、有界工具活动快照、流式状态与零侵入 Client UI

> 上一篇：[专题四：权限与 MCP 桥](04-permissions-and-mcp-bridges.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ [文档总目录](../README.md) ｜ 下一篇：[专题六：配置收敛与会话级沙箱](06-composer-ux-and-config-simplification.md)

**涉及源码**：`src/host/event-mapper.js`、`src/host/process-updates.js`、`src/host/tool-activity.js`、`src/host/acp-snapshots.js`、`src/host/usage-projection.js`、`src/host/runtime-status.js`、`src/host/diagnostics.js`、`src/host/quota-service.js`、`src/host/compact-command.js`、`src/client/index.js`

---

## 1. 真实计费与上下文占用解耦

DSH 原生 `tokenUsage`（累计用量与缓存命中率）与 `contextPressure` 共读每条 `assistant/message` 流的最后一个 `usage` chunk，而 `agy` 的 `result.usage` 是单轮多步工具调用的累计计费（可远大于窗口容量），`usage_update.used` 才是实时上下文占用：
- **按需双 chunk 发射（`scaleUsageToContextWindow()`）**：单步轮次（计费 prompt ≤ `lastUsage.used`）仅发射单条 `billedUsage`；多步轮次（计费 prompt > `lastUsage.used`）依次发射 `[billedUsage, contextUsage]`，后者按比例缩放 prompt 桶至 `lastUsage.used` 并保留缓存命中率，使原生 `ContextMeter` 与 `compaction-basic` 不再误报 100% 或误触发自动压缩崩溃。
- **单轮与会话累计明细投影（`antigravityAcpTurnUsage`，`stateVersion: 3`）**：遵循 DSH Projection 契约（`stateVersion: 3`、Zod `stateSchema`、纯同步 `apply(state, event)`、无关事件返回原引用、`wire.view` 直传前端），按 DSH 完整轮次聚合真实 `billedUsage`（覆盖多 step 与 `-vision` 路由且避免会后总计双算），可选消费 `plugin:antigravity-acp/orchestrator-turn` 挂载该回合 **Planner / Executor 双角色增量明细**；同时结合 `orchestrator-telemetry.js`（Layer 1 ACP 状态机 + Layer 2 localhost 增量只读 `<agyHome>/.gemini/antigravity-cli/brain/<agySessionId>/.system_generated/logs/transcript_full.jsonl`，缺失时降级为 `acp-only`）驱动状态胶囊与 Bento 双轨卡。
- **实时上下文 `used / size` 走瞬态状态通道**：`usage_update` 实时推送到 `RuntimeStatusService`（`/api/antigravity-acp/status` NDJSON），由 composer dock 状态胶囊即时展示；浮层内清晰解释 ACP 真实上下文、多步累计计费、缓存命中率公式与 `/compact` 建议。

---

## 2. 轨迹降噪与有界只读快照（防存储膨胀）

本插件拒绝将原始百 KB 级工具输出落入外部数据库，通过三级有界裁剪兼顾“过程清晰可回看”与“磁盘零膨胀”：

### 2.1 分段思考/正文流（`event-mapper.js` & `file-links.js`）
- `agent_thought_chunk` → DSH 原生 `reasoning` 块；`agent_message_chunk` → DSH 原生 `text` 块，绝不向思考区插入 `▸ [tool]` 碎屑；
- 每次遇到新的非占位 `tool_call` 时标记断段，下一次 `reasoning`/`text` 自动开启新 `block`（`index++`），同时向 `ToolActivityTracker.observe()` 提供稳定的 `contentIndex` 锚点（同一 `toolCallId` 的后续 `tool_call_update` 不切段、不改写初始 `contentIndex`），使多步思考不再粘连成一大块；
- 经 `MarkdownFileLinkRewriter` 流式改写 `file://` Markdown 链接为 DSH 原生可点击本地路径；
- `ProcessTracker` 过滤 `interaction_<hex8>` 占位调用，轮次结束产出 `<= 2048` 字节的结构化 `lastSummary` 存入 `BindingStore`（服务于失效交接与子代理 `executionSummary`）。

### 2.2 仅日志只读卡片与跨会话审计（`tool-activity.js`、`acp-snapshots.js` & `session-inspect-tools.js`）
仅在 `src/host/adapter.js` 经命名空间防御性读取 `sessionStore.appendPluginRecord`（导出缺失时静默降级不阻断主流程）写入 `ignorable: true` 非 surface 日志记录（不进入 `deriveMessages()`，不消耗模型上下文）：

| 事件类型 | Client 节点 Key | 字节与条数硬上限 | 生命周期语义 |
|---|---|---|---|
| `plugin:antigravity-acp/tool-activity` | `antigravity-tool-activity` | 单事件 ≤ `4 KiB`；content ≤ `2 KiB` / 8 项；单文本 ≤ `1 KiB`；Diff `oldText`/`newText` 各 ≤ `512 B`；locations ≤ 5；摘要 ≤ 200 字 | 按 `toolCallId` 合并部分更新并按快照签名去重，首次写入锁定 `contentIndex` 并兼容 `CommandLine`/`Path`/`cwd` 等原生参数提取；turn 结束仍未到 `completed`/`failed` 的调用补本地派生 `ended: true`（显示「已中断」） |
| `plugin:antigravity-acp/tool-detail` | 仅跨会话审计/诊断 | 单事件 ≤ `32 KiB`；`rawInput` ≤ `8 KiB`、`rawOutput` ≤ `12 KiB`；content ≤ `12 KiB` / 12 项（文本/Diff 各 ≤ `4 KiB`）；locations ≤ 20；渐进降级裁剪优先保留入参、路径与错误 | 仅在终态（`completed`/`failed`/`cancelled`）或轮次结束（`ended: true`）发射且对敏感字段/Token 脱敏，解决前端轻量卡片丢参数与全量输出的问题 |
| `plugin:antigravity-acp/bridge-call` | 仅跨会话审计/诊断 | 单事件 ≤ `16 KiB`；`arguments` ≤ `6 KiB`、`resultText` ≤ `8 KiB`；对敏感键值与 Token 脱敏 | 在 `dsh-tool-bridge.js` 与 `subagent-bridge.js` 执行完成/失败时记录 `server`、`callId`、`toolName`、完整入参、耗时与结果摘要 |
| `plugin:antigravity-acp/plan` | `antigravity-plan` | 按条数/文本有界规范化 | 每轮开始清空 `activePlanId` 并按轮次生成独立 `planId` 锚定当前轮；`plan_removed` 携带同 `planId` 置 `kind: 'removed'` |
| `plugin:antigravity-acp/commands` | `antigravity-commands` | 最多 `200` 条且总字节 ≤ `16 KiB`（超限置 `truncated: true`） | 捕获早于 session 构造的 `available_commands_update`；仅同步内存 `latestCommandsBySession` 与原生 `/` 补全菜单，不再写入启动聊天卡（历史记录默认 `visibility: 'hidden'`） |
| `plugin:antigravity-acp/permission` | 仅诊断面板汇总 | 紧凑单条结构化审计字段 | 记录每次 `onPermission` 裁决结果、预设、策略与原因 |

通过可选 `ctx.tools.register` 注册 3 个严格同 workspace（`cwd`）鉴权的只读工具，使任意 DSH 会话（原生模型或跨桥接 `agy acp`）在不修改 DSH 本体的前提下准确分析 Antigravity ACP 会话：
- `antigravity_session_list`：列出当前工作区内的 Antigravity 绑定会话与运行摘要；
- `antigravity_session_trace`：合并 `tool-detail`（向下兼容历史仅 `tool-activity` 的会话）、`bridge-call`、`plan`、`permission`、`turn-usage` 与轮次状态，支持按工具名/状态/类型/关键字过滤与分页；
- `antigravity_tool_call_read`：按 `tool_call_id` / `call_ids` / `seq` 读回完整 `rawInput`、`rawOutput`、diff、locations 与宿主桥接记录。

---

## 3. Host HTTP 路由（`ctx.connection.fetch`）

所有本地路由统一注册在 `ctx.connection.fetch`（自动 `owner` 鉴权、Web 与 Electron IPC 双端通用、非 localhost 返回 `403`）：

| 路由 | 方法 | 功能与资源控制 |
|---|---|---|
| `/api/antigravity-acp/status` | `GET` | `?sessionId=<id>` 返回快照 JSON（含 `sandbox`）；`&stream=1` 返回 `application/x-ndjson` 实时流（客户端断开经 `request.signal` 立即清理，Client 端限 `256 KiB` 行缓冲防异常行撑爆内存，沙箱芯片与状态胶囊共享单连接）；内存上限 200 条优先淘汰空闲无订阅项 |
| `/api/antigravity-acp/quota` | `GET` | 封装官方 `agy usage --json`（`MAX_QUOTA_STREAM_BYTES = 1 MiB` 截断保护），SWR 缓存（新鲜 30s / 陈旧 10m + 磁盘持久化 + 窗口到期自动刷新），`dispose()` 有界等待子进程与写盘收敛 |
| `/api/antigravity-acp/diagnostics` | `GET` / `POST` | `GET ?sessionId=<id>` 按单会话 O(1) 返回绑定摘要与 `sandbox` / `canToggleSandbox`（附 `&includeTrace=1` 额外返回折叠后的完整工具/桥接调用轨迹）；支持 `reconnect`、`setSandbox`、`recoverState`、`clearRecoverState`、`probeSessions` |
| `/api/antigravity-acp/legacy-takeover` | `GET` / `POST` | 只读查询旧插件候选会话；确认后幂等执行批量接管 |

---

## 4. 零侵入 Client 扩展规范（`src/client/index.js`）

- **单文件零构建与规范化原语依赖**：通过 `window.__ModuleLoader__.load({ id: '@pianner/dsh-antigravity-acp', ... })` 注册，复用 `react`、`react-dom` 及 `dsh.client.inject` 声明的 `@deepseek-ai/dsh-client-ui-primitives` / `@deepseek-ai/dsh-client-store`，绝不依赖未声明的内部 `@deepseek-ai/dsh-client-*` 模块。
- **视觉与国际化**：100% 复用宿主 `--dsw-*` 语义化主题令牌，内置中英文双语字典注册到 `ctx.locale`；浮层与控件优先复用原生原语（`Popover` / `Tooltip` / `SettingsForm` 等）及槽位 `useDocumentPortal()`。
- **槽位注册清单（全部自有 ID / 自有 Key，零原生覆盖）**：

| 槽位 | 注册 ID / Key | 用途 |
|---|---|---|
| `conversation.input.dock` | `id: 'antigravity-acp-family-lock'`（order 0） | 跨家族（ACP ↔ DSH 原生模型）切模前置拦截与 ACP Rewind 禁用接管：对比 `modelSelection.lastUsed` 与 `next` 在发送前通过 `ctx.conversation.blocks` 锁定输入并渲染「切回原模型」提示条；同时在 Antigravity ACP 会话下自动调用 `dshRewind.buttons.takeover()` / `commands.takeover()` 与会话级样式隐藏回退入口 |
| `conversation.composer.dock` | `id: 'antigravity-acp-status'` | 7 态状态胶囊（Orchestrator 会话显示 `Planner · 动作` / `Executor · 动作 (done/total)`，普通会话保持简洁 `ACP` + 活跃节拍计时）与 Bento 浮层（含 Planner / Executor 双轨上下文、冷预热/缓存命中率、交接复核次数与健康提示） |
| `conversation.input.right` | `id: 'antigravity-acp-quota'` | 5h / 7d SWR 配额闪电图标与三段预警色（≤30% 黄 / ≤10% 红）+ 详情浮层 |
| `conversation.input.left` | `id: 'antigravity-acp-sandbox'`（order 5） | 会话级 `agy` 终端沙箱芯片 5 态矩阵（隐藏/空闲关/空闲开/请求中/运行中锁定），与共享状态流实时同步 |
| `conversation.chat.assistant-actions` | `id: 'antigravity-acp-turn-usage'` | 单轮真实用量与缓存命中 Popover（Orchestrator 回合附带 Planner / Executor 分担拆账） |
| `conversation.chat.node` | `key: 'antigravity-tool-activity'` / `'antigravity-plan'` / `'antigravity-commands'` / `'antigravity-model-switch'` | 4 个自有只读节点（绝不 shadow 原生 `tool-call` 等 key）；`ToolActivityRow` 对齐原生质感并接入宿主 `openFile` / `cwd` / `useDisclosure` / `usePresentation`，同时将 `exit_plan_mode` / `enter_plan_mode` 渲染为默认折叠的阶段交接卡片（`Planner → Executor` / `Executor → Planner`）；`ModelSwitchRow` 在活跃会话切换模型/思考档位时渲染行内分隔提示（含 Orchestrator ↔ 普通模式切换标记） |
| `conversation.view` (`id === 'chat'`)、`conversation.session.header` & `conversation.chat.flow` | `registrant: 'antigravity-acp-timeline'`（受守卫条件包装） | 仅在会话存在带 `contentIndex` 的 `antigravity-tool-activity` 时激活时间线交错投影，将工具行穿插进分段后的 `思考` / 正文块之间；同时包装 `conversation.session.header` 的 `useConversationViews` 按 `id` 去重，规避宿主 `viewTabs()` 读取 `slots.entries('conversation.view')` 产生重复「对话」tab；非 Antigravity 会话零开销直通；宿主视图接口变化或异常时自动 fail-open 回退到原生非穿插渲染，停用时全量注销 |
| `shell.overlay` | `id: 'antigravity-acp-legacy-takeover-confirm'` | 旧 Antigravity ACP 会话一次性接管确认弹窗 |
| `plugins.bundle.config` | `key: '@pianner/dsh-antigravity-acp'` | 插件详情页专属配置（`清理代理环境变量` 开关、`Orchestrator 编排器子智能体策略` 三选一分组芯片、账户配额卡、仅在存在待接管/已接管项时显示的旧会话接管区） |
