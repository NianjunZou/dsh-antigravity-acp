# 设计：antigravity-acp 生命周期与接入面调整（v6 终稿，已实施）

- 日期：2026-12-17
- 状态：**已实施**（第四轮终审通过 → v6 落地 → 见 §7；之后的新增修正见 §8）
- 评审记录：`DESIGN-lifecycle.review.md`（一轮）、`…review-v3.md`（二轮）、`…review-v5.md`（三轮）、`…review-v6.md`（终审）
- 对象：本文件 + `src/host/*`、`src/client/index.js`
- 背景：2026-12-17 热重载插件后，**其它 provider 的会话**在 pre-step 阶段报
  `domain 'antigravity_acp_bindings' is closed`（实测）。最小补丁已落地
  （guard.dispose / bindingExists 降级 / 卸载顺序）。本文是**结构性**设计。

> v6 相对 v5 的修改：改对 notice 的服务名（`conversation` 不是 `uiConversation`）；
> 给 notice 定 carrier（`appendPluginRecord` 的 ignorable plugin record → 投影 → client notify）；
> 补 notice 去重重放、saveSelection 顺序、already-open 进程级门、lastValid 为空、D3 宿主前提等。

---

## 1. 已确认的产品决策

| # | 决策 |
| --- | --- |
| D1 | **family 二元**：`antigravity`（provider = `antigravity-acp`）与 `dsh`（其它所有 provider）。家族**内部自由切**；一旦会话已开始，**只禁 AG ↔ 非 AG 互切**。 |
| D2 | **未开始的空白会话**可以自由选 provider；有 `requestHeader` 或 AG binding 即算“已开始”。 |
| D3 | `/compact` 保持跟 DSH 其它 provider **同一个用户入口**（用户敲 `/compact`）；AG 会话仍由 agy 自己压缩。 |
| D4 | 非法选择被恢复时，**同时** `agentDefaultModel.saveSelection(lastValid)` 把全局默认模型也改回。 |
| D5 | 恢复模型后要**立即显示**说明（不能等用户下一次发消息）。 |
| D6 | `google-generative-ai` 协议与本插件无关（走 `agy acp` 的 ACP JSON-RPC）；不影响设计。 |
| D7 | **subagent 允许进入 Antigravity ACP**：主会话可把子体指到 `antigravity-acp/*`；子体的任务以 `agent-message` user 消息到达，同样算 prompt，不受「已有会话不许切」的限制（见 §8）。 |
| D8 | 发布名用 **`@pianner/dsh-antigravity-acp`**（npm 上 `dsh-antigravity-acp` 已被他人占用），`private:false` + 中文 description；改名后 **YAML 里的 name 必须加引号**（见 §8.2）。 |

---

## 2. DSH 0.3.0-rc.3 机制约束（已核实）

| # | 事实 | 影响 |
| --- | --- | --- |
| F1 | 插件宿主级 `ctx.on('agent/pre-step')` / `ctx.on('session/event')` 能收到所有 agent | 只注册一次，不挂 per-agent |
| F2 | `session/event` 是提交后广播；广播期间 `appending=true`，listener 里同步 `session.append()` 抛 reenter；异常被 containment 只记 warn | 回调里不能 `model.select()` / `agent.inject()` |
| F3 | `{kind:'reject'}` 无 `messages`；`blocked` 无失败提示；claimed 消息不落 `user/message` | reject 只能做最后防线 |
| F4 | `model/selection` 是 pending 选择 | 不能用来锚定 family |
| F5 | `requestHeader()` 增量折叠快路径；`snapshotEvents()` 已 deprecated | 用它 + 必要时 `readEvents()` |
| F6 | `/compact`：全局 `dsh-command-compact` → `ctx.compaction.compactNow` → `dsh-compaction-basic` → `ctx.llm.stream({purpose:'compaction'})` → 改 DSH surface。**无 per-provider 扩展点**；`ctx.compaction` 单例抽象 Service，不能被替换；agy 压缩不改 DSH surface（语义不兼容）。commands registry 官方支持 **agent-scoped shadow** | 保留 per-agent shadow |
| F7 | Cordis 顶层 effect 并行 unload；同一 effect 内才逆序串行 await；`_unload` 等 disposer | 存储关闭必须在同一个复合 cleanup |
| F8 | `storageDomain.open` 名字 reserved 到 close 完成；并发 open 抛 `already-open` | 需要串行门/有界重试 |
| F9 | `selectModel` 无条件 `saveSelection(selected)`；`saveSelection` 是 FIFO 队列（`saves.then`） | 恢复后要 `saveSelection(lastValid)`，且顺序依赖“微任务晚于同步调用” |
| F10 | **客户端 composer notice 的官方通道是 `conversation` 服务**：`conversation.input.for(actx).notify(level, text)`（`SessionInput.notify` 立即显示在输入框横幅）。`uiConversation` **没有** `input`。`actx = ctx.sessions.scope(sessionId)`，可能为 undefined | 走 `conversation`；client inject 要加 `sessions`/`conversation` |
| F11 | session projection **没有 Host 写值的 API**（`init + apply` 纯事件折叠，state 必须 plain JSON，无 setter） | notice 投影必须由**会话事件载体**折叠出来 |
| F12 | `appendPluginRecord(session, 'plugin:…', data)` 追加 `ignorable` 的 plugin record：不进 model-visible surface，fork/resume 携带，未识别读者跳过；**文档标注 experimental**（DSH 仓库只允许 experimental 包调用） | 选它做 notice 的 carrier，接受 experimental 依赖 |
| F13 | 客户端 `useProjection` 运行时接受开放 key；首次挂载会拿到已有的 projection 值（baseline/cached） | notice 要以 seq 做 baseline 去重，否则重开/刷新重复弹 |

---

## 3. 目标设计

### 3.1 family 锚定（只看已发生事实）

1. binding 快照 `has(sessionId)` → `antigravity`
2. 否则 `agent.session.requestHeader()?.config.provider` → 对应 family
3. 都没有 → 未开始（放行）

`lastValid` 只在 mismatch 时算：`readEvents()` 反向找最近同 family 的 `model/selection`；
fallback 只认同 family：`agent.options.provider` 同 family，或 binding 的 `lastAgyModel` 构造
`{provider:'antigravity-acp', model}`；不得用别家 `agent.options`；都没有 → **不 select**（见 §4 边界表）。

### 3.2 主拦截：`session/event` 只登记，提交后微任务恢复

1. 宿主级 `ctx.on('session/event', (session, event) => …)`：只处理 `model/selection`；
   `agent = ctx.agents.get(session.id)`（回调无 agent 参数；查不到忽略）。按 §3.1 锚定 family；
   若锚定存在且与 `event.data` family 不同 → **只登记**：`queueMicrotask(...)`，不 append。
2. 微任务（此时 `appending` 已复位）复检后动作：
   - 插件仍 active；`ctx.agents.get(session.id) === capturedAgent`（对象身份一致）；
   - `agent.model.current()` 仍是触发时那个非法 selection；
   - 锚定 family 未变；`lastValid` 仍属锚定 family 且非 undefined；
   - 若用过异步 `readEvents()`，resolve 后再复检；
   通过 → `agent.model.select(lastValid)`。
3. 随后 `await agentDefaultModel.saveSelection(lastValid)`（catch 并 warn）；**必须在微任务之后**调用
   （FIFO 顺序：原 selectModel 的 `saveSelection(非法)` → 恢复的 `saveSelection(lastValid)`）。
4. 恢复产生的 `model/selection` family 与锚定一致 → listener 幂等退出，无循环。
5. 语义是「**最终恢复**」：原始非法 selection 已提交（投影短暂显示、analytics 可能记一次），然后恢复。
6. 微任务回调自 try/catch，异常 `ctx.logger.warn`（无 SessionStore containment）。
7. 同一 tick 多个非法 selection：每个事件各自调度；旧微任务见“当前不是我”会跳过，**最后一个非法 selection 的微任务会恢复**。

### 3.3 即时 notice：carrier plugin record → 投影 → client `conversation.input.for(actx).notify`

**Host 侧（恢复成功后）**：

1. `appendPluginRecord(session, 'plugin:antigravity-acp/notice', { text })`（F12，ignorable plugin record；不写 user message）。
   返回 seq（持久、单调、跨热重载稳定）。**单独 try/catch：写 carrier 失败只 warn，不影响恢复与 saveSelection。**
   依赖：`@deepseek-ai/dsh-session-store` 要能从插件 profile 解析（experimental API 风险已知、接受）。
2. 新注册 session projection `antigravityAcpNotice`：
   - state `{ seq: number, text: string } | null`（plain JSON）；`stateVersion: 1`；**显式 `stateSchema`（必填）**；
   - `init: () => null`；`apply(state, event)` 纯同步：先 `pluginRecordOf(event)`（或检查
     `event.type === 'plugin:antigravity-acp/notice' && event.ignorable === true`）→ 再用 schema 校验 `data.text`
     → 合法才返回 `{ seq: event.seq, text }`；**畸形 / 缺字段 / 非 ignorable → 返回上一 state（不抛，别让投影停住）**；
     其它事件返回同一 state 引用；
   - `wire: { viewSchema, view }` —— `view` 未变化时复用引用；`summary: false`；
   - 与现有 usage 投影一样 `ctx.inject(['sessionProjections'], async scope => await scope.sessionProjections.register(...))`；
     sessionProjections 不可用 → 降级（只恢复，无 notice，记 warn），不能阻塞锁。

**Client 侧**：

3. 一个 session-scope 组件挂在 `conversation.composer.dock`（**只一个**负责 notify；id 如 `antigravity-acp-notice`），
   用 `useProjection('antigravityAcpNotice')` 拿 `{seq,text}`；
   - 每个 session 维护 `lastNotifiedSeq`：**首次拿到的值只做 baseline，不 notify**；仅 `seq > lastNotifiedSeq` 时 notify；
   - `const actx = ctx.sessions.scope(sessionId)`（可能 undefined）→
     `actx.get('conversation')?.input.for(actx).notify('info', text)` → 然后 `lastNotifiedSeq = seq`；
     scope 为 undefined / `for(actx)` 抛 → try/catch，忽略 + warn（不抛进 render）；
   - 挂载/刷新/重开：已有 seq 作 baseline 不重放；**组件未挂载期间发生的恢复，以后重新挂载也不提示**（已知取舍）；
   - 多窗口：每窗口各自对新 seq 提示一次。
4. **服务注入要可选**：`sessions` / `conversation` 不要加入根 `inject` 硬依赖（会令整个 client 插件不加载）；
   用 `ctx.get('sessions')` / 嵌套 `ctx.inject(['sessions','conversation'], …)` 延迟拿；服务缺席 → notice 降级，其它 UI 正常。

**降级**：sessionProjections / conversation / actx 任一缺席 → 恢复照常成功，notice 缺失 + warn。
**`lastValid` 为空（主微任务路径）**：不 select / 不 saveSelection；**写同一 notice carrier 的失败说明**
（“无法自动恢复：请手动选择本会话的合法模型，或新开会话”）→ 用户不发下一轮也能看到；pre-step 再发现则抛 `LlmError`。

### 3.4 pre-step 兜底

- 发现非法 pending selection → `agent.model.select(restored)`（pre-step 里合法）**然后抛 `LlmError`**
  （turn error 可见；不能 reject；不能 return enter，因为本 step 的 selection 在 waterfall 前已捕获）。
- 抛错时 loop `returnClaims()` 把 claimed 消息退回 inbox。
- 兜底里 `lastValid` 为空 → **不 select**，直接抛 `LlmError`（可见文案：无法恢复，请手动选一个合法模型或新开会话）。

### 3.5 `/compact`

- 保留 per-agent 的 `agent.ctx.inject(['commands'])` shadow（官方支持：agent-scoped 定义覆盖该 agent 全局同名定义）。
  AG 会话 → `adapter.compactSession`（agy 自己压）。
- 识别条件：`binding 快照 || requestHeader()?.config.provider === PROVIDER`
  （保留现有 `agent.model.current()` / `agent.options` 的空白 pending 兜底）。
- 保持 `agent/created` / `agent/disposed` attach/detach；`fiber.dispose()` 必须 await；卸载走复合 cleanup。
- 不装饰 / 不替换 `ctx.compaction`。
- **宿主前提（写进文档）**：其它 provider 的 `/compact` 来自宿主启用的 `command-compact` + `compaction-basic`；
  **本机当前这两个 profile 是 inactive** → 非 AG 会话实际没有 `/compact`；插件不擅自启用它们。

### 3.6 存储与生命周期

- 两层：**持久化 store**（adapter 的 get/put）+ **只读快照**（bindingIds、binding Map、contextWindows、quota 初值）。
  写成功后同步更新快照。guard / compact / `effectiveContextWindow` 读快照。
- **一个复合 cleanup effect**（F7）：`active=false` → 撤 listener/compact fibers → `await adapter.dispose()`
  → 清快照 → `await store.close()`。
- **`adapter.dispose()` 真 quiesce**：跟踪 in-flight prompt promise 与后台写（`recordContextWindow` 的 `putContextWindow`），
  dispose 先拒新工作 → await 全部 settle → 最后 close store；所有旁路 store 访问过 active 门禁。
- **already-open 门**：放**进程级**注册表——
  `globalThis[Symbol.for('dsh-antigravity-acp.storage-gate')]` 或挂在 `storageDomain` 服务实例上的 WeakMap
  （不能放模块顶层 Map：HMR 新模块会丢上一代 close promise）。
  键 = storageDomain 实例 + domain 名；新 generation 的 open 先 await 上次 close promise；有限次重试；仍失败显式报错。
  保留 `open(binding)` 成功、`open(models)` 失败时 close 的补偿。

### 3.7 客户端其它

- 已按 WorkBuddy：无条件注册 + `modelSelection` gate（含 modelDirectory 默认值兜底，已实现）。
- usage 胶囊 shadow 是**版本化兼容补丁**：不固定 `priority:-1`（探测冲突/捕获失败，失败隔离不影响其它 slot）、
  透传原生 props、校验 `findNativeUsage` 拿到原生 entry、别硬猜 mode 默认值。长期推动上游区分 billed/context 样本。

---

## 4. 边界行为表

| 情况 | 行为 |
| --- | --- |
| 空白会话（无 binding / 无 requestHeader） | 自由选任何 provider |
| AG 已开始（binding 或 header）内选 AG 模型 | 允许 |
| AG 已开始内选非 AG | 微任务恢复 `lastValid` + 恢复默认 + notice |
| 非 AG 已开始内选另一非 AG | 允许（同 family） |
| 非 AG 已开始内选 AG | 同上恢复 |
| binding-only（有 binding 无 header） | 算已开始/AG family；lastValid 只能从同 family 值来；找不到 → 不 select，走可见失败 |
| lastValid 为 undefined | 不 `select(undefined)` / 不 `saveSelection(undefined)`；保留当前选择；pre-step 抛 `LlmError` 可见 |
| 同 tick 多个非法 selection | 旧微任务跳过，**最后一个非法 selection** 的微任务恢复 |
| 微任务时触发值已变 | 复检失败 → 不动作 |
| 插件 dispose 后微任务触发 | 直接 return，不 append |
| `session/event` 的 session 没有 agent（`ctx.agents.get` 为止） | 忽略 |
| 无 sessionProjections / conversation / actx 失效 | 恢复照常，notice 缺失 + warn |
| notice 已有 seq（重开/刷新/热重载） | 作为 baseline，不 notify；新 seq 才 notify |
| 多窗口同开 | 每个窗口各提示一次 |
| saveSelection 失败 / 无 configEditor | 记录 warn；本会话仍 restored；默认可能停在别家（写进已知限制） |
| pre-step 遇非法 pending selection | 恢复 + 抛 `LlmError`（可见）；claimed 消息退回 inbox |
| 空白会话 pending 选 AG 的 `/compact` | 保持现状（binding/header 之外还看 model.current()/options） |
| 主路径 lastValid 为空 | 不 select/save；写 notice 失败文案（carrier 可用时即时可见）；pre-step 再遇 → `LlmError` |
| carrier 写入失败（session disposed 等） | try/catch 只 warn；恢复与 saveSelection 仍生效；无提示 |
| 组件未挂载期间发生恢复 | 重新挂载后不重放（seq 只作 baseline）——已知取舍；多窗口各提示一次 |

---

## 5. 测试计划

1. 真实 Cordis scope：宿主级 `ctx.on('agent/pre-step' / 'session/event')` 收多个 agent；dispose 后不再命中。
2. 真实 storageDomain：open→dispose→释放；慢 close 期间 apply → already-open 处理。
3. 有序 cleanup：instrumented adapter 异步写 store → store.close 最后；in-flight prompt / recordContextWindow 全 settle。
4. family 状态：pending 别家 selection 不污染 family；binding-only 算 committed；user/message only → 允许切；
   lastValid 为空不得恢复成别家、不得 select(undefined)。
5. **重入负向测试**：真实 SessionStore 的 `session/event` listener 里同步 `model.select`/`agent.inject`
   → 断言抛 reenter 且被 containment 记日志；延迟微任务方案成功恢复。
6. 延迟恢复竞态：两次快速切换、dispose 后回调不得 append；同 tick 多个非法 → 最新恢复。
7. pre-step 兜底：`LlmError` → turn error 可见、claimed 消息退回 inbox。
8. `/compact` 集成：AG bound 的 shadow 覆盖全局命令；卸载后 shadow 消失；宿主未启用全局 command 时非 AG 无 /compact（前提）。
9. 客户端 slot：同 id 同 priority 冲突、native 组件缺失/改名、props 缺字段、detailed↔compact。
10. **投影 carrier**：无 carrier 时投影 null；`appendPluginRecord` → 投影 `{seq,text}`；hot reload/重开 seq 不重复。
11. **notice 服务名**：断言调用的是 `conversation.input.for(actx).notify`（`uiConversation` 上没有 input）。
12. **actx 生命周期**：`sessions.scope(id)` 为 undefined / `for(actx)` 抛 → 不崩、不提示错 session。
13. **notice 重放**：mount/刷新/重开已有 seq 不重复 notify；新 seq 才 notify；只一个组件负责。
14. **saveSelection FIFO**：原非法 save → restore save 之后 `currentSelection()` 为 restored；若误放同步 listener 测试失败。
15. **already-open 门跨模块 reload**：模拟模块重新求值，旧 close promise 仍在进程级注册表可见。
16. **adapter in-flight**：prompt 未 settle、后台写未 settle 时 dispose → store.close 最后且无 close 后访问。
17. 投影 `stateSchema` / 畸形 plugin record（非字符串 text、缺 text、非 ignorable、错 type）→ 不抛、state 不变。
18. `lastValid` 为空的主路径 → 不 select/save、notice 失败提示出现。
19. carrier append 抛错 → 恢复成功、saveSelection 执行、只 warn。
20. client 服务缺席（sessions/conversation）→ 其它 UI 仍注册、notice 降级、插件不整体加载。
21. actx 在 effect 前失效 → scope undefined / `for(actx)` 抛 → 不抛进 render。
22. notice baseline：挂载已有 seq 不 notify；未挂载期间新 seq 重挂不 notify；挂载中新 seq 只 notify 一次。
23. `appendPluginRecord` 依赖可从 profile 解析 & record type 校验通过。

---

## 6. 请第四轮评审关注（相对 v5 的改动）

1. notice 的 carrier 方案：`appendPluginRecord`（experimental）→ `antigravityAcpNotice` 投影 → client 用 `conversation.input.for(actx).notify`；
   投影的 state/wire/summary/stateVersion 写法是否符合 rc.3 约束；`event.seq` 作为 seq 是否合适（投影 apply 能拿到 event.seq 吗？）。
2. client 拿 `actx` 的写法：`ctx.sessions.scope(sessionId)`（client service 的名字/inject 是否正确），
   `actx.get('conversation').input.for(actx)` 是否合适；组件挂在哪个 slot 最稳（conversation.composer.dock？）。
3. notice 去重 baseline 语义（首次不 notify）是否可接受、是否有更好的官方未读机制。
4. 其余：saveSelection FIFO、进程级 already-open 门、lastValid 为空行为、边界表是否还有漏。

---

## 7. 实施状态（2026-12-17，v6 已落地）

已按本设计实施并验证（24 个单测通过，`npm run check`）：

- `src/host/model-family-guard.js`：改成插件级 `ctx.on('session/event')` + 微任务延迟恢复（复检 active/同一 agent/当前 selection/锚定 family/lastValid）；
  `ctx.on('agent/pre-step')` 兜底恢复并抛 `LlmError`；状态从 binding 快照 / `requestHeader()` 现算；`lastValid` 用 `readEvents()`。
- `src/host/notice.js`（新）：`appendPluginRecord` 写 `plugin:antigravity-acp/notice` ignorable record +
  `antigravityAcpNotice` 投影（stateSchema / stateVersion 1 / wire / summary:false）。
  注意：`appendPluginRecord` 必须用 **宿主安装的** dsh-session-store 模块实例（`#appendRecord` 私有字段绑定 Session 类），
  所以用 `process.resourcesPath/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/lib/index.js` 动态导入宿主实例（本地副本仅作测试兜底）。
- `src/client/index.js`：`AntigravityNoticeBridge` 挂 `conversation.composer.dock`（order 100，只一个），
  `useProjection('antigravityAcpNotice')` + seq baseline 去重 → `ctx.sessions.scope(id)` → `actx.get('conversation').input.for(actx).notify('info', text)`。
- `src/host/binding-store.js`：快照（bindingMap / contextWindowMap）、进程级 storage gate（globalThis Symbol + WeakMap by service）、already-open 有限重试。
- `src/host/adapter.js`：`beginTask/#track` 任务跟踪、dispose await in-flight；`store.close()` 移出 adapter，放复合 cleanup 最后。
- `src/host/index.js`：注册 notice 投影；复合 cleanup 串行：guard.dispose → compact dispose → adapter.dispose → store.close。
- 测试：新增/重写 `tests/model-family-guard.test.js`（微任务恢复、stale、lastValid 空、notice 投影畸形数据等）；`tests/lifecycle.test.js` 改为插件级监听断言。

UI 冒烟：AG 会话（`session-1ad5d2cc…`，gemini-4-hydrogen）选 DeepSeek → 日志 `model/selection`(other-provider) → 微任务恢复 `model/selection`(antigravity) →
`plugin:antigravity-acp/notice` 记录 → composer 顶部立刻出现 notice 横幅；默认模型也恢复回 gemini-4-hydrogen。

## 8. 实施后追加（2026-12-17）

### 8.1 subagent 进入 Antigravity ACP

- 症状：主会话用 `delegate_with_choice` 把 subagent 指到 `antigravity-acp/*`，子体第一轮即报
  `an existing DSH Session cannot switch to Antigravity ACP …`（ACP_MODEL_FAMILY_LOCKED）。
- 原因：subagent 的任务是 `source.kind === 'agent-message'` 的 user 消息，原先的 `isHumanMessage` 不认它
  → `userMessages.length === 0 !== 1`，被“已有会话不许切进来”的检查拦下。
- 修正（adapter.js / model-utils.js）：新增 `isAgentMessage`；subagent 会话（`session.header.origin === 'subagent'`
  或 delegationDepth>0）的 prompt 判定把 `agent-message` 也算入（提醒类消息仍不转发给 agy，保持原设计）；
  `canStartAntigravitySession` 对 subagent 放宽为「无 assistant 历史且至少有一条 prompt」即可新建（允许多条 queued）。
- 根会话行为不变：无 binding 时仍要求恰好 1 条 human prompt。
- 测试：`tests/subagent-entry.test.js`；`npm run check` 27/27。


### 8.2 发布与命名：`@pianner/dsh-antigravity-acp`

- npm 上 `dsh-antigravity-acp` 已被他人占用（5.5.13）→ 改用 scoped 名 **`@pianner/dsh-antigravity-acp`**；
  `package.json`: `name`、`private:false`、中文 `description`。
- 改名同步点：`cordis.patch.yml` 的 `name`、`src/client/index.js` 的 ModuleLoader `id`、
  `scripts/check.mjs` 的名称断言、profile 的 `dependencies` / `dsh.profile.bundles` / `node_modules` 软链。
- **坑（2026-12-17 已发生）**：`cordis.patch.yml` 的 `name` 写成裸 `@pianner/...` → YAML 把 `@` 当保留字符，
  `YAMLParseError: Plain value cannot start with reserved character @` → 整个 profile patch 加载失败
  → **所有 provider 配置丢失、DSH 重启无法启动**（只能禁用插件才起来）。
  **必须写成带引号**：`name: '@pianner/dsh-antigravity-acp'`。
- 改完 YAML 后用 `python3 -c "import yaml; yaml.safe_load(open('cordis.patch.yml'))"` 校验，
  并确认 profile 的 `cordis.patch.yml` 同样能解析（`~/.dsh/profiles/desktop/*.pre-*` 有事故前的备份可回滚）。
