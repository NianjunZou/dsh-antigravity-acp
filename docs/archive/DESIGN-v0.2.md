# 设计：`@pianner/dsh-antigravity-acp` v0.2 架构与行为定稿（待审稿）

- 日期：2026-12-18
- 状态：**设计定稿（待审稿，未开始改代码）**
- 目标宿主：`/Applications/DeepSeek Harness.app`（`0.3.0-rc.4`），兼容 `dsh >=0.3.0-rc.2 <0.4.0-0`
- 定位：**`agy acp` 专精轻量插件**（保留 `agy` 原生工具与技能 + DSH 工具桥 + 真实用量/缓存双投影 + 多模型 Subagent；不做通用多 Agent 平台、不重造聊天节点 UI）

---

## 1. 背景与已确认的产品决策

针对 `v0.1.0` 在真实使用中的痛点，与 `0.1.0` 的 [DESIGN-lifecycle.md](DESIGN-lifecycle.md) 衔接后，确认以下产品决策：

| # | 决策 | 说明 |
|---|---|---|
| D1 | **专精轻量定位** | 只服务本机 `agy acp`，不引入通用 sidecar SQLite 平台、Teams 或自研聊天节点卡片。 |
| D2 | **抗卡死优先** | 单个 ACP 会话卡死或断连绝不能拖垮其他 DSH 会话或迫使重启 DSH；模型发现绝不阻塞模型菜单。 |
| D3 | **同家族自由切，跨家族不混切** | `antigravity-acp` 内部模型与 `thought_level` 随时原地热切；ACP 会话不与非 ACP 模型混切（避免上下文遗漏）。 |
| D4 | **Subagent 自由委派** | 允许主会话（无论原生还是 AGY）通过 Subagent 按次调用任意 `antigravity-acp/<model>`（含 `reasoningEffort`）或 DSH 模型。 |
| D5 | **去脆弱指纹** | 废除 `sha256(message.content)` 的 `lastUserSignature` 强校验；恢复失败时不静默覆盖原 `agySessionId`。 |
| D6 | **可观测与上下文透明** | 保留 `agy` 原生工具；分离思考与执行动作，沉淀结构化执行摘要供 DSH 侧回看/交接/恢复，并在 dock 展示极简实时状态胶囊。 |
| D7 | **审批遵循 DSH 风格** | 遵循 DSH 原生权限预设（`read-only` / `workspace-write` / `danger-full-access` / `auto`）与审批策略，支持无审批零弹窗。 |
| D8 | **零侵入 DSH 原生渲染** | Client 侧**绝不 shadow/覆盖任何 DSH 原生槽位**，避免决策选项重复或无效按钮。 |

---

## 2. DSH `0.3.0-rc.4` 机制约束（已核实）

| # | 事实（来源：`dsh-v0.3.0-rc.4` 源码与文档） | 对本设计的影响 |
|---|---|---|
| F1 | `agent/request` 已明确标记为**已弃用**，禁止新增监听器；`agent/pre-step` 是官方步骤准入拦截点（`packages/core/agent/README.zh.md`） | 跨家族切模拦截收敛到 `agent/pre-step`，不碰 `agent/request`。 |
| F2 | `eventAt()` / `snapshotEvents()` / `ownEvents()` 已弃用（`packages/core/session-store/README.zh.md`） | 历史与边界读取统一用 `session.seq`、`session.requestHeader()`、`session.readEvents()`。 |
| F3 | `LlmAdapter.listModels()` 支持 `badge` 字段，`ctx.emit('llm/models-updated', provider)` 触发刷新（`packages/llm/llm/README.zh.md`） | 可直接用 `badge` 标示缓存目录/降级状态，无需魔改模型菜单。 |
| F4 | `LlmAdapter.stream()` 中 `blockType: 'tool-call'` 会触发 `dsh-agent-loop` 执行本地工具；`deriveMessages()` 会忽略 `reasoning` 块与 `ignorable` plugin record | 保留 `agy` 原生工具时，不能吐 `tool-call` 块；需把结构化执行摘要落到 `BindingStore.lastSummary` 及可读文本/交接上下文中。 |
| F5 | `sessionProjections` 要求 `stateSchema`、`stateVersion`、纯同步 `apply(state, event)`、无变化复用引用（`DESIGN-lifecycle.review-v6.md`） | 实时状态胶囊若用投影，必须严格满足上述契约；`appendPluginRecord` 必须动态解析宿主 `dsh-session-store` 实例。 |
| F6 | DSH 权限预设包含 `read-only`、`workspace-write`、`danger-full-access`、`auto`（`packages/client/ui-permission-presets`）；`danger-full-access` 下 `approvalPolicy = 'never'`，`ctx.approval.request()` 返回 `'unavailable'` | `onPermission` 必须先判断预设与审批策略，不能把 `'unavailable'` 一律当成拒绝。 |
| F7 | `scripts/check.mjs` 禁止 `src/client/index.js` 引用 `@deepseek-ai/dsh-client-*`；`cordis.patch.yml` 的 `@pianner/...` 必须加引号 | 保持单文件零内部依赖 Client 入口与带引号的 patch 声明。 |

---

## 3. 详细模块设计

### 3.1 抗卡死与故障隔离（`acp-process.js`、`native-session.js`、`adapter.js`、`catalog.js`）

1. **会话级进程隔离 + 有界空闲回收**：
   - 保持每会话独立 `AcpProcess`（不跨无关根会话共享同一子进程），确保单会话卡死或崩溃绝对隔离。
   - 维持空闲 TTL（根会话 15m / 子代理 3m）与上限 LRU 淘汰（默认 6），避免进程数膨胀。
2. **模型发现非阻塞 + `lastGoodCatalog` 兜底**：
   - `discover()` 强制绑定 15s 超时（`AbortSignal.timeout(15_000)` + 强杀未退出探针进程）。
   - 内存 + `BindingStore`（`modelContextDomain`）持久化最近一次成功的 `lastGoodCatalog`。刷新失败/超时时返回缓存目录并在状态中标为 `stale/cached`，绝不阻塞模型选择器或整套 DSH。
   - 若正在运行的会话发现请求的目标 `model` 在当前进程 `configOptions` 中缺失（上游残缺目录），允许触发**最多 1 次**退位重连（带 60s 冷却防风暴）。
3. **无响应看门狗（Stall Watchdog）+ 取消强杀升级**：
   - `NativeAcpSession.prompt()` 维护 `lastActivityAt`（每次收到 `session/update` 或 `requestPermission` 刷新）。
   - 若连续无活动超过 `stallTimeoutMs`（默认 `120_000`ms，可配置）或外部 `signal` 中止：
     1. 发送 `session/cancel` 通知；
     2. 等待短宽限期（`2_500`ms）；
     3. 若仍未 settle，立即对子进程执行 `terminate()`（必要时升级 `SIGKILL`），关闭桥接，清理 `activePrompts` 计数与进程引用，并向 DSH 抛出可识别的 `LlmError`。
   - 目的：保证**永远释放会话锁**，用户无需重启 DSH 即可重试或切换其他会话。
4. **清晰错误归因**：
   - `ACP_AUTH_REQUIRED`（`-32000`：未登录或登录过期，提示在终端执行 `agy` 登录）；
   - `ACP_NETWORK_OR_PROXY`（400/地区/代理/TUN 相关 stderr 或连接错误，提示检查代理或开启 `stripHostProxyEnv`）；
   - `ACP_STALL_TIMEOUT`（看门狗触发强杀）；
   - `ACP_SESSION_NOT_FOUND`（确认上游会话不存在，区别于瞬态断连）。

### 3.2 去脆弱指纹与会话恢复（`binding-store.js`、`acp-process.js`、`native-session.js`、`model-utils.js`、`adapter.js`）

1. **`BindingStore` Schema 升级（向后兼容 `v0.1.0` 数据）**：
   - `bindingDomain` 增加 `invalidRecords: 'backup-and-skip'`。
   - `bindingSchema`：
     - `agySessionId`: `string`
     - `cwd`: `string`
     - `forwardedUserCount`: `number`
     - `lastForwardedMessageId`: `string`（新增，可选以兼容旧数据）
     - `lastUserSignature`: `string`（保留为 optional，只读迁移，不再校验）
     - `lastAgyModel`: `string`（optional）
     - `lastReasoningEffort`: `string`（optional）
     - `lastSummary`: `string`（optional，最近一轮 `agy` 执行摘要）
     - `updatedAt`: `number`（optional）
2. **去指纹的消息边界定位（`resolvePendingMessages`）**：
   - 优先按 `binding.lastForwardedMessageId` 在 `options.messages` 中精确定位已转发边界，取其后的未转发消息；
   - 若因旧数据或压缩导致找不到该 `id`，回退到 `forwardedUserCount` 计数定位；
   - **彻底移除 `messageSignature(userMessages[previousCount - 1]) !== binding.lastUserSignature` 校验**，不再因图片 `offloaded: true`、重启重序列化或宿主上下文块变化误报 `ACP_HISTORY_DIVERGED`。
3. **两级恢复 + 显式冷恢复指引（不静默覆盖原指针）**：
   - `NativeAcpSession.start()` 恢复已有 `binding.agySessionId` 时：
     1. 先尝试 `proc.resumeSession(agySessionId, cwd, mcpServers)`；
     2. 失败（非 `-32000` 认证错误且非中止）且 `proc.supportsLoadSession` 为 true 时，尝试 `proc.loadSession(agySessionId, cwd, mcpServers)`；
   - **错误处理原则**：
     - 若是**瞬态故障**（超时、进程崩溃、网络/代理错误）：**保留 `binding.agySessionId` 不变**，返回明确错误供用户重试，不丢失原会话指针；
     - 若上游明确返回**会话不存在**（`ACP_SESSION_NOT_FOUND`）：保留 `lastSummary` 在错误提示中告知用户原上游会话已过期，可一键新开会话或通过交接摘要续聊（不偷偷替换 `agySessionId`）。

### 3.3 模型切换与 Subagent 多模型路由（`model-family-guard.js`、`adapter.js`、`subagent-bridge.js`）

1. **同家族热切强化**：
   - `binding` 与会话锚定只认 `provider === 'antigravity-acp'`，**剥离 `model` 与 `thought_level`**。
   - 每次 `prompt()` 前及重连/恢复后，均执行 `session.applySelection(options.model, options.reasoningEffort)`，并在 `BindingStore` 同步更新 `lastAgyModel` 与 `lastReasoningEffort`。
2. **简化跨家族守卫（`ModelFamilyGuard` 瘦身）**：
   - 去掉 `v0.1.0` 中复杂的 `session/event` 微任务延迟回滚、`saveSelection` FIFO 竞态逻辑与 `notice.js` 投影载体依赖；
   - 仅保留 `agent/pre-step` 拦截器（锚定依据：`binding` 快照或 `session.requestHeader()?.config.provider`）：发现已锚定会话跨家族切换时，直接抛出清晰 `LlmError`（附引导：请新开会话，或使用 Subagent 调用其他模型）。
3. **Subagent 多 ACP 模型委派**：
   - 修复 `adapter.js` 中 `if (!alreadyHasSubagentRoutes)` 跳过 `openSubagentBridge` 的逻辑：`dsh_subagents` 工具名（`list_dsh_models` / `start_subagent` / `send_subagent_message` / `subagent_status`）与 `delegate_with_choice` 不冲突，应始终暴露，确保 `agy` 可显式指定任意 `antigravity-acp/<model>` + `reasoningEffort` 启动独立子代理。
   - 保留 `v0.1.0` §8.1 的 `canStartAntigravitySession` 对 `agent-message` 的支持，确保子代理可自由使用不同 `antigravity-acp/*` 模型。

### 3.4 可观测性与执行摘要（`process-updates.js`、`event-mapper.js`、`src/client/index.js`）

1. **过滤 `agy` 内部交互占位调用**：
   - 识别 `interaction_<hex8>` 签名（`/^interaction_[0-9a-f]{8}$/.test(toolCallId)`、无 `name`/`kind`、空 `rawInput`、无 MCP meta），在 `ProcessTracker` 与权限层直接忽略，避免产生无意义噪声。
2. **分离思考与执行轨迹（`EventMapper` + `ProcessTracker`）**：
   - `EventMapper` 保证纯思考（`agent_thought_chunk`）与工具活动之间有清晰分段，不把 `▸ [tool]` 碎屑插在思考句子中间。
   - `ProcessTracker` 升级为结构化采集器，从 `tool_call` / `tool_call_update` 提取：
     - 工具名 / `kind` / `title` / 状态 / 耗时；
     - `rawInput` 关键摘要（如 `CommandLine`、文件路径 `path`、检索词）；
     - `content` 中的 `diff` 文件路径与 `rawOutput.exit_code`；
     - `plan` / `plan_update` 条目。
   - 每轮结束后生成精炼的**结构化执行摘要**（改动文件、运行命令与成败、Plan 进度），存入 `BindingStore.lastSummary`；在 Subagent 返回结果或需要摘要交接时一并提供，解决 DSH 侧上下文信息不足。
3. **极简实时状态胶囊（Client）**：
   - 在 `conversation.composer.dock` 挂载轻量状态胶囊（如 `AGY · 就绪` / `▸ execute: npm test (4s)` / `目录缓存中` / `超时已中止`），不手搓聊天流卡片，零主题/DOM 耦合。

### 3.5 DSH 风格审批（`native-session.js`、`acp-process.js`、`config.js`）

1. **遵循 DSH 原生权限预设（支持无审批）**：
   - 不隐藏 DSH 的 `/permission` 预设选择器，不强迫使用 `agy` 自己的 `auto`/`default` 菜单。
   - `NativeAcpSession.onPermission(request)` 按以下优先级决策：
     1. 命中 `interaction_<hex8>` → 不弹窗（按协议取消或忽略）；
     2. 读取插件配置 `autoApproveTools` 或会话当前 DSH 权限预设（`danger-full-access` / `auto`）或 DSH 审批策略为 `'never'` → **直接自动放行（`allow_once`）**，修复 `v0.1.0` 把 `outcome === 'unavailable'` 误判为拒绝的 Bug；
     3. 会话处于 `read-only` → 仅自动放行只读/检索（`read` / `search`），写入与命令执行走拒绝或按策略询问；
     4. 会话处于 `workspace-write` 且 DSH 策略需要询问 → 经 `ctx.approval.request(...)` 弹窗（reason 带上 `toolName`、`title` 与 `rawInput` 关键摘要如命令/路径）。
   - 注意：进程启动参数上尽量通过 `onPermission` 动态响应 DSH `/permission` 切换，使会话内切换权限预设无需重启 `agy` 进程（仅当用户显式开启 `autoApproveTools` 时也可同步传 `--dangerously-skip-permissions`）。

### 3.6 零侵入 DSH 原生渲染（`src/client/index.js`、`src/host/index.js`）

- **移除 `v0.1.0` 对原生 `usage` 槽位的 shadow 补丁**，避免与 DSH `0.3.0-rc.4` 原生组件冲突导致重复渲染或无效选项。
- Client 侧**绝不注册或覆盖 `conversation.chat.node`、决策卡片、审批卡片、问答卡片**；仅保留：
  1. `conversation.composer.dock` 独立胶囊（配额胶囊 + 实时状态胶囊，严格唯一 ID）；
  2. 插件设置页（`autoApproveTools`、`sandbox`、`stripHostProxyEnv`）。
- Host 侧**绝不全局监听 `user-questions/request` 或拦截其他 provider 的 `approval/request`**。

---

## 4. 边界行为表

| 场景 | `v0.2` 预期行为 |
|---|---|
| `discover()` 进程启动卡住或 `agy` 无响应 | 15s 超时强杀探针；若有 `lastGoodCatalog` 则返回缓存目录并标记降级；无缓存则报清晰错误，不阻塞其他会话 |
| 对话中 `agy` 卡死超过 `stallTimeoutMs` 或用户点停止 | 发 `session/cancel` → 等 2.5s → 未退出则 `terminate()`/`SIGKILL` 强杀，释放 `activePrompts` 与会话锁，DSH 无需重启 |
| `agy` 断连或 DSH 重启后继续对话（含图片 offload） | 按 `lastForwardedMessageId` / `forwardedUserCount` 定位新消息，不校验内容哈希；依次尝试 `resumeSession` → `loadSession` |
| `resume`/`load` 因网络/超时失败（瞬态故障） | **保留原 `agySessionId` 不覆盖**，提示明确原因（代理/超时/进程异常），支持直接重试 |
| `resume`/`load` 返回上游会话不存在 | 保留 `lastSummary` 并提示原会话已失效，引导新开会话或带摘要续聊 |
| 同家族（`antigravity-acp`）内切换模型或 `thought_level` | 随时原地热切；重连后自动通过 `setConfigOption` 对齐 |
| 已绑定会话尝试跨家族切换（AGY ↔ DSH 原生） | `agent/pre-step` 拦截并抛清晰 `LlmError` 引导新开会话或用 Subagent |
| DSH 权限设为 `danger-full-access` / `auto`（策略 `never`） | `onPermission` 直接自动放行 `allow_once`，不再因 `unavailable` 误拒 |
| DSH 权限设为 `read-only` | 自动放行 `read`/`search`，拒绝 `edit`/`write`/`execute` |
| `agy` 发出 `interaction_<hex8>` 占位调用 | 直接过滤，不进 `ProcessTracker`、不弹窗、不污染轨迹 |
| 主会话通过 `dsh_subagents` 委派不同 `antigravity-acp/*` 模型 | 即使存在 `delegate_with_choice` 也可用；子代理独立绑定并带回执行摘要 |
| Client 服务（`sessions` / `conversation`）不可用 | 可选降级，不影响设置页与其余功能加载 |

---

## 5. 测试与验证计划

1. **去指纹与恢复测试**：模拟图片 `offloaded: true`、重启重序列化、`lastForwardedMessageId` 匹配与计数回退；验证 `resume` → `load` 降级，以及瞬态失败时 `agySessionId` 不被覆盖。
2. **抗卡死与强杀测试**：模拟 `discover()` 挂起 15s 超时回退 `lastGoodCatalog`；模拟 `prompt()` 无响应触发看门狗、`cancel` 无响应后 2.5s 强杀子进程并释放 `activePrompts` 锁。
3. **DSH 权限预设映射测试**：覆盖 `danger-full-access` / `auto`（含 `ctx.approval.request` 返回 `'unavailable'` 场景自动放行）、`read-only`、`workspace-write`。
4. **切模与 Subagent 测试**：同家族热切与重连对齐、`agent/pre-step` 跨家族拦截、`dsh_subagents` 在 `delegate_with_choice` 共存时正常注册并委派多 ACP 模型。
5. **可观测性与零侵入测试**：`interaction_<hex8>` 过滤、`ProcessTracker` 结构化提取与 `lastSummary` 生成；断言 Client 不注册任何原生 slot shadow（无 `usage` shadow、无 `conversation.chat.node` 覆盖）。
6. **实机联调**：在 `/Applications/DeepSeek Harness.app`（`0.3.0-rc.4`）加载包，实测无审批工具执行、断连恢复、模型切换、决策卡片无重影、强杀不卡死其他会话。

---

## 6. 请审稿重点关注

1. **跨家族拦截简化**：从 `v0.1.0` 的「`session/event` 微任务回滚 + `appendPluginRecord` notice」收回到「仅 `agent/pre-step` 拦截」，体验上改为提交时提示而非点击下拉框即弹回，是否符合本插件轻量化目标？
2. **可观测性边界**：采用「`EventMapper` 分段 + `BindingStore.lastSummary` 结构化摘要 + `conversation.composer.dock` 实时状态胶囊」，而非自研 `conversation.chat.node` 工具卡片，在 DSH `0.3.0-rc.4` 约束下是否为最优平衡？
3. **恢复策略**：瞬态失败保留 `agySessionId`、确认失效时不静默覆盖而是提示新建，是否比静默冷恢复更安全？
4. **实时状态胶囊的数据通道**：状态胶囊若通过轻量 `sessionProjections` + `appendPluginRecord` 更新，需动态解析宿主 `dsh-session-store`；或者是否更推荐通过插件自带的本地 HTTP/RPC 轮询或订阅（类似 `QUOTA_ROUTE`）来驱动实时执行状态，从而彻底摆脱对 `experimental` `appendPluginRecord` 的依赖？
