# Changelog

All notable changes to `@pianner/dsh-antigravity-acp` are documented in this file.

> **版本规则（参照 DSH 插件版本规范，见 `docs/STANDARDS.md`）**：强耦合宿主内核/ACP 的本插件沿用 `<基准 DSH 版本>.<插件迭代号>`（例如 `0.4.0-rc.1.3`）；同时 `engines.dsh` 与 DSH `peerDependencies` 声明 `^0.4.0-rc.1`（覆盖 `0.4.x` 小版本升级容错），跨 minor 线升级前须先核验宿主契约。`0.1.x` / `0.2.x` 是采用此规则前的旧独立编号。

## [Unreleased]

## [0.4.1-alpha.1.2] - 2026-12-30

### Fixed
- **冷启动目录与连接建立抗阻塞加固**：`config.js` / `acp-process.js` 将建会控制面超时放宽至 `45s`、`modelCatalogWaitMs` 设为 `4s`；`catalog-manager.js` 为重试增加指数退避；`native-session.js` `refreshModelCatalog()` 先向已存活进程探询目录再按需驱逐重建；`adapter.js` 在非复用会话启动期上推 `running` 状态；`web-search-driver.js` `dispose()` 主动中止在途 `startProcess`。
- **插件设置页摘要视图与局部错误边界**：[src/client/index.js](src/client/index.js) 在 `SettingsSection` 中先响应 `view === 'summary'` 轻量摘要并返回独立 `SettingsErrorBoundary`（使用 `FailureNotice` + 重试），避免设置视图异常导致宿主 `SlotErrorBoundary` 摘槽；同步清理仓库测试/注释/文档中的第三方私有插件提及并补全单测（`201` 用例通过）。

## [0.4.1-alpha.1.1] - 2026-12-30

### Added
- **Orchestrator（编排器）深度集成**：
  - 新增 `orchestratorSubagentPolicy` 配置项（`restrict` 默认禁止黑盒原生 `invoke_subagent` / `swarm` 并保留 `browser`/生图/批量图片审计等例外、`dsh-bridge` 禁止原生并桥接到 `dsh_subagents`、`native` 兼容旧行为），设置页提供 3 选 1 策略芯片，变更仅按需重建 Orchestrator 会话。
  - 新增 `src/host/orchestrator-telemetry.js`：结合 Layer 1 ACP 实时状态机（`exit_plan_mode` / `enter_plan_mode` / `update_steps` / `usage_update`）与 Layer 2 增量只读 `transcript_full.jsonl` 解析，精准拆分 Planner vs Executor 双池上下文、步数、冷预热及 KV Cache 命中率，写入 `/api/antigravity-acp/status` 与 `plugin:antigravity-acp/orchestrator-turn` 并随 `antigravityAcpTurnUsage`（`stateVersion: 3`）持久化拆账。
  - 升级前端可观测：状态胶囊实时显示当前阶段（`Planner` / `Executor (done/total)`），Bento 浮层新增双阶段对比卡与缓存劣化提醒；时间线中 `exit_plan_mode` / `enter_plan_mode` 渲染为默认折叠的交接分界卡；单轮用量 Popover 增加 Planner / Executor 分担明细。

### Changed
- **Web Search 热复用与宿主资源收敛**：`src/host/web-search-driver.js` 默认启用单热 `AcpProcess` 复用（`idleTtlMs = 90_000`、`maxConcurrent = 2`）、30s `resolveExecutable` 缺失缓存与 `dispose()` 主动回收，并更新 `src/host/index.js` 在扩展卸载时调用 `driver.dispose()`；`src/host/adapter.js` 将 `sleepTimer` 改为按需启停并在 `dispose()` 中清理 `CatalogManager` 重试定时器。
- **DSH 0.4 UI 原语与持久化状态迁移**：[src/client/index.js](src/client/index.js) 全面迁移至 `@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-store`（`dsh-plugin:antigravity-acp:*`）与 `--dsw-*` 语义化主题令牌，对齐 [PLUGIN-CONTRACT.md](PLUGIN-CONTRACT.md)、[AGENTS.md](AGENTS.md)、设计文档与测试门禁（`198` 用例）。

### Verification
- `npm run check && npm pack --dry-run --ignore-scripts && git diff --check`（198/198 单元测试）全部通过；核验覆盖 DSH `0.4.0-rc.1` / `0.4.0-rc.2` / `0.4.1-alpha.1`（`engines.dsh: ^0.4.0-rc.1`）。

## [0.4.0-rc.1.4] - 2026-12-29

### Added
- **可选 `webSearchDrivers` 联网搜索驱动（联动 `dsh-web-tools >= 0.24.0`）**：新增 `src/host/web-search-driver.js`，通过 `ctx.inject(['webSearchDrivers'], ...)` 可选注册 `antigravity-acp` 搜索驱动；仅在 `dsh-web-tools` 辅助联网搜索或能力探测调用时，在 `os.tmpdir()` 下拉起独立临时只读 `agy acp` 进程（强制 `sandbox: false` 兼容 `agy 1.6.5` 执行器初始化、`dangerouslySkipPermissions: false`、无 MCP 桥），权限回调仅放行 `search` / `fetch` 类工具并明确拒绝文件写入与命令执行，强制校验真实触发 `search_web` 且返回至少 1 条 HTTP(S) 引用 URL 后立即回收会话与子进程。

### Earlier Added
- **会话级 `agy` 终端沙箱与精细 UI 布局**：设置页收敛至仅保留 `stripHostProxyEnv`；输入框左侧新增会话级 `沙箱` 芯片（空闲时可按会话切换且不丢上下文）；配额图标改为闪电并带三段预警色；底栏精简为 7 态胶囊与 340px Bento 双指标卡面板；插件默认隐藏 `Antigravity 命令` 启动卡片（仅同步原生 `/` 补全菜单）。
- **跨家族切模发送前锁定（`ModelFamilyLockDock`）**：切换跨家族模型（ACP ↔ DSH 原生）时，通过 `ctx.conversation.blocks` 在发送前直接锁定输入并保留模型选择器与「切回原模型」一键恢复按钮。
- **跨会话全量可观测与桥接审计（无需修改 DSH 本体）**：新增终态全量 `plugin:antigravity-acp/tool-detail`（≤ `32 KiB`，脱敏保留 `rawInput` / `rawOutput` / `diff` / `locations`）与 `plugin:antigravity-acp/bridge-call`（≤ `16 KiB`，审计 `dsh_tools` / `dsh_subagents` 调用）；新增共享 `redact.js` 脱敏工具；注册同 workspace 鉴权的只读工具 `antigravity_session_list`、`antigravity_session_trace`、`antigravity_tool_call_read`，并增强 `/diagnostics?includeTrace=1`。

### Changed
- **Rewind 对 Antigravity ACP 默认禁用**：Client 侧在 ACP 会话下自动调用 `dshRewind.buttons.takeover()` 与 `commands.takeover()`（辅以会话级样式隐藏回退触发器）禁用回退按钮与 `/rewind`、`/undo`；Host 侧对存在 `dsh-rewind` 分叉标记的请求 fail-closed 拒绝并返回 `ACP_REWIND_UNSUPPORTED`。
- **资源池与内存上限加固**：将 `DEFAULT_MAX_CACHED_SESSIONS` 从 `12` 收紧为 `4`、`DEFAULT_SESSION_IDLE_TTL_MS` 缩至 `8 min`、`SUBAGENT_SESSION_IDLE_TTL_MS` 缩至 `60s` 以降低空闲 `agy acp` 常驻内存；为 `adapter.js` 全部 8 张会话状态表增加 `200` 条 LRU 上限并在 `dispose()` 彻底清理；为 `quota-service` 流读取加 `1 MiB` 上限、`client` NDJSON 缓冲加 `256 KiB` 截断且状态胶囊节拍降为 `1s`。
- **多会话稳定性、真实用量与错误可诊断性加固**：
  - 修复 `/compact` 对 `-vision` 路由漏匹配问题并加 `{ global: true }` 遮蔽原生压缩；修正 `recordContextWindow` 对 `-vision` 路由漏写问题；`antigravityAcpTurnUsage` 升级至 `stateVersion: 2` 按轮聚合真实计费并经 `:has()` 合并重复用量胶囊；
  - 将 `DEFAULT_REQUEST_TIMEOUT_MS` 放宽至 `120s`、`DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS` 放宽至 `180s`、`DEFAULT_STALL_TIMEOUT_MS` 放宽至 `300s`，并在内部工具与 `compaction_update` `in_progress` 活跃期放宽流式看门狗至 `600s`；
  - 修复冷启动空模型目录 `ACP_MODEL_UNAVAILABLE` 竞态（`earlyConfigOptions` 缓冲 + `waitForModelCatalog(2.5s)` + 空目录驱逐与 1× 透明重连，不残留破损缓存与孤儿 binding）及 `-32603 CatalogNotReady`/`ServerUnavailable`/`session_busy` 建会期自动重试；
  - 无条件向子进程注入 `NO_PROXY`/`no_proxy`（含 `localhost,127.0.0.1,::1`）防御 macOS 系统代理劫持回环 MCP 桥；`agy >= 1.5.26` 声明 `_meta.antigravity.eagerMcpServers: ['dsh_subagents']`；
  - 区分热重载/停用 `ACP_DISPOSED`、磁盘满 `ACP_STORAGE_FULL`、显式额度耗尽 `ACP_QUOTA_EXCEEDED`，新增 `detectAgyInBandNotice()` 拦截带内 `⚠` 伪 `end_turn` 报错（`ACP_MEDIA_BUDGET_EXCEEDED` / `ACP_CORRUPTED_THOUGHT_SIGNATURE` / 鉴权与 TOS 立即熔断）并在报错中附带方法名、超时秒数及脱敏 `stderr` 摘要；
  - 整理全仓库设计文档与外部参考来源标注（`pi-antigravity-acp-provider`、`orca`、`t3code`、`dsh-agy-native`、`omp-antigravity-acp-provider`、`zed`）。

### Verification
- `npm run check && npm test && git diff --check`（181/181 单元测试）全部通过。

## [0.4.0-rc.1.3] — 2026-12-29

**DSH 兼容**：`^0.4.0-rc.1`（覆盖 `0.4.x`）；发布至 npm `next` 频道供 DSH 插件页「显示预发布版本」直接检验与一键升级。

### Changed
- **npm 发布与 DSH 插件页展示元数据补齐**：在 `package.json` 补充 `publishConfig.access = "public"`、顶层 `icon`、`keywords`、`repository`、`homepage` 与 `bugs`。
- **预发布频道与升级文档**：在 `README.md` 与 `docs/STANDARDS.md` 明确 npm `latest` / `next` / `alpha` `dist-tags` 频道规范以及 DSH 插件管理器开启「显示预发布版本」的一键更新流程。

### Verification
- `npm run check`（静态/文档/链接/脱敏/语法守卫 + 130/130 单元测试）与 `npm pack --dry-run` 全部通过。

## [0.4.0-rc.1.2] — 2026-12-28

**DSH 兼容**：`^0.4.0-rc.1`（在 `0.4.0-rc.1` 基准核验，自动容错 `0.4.x` 小版本；插件版本号维持 `0.4.0-rc.1.2`）；已基于本机 `agy 1.6.4` 核验。

### Added
- **严肃设计文档体系与文档卫生门禁**：参照 Google Design Doc 与 Apache Hadoop Specification 范式重构 `docs/`，移除 `docs/archive/` 临时草稿与历史补丁堆砌文档；建立主设计文档 `docs/DESIGN.md`、五篇核心关键机制独立深度专题（`docs/design/01..05`）、外部契约真源 `docs/CONTRACTS.md` 与研发迭代规范 `docs/STANDARDS.md`；`scripts/check.mjs` 增加核心文档完整性校验、禁止 `docs/archive` 回归、全仓 Markdown 相对链接检查与本机绝对路径防泄漏扫描。
- **0.4.x 版本容错加固**：`engines.dsh` 与全部 DSH `peerDependencies` 放宽为 `^0.4.0-rc.1`，将宿主提供的 `@deepseek-ai/dsh-storage-domain` 从 `dependencies` 移至 `peerDependencies` + `devDependencies`；`adapter.js` 对实验性 `appendPluginRecord` 改用命名空间安全导入（`import * as sessionStore`），导出缺失时优雅降级不阻断插件加载；`isLegacyAntigravityProvider` 扩展匹配 `acp-*antigravity*` 自定义命名。
- **DSH 0.4 多目录工作区 → ACP `additionalDirectories`**：`AcpProcess` 支持 `additionalDirectories` 能力探测（兼容 camelCase 与 snake_case）并在 `newSession` / `resumeSession` / `loadSession` / `forkSession` 透传；`Adapter` 经可选 `workspaceRegistry` 解析有序去重的附加本地目录并在目录变更时保留同一 `agySessionId` 平滑重连；`DiagnosticsService` 同步输出 `additionalDirectoriesCount`。
- **文件附件透传（DSH `FileBlock` → ACP `resource_link`）**：`buildPromptBlocks` 支持将 DSH 文件附件通过 `attachments.fileHostPath()` 转为规范 `file://` URI 的 ACP 基线 `resource_link` 块，非本地存储时降级为只读文本提示。
- **思考档位扩展（`none` / `max`）**：`catalog.js` 扩展 `EFFORT_ORDER`、`EFFORT_LABELS` 与 `EFFORT_FALLBACK_LADDER`，完整对齐官方 `agy acp` 公布的 `None`/`Low`/`Medium`/`High`/`Extra`/`Max`。
- **优雅回收 `session/close`**：`NativeAcpSession.close()` 在进程健康且支持 `session/close` 时先发送有界 `session/close`（默认 `1.5s` 超时上限）再释放进程；`forceClose()` 保持零等待强杀语义。
- **DSH One-Context 子代理引导强化（ACP `_meta.antigravity.systemPrompt.append` + Eager 预加载）**：`AcpProcess` 探测 `agentCapabilities._meta.antigravity.systemPrompt.append` 能力，并在非 Orchestrator 模型挂载 `dsh_subagents` 时经 `session/new` / `resume` / `load` / `fork` 注入精简 One-Context 委派约束（禁止误调黑盒且高额度消耗的 `agy` 原生 `invoke_subagent` / `run_workflow` / `swarm`）；`dsh_subagents` 的 4 个工具附带 `_meta: { 'antigravity/alwaysLoad': true }` 实现顶层预加载以消除 schema 懒加载额外往返，Orchestrator 模型保持原汁原味原生编排。
- **会话过程可视化升级（思考分段 + 原生质感行卡片 + 容错时间线交错）**：`EventMapper` 遇新非占位 `tool_call` 自动切分 `reasoning` / `text` segment 并为 `ToolActivityTracker` 锚定稳定 `contentIndex`（同时扩展 `CommandLine`/`Path`/`cwd` 输入摘要提取）；Client `ToolActivityRow` 升级为语义线性 SVG 图标 + 中文/英文动作动词 + `·` 分隔 + `~` 路径折叠 + 红绿 Diff 预览；新增受守卫的 `interleaveAntigravityNodes()` 时间线交错投影，在 Antigravity 会话中按真实发生顺序将工具调用穿插到多段 `思考` 与正文之间，非 Antigravity 会话零开销直通，宿主视图结构变化时自动 fail-open 回退。
- **回归测试**：新增 `tests/acp-164-capabilities.test.js`（9 项测试）与 `tests/tool-activity.test.js` / `tests/client-cleanup.test.js` 思考分段、视觉分类与时间线交错/清理测试（全套 130 项测试全部通过）。

## [0.4.0-rc.1.1] — 2026-12-28

**DSH 兼容**：仅 `0.4.0-rc.1`（`engines.dsh = 0.4.0-rc.1`）。

### Changed
- 对齐 DSH `0.4.0-rc.1` 依赖 cohort：`@deepseek-ai/cordis` `4.3.0`、`@deepseek-ai/schemastery` `3.21.0`，其余 DSH 包精确到 `0.4.0-rc.1`；重新生成 lockfile。
- **compaction checkpoint 修复**：DSH `CompactionCheckpointSource.kind` 为 `compact-checkpoint`，`resolvePendingMessages` 现接受该值（并兼容旧拼写 `compaction-checkpoint`），避免压缩后历史匹配失败。
- **DSH 0.4 插件页设置归属**：`settings.section` 注册带 `module: '@pianner/dsh-antigravity-acp'`，插件行「配置 Antigravity ACP」可正确渲染设置区；主设置对话框不受影响。
- 按 DSH 0.4 升级指南核验 Cordis EventOptions/关联服务键、Agent/SubAgent 重构、Session fork、Client 槽位与事件注册、manifest 契约；插件未使用被移除的 API，无其他源码改动。

### Verification
- `npm run check`（0.4.0-rc.1 依赖）117/117 通过。
- 在隔离 DSH 0.4.0-rc.1 worktree + 独立 `DSH_HOME` 启动 Web：插件显示运行中，主设置与插件行设置区均可渲染，`/api/antigravity-acp/status`、`/api/antigravity-acp/diagnostics` 返回 200。
- 未执行真实 agy 对话 E2E（按既定范围暂缓）。

## [0.3.0-rc.4.1] — 2026-12-18

**DSH 兼容**：仅 `0.3.0-rc.4`（`engines.dsh = 0.3.0-rc.4`）。

### Added
- **Orchestrator 模型不挂 `dsh_subagents` 桥**：`isOrchestratorModel` 识别 `gemini-pro-orchestrator*`；`#openBridges` 对 Orchestrator 跳过 DSH 子代理桥，委派只走 agy 原生 `invoke_subagent`（原生子代理不带 DSH Timeline）。模型在 Orchestrator ↔ 普通之间切换会重开 ACP 进程、保持同一 agy 会话，MCP 桥随模型增删。
- **架构缺陷全面优化（P0/P1/P2 收口）**：
  - 受限 `/permission` 预设（`read-only` / `workspace-write` / `auto` / `custom` 或 `policy === 'never'`）自动覆盖默认 `dangerouslySkipPermissions` 并平滑重建会话，避免静默越权，状态胶囊与诊断面板可见 `permissionBypassed` 状态；
  - `dsh_tools` 永久屏蔽 `enter_worktree` / `exit_worktree`（消除 `ACP_WORKSPACE_CHANGED` 锁死）及与 `dsh_subagents` 重叠的 `list_agents` / `send_message` / `wait_agent`；
  - `agyHome`（含 `XDG_DATA_HOME` / `XDG_CONFIG_HOME`）在新建、fork 与旧会话接管全路径补齐，开启旧目录恢复时持久化 `useRecordedAgyHome: true`（跨休眠/淘汰/重启持续生效，支持诊断页 `clearRecoverState` 清除）；
  - 区分控制帧与实质活动帧（`usage_update` / `available_commands_update` / `config_option_update` 不再误推进游标），`delivery` 细化为 `sending` / `in-flight` / `delivered` / `uncertain` / `not-delivered`；
  - `ModelFamilyGuard` 识别旧 `acp-antigravity-acp` 同源家族；未确认接管时给出 `ACP_LEGACY_TAKEOVER_REQUIRED` 明确提示；
  - `session/fork` 多候选消歧（优先最新边界 + 精确计数 + 根祖先）且切点检查改为增量窗口读取 + fail-closed；
  - Plan 快照按轮次动态生成 `planId` 锚定当前轮；命令目录快照增加 16 KiB 总字节上限并在 Adapter 跨重连去重；
  - `reconnectSession` 保护活跃轮次（409 拒绝除非 `force: true`）；`streamWithConfig` 同会话并发互斥；
  - `ToolActivityRow` 完整渲染 diff `oldText`（`-`）与 `newText`（`+`）；旧接管弹窗持久化推迟签名、设置页增加「立即接管」与逐条失败明细，落盘降级后的 `lastReasoningEffort`；
  - 诊断面板接入权限审计计数与 `session/list` 远端探活（`probeSessions`）；用户主动取消且服务端正常 settle 时保留健康进程不冷重启；per-session `incompleteReconnect` 冷却、切 Orchestrator 清理 `lastReasoningEffort`、`RuntimeStatusService` 有界回收、`dsh_subagents` 子代理归属跨重连持久化；新增 opt-in `scripts/e2e-live.mjs`。
- **送达状态**：运行时状态新增 `delivery`（`sending` / `delivered` / `uncertain` / `not-delivered`），状态胶囊在结果不明或未送达时提示，诊断列表也展示；取消/失败时若已有活动但未确认游标则标记 uncertain，避免用户重复发送。
- **设置页诊断摘要复制**：诊断区可一键复制（不含密钥的）会话摘要 JSON。
- **danger-full-access 下的 allow_always 兜底**：agy 若只提供 allow_always 而没有 allow_once，仅在显式 danger-full-access 预设下选择 allow_always；普通 `/permission` 询问仍只映射 allow_once/reject_once。
- **恢复/诊断 UX**：新增 `DiagnosticsService` 与本地路由 `GET/POST /api/antigravity-acp/diagnostics`（列 binding 摘要：agySessionId/cwd/模型/档位/agyHome/在线状态/最近错误；POST `reconnect` 重置实时进程但保留 binding；POST `recoverState` 用 binding 记录的旧 `agyHome` 重试）。设置页新增「Antigravity 会话诊断」区，可查看并操作。
- **跨数据目录找回**：binding 新增可选 `agyHome`（创建时记录）；数据目录/HOME 变化后可用「用记录的旧数据目录重试」，下一次 `stream()` 会以旧 HOME 环境启动 agy 并 resume 原会话。
- **权限决策审计**：`onPermission` 每次决策写入 `plugin:antigravity-acp/permission` 仅日志事件（toolName/toolKind/offeredKinds/selected/reason/preset/policy）；不改变现有 `allow_once` / `reject_once` 语义。
- **agy session/list 与 session/close 协议方法**：`AcpProcess.listSessions` / `closeSession` 及 `supportsSessionList` / `supportsSessionClose` 能力查询。
- **fork 精确切点保护**：agy 1.6.1 无 `cursor_update` / 历史 fork 游标，`session/fork` 只能整段复制父会话；新增 `#forkCutsAtLatestBoundary`，若 DSH fork 子会话继承 prefix 之后父会话还有 user/assistant message，则抛 `ACP_FORK_POINT_UNSUPPORTED`，只允许从最新状态 fork。
- **DSH fork → agy `session/fork`**：新增 `fork-source.js` 与 `AcpProcess.forkSession` / `NativeAcpSession.start({forkFromSessionId})`；普通 fork 用继承 prefix 摘要匹配父 binding，侧聊用 `parentSession`，子 binding 记 `forkedFrom`，只转发新 prompt；无匹配返回 `ACP_FORK_SOURCE_NOT_FOUND`。
- **工具活动 diff 预览**：`tool_call` 的 `diff` 内容在既有 path 之外保留有界的 `oldText` / `newText`（各 512B），展开详情即可看到；不改执行/审批路径。
- **命令卡可搜索/复制 + plan_removed**：`antigravity-commands` 卡新增过滤框与点击复制 `/name`；`plan_removed` 会清空 `antigravity-plan` 卡。
- **agy 原生命令与计划只读快照**：`available_commands_update` / `plan` / `plan_update` 写入 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan` 仅日志事件，新增 `antigravity-commands` / `antigravity-plan` 只读 conversation node（可折叠、刷新可回看，不进模型上下文）。
- **`dangerouslySkipPermissions` 配置（默认开启）**：向 `agy acp` 默认传 `--dangerously-skip-permissions`（自动批准 agy 自身工具请求，绕过 DSH `/permission` 对该类工具的裁决）；可在设置里显式关闭，关闭后由 DSH `/permission` 裁决。
- **ACP 工具活动只读可见性**：新增 `ToolActivityTracker`，把 ACP `tool_call` / `tool_call_update` 合并为有界完整展示快照（title/name/kind/status、输入输出摘要、content、locations、exitCode、耗时），以 `appendPluginRecord` 写 `plugin:antigravity-acp/tool-activity` 仅日志记录（自动 `ignorable:true`，不进 surface/模型上下文）。Client 注册自有 `antigravity-tool-activity` ConversationNodeDefinition 与 `conversation.chat.node` 新 key，渲染可折叠的只读工具活动行；turn 结束仍未到终态的工具以 `ended:true` 显示「已中断」。**不发** `tool-call` StreamChunk、不 shadow 原生 `tool-call` 节点、不改审批/模型切换/看门狗。
- **DSH 回退：提示不支持但不锁死 ACP 会话**：检测到 `dsh-rewind` 的 `source.kind === 'dsh-rewind'` 标记后，`rebaseBindingAfterRewind` 把 `forwardedUserCount` / `lastForwardedMessageId` 重锚到回退标记前保留的 prompt，继续使用同一个 `agySessionId`；`RuntimeStatusService` 的 `rewindNotice` 让 composer 状态胶囊提示「Antigravity ACP 模式不支持回退」，下一普通轮次清除。**不**拒发、不自动 fork、不新建 agy 会话；agy 的上下文实际没有被回退。
- **首次确认后接管旧 Antigravity ACP 会话**：`LegacyTakeoverService` 只读读取 `@zaimokuza/dsh-acp-adapter` 的 `dsh-acp/sidecar.sqlite` `bindings`，列出 `acp-antigravity-acp` 等旧会话。Client 通过 `shell.overlay` 首次弹出确认框（数量/标题）；确认后才 `autoAdopt()`：写我们的 binding（`agySessionId`/cwd + `legacyTakeover.promptOrdinal`）并尝试把会话模型选到 `antigravity-acp`。首次 `stream()` 用 `adoptLegacyTakeoverBinding` 把旧 `committedPromptOrdinal` 转为游标；无设置开关，旧插件数据不改。确认后不再提示。
- **reasoning 档位失配的自动防护（取代手动「重新检查」）**：DSH `LlmRuntime.prepareCall` 会在调用 `stream()` 前用 `adapter.resolveModel().reasoning.efforts` 严格校验当前 Session 的 `reasoningEffort`，不匹配即抛 `UNSUPPORTED_REASONING_EFFORT`；该错误发生在 agent-loop `step/start` 之后，inbox claim 已结算，用户消息会被丢掉（问题会话 `session-ebe7153c…` 的 turn 74–76 三条消息即此）。现在 `adapter.prepareCall` 通过 `withDispatchCompatibleReasoning` 返回宽容档位集合（真实逐模型 efforts ∪ low/medium/high/xhigh/max/minimal/off，无档位模型也一样），让 DSH 预检放行；真正下发前由 `NativeAcpSession.applySelection` 按活会话的 `thought_level` 选项用 `resolveTargetEffort` 降级（新增 max/minimal/off 词表映射）。`resolveModel()` / 模型选择器仍保持逐模型精确。接管旧会话时依旧按目标模型目录校验/降级。移除上一轮加入的设置页「重新检查 ACP」按钮与 `/api/antigravity-acp/recheck` 路由（重新检查不是解决办法）。

### Changed
- **worktree fork 支持**：父 binding 匹配不再要求 cwd 相同（工作树 fork 子会话的 cwd 会变化，靠继承 prefix 摘要匹配父会话），新 binding 记录新 cwd。
- **无启动指纹门禁**：binding 只按 DSH session id + `agySessionId`/cwd 关联；`sandbox` / `stripHostProxyEnv` / `dangerouslySkipPermissions` / `AGY_PATH` 等启动环境变化只重启进程并 resume 同一个 agy 会话；旧适配器 `launchFingerprint` 不参与接管比较（新增 `tests/fingerprint-resume.test.js` 与 takeover 测试覆盖）。
- **文档：明确不接 DSH Agent Teams 任务板**：`team_task_*` 不在 `dsh_tools` 桥接白名单，`subagent` / `subagent_fork` 在永久屏蔽列表中；ACP 会话的团队开关只记录 `team/mode`，agy 主代理拿不到团队任务工具。会话内编排走 agy 自带的 Orchestrator（planner + executor）与原生子代理，跨模型家族用 `dsh_subagents`（可指定 `provider` / `model` / `reasoningEffort`）。
- **插件详情页支持中文**：新增 `docs/DETAIL.zh.md`（`docs/DETAIL.md` 的中文版），`locale/zh.json` 的 `meta.detail` 指向它；DSH 设置页的插件详情在中文界面显示中文说明，不再回退英文 README。
- `@deepseek-ai/dsh-session-store` 作为 peerDependency（运行期与宿主共享同一模块实例）+ devDependency（独立测试）；其余 DSH peer 包在锁文件中对齐到 `0.3.0-rc.4` 测试基线。
- v0.2 的 `AGENTS.md` / `scripts/check.mjs` 边界收窄：允许自有只读 `conversation.chat.node` 新 key 与 `plugin:` 仅日志记录；仍禁止覆盖原生 key、写 surface 或发 `tool-call` StreamChunk。

---

## [0.2.0] — 2026-12-18

完整设计文档见 [docs/README.md](docs/README.md) 与 [docs/DESIGN.md](docs/DESIGN.md)。

### Changed & Added
- **抗卡死、合盖自愈与非阻塞目录**：SWR 模型目录（0ms 命中磁盘 `lastGoodCatalog` + `Cached` 角标 + `llm/models-updated` 增量刷新 + 冷启动 2.5s 前台上限）；休眠时钟跳变探测 + 20s 首包/120s 运行期双段看门狗（审批与 MCP 桥活跃期暂停）+ 零副作用最多 1 次透明重建重发 + 有界 `waitForExit` 强杀释放锁；8 KiB `stderr` 环形缓冲精准归因。
- **去指纹与两阶段游标恢复**：废除 `lastUserSignature` 哈希校验，改用基于 `Message.id` 的 `lastForwardedMessageId` 两阶段提交游标（兼容宿主独立 `compaction-checkpoint`）；`session/resume` → `session/load`（带 `replaying` 回放门禁）两级恢复，瞬态失败保留原 `agySessionId`。
- **切模、极薄守卫与单一 Subagent 路由**：同家族模型与 `thought_level` 自由热切；跨家族守卫收敛为极薄 `agent/pre-step`（单会话拉回 + `LlmError`，移除 `notice.js` 与 `appendPluginRecord`）；始终挂载 `dsh_subagents` 并剔除 `dsh_tools` 重叠委派工具，结算附带 `lastSummary`；拒绝非对话 `utility()` 后台调用。
- **DSH 风格权限预设（方案 B）**：移除插件侧 `autoApproveTools` 开关，不再传递 `--dangerously-skip-permissions`，完全由 DSH 原生 `/permission` 在 `onPermission` 层 0 重启动态控制（严守 `approvalPolicy === 'never'` fail-closed 与 `auto-review` 边界，透传 `$/cancel_request` 取消信号）。
- **可观测性解耦与零侵入原生渲染**：过滤 `interaction_<hex8>`、分离思考与正文并沉淀 `<= 2 KiB` `lastSummary`；`stream()` 仅发射真实 `billedUsage`，原生 `usage` 胶囊直接显示真实缓存命中；实时动作与上下文 `used/size`（含 `/compact` 即时刷新）经 `/api/antigravity-acp/status`（`ctx.connection.fetch` NDJSON）驱动 dock 极简状态胶囊；彻底移除 `conversation.chat.node` 与 `usage` shadow。

---

## [0.1.0] — 2026-12-17

### Added
- 初始发布 `@pianner/dsh-antigravity-acp@0.1.0`（基于 `dsh >=0.3.0-rc.2 <0.4.0-0`）。
- 原生 `agy acp` 会话适配（`LlmAdapter`）：模型与 `thought_level` 发现及会内切换、图片输入支持、`file://` Markdown 链接流式改写、`/compact` per-agent shadow。
- 精选 `dsh_tools` loopback HTTP MCP 桥（自动屏蔽与 `agy` 重叠的文件/终端/搜索/技能工具）与 `dsh_subagents` 兜底桥。
- SWR 磁盘+内存配额缓存（`agy usage --json`）与双用量投影（累计账单/缓存命中率 + 单轮明细 + 上下文占用对齐）。
- 跨家族模型锁（`ModelFamilyGuard`）、进程级 `storageGate` 与复合串行卸载清理。
- 支持 Subagent 通过 `agent-message` 进入 Antigravity ACP。

---

## DSH 宿主兼容矩阵

| 插件版本 | DSH 宿主版本 | Node.js | `agy` CLI | 说明 |
|---|---|---|---|---|
| `0.1.0` | `>=0.3.0-rc.2 <0.4.0-0` | `>=22.19` | `>=1.5.28` | 已发布基线版本 |
| `0.2.0` | `>=0.3.0-rc.2 <0.4.0-0`（基准 `0.3.0-rc.4`） | `>=22.19` | `>=1.5.28` | 对齐 `0.3.0-rc.4` 契约，解决卡死/恢复/审批/可观测性问题 |
| `0.3.0-rc.4.1` | `0.3.0-rc.4` | `>=22.19` | `>=1.5.28` | 工具活动/命令/计划只读卡、session/fork、诊断恢复与 Orchestrator 原生编排 |
| `0.4.0-rc.1.1` | `0.4.0-rc.1` | `>=22.19` | `>=1.5.28` | 迁移至 DSH `0.4.0-rc.1` cohort、`compact-checkpoint` 与插件页设置归属 |
| `0.4.0-rc.1.2` | `^0.4.0-rc.1`（覆盖 `0.4.x`） | `>=22.19` | `>=1.6.4`（向下兼容 `>=1.5.28`） | 新增严肃设计文档体系、0.4.x 版本容错、多目录 `additionalDirectories`、文件附件 `resource_link`、`none`/`max` 档位、`session/close`、One-Context ACP 提示词与时间线交错投影 |
| `0.4.0-rc.1.3` | `^0.4.0-rc.1`（覆盖 `0.4.x`） | `>=22.19` | `>=1.6.4`（向下兼容 `>=1.5.28`） | 补齐 npm 发布与 DSH 插件页展示元数据（`publishConfig`/`icon`/`keywords`/`repository`）及 `next`/`alpha` 预发布频道规范 |
