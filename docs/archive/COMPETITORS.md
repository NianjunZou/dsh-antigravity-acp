# DSH 生态纯 ACP 插件方案横向对比

> 本文档调研并对比 DeepSeek Harness 生态中**纯 ACP 协议路线**（不含 OAuth 反代/号池方案）的代表性开源实现，作为 `@pianner/dsh-antigravity-acp` `v0.2` 架构选型的依据。

---

## 1. 四大架构范式总览

| 范式 | 代表项目（公开仓库 / npm） | 核心接入机制 | 工具执行与 UI 呈现 |
|---|---|---|---|
| **A. 纯 `LlmAdapter` 文本折叠** | `vaspike/dsh-antigravity-native`（`0.4.0`）<br>`@pianner/dsh-antigravity-acp`（`v0.1.0`） | `ctx.llm.registerAdapter()` + `LlmAdapter.stream()` | `agy` 自执行原生工具；`tool_call`/`plan` 被压平为单行文本塞进 `reasoning` 块 |
| **B. `LlmAdapter` + 工具停泊续轮** | `AlaIchhe/dsh-antigravity-acp`（`dsh-bundle-antigravity-acp@2.3.0`，基于 `KouzakiUmi/dsh-antigravity-acp`）<br>`dannndouglas/dsh-antigravity-acp`（`5.5.13`） | `LlmAdapter.stream()` + MCP 请求挂起（park）+ `RoundOrchestrator` 续轮状态机 | 禁用或架空 `agy` 内置工具，将工具调用转回 DSH 执行，吐出原生 `tool-call` 块并由 DSH 记录 `tool/call` 与 `tool/result` |
| **C. 自定义 `AgentFactory` 替换 Loop** | `pzc2004/dsh-frostfin`（`0.2.0`，Kimi ACP）<br>`GDWhisper/dsh-ntr`（`0.7.1`） | 注册自定义 `AgentFactory` 占住 loop 插槽，按 preset 分发到 ACP 或影子原生 loop | 由 ACP 进程直接充当 DSH Agent Loop |
| **D. `agent/request` 接管 + 原生活动投影** | `zaimokuza-yoshiteru/dsh-acp-adapter`（`@zaimokuza/dsh-acp-adapter@0.3.0-rc.2.1`） | `AcpStubAdapter` 仅做 `listModels`；通过 `agent/pre-step`、`agent/request`、`StreamHandoff` 接管回合 | 保留原生工具执行；通过 `sessionProjections` + `conversation.chat.node` 渲染活动卡片，含 sidecar SQLite 审计与多 Agent 适配 |

*(另：`shaokeyibb/dsh-plugin-product-subagents` 与官方 `@deepseek-ai/dsh-subagent-acp` 专注 `ctx.subagents` 子代理委派通道，不负责主会话模型接入。)*

---

## 2. 关键工程问题上的横向对比

| 维度 | `dsh-bundle-antigravity-acp` (`2.3.0`) | `@zaimokuza/dsh-acp-adapter` (`0.3.0-rc.2.1`) | `@pianner/dsh-antigravity-acp` (`v0.1.0` → `v0.2` 演进) |
|---|---|---|---|
| **多会话进程模型** | 按账号共享常驻 ACP 进程 | 按会话/profile 管理运行时 | 每会话独立 `AcpProcess`（带空闲淘汰与上限），故障绝对隔离 |
| **切模与指纹设计** | `routeSystemFingerprint` 只锚定 `provider + system`，剥离 `model`、`thought_level`、工具目录与瞬态上下文；同会话热切免重放 | `agent/pre-step` 拦截跨后端切换；仅部分 Agent 支持同会话切模；提供交接与 `session/fork` | `v0.1.0` 用 `lastUserSignature`（`sha256`）导致重启/offload 必炸；**`v0.2` 改用 `lastForwardedMessageId` + `forwardedUserCount` 游标，剥离模型/档位锁** |
| **`agy` 专属兼容性** | 兼容 `agy 1.5.32+` 双通道、`AGY_CLI_AUTO_COMPACT_OVERRIDE`、账号隔离 | `antigravity.js` 专门识别 `interaction_<hex8>` 占位调用、MCP envelope 校验、`agy-pre-tool-use` 钩子 | **`v0.2` 吸收 `interaction_<hex8>` 过滤**、保留 `agy usage --json` SWR 配额与缓存命中双投影 |
| **审批体验** | 依赖 DSH 侧工具审批（因工具停泊回 DSH 执行） | 隐藏 DSH 权限预设，使用 Agent 菜单切换 `auto`/`default` | **`v0.2` 保留并遵循 DSH 原生权限预设**，修复 `unavailable` 误拒，支持无审批零弹窗 |
| **卡死自愈** | 取消宽限等待 + 180s MCP 超时重建 | `watchPromptCancellation` 取消宽限后关闭连接 | **`v0.2` 增加 `discover()` 15s 超时兜底 + `prompt()` 停滞看门狗与 2.5s 强杀释放锁** |
| **维护复杂度** | 高（MCP 停泊续轮状态机 ~800 行 + 账号管理） | 极高（通用多 Agent 平台 + sidecar + Teams + 自研聊天节点 UI） | **轻量专精**（聚焦 `agy`，不引入重型平台或自研聊天节点） |

---

## 3. `@pianner/dsh-antigravity-acp` 的选型结论

1. **不走范式 B（MCP 停泊续轮）**：虽然能拿到 DSH 原生工具卡，但必须禁用 `agy` 原生工具与插件优势，且需要维护高复杂度的停泊续轮与 180s 超时状态机。
2. **不走范式 C（替换 `AgentFactory`）**：对宿主侵入太深，不利于跨 preset 与 Subagent 混用，且随 DSH 版本升级维护成本高。
3. **不照搬范式 D 的重型 UI 与已弃用钩子**：`dsh-v0.3.0-rc.4` 已弃用 `agent/request`，且客户端自研 `conversation.chat.node` 卡片违反零侵入原则、易与宿主冲突。
4. **最终路线（专精轻量版）**：保留 `LlmAdapter` + `agy` 原生工具 + `dsh_tools` 精选桥接 + 真实用量/缓存双投影；吸收范式 B 的**去指纹/剥离模型锁**经验与范式 D 的 **`interaction_<hex8>` 过滤/看门狗强杀**经验，用「极简实时状态胶囊 + 结构化 `lastSummary`」解决可观测性与上下文透明度。
