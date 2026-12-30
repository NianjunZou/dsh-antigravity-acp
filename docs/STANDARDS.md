---
id: dsh-antigravity-acp-standards
title: '研发合规基线与迭代升级规范'
status: active
version: 0.4.1-alpha.1.1
target_host: 'DeepSeek Harness ^0.4.0-rc.1'
upstream_protocol: 'Official agy acp >=1.5.28 (verified on 1.6.5)'
updated: 2026-12-30
---

# 研发合规基线与迭代升级规范

> 返回 [文档总目录](README.md) ｜ 主设计文档：[DESIGN.md](DESIGN.md) ｜ 外部契约：[CONTRACTS.md](CONTRACTS.md)

本文档定义 `@pianner/dsh-antigravity-acp` 在 DSH 插件生态与 Google Antigravity ACP 规范下的**合规对齐基线、变更准入门禁（DoR / DoD）以及版本升级标准操作流程（SOP）**。

---

## 1. DSH 插件规范合规基线

### 1.1 硬性合规要求
1. **声明面最小化**：Host 根 `inject` 仅包含 6 个硬依赖（`llm`、`subprocess`、`workingDirectory`、`storageDomain`、`approval`、`agents`）；所有可选服务（`tools`、`sessionQuery`、`sessionProjections`、`connection`、`permissionPresets` 等）均经 `ctx.get?.(...)` 或独立 `ctx.inject([...])` 延迟获取。Client 根 `inject` 仅含 `['slots', 'locale', 'configForms', 'uiConversation']`（可选 `dshRewind` 亦走 `ctx.inject(['dshRewind'], ...)` 延迟观测）。
2. **宿主包外部化与容错范围**：所有宿主提供的 `@deepseek-ai/dsh-*` 包声明在 `peerDependencies`（`^0.4.0-rc.1`），测试所需宿主包额外列在 `devDependencies`，避免在 `0.4.x` 运行时安装重复副本。`engines.dsh` 声明为 `^0.4.0-rc.1`，插件版本号保留 `<基准 DSH 版本>.<迭代号>`（如 `0.4.0-rc.1.3`）。
3. **零侵入 UI 与停用无残留**：仅消费 `dsh.client.inject` 声明的 `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-store`，严禁引用未声明的内部 `@deepseek-ai/dsh-client-*` 模块；严禁覆盖原生槽位 key/id；样式全部走 `--dsw-*` 语义令牌；所有副作用挂入 `ctx.effect`，停用时有界释放全部子进程、路由、计时器与存储句柄。

### 1.2 受控例外与演进策略

| 例外项 | 当前处理方式 | 受控约束与退出路径 |
|---|---|---|
| **实验性 `appendPluginRecord()`** | 仅 `src/host/adapter.js` 经命名空间 `import * as sessionStore` 防御性读取，写入 `plugin:antigravity-acp/*` `ignorable` 仅日志记录（`tool-activity`、`tool-detail`、`bridge-call`、`plan`、`commands`、`permission`、`turn-usage`） | `scripts/check.mjs` 禁止其他文件引用；导出缺失时自动降级不影响主流程；跨会话检查通过插件自身只读工具完成，不改 DSH 本体 |
| **`plugins.bundle.config` 归属** | 以 `@pianner/dsh-antigravity-acp` 为 key 注册到插件详情页，不再占用全局 `settings.section` 侧栏 | 移除全局历史会话列表，将单会话诊断/重连/探活收拢至当前会话状态胶囊浮层 |
| **旧插件 `sidecar.sqlite` 只读接管** | `legacy-takeover.js` 以 `readOnly: true` 读取 `@zaimokuza/dsh-acp-adapter` 的 `bindings` 表 | 仅只读、零写入、有完整 `existsSync` 与 `try/catch` 兜底；未来迁移窗口结束后可评估归档 |
| **`conversation.view` (`chat`) & `conversation.chat.flow` 时间线交错投影** | 条件检测 `slots.entriesOfSlot` 与 `uiConversation.views`，仅当会话含带 `contentIndex` 的 `antigravity-tool-activity` 时按时间穿插 `assistant-step` 与工具行 | 绝不 shadow 原生 `conversation.chat.node` key；非 Antigravity 会话零开销直通；全程 `try/catch` + 接口守卫 fail-open 回退至非穿插模式；停用全量注销 |
| **`meta.detail` 纯文字 Markdown** | `locale/*.json` 指向 `docs/DETAIL.md` / `docs/DETAIL.zh.md` | 符合 `host-plugin.md` 市场指南；如后续上架需要可视化首屏，可补充单张 16:9 矢量预览图 |

---

## 2. Antigravity ACP 能力对齐矩阵

| 能力域 | `agy 1.6.5` 支持 | 本插件状态 | 规范说明 |
|---|---|---|---|
| stdio JSON-RPC v1 + 原生工具保留 | 是 | **已完整接入** | `clientCapabilities: { fs: false, terminal: false }` |
| 每会话独立进程隔离 | `--process-per-session` + `--sandbox` | **已等价实现** | 宿主侧 1 进程/活跃会话，隔离彻底；`--sandbox` 下沉为输入栏会话级芯片，空闲切换仅回收目标会话并 `session/resume` 保留上下文 |
| `new` / `resume` / `load` / `list` / `close` | 全部支持 | **已完整接入** | `load` 带 `replaying` 门禁；`close` 接入优雅回收（1.5s 上限） |
| `additionalDirectories` 多目录 | 支持 | **已完整接入** | 自动同步 DSH 0.4 `workspaceRegistry`，变更时保留 `agySessionId` 重连 |
| `session/fork` | 支持（无历史 cursor） | **已接入最新切点** | 较早切点 fail-closed 抛 `ACP_FORK_POINT_UNSUPPORTED`，待 `agy` 开放历史 cursor 后再放开 |
| `model` / `thought_level`（`none..max`） | 支持 | **已完整接入** | 逐模型精确建档 + `prepareCall` 宽容集防吞消息 + `applySelection` 实况降级 |
| 附件（图片 + `FileBlock`） | `image`/`audio`/`resource_link`/`embeddedContext` | **已接入图片与 `resource_link`** | 音频/视频待 DSH `ContentBlock` 支持后扩展 |
| Streamable HTTP MCP 注入 | `mcpCapabilities.http: true` + `alwaysLoad` / `eagerMcpServers` | **已完整接入** | `127.0.0.1` + Bearer Token；无条件注入 `NO_PROXY`/`no_proxy`（含 `localhost,127.0.0.1,::1`，参考 `pi-antigravity-acp-provider`）；`dsh_subagents` 叠加 `alwaysLoad` 与 `eagerMcpServers`（`agy >= 1.5.26`，参考 `t3code`），`dsh_tools` 仅对 Timeline 3 工具开启 |
| `agy` 专用错误归因与带内拦截 | 带内 `⚠` 伪 `end_turn` / `-32603` 瞬时态 | **已完整接入** | `CatalogNotReady`/`session_busy` 自动重试（参考 `orca`）；磁盘满（参考 `t3code`）、显式额度 vs 429 解耦（参考 `omp`）与带内 `⚠` 拦截熔断（参考 `orca`、`dsh-agy-native`） |
| `_meta.antigravity.systemPrompt.append` | `agentCapabilities._meta.antigravity.systemPrompt.append: true` | **已完整接入** | 仅非 Orchestrator 且 `dsh_subagents` 已挂载时注入 One-Context 委派约束，避免误调黑盒 `invoke_subagent`；Orchestrator 与 `maxDepth=0` 不注入 |
| 安全默认护栏（`--dangerously-skip-permissions`） | 官方建议默认 `false` | **默认 `true` + 受限 `/permission` 自动剥离** | 设置页已移除该开关，完全跟随输入框 `/permission`；保留旧 YAML 显式 `false` 硬锁；公开发布前应评审是否改默认 `false` |
| `authenticate` | 支持 | **有意留白** | 认证复用本机官方 CLI |
| `mode` / `elicitation` / `commands` / `session_info_update` / `compaction_update` / `notice` / `tier` | 支持 | **已接入** | 双向同步 `ctx.planMode` & `permissionPresets`；表单提问桥接 `ctx.userQuestions`；命令注册进 `agent.ctx.commands`；标题写入 `session/title`；压缩/通知/等级进入状态浮层 |
| `steering`（会话中补充插入） | 支持（`session/cancel`） | **已接入** | 监听 `agent/inbox/spliced` (`next-step`)，优雅中断并正常结步交由 `agent-loop` 立即续步 |

---

## 3. 迭代变更准入与交付门禁（DoR / DoD）

### 3.1 开发前（Definition of Ready）
1. **Ask First 红线核对**：凡新增运行时依赖、修改 `package.json` 的 `dsh` / `engines`、修改 `BindingStore` `version`/布局/删除表键、或调整 `Config` 暴露设置项，**MUST** 先征得维护者确认。
2. **时间维度兼容核对**：任何改动 **MUST NOT** 破坏历史 `v0.1`/`v0.2` binding 读取，不得静默丢弃休眠/重连会话的 `agySessionId`。
3. **可选依赖降级设计**：新增宿主服务或 `agy` 协议能力 **MUST** 设计缺失时的无报错降级路径。

### 3.2 交付前（Definition of Done）
1. **原子提交（Patch Hygiene）**：按功能/契约/文档维度拆分为独立 commit，每个 commit **MUST** 独立通过 `npm run check`，遵循 Conventional Commits（`type(scope): summary` + What/Why/Verification）。
2. **全量验证**：`npm run check`（`scripts/check.mjs` + 全量 `node:test`）与 `git diff --check` 零报错。
3. **文档同步与洁净**：设计变更同步更新 [DESIGN.md](DESIGN.md)、对应 `design/01..06` 专题、[CONTRACTS.md](CONTRACTS.md)、[DETAIL.md](DETAIL.md)、[DETAIL.zh.md](DETAIL.zh.md) 与 [CHANGELOG.md](../CHANGELOG.md)；严禁在 `docs/` 中遗留临时草稿、过时审稿记录或本机绝对路径。
4. **本地安装 HMR 窗口期门禁**：外部覆盖 `node_modules` 后必须立刻 `Cmd+Q` 重开桌面端，**MUST NOT** 在重启前切换模型/思考强度或跑其他会话，避免 `cordis.patch.yml` 写入触发延迟 HMR 连带终止全部活跃会话（详见 [专题六 §7.2](design/06-composer-ux-and-config-simplification.md)）。

---

## 4. 升级标准操作流程（SOP）

### 4.1 DSH 宿主升级 SOP
1. 通过 `cordis_inspect`（`Runtime.getVersion`）获取运行版精确版本 `vT`。
2. 审阅安装版 `docs/upgrade-guide/README.md`，逐项核验本插件涉及的 Host Service、Event、Client Slot 与存储契约。
3. 若属同 minor 线（如 `0.4.x`）：通常无需改 `engines.dsh`，仅需跑全量单测与隔离环境验证；若属跨 minor 线（如 `0.5.0`）：先更新 [CONTRACTS.md](CONTRACTS.md)，再调整 `package.json` 范围、同步 `package-lock.json`、递增版本号并更新 [CHANGELOG.md](../CHANGELOG.md)。
4. 在隔离 `DSH_HOME` 中验证启用、设置页、诊断/状态路由及停用无残留。

### 4.2 `agy` CLI 升级 SOP
1. 运行只读协议探活脚本（`initialize` → `session/new` → `session/close`），对比 `agentInfo.version`、`agentCapabilities`、`configOptions`、`models.availableModels`。
2. 检查关键协议变动点：`thought_level` 档位增删、`session/fork` 是否开放历史 cursor、`usage_update` 字段形态、`interaction_<hex8>` 占位格式。
3. 先更新 [CONTRACTS.md](CONTRACTS.md) 与本文件 §2，再实施适配并补充回归用例。

### 4.3 npm 发布与预发布频道（`dist-tags`）规范
为使 DSH 插件管理器的「版本信息 → 显示预发布版本」原生列表准确识别并一键升级本插件：
1. **发布源与权限**：`package.json` 已声明 `publishConfig.access = "public"`、`icon`、`keywords`、`repository`、`homepage`、`bugs`；发布前 **MUST** 通过 `npm run check` 与 `npm pack --dry-run`，并显式指定 `--registry=https://registry.npmjs.org/`（禁止误推至只读镜像源）。
2. **`dist-tags` 频道分层**：
   - **首次发布**：同时挂 `latest` 与 `next`（`npm publish --registry=https://registry.npmjs.org/ --tag latest && npm dist-tag add @pianner/dsh-antigravity-acp@<ver> next --registry=https://registry.npmjs.org/`），确保按包名直接安装可命中；
   - **常规 RC 预发布（`*-rc.*`）**：使用 `--tag next` 发布，供用户在 DSH 勾选「显示预发布版本」后一键升级，稳定后再经 `npm dist-tag add ... latest` 晋级；
   - **Alpha 尝鲜版（`*-alpha.*`）**：使用 `--tag alpha` 发布，不污染 `latest` 与 `next`。
3. **版本标签同步**：每次 npm 发布成功后，按 `v<version>` 打 Git Tag（如 `v0.4.0-rc.1.3`）并推送远端。
