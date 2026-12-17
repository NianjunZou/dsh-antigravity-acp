# 第三轮评审：DESIGN-lifecycle v5（全面复核）

- 评审对象：`docs/DESIGN-lifecycle.md`（评审稿 v5）
- 前两轮报告：`docs/DESIGN-lifecycle.review.md`、`docs/DESIGN-lifecycle.review-v3.md`
- 评审日期：2026-12-17
- 对照版本：安装版 DSH `0.3.0-rc.3`；`dsh-connect-workbuddy 5.40.0`
- 评审范围：只评审，不改源码、设计稿或 profile

## 结论

**v5 的核心安全路径已经成立，但还不能按现稿进入实施。** 主要原因是 D5「即时 notice」选定的数据通路有两处硬 API 事实错误：

1. **`uiConversation` 没有 `input` 这个成员。** `uiConversation` 是 Conversation 的视图/事件/分组/用户文本注册表服务；提供 `input: SessionInputResolver` 的是 **`conversation`** 服务。正确调用是 `ctx.conversation.input.for(actx).notify('info', text)`，或 QueueDock 的写法 `actx.get('conversation').input.for(actx).notify(...)`。v5 F10 和 §3.3 的 `uiConversation.input.for(...)` 会得到 `undefined`，不是可用的官方接口。
2. **Session projection 没有“Host 写值”的 API。** 它是 `init + apply(state, event)` 的纯事件折叠（state 必须是 plain JSON、apply 必须同步纯函数）。Host 不能“恢复后写一个 session projection”。要得到 `{seq,text}` 的投影值，必须先提交一个会话事件作为载体（例如 `ignorable` 的 plugin record，或选定的其它 Host→Client 通知通道），再让投影从该事件折叠出来。v5 §3.3 没有定义这个载体，按字面无法实现。

另外两个需要修正/定案的点：

- **`saveSelection` 的队列顺序在 v5 的微任务方案下是对的**：原 `selectModel` 先同步调用 `saveSelection(非法选择)`，微任务恢复后调用 `saveSelection(lastValid)`，FIFO 队列最终停在 restored。但必须保证恢复时的 `saveSelection` 也在微任务之后；如果挪进同步 `session/event` listener，顺序会反过来，非法选择反而成为最终默认。见 §4。
- **`already-open` 的“模块级串行门”在热重载下不可靠**：如果 HMR 以新模块实例加载（通常如此），模块顶层 Map/WeakMap 会重置，正好丢掉上一代的 close promise。应挂到进程级 `globalThis` Symbol 注册表或 `storageDomain` 实例上的 WeakMap，而不是模块局部状态。见 §7。

除此之外，v5 对上一轮问题的吸收是正确的：D1 明确了二元 family，D2 的 committed 规则自洽，微任务延迟恢复在时序上合法，per-agent `/compact` shadow 与 commands registry 一致，存储两层 + 复合 cleanup + adapter quiesce 的方向成立。修好 D5 的 carrier/service 名称，补齐下面列出的边界语义与测试后，可以进入实施。

---

## 1. 机制事实（F1–F10）逐条核对

| 条目 | 结论 | 证据/说明 |
| --- | --- | --- |
| F1 宿主级 pre-step / session-event 能收到所有 agent | **成立** | 无 scope tag listener 放行：`DSH/dsh-scope/src/index.ts:171-182`；SessionStore 用宿主 `emitCtx` + carrier 广播：`DSH/dsh-session-store/src/index.ts:405-417,676` |
| F2 session/event 广播期间 appending=true，同步 append 会 reenter | **成立** | `DSH/dsh-session-store/src/index.ts:462-473,485-500`；`model.select` append：`DSH/dsh-agent/src/model-selection.ts:114-117`；`agent.inject` 经 inbox splice append：`DSH/dsh-agent-loop/src/inbox.ts:310` |
| F3 reject 无 messages、blocked 无提示、claimed 消息不落 user/message | **成立** | `DSH/dsh-agent/src/runtime-types.ts:139-147,321-329`；`DSH/dsh-agent-loop/src/agent.ts:336-340,408-415`；`DSH/dsh-client-ui-chat/src/client/conversation-nodes/turn-error.ts:38-52` |
| F4 model/selection 是 pending 选择 | **成立** | `DSH/dsh-agent/src/model-selection.ts:114-117` |
| F5 requestHeader 增量折叠，snapshotEvents deprecated | **成立** | `DSH/dsh-session-store/src/index.ts:504-524`；`DSH/dsh-session/src/session.ts:82-92,183-191` |
| F6 compaction 无 per-provider 扩展点，单例 Service，agy surface 不兼容 | **成立（“不能装饰”宜改为“不是官方扩展点且语义不兼容”）** | `DSH/dsh-compaction/src/index.ts:112-124,138-195`；`DSH/dsh-compaction-basic/src/index.ts:193-230,439-491`；`DSH/dsh-command-compact/src/index.ts:68-75` |
| F7 Cordis 顶层 effect 并行，单个 effect 内串行 | **成立** | `DSH/cordis/src/fiber.ts:736-754` vs `455-471` |
| F8 storageDomain 名字 reserved 到 close 完成 | **成立** | `DSH/dsh-storage-domain/src/index.ts:72-74,105-109,157-160` |
| F9 `selectModel` 会无条件调用 `saveSelection(selected)` | **基本成立，需补“排队而非立即覆盖”** | `DSH/dsh-api-session-controller/src/commands.ts:179-185`；`DSH/dsh-agent-default-model/src/index.ts:50-51,77-96` |
| F10 `uiConversation.input.for(actx).notify` 是官方接口 | **不成立** | `UiConversation` 只暴露 events/views/groups/userText/interactions/binding，无 input：`DSH/dsh-client-ui-conversation/src/client/conversation/assembly.ts:313-333`；`input` 在 `conversation` 服务：`DSH/dsh-client-ui-conversation/src/client/service.ts:157-160`；正确调用见 `.../queue/QueueDock.tsx:428-435` |

`notify` 本身是官方接口、会立即更新 per-session notice 状态：`DSH/dsh-client-ui-conversation/src/client/contract/input.ts:223-231`；实现 `.../input/facade.ts:684-687`。错的只是服务名，不是 notify 能力本身。

---

## 2. 微任务主拦截路径复核

### 2.1 微任务里是否已脱离 appending？

**是。** 只要在 `session/event` listener 中只调用 `queueMicrotask`（或投递到队列），不直接 append：

- `session/event` 回调在 `session.append()` 的同步调用栈内执行；`entry.appending = true` 在回调前设置，`finally` 在回调返回后、`append()` 返回前清回 `false`：`DSH/dsh-session-store/src/index.ts:485-500`。
- JS 的 microtask 在当前同步调用栈清空后才执行，因此 `agent.model.select()` 和 `agent.inject()` 都不会再处于 `appending=true` 状态。
- 若原始 append 是一个 batch，microtask 会在整个 batch 的同步 publication 循环和 `finally` 之后才运行：`DSH/dsh-session-store/src/index.ts:405-425`。此时 `session.seq`、投影、surface 已包含完整 batch。

所以 v5 §3.2 的“只登记 + 微任务恢复”在时序上成立。

### 2.2 复检条件是否足够？

v5 的 active / agent 仍在 / `agent.model.current()` 仍是触发值 / 锚定 family 未变 / 异步 resolve 后再复检，**基本足够**，但建议补齐：

- 比较捕获的 `agent` 对象身份（`ctx.agents.get(session.id) === capturedAgent`），而不仅“查得到”；避免同 id 新生命周期/已替换 agent。
- `lastValid` 必须在复检时仍属于锚定 family 且非 undefined；不能只检查它“算过”。
- 微任务里的异步回调必须自己 try/catch 并 `ctx.logger.warn`；`queueMicrotask` 没有 SessionStore 的 per-listener containment，抛出的 rejection 会成为未处理错误。
- 多个非法 selection 连续到达时，每个事件各自调度微任务。最早那个看到当前 selection 已不是自己的触发值会跳过，**最后一个非法 selection 对应的微任务仍会恢复**；这一点要在测试中固定，不能把“触发值已变 → 不动作”理解成所有微任务都不动作。
- 恢复产生的 `model/selection` 再次触发 listener，因 family 与锚定一致而幂等退出；需测试无循环。
- 若 `lastValid` 需要 `session.readEvents()`，它是异步的：在 resolve 后复检 active/agent/current selection/anchor；不要用一个可被旧请求覆盖的共享变量。

### 2.3 事件顺序/用户体验

- 原始非法 selection 已经提交，并已被其它 `session/event` listener、投影、analytics 看到；恢复是第二条 `model/selection`。UI 可能短暂显示别家再回到 restored；控制器的 `model_switch` 分析事件可能已记录一次：`DSH/dsh-api-session-controller/src/commands.ts:167-185`。
- 这是“最终恢复”，v5 已明确，不再算缺陷；但测试要断言最终投影 `next` 回到 restored，且原始非法事件仍在日志中（不能在文档里说成“没有发生”）。
- 若另一个 listener 在同步阶段启动 pre-step（或程序化提交绕过 UI 节拍），pre-step 兜底会接住；因此 §3.4 的兜底不能省。

---

## 3. 即时 notice：Host projection → Client notify

### 3.1 Session projection 不能由 Host 直接写（P0/P1）

v5 §3.3 写：

> Host 恢复后写一个 session projection：`antigravityAcpNotice: { seq, text } | null`。

DSH 的 projection 不是可变的 KV store：

- `ProjectionDefinition` 只有 `init(header, inheritedEventCount)` 和纯同步 `apply(state, event)`；state 必须是 plain JSON：`DSH/dsh-session-projection/src/index.ts:80-108`。
- 注册 API `register()` 只注册定义、返回 handle；handle 提供 `stateOf`/`readerFor`/`dispose`，没有 setter：`DSH/dsh-session-projection/src/index.ts:55-77,350-377,474-480`。
- 服务的方法只有 register/stateOf/snapshot/getProjections/onChanged 等读/注册能力，没有“写投影值”的入口：`DSH/dsh-session-projection/src/index.ts:350-495`。

因此必须二选一：

1. **选一个会话事件作为 carrier**，让投影的 `apply` 从该事件折叠出 notice。最贴近 DSH 扩展面的是 `appendPluginRecord()` 产生的 `ignorable` plugin record：`DSH/dsh-session-store/src/index.ts:131-163`。它不进入 model-visible surface，fork/resume 携带，未识别的读者跳过。注意：该 API 的文档标注它面向 `packages/experimental/` 的生产代码，属实验性契约；若采用，设计要明确接受这个依赖，并给 record type（如 `plugin:antigravity-acp/notice`）和 data schema。未知事件类型只有带 `ignorable` marker 才被读取路径容忍：`DSH/dsh-session/src/known-event-types.ts:9-21`。
2. **不用 projection**，改用已有的 Host→Client 通知/remote event 通道（或一个独立的 client store），不要声称通过 projection 写入。

`model/selection` 本身不足以承载文案：它的 data 只有 provider/model/reasoningEffort（`DSH/dsh-agent/src/model-selection.ts:34-36,114-117`），没有可安全附加的 notice 字段；从“非法→同 family”序列推断 notice 也无法区分用户自行切回和插件恢复。**v5 必须明确 carrier，否则 D5 不可实现。**

### 3.2 投影注册的约束（若走 projection）

建议在设计中写清：

- key 为 `antigravityAcpNotice`，state 为 `{ seq, text } | null`；state 必须是 plain JSON（上面 `80-86`）。
- `stateVersion` 必须是非负整数：`DSH/dsh-session-projection/src/index.ts:439-440`；初版用 1，之后改语义再递增。
- `stateSchema`、`init`、纯同步 `apply`（不相关事件返回同一 state 引用）必填：`80-108`。
- 客户端可见必须提供 `wire.viewSchema` + `wire.view`：`110-137`；建议 `summary:false`，否则 notice 会进入 Session summary 载荷：`122-129`、`DSH/dsh-session-projection/src/types.ts:13-21`。
- `view` 返回的对象在未变化时应复用引用，否则会无意义地发布：`113-121`。
- `register()` 是可 await 的，文档要求发布 consumer 前 await：`355-377`；当前插件已有 `ctx.inject(['sessionProjections'], async scope => { await register(...) })` 的模式（`src/host/index.js:53-61`），notice 投影应同样注册并 await，且在 `sessionProjections` 不可用时明确降级（只做恢复、无即时 notice，不能阻塞锁）。
- `seq` 最好直接取 carrier plugin record 的 `seq`（单调、持久、跨热重载稳定）；不要用模块内自增计数器，否则 HMR/重载会回绕并造成重复通知。

### 3.3 客户端调用：服务名与 actx

**正确 API 是 `conversation` 服务，不是 `uiConversation`。**

- `ConversationController` 注册为 `conversation`，并暴露 `readonly input: SessionInputResolver`：`DSH/dsh-client-ui-conversation/src/client/service.ts:157-160`。
- QueueDock 的官方用法：`const actx = ctx.sessions.scope(sessionId); const conversation = actx.get('conversation'); conversation.input.for(actx).notify(level, text)`：`.../queue/QueueDock.tsx:428-435`。
- `uiConversation` 是 `UiConversation` 服务（`.../conversation/assembly.ts:313-333`），没有 `input`；`uiConversation.input.for` 会抛 TypeError/undefined，不是“已有接口的轻微改名”。

拿 `actx`：

- 客户端 `ctx.sessions.scope(sessionId)` 返回 `AgentContext | undefined`，只在该 session 当前 retained generation 存在时返回：`DSH/dsh-api-session-controller/src/client/sessions/service.ts:522-529`；契约见 `.../contract/sessions.ts:171`。
- 当前插件客户端 `inject` 只有 `['slots','locale','configForms']`（`src/client/index.js:1317`），没有 `sessions`/`conversation`。需要把 `sessions`、`conversation` 加进客户端 inject，或用 `ctx.get('sessions')` / 嵌套 `ctx.inject` 延迟获取。建议在 slot 的 `inject: (sessionId) => ...` 里取 `ctx.sessions.scope(sessionId)`，再 `actx.get('conversation')`。
- `scope(id)` 可能为 `undefined`（session 切换、已移除、非当前 retained generation）；`SessionInputResolver.for(actx)` 在 binding 不再当前时会抛 `conversation.input.for requires a retained Session scope`：`.../input/hub.ts:130-137`。所以调用必须判空并 try/catch，不能把异常抛进 render。
- `notify` 是 session-routed 的：即便用户已经切到别的 session，仍会落到原 session 的 composer；这符合 D5，但组件必须在原 session 还 retained 时调用，否则丢弃/记日志。

### 3.4 投影触发的去重/重放

v5 只写“看到 seq 变化 → notify”，这会产生一个初始挂载重放问题：

- projection 值会通过 baseline/cached values 进入 client 的 `ProjectionValueStore`：`DSH/dsh-api-session-controller/src/client/sessions/projection-store.ts:108-119,196-213`。
- 组件每次 mount、页面刷新、热重载、重新打开 session，都可能首次看到同一个 `{seq,text}`；如果把它当“变化”，就会重复弹旧 notice。
- 建议组件维护 `lastNotifiedSeq`（按 session）：首次收到有效值时只初始化 baseline，不 notify；仅当 `seq > lastNotifiedSeq` 才调用 `notify` 并更新。若产品希望“未读 notice 在重新打开时也显示”，需要明确 ack/seen 语义，不能无说明地每次重放。
- 多窗口/多客户端同时打开时，每个窗口都会看到新 seq；是否各自提示一次要写进边界行为。至少不能由 Host 侧再重复追加同一条 notice。
- 若恢复发生在组件未挂载（session 不在前台）时，重新挂载只初始化 baseline，不会提示；这符合“恢复时即时”但不符合“以后必须看到”。需要明确。

---

## 4. `agentDefaultModel.saveSelection(lastValid)` 的队列与竞态

### 4.1 结论：v5 的微任务顺序下，最终默认会回到 restored

- `AgentDefaultModelConfig.saveSelection` 用 `this.saves = this.saves.then(...)` 串行化，保存按调用顺序 FIFO，不按时间戳或“最后调用覆盖”；失败会 catch 后让后续保存继续：`DSH/dsh-agent-default-model/src/index.ts:50-51,77-96`。
- 控制器 `selectModel` 的顺序是：`await resolveCallConfig` → `agent.model.select(selected)` → 立即 `void saveSelection(selected)`：`DSH/dsh-api-session-controller/src/commands.ts:179-185`。
- 我们的恢复在 `queueMicrotask` 中运行；微任务一定在原同步调用栈（包括 `selectModel` 的 `saveSelection(selected)` 调用）结束后才运行。因此队列是：
  1. 原 `saveSelection(非法选择)`；
  2. 恢复后的 `saveSelection(lastValid)`。
  最终默认是 restored。
- 如果之后用户又做一次合法选择，它的 save 在队列更后面，最终以那次合法选择为准；这符合“last user action wins”。

### 4.2 必须遵守的约束

- **不要把恢复时的 `saveSelection(lastValid)` 挪进同步 `session/event` listener。** 那样它会在原 `selectModel` 调用 `saveSelection(selected)` 之前入队，最终默认反而停在非法选择（同时还会命中 append reentry）。D4 的正确性依赖“恢复在微任务后”这个顺序。
- 调用 `saveSelection(lastValid)` 要 `await` 或 `.catch` 并记录；否则失败会静默丢默认恢复。原控制器自己有 catch（`commands.ts:181-185`），插件侧也要有。
- 没有 `configEditor` 或 `fiber.entry` 时 `saveSelection` 直接返回（`dsh-agent-default-model/src/index.ts:85-88`）；这不影响当前 session，但设计要接受默认不会落盘。
- `lastValid` 为 undefined 时不得调用 `saveSelection(undefined)`；必须先走 §6 的可见失败路径。

---

## 5. family 锚定与边界行为表

### 5.1 D1/D2 已清楚且自洽

- D1 二元 family：`antigravity-acp` 为 `antigravity`，其它所有 provider 为 `dsh`；DSH-native 会话内部可自由换 provider，只禁 AG↔非 AG。v5 边界表第 119 行“非 AG 会话内选另一非 AG 允许”与 D1 一致，上一轮“dsh 桶语义”已明确。
- D2：binding 存在或 `requestHeader` 存在即已开始；两者都没有才空白自由。与 `request/header` 先于 stream、binding 在 adapter 发送前写入的顺序一致：`DSH/dsh-agent-loop/src/agent.ts:638-674`、`src/host/adapter.js:455-463`。

### 5.2 仍需明确的边界

1. **binding-only（有 binding、无 requestHeader）**：v5 §3.1 已说算 committed，但边界行为表没有这一行。正常流程 header 先于 binding；异常/崩溃窗口下 `lastValid` 只能从同 family 的 `model/selection`、`agent.options`（同 family）或 `binding.lastAgyModel` 构造。若都没有，不能 `select(undefined)`；需要明确“保留当前非法选择 + 可见失败/日志”的行为。v5 第 121 行只写“走可见失败（待实现时定文案）”，进入实现前应定具体通道与文案。
2. **非 agent / 独立 session 的 `session/event`**：`ctx.agents.get(session.id)` 查不到时直接忽略（v5 §3.2 已说），边界表未列。不是阻塞，但测试应覆盖。
3. **同一 tick 多个非法 selection**：如 A→B 两个都非法，A 的微任务因当前是 B 跳过，B 的微任务应恢复。边界表只写“触发值已变 → 不动作”，容易让实现误以为两个都跳过；建议改为“旧微任务跳过；最新非法选择对应的微任务恢复”。
4. **pre-step 兜底且 `lastValid` 为空**：§3.4 只说“恢复 + 抛 LlmError”，但无值可恢复时不能 select。需要明确是直接抛可见错误，还是先保留 selection 再抛；否则实现会调用 `select(undefined)`。
5. **notice 不可用/组件未挂载/actx 已失效**：D5 的即时提示依赖 sessionProjections、client conversation 服务和当前 retained actx。任一层缺席时应“恢复仍成功、notice 缺失并记日志”，不能影响锁。边界表没有这类降级行。
6. **`saveSelection` 失败/无 configEditor**：当前 session 仍 restored，但全局默认可能停在非法值；需要记录、是否重试/提示的语义。
7. **多窗口/重开 session 的 notice 重放**：见 §3.4，边界表未覆盖。
8. **空白会话 pending 选了 AG 的 `/compact` 可见性**：v5 §3.5 说“按现状，保持”，但识别条件只列 binding/header；当前 `isAntigravityAgent` 还看 `agent.model.current()`/`agent.options`（`src/host/compact-command.js:4-12`）。需明确到底保持哪一套，否则“按现状”与公式不一致。

---

## 6. `/compact` 与存储/cleanup 的复核

### 6.1 `/compact` per-agent shadow：正确

- commands registry 明确 global + agent-scoped shadow：`DSH/dsh-commands/src/index.ts:260-263,324-332,471-473`。
- `agent.ctx.inject(['commands'], callback)` 返回 fiber：`DSH/cordis/src/registry.ts:165-178,302-304`；`fiber.dispose()` await unload：`DSH/cordis/src/fiber.ts:294-321`。当前 `compact-command.js` 保存 fiber 并等待 dispose：`src/host/compact-command.js:58-65,71-100`。v5 保留这个做法正确。
- 但 **D3 的“其它 provider 走全局 command”在当前 profile 不成立**：本轮 live Config 查询实测 `command-compact` 与 `compaction-basic` 仍为 `inactive`（`cordis_inspect listConfigs`）。没有全局 command 时，非 AG 会话没有 `/compact`。设计应加前置条件：“其它 provider 的 `/compact` 由宿主启用 command-compact + compaction-basic 提供；插件只保证不破坏它”。如果目标是开箱即用，需要另行决定是否启用/提供原生 compaction；不能假定它已在场。
- 空白 AG pending 选择的识别条件问题见 §5.2 第 8 条。

### 6.2 存储与 quiesce：方向成立

- 两层 store + snapshot、复合 cleanup 串行、`already-open` 语义与上一轮一致，v5 已正确吸收。`adapter.dispose()` 要跟踪 in-flight prompt 与后台 `recordContextWindow` 写，方向正确（当前实现只关 sessions/retiring，未 await activePrompts：`src/host/adapter.js:630-643,431,540-545`；v5 §3.6 已承诺改）。
- **新的 `already-open` 串行门不能放模块顶层**。v5 第 101-102 行写“模块级串行门（键=storageDomain 实例+domain名）”。热重载若重新求值模块，新模块的 Map 是空的，上一代 close promise 不可见，门失效；这恰好发生在设计要解决的 hot reload 场景。建议：
  - 用 `globalThis[Symbol.for('dsh-antigravity-acp.storage-gate')]` 这样的进程级注册表，或把 WeakMap 挂在 `storageDomain` 服务实例上（若服务实例跨 reload 复用）；
  - key 用 service 实例 + domain name；
  - 仍保留有限重试与显式失败。
- `adapter.dispose` 真正 quiesce 是必须的：当前 `activePrompts` 只是计数，不是 promise；实现时要么记录每个 prompt/后台写入 promise，要么所有 store 访问统一经过 active 门禁。否则 `await adapter.dispose()` 返回后仍可能有异步 finally/后台写触达已关闭 store。

---

## 7. 其它 client 设计

- `useProjection('antigravityAcpNotice')` 在运行时接受开放 key：`ProjectionValueStore.faceOf(key: string)` 不要求 key 预先在客户端类型表中声明（`DSH/dsh-api-session-controller/src/client/sessions/projection-store.ts:108-119,202-205`）。但插件若要类型化，需要 augment `SessionProjectionMap`；纯 JS 可运行，仍需 host 注册带 `wire` 的投影。
- 组件应挂在 session-scoped slot（例如当前已有的 `conversation.composer.dock` list/session 域），拿 `sessionId`/`useProjection`；不要用 root-scope 组件猜当前 session。v5 未指定具体 slot，实施时要定，且只允许一个组件负责 notify，避免重复提示。
- v5 §3.7 的 usage shadow 方向（探测 priority、捕获失败、透传 native props、校验 native entry、别猜 mode）合理；不是本轮阻断项。仍需实现时明确“同 id 同 priority 冲突”时如何选值，以及失败隔离不影响其它 slot。
- `uiConversation.input.for` 的服务名错误会直接影响 notice；即使改为 `conversation`，也要在 client `inject` 中加入 `sessions` 与 `conversation`（或嵌套 inject）。当前 `src/client/index.js:1317` 只有 `slots/locale/configForms`，`1327` 只对 `uiConversation` 做 failed reasoning。

---

## 8. 测试计划还缺什么

v5 §5 已覆盖重入负向、延迟恢复、family、compact、storage、slot 等，需补：

1. **投影 carrier**：没有 carrier 事件时投影永远 null；用 `appendPluginRecord`/选定 carrier 后投影值按 seq 更新；hot reload/重开后 seq 不重复。
2. **notice 服务名**：真实 client 测试断言 `conversation.input.for(actx).notify` 被调用，且 `uiConversation` 上没有 input（防止回归到错误 API）。
3. **actx 生命周期**：`ctx.sessions.scope(id)` 返回 undefined、session 切换、`for(actx)` 抛 retained scope 错误时，组件不崩溃、不提示错 session。
4. **notice 重放**：mount/刷新/重开时已有 seq 不重复 notify；新 seq 才 notify；多组件只提示一次。
5. **saveSelection FIFO**：原非法选择 save 先入队、restore save 后入队，最终 `currentSelection()` 为 restored；如果误把 restore save 放同步 listener，测试应失败（断言顺序反转）。
6. **lastValid 为空**：binding-only、无 header、`agent.options` 为别家、`lastAgyModel` 缺失；断言不调用 `select(undefined)`/`saveSelection(undefined)`，走可见失败。
7. **同 tick 多次非法选择**：最新微任务恢复、旧微任务跳过、无循环。
8. **already-open 门跨模块 reload**：模拟模块重新求值，旧 close promise 仍在进程级注册表可见；否则门失效测试应能抓到。
9. **adapter in-flight**：prompt 未 settle、`recordContextWindow` 后台写未 settle 时 dispose，断言 store.close 最后且无 close 后访问。
10. **compact 部署前提**：command-compact 未启用时非 AG 无 `/compact`；启用后全局与 shadow 的覆盖关系。
11. **pre-step 兜底**：恢复后抛 `LlmError`、claimed 消息退回 inbox；`lastValid` 为空时不能恢复成别家。

---

## 9. 缺陷清单（v5）

| 级别 | 发现 | 证据 | 建议 |
| --- | --- | --- | --- |
| P0 | F10/§3.3 调用 `uiConversation.input.for`，但 `UiConversation` 没有 `input`；正确是 `conversation.input.for(actx)` | `DSH/dsh-client-ui-conversation/src/client/conversation/assembly.ts:313-333`；`.../client/service.ts:157-160`；`.../queue/QueueDock.tsx:428-435` | 改为 `conversation.input.for(actx).notify`；client inject 增加 sessions/conversation 或嵌套 inject |
| P0/P1 | Session projection 无 Host 写 API；v5 未定义承载 notice 的会话事件/通道 | `DSH/dsh-session-projection/src/index.ts:80-108,350-377,474-480`；`DSH/dsh-session-store/src/index.ts:131-163` | 选 carrier（如 ignorable plugin record）或改用其它 Host→Client 通知通道；定义 schema/stateVersion/wire |
| P1 | `saveSelection` 顺序只有在恢复 save 仍位于微任务之后才正确；若移入同步 listener 会反向覆盖 | `DSH/dsh-api-session-controller/src/commands.ts:179-185`；`DSH/dsh-agent-default-model/src/index.ts:50-51,77-96` | 把 `saveSelection(lastValid)` 放在微任务恢复后；await/catch；测试 FIFO |
| P1 | `already-open` 串行门放“模块级”状态，HMR 新模块实例会丢失旧 close promise | v5:101-102；`DSH/dsh-storage-domain/src/index.ts:72-74,105-109,157-160` | 用 globalThis Symbol 注册表或挂在 storageDomain 实例上的 WeakMap；测试模块重新求值 |
| P1 | `lastValid` 为 undefined 时的可见失败通道/文案未定；不能 select/save undefined | v5:53,121；§3.4:79-80 | 明确不恢复、保留选择、走选定可见错误；补边界表/测试 |
| P1 | 投影 notice 的首次挂载/重开/多窗口重放未定义；若把初始值当变化会反复提示 | `DSH/dsh-api-session-controller/src/client/sessions/projection-store.ts:108-119,196-213` | 以 seq 做 baseline/seen；明确未读语义；多窗口行为写表 |
| P1 | D3 依赖全局 `/compact`，但当前 profile 的 command-compact/compaction-basic 仍 inactive；非 AG 会话实际没有该入口 | 本轮 `cordis_inspect listConfigs` 实测；v5:19,83-91 | 写明宿主前置条件，或另案启用原生 compaction；不要把“其它 provider 走全局”当现成事实 |
| P1 | `adapter.dispose()` 当前未 await activePrompts；v5 只写“要跟踪”，需落实到实现约束 | `src/host/adapter.js:630-643,431,540-545`；v5:99-100 | 跟踪 in-flight promise/所有后台写，统一 active 门禁 |
| P2 | 边界表漏 binding-only、无 agent session、同 tick 多次非法、notice 不可用/actx 失效、save 失败、compact pending 选择 | v5 §4:112-124；§3.5:87-88 | 补齐表与测试 |
| P2 | v5 §3.3 的 `seq` 来源未定；模块内计数器会随 HMR 重置 | v5:71-75；projection state plain JSON 约束 | 用 carrier event 的持久 seq 或等价单调源 |
| P2 | 客户端 slot 未指定；当前 inject 不含 sessions/conversation | `src/client/index.js:1317,1327`；v5:72-73 | 明确 session-scoped slot 与依赖注入，单点负责 notify |

---

## 10. 进入实施前必须改/定案

1. **修正 notice 服务名**：`conversation.input.for(actx).notify('info', text)`（不是 `uiConversation`）；client 注入 `sessions` 与 `conversation`（或嵌套 `ctx.inject`），处理 `scope(id) === undefined` 与 `for(actx)` 的 retained-scope 异常。
2. **为 notice 选定 carrier**：若继续用 projection，必须用可持久化事件（推荐 `ignorable` plugin record）承载 `{text}`，投影从其 `seq` 折叠；明确 record type/data schema、stateVersion、wire view、`summary:false`、注册 await。若不走 projection，改选其它 Host→Client 通道。否则 D5 只是概念图，不能实现。
3. **notice 去重语义**：组件以当前 seq 为初始 baseline，仅新 seq 才 notify；定义重开/多窗口行为。`seq` 用 carrier 的持久 seq，不用模块计数器。
4. **保证 D4 顺序**：`saveSelection(lastValid)` 只能在微任务恢复后调用；测试原非法 save → restore save 的 FIFO 最终值；失败要记录。
5. **`lastValid` 为空**：明确不调用 `select(undefined)`/`saveSelection(undefined)`，保留当前选择并走可见错误；边界表补 binding-only、无 header、`lastAgyModel` 缺失。
6. **修 already-open 门**：不要模块级 Map；使用进程级 Symbol 注册表或挂 service 实例的 WeakMap，键为 storageDomain 实例 + domain name；保留有界重试和显式失败。
7. **落实 adapter quiesce**：跟踪 in-flight prompt 与后台写；store.close 前所有读写 settle，所有旁路 store 访问过 active 门禁。
8. **补 D3 部署前提**：当前全局 command-compact/compaction-basic inactive；要么明确这是宿主另行启用的前提，要么另行设计启用/提供原生 compaction。per-agent shadow 本身保持。
9. **补边界表与测试**：§5.2 的 8 条边界与 §8 的 11 类测试，尤其重入负向、微任务、投影 carrier/重放、save FIFO、already-open 跨 reload、actx 失效。

完成 1–9 后，v5 的总体方向可以进入实施；核心模型族锁与 per-agent compact 方案无需再推翻。

---

## 11. 未验证 / 不确定

- 本轮未实际运行真实 client 组件或真实 SessionStore 的重入/微任务实验；结论来自 DSH 0.3.0-rc.3 源码的显式调用链和约束。
- 未实际验证 `appendPluginRecord` 在外部（非 packages/experimental）插件中的策略合规性；它是目前最贴近投影 carrier 的官方 API，但文档带 experimental 限制，采用前需确认可接受。
- 未实际验证 `useProjection` 初始 baseline 在具体 slot 的挂载时序；去重设计需端到端测试。
- 未修改任何源码、设计稿或 profile；本文件是唯一新增产物。
