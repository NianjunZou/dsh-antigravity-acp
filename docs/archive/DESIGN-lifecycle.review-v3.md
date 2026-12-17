# 第二轮评审：DESIGN-lifecycle v3

- 评审对象：`docs/DESIGN-lifecycle.md`（草案 v3）
- 上一轮报告：`docs/DESIGN-lifecycle.review.md`
- 评审日期：2026-12-17
- 对照版本：安装版 DSH `0.3.0-rc.3`；`dsh-connect-workbuddy 5.40.0`
- 评审范围：只复核，不改源码、设计稿或 profile

## 结论

**v3 已正确吸收上一轮的三条 P0 结论，但还不能直接进入实施。**

已吸收的部分：

- **reject UX**：v3 明确承认 reject 不带 messages、blocked 无失败提示、claimed 消息不落 `user/message`，并把 reject 降为最后防线（v3 §3.2、§5）。
- **compaction seam**：v3 放弃装饰/替换 `ctx.compaction`，保留官方支持的 per-agent `/compact` shadow（v3 §3.3）。
- **family 锚定**：v3 改为 binding 快照优先，其次 `requestHeader()`，不再用 pending `model/selection` 锚定 family（v3 §3.2 第 1 条）。
- **存储**：保留持久化 store + 只读快照两层，使用一个复合 cleanup effect 串行收尾（v3 §3.1），方向正确。

**但 v3 新引入的主拦截路径按字面不能工作**：

> 在宿主级 `ctx.on('session/event')` 里看到非法 `model/selection` 后，立即 `agent.model.select(lastValid)` + `agent.inject(notice)`。

DSH `session/event` 是**提交后广播**；SessionStore 在广播期间把 `entry.appending` 置为 `true`，任何 listener 同步再次 `session.append()` 都会抛：

`session append cannot reenter while another append is being published`

而 `agent.model.select()` 会 append `model/selection`，`agent.inject()` 也会 append `agent/inbox/spliced`。因此这两个“立即”动作都会失败；异常还会被 `session/event` 的 per-listener containment 捕获并只写 warn，**原始非法选择仍保留，恢复没有发生**。这是新的 P0 阻断项。

修正方向是：把恢复选择与 notice 都放到当前 append 发布**结束之后**（微任务/串行队列），并做 active、family、当前 selection、generation 复检；pre-step 兜底则必须明确使用可见错误通道，不能是静默 reject。完成这些修正并澄清下面的 family 语义后，可以进入实施，不需要再回到 compaction seam 方案。

---

## 1. 第一轮 P0 的吸收情况

| 上一轮 P0 | v3 是否吸收 | 说明 |
| --- | --- | --- |
| reject 不能带 `decision.messages`，blocked 无提示且吞消息 | **是，结论吸收** | v3 第 16-17、67、80 行已写明；但 pre-step 兜底“恢复并报可见错误”的具体机制仍未写明（见 §2.4） |
| `/compact` 不能靠装饰/替换 `ctx.compaction` | **是** | v3 第 87-101 行完整保留上一轮理由，改为 per-agent command shadow |
| family 不能从最近 `model/selection` 取 | **是** | v3 第 72-75 行改为 binding → `requestHeader()` → 未开始；但 `lastValid` 无值时的行为、`dsh` family 粒度仍需明确（见 §3） |

---

## 2. 新的主拦截路径：`session/event` 里同步恢复是否成立？

### 2.1 宿主级 `ctx.on('session/event')` 能否收到所有会话事件？

**能。**

- `session/event` 是 `this: Scoped<Session>` 的 agent/session 主题事件，scope 过滤同样走 carrier：`DSH/dsh-session/src/index.ts:64-77`。
- SessionStore 用 `scopeTarget(session, scopeOf(this.ctx))` 建 carrier，并用 `entry.emitCtx`（SessionStore 自己的宿主 ctx）收集回调：`DSH/dsh-session-store/src/index.ts:405-417,676`。
- 没有 scope tag 的宿主级 listener 被 `scopeTarget` 直接放行：`DSH/dsh-scope/src/index.ts:171-182`。
- 大量宿主插件正是这样用的；例如 `dsh-compaction-basic` 在插件 ctx 上直接 `ctx.on('session/event', …)`：`DSH/dsh-compaction-basic/src/index.ts:236-240`。

所以 v3 的前提“宿主级 `ctx.on('session/event')` 能收到所有会话的 `model/selection`”成立。限制仍是：插件 ctx 必须是宿主级未打 scope tag 的 ctx。

### 2.2 在 listener 里同步 append 是否合法？——不合法（P0）

这是 v3 的关键错误。

1. `session/event` 的契约是**post-commit、fire-and-forget**：回调在日志 push 之后执行，observer 失败只记日志，不影响已提交的 append：`DSH/dsh-session/src/index.ts:64-77`；实现见 `DSH/dsh-session-store/src/index.ts:405-417,482-495`。
2. 在调用 observer 前，SessionStore 设置 `entry.appending = true`；只有所有回调执行完的 `finally` 才置回 `false`：`DSH/dsh-session-store/src/index.ts:485-500`。
3. `publicationEntry()` 明确拒绝重入：
   - `if (entry?.appending) throw new Error('session append cannot reenter while another append is being published')`
   - 见 `DSH/dsh-session-store/src/index.ts:462-473`。
4. `agent.model.select()` 会同步 `session.append('model/selection', …)`：`DSH/dsh-agent/src/model-selection.ts:114-117`。因此 listener 里调用它会命中上面的重入检查。
5. **`agent.inject()` 也一样**：`agent.inject` → `agent.send(..., false)` → `inbox.splice(...)` → `this.session.append('agent/inbox/spliced', splice)`：`DSH/dsh-agent-loop/src/agent.ts:169-188`，`DSH/dsh-agent-loop/src/inbox.ts:300-316`。所以“恢复选择 + 立即 inject notice”两个动作都不能在 `session/event` 回调内同步执行。
6. 异常不会让原始 append 失败，也不会冒泡给用户：`invokeContainedSessionObservers` 对每个回调 try/catch，只 `ctx.logger.warn('session "...": session/event listener threw: ...')`：`DSH/dsh-session-store/src/index.ts:23-40`。结果是：**非法选择照常生效，恢复静默失败，用户只可能在日志里看到一条 warn。**

**结论**：v3 §3.2 第 2 步按“立即”实现时，主拦截路径完全失效；必须改成“提交后延迟恢复”。这是进入实施前必须修掉的 P0。

### 2.3 延迟恢复应该怎么做，及会有什么后果

可行的方向（不是逐行实现要求）：

- 在 `session/event` 回调里只做轻量登记：确认是 `model/selection`、属于本插件关心的 session、family 与已锚定 family 不同；然后 `queueMicrotask(...)` 或投递到插件内的串行队列，**不要在回调栈内 append**。
- 微任务在当前 append 的 `finally` 把 `appending` 置回 `false` 之后运行，此时 `agent.model.select(lastValid)` 和 `agent.inject(notice)` 才是合法的普通 append。
- 延迟回调必须复检，避免旧请求覆盖新选择：
  - 插件仍 active（未 dispose）；
  - `ctx.agents.get(session.id)` 仍存在；
  - 当前 `agent.model.current()` 仍是触发时那个非法 selection；
  - 当前锚定 family 仍与它不一致；
  - 若中途用了异步 `readEvents()` 算 `lastValid`，resolve 后再复检一次。
- 恢复后再次 append 的 `model/selection` 会重新进入 `session/event`；因为它的 family 与锚定 family 相同，listener 必须幂等退出，不能形成循环。
- **notice 不会即时显示**：`agent.inject()` 只是把消息放进 `next-step` 队列且不 wake driver：`DSH/dsh-agent/src/runtime-types.ts:264-272`，实现见 `DSH/dsh-agent-loop/src/agent.ts:186-188`。用户若不再发下一轮，这条 notice 可能一直不进入 surface/UI。v3 说“可见 notice”要降级为“下一次提交时可见”，或另找即时提示渠道。
- **事件顺序不是“从未发生”**：原始非法 `model/selection` 已经提交，并已被其它 listener/投影/分析看到；延迟恢复会产生第二条 `model/selection`。`modelSelection` 投影先短暂显示别家，再恢复；UI 可能闪一下，analytics 可能记录一次 `model_switch`（控制器在 `selectModel` 成功时就记录，见 `DSH/dsh-api-session-controller/src/commands.ts:167-185`）。这可以接受，但要在设计里明确为“最终恢复”，不能宣称“阻止了选择”。
- **默认模型可能漂移**：`selectModel` 在记录非法 selection 后会 `agentDefaultModel.saveSelection(selected)`：`DSH/dsh-api-session-controller/src/commands.ts:180-185`。v3 只写 `agent.model.select(lastValid)`，没有决定是否把默认模型也恢复。旧实现显式保存 restored 默认（`src/host/model-family-guard.js:138-140,158-160`）。若不恢复，当前会话最终显示 restored，但全局默认已变成别家；新会话会默认别家。需要产品明确：恢复当前会话即可，还是连默认一起恢复。至少应在设计中写明，不能默认省略。

### 2.4 pre-step 最后防线必须写成可执行机制

v3 第 80 行：“发现非法 pending selection → 恢复选择并报可见错误；不要静默 blocked。”

但：

- `{kind:'reject'}` 没有 `messages`，原生 `blocked` 不显示原因（上一轮已证）；因此 **reject 不能满足“报可见错误”**。
- 在 pre-step 里 `agent.model.select(restored)` 是合法的（此时不在 append 发布中），但本 step 的 `modelSelection` 已在进入 waterfall 前捕获：`DSH/dsh-agent-loop/src/agent.ts:292`；恢复只影响下一次选择，**不能让本 step 改用 restored 模型**。所以不能“恢复后 return enter”。
- 要可见，只能像旧实现那样在恢复后抛 `LlmError`（turn 以 error 结束并显示失败行），或另找宿主可见通知通道。v3 必须明确选哪一种。若用 `LlmError`，这是可见的，但就是回到“turn error”；不能同时声称“不污染 turn error”。
- 抛错时 claimed 消息会由 loop `returnClaims()` 退回 inbox：`DSH/dsh-agent-loop/src/agent.ts:399-405`，不会像 reject 那样丢失；但用户需要重试。这个行为应在测试里固定。

### 2.5 事件里如何拿到 agent

`session/event` 回调参数是 `(session, event)`，没有 `agent` 字段。主路径要用 `ctx.agents.get(session.id)`（或等价 registry 查询）拿到 agent；查不到（非 agent 的独立 session、已 dispose）就忽略。v3 第 77 行直接写 `agent.model.select`，需补上这一步与 disposed 检查。

---

## 3. family 锚定与 committed 是否自洽？

### 3.1 锚定规则本身成立

v3 的规则：

1. binding 快照存在 → `antigravity`；
2. 否则 `session.requestHeader()?.config.provider` → 对应 family；
3. 都没有 → 未开始。

这个顺序是自洽的：

- `request/header` 在请求准备阶段、实际 stream 前写入：`DSH/dsh-agent-loop/src/agent.ts:638-674`，代表已发生过的模型请求；
- `binding` 由 adapter 在真正发送 AG prompt 前写入：`src/host/adapter.js:455-463`，存在即说明该会话已有 AG 状态；
- pending `model/selection` 不参与锚定，避免非法选择污染 family。

**committed 判定可以等价为“锚定结果非 null”**：binding 存在或 requestHeader 存在即 committed；只有 user/message、无 header/binding 即未开始。v3 第 118 行测试计划也把 binding 无 header 算 committed，和上一轮建议一致。

### 3.2 需要明确的边界：binding 存在但无 requestHeader

正常路径下 `request/header` 先于 adapter 写入 binding，所以“binding 有、header 无”主要是崩溃窗口/遗留数据/损坏日志。但 v3 明确要把它当 committed，那么 `lastValid` 必须有值可用：

- `readEvents()` 反向找同 family 的 `model/selection`；
- 找不到同 family selection 时，v3 写“否则 header selection / `agent.options`”。此时 header 为空，只剩 `agent.options`。但 `agent.options` 可能是创建时的 DSH-native 默认模型（用户后来才选 AG），它**不属于 antigravity family**；直接拿来恢复会把 AG 会话切到别家，违反锁。
- 建议 fallback 只接受同 family 的值：`agent.options.provider === PROVIDER` 时用 options；否则尝试 binding 记录里的 `lastAgyModel`（provider 已知是 AG）构造 selection；都没有时不要 `select(undefined)`，应保留当前选择并走可见错误/明确失败。
- `lastValid` 可能为 `undefined` 的路径必须在设计里定义，不能默认 `agent.model.select(lastValid)` 一定有值。

### 3.3 `'dsh'` family 的语义：这是二元“是否 AG”，不是逐 provider 锁

上一轮/当前实现把 `familyOf` 定义成：

- provider === `antigravity-acp` → `antigravity`
- 其它所有 provider → `dsh`

v3 第 74 行“`requestHeader()?.config.provider` → 对应 family”如果沿用这个二元划分，则：

- AG 会话：只能留在 AG，切到任意非 AG 会被拦；
- DSH-native 会话：可以切到任意其它非 AG provider（DeepSeek、Anthropic、WorkBuddy 等），因为都算 `dsh`；只是不能切到 AG。

这是不是设计决策 #1 想要的行为？决策文字是“已使用会话只能在 antigravity-acp 的模型间切；未开始空白会话可随便选”，字面容易被理解为**所有已用会话都只能留在原 provider**。如果真实意图只是“保护 AG 绑定，不让 AG 会话被别家切走/不让别家会话切进 AG”，那么二元 `dsh` 正确，但应把文案改成“已使用的 AG 会话只能切 AG 模型；DSH-native 会话可在非 AG provider 间切”；如果意图是逐 provider 锁定，则 `family` 必须用精确 provider，而不是 `dsh` 桶。**这是产品语义必须明确的点，不能留给实现猜。**

### 3.4 其它

- `requestHeader()` 是增量折叠，读一次只处理新增事件：`DSH/dsh-session-store/src/index.ts:504-524`（接口说明 `DSH/dsh-session/src/session.ts:183-191`），适合 fast path；mismatch 时才 `readEvents()` 反向找，符合 v3。
- 不新增 `snapshotEvents()` 符合上一轮修正。
- binding 快照写成功后同步更新是必须的；否则 adapter 刚写入 binding、同一轮后续判断仍看不到。v3 已写“写成功后同步更新快照”（第 53 行），实施时要保证更新在 `await store.put` 成功之后、任何后续判定之前。

---

## 4. `/compact` 保留 per-agent command shadow 是否准确？

**准确，和 DSH commands registry 行为一致。**

- registry 文档明确：plain-context 定义是全局的；通过 command-injected child of an agent context 注册的定义 shadow 该 agent 的全局定义：`DSH/dsh-commands/src/index.ts:260-263`。
- `find(agent,name)` 取 `view(agent)` 的有效定义：`DSH/dsh-commands/src/index.ts:324-332`；`view` 是 global + exact scoped shadow 的合并：`DSH/dsh-commands/src/index.ts:471-473`。
- 全局 `/compact` 由 `dsh-command-compact` 注册（`DSH/dsh-command-compact/src/index.ts:103-108`）；AG 会话的 agent-scoped `compact` 会覆盖它，其它会话仍走全局。用户入口一致，符合决策 #2。
- `agent.ctx.inject(['commands'], callback)` 返回 fiber（`DSH/cordis/src/registry.ts:165-178,302-304`），其 `dispose()` 会等待 unload 完成：`DSH/cordis/src/fiber.ts:294-321`。当前 `compact-command.js` 保存 fiber 并 `Promise.resolve(fiber.dispose())` 等待，`dispose()` 再 `Promise.allSettled` 所有 disposal：`src/host/compact-command.js:58-65,71-100`。v3 说“走复合 cleanup 全 dispose”是可行的，但必须保留 await，不能 fire-and-forget。
- 需要保持 `agent/created` / `agent/disposed` 的 attach/detach；agent 被 dispose 时也要 `disposeFiber`（当前 `src/host/compact-command.js:41-43,83-92` 已做）。插件卸载时 root 插件不拥有 agent 的 fiber，必须像现在这样显式 `fiber.dispose()`，只靠插件 ctx 卸载不会自动清理挂在 `agent.ctx` 下的 child fiber。
- v3 第 98 行识别条件改为 `binding 快照 || requestHeader()?.config.provider === PROVIDER`，不再直接读 store，符合存储方案。建议对“未开始但用户 pending 选了 AG”的会话是否显示 `/compact` 保持现状（当前 `isAntigravityAgent` 还看 `model.current()`/`agent.options`；v3 只写 binding/header，可能让空白 AG 选择看不到命令）。这不是阻塞项，但应确认是否故意缩小识别条件。

---

## 5. 存储与 cleanup 方案是否仍然成立？

**方向成立，但有两个残余缺口。**

### 5.1 已成立的部分

- 两层：持久化 `BindingStore` 给 adapter 做完整 binding 读写（`src/host/adapter.js:406-420,455-463`），只读快照给 guard/compact/context window；正确。
- 一个复合 cleanup effect 阶段串行：`active=false` → 撤 listener/compact fibers → `await adapter.dispose()` → 清快照 → `await store.close()`；符合 Cordis 顶层 effect 并行、单个 effect 内才串行的语义：`DSH/cordis/src/fiber.ts:736-754` vs `455-471`。
- `already-open` 的语义仍是“名字 reserved 到 close 完成”：`DSH/dsh-storage-domain/src/index.ts:72-74,105-109,157-160`；v3 不再假设快照能解决它，改为要求串行协调/有界重试，方向正确。

### 5.2 缺口一：`await adapter.dispose()` 是否真的 quiesce 了所有 store 读写？

当前 `adapter.dispose()`：

- 设置 disposed、清理 idle timer、清空 sessions/sessionMeta、`Promise.allSettled([...sessions.map(close), ...retiring])`：`src/host/adapter.js:630-643`；
- 但它**没有 await `activePrompts`** 对应的流/生成器任务。`activePrompts` 只是计数 Map（`src/host/adapter.js:431,540-545`），不是可等待的 promise 集合。
- 如果卸载发生在 `streamWithConfig` 正在 `await session.prompt` / finally unwind 时，`adapter.dispose()` 返回后该异步生成器仍可能继续执行；虽然后续 `store.put` 前有 `assertGeneration` 会因 disposed/generation 失败（`src/host/adapter.js:450-463`），但 `recordContextWindow` 的 fire-and-forget `putContextWindow`（`src/host/adapter.js:212-214`）等旁路并没有统一在 dispose 前等待。store.close 虽会 drain 已入队写，但无法阻止 close 之后新发起的 get/put。
- v3 的“await adapter.dispose() 后就一定没有读者”因此还不严格成立。建议：
  - adapter 跟踪每个活跃 prompt/后台写入的 promise，dispose 时先拒绝新工作、再 `await` 所有 in-flight 操作；
  - 或在关闭 store 前设置 generation/active 门禁并确认所有后台写都已被拒/已 settle；
  - 至少把所有 store 访问统一过 `assertActive`/snapshot 层，避免旁路写。

### 5.3 缺口二：`already-open` 仍未选定实现

v3 第 59-60 行仍写“串行协调（新 generation 先 await 旧 close）或有界重试”。二选一需要定下来：协调键是什么（`storageDomain` 实例 + domain name？），旧 close promise 从哪里取，重试上限/退避/失败信息是什么。设计可以保留“实现时二选一”，但这是进入编码前应明确的接口，不能留成模糊描述。

---

## 6. 其它发现与测试补充

- v3 的测试计划已加入真实 Cordis scope、真实 storageDomain、family 边界、compact 集成、slot 冲突，比上一轮完整。但仍缺少本轮新问题的测试：
  1. **重入负向测试**：在真实 SessionStore 的 `session/event` listener 中同步 `agent.model.select()` 和 `agent.inject()`，断言抛 `session append cannot reenter...` 且被 containment 记日志；再测延迟微任务方案成功恢复。
  2. **延迟恢复顺序测试**：原始非法 selection → 微任务恢复 → 投影 `next` 回到 restored；原始非法事件仍留在日志；listener 不对恢复事件再次 append。
  3. **stale/generation 测试**：延迟恢复前用户又切了另一家或切回，旧回调不得覆盖新选择；插件 dispose 后回调不得 append/inject。
  4. **默认模型测试**：非法选择后 `agentDefaultModel.saveSelection` 的行为；明确是否恢复默认。
  5. **pre-step 兜底测试**：恢复后必须抛可见错误（不能静默 blocked），claimed 消息退回 inbox；若改为其它可见通道，固定其行为。
  6. **binding 无 header / lastValid 为空**：不能把 `agent.options` 的别家 provider 当作恢复值。
  7. **adapter dispose 异步写**：模拟 in-flight `streamWithConfig`/后台 `recordContextWindow`，断言 store.close 前所有读写已 settle。
  8. **dsh family 语义**：DSH-native 会话从 provider A 切 provider B 是否允许，按产品决定写成正向/负向测试。
- v3 §3.4 的 usage shadow 修正方向合理，但“探测 priority/捕获失败/校验 native entry”仍较概括；实施时要定探测规则（例如在 `ctx.slots.entries` 中查同 id 已占 priority，再选未占用值）和失败隔离边界，避免注册异常影响 quota/turn usage/settings。不是本轮阻断项。
- v3 §5 已承认没有官方选择器过滤/选择前拒绝接口，这点与上一轮一致；不要在本轮实现里引入私有 patch 去模拟。

---

## 7. 缺陷清单（v3）

| 级别 | 发现 | 证据 | 建议 |
| --- | --- | --- | --- |
| P0 | 主拦截路径在 `session/event` 回调内同步 `agent.model.select()` / `agent.inject()`，两者都会 append 会话事件，命中重入保护；异常被 containment 吞掉只记 warn，恢复不发生 | `DSH/dsh-session-store/src/index.ts:462-473,485-500,23-40`；`DSH/dsh-agent/src/model-selection.ts:114-117`；`DSH/dsh-agent-loop/src/inbox.ts:310` | 改成提交后微任务/串行队列恢复；复检 active/family/current selection/generation；不要同步 append |
| P0 | pre-step 兜底写“恢复并报可见错误”，但 reject 无可见文案，恢复后 return enter 仍用已捕获的旧 selection；具体机制缺失 | v3:80；`DSH/dsh-agent-loop/src/agent.ts:292,336-340`；`DSH/dsh-session/src/index.ts:64-77` | 明确用 `LlmError`（可见但 turn error）或其它可见通道；不能写 reject；固定 claimed 消息退回行为 |
| P1 | notice 通过 `agent.inject` 不即时显示；延迟恢复期间原始非法选择已被其它 listener 看到，UI/默认模型可能短暂/持久变化 | `DSH/dsh-agent/src/runtime-types.ts:264-272`；`DSH/dsh-agent-loop/src/agent.ts:186-188`；`DSH/dsh-api-session-controller/src/commands.ts:180-185` | 明确 notice 可见时机；决定是否 `saveSelection(lastValid)`；测试顺序与投影 |
| P1 | `'dsh'` 是二元桶：DSH-native 会话可在任意非 AG provider 间切换，不是逐 provider 锁；与“已用会话只能在 AG 模型间切”的文字可能不一致 | v3:72-75；`src/host/model-family-guard.js:5-7` | 明确产品语义；若要逐 provider，family 用精确 provider |
| P1 | binding 有、header 无时 `lastValid` 可能为空；把 `agent.options` 直接当 fallback 可能给出别家 provider | v3:73-79,118；`src/host/adapter.js:455-463` | 只接受同 family 的 fallback；无值时明确可见失败；测试 binding-only |
| P1 | `adapter.dispose()` 没有 await `activePrompts`/所有后台 store 写入，不能严格保证 store.close 时所有读者已停 | `src/host/adapter.js:630-643,431,540-545,212-214` | dispose 先停新工作并 await in-flight promises；所有 store 访问统一门禁 |
| P2 | `already-open` 的串行协调/重试仍是未选定的方案，协调键、重试上限未定义 | v3:59-60；`DSH/dsh-storage-domain/src/index.ts:72-74,105-109,157-160` | 实施前选定一种并写失败语义 |
| P2 | 测试计划没有覆盖重入负向、延迟恢复竞态、默认模型漂移、binding-only fallback、adapter in-flight | v3:113-123 | 按 §6 补真实集成测试 |

---

## 8. 进入实施前需要改的点

1. **把主拦截路径从同步改为提交后延迟**：`session/event` 内只登记/调度，不 append；延迟动作复检 active、agent 存在、当前 selection 仍是触发值、锚定 family 未变；恢复后对自身事件幂等退出。
2. **明确 notice 与默认模型**：`agent.inject` 的 notice 下一次提交才可见；决定是否 `agentDefaultModel.saveSelection(lastValid)`，并写测试。
3. **把 pre-step 兜底写成具体可见机制**：恢复后抛 `LlmError`（或选定的可见通道），不能是 reject；说明本 step 已捕获旧 selection，不能 enter。
4. **明确 `dsh` family 的产品语义**：二元 AG/非 AG，还是逐 provider；用文案和测试固定。
5. **定义 `lastValid` 为空时的安全行为**：binding-only/无 header、`agent.options` 为别家时不得恢复成别家；没有同 family 值就走可见失败。
6. **让 `adapter.dispose()` 真正 quiesce 所有 in-flight store 访问**，再清快照、close store。
7. **选定 `already-open` 处理方案**（协调键、旧 close promise、重试上限、显式错误）。
8. **补 §6 的测试**，尤其是真实 SessionStore 重入负向测试。

完成以上修正后，v3 的总体架构（宿主级 pre-step 兜底、per-agent compact shadow、两层 store + 复合 cleanup）可以进入实施；不需要重新讨论 compaction seam 方案。

---

## 9. 未验证 / 不确定

- 本轮结论基于 DSH 0.3.0-rc.3 源码和静态调用链，未启动真实会话执行“listener 内同步 select/inject”的实验；重入保护是源码显式逻辑（`appending` + throw），证据充分。
- 未实际运行延迟微任务恢复的端到端 UI 测试；投影最终值、notice 可见时机、默认模型漂移需按 §6 测试确认。
- 未找到旧 `@zaimokuza/dsh-acp-adapter` 源码，无法比较其是否有类似延迟恢复实现。
- 未修改任何源码、设计稿或 profile；本文件是唯一新增产物。
