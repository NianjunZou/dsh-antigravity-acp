# Antigravity ACP

直接在 DeepSeek Harness（DSH）里复用本机已登录的 Google Antigravity CLI（`agy`），无需反向代理，也不复制凭据。

## 核心能力

- **原生 Antigravity Agent**：保留 `agy` 原生工具、插件（如 `agy-fast`）与规则，不注入 DSH 的完整技能目录，也不重放历史。
- **非阻塞 SWR 模型目录**：磁盘缓存的 `lastGoodCatalog` 0ms 返回（过期时显示「缓存」角标），后台通过 `llm/models-updated` 刷新，冷启动等待上限 2.5s，并按模型家族排序（Gemini → Claude → Orchestrator）。
- **会话内切换 ACP 模型与思考强度**：列出 `agy acp` 发布的全部模型，按模型给出准确的 reasoning 档位，并自动降级（`xhigh -> high`；Orchestrator 省略档位）。
- **合盖休眠自愈与双段看门狗**：检测时钟漂移（`>25s`），用 20s 首活动 / 120s 停滞看门狗保护活跃轮次（人工审批与进行中的 MCP 桥接调用期间暂停），零活动失败自动自愈一次，并用 `forceTerminate()` 为清理设上限，避免热重载死锁。
- **DSH 原生 `/permission` 预设**：在 `onPermission` 中实时执行 `danger-full-access`、`read-only`、`workspace-write` 和 `auto`；默认 dangerous 模式下切到受限预设时会自动撤销 `--dangerously-skip-permissions` 并重建同一 agy 会话，预设之间后续切换不重启。严格遵守 `approvalPolicy === 'never'` 的 fail-closed 语义与 `$/cancel_request` 传播。
- **精选 DSH 工具桥与 One-Context `dsh_subagents`**：通过 DSH 自己的审批/沙箱管线暴露互不重叠的 DSH 工具（UI 卡片、Timeline、Session Search、OpenIDEA，保持 Lazy 加载省上下文 token）。普通模型挂载 `dsh_subagents`（4 个工具启用 `_meta['antigravity/alwaysLoad'] = true` 顶层预加载，并配合 ACP `_meta.antigravity.systemPrompt.append` 引导所有子代理委派——无论跨家族如 `dsf-1214` 还是同家族如 `antigravity-acp/gemini-4-hydrogen`——统一落为可见 DSH 子会话与结构化 `executionSummary` 交接，避免误调黑盒且高额度消耗的 `agy` 原生 `invoke_subagent`）；选中 agy Orchestrator 模型时不挂载该桥也不注入该提示词，保留原生编排。Orchestrator ↔ 普通模型切换会重开 ACP 进程并保持同一个 agy 会话。
- **零侵入可观测性与带作用域的 `/compact [focus]`**：过滤 `interaction_<hex8>` 占位符，保持思考内容干净；只发出单条计费 usage chunk，让 DSH 原生的 `usage` 胶囊反映真实缓存命中率；并把实时工具进度与上下文 `used/size`（`/compact [focus]` 后立即更新）流式显示在输入框停靠栏的状态胶囊里。
- **思考分段、原生质感工具行与容错时间线交错**：每次新 `tool_call` 自动切分 `reasoning`/`text` 块并锁定 `contentIndex`，把 `tool_call` / `tool_call_update` 合并为 ≤4 KiB 的有界快照（自动提取 `CommandLine`/`Path`/`cwd` 输入摘要、红绿 Diff 预览、退出码与耗时），记录为 `plugin:antigravity-acp/tool-activity` 仅日志（`ignorable`）事件。插件自有 `antigravity-tool-activity` 节点以语义线性 SVG 图标 + 中文动词（`读取`/`编辑`/`搜索`/`运行命令`/`联网查询`/`工具调用`）+ `·` 分隔 + `~` 路径折叠渲染只读行；并通过受守卫的容错时间线交错投影将工具行按真实发生顺序穿插进多段 `思考` 与正文之间（非 Antigravity 会话零开销直通，宿主视图接口变化时自动回退原生渲染，绝不覆盖 `tool-call` 等原生节点，也不进入模型上下文）。
- **DSH 会话 fork**：agy 1.6.1 已公布 ACP `session/fork`。DSH 的 fork 子会话（普通 fork 或侧聊）会找到父 ACP binding，用父 agy 会话调用 `session/fork`，把子会话绑定到返回的新 agy session id，只转发新的 prompt。从非 ACP 或找不到父会话的 fork 会得到 `ACP_FORK_SOURCE_NOT_FOUND`，不会跨家族。
- **原生命令目录与计划快照**：`available_commands_update` 与 `plan` / `plan_update` 会记录为有界的仅日志事件 `plugin:antigravity-acp/commands` / `plugin:antigravity-acp/plan`，并渲染成只读聊天卡（`antigravity-commands` / `antigravity-plan`）。目录仅供查阅：prompt 仍原样发给 agy，同名命令仍由 DSH 优先处理；卡片不进模型上下文，也不触发审批。
- **诊断与数据目录恢复**：设置页的「Antigravity 会话诊断」列出绑定会话（binding 摘要、在线状态、最近错误、记录的 `agyHome`），可重新连接卡住的实时进程，或在 HOME/数据目录变化后按 binding 记录的旧 HOME 重试。状态胶囊与诊断列表会显示上一条消息是已送达、结果不明还是未送达。每次 `onPermission` 决策写入 `plugin:antigravity-acp/permission` 审计记录；显式 danger-full-access 预设下，agy 只提供 allow_always 时会采用它，普通询问仍是 allow_once/reject_once。`session/list` / `session/close` 协议方法已实现。
- **无启动指纹门禁**：binding 只按 DSH session id + `agySessionId` / cwd 关联。修改 `sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`、`AGY_PATH` 或其他启动环境只会重启进程，下一次仍 resume 同一个 agy 会话；旧会话接管不比较旧插件的 `launchFingerprint`。
- **DSH 0.4 多目录工作区与文件附件透传**：从 DSH `workspaceRegistry` 解析附加本地目录并透传为 ACP `additionalDirectories`（工作区增删目录时保留同一 `agySessionId` 平滑重连）；将 DSH 文件附件转为 ACP `resource_link` 块（无本地路径时安全降级为文本提示）。
- **优雅 `session/close` 回收与完整 `none`/`max` 思考档位**：健康会话空闲/淘汰关闭前先有界发送 `session/close`（1.5s 上限），强杀路径不阻塞；目录与降级梯子同步支持 `none`/`max` 与 `low`/`medium`/`high`/`xhigh`。
- **默认免审批（受限 `/permission` 自动保护）**：`dangerouslySkipPermissions`（默认开启）会向 `agy acp` 传 `--dangerously-skip-permissions`，并在状态胶囊与诊断面板标识「免审批」；若会话显式切换到受限的 DSH `/permission` 预设（`read-only`、`workspace-write`、`auto`、`custom`）或 `approvalPolicy === 'never'`，插件会自动撤销该会话的免审批参数并交由 DSH `onPermission` 与审计日志裁决。在设置里关闭后始终由 DSH `/permission` 裁决。

## 限制

- 需要 DSH `^0.4.0-rc.1`（在 `0.4.0-rc.1` 基准核验，兼容 `0.4.x` 小版本）、Node.js `>=22.19`，以及已预先登录的 `agy` CLI（`>=1.5.28`）。
- **版本规则**：插件版本号继续沿用 `<基准 DSH 版本>.<迭代号>`（例如 `0.4.0-rc.1.3`）；同时 `engines.dsh` 与 DSH `peerDependencies` 放宽为 `^0.4.0-rc.1`，让同一 `0.4.x` 线的小版本升级免强制重发（跨到 `0.5.0` 仍需核验）。`0.1.x` / `0.2.x` 是旧的独立编号。
- 在已提交的会话内跨供应商切换模型会被 `agent/pre-step` 锁定（只恢复当前会话的模型选择，不修改全局默认值）；请使用 `dsh_subagents`，或新建 Session 再切换模型家族。
- 只在 localhost 的 DSH 部署中运行，从不管理 OAuth token，也不直接代理 Google API。
- DSH 回退（rewind）**不支持** Antigravity 绑定的会话：它只会遮蔽 DSH 的对话记录，无法回退 agy 上下文。插件会重新锚定 binding 游标，让同一个 agy 会话可继续使用，并在输入框状态胶囊提示「Antigravity ACP 模式不支持回退」；agy 的上下文本身没有回退。
- 其他插件（如 `@zaimokuza/dsh-acp-adapter`）留下的旧 Antigravity ACP 会话会被只读识别（读取旧 sidecar bindings）。首次接管会弹出一次确认（shell overlay）；确认后，该会话切换到 Antigravity ACP，并可继续使用原 agy 会话，不再重复提示。没有设置项。
- agy 的 `mode`（`default` / `accept-edits` / `auto` / `plan`）有意不暴露；审批控制仍由 DSH `/permission` 预设或显式的 `dangerouslySkipPermissions` 启动参数决定。
- 从 DSH 较早轮次 fork 会被 `ACP_FORK_POINT_UNSUPPORTED` 拒绝：agy 1.6.1 的 `session/fork` 没有历史游标，会整段复制父会话，所以只支持从父会话最新状态 fork。
- `dangerouslySkipPermissions` 默认开启，agy 原生工具的权限请求会绕过 DSH `/permission` 审查；关闭后恢复 DSH 审批。DSH 工具仍经过 DSH 审批/沙箱。
- **不桥接 DSH Agent Teams**：DSH 的「开启智能体团队协作」开关只会记录 `team/mode`；插件不会把 `team_task_*`（以及 DSH 原生 `subagent` / `subagent_fork`）暴露给 agy。会话内编排请用 agy 自带的 Orchestrator 模型（planner + executor 配对）与其原生子代理；跨模型家族委派用 `dsh_subagents`（`start_subagent` 支持 `provider` / `model` / `reasoningEffort`）。

- **Reasoning 档位容错**：DSH 在 `stream()` 运行前，会用 `adapter.prepareCall()` 返回的元数据校验 Session 中保存的 `reasoningEffort`。一旦不匹配，DSH 会在 inbox claim 结算之后抛出 `UNSUPPORTED_REASONING_EFFORT`，导致用户消息被吞。`resolveModel()`（模型选择器）保持逐模型精确；`prepareCall()` 通过 `withDispatchCompatibleReasoning` 放宽调度元数据（真实档位 ∪ low/medium/high/xhigh/max/minimal/off），再由 `applySelection` 降级到当前 agy 会话实际提供的 thought level（max/minimal/off 均有映射）。旧会话接管也会按当前目录校验/降级复制的档位。没有手动「重新检查 ACP」按钮。
