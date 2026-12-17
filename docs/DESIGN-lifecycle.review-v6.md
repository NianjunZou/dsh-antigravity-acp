# 第四轮终审：DESIGN-lifecycle v6

- 评审对象：`docs/DESIGN-lifecycle.md`（评审稿 v6）
- 前几轮报告：`docs/DESIGN-lifecycle.review.md`、`…review-v3.md`、`…review-v5.md`
- 评审日期：2026-12-17
- 对照版本：安装版 DSH `0.3.0-rc.3`
- 评审范围：只评审，不改源码、设计稿或 profile

## 结论

**可以进入实施（有条件）。** v6 已修正前几轮的全部架构级阻断项，没有发现新的 P0：

- 微任务延迟恢复在 DSH SessionStore 的 `finally` 之后运行，`appending` 已复位；恢复后的 `model.select` 与 `agent.inject` 均合法；
- notice 服务名已改为正确的 `conversation.input.for(actx).notify`；
- notice carrier 使用 `appendPluginRecord` 的 ignorable plugin record，投影 `apply` 确实能拿到完整 `SessionEvent`（含 `event.seq`）；
- `agentDefaultModel.saveSelection` 的 FIFO 顺序在“微任务恢复后才调用”的前提下正确；
- `already-open` 的进程级注册表、adapter quiesce、D3 宿主前提与边界表均已补齐。

实施前仍应把下面三个残余语义写成明确约束（否则某些边界下 D5 不成立）：

1. **`lastValid` 为空时，主微任务路径没有即时可见失败。** v6 §4 只写“保留当前选择；pre-step 抛 LlmError 可见”。如果用户不再发消息，pre-step 不会发生；主路径此时既没有恢复也没有 notice。应让主路径也能通过同一 notice carrier 显示“无法恢复，请手动选择合法模型或新开会话”，或在边界表明确“只有下一次提交才可见”，不能把它写成即时可见。
2. **投影 `apply` 必须校验 plugin record 的 data，并包含 `stateSchema`。** v6 §3.3 写了 state 类型和 `stateVersion`，但没有显式写 `stateSchema`；而且 `appendPluginRecord` 恢复的 data 是 unknown，需要 `pluginRecordOf`/schema 校验后再读 `event.data.text`，畸形记录不能抛异常让整个投影停住。
3. **客户端 `sessions`/`conversation` 注入应保持可选降级。** 若把它们加进根 `inject` 数组，服务缺席时是整个 client 插件不加载，不是 v6 所说的“notice 缺失 + warn”。应使用 `ctx.get` 或嵌套 `ctx.inject`，并在 slot 内处理 `scope(id) === undefined` 与 `for(actx)` 的 retained-scope 异常。

下面逐项给出证据与剩余风险。

---

## 1. 关键 API 事实复核

### 1.1 投影 `apply` 能否拿到 `event.seq`？——能

- `ProjectionDefinition.apply(state, event)` 的参数就是完整 `SessionEvent`：`DSH/dsh-session-projection/src/index.ts:80-108`。
- SessionData 的折叠实现直接把 `view.eventAt(seq)`/`snapshotEvents()` 得到的完整事件传入 `def.apply`，并在成功后用 `event.seq` 推进水位：`DSH/dsh-session-data/src/state.ts:377-395,416-432,244-251`。
- `SessionEvent` 的 envelope 包含 `type/seq/time/data` 等字段；plugin record 也是带 `ignorable: true` 的完整事件：`DSH/dsh-session/src/types.ts:525-556`；`DSH/dsh-session-store/src/index.ts:439-455`。
- 因此 `state = { seq: event.seq, text: event.data.text }` 的 `seq` 来自持久日志，单调且跨热重载稳定；比模块内自增计数器正确。`SessionSeq` 是 branded number，运行时仍是可序列化的 number。

**注意**：`event.data` 的类型是 unknown（plugin record 不在 `SessionEventMap` 中）。读取前应：

- 用 `pluginRecordOf(event)` 或同时检查 `event.type === 'plugin:antigravity-acp/notice'`、`event.ignorable === true`；
- 用 `stateSchema`/zod 校验 `text` 是字符串；不合法时返回上一个 state，不抛异常；
- 投影的 `apply` 必须纯同步，且对所有非 carrier 事件返回同一 state 引用（`DSH/dsh-session-projection/src/index.ts:80-108`）。

### 1.2 投影注册的约束：v6 还缺一个 `stateSchema` 字样

v6 §3.3 列出了 `state` 类型、`stateVersion:1`、`init`、`apply`、`wire`、`summary:false`，但 `ProjectionDefinition` 还要求 `stateSchema`：

- `stateSchema` 是必填字段：`DSH/dsh-session-projection/src/index.ts:88-93`；
- `stateVersion` 必须是非负整数：同文件 `439-440`；
- `wire.viewSchema`/`wire.view` 必填：`110-137`；
- `summary:false` 正确，避免 notice 进入 session summary：`122-129`；
- `view` 未变化时复用引用：`113-121`；
- `register()` 返回可 await 的 handle，文档要求发布 consumer 前 await：`355-377`。

v6 的写法本身是对的，实施时把 `stateSchema` 和 `pluginRecordOf` 数据校验补进代码即可。

### 1.3 Client 的 `sessions` / `conversation` / `actx`

- 正确服务名是 `conversation`：`ConversationController` 注册为 `conversation`，暴露 `readonly input: SessionInputResolver`：`DSH/dsh-client-ui-conversation/src/client/service.ts:157-160`。
- 正确调用：`const actx = ctx.sessions.scope(sessionId); const conversation = actx?.get('conversation'); conversation?.input.for(actx).notify('info', text)`。官方示例见 `DSH/dsh-client-ui-conversation/src/client/queue/QueueDock.tsx:428-435`。
- `UiConversation`（`uiConversation` 服务）确实没有 `input`：`DSH/dsh-client-ui-conversation/src/client/conversation/assembly.ts:313-333`。v6 已改对。
- `ctx.sessions.scope(id)` 的契约是返回 `AgentContext | undefined`，只在 retained generation 存在时返回：`DSH/dsh-api-session-controller/src/client/sessions/service.ts:522-529`；`SessionInputResolver.for(actx)` 在 scope 不再 retained 时会抛：`.../input/hub.ts:130-137`。v6 已要求判空 + try/catch，正确。
- 当前插件客户端根 `inject` 只有 `['slots','locale','configForms']`（`src/client/index.js:1317`），需要补 `sessions`、`conversation`。**但为了满足 v6 的“服务缺席只降级 notice”**，建议用 `ctx.get('sessions')` / `ctx.get('conversation')` 或嵌套 `ctx.inject(['sessions','conversation'], …)`，不要把它们变成整个插件的硬依赖；否则服务缺席会令整个 client 插件不加载。

### 1.4 组件挂哪个 slot？——`conversation.composer.dock` 可行

- 该 slot 是 list/session scope：`DSH/dsh-client-ui-conversation/src/client/contract/slots.ts:321`。
- 现有插件已经在该 slot 注册 `AntigravityUsageDockEntry`，其 props 里实际使用 `useProjection` 与 `sessionId`（`src/client/index.js:1100-1106`）；因此在这里再挂一个无 UI 的 session-scope 组件，能拿到 `useProjection('antigravityAcpNotice')` 与 `sessionId`，实现成本最低。
- 建议给组件唯一 id（如 `antigravity-acp-notice`），只保留一个组件负责 notify；不要在两个 slot/两个组件里各调用一次 `notify`。
- slot 的 `inject` 工厂可接收 `sessionId`（QueueDock 示例 `.../queue/QueueDock.tsx:428-435`），适合在那里解析 `actx`；也可在组件 effect 里调用 `ctx.sessions.scope(sessionId)`，但必须处理 `undefined`/异常。
- `conversation.composer.dock` 只在 composer 渲染时挂载。如果 session 处于不渲染 composer 的界面状态，恢复时组件未挂载，按 v6 的“首次 baseline 不 notify”策略，用户以后打开也不会看到该条 notice。这是可接受的产品取舍，但应在边界表里写成“仅当组件已挂载时即时显示；未挂载时丢弃，不重放”，不要把 D5 绝对化。

### 1.5 `saveSelection` FIFO：v6 的结论正确

- `AgentDefaultModelConfig` 用 `saves = saves.then(...)` 串行队列：`DSH/dsh-agent-default-model/src/index.ts:50-51,77-96`。
- `selectModel` 的顺序是 `agent.model.select(selected)` 后立即调用 `saveSelection(selected)`：`DSH/dsh-api-session-controller/src/commands.ts:179-185`。
- v6 的恢复在微任务中执行，晚于原同步调用栈，因此队列顺序为“非法 save → restored save”，最终默认是 restored。v6 §3.2 第 3 步要求 `saveSelection` 也留在微任务之后，正确。
- 仍要注意：如果实现把 `saveSelection(lastValid)` 移到同步 `session/event` listener 中，它会在原 `saveSelection(selected)` 之前入队，最终默认反而停在非法选择；测试应专门覆盖这个顺序反转。
- `saveSelection` 失败/无 configEditor 时只 warn，当前 session 仍 restored，但默认可能停在别家；v6 边界表已将其列为已知限制，可接受。

### 1.6 微任务恢复与 already-open

- v6 §3.2 的微任务方案成立：`appending` 在 `finally` 置回 `false`（`DSH/dsh-session-store/src/index.ts:485-500`），microtask 在同步调用栈清空后运行；复检 active / 对象身份 / 当前 selection / anchor / lastValid，足以避免旧微任务覆盖新选择。v6 还明确微任务 try/catch，避免无 containment 的异常，正确。
- 同一 tick 多个非法 selection：旧微任务跳过、最后一个非法 selection 的微任务恢复，v6 已写清楚，正确。
- `already-open` 进程级注册表（globalThis Symbol 或 storageDomain 实例上的 WeakMap）解决了模块级 Map 在 HMR 重置的问题；键包含 storageDomain 实例 + domain 名，方案成立。需要测试模块重新求值后旧 close promise 仍可见。
- `adapter.dispose` 跟踪 in-flight prompt 与后台写、所有旁路 store 访问过 active 门禁，是正确且必要的；当前实现的 `activePrompts` 只是计数（`src/host/adapter.js:431,540-545,630-643`），实施时要真的改成可 await 的任务集合。

---

## 2. 残余问题（按严重度）

| 级别 | 问题 | 证据 | 建议 |
| --- | --- | --- | --- |
| P1 | `lastValid` 为 undefined 时，主微任务路径没有即时可见失败；v6 只保证 pre-step 抛 LlmError，但用户不发下一轮时不会触发 | v6 §3.1/§3.2/§4:60,70-74,159；`DSH/dsh-agent-loop/src/agent.ts:292,336-340` | 主路径检测到 lastValid 为空时也写 notice carrier（失败文案），不 select/save；或明确写“仅下次提交可见”并调整 D5 措辞 |
| P1 | 投影 `apply` 读取 `event.data.text` 未写数据校验；`stateSchema` 未在 §3.3 明列 | v6:86-90；`DSH/dsh-session/src/types.ts:525-556`；`DSH/dsh-session-projection/src/index.ts:80-108,439-440` | 用 `pluginRecordOf` + schema 校验；畸形记录返回旧 state；显式列 `stateSchema` |
| P1 | 把 `sessions`/`conversation` 加入根 `inject` 会变成硬依赖，与服务缺席降级目标冲突 | v6:104-107；`src/client/index.js:1317` | 用 `ctx.get` 或嵌套 `ctx.inject` 可选接入；slot 内判空、try/catch |
| P2 | 首次 baseline 不 notify，组件未挂载期间发生的恢复以后也不会提示；D5 只在组件已挂载时成立 | v6:96-103,165-166；`DSH/dsh-api-session-controller/src/client/sessions/projection-store.ts:196-213` | 在边界表明确这是已接受取舍；若要求最终可见，需要未读/ack 状态而不是仅 baseline |
| P2 | carrier 追加失败（session 已 dispose / append 抛错）时恢复已成功但 notice 丢失；v6 只写恢复成功后追加，未写失败语义 | v6:82-92,164 | 将 carrier 写入单独 try/catch，失败只 warn；不影响恢复与 saveSelection |
| P2 | 新依赖 `@deepseek-ai/dsh-session-store` 的 `appendPluginRecord` 是 experimental API，且当前插件 package 未声明该包 | v6:45,84；`DSH/dsh-session-store/src/index.ts:131-163` | 在 package 依赖/peer 中显式声明；记录 experimental 风险；或确认可接受 |
| P2 | notice 的 `stateSchema`/`view` 对象复用/`summary:false` 虽写了 wire/summary，实施时容易漏 `stateSchema` 与畸形 data 处理 | v6:86-91；`DSH/dsh-session-projection/src/index.ts:88-137` | 按 §1.2 固定注册定义；测试非法 record 不使投影停住 |
| P2 | 边界表已大幅补齐，但仍漏“lastValid 为空且没有下一次 pre-step”的可见反馈、carrier 写失败、组件未挂载/重开不重放的明确说明 | v6 §4:149-169 | 补三行边界与测试；尤其区分“即时显示”与“下次提交可见” |

---

## 3. 边界表还需补的三行

1. **`lastValid` 为空（主路径）**：当前 v6 表格第 159 行把“pre-step 抛 LlmError”当作可见反馈，但主路径是 `session/event` 微任务，用户不一定马上进入 pre-step。应补：“微任务发现 lastValid 为空 → 不 select/save，写 notice 失败说明（若 carrier 可用）；pre-step 再次发现则抛 LlmError。” 否则 D5 在这个边界不成立。
2. **notice carrier 写失败**：恢复成功、saveSelection 可能成功，但 `appendPluginRecord` 因 session disposed/append 异常失败 → 只 warn，不影响恢复；客户端无提示。建议单独一行。
3. **组件未挂载/重开**：v6 已写“已有 seq 作为 baseline 不重放”，应进一步写“未挂载期间的新 seq 以后也不提示；多窗口只在各自挂载时提示一次”。这决定 D5 是“当场尽力提示”还是“保证最终可见”，需要产品确认。

另外，v6 第 120-121 行“识别条件：binding 快照 || requestHeader…（保留现有 model.current()/options 的空白 pending 兜底）”与第 169 行“空白会话 pending 选 AG 的 /compact 保持现状”一致，但要确保实现代码真的保留 `isAntigravityAgent` 的两个 fallback，而不是只按公式判断。

---

## 4. 测试计划补充

v6 的 16 条测试已覆盖大部分问题，建议再补：

- 投影 `stateSchema`/`pluginRecordOf` 畸形 record：非字符串 text、缺 text、非 ignorable、错误 type，投影不抛、不改变 state。
- `lastValid` 为空且用户不再发送消息：主路径不 select/save，notice 失败提示出现（或明确无提示的已接受行为）。
- carrier `appendPluginRecord` 抛错：恢复仍成功、saveSelection 仍执行、只 warn。
- client 服务缺席：`sessions`/`conversation` 缺失时插件其余 UI 仍注册，notice 降级；不能整个 client 插件不加载。
- `actx` 在 effect 执行前失效：`scope(id)` undefined、`for(actx)` 抛 retained-scope 错误，均不抛进 render。
- notice baseline：组件挂载时已有 seq 不 notify；组件未挂载期间的新 seq 重新挂载不 notify；挂载期间新 seq 只 notify 一次。
- `appendPluginRecord` 依赖解析：插件从安装 profile 能 import `@deepseek-ai/dsh-session-store`，且 `PluginRecordMap`/record type 校验通过。

---

## 5. 最终判断

v6 已把前几轮所有 P0 级问题解决：reject UX 不再作为主路径、compaction 不再接错 seam、family 锚定不再被 pending selection 污染、notice 服务名与 carrier 正确、saveSelection 顺序有解、already-open 有进程级门、adapter quiesce 有明确实现要求。

**建议结论：可进入实施；把 §2 的 P1 三项作为编码前必须落地的约束，P2 作为实现时补齐项。** 不需要再整体重写设计，也不应再回到 `ctx.compaction` 装饰方案。

---

## 6. 未验证 / 不确定

- 本轮未实际运行真实 client 组件、真实 SessionStore 或真实 `appendPluginRecord` 流程；结论来自 DSH 0.3.0-rc.3 源码的显式调用链。
- 未实际验证外部插件调用 `appendPluginRecord` 的部署合规性；v6 已明确接受 experimental 依赖，实施时应确认 profile 能解析 `@deepseek-ai/dsh-session-store`。
- 未实际验证 `conversation.composer.dock` 在所有 UI 状态下都挂载；若某些界面不渲染 composer，notice 的“即时”只在这些界面成立，需按产品取舍确认。
- 未修改任何源码、设计稿或 profile；本文件是唯一新增产物。
