---
id: design-02-session-cursor-and-recovery
title: '专题二：去指纹存储、两阶段游标、多目录/附件、Fork/Rewind 与旧会话接管'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题二：去指纹存储、两阶段游标、多目录/附件、Fork/Rewind 与旧会话接管

> 上一篇：[专题一：协议与生命周期](01-protocol-and-lifecycle.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ 下一篇：[专题三：模型目录与路由](03-catalog-and-model-routing.md)

**涉及源码**：`src/host/binding-store.js`、`src/host/model-utils.js`、`src/host/adapter.js`、`src/host/fork-source.js`、`src/host/fork-resolver.js`、`src/host/agy-state.js`、`src/host/legacy-takeover.js`

---

## 1. 持久化存储模型（`BindingStore`）

本插件不自建独立 SQLite 旁路库，所有持久化统一托管在 DSH 官方 `@deepseek-ai/dsh-storage-domain`（保持 `version: 1` 与默认 `single` 布局，总占用通常 < 1 MB）：

| Domain | Table | Key | 用途 |
|---|---|---|---|
| `antigravity-acp` | `bindings` | DSH `sessionId` | 会话绑定、游标、摘要、数据目录快照、fork/takeover 元信息 |
| `antigravity-acp-models` | `context_windows` | `modelId` | 实测模型上下文窗口大小 |
| `antigravity-acp-models` | `quota_cache` | `'latest'` | `agy usage --json` SWR 磁盘缓存 |
| `antigravity-acp-models` | `catalog_cache` | `'latest'` | 模型目录 `lastGoodCatalog` SWR 磁盘缓存 |

### 1.1 宽容 Schema 与跨热重载门闩
- **字段级容错**：因 `single` 布局下 `invalidRecords: 'backup-and-skip'` 不生效，所有可选演进字段均使用 Zod `.optional().catch(undefined)`，保证读取旧版 `v0.1`/`v0.2` 落盘记录绝不因字段变化抛出 `invalid-record`。
- **进程级 `storageGate`**：通过 `globalThis[Symbol.for('dsh-antigravity-acp.storage-gate')]` 串行化跨 Cordis 热重载的 `close() → open()`，消除 `already-open` 竞态。
- **核心 `bindingSchema` 字段**：
  - `agySessionId`、`cwd`、`forwardedUserCount`（必填）；
  - `lastForwardedMessageId`、`lastAgyModel`、`lastReasoningEffort`、`lastSummary`（`<= 2048` 字节）；
  - `agyHome` / `agyXdgDataHome` / `agyXdgConfigHome` / `useRecordedAgyHome`（跨数据目录恢复）；
  - `forkedFrom`（`{ sessionId?, agySessionId, at }`）；
  - `legacyTakeover`（`{ promptOrdinal?, fromProvider?, at }`，首次发消息转换游标后自动删除）。

### 1.2 无启动指纹设计
本插件**不保存、不比较任何 launch/env 指纹**。修改 `sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`、`AGY_PATH` 或附加目录仅 retire 当前实时进程，binding 完整保留，下次发消息继续 resume 同一个 `agySessionId`。

---

## 2. 无指纹消息边界定位与两阶段游标

### 2.1 `resolvePendingMessages()` 三级定位算法
为免疫图片 `offloaded: true`、DSH 重启重序列化与宿主独立压缩，彻底废除内容哈希，按以下严格优先级定位待发送消息：

1. **按 `lastForwardedMessageId` 精确锚定**：在 `options.messages` 中查找最后一次已转发用户消息的不可变 UUID `id`，提取其后新增的 prompt 及伴随上下文（跳过上轮尾随注入）。
2. **按 `compact-checkpoint` 恢复**：若宿主独立压缩导致 `lastForwardedMessageId` 已被折叠出 surface，定位最后一个 `source.kind === 'compact-checkpoint'`（同时兼容旧拼写 `compaction-checkpoint`）的检查点，仅提取其后新增消息，绝不误报 `ACP_HISTORY_DIVERGED`。
3. **计数回退**：针对无 `lastForwardedMessageId` 的遗留绑定记录，回退 `forwardedUserCount` 计数切片。

### 2.2 两阶段游标提交（Two-Phase Commit）
- **阶段 1（建会话落盘）**：`session/new` 或 `session/fork` 成功时落盘 `agySessionId` 与 `cwd`，**不推进游标**。
- **阶段 2（活动确认推进）**：仅当 `session.prompt()` 收到**首个实质活动帧**（`onFirstActivity`）或 **轮次正常结束**时，才串行提交 `lastForwardedMessageId`、`forwardedUserCount`、`lastAgyModel`、`lastReasoningEffort` 与 `lastSummary`。
- **防重发收益**：任何零实质活动失败（网络中断、首包 180s 超时、鉴权失败、瞬时 `⚠` 重连噪声或零副作用带内报错）均不会推进游标，用户重试或透明自愈绝不会撞上 `ACP_DUPLICATE_PROMPT`。

---

## 3. DSH 0.4 多目录工作区与多模态/文件附件

### 3.1 多目录工作区（`additionalDirectories`）
- `AntigravityAcpAdapter.#resolveAdditionalDirectories(sessionId, cwd)` 通过可选 `ctx.get?.('workspaceRegistry')` 读取 `resolveBySession(sessionId)` → `environments.get(defaultEnvironmentId).resources`，筛选 `kind === 'dir'`、排除主 `cwd` 并有序去重。
- `AcpProcess` 探测 `agentCapabilities.sessionCapabilities.additionalDirectories`（同时兼容 `session_capabilities`）；仅当能力存在且目录列表非空时，在 `session/new` / `resume` / `load` / `fork` 中透传 `additionalDirectories`。
- `sessionMeta.additionalDirectoriesKey` 记录当前进程生效的目录签名；工作区增删目录时，`acquireSession` 判定 `additionalDirectoriesMismatch`，优雅关闭旧进程（调用 `session/close`）并以同一 `agySessionId` 重连同步新目录，不丢失上下文；`DiagnosticsService` 同步输出 `additionalDirectoriesCount`。

### 3.2 图片与文件附件透传（`model-utils.js#buildPromptBlocks`）
- **图片块（`block.type === 'image'`）**：
  - `offloaded === true`：转为 DSH 标准 offload 文本占位，不触发历史分叉；
  - 活跃图片：校验 `session.promptCapabilities.image`，经 `attachments.readImageRequest()` / `readImage()` 转 base64 `image` 块，受单轮 20 MiB 上限保护。
- **文件块（`block.type === 'file'`）**：
  - 优先经可选 `attachments.fileHostPath(block.attachment)` 获取本地绝对路径，用 `pathToFileURL(hostPath).href` 编码为 ACP v1 基线块 `{ type: 'resource_link', uri, name, size? }`；
  - 若附件服务缺失或非本地文件后端返回 `undefined`，安全降级为只读文本提示 `[attached file: <name> (<bytes> bytes); host path unavailable]`，绝不静默丢弃用户附件。

---

## 4. 两级恢复、DSH Fork 与 DSH Rewind

### 4.1 `resumeSession` → `loadSession` 两级恢复
恢复已有 `binding.agySessionId` 时：
1. 优先调用 `proc.resumeSession(...)`（无历史回放开销）；
2. 若失败且非鉴权错误（`!isAuthRequired`）且服务端支持 `loadSession`，降级调用 `proc.loadSession(...)`；
3. **`loadSession` 回放门禁**：加载期间置 `replaying = true`，仅放行 `config_option_update`，丢弃所有历史回放的文本/工具/计划/用量帧，防止污染实时状态与 `lastUsage`。

### 4.2 DSH Fork → ACP `session/fork`
- **触发条件**：无既有 binding 且 `inheritedForkCount(agent.session)` 有效（`header.isSeeded && inheritedEventCount > 0`）。
- **父 binding 解析（`fork-source.js`）**：
  - 侧聊（带 `header.parentSession`）直接定位父 binding；
  - 普通 fork / worktree fork（`cwd` 可变化）遍历已有 bindings，通过 `sessionQuery.readEvent` 比对继承前缀最后 1–2 个事件摘要；多候选时按 `最新边界 → 精确 forwardedUserCount → 根 binding 优先 → updatedAt 较早` 消歧。
- **最新切点保护（Fail-Closed）**：因当前 `agy` 尚无历史 fork cursor、`session/fork` 会整段复制父会话，`#forkCutsAtLatestBoundary` 校验父会话在 `inheritedEventCount` 之后是否还有 `user/message` / `assistant/message`；若存在或无法读取验证，抛 `ACP_FORK_POINT_UNSUPPORTED`；找不到父 binding 抛 `ACP_FORK_SOURCE_NOT_FOUND`。

### 4.3 DSH Rewind 禁用与 Fail-Closed 拦截
ACP v1 无 `session/rewind`，且 `agy` 上下文不支持撤销。为避免在 UI 中呈现不可用能力误导用户：
1. **Client 侧拦截（`src/client/index.js`）**：当当前会话锚定或选中 `antigravity-acp` 时，通过 `dsh-rewind` 官方接口调用 `dshRewind.buttons.takeover()` 与 `dshRewind.commands.takeover()`，隐藏用户消息行「回退」按钮并撤销 `/rewind`、`/undo` 命令入口，同时追加会话级样式兜底；切回非 ACP 会话时自动释放恢复；
2. **Host 侧兜底拒绝（`src/host/adapter.js`）**：若会话仍出现 `source.kind === 'dsh-rewind'` 导致的游标分叉，直接 fail-closed 拒绝请求并抛出 `ACP_REWIND_UNSUPPORTED` 提示新建会话；无 rewind 标记的真分叉仍抛 `ACP_HISTORY_DIVERGED`。

### 4.4 数据目录变化恢复（`agy-state.js`）
新建、fork 与接管均记录 `agyHome` / `agyXdgDataHome` / `agyXdgConfigHome`；若宿主 `HOME` 或 XDG 变更导致无法恢复，可在诊断页触发 `recoverState` 持久化 `useRecordedAgyHome: true`（跨休眠/淘汰持续以原 HOME 启动该会话），并可随时 `clearRecoverState` 解除。

---

## 5. 旧插件历史会话只读接管（`legacy-takeover.js`）

- **只读扫描**：仅以 `readOnly: true` 打开 `~/.dsh/dsh-acp/sidecar.sqlite` 的 `bindings` 表，筛选 `acp_provider_id` 或 `payload.provider` 匹配 `/antigravity/i` 且 `agentSessionId` / `canonicalCwd` 齐全的行；**绝不写、不删旧库**。
- **显式确认**：Client 通过 `shell.overlay` 的 `LegacyTakeoverConfirm` 首次弹出一次性确认框（支持推迟记忆及设置页「立即接管」）；确认后 `autoAdopt()` 幂等写入本插件 binding 并切换模型（按当前目录降级旧 `reasoningEffort`）。
- **首次发送无缝转游标**：`adoptLegacyTakeoverBinding()` 将旧 `committedPromptOrdinal` 映射为本插件 `lastForwardedMessageId` + `forwardedUserCount` 后删除 `legacyTakeover`，立即 `session/resume` 续接原 `agy` 会话。
