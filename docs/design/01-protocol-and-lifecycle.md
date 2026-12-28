---
id: design-01-protocol-and-lifecycle
title: '专题一：ACP 协议连接、休眠自愈、双段看门狗与有界生命周期'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题一：ACP 协议连接、休眠自愈、双段看门狗与有界生命周期

> 返回 [主设计文档](../DESIGN.md) ｜ [文档总目录](../README.md) ｜ 下一篇：[专题二：存储、游标与恢复](02-session-cursor-and-recovery.md)

**涉及源码**：`src/host/acp-process.js`、`src/host/native-session.js`、`src/host/adapter.js`、`src/host/config.js`、`src/host/errors.js`、`src/host/index.js`

---

## 1. 设计目标与问题域

本地 stdio ACP 子进程在真实开发机上会高频遭遇四类非理想故障：
1. **笔记本合盖休眠与网络/TUN 切换**：本地 stdio 管道未断开，但远端上游连接已进入 TCP half-open 静默假死；
2. **合法长耗时阻塞 vs 真卡死混淆**：人工审批或回环 MCP 工具可能合法等待数分钟，简单固定超时会误杀正常轮次；
3. **取消与退出无界挂死**：若 `agy` 进程未响应 `session/cancel` 或 `stdin.end()`，无界 `waitForExit()` 会永久锁死会话甚至导致 Cordis 热重载 `BindingStore` 报 `already-open`；
4. **模糊断连归因**：单靠 JSON-RPC 断连无法区分未登录、代理/区域 400、上游会话过期或进程崩溃。

---

## 2. 进程隔离与资源池模型

- **一会话一进程**：每个活跃 DSH Session 独享独立 `AcpProcess`（通过 `ctx.subprocess.spawn` 启动 `agy acp`），绝不跨会话共享进程。
- **统一子代理判定**：`isSubagentSession(agent, ctx)` 综合检查 `header.origin === 'subagent'`、`header.delegationDepth > 0` 与 `subagents.rootOf(agent) !== agent`。
- **有界池与空闲回收**：
  - 根会话空闲 TTL：`15 min`；子代理空闲 TTL：`3 min`；
  - 缓存进程上限：`maxCachedSessions = 6`，超限时按 LRU 淘汰空闲会话（优先淘汰空闲子代理，绝不淘汰活跃 `activePrompts > 0` 的会话）；
  - 同一 Session 并发互斥：`activePrompts.get(sessionId) > 0` 时直接抛 `ACP_TURN_IN_PROGRESS`。
- **启动参数与环境**：
  - `acpArguments(config)` 仅在 `config.sandbox` 为真时追加 `--sandbox`，在会话有效配置 `dangerouslySkipPermissions` 为真时追加 `--dangerously-skip-permissions`；
  - `stripHostProxyEnv` 开启时清除 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写）避免 Clash TUN 区域 400；
  - 诊断恢复激活时叠加 `envOverrides`（`HOME` / `XDG_DATA_HOME` / `XDG_CONFIG_HOME`）。

---

## 3. 连接与回合执行状态机

```mermaid
stateDiagram-v2
  [*] --> Ready: initialize(v1) + new/resume/load/fork
  Ready --> StaleAfterSleep: Clock drift > 25s (10s heartbeat)
  StaleAfterSleep --> Reconnecting: Next prompt arrives
  Ready --> WaitingFirstActivity: session/prompt (20s TTFT budget)
  WaitingFirstActivity --> Streaming: First substantive update (commit cursor)
  WaitingFirstActivity --> AutoHeal: Disconnect / RPC err / 20s timeout (zero activity)
  AutoHeal --> Reconnecting: Max 1 retry (forceClose old proc)
  Reconnecting --> WaitingFirstActivity: resume/load + align model + replay prompt
  Streaming --> Streaming: session/update (refresh 120s watchdog)
  Streaming --> WatchdogPaused: pendingPermissions > 0 or MCP activeCalls > 0
  WatchdogPaused --> Streaming: All approvals & MCP calls settled
  Streaming --> Cancelling: 120s stall or user AbortSignal
  Cancelling --> Ready: session/cancel settled within 2.5s (user abort)
  Cancelling --> ForceKill: Unsettled > 2.5s or stall/disconnect
  ForceKill --> [*]: forceTerminate() + bounded waitForExit(5s)
  Streaming --> Ready: prompt settled (persist lastSummary)
```

---

## 4. 关键机制详解

### 4.1 双轨断连监测与休眠时钟跳变探测
- **双轨监测**：`AcpProcess` 同时监听 `child.done` 与 `@agentclientprotocol/sdk` 的 `connection.closed`，任一触发即幂等关闭连接并唤醒挂起中的 `prompt()` 循环。
- **休眠探测**：`AntigravityAcpAdapter` 挂载 `10_000ms` 的 `setInterval(...).unref()` 心跳；当 `Date.now() - lastTick > 25_000ms` 时，将所有非运行中会话标记为 `staleAfterSleep = true`。下次调用前主动走优雅 `close()` 并以同一 `agySessionId` 走 `resume/load` 重建，直接绕开半开连接。

### 4.2 双段看门狗与合法等待暂停保护
- **首包看门狗（`DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS = 20_000ms`）**：从 `session/prompt` 发出到首个**实质活动帧**（`agent_thought_chunk` / `agent_message_chunk` / `tool_call` / `tool_call_update` / `plan*`）或 `requestPermission` 到达。控制帧（`usage_update` / `config_option_update` / `available_commands_update`）不计为实质活动。
- **运行期看门狗（`DEFAULT_STALL_TIMEOUT_MS = 120_000ms`）**：每次收到 `session/update`、审批结算或 MCP 回调均刷新 `lastActivityAt`；`/compact` 非流式压缩采用 `Math.max(firstActivityTimeoutMs, stallTimeoutMs)` 预算。
- **暂停保护**：只要 `pendingPermissions > 0` 或任一 MCP 桥 `activeCallCount > 0`，看门狗时钟自动顺延 `firstActivityDeadline` 并刷新 `lastActivityAt`，绝不误杀合法长任务。

### 4.3 零副作用最多 1 次透明自愈
- **触发条件**（全部满足）：复用已有进程（`wasReused === true`）+ 尚未收到实质活动（`!hadSubstantiveActivity && error.zeroActivity !== false`）+ 非 `LlmError` + 非鉴权失败 + 未被用户中止 + 插件未释放且配置代次未变。
- **执行动作**：状态胶囊切换 `reconnecting` → `forceClose()` 旧进程 → 以原 `binding.agySessionId` 走 `acquireSession`（`resume` → `load`）→ 对齐模型与思考档位 → 重发该次 prompt。单轮严格限 1 次，避免故障放大。

### 4.4 有界关闭：优雅 `session/close` vs 强杀 `forceTerminate()`
- **优雅关闭（`NativeAcpSession.close()`）**：用于空闲 TTL 淘汰、LRU 淘汰、多目录/桥/配置切换重连与插件正常卸载。若进程未断连且服务端公布 `sessionCapabilities.close`，**MUST** 先在 `DEFAULT_CLOSE_SESSION_TIMEOUT_MS = 1_500ms` 上限内尽力调用 `session/close`（失败吞掉不阻塞），随后 `connection.close()` → `stdin.end()` → `waitForExit(2_000ms)` → 超时升级 `child.terminate()` + `waitForExit(5_000ms)`。
- **用户主动取消保留健康进程**：若用户点击停止且 `session/cancel` 在 `DEFAULT_CANCEL_WAIT_MS = 2_500ms` 内使远端 `prompt` 正常 settle，保留健康进程免去冷启动；若超时未 settle、看门狗触发或已断连，立即升级 `forceClose()`。
- **强制关闭（`NativeAcpSession.forceClose()` / `AcpProcess.forceTerminate()`）**：跳过 `session/close` 与 `stdin.end()`，直接 `connection.close()` + `child.terminate()` + `waitForExit(5_000ms)`，确保会话锁与 `dispose()` 必定在有界时间内释放。
- **热重载串行汇合（`src/host/index.js`）**：`ctx.effect` 卸载顺序为：`guard.dispose()` → `compactCommand.dispose()` → `Promise.allSettled([quotaService, statusService, legacyTakeover, diagnostics, adapter].dispose())` → `store.close()`，彻底杜绝热重载 `already-open`。

---

## 5. `stderr` 环形缓冲与错误归因矩阵

`AcpProcess` 为每个子进程维护 `MAX_STDERR_TAIL_BYTES = 8192` 的环形尾缓冲（`stderrTail`），附加到所有 RPC/超时/断连错误对象上，由 `errors.js#classifyAcpError()` 统一归类：

| 错误码 | 判定依据 | 游标与绑定策略 |
|---|---|---|
| `ACP_AUTH_REQUIRED` | RPC `-32000` 或 `authentication required` | 不自动重试、不降级 `loadSession`，提示终端登录 `agy` |
| `ACP_SESSION_NOT_FOUND` | RPC `-32002` 或 `session not found/expired` | 保留 `lastSummary` 并在报错中内联摘要引导新开会话 |
| `ACP_NETWORK_OR_PROXY` | 异常或 `stderrTail` 含 HTTP 400 / region / geo / `ECONNRESET` / `ETIMEDOUT` / proxy / TLS | 保留原 `agySessionId`；零活动复用进程可透明自愈 1 次 |
| `ACP_STALL_TIMEOUT` | 首包 20s 或运行期 120s 看门狗触发 | 强杀并释放会话锁；零活动时不推进游标，可直接重试 |
| `ACP_TURN_IN_PROGRESS` | 同会话已有运行中 prompt 或诊断 `reconnect` 未传 `force: true` | 拒绝并发重入，保护当前活跃轮次 |
| `ACP_UTILITY_DISABLED` | `options.purpose !== undefined` 或缺失 `sessionId` | 立即拒绝，零进程启动 |
| `ACP_NON_LOCALHOST_DISABLED` | `webServer.host` 非回环地址 | 拒绝启动进程与所有 HTTP 路由（403） |
