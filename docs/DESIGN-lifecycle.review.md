# 设计评审：antigravity-acp 生命周期与接入面

- 评审对象：`docs/DESIGN-lifecycle.md`（草案 v2）
- 评审日期：2026-12-17
- 评审范围：仅评审，未修改设计稿、源码或 profile
- 对照版本：安装版 DSH `0.3.0-rc.3`；已安装 `dsh-connect-workbuddy 5.40.0`；插件现有 19 个测试全部通过
- 源码基线：插件目录 `dsh-antigravity-acp/`；DSH 包内源码来自 `app.asar/dsh/node_modules/@deepseek-ai/`（下文简称 `DSH/`，行号按解包出的 `.ts` 源文件计）

## 结论

**不能按现稿直接实施。** 方向正确的部分是：

1. 把模型族锁从 per-agent 监听改成**宿主级插件 ctx 上注册一次** `agent/pre-step`，生命周期跟随插件 fiber；
2. 去掉 per-agent 的 family/lastValid 内存 Map，改为从会话持久事实和 store 快照推导；
3. 存储读路径与关闭时序显式化。

但现稿有三个阻断性问题：

- **`{kind:'reject'}` 不带 `decision.messages`，`blocked` turn 也没有失败提示行。** 按现稿实现会让用户选到别家模型后，消息被静默吞掉，选择器还继续显示别家模型。
- **`/compact` 不能通过装饰或替换 `ctx.compaction` 来获得“按 provider 路由”。** `CompactionEngine` 的契约是改写 DSH surface，而 agy 自己压缩不改 DSH surface；返回类型、`runMaintenance` 时序、`compactRegion` 都接不上。
- **把 `family` 定义成“最近一次 `model/selection`、`request/header` 的 provider”会被待生效的非法选择污染。** 必须只从已经发生的请求（`request/header` / 绑定记录）锚定 family。

建议修正为：**保留官方支持的 per-agent `/compact` 命令 shadow；`pre-step` 只做最后防线，选到别家时立即恢复选择并给可见说明，而不是静默 reject；存储拆成“持久化 store + 只读快照视图”，并在一个有序的复合 cleanup effect 里先停监听/适配器，最后 await `store.close()`。**

---

## 1. 逐项验证结论

### 1.1 `ctx.on('agent/pre-step')` 能否收到所有 agent？

**能，前提是插件挂在宿主级、未被 agent scope 打标签的 ctx 上。**

- agent loop 通过 `this.dispatch.waterfall('agent/pre-step', …)` 派发，`dispatch` 是构造时用 `agentEvents(ctx, agent)` 建的 fused dispatcher：`DSH/dsh-agent/src/dispatch.ts:109-148`，实际派发在 `DSH/dsh-agent-loop/src/agent.ts:299-311`。
- `agentEvents` 用 `scopeTarget(agent, agent)` 生成 carrier，并把 carrier 作为 `thisArg` 传给 Cordis waterfall：`DSH/dsh-agent/src/dispatch.ts:96-98,145-148`。
- `scopeTarget` 的过滤规则是：带 scope tag 的 listener 只接收该 key 及其祖先的事件；**没有 tag 的 listener 直接放行**：`DSH/dsh-scope/src/index.ts:171-182`（`if (tag === undefined) return true`）。
- 插件 `ctx.on` 注册的 listener 通常没有 agent scope tag，所以能收到每个 agent 的事件。DSH 自带 `archived-session-gate` 就是在插件 ctx 上直接 `ctx.on('agent/pre-step', …)`：`DSH/dsh-api-session-controller/src/archived-session-gate.ts:27-35`。

**限制**：如果将来把该插件挂进某个 agent/preset 的 scoped ctx，它就只能收到该 scope 及后代的事件，不再是“所有 agent”。当前 profile 是宿主级挂载，满足条件。

**卸载**：`ctx.on` 注册在插件 fiber 的 effect 上，fiber 卸载会 dispose；不需要再手工维护 per-agent disposer。`cordis` 的 `_unload` 会等待本 fiber 的 disposer：`DSH/cordis/src/fiber.ts:736-754`。

#### `{kind:'reject'}` 的 turn 结局与用户可见文本

- `PreStepDecision` 只有两个分支：`{kind:'reject'}` 或 `{kind:'enter', messages, startsRequestSeries?}`。**reject 分支没有 `messages` 字段**：`DSH/dsh-agent/src/runtime-types.ts:139-147`。
- loop 收到 reject 后设 `turnEnds = {kind:'blocked'}` 并直接 `return false`，不会进入 step、不会发请求：`DSH/dsh-agent-loop/src/agent.ts:336-340`；最后写 `turn/end {reason:{kind:'blocked'}}`：`DSH/dsh-agent-loop/src/agent.ts:408-415`。
- 被 claim 的消息在 reject 后结束：既不放回、不丢弃，也不会作为 `user/message` 记录：`DSH/dsh-agent/src/runtime-types.ts:321-329`。也就是说**用户刚提交的文本会从会话记录里消失**。
- 原生 turn-error 节点对 `blocked` 明确不生成 failure row：`DSH/dsh-client-ui-chat/src/client/conversation-nodes/turn-error.ts:38-52`。UI 不会显示“为什么被拦”；最多只有普通 turn-process 的时长/无内容状态。
- 设计稿所说“先 `await next()` 拿到 enter decision，再在 messages 里塞一条说明”不可行：`await next()` 返回的是 `{kind:'enter', messages}`；把它改成 reject 后，loop 在 `agent.ts:337` 直接走 blocked 分支，**`messages` 被丢弃**。若保留 `kind:'enter'`，则会按原选择真正发起请求，锁失效。

**正确用法**：`decision.messages` 只能给**进入**的 step 加一条 model-visible 的 `user/message`。DSH 自己的模型切换提示就是这么做的：`await next()` 后，若仍是 enter，把 notice 插进 `decision.messages`：`DSH/dsh-agent/src/model-selection.ts:161-180`。它不能用于 reject。

#### 对设计 3.2 的直接修正

- `pre-step` reject 只能作为**最后防线**（例如恢复会话时已经带着非法 pending selection），不能作为主要 UX。
- 主要拦截点应放在 `model/selection` 事件或选择器入口：选到别家时**立即恢复 `lastValid`**（`agent.model.select(lastValid)`），并通过一条可见 notice 说明原因。这样用户不会继续看到错误选择，也不会丢消息。
- 若坚持“不改模型、只 reject”，必须另找可见反馈通道（当前 pre-step 没有 toast/notice API；原生 `blocked` 不显示原因），并解决消息保留问题。否则应恢复旧做法中“恢复选择 + 可见提示”的部分，不要改成静默 blocked。

---

### 1.2 `/compact` 与 `ctx.compaction` seam

#### 链条核实

- `dsh-command-compact` 声明 `inject = ['commands','compaction']`：`DSH/dsh-command-compact/src/index.ts:13-14`；注册全局 `compact`：同文件 `103-108`；handler 调 `ctx.compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId)`：同文件 `68-75`。
- `CompactionEngine` 是抽象 `Service`，要求实现 `compactIfNeeded`、`compactNow`、`compactRegion`：`DSH/dsh-compaction/src/index.ts:112-124,138-168,190-195`；文档明确“**Load one implementation per context as `ctx.compaction`**”：同文件 `117-120`。
- `dsh-compaction-basic` 的 `compactNow` 用 `agent.runMaintenance` 选范围并改写 DSH surface：`DSH/dsh-compaction-basic/src/index.ts:439-491`；摘要走 `ctx.llm.stream({... purpose:'compaction'})`：`DSH/dsh-compaction-basic/src/summarizer.ts:131-142`。
- 本机当前会话的 live Config 目录显示 `compaction-basic` 与 `command-compact` 都是 `inactive`（`cordis_inspect listConfigs` 实测），与设计稿“目前 disabled”一致。

#### 装饰 `ctx.compaction` 实例是否可行？

**技术上可以对单例对象做 monkey-patch，但不是官方扩展点，且按现稿接不上语义。**

- Cordis `Service` 构造时调用 `ctx.reflect.provide(name, this, …)`：`DSH/cordis/src/service.ts:47-63`。服务一旦提供，只有**提供它的 fiber** 能 `set` 覆盖：`DSH/cordis/src/reflect.ts:124-134`；别的 fiber 再 `provide` 会抛 `service "compaction" has been registered at …`：`DSH/cordis/src/reflect.ts:147-162`。所以插件不能通过 `ctx.provide('compaction', …)` 替换 Basic 的服务实例。
- 直接给 `ctx.compaction` 实例赋自己的方法理论上能生效（实例是普通对象，`command-compact` 每次动态取 `ctx.compaction.compactNow`），但这是全局单例的私有 patch：没有所有权记录、没有版本契约；热重载新旧实例重叠时旧 cleanup 可能把新 patch 还原掉。
- 更关键的是**语义不兼容**：
  - `compactNow` 的契约返回 `CompactionResult | null`，`command-compact` 随后读 `result.shadowedSeqs` / `shadowedTokenCount`：`DSH/dsh-command-compact/src/index.ts:69-75`。而 `adapter.compactSession` 返回的是命令结果 `{kind:'success', text}`：`src/host/adapter.js:558-603`。直接转接会让 `command-compact` 读 `undefined.length`。
  - agy 压缩只改 agy 自己的历史，**不替换 DSH surface**；而 `CompactionEngine` 的成功结果必须描述 DSH 被 shadow 的 seqs、summary 节点等：`DSH/dsh-compaction/src/index.ts:112-120,170-195`。这不是“实现得不够全”，而是两个模型的历史所有权不同。
  - `compactIfNeeded` 是在 `agent/pre-step` / `agent/request-error` 的**运行中**路径被调用的：`DSH/dsh-compaction-basic/src/index.ts:193-230,242-286`。`adapter.compactSession` 走 `agent.runMaintenance`，要求 agent idle：`src/host/adapter.js:613-627`。在 pre-step 里把它路由到 agy compact 会直接 busy/失败。
  - 设计只提包 `compactNow` / `compactIfNeeded`，漏了 `compactRegion`；第三方（如 WorkBuddy 的 context rescue）可以直接调 `compactRegion`：`dsh-connect-workbuddy/lib/index.js:3721`。对 AG 会话调用它会改写 DSH surface，破坏 binding 的 `forwardedUserCount` / `lastUserSignature` 校验：`src/host/adapter.js:415-420`。
  - 若为了拿到 Basic 而启用它，Basic 的自动 pre-step 会对 AG 会话也尝试 DSH compaction；即使最后因 adapter 拒绝 `purpose:'compaction'`（`src/host/adapter.js:394-396`）而失败，模型切换路径会抛 `MODEL_SWITCH_COMPACTION_FAILED`：`DSH/dsh-compaction-basic/src/index.ts:198-215`，造成新的整轮错误。guard 与 Basic 的 pre-step 顺序在热重载后还会变化，不能依赖“我们的 listener 先跑”。

#### compaction 服务缺席时 provide 一个 `CompactionEngine` 是否可行？

- 服务缺席时，插件确实可以构造一个 `CompactionEngine` 子类并让它在自己的 fiber 提供；卸载时自动注销。但必须实现三个抽象方法，且要承担“**整个上下文的唯一 compaction 实现**”。
- 本机 `command-compact` 的 Config 条目当前 inactive。若插件提供 compaction，可能连带让 `command-compact` 激活，从此所有 provider 的 `/compact` 都进入插件实现；对非 AG 会话返回“无操作/说明”会**回归掉其他 provider 的原生压缩**。
- 若 Basic 已启用，则 provide 直接冲突（上面 `reflect.ts:159-160`）。

#### 是否有官方 per-provider compaction 扩展点？

**没有。** `dsh-compaction` 只定义单一 `ctx.compaction` 抽象服务，没有 provider registry、route-to-engine 或“每个 provider 注册自己的 compactor”的接口。`compaction/summary-error` waterfall 只用于摘要失败后的恢复，不能用来把压缩委托给外部 agent：`DSH/dsh-compaction/src/index.ts:94-109`。

#### 其它插件怎么处理

- **WorkBuddy**：不注册 `agent/pre-step` / `agent/created`（grep 计数为 0）。它把 `compaction` 当可选宿主服务，用 `ctx.get('compaction')` 延迟取：`dsh-connect-workbuddy/lib/index.js:20238-20242`；在上下文溢出救援里调用 `compaction.compactRegion(...)`：同文件 `3668-3671,3721`。它是普通 LLM adapter，历史仍在 DSH surface，所以用官方引擎是兼容的；这不是 ACP 场景的先例。
- **`dsh-acp`**：是 DSH 作为 ACP **server** 的包（`package.json:5`），不是外部 ACP provider 插件；源码中未发现 compaction 集成，不能作为参考。
- **`@zaimokuza/dsh-acp-adapter`**：profile 仍引用，但 `node_modules/@zaimokuza` 为空；`~/.dsh/backups/acp-adapter-…` 只有 `package.json`/lockfile，没有源码。**本机找不到可审阅的旧 ACP adapter 实现**，无法确认它如何处理模型切换与 compaction。

#### 对设计 3.3 的直接修正

**保留并修好现有 per-agent `/compact` shadow，而不是接全局 seam。**

- DSH 的 commands registry 明确支持“全局定义 + agent-scoped child 的 shadow”：`DSH/dsh-commands/src/index.ts:260-263`；`find(agent,name)` 返回该 agent 的有效定义：同文件 `324-332`；注册通过 `commands.register` 随调用方 scope 生效：同文件 `282-293`。这是官方扩展点，不是绕过 seam。
- 现状已经让 AG 会话和原生 provider 使用同一个用户入口 `/compact`：AG 会话由 agent-scoped shadow 处理，其它会话若全局 command 启用则走原生。需要的是把它的状态推导改成“binding 快照 + request header”，并保证卸载时 fiber 全部 dispose；不是换成一个不兼容的全局引擎。
- 如果产品一定要有“全局 provider-aware compaction”扩展点，应先在 DSH 侧加一个 provider 可注册的 compactor/路由接口，再由 compaction-basic 分派；插件侧不应 monkey-patch 全局单例。

---

### 1.3 其它 ACP 插件对“不许跨 provider 切换”的处理

- 本地没有第二个可读的 ACP provider 插件源码；`dsh-acp` 是 server，WorkBuddy 是普通 LLM adapter。
- WorkBuddy 的 `modelSelection` 只用于**展示哪些 UI**：例如 credits gate 读 `modelSelection` 的 `next ?? lastUsed`，决定是否显示自己的 credits/额度组件：`dsh-connect-workbuddy/lib/client.js:15153-15157,15199-15216`；模型标签 slot 也是按 provider 显示。它**不限制选择器列出别家模型，也不阻止切换**。设计稿 §0 把它当作“provider gate”参考时要注意：那只是展示 gate，不是选择门禁。
- 因此，**没有现成的 ACP 插件做法可以证明“选到别家后在 pre-step 静默 reject”是好的 UX**；也没有现成的 per-provider compaction 方案可抄。

---

### 1.4 存储生命周期、快照与 `already-open`

#### `ctx.effect` 拥有 `store.close()` 在 Cordis 下是否成立？

**成立，但“拆成一个独立 effect”不成立。**

- Cordis `_unload` 对本 fiber 的顶层 disposables 是 `await Promise.all(...)`：`DSH/cordis/src/fiber.ts:736-754`。也就是说，**不同 `ctx.effect` 之间并行卸载**，没有先后。
- 只有同一个 effect 内部收集的 disposers 才按逆序串行 await：`DSH/cordis/src/fiber.ts:455-471`。
- 当前插件把“停 guard / 停 quota / 停 compact / await adapter.dispose（含 store.close）”放在同一个 effect 的异步 cleanup 里：`src/host/index.js:74-82`，这是正确的顺序基础。若按 3.1 把 `store.close()` 单独注册一个 `ctx.effect`，它会和 `adapter.dispose()` 并行跑：**store 可能在 adapter 还在关 ACP session / 写 binding 时就被关闭**。
- 建议：保留**一个复合 cleanup effect**，明确串行阶段：`active=false` → 撤插件级监听 / compact per-agent fiber → `await adapter.dispose()`（但 adapter 不再 close store）→ 清快照 → `await store.close()`。不要拆成多个顶层 effect 依赖调度顺序。

#### `storageDomain.open` 的 `already-open` 语义

- `DomainFacility.open` 用 `reserved` Set 占名；名字在 `onClosed` 才释放：`DSH/dsh-storage-domain/src/index.ts:72-74,105-109,157-160`。`Domain.close()` 要 drain 队列、`unit.close()` 完成后才调用 `onClosed`：`DSH/dsh-storage-domain/src/domain.ts:247-264`。
- 因此并发 `open` 同一个 domain 会直接抛 `already-open`；关闭未完成时重开也会抛。没有“等待关闭后自动重试”的队列。
- 正常的同 fiber reload 时序是：`_unload` await 所有 disposables 完成后才 `_reload` apply：`DSH/cordis/src/fiber.ts:736-766`。如果所有打开/关闭都在同一个插件 fiber 的 effect 里，**通常**不会重叠。但以下情况仍可能 `already-open`：旧 fiber 的异步 cleanup 被提前释放、loader 创建了重叠的新 fiber、同一进程里有第二个插件实例，或旧版本未用 effect 管理 close。
- 建议不要吞掉 `already-open`，也不要无限重试：
  - 默认依赖同一复合 effect + Cordis 等待卸载；
  - 如果确实观察到重叠 apply，在插件进程级用 `storageDomain` 实例 + domain name 做串行协调（新 generation 先 await 旧 close promise 再 open），或对 `already-open` 做**有界短重试**，超过上限就明确报错，而不是把 domain 当成空数据继续运行；
  - 保留 `open(binding)` 成功、`open(models)` 失败时关闭已开 domain 的补偿：`src/host/binding-store.js:79-88`。

#### “只暴露快照”是否足够？

**不够，而且会把 adapter 需要的能力删掉。**

- 模型族锁 / compact 命令只需要“是否绑定 + 可选上下文”；但 `adapter.streamWithConfig` 每次请求都要读完整 binding（`agySessionId`、`forwardedUserCount`、`lastUserSignature`、`lastAgyModel`）：`src/host/adapter.js:406-420`，并在发送前写回 binding：同文件 `455-463`。这些字段不能由一个 `Set<sessionId>` 快照替代。
- 所以应拆成：
  - **持久化 store**：保留 `get/put/close` 及表的读写，供 adapter 在 active 生命周期内使用；
  - **只读快照视图**：`bindingIds: Set`、完整 binding Map（或至少 guard/compact 需要的字段）、`contextWindows: Map<model,size>`、quota 初始值。快照在 `open` 后填充，写成功后同步更新；guard/compact/额度 UI 只读快照，不直接碰已关闭的表。
- 其它热路径核实：
  - `effectiveContextWindow` / `recordContextWindow` 每次都 fallback 到 `store.getContextWindow`：`src/host/adapter.js:191-194,199`；卸载后旧 adapter 的调用会踩 closed domain。应由 contextWindows 快照替换读路径，并保留 `disposed`/generation 守卫。
  - **quota 不是每次读取 store**：`AntigravityQuotaService` 构造时只读一次持久缓存：`src/host/quota-service.js:164-170`；之后用内存 `cached`，后台写回前检查 `!this.disposed`：同文件 `197-208`。设计稿把它列为“热路径直接读 storage”不准确；可把它并入快照初始化，但不是 P1 根因。
  - 卸载时先 `active=false` 并撤监听，再清快照。**不要在 listener 还活着时先把快照清成“未绑定”**：旧 listener 可能因此把已绑定会话误判为可切换。快照清空必须发生在所有读者停止之后。

#### `already-open` 与热重载事故的关系

这次事故的直接原因是：旧 `ModelFamilyGuard` 把 listener 挂在 `agent.ctx.effect`，插件卸载不会自动撤掉这些 listener；store 被关闭后，旧 listener 在别的 provider 的 pre-step 中读 closed domain。`ctx.on` 放回插件 ctx、并去掉闭包 state 后，这个残留路径才真正消失。`already-open` 是另一个生命周期竞态，不能用“快照”解决；必须靠有序 cleanup + 串行 open/close。

---

### 1.5 测试计划是否覆盖故障复现路径？

**不够。** 现有测试虽然 19 个全过，但都是 fake：

- `tests/lifecycle.test.js:74-104` 的 `createPluginCtx` 只是手写 `on/effect` 数组，不会验证 Cordis scope 路由、`agent/pre-step` 的 waterfall 顺序或异步卸载并发；`createAgent` 也是 fake。
- `tests/model-family-guard.test.js:6-14` 的 `closedStore` 只验证 `bindingExists` 不抛；`88-106` 的用例是旧 per-agent 实现下“非 AG pre-step 不抛”，不是真实热重载后**残留 listener** 的复现。
- 没有真实 `storageDomain` 的 `reserved/already-open`，没有慢 close 与并发 apply。
- 没有真实 agent loop 的 reject 结局、消息丢失、UI 无提示验证。
- 没有 compaction 服务/命令集成测试。
- 没有测试 pending `model/selection` 对 family 推导的污染。
- 没有 client slot 同 id/priority 冲突、native props 变化、compact/detailed 模式切换测试。

建议补：

1. **真实 Cordis scope 测试**：用 `createScope` / `agentEvents` 或实际 agent loop，让宿主级 `ctx.on('agent/pre-step')` 收到多个 agent 的事件；dispose 插件后事件不再命中；非 AG 会话不受影响。
2. **真实 storageDomain 生命周期测试**：`open` 后 `dispose`，验证 `reserved` 释放；让旧 close 故意延迟，在新 apply 期间验证 `already-open` 处理；验证关闭后没有旧 listener 读/写。
3. **有序 cleanup 测试**：instrumented adapter 在 dispose 中异步写 store，断言 store.close 最后发生；验证独立 effect 并行卸载会失败的负向用例。
4. **模型族状态测试**：已绑定 AG + pending 别家 `model/selection` 仍判为 AG；已请求但失败（request/header 存在）也 locked；只有 user/message、无 header/binding 时允许切换；绑定但无 header 的处理要明确。
5. **真实 reject 行为测试**：断言 `turn/end reason=blocked`、无 request/header、无 assistant、用户消息不落 `user/message`、选择器仍是别家；这个测试本身就是 UX 缺陷的证据。若改为 restore，则断言 selection 被恢复且有可见 notice。
6. **`/compact` 集成测试**：AG bound 会话的 agent-scoped shadow 覆盖全局 command，其它 provider 仍走原生；插件卸载后 shadow 消失；全局 compaction-basic 启用时，AG 会话不触发 DSH surface 改写（至少断言 adapter 不收到 `purpose:'compaction'`）。
7. **client slot 测试**：两个插件同 id `usage` 同 priority -1 的冲突；native `UsagePill` 不存在/改名；props 缺字段；`performanceUsage` 从 detailed 切 compact；卸载后条目完全移除。

---

## 2. 其它评估

### 2.1 “未开始 vs 已开始”的判定与 `snapshotEvents`

**判定方向基本对，但实现细节要改。**

- `assistant/message`、`assistant/attempt`、`request/header` 都是模型实际被调用的持久证据。`assistant/attempt` 会在流启动后失败/取消时写入：`DSH/dsh-agent-loop/src/agent.ts:503-512`；`assistant/message` 在成功结算时写入：同文件 `552-560`；`request/header` 在 `buildRequest` 中、请求发出前写入：同文件 `638-674`。
- 但 **`request/header` 一旦存在，已经足以说明该会话进入过模型请求准备**；`requestHeader()` 是增量折叠、读一次只处理新增事件：`DSH/dsh-session/src/session.ts:183-191`。因此 fast path 可以直接用 `session.requestHeader() !== undefined`，不必每步扫描事件。
- **`snapshotEvents()` 名称对，但已被标记 deprecated，新逻辑禁止使用**：`DSH/dsh-session/src/session.ts:82-92`。它返回当前完整 immutable snapshot，在下一次 append 前可复用；append 后需要重新物化。每步调用一次全量快照，长会话会有 O(history) 成本，且不符合新代码契约。建议用 `requestHeader()` 做 committed/family 快速判定；只在需要 `lastValid` 的 mismatch 路径用异步 `session.readEvents()` 或注册一个 session projection 做增量折叠。
- **committed 应包含 binding 快照**：adapter 在发 prompt 前写 binding：`src/host/adapter.js:455-463`。如果 binding 已存在但 DSH 日志还没有 `request/header`（崩溃窗口），按现稿的“只看三种事件”会判为未开始，允许切走；现实现 `committedFamilyState` 已把 binding 当成 committed 证据：`src/host/model-family-guard.js:52-58`。建议保留这一保守判定。
- **family 不能从“最近一次 model/selection 或 header”取**：用户选别家时，`agent.model.select` 会立即追加 `model/selection`：`DSH/dsh-agent/src/model-selection.ts:114-117`；这个 pending selection 不是已发生的 family。若把它当 family，会把非法选择当成新归属，锁直接失效。必须只从已发生事实锚定：
  - binding 快照存在 → `antigravity`；
  - 否则 `session.requestHeader()?.config.provider` → 对应 family；
  - 都没有 → 未开始。
- `lastValid` 应是“已提交 family 内最近一次 `model/selection`”，否则回退到 header selection / `agent.options`；忽略当前待生效的别家 selection。当前实现 `latestSameFamilySelection` 的思路是对的：`src/host/model-family-guard.js:30-39`。
- `assistant/message` 的 `source.provider/model` 也可作为交叉校验，但 header 已足够；不要为了它每步全量扫描。

### 2.2 “返回 reject 不改模型”的 UX 影响

按现稿会发生：

1. 用户在一个已用过 AG 的会话里从选择器选别家（选择器允许，因为 DSH 没有 per-session provider filter）。
2. `selectModel` 立即写入 `model/selection` 并保存默认值：`DSH/dsh-api-session-controller/src/commands.ts:167-185`。
3. 用户输入并发送；pre-step reject；消息被 claim 后结束，不落 `user/message`，turn 以 blocked 结束，无失败提示行。
4. 选择器仍显示别家；用户再发一次仍然被静默拦，除非自己想到切回去。

这是**比旧实现更差的 UX**：旧实现至少恢复选择并给出错误/notice。建议：

- **首选**：在 `model/selection` 事件上立即恢复 `lastValid`，并显示一条可见 notice（可继续用当前 `agent.inject` notice 或官方 model-switch notice 的变体）；pre-step 保留“检测到非法 pending selection 时 reject 并恢复”的兜底，防止恢复事件被绕过。
- **次选**：保留 reject，但必须让用户看到原因（例如明确接受一个可见 turn error 行），并解决消息不丢失；目前没有官方 pre-step reject 文案通道。
- 不建议让 `pre-step` 返回 enter 并靠 `decision.messages` 说明：enter 会真的向别家发请求，违反锁。

模型选择器仍会显示别家模型（没有官方 per-session filter）；WorkBuddy 的 `modelSelection` gate 只是插件自己是否显示的判断，不能用来过滤宿主选择器。

### 2.3 客户端 usage 胶囊 shadow 的风险

先说结论：**同 id、低 priority 的 shadow 是 DSH slot 明确支持的“替换一个 pill”的方式**，native 注释也这样写：`DSH/dsh-client-ui-chat/src/client/chat/StatsPills.tsx:3-4`。所以方向不是“非法 hack”，但当前实现有几个真实风险：

- **同 id 同 priority 会抛错**：`SlotCore.register` 在同一 id、同一 priority 已占用时抛异常：`DSH/dsh-client-ui-slots/src/client/index.ts:1277-1297`。当前用 `priority:-1`：`src/client/index.js:1332-1337`。若另一个插件也在 `conversation.composer.dock` 的 `usage` 上注册 -1，会冲突；WorkBuddy 的注释还记录 `-1` 已被其它插件占用（虽针对 model-label slot）：`dsh-connect-workbuddy/lib/client.js:15542-15568`。冲突可能发生在 `ctx.slots.inject` effect 内，影响本插件后续 slot 注册。
- **手工拼原生 props 依赖内部形状**：native `UsagePill` 的声明 props 是 `StatPillProps`，包含 `useChat`、`useProjection`、`usePerformanceUsage`、`t`：`StatsPills.tsx:127-132,299`。插件只传了 `useProjection`、`usePerformanceUsage`、`t`：`src/client/index.js:1108-1114`。rc.3 的 `UsagePill` 恰好只解构这三个，所以现在能工作，但这是版本相关的内部形状，不是稳定契约。
- **`findNativeUsage` 可能选错条目**：它扫描 `ctx.slots.entries('conversation.composer.dock')`，取第一个 `id === 'usage'` 且不是自己的组件：`src/client/index.js:1343-1348`。若有第三方也 shadow 了 `usage`，拿到的未必是宿主原生组件；如果 native 改名或删除，会静默返回 null。
- **`usePerformanceUsage` 被手工替换成常量 selector**：`src/client/index.js:1106,1112`。当前靠 `useChatSettings` 的订阅触发重渲染，模式切换能生效；但这绕过了宿主注入的 performanceUsage hook，后续 hook 语义变化会断。
- **`mode` 默认值**：`?? 'detailed'` 是本地猜测，未必与宿主默认一致。

建议：

- 短期兼容补丁：注册前探测可用 priority，避免与现有条目同 id 同 priority；捕获注册失败，不让它影响 quota ring/turn usage/settings；不要用固定 -1 作为唯一策略。
- 对非 AG 会话，尽量渲染**原 slot 组件并透传完整 props**（`h(NativeUsagePill, props)` 再加需要的覆盖），而不是只挑三个字段；至少加版本契约测试和 `findNativeUsage` 的优先级校验。
- 更根本的修法在上游：让 DSH 的 usage 投影区分“billed usage”和“context pressure synthetic sample”，或允许 provider 提交两类样本；这样不需要 shadow native pill。作为长期 issue 可以保留，但不能把它当已解决。

### 2.4 是否有更符合 DSH 官方扩展点的模型选择 gate/filter？

**没有现成的官方 per-session provider gate/filter。**

- 模型目录是 Host 生成的全量 provider groups；客户端 `ModelDirectory` 只按 `modelSelection` 投影和 catalog 计算 `routable/current`，没有按会话过滤 provider 的钩子：`DSH/dsh-client-ui-model-selection/src/client/directory.ts:89-98,166-205`。
- `selectModel` 是 Session controller 的 Remote 命令，内部只做 `requireModel` / `resolveCallConfig` 后 `agent.model.select`，没有选择前 hook：`DSH/dsh-api-session-controller/src/commands.ts:167-195`。
- `agent/pre-step` 是官方允许否决 step 的地方，但它是**选择之后**的 veto，无法改变选择器列表或给出可见拒绝文案。
- 官方能做到的只有：`agent/pre-step` reject、模型切换 notice（enter 分支的 `decision.messages`）、adapter 自身的 model-family 校验。前两者不能同时做到“拒绝”和“显示说明”。
- 若要真正优雅，需要 DSH 上游增加：per-session model eligibility/filter 或 `session/model-select` waterfall（在选择前拒绝并返回原因），或允许 pre-step reject 携带可见 reason。插件侧不要用私有 patch 去冒充这个扩展点。

---

## 3. 缺陷清单（严重度）

| 级别 | 缺陷 | 证据 | 修正方向 |
| --- | --- | --- | --- |
| P0 | reject 分支没有 `messages`；按“await next 后塞说明再 reject”会丢说明、吞消息；blocked 无失败行 | `runtime-types.ts:139-147,321-329`；`agent.ts:336-340,408-415`；`turn-error.ts:38-52` | 不用 reject 做主要 UX；选到别家立即恢复选择并给可见 notice；reject 只做兜底 |
| P0 | `/compact` 装饰 `compactNow` 直接转 `adapter.compactSession` 返回类型不符；`compactIfNeeded` 在运行中调用而 agy 压缩要求 idle；漏 `compactRegion`；AG 压缩不满足 `CompactionEngine` 的 DSH surface 契约 | `command-compact/src/index.ts:68-75`；`compaction-basic/src/index.ts:193-230,439-471`；`src/host/adapter.js:558-627,415-420`；`compaction/src/index.ts:112-120,170-195` | 保留官方 per-agent command shadow；不要装饰/替换全局 `ctx.compaction`；要全局扩展先改 DSH |
| P0 | family 若取“最近一次 model/selection”会被非法 pending selection 污染 | `model-selection.ts:114-117`；`src/host/model-family-guard.js:30-58` | 只从 binding 快照或 `requestHeader()` 锚定 family；`lastValid` 只取同 family 的历史选择 |
| P1 | 独立 `ctx.effect` 关闭 store 会与 adapter.dispose 并行，store 可能在写入未结束时关闭 | `cordis/src/fiber.ts:736-754` vs `455-471`；`src/host/index.js:74-82` | 一个复合 cleanup effect，按阶段串行 await；store.close 最后 |
| P1 | “只暴露快照”删掉了 adapter 必需的完整 binding 读写；adapter 仍需 get/put | `src/host/adapter.js:406-420,455-463` | 持久化 store + 只读快照视图分离；写成功后更新快照 |
| P1 | `already-open` 没有处理策略；热重载重叠时直接失败或吞错 | `dsh-storage-domain/src/index.ts:72-74,105-109,157-160` | 同 fiber 复合 cleanup + 进程级 open/close 串行协调或有界重试；失败要显式 |
| P1 | 若启用 compaction-basic，自动 pre-step 会对 AG 会话尝试 DSH 压缩；guard 与 Basic 顺序不稳定 | `compaction-basic/src/index.ts:193-230,242-286`；`src/host/adapter.js:394-396` | 不要为 AG 启用 Basic；若全局启用，必须由上游/provider-aware 机制跳过 AG，而不是只装饰 compactNow |
| P1 | `snapshotEvents()` 是新代码禁用的 deprecated API，全量扫描有成本 | `dsh-session/src/session.ts:82-92` | 用 `requestHeader()` 快路径 + `readEvents()`/projection 的 mismatch 慢路径 |
| P1 | committed 判定漏掉 binding 快照，崩溃窗口可能把已绑定会话判为未开始 | `src/host/adapter.js:455-463`；`src/host/model-family-guard.js:52-58` | committed = binding 快照存在 或 requestHeader 存在（必要时再看 assistant 事件） |
| P1 | 测试只覆盖 fake，不覆盖真实 Cordis scope、真实 storageDomain、reject 结局、compaction 冲突 | `tests/lifecycle.test.js:74-104`；`tests/model-family-guard.test.js:6-14,88-106` | 按 §1.5 补集成/负向测试 |
| P2 | quota 被列为“每次读 store 的热路径”不准确；实际构造时读一次、之后内存缓存 | `src/host/quota-service.js:164-170,197-208` | 设计稿修正；可并入快照初始化，不必当主问题 |
| P2 | usage shadow 固定 priority -1、手工拼 native props、`findNativeUsage` 可能选错 | `src/client/index.js:1100-1115,1332-1350`；`slots/src/client/index.ts:1277-1297` | 探测 priority/捕获冲突；透传完整 props；长期走上游 usage 样本修正 |

---

## 4. 建议修正后的方案要点

### 4.1 模型族锁

- 保留插件级 `ctx.on('agent/pre-step', ...)`（宿主 ctx），不再在 `agent.ctx` 上挂 listener，不再有 `states` Map。
- 读取顺序：
  1. `bindingSnapshot.has(sessionId)` → family `antigravity`；
  2. 否则 `agent.session.requestHeader()?.config.provider` → family；
  3. 都没有 → 未开始，放行。
- `lastValid`：仅当当前 `modelSelection` 的 family 与已提交 family 不一致时才计算；从 `readEvents()` 反向找最近一个同 family 的 `model/selection`，找不到就用 header selection / `agent.options`。
- 主要拦截放在 `model/selection` 事件：选到别家时立即 `agent.model.select(lastValid)` 并给可见 notice。pre-step 保留兜底：发现非法 pending selection 时恢复并拒绝/报可见错误；不要静默 blocked。
- 不新增 `snapshotEvents()` 调用；不依赖 `agent.inject()` 作为唯一 UX 方案。

### 4.2 compaction

- **保留现有 per-agent `/compact` shadow**，将其识别条件改为 `binding 快照 || requestHeader().config.provider === PROVIDER`，不再直接读可能已关闭的 store。
- 若要让其它 provider 也有 `/compact`，启用原生 `command-compact` + `compaction-basic`，但必须确保 AG 会话不进入 Basic 的自动压缩路径（这需要 DSH 侧提供 provider 可排除/委托的机制；在当前 rc.3 没有，不能靠装饰实例可靠实现）。
- 不要把 `adapter.compactSession` 的 `CommandResult` 伪装成 `CompactionResult`；也不要让 `compactIfNeeded` 在 pre-step 调 `runMaintenance`。如果未来要做统一 seam，应新增一个 provider-aware 的 DSH 接口，而不是私有 patch 单例。

### 4.3 存储

- `BindingStore`：持久化 store + 写方法；`BindingSnapshot`：`bindingIds`、完整 binding Map、`contextWindows` Map；quota 保持内存 `cached`，可从快照初始化。
- 所有写成功后再更新快照；guard/compact/context window 热路径只读快照。
- 一个复合 cleanup effect，阶段串行：撤 listener/compact fibers → `adapter.dispose()`（不 close store）→ 清空快照 → `await store.close()`。
- 处理 `already-open`：同 fiber 依赖 Cordis unload 等待；若发现重叠 generation，用进程级串行协调或有限次重试，失败显式抛出，不静默降级为空数据。

### 4.4 客户端

- 保留无条件注册 + `modelSelection` gate；该 gate 只能控制插件自身展示，不能阻止宿主选择器。
- usage shadow 作为版本化兼容补丁：避免固定 -1 冲突、捕获注册失败、透传完整 native props、验证 `findNativeUsage` 拿到的是原生条目；长期推动上游区分 billed usage 与 context-pressure synthetic sample。

---

## 5. 未验证 / 不确定

- 未实际启用 `compaction-basic` 来运行“装饰实例”实验（会改 profile，且按源码契约已判定不可行）；结论基于 rc.3 源码和 live Config 的 inactive 状态。
- 未找到旧 `@zaimokuza/dsh-acp-adapter` 源码，无法比较它是否曾实现模型锁或 compaction；本地可读的只有 WorkBuddy 与 `dsh-acp` server。
- 未在真实 UI 中复现 blocked turn 的最终渲染；源码已确认 native turn-error 不显示 failure row，且 claimed 消息不落 `user/message`。实际界面可能只出现普通 turn-process 时长/空状态。
- 未实测重叠 apply 触发 `already-open` 的具体概率；Cordis 同 fiber reload 会 await unload，但 loader 是否可能创建重叠 fiber 需结合具体热重载入口再验证。
- 未修改任何源码或设计稿；本文件是唯一新增产物。
