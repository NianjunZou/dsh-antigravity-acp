---
id: design-05-observability-and-client-ui
title: '专题五：真实计费解耦、有界工具活动快照、流式状态与零侵入 Client UI'
status: active
version: 0.4.0-rc.1.2
updated: 2026-12-28
---

# 专题五：真实计费解耦、有界工具活动快照、流式状态与零侵入 Client UI

> 上一篇：[专题四：权限与 MCP 桥](04-permissions-and-mcp-bridges.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ [文档总目录](../README.md)

**涉及源码**：`src/host/event-mapper.js`、`src/host/process-updates.js`、`src/host/tool-activity.js`、`src/host/acp-snapshots.js`、`src/host/usage-projection.js`、`src/host/runtime-status.js`、`src/host/diagnostics.js`、`src/host/quota-service.js`、`src/host/compact-command.js`、`src/client/index.js`

---

## 1. 真实计费与上下文占用解耦

DSH 原生 `tokenUsage`（累计用量与缓存命中率）与 `contextPressure` 共读每条 `assistant/message` 流的最后一个 `usage` chunk：
- **`LlmAdapter.stream()` 仅发射单条真实计费 `usage` chunk**：绝不追加合成上下文 chunk，使 DSH 原生 `usage` 胶囊天然呈现准确的累计计费与 prompt cache 命中率，彻底消除 Client 侧 shadow 原生 `usage` 槽位的必要。
- **单轮明细投影（`antigravityAcpTurnUsage`）**：遵循 DSH Projection 契约（`stateVersion: 1`、Zod `stateSchema`、纯同步 `apply(state, event)`、无关事件返回原引用、`wire.view` 直传前端），驱动 `conversation.chat.assistant-actions` 单轮真实用量 Popover。
- **实时上下文 `used / size` 走瞬态状态通道**：`usage_update` 实时推送到 `RuntimeStatusService`（`/api/antigravity-acp/status` NDJSON），由 composer dock 状态胶囊即时展示；`/compact [focus]` 完成后 0 延迟更新上下文占用。

---

## 2. 轨迹降噪与有界只读快照（防存储膨胀）

本插件拒绝将原始百 KB 级工具输出落入外部数据库，通过三级有界裁剪兼顾“过程清晰可回看”与“磁盘零膨胀”：

### 2.1 分段思考/正文流（`event-mapper.js` & `file-links.js`）
- `agent_thought_chunk` → DSH 原生 `reasoning` 块；`agent_message_chunk` → DSH 原生 `text` 块，绝不向思考区插入 `▸ [tool]` 碎屑；
- 每次遇到新的非占位 `tool_call` 时标记断段，下一次 `reasoning`/`text` 自动开启新 `block`（`index++`），同时向 `ToolActivityTracker.observe()` 提供稳定的 `contentIndex` 锚点（同一 `toolCallId` 的后续 `tool_call_update` 不切段、不改写初始 `contentIndex`），使多步思考不再粘连成一大块；
- 经 `MarkdownFileLinkRewriter` 流式改写 `file://` Markdown 链接为 DSH 原生可点击本地路径；
- `ProcessTracker` 过滤 `interaction_<hex8>` 占位调用，轮次结束产出 `<= 2048` 字节的结构化 `lastSummary` 存入 `BindingStore`（服务于失效交接与子代理 `executionSummary`）。

### 2.2 仅日志只读卡片（`tool-activity.js` & `acp-snapshots.js`）
仅在 `src/host/adapter.js` 经命名空间防御性读取 `sessionStore.appendPluginRecord`（导出缺失时静默降级不阻断主流程）写入 4 类 `ignorable: true` 非 surface 日志记录（不进入 `deriveMessages()`，不消耗模型上下文）：

| 事件类型 | Client 节点 Key | 字节与条数硬上限 | 生命周期语义 |
|---|---|---|---|
| `plugin:antigravity-acp/tool-activity` | `antigravity-tool-activity` | 单事件 ≤ `4 KiB`；content ≤ `2 KiB` / 8 项；单文本 ≤ `1 KiB`；Diff `oldText`/`newText` 各 ≤ `512 B`；locations ≤ 5；摘要 ≤ 200 字 | 按 `toolCallId` 合并部分更新并按快照签名去重，首次写入锁定 `contentIndex` 并兼容 `CommandLine`/`Path`/`cwd` 等原生参数提取；turn 结束仍未到 `completed`/`failed` 的调用补本地派生 `ended: true`（显示「已中断」） |
| `plugin:antigravity-acp/plan` | `antigravity-plan` | 按条数/文本有界规范化 | 每轮开始清空 `activePlanId` 并按轮次生成独立 `planId` 锚定当前轮；`plan_removed` 携带同 `planId` 置 `kind: 'removed'` |
| `plugin:antigravity-acp/commands` | `antigravity-commands` | 最多 `200` 条且总字节 ≤ `16 KiB`（超限置 `truncated: true`） | 捕获早于 session 构造的 `available_commands_update`；Adapter 跨进程重连按 session 去重；前端支持搜索过滤与一键复制 `/name` |
| `plugin:antigravity-acp/permission` | 仅诊断面板汇总 | 紧凑单条结构化审计字段 | 记录每次 `onPermission` 裁决结果、预设、策略与原因 |

---

## 3. Host HTTP 路由（`ctx.connection.fetch`）

所有本地路由统一注册在 `ctx.connection.fetch`（自动 `owner` 鉴权、Web 与 Electron IPC 双端通用、非 localhost 返回 `403`）：

| 路由 | 方法 | 功能与资源控制 |
|---|---|---|
| `/api/antigravity-acp/status` | `GET` | `?sessionId=<id>` 返回快照 JSON；`&stream=1` 返回 `application/x-ndjson` 实时流（客户端断开经 `request.signal` 立即清理）；内存上限 200 条优先淘汰空闲无订阅项 |
| `/api/antigravity-acp/quota` | `GET` | 封装官方 `agy usage --json`，SWR 缓存（新鲜 30s / 陈旧 10m + 磁盘持久化 + 窗口到期自动刷新），`dispose()` 有界等待子进程与写盘收敛 |
| `/api/antigravity-acp/diagnostics` | `GET` / `POST` | 只读列出 binding 摘要（模型/档位/`agyHome`/`additionalDirectoriesCount`/送达状态/权限审计/`permissionBypassed`）；支持 `reconnect`（活跃轮次默认 409 除非 `force: true`）、`recoverState`、`clearRecoverState`、`probeSessions`（调 `session/list` 探活） |
| `/api/antigravity-acp/legacy-takeover` | `GET` / `POST` | 只读查询旧插件候选会话；确认后幂等执行批量接管 |

---

## 4. 零侵入 Client 扩展规范（`src/client/index.js`）

- **单文件零构建与零内部依赖**：通过 `window.__ModuleLoader__.load({ id: '@pianner/dsh-antigravity-acp', ... })` 注册，仅 `require('react')` 与 `require('react-dom')`，绝不 `require('@deepseek-ai/dsh-client-*')`。
- **视觉与国际化**：100% 复用宿主 `--dsw-alias-*` 主题令牌，内置中英文双语字典注册到 `ctx.locale`；浮层优先使用槽位 `useDocumentPortal()`。
- **槽位注册清单（全部自有 ID / 自有 Key，零原生覆盖）**：

| 槽位 | 注册 ID / Key | 用途 |
|---|---|---|
| `conversation.composer.dock` | `id: 'antigravity-acp-status'` | 实时状态胶囊（动作/耗时/ACP `used/size`/送达异常/免审批/Rewind 提醒） |
| `conversation.input.right` | `id: 'antigravity-acp-quota'` | 5h / 7d SWR 配额圆环与详情浮层 |
| `conversation.chat.assistant-actions` | `id: 'antigravity-acp-turn-usage'` | 单轮真实用量与缓存命中 Popover |
| `conversation.chat.node` | `key: 'antigravity-tool-activity'` / `'antigravity-plan'` / `'antigravity-commands'` | 3 个自有只读折叠卡片（绝不 shadow 原生 `tool-call` 等 key）；`ToolActivityRow` 对齐原生质感（语义线性 SVG 图标 + `读取`/`编辑`/`搜索`/`运行命令`/`联网查询`/`工具调用` 动词 + `·` 中点分隔 + `~` 路径折叠 + 展开区红绿 Diff） |
| `conversation.view` (`id === 'chat'`) & `conversation.chat.flow` | `registrant: 'antigravity-acp-timeline'`（受守卫条件包装） | 仅在会话存在带 `contentIndex` 的 `antigravity-tool-activity` 时激活时间线交错投影，将工具行穿插进分段后的 `思考` / 正文块之间；非 Antigravity 会话零开销直通；宿主视图接口变化或异常时自动 fail-open 回退到原生非穿插渲染，停用时全量注销 |
| `shell.overlay` | `id: 'antigravity-acp-legacy-takeover-confirm'` | 旧 Antigravity ACP 会话一次性接管确认弹窗 |
| `settings.section` | `id: 'antigravity-acp'`（`module: '@pianner/dsh-antigravity-acp'`） | 3 项开关配置、账户配额卡、旧会话接管区与「Antigravity 会话诊断」面板 |
