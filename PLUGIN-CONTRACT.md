# Plugin Contract — `@pianner/dsh-antigravity-acp`

本契约定义 `@pianner/dsh-antigravity-acp` 对 DeepSeek Harness（DSH `^0.4.0-rc.1`）的宿主/客户端接入边界、权限与数据归属以及停用可逆性保证。

## 1. 宿主依赖与数据归属

| 能力 / 数据 | 归属方 | 插件访问方式 |
|---|---|---|
| 模型适配器与目录刷新 | DSH Host（`ctx.llm`） | 注册单一 `antigravity-acp` 适配器，保持 `listModels()` SWR 非阻塞并通过 `llm/models-updated` 推送更新 |
| 子进程、审批与工作区 | DSH Host（`ctx.subprocess` / `ctx.approval` / `ctx.workingDirectory` / `ctx.agents`） | 仅在本机 localhost 派生官方 `agy acp` 进程；严格遵守 DSH `/permission` 预设与审批裁决（绝不调用私有 `effectivePolicy()`） |
| 持久化与仅日志审计 | DSH Host（`ctx.storageDomain`） | 仅在插件私有 `storageDomain` 维护 `BindingStore v1`；`adapter.js` 经命名空间导入防御性写 `plugin:antigravity-acp/*` `ignorable` 仅日志记录 |
| 可选跨会话/投影/HTTP 路由 | DSH Host（`ctx.inject(['tools' \| 'sessionProjections' \| 'connection'])` / `ctx.get?.(...)`） | 延迟注入 `tools`（只读审查工具）、`sessionProjections`（`antigravityAcpTurnUsage`）与 `/api/antigravity-acp/*` 路由，缺失时安全降级 |
| 客户端只读渲染 | DSH Client（`slots` / `locale` / `configForms` / `uiConversation`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-store`） | 仅注册自有 key 的只读聊天气泡节点（`antigravity-tool-activity`、`antigravity-plan`、`antigravity-commands`、`antigravity-model-switch`）与对话栏轻量芯片/胶囊；复用官方 UI 原语、持久化 store 与语义令牌；禁止 `require()` 私有内部 `@deepseek-ai/dsh-client-*` 包或 shadow 原生槽位 |

## 2. 生命周期与停用无残留保证

1. **零凭据接触**：插件不读取、存储或代理 Google OAuth 凭据，认证完全由本机官方 `agy` CLI 独立承担。
2. **有界关闭**：所有 `SubprocessHandle.waitForExit()` 与优雅 `session/close` 均绑定有限超时上限；停用时 `dispose()` 立即注销适配器、路由、投影、只读工具与动态命令。
3. **停用无残留**：停用或卸载后注销全部插件自有槽位、时间线投影与仅日志渲染器，对 DSH 原生会话、原生聊天节点与审批设置无任何残留影响。
