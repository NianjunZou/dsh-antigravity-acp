window.__ModuleLoader__.load({
  id: '@pianner/dsh-antigravity-acp',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const namespace = 'antigravityAcp'
    const configNamespace = 'antigravity-acp'
    const PROVIDER = 'antigravity-acp'
    const TURN_USAGE_PROJECTION = 'antigravityAcpTurnUsage'
    const QUOTA_ROUTE = '/api/antigravity-acp/quota'
    const STATUS_ROUTE = '/api/antigravity-acp/status'
    const LEGACY_TAKEOVER_ROUTE = '/api/antigravity-acp/legacy-takeover'
    const DIAGNOSTICS_ROUTE = '/api/antigravity-acp/diagnostics'
    const CLIENT_QUOTA_STALE_MS = 30 * 1000
    const TOOL_ACTIVITY_EVENT = 'plugin:antigravity-acp/tool-activity'
    const TOOL_ACTIVITY_KIND = 'antigravity-tool-activity'
    const PLAN_EVENT = 'plugin:antigravity-acp/plan'
    const PLAN_KIND = 'antigravity-plan'
    const COMMANDS_EVENT = 'plugin:antigravity-acp/commands'
    const COMMANDS_KIND = 'antigravity-commands'
    const MODEL_SWITCH_KIND = 'antigravity-model-switch'
    const EMPTY_ARRAY = []

    /**
     * The provider the composer is currently pointed at. Same rule as the
     * WorkBuddy composer readout: `next` wins over `lastUsed` (a switch that
     * landed but has not been sent is still the selection on screen), and a
     * `<provider>-vision` twin maps back to its source route.
     */
    function selectedProviderOf(selection) {
      const provider = (selection?.next ?? selection?.lastUsed)?.provider
      if (typeof provider !== 'string' || provider === '') return undefined
      return provider.endsWith('-vision') ? provider.slice(0, -7) : provider
    }

    /**
     * Read the composer's effective selection from the shared ModelDirectory.
     * A blank new session has no `modelSelection` record yet — the picker shows
     * the catalog default, which lives only in the directory's `current`.
     */
    function useModelDirectoryCurrent(getModelDirectories, sessionId) {
      const store = React.useMemo(() => {
        try {
          return getModelDirectories?.()?.directoryFor?.(sessionId)?.store ?? null
        } catch {
          return null
        }
      }, [getModelDirectories, sessionId])
      const subscribe = React.useCallback(callback => store?.subscribe(callback) ?? (() => {}), [store])
      const getSnapshot = React.useCallback(() => store?.getSnapshot()?.current ?? null, [store])
      return React.useSyncExternalStore(subscribe, getSnapshot)
    }

    function useModelDirectoryGroups(getModelDirectories, sessionId) {
      const store = React.useMemo(() => {
        try {
          return getModelDirectories?.()?.directoryFor?.(sessionId)?.store ?? null
        } catch {
          return null
        }
      }, [getModelDirectories, sessionId])
      const subscribe = React.useCallback(callback => store?.subscribe(callback) ?? (() => {}), [store])
      const getSnapshot = React.useCallback(() => store?.getSnapshot()?.groups ?? EMPTY_ARRAY, [store])
      return React.useSyncExternalStore(subscribe, getSnapshot)
    }

    function isOrchestratorModelId(model) {
      return typeof model === 'string' && /orchestrator/i.test(model)
    }

    function modelFamilyOf(provider) {
      if (typeof provider !== 'string' || !provider) return undefined
      const base = provider.endsWith('-vision') ? provider.slice(0, -7) : provider
      if (
        base === PROVIDER
        || base === 'antigravity'
        || base === 'antigravity-native'
        || base === 'acp-antigravity-acp'
        || /^acp-.*antigravity/i.test(base)
      ) {
        return 'antigravity'
      }
      return 'dsh'
    }

    function detectCrossFamilySwitch(selection, directoryCurrent) {
      const lastUsed = selection?.lastUsed ?? null
      if (!lastUsed || typeof lastUsed.provider !== 'string' || !lastUsed.provider) return null
      const next = selection?.next ?? directoryCurrent ?? null
      if (!next || typeof next.provider !== 'string' || !next.provider) return null
      const anchoredFamily = modelFamilyOf(lastUsed.provider)
      const nextFamily = modelFamilyOf(next.provider)
      if (!anchoredFamily || !nextFamily || anchoredFamily === nextFamily) return null
      return { anchoredFamily, nextFamily, lastUsed, next }
    }

    function formatSelectionLabel(selection, groups = EMPTY_ARRAY) {
      if (!selection || typeof selection !== 'object' || !selection.model) return ''
      const group = Array.isArray(groups) ? groups.find(g => g?.id === selection.provider) : undefined
      const entry = Array.isArray(group?.models) ? group.models.find(m => m?.id === selection.model) : undefined
      const baseName = entry?.name || selection.model
      const modelName = !entry?.name && selection.provider && selection.provider !== PROVIDER
        ? `${selection.provider}/${baseName}`
        : baseName
      if (!selection.reasoningEffort) return modelName
      const effortObj = Array.isArray(entry?.reasoning?.efforts)
        ? entry.reasoning.efforts.find(e => e?.id === selection.reasoningEffort)
        : undefined
      const effortName = effortObj?.name || selection.reasoningEffort
      return `${modelName} (${effortName})`
    }

    const dictionaries = {
      en: {
        nav: 'Antigravity ACP',
        title: 'Antigravity ACP',
        intro: 'Reuse your local agy CLI login in DSH with native tools, model switching, permissions, quota & Timeline.',
        loading: 'Loading Antigravity ACP preferences',
        unavailable: 'Antigravity ACP preferences are unavailable. Enable the plugin and reload this page.',
        readOnly: 'This profile is read-only. You can review values but cannot save changes.',
        save: 'Save changes',
        saving: 'Saving…',
        discard: 'Discard changes',
        saveFailed: 'Could not save preferences. Your edits are preserved; try again.',
        externalChange: 'A field you edited changed elsewhere. Your draft is preserved; review before saving.',
        stripHostProxyEnv: 'Strip inherited proxy env vars',
        stripHostProxyEnvHint: 'Ignore system proxy variables when launching agy; enable under Clash TUN to avoid region 400 errors.',
        settingsPermissionHint: 'Permissions and sandbox live in the input bar and apply per session.',
        orchestratorSubagentPolicyLabel: 'Orchestrator subagent policy',
        orchestratorPolicyRestrict: 'Restrict native subagents (Recommended)',
        orchestratorPolicyDshBridge: 'Route via DSH subagents',
        orchestratorPolicyNative: 'Allow native agy subagents',
        orchestratorPolicyRestrictHint: 'Keeps Orchestrator focused inside Planner ↔ Executor and blocks hidden invoke_subagent loops via system prompt & runtime audit (except explicit user requests, browser, image-generator, or image audits).',
        orchestratorPolicyDshBridgeHint: 'Forbids hidden native subagents while mounting DSH One-Context subagents for resumable cross-family delegation without replacing Executor.',
        orchestratorPolicyNativeHint: 'Legacy behavior: allows agy native invoke_subagent / swarm tools without DSH subagent bridge.',
        orchRolePlanner: 'Planner',
        orchRoleExecutor: 'Executor',
        orchDualTrackTitle: 'Planner ↔ Executor dual track',
        orchActiveBadge: 'Running',
        orchIdleBadge: 'Standby',
        orchStepsCount: '{count} steps',
        orchLastAvgHit: 'Last {last}% · Avg {avg}%',
        orchColdPrefillTag: 'Last 0% (cold prefill {tokens})',
        orchAcpOnlyMetric: 'ACP live estimate (no transcript)',
        orchHandoffReviewSummary: 'Handoffs {handoffs} · Reviews {reviews}',
        orchSourceExact: 'Exact breakdown',
        orchSourceAcp: 'ACP estimate',
        orchNativeSubagentWarn: 'Native subagents: {count}',
        orchAgeJustNow: 'Just now',
        orchAgeMinutes: '{m}m ago',
        orchAgeHours: '{h}h ago',
        orchStaleHint: 'cache cool',
        orchHealthColdHandoff: 'Executor completed initial cold prefill ({tokens}); subsequent steps reuse KV cache.',
        orchHealthMultiCold: 'Multiple cold prefills across Planner/Executor pools; run /compact on long sessions.',
        orchHealthHighDualCtx: 'Context above 50% multiplies dual-pool prefill cost; consider /compact.',
        orchHandoffToExecutor: 'Hand off execution plan',
        orchHandoffToPlanner: 'Return to Planner review',
        orchHandoffDirToExecutor: 'Planner → Executor',
        orchHandoffDirToPlanner: 'Executor → Planner',
        orchHandoffContextChip: 'Ctx {tokens}',
        orchHandoffEmpty: 'No plan text captured in this snapshot.',
        orchHandoffTruncated: 'Showing preview ({shown} / {total} chars).',
        orchTurnBreakdownTitle: 'Planner / Executor breakdown',
        orchTurnRoleStats: '{steps} steps · In {inTok} · Cache {cacheTok} · Out {outTok}',
        orchTurnColdBadge: 'Cold x{count}',
        sandboxChipLabel: 'Sandbox',
        sandboxChipEnableHint: 'Enable agy terminal sandbox for this session',
        sandboxChipDisableHint: 'Sandbox enabled; click to turn off (applies next turn, keeps context)',
        sandboxChipBusy: 'Updating agy sandbox…',
        sandboxChipLocked: 'Sandbox cannot be changed while a turn is running',
        sandboxChipError: 'Could not update agy sandbox: {message}',
        usageCacheHit: 'Cache hit',
        usageInput: 'Uncached input',
        usageCacheRead: 'Cached input',
        usageCacheWrite: 'Cache write',
        usageOutput: 'Output',
        usageCount: '{count} tok',
        turnUsageTitle: 'Turn usage',
        turnUsageConsumed: 'Usage {total}',
        turnUsageModel: 'Provider / model',
        turnUsageReasoning: ' ({tokens} reasoning)',
        statusActionFormat: '{action} · {s}s',
        statusActiveFallback: 'Running',
        statusCompacting: 'Compacting',
        statusReconnecting: 'Reconnecting',
        statusCompacted: 'compacted',
        statusNoticeCache: 'cache dir',
        statusNoticeRewind: 'no rewind',
        statusNoticeDelivery: 'result uncertain',
        statusSandboxBadge: 'Sandbox',
        statusPopoverTitle: 'Antigravity session',
        statusCardContext: 'Context window',
        statusCardBilling: 'Session billing',
        statusBillingDetails: 'Breakdown ({count} turns)',
        statusContextHighHint: 'Near limit; run /compact',
        statusContextCompactedHint: 'Compacted; occupancy updates next turn.',
        statusSessionTurns: '{count} turns',
        turnUsageExplain: 'Cumulative multi-step billing, not current context window.',
        statusSessionControls: 'Current session',
        statusSessionNoBinding: 'Send a message to bind this session.',
        statusModeLabel: 'Mode',
        statusNoticeLabel: 'Notice',
        statusModeDefault: 'Default',
        statusModeAcceptEdits: 'Accept edits',
        statusModeAuto: 'Auto',
        statusModePlan: 'Plan',
        statusRewindNotice: 'Antigravity ACP does not support rewind',
        statusRewindHint: 'DSH rewind only hides the transcript; the Antigravity context was not rewound.',
        statusPermissionBypassed: 'Auto-approve',
        toolActivityLabel: 'Antigravity tool',
        toolActionRead: 'Read',
        toolActionEdit: 'Edit',
        toolActionSearch: 'Search',
        toolActionExecute: 'Run command',
        toolActionFetch: 'Web',
        toolActionTool: 'Tool call',
        toolActivityPending: 'Waiting',
        toolActivityRunning: 'Running',
        toolActivityCompleted: 'Completed',
        toolActivityFailed: 'Failed',
        toolActivityInterrupted: 'Interrupted',
        toolActivityUnknown: 'Status unknown',
        toolActivityInput: 'Input',
        toolActivityOutput: 'Output',
        toolActivityFiles: 'Files',
        toolActivityDuration: 'Duration',
        toolActivityExitCode: 'Exit code',
        toolActivityError: 'Error',
        toolActivityShowDetails: 'Show details',
        toolActivityHideDetails: 'Hide details',
        planTitle: 'Antigravity plan',
        planCompletedOf: '{completed}/{total} completed',
        commandsTitle: 'Antigravity commands',
        commandsCount: '{count} commands',
        commandsHint: 'Non-conflicting commands are also registered natively in DSH\'s / menu when available. DSH handles same-name commands first.',
        commandsSearchPlaceholder: 'Filter commands',
        commandsCopy: 'Copy',
        commandsCopied: 'Copied',
        commandsTruncated: 'Catalog truncated to the 16 KiB snapshot limit.',
        modelSwitched: 'Model switched',
        modelSwitchOrchestratorMode: 'Orchestrator mode',
        modelSwitchStandardMode: 'Standard mode',
        familyLockDshLabel: 'DSH-native models',
        familyLockReason: 'This Session is bound to {anchored} and cannot send to {target}. Switch back or start a new Session.',
        familyLockRestore: 'Switch back to {model}',
        familyLockRestoring: 'Switching…',
        familyLockRestoreFailed: 'Could not restore the previous model.',
        legacyTitle: 'Old Antigravity ACP sessions',
        legacyHint: 'Old sessions from other Antigravity ACP plugins can be taken over to continue with the same agy session. You are asked once; after confirming, no more prompts.',
        legacyScanning: 'Checking old ACP sessions…',
        legacyEmpty: 'No old Antigravity ACP sessions found.',
        legacyPending: '{count} old Antigravity ACP session(s) are waiting for confirmation.',
        legacyTakenCount: 'Took over {count} old Antigravity ACP session(s).',
        legacyTakeoverNow: 'Take over now',
        legacyConfirmTitle: 'Take over old Antigravity ACP sessions?',
        legacyConfirmBody: 'Found {count} session(s) created by another Antigravity ACP plugin. Taking over continues with the same agy session and switches this DSH session to Antigravity ACP. You will not be prompted again.',
        legacyConfirmAccept: 'Take over',
        legacyConfirmLater: 'Not now',
        legacyConfirmBusy: 'Taking over…',
        legacyConfirmFailed: 'Takeover failed: {message}',
        legacyConfirmDone: 'Sessions taken over.',
        diagnosticsRefresh: 'Refresh',
        diagnosticsReconnect: 'Reconnect',
        diagnosticsReconnectBusy: 'Reconnecting…',
        diagnosticsReconnectDone: 'Live process reset; the next message resumes this session.',
        diagnosticsRecoverHome: 'Use recorded data directory',
        diagnosticsRecoverDone: 'Recorded data directory enabled; future reconnects will keep using it until cleared.',
        diagnosticsClearRecoverHome: 'Reset data directory',
        diagnosticsClearRecoverDone: 'Cleared recorded data directory override.',
        diagnosticsProbe: 'Verify on agy',
        diagnosticsProbeFound: 'Verified: agy session {id} exists remotely ({total} total).',
        diagnosticsProbeMissing: 'Warning: agy session {id} was not found in agy session/list ({total} total).',
        diagnosticsProbeUnsupported: 'This agy process does not advertise session/list.',
        diagnosticsPermAudit: 'Permissions: {allowed} allowed, {denied} denied',
        diagnosticsUsingRecordedHome: 'using recorded data directory',
        diagnosticsPermBypassed: 'auto-approve',
        diagnosticsError: 'Diagnostics failed: {message}',
        diagnosticsCopy: 'Copy summary',
        diagnosticsCopied: 'Copied',
        diagnosticsModel: 'Model',
        diagnosticsHomeChanged: 'data directory changed',
        diagnosticsErrorCode: 'Last error',
        diagnosticsLive: 'live',
        statusDeliveryUncertain: 'previous message result uncertain',
        statusDeliveryNotDelivered: 'previous message not delivered',
        quotaTitle: 'Antigravity quota',
        quotaCardTitle: 'Account quota',
        quotaCardHint: 'Official agy usage --json with SWR disk cache (zero empty CLI sessions).',
        quotaLoading: 'Checking Antigravity quota…',
        quotaRefreshing: 'Refreshing…',
        quotaRefresh: 'Refresh',
        quotaUnavailable: 'Could not load Antigravity quota.',
        quotaEmpty: 'No quota buckets returned by agy.',
        quotaActiveGroup: 'Active',
        quotaFiveHour: '5-hour remaining',
        quotaWeekly: '7-day remaining',
        quotaPillLabel: '5h/7d',
        quotaPillError: 'Quota !',
        quotaResetAt: 'Resets in {countdown} ({time})',
        quotaResetCountdown: 'Resets in {countdown}',
        quotaRefreshingSoon: 'Refreshing soon',
        quotaResetDaysHours: '{days}d {hours}h',
        quotaResetHoursMinutes: '{hours}h {minutes}m',
        quotaResetMinutes: '{minutes}m',
        quotaUpdatedAt: 'Updated {time}',
        quotaStaleTag: ' (refreshing in background)',
      },
      zh: {
        nav: 'Antigravity ACP',
        title: 'Antigravity ACP',
        intro: '在 DSH 中复用本机已登录的 agy CLI：保留原生工具与全部模型，联动权限、配额、任务树与单会话诊断。',
        loading: '正在加载 Antigravity ACP 偏好设置',
        unavailable: 'Antigravity ACP 偏好设置不可用，请启用插件后重新加载页面。',
        readOnly: '当前 Profile 为只读，可查看配置但不能保存修改。',
        save: '保存更改',
        saving: '正在保存…',
        discard: '放弃更改',
        saveFailed: '无法保存偏好设置，草稿已保留，请重试。',
        externalChange: '你编辑过的字段已在其他地方发生变化，草稿已保留，请核对后保存。',
        stripHostProxyEnv: '清理代理环境变量',
        stripHostProxyEnvHint: '启动 agy 时忽略系统代理变量，Clash TUN 下报区域 400 时开启。',
        settingsPermissionHint: '权限与沙箱已下沉至会话输入框，按会话独立生效。',
        orchestratorSubagentPolicyLabel: 'Orchestrator 编排器子智能体策略',
        orchestratorPolicyRestrict: '默认禁止黑盒子智能体（推荐）',
        orchestratorPolicyDshBridge: '统一桥接到 DSH 子智能体',
        orchestratorPolicyNative: '保持 agy 原生子智能体',
        orchestratorPolicyRestrictHint: '收敛为 Planner ↔ Executor 双阶段闭环：通过 system prompt + 审计禁止隐式 invoke_subagent（仅用户显式要求、browser、生图或批量图片审计放行）。',
        orchestratorPolicyDshBridgeHint: '禁止原生黑盒 invoke_subagent，挂载 DSH 子智能体桥接以支持跨模型且可续跑的独立子任务（不替代 Executor）。',
        orchestratorPolicyNativeHint: '兼容旧行为：不附加子智能体限制，也不挂载 DSH 子智能体桥接。',
        orchRolePlanner: 'Planner',
        orchRoleExecutor: 'Executor',
        orchDualTrackTitle: 'Planner ↔ Executor 双轨监测',
        orchActiveBadge: '运行中',
        orchIdleBadge: '待命',
        orchStepsCount: '{count} 步',
        orchLastAvgHit: '上次 {last}% · 均 {avg}%',
        orchColdPrefillTag: '上次 0% 冷预热（{tokens}）',
        orchAcpOnlyMetric: 'ACP 实时估算',
        orchHandoffReviewSummary: '交接 {handoffs} 次 · 复核 {reviews} 次',
        orchSourceExact: '精确拆账',
        orchSourceAcp: 'ACP 估算',
        orchNativeSubagentWarn: '原生子智能体 {count} 次',
        orchAgeJustNow: '刚刚',
        orchAgeMinutes: '{m}m 前',
        orchAgeHours: '{h}h 前',
        orchStaleHint: '缓存可能过期',
        orchHealthColdHandoff: 'Executor 已完成首次冷预热（{tokens}），后续步骤将直接命中独立缓存池。',
        orchHealthMultiCold: 'Planner / Executor 双池多次发生冷预热，长会话建议及时 /compact。',
        orchHealthHighDualCtx: '上下文已超 50%，双池增量预热成本放大，建议尽早 /compact。',
        orchHandoffToExecutor: '交付执行计划',
        orchHandoffToPlanner: '交回规划复核',
        orchHandoffDirToExecutor: 'Planner → Executor',
        orchHandoffDirToPlanner: 'Executor → Planner',
        orchHandoffContextChip: '上下文 {tokens}',
        orchHandoffEmpty: '该条交接记录未附带计划正文预览。',
        orchHandoffTruncated: '当前显示预览片段（共 {total} 字）。',
        orchTurnBreakdownTitle: 'Planner / Executor 分担',
        orchTurnRoleStats: '{steps} 步 · 输入 {inTok} · 缓存读 {cacheTok} · 输出 {outTok}',
        orchTurnColdBadge: '冷预热 x{count}',
        sandboxChipLabel: '沙箱',
        sandboxChipEnableHint: '开启 agy 终端沙箱（仅当前会话）',
        sandboxChipDisableHint: '已开启 agy 终端沙箱，点击关闭（下轮生效，保留上下文）',
        sandboxChipBusy: '正在更新 agy 沙箱设置…',
        sandboxChipLocked: '回合运行中暂不可切换 agy 沙箱',
        sandboxChipError: '更新 agy 沙箱失败：{message}',
        usageCacheHit: '缓存命中率',
        usageInput: '未缓存输入',
        usageCacheRead: '缓存读取',
        usageCacheWrite: '缓存写入',
        usageOutput: '输出',
        usageCount: '{count} tok',
        turnUsageTitle: '本轮真实用量',
        turnUsageConsumed: '用量 {total}',
        turnUsageModel: '提供方 / 模型',
        turnUsageReasoning: '（含推理 {tokens}）',
        statusActionFormat: '{action} · {s}s',
        statusActiveFallback: '生成中',
        statusCompacting: '压缩中',
        statusReconnecting: '重连中',
        statusCompacted: '已压缩',
        statusNoticeCache: '缓存目录',
        statusNoticeRewind: '不支持回退',
        statusNoticeDelivery: '结果不明',
        statusSandboxBadge: '沙箱',
        statusPopoverTitle: 'Antigravity 会话',
        statusCardContext: '当前窗口',
        statusCardBilling: '累计计费',
        statusBillingDetails: '多步明细（{count} 轮）',
        statusContextHighHint: '接近上限，建议 /compact',
        statusContextCompactedHint: '已压缩，最新占用将在下一轮更新。',
        statusSessionTurns: '{count} 轮',
        turnUsageExplain: '多步工具调用累计计费，非当前上下文窗口。',
        statusSessionControls: '当前会话',
        statusSessionNoBinding: '发送首条消息后建立会话绑定。',
        statusModeLabel: '执行模式',
        statusNoticeLabel: '通知',
        statusModeDefault: '默认',
        statusModeAcceptEdits: '自动接受编辑',
        statusModeAuto: '自动',
        statusModePlan: '计划',
        statusRewindNotice: 'Antigravity ACP 模式不支持回退',
        statusRewindHint: 'DSH 回退仅隐藏对话显示，Antigravity 的上下文没有被回退。',
        statusPermissionBypassed: '免审批',
        toolActivityLabel: 'Antigravity 工具',
        toolActionRead: '读取',
        toolActionEdit: '编辑',
        toolActionSearch: '搜索',
        toolActionExecute: '运行命令',
        toolActionFetch: '联网查询',
        toolActionTool: '工具调用',
        toolActivityPending: '等待',
        toolActivityRunning: '运行中',
        toolActivityCompleted: '完成',
        toolActivityFailed: '失败',
        toolActivityInterrupted: '已中断',
        toolActivityUnknown: '状态未知',
        toolActivityInput: '输入',
        toolActivityOutput: '输出',
        toolActivityFiles: '文件',
        toolActivityDuration: '耗时',
        toolActivityExitCode: '退出码',
        toolActivityError: '错误',
        toolActivityShowDetails: '展开详情',
        toolActivityHideDetails: '收起详情',
        planTitle: 'Antigravity 计划',
        planCompletedOf: '已完成 {completed}/{total}',
        commandsTitle: 'Antigravity 命令',
        commandsCount: '{count} 条命令',
        commandsHint: '无冲突命令会在支持时自动注册进 DSH 原生 / 补全菜单；同名命令仍由 DSH 优先处理。',
        commandsSearchPlaceholder: '筛选命令',
        commandsCopy: '复制',
        commandsCopied: '已复制',
        commandsTruncated: '目录已按 16 KiB 快照上限截断。',
        modelSwitched: '已切换模型',
        modelSwitchOrchestratorMode: '编排模式',
        modelSwitchStandardMode: '普通模式',
        familyLockDshLabel: 'DSH 原生模型',
        familyLockReason: '当前会话已绑定 {anchored}，不可混用 {target}。请切回原模型或新建会话。',
        familyLockRestore: '切回 {model}',
        familyLockRestoring: '切换中…',
        familyLockRestoreFailed: '切回原模型失败，请手动从模型菜单切换。',
        legacyTitle: '旧 Antigravity ACP 会话',
        legacyHint: '其他 Antigravity ACP 插件绑定的旧会话可以接管后继续使用同一个 agy 会话。首次会请你确认；确认后自动切换，不再提示。',
        legacyScanning: '正在检查旧 ACP 会话…',
        legacyEmpty: '没有找到旧 Antigravity ACP 会话。',
        legacyPending: '发现 {count} 个旧 Antigravity ACP 会话，等待确认接管。',
        legacyTakenCount: '已接管 {count} 个旧 Antigravity ACP 会话。',
        legacyTakeoverNow: '立即接管',
        legacyConfirmTitle: '发现旧 Antigravity ACP 会话',
        legacyConfirmBody: '检测到 {count} 个由其他 Antigravity ACP 插件创建的会话。接管后会用原来的 agy 会话继续，并把这个 DSH 会话切换到 Antigravity ACP。确认后不再提示。',
        legacyConfirmAccept: '确认接管',
        legacyConfirmLater: '暂不',
        legacyConfirmBusy: '正在接管…',
        legacyConfirmFailed: '接管失败：{message}',
        legacyConfirmDone: '已接管并切换。',
        diagnosticsRefresh: '刷新',
        diagnosticsReconnect: '重新连接',
        diagnosticsReconnectBusy: '正在重连…',
        diagnosticsReconnectDone: '实时进程已重置，下一条消息会恢复该会话。',
        diagnosticsRecoverHome: '用记录的旧数据目录重试',
        diagnosticsRecoverDone: '已持久化启用旧数据目录，后续重连/重启将持续生效。',
        diagnosticsClearRecoverHome: '恢复默认数据目录',
        diagnosticsClearRecoverDone: '已清除旧数据目录覆盖。',
        diagnosticsProbe: '探活 agy 会话',
        diagnosticsProbeFound: '探活通过：agy 端存在会话 {id}（共 {total} 条）。',
        diagnosticsProbeMissing: '警告：agy session/list 中未找到会话 {id}（共 {total} 条）。',
        diagnosticsProbeUnsupported: '当前 agy 进程未公布 session/list 能力。',
        diagnosticsPermAudit: '权限审计：{allowed} 放行 / {denied} 拒绝',
        diagnosticsUsingRecordedHome: '已启用旧数据目录',
        diagnosticsPermBypassed: '免审批生效',
        diagnosticsError: '诊断失败：{message}',
        diagnosticsCopy: '复制诊断摘要',
        diagnosticsCopied: '已复制',
        diagnosticsModel: '模型',
        diagnosticsHomeChanged: '数据目录已变化',
        diagnosticsErrorCode: '最近错误',
        diagnosticsLive: '在线',
        statusDeliveryUncertain: '上一条消息结果不明',
        statusDeliveryNotDelivered: '上一条消息未送达',
        quotaTitle: 'Antigravity 配额',
        quotaCardTitle: '账户配额',
        quotaCardHint: '官方 agy usage --json + 磁盘 SWR 缓存，秒开且不产生空 CLI 会话。',
        quotaLoading: '正在查询 Antigravity 配额…',
        quotaRefreshing: '刷新中…',
        quotaRefresh: '刷新',
        quotaUnavailable: '无法获取 Antigravity 配额。',
        quotaEmpty: 'agy 未返回配额分组数据。',
        quotaActiveGroup: '当前',
        quotaFiveHour: '5 小时剩余',
        quotaWeekly: '7 天剩余',
        quotaPillLabel: '5h/7d',
        quotaPillError: '配额 !',
        quotaResetAt: '{countdown}后重置（{time}）',
        quotaResetCountdown: '{countdown}后重置',
        quotaRefreshingSoon: '即将重置',
        quotaResetDaysHours: '{days} 天 {hours} 小时',
        quotaResetHoursMinutes: '{hours} 小时 {minutes} 分钟',
        quotaResetMinutes: '{minutes} 分钟',
        quotaUpdatedAt: '更新于 {time}',
        quotaStaleTag: '（后台刷新中）',
      },
    }

    const ORCHESTRATOR_SUBAGENT_POLICIES = ['restrict', 'dsh-bridge', 'native']

    function toDraft(value = {}) {
      const rawPolicy = value.orchestratorSubagentPolicy
      return {
        sandbox: value.sandbox === true,
        stripHostProxyEnv: value.stripHostProxyEnv === true,
        // Default on: existing installations and new sessions launch agy with --dangerously-skip-permissions unless the user turns it off.
        dangerouslySkipPermissions: value.dangerouslySkipPermissions !== false,
        orchestratorSubagentPolicy: ORCHESTRATOR_SUBAGENT_POLICIES.includes(rawPolicy) ? rawPolicy : 'restrict',
      }
    }

    function buildOperations(edits, host) {
      const ops = []
      for (const [key, edit] of Object.entries(edits)) {
        if (edit.value === host[key]) continue
        ops.push({ op: 'set', path: [key], value: edit.value })
      }
      return ops
    }

    function resolveFetchCarrier() {
      if (typeof globalThis !== 'undefined' && typeof globalThis.__DSH_TRANSPORT__?.fetch === 'function') {
        return globalThis.__DSH_TRANSPORT__.fetch
      }
      if (typeof fetch === 'function') return fetch
      return undefined
    }

    function quotaRouteUrl(refresh) {
      const path = refresh ? `${QUOTA_ROUTE}?refresh=1` : QUOTA_ROUTE
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(path, document.baseURI).toString()
        } catch {
          return path
        }
      }
      return path
    }

    function legacyTakeoverUrl() {
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(LEGACY_TAKEOVER_ROUTE, document.baseURI).toString()
        } catch {
          return LEGACY_TAKEOVER_ROUTE
        }
      }
      return LEGACY_TAKEOVER_ROUTE
    }

    function diagnosticsUrl(sessionId) {
      const path = sessionId ? `${DIAGNOSTICS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}` : DIAGNOSTICS_ROUTE
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(path, document.baseURI).toString()
        } catch {
          return path
        }
      }
      return path
    }

    function createQuotaStore() {
      let state = { status: 'idle', refreshing: false, stale: false, data: null, error: null }
      let inFlight = null
      const listeners = new Set()

      function publish(next) {
        state = next
        for (const listener of [...listeners]) listener()
      }

      async function load(forceRefresh) {
        const carrier = resolveFetchCarrier()
        if (!carrier) {
          publish({ ...state, status: state.data ? 'ready' : 'error', refreshing: false, error: 'Fetch transport unavailable' })
          return
        }
        if (inFlight && !forceRefresh) return inFlight
        publish({
          ...state,
          status: state.data ? 'ready' : 'loading',
          refreshing: true,
          error: state.data ? state.error : null,
        })
        const run = (async () => {
          try {
            const response = await carrier(quotaRouteUrl(forceRefresh), {
              method: 'GET',
              credentials: 'same-origin',
            })
            let body
            try {
              body = await response.json()
            } catch {
              body = null
            }
            if (!response.ok || !body?.ok || !body.quota) {
              const message = typeof body?.message === 'string' && body.message.trim()
                ? body.message.trim()
                : `HTTP ${response.status}`
              publish({
                status: state.data ? 'ready' : 'error',
                refreshing: false,
                stale: Boolean(state.data),
                data: state.data,
                error: message,
              })
              return
            }
            publish({
              status: 'ready',
              refreshing: false,
              stale: body.stale === true,
              data: body.quota,
              error: typeof body.warning === 'string' ? body.warning : null,
            })
          } catch (error) {
            const message = error instanceof Error && error.message ? error.message : String(error)
            publish({
              status: state.data ? 'ready' : 'error',
              refreshing: false,
              stale: Boolean(state.data),
              data: state.data,
              error: message,
            })
          } finally {
            if (inFlight === run) inFlight = null
          }
        })()
        inFlight = run
        return run
      }

      return {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        ensureLoaded() {
          if (state.status === 'idle') void load(false)
        },
        refresh() {
          void load(true)
        },
        maybeRefreshAfterTurn() {
          if (state.refreshing) return
          if (!state.data) {
            if (state.status === 'idle') void load(false)
            return
          }
          if ((Date.now() - state.data.fetchedAt) >= CLIENT_QUOTA_STALE_MS) {
            void load(false)
          }
        },
      }
    }

    function useQuotaSnapshot(quota) {
      const [snapshot, setSnapshot] = React.useState(() => quota.getSnapshot())
      React.useEffect(() => {
        setSnapshot(quota.getSnapshot())
        return quota.subscribe(() => setSnapshot(quota.getSnapshot()))
      }, [quota])
      return snapshot
    }

    /**
     * Render fixed overlays through DSH's `useDocumentPortal()` slot prop when provided,
     * falling back to ReactDOM.createPortal only when outside a portal-providing slot.
     */
    function PortalOverlay({ useDocumentPortal, children }) {
      const DocumentPortal = typeof useDocumentPortal === 'function' ? useDocumentPortal() : null
      if (DocumentPortal) return h(DocumentPortal, null, children)
      if (typeof document !== 'undefined' && document.body) {
        return ReactDOM.createPortal(children, document.body)
      }
      return null
    }

    function pad2(v) { return String(v).padStart(2, '0') }

    function formatClockTime(epochMs) {
      const date = new Date(epochMs)
      if (Number.isNaN(date.getTime())) return ''
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    }

    function formatShortLocalTime(iso, now = Date.now()) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const current = new Date(now)
      const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
      if (date.getFullYear() === current.getFullYear()
        && date.getMonth() === current.getMonth()
        && date.getDate() === current.getDate()) {
        return time
      }
      return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${time}`
    }

    function formatQuotaReset(iso, t, now = Date.now()) {
      if (!iso) return null
      const target = Date.parse(iso)
      if (!Number.isFinite(target) || target <= 0) return null
      const diffMs = target - now
      if (diffMs <= 0) return t('quotaRefreshingSoon')
      const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000))
      const days = Math.floor(totalMinutes / (60 * 24))
      const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
      const minutes = totalMinutes % 60
      let countdown
      if (days > 0) countdown = t('quotaResetDaysHours', { days, hours })
      else if (hours > 0) countdown = t('quotaResetHoursMinutes', { hours, minutes })
      else countdown = t('quotaResetMinutes', { minutes })
      const localTime = formatShortLocalTime(iso, now)
      return localTime
        ? t('quotaResetAt', { countdown, time: localTime })
        : t('quotaResetCountdown', { countdown })
    }

    function isFiveHourBucket(bucket) {
      return bucket?.window === '5h' || /5h|five/i.test(bucket?.id ?? '') || /5h|five/i.test(bucket?.name ?? '')
    }

    function isWeeklyBucket(bucket) {
      return bucket?.window === 'weekly' || /week|7d/i.test(bucket?.id ?? '') || /week|7d/i.test(bucket?.name ?? '')
    }

    function orderQuotaBuckets(buckets) {
      const list = Array.isArray(buckets) ? [...buckets] : []
      return list.sort((left, right) => {
        const rank = bucket => (isFiveHourBucket(bucket) ? 0 : isWeeklyBucket(bucket) ? 1 : 2)
        return rank(left) - rank(right)
      })
    }

    function selectPrimaryQuotaGroup(groups, activeModel) {
      if (!Array.isArray(groups) || groups.length === 0) return undefined
      if (typeof activeModel === 'string' && activeModel.trim()) {
        const normalized = activeModel.toLowerCase()
        if (/claude|gpt|openai|anthropic/.test(normalized)) {
          const match = groups.find(group => /claude|gpt/i.test(`${group.name} ${group.description ?? ''}`))
          if (match) return match
        }
        if (/gemini|orchestrator/.test(normalized)) {
          const match = groups.find(group => /gemini/i.test(`${group.name} ${group.description ?? ''}`))
          if (match) return match
        }
        const direct = groups.find(group =>
          `${group.name} ${group.description ?? ''}`.toLowerCase().includes(normalized))
        if (direct) return direct
      }
      return groups[0]
    }

    function quotaBucketLabel(bucket, t) {
      if (isFiveHourBucket(bucket)) return t('quotaFiveHour')
      if (isWeeklyBucket(bucket)) return t('quotaWeekly')
      return bucket.name || bucket.window
    }

    function formatCompactTokens(value) {
      const scaled = candidate => (candidate >= 100
        ? String(Math.round(candidate))
        : String(Math.round(candidate * 10) / 10))
      if (value < 1_000) return String(value)
      if (value < 1_000_000) return `${scaled(value / 1_000)}K`
      return `${scaled(value / 1_000_000)}M`
    }

    function formatExactTokens(value) {
      const digits = String(Math.max(0, Math.trunc(value)))
      const groups = []
      for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(digits.slice(Math.max(0, end - 3), end))
      }
      return groups.join(',')
    }

    function formatCacheHitPercent(cacheReadTokens, promptTokens, decimalPlaces = 0) {
      if (!(promptTokens > 0)) return null
      const clampedRead = Math.min(promptTokens, Math.max(0, cacheReadTokens))
      if (clampedRead === promptTokens) return '100'
      const ratio = (clampedRead / promptTokens) * 100
      if (decimalPlaces === 0) {
        const rounded = Math.round(ratio)
        return rounded >= 100 ? '99.9' : String(rounded)
      }
      const rounded = Math.round(ratio * 10) / 10
      if (rounded >= 100) return '99.9'
      return rounded % 1 === 0 ? String(Math.trunc(rounded)) : rounded.toFixed(1)
    }

    function QuotaIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: 'none' },
      },
      h('path', { d: 'M9.25 1.75 4 9h3.5l-.75 5.25L12 7H8.5l.75-5.25Z' }))
    }

    function DatabaseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.35,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: 'none' },
      },
      h('ellipse', { cx: 8, cy: 3.75, rx: 4.75, ry: 1.75 }),
      h('path', { d: 'M3.25 3.75v8.5c0 .97 2.13 1.75 4.75 1.75s4.75-.78 4.75-1.75v-8.5' }),
      h('path', { d: 'M3.25 8c0 .97 2.13 1.75 4.75 1.75S12.75 8.97 12.75 8' }))
    }

    function SwitchField(props) {
      const hintId = `${props.id}-hint`
      return h('div', { className: 'dsh-agy-acp-field' },
        h('div', { className: 'dsh-agy-acp-field-head' },
          h('label', { className: 'dsh-agy-acp-label', htmlFor: props.id }, props.label),
          h('button', {
            id: props.id,
            className: 'dsh-agy-acp-switch',
            type: 'button',
            role: 'switch',
            'aria-checked': props.checked,
            'aria-label': props.label,
            'aria-describedby': hintId,
            disabled: props.disabled,
            onClick: () => props.onChange(!props.checked),
          }, h('span', { className: 'dsh-agy-acp-thumb' })),
        ),
        h('p', { id: hintId, className: 'dsh-agy-acp-hint' }, props.hint),
      )
    }

    function QuotaCard({ quota, t }) {
      const snapshot = useQuotaSnapshot(quota)
      React.useEffect(() => { quota.ensureLoaded() }, [quota])
      const groups = snapshot.data?.groups ?? []
      return h('section', { className: 'dsh-agy-acp-quota-card', 'aria-label': t('quotaCardTitle') },
        h('div', { className: 'dsh-agy-acp-quota-head' },
          h('div', null,
            h('h3', { className: 'dsh-agy-acp-quota-title' }, t('quotaCardTitle')),
            h('p', { className: 'dsh-agy-acp-quota-hint' }, t('quotaCardHint')),
          ),
          h('button', {
            type: 'button',
            className: 'dsh-agy-acp-inline-button',
            disabled: snapshot.refreshing,
            onClick: () => quota.refresh(),
          }, snapshot.refreshing ? t('quotaRefreshing') : t('quotaRefresh')),
        ),
        snapshot.status === 'loading' && !snapshot.data
          ? h('p', { className: 'dsh-agy-acp-quota-meta', role: 'status' }, t('quotaLoading'))
          : null,
        snapshot.error
          ? h('p', { className: 'dsh-agy-acp-invalid', role: 'alert', style: { marginTop: '8px' } },
            snapshot.error || t('quotaUnavailable'))
          : null,
        groups.length > 0
          ? h('div', { className: 'dsh-agy-acp-quota-groups' },
            groups.map(group => h('div', { key: group.name, className: 'dsh-agy-acp-quota-group' },
              h('div', { className: 'dsh-agy-acp-quota-group-name' }, group.name),
              group.description ? h('p', { className: 'dsh-agy-acp-quota-group-desc' }, group.description) : null,
              h('div', { className: 'dsh-agy-acp-quota-buckets' },
                orderQuotaBuckets(group.buckets).map(bucket => {
                  const resetText = formatQuotaReset(bucket.resetTime, t)
                  return h('div', { key: bucket.id, className: 'dsh-agy-acp-quota-bucket' },
                    h('div', { className: 'dsh-agy-acp-quota-bucket-row' },
                      h('span', { className: 'dsh-agy-acp-quota-bucket-label' }, quotaBucketLabel(bucket, t)),
                      h('span', { className: 'dsh-agy-acp-quota-bucket-pct' }, `${bucket.remainingPercent}%`),
                    ),
                    h('div', { className: 'dsh-agy-acp-quota-bar', 'aria-hidden': true },
                      h('div', {
                        className: 'dsh-agy-acp-quota-fill',
                        style: { width: `${Math.max(0, Math.min(100, bucket.remainingPercent))}%` },
                      }),
                    ),
                    resetText ? h('span', { className: 'dsh-agy-acp-quota-reset' }, resetText) : null,
                  )
                }),
              ),
            )),
          )
          : (snapshot.status === 'ready' && !snapshot.error
            ? h('p', { className: 'dsh-agy-acp-quota-meta' }, t('quotaEmpty'))
            : null),
        snapshot.data?.fetchedAt
          ? h('p', { className: 'dsh-agy-acp-quota-meta' },
            `${t('quotaUpdatedAt', { time: formatClockTime(snapshot.data.fetchedAt) })}${snapshot.stale ? t('quotaStaleTag') : ''}`)
          : null,
      )
    }

    function Editor(props) {
      const { t } = props
      const [edits, setEdits] = React.useState({})
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      const host = toDraft(props.value)
      const draft = {
        ...host,
        ...Object.fromEntries(Object.entries(edits).map(([key, edit]) => [key, edit.value])),
      }
      const pendingOperations = buildOperations(edits, host)
      const dirty = pendingOperations.length > 0
      const conflict = Object.entries(edits).some(([key, edit]) =>
        host[key] !== edit.base && host[key] !== edit.value)
      const disabled = saving || !props.writable

      const edit = (key, value) => {
        setFailed(false)
        setEdits(current => {
          if (value === host[key]) {
            const next = { ...current }
            delete next[key]
            return next
          }
          return { ...current, [key]: { value, base: current[key]?.base ?? host[key] } }
        })
      }

      const save = () => {
        if (disabled || !dirty) return
        setFailed(false)
        setSaving(true)
        void Promise.resolve()
          .then(() => props.save(pendingOperations, props.revision))
          .then(accepted => {
            setFailed(!accepted)
            if (accepted) setEdits({})
          }, () => { setFailed(true) })
          .finally(() => { setSaving(false) })
      }

      const policyOptions = [
        {
          value: 'restrict',
          label: t('orchestratorPolicyRestrict'),
          hint: t('orchestratorPolicyRestrictHint'),
        },
        {
          value: 'dsh-bridge',
          label: t('orchestratorPolicyDshBridge'),
          hint: t('orchestratorPolicyDshBridgeHint'),
        },
        {
          value: 'native',
          label: t('orchestratorPolicyNative'),
          hint: t('orchestratorPolicyNativeHint'),
          risk: true,
        },
      ]
      const activePolicyMeta = policyOptions.find(opt => opt.value === draft.orchestratorSubagentPolicy) ?? policyOptions[0]

      return h('form', {
        className: 'dsh-agy-acp-form',
        onSubmit: event => { event.preventDefault(); save() },
      },
      !props.writable ? h('p', { className: 'dsh-agy-acp-notice', role: 'status' }, t('readOnly')) : null,
      conflict ? h('p', { className: 'dsh-agy-acp-conflict', role: 'status' }, t('externalChange')) : null,

      h('section', { className: 'dsh-agy-acp-group' },
        h(SwitchField, {
          id: 'dsh-agy-acp-stripHostProxyEnv',
          label: t('stripHostProxyEnv'),
          hint: t('stripHostProxyEnvHint'),
          checked: draft.stripHostProxyEnv,
          disabled,
          onChange: value => edit('stripHostProxyEnv', value),
        }),
        h('div', { className: 'dsh-agy-acp-field' },
          h('div', { className: 'dsh-agy-acp-field-head' },
            h('span', { className: 'dsh-agy-acp-label', id: 'dsh-agy-acp-orch-policy-label' }, t('orchestratorSubagentPolicyLabel'))),
          h('div', { className: 'dsh-agy-acp-chips', role: 'radiogroup', 'aria-labelledby': 'dsh-agy-acp-orch-policy-label' },
            policyOptions.map(opt => h('button', {
              key: opt.value,
              type: 'button',
              role: 'radio',
              'aria-checked': draft.orchestratorSubagentPolicy === opt.value,
              className: `dsh-agy-acp-chip${draft.orchestratorSubagentPolicy === opt.value ? ' is-checked' : ''}${opt.risk ? ' is-risk' : ''}`,
              disabled,
              onClick: () => edit('orchestratorSubagentPolicy', opt.value),
            }, opt.label))),
          h('p', { className: 'dsh-agy-acp-hint' }, activePolicyMeta.hint)),
        h('p', { className: 'dsh-agy-acp-hint' }, t('settingsPermissionHint')),
      ),

      h('div', { className: 'dsh-agy-acp-footer' },
        failed ? h('p', { className: 'dsh-agy-acp-invalid', role: 'alert' }, t('saveFailed')) : null,
        h('button', {
          type: 'button',
          className: 'dsh-agy-acp-secondary-button',
          disabled: disabled || !dirty,
          onClick: () => { setFailed(false); setEdits({}) },
        }, t('discard')),
        h('button', {
          type: 'submit',
          className: 'dsh-agy-acp-primary-button',
          disabled: disabled || !dirty,
        }, saving ? t('saving') : t('save')),
      ))
    }

    const LEGACY_DISMISSED_KEY = 'dsh-antigravity-acp:legacy-dismissed'

    function legacyPendingSignature(items) {
      return items.map(item => item.sessionId).sort().join(',')
    }

    function readDismissedLegacySignature() {
      try {
        return typeof globalThis.localStorage?.getItem === 'function'
          ? globalThis.localStorage.getItem(LEGACY_DISMISSED_KEY) || ''
          : ''
      } catch {
        return ''
      }
    }

    function writeDismissedLegacySignature(signature) {
      try {
        if (typeof globalThis.localStorage?.setItem === 'function') {
          globalThis.localStorage.setItem(LEGACY_DISMISSED_KEY, signature)
        }
      } catch {
        // Ignore storage restrictions.
      }
    }

    function formatTakeoverFailure(value) {
      if (Array.isArray(value?.failures) && value.failures.length > 0) {
        return value.failures.slice(0, 3).map(f => `${f.sessionId}: ${f.message}`).join('; ')
      }
      return `${value?.failed ?? 0} session(s)`
    }

    function LegacyTakeoverSection({ t }) {
      const [state, setState] = React.useState({ status: 'loading', items: [], error: '', busy: false, notice: '' })

      const load = React.useCallback(async () => {
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(legacyTakeoverUrl(), {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          const value = payload.value || {}
          setState(prev => ({ ...prev, status: 'ready', items: Array.isArray(value.items) ? value.items : [], error: '' }))
        } catch (error) {
          setState(prev => ({ ...prev, status: 'error', items: [], error: String(error?.message ?? error) }))
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      const adoptNow = async () => {
        setState(prev => ({ ...prev, busy: true, error: '', notice: '' }))
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(legacyTakeoverUrl(), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: '{}',
          })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          const value = payload.value || {}
          if (value.failed > 0) {
            setState(prev => ({ ...prev, busy: false, error: t('legacyConfirmFailed', { message: formatTakeoverFailure(value) }) }))
          } else {
            writeDismissedLegacySignature('')
            setState(prev => ({ ...prev, busy: false, notice: t('legacyConfirmDone') }))
          }
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, busy: false, error: t('legacyConfirmFailed', { message: String(error?.message ?? error) }) }))
        }
      }

      const pending = state.items.filter(item => !item.alreadyTakenByUs && !item.alreadyBoundByUs).length
      const taken = state.items.filter(item => item.alreadyTakenByUs).length
      if (state.status === 'loading' && !state.error && !state.notice) return null
      if (state.status === 'ready' && pending === 0 && taken === 0 && !state.error && !state.notice) return null
      return h('section', { style: { marginTop: '18px', paddingTop: '14px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
        h('h3', { style: { margin: 0, fontSize: '13px', lineHeight: '20px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' } }, t('legacyTitle')),
        h('p', { style: { margin: '4px 0 8px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' } }, t('legacyHint')),
        state.status === 'loading'
          ? h('p', { role: 'status', style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } }, t('legacyScanning'))
          : null,
        state.error
          ? h('p', { role: 'alert', style: { margin: '4px 0', fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } }, state.error)
          : null,
        state.notice
          ? h('p', { role: 'status', style: { margin: '4px 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, state.notice)
          : null,
        state.status === 'ready'
          ? pending > 0
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
                h('p', { role: 'status', style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, t('legacyPending', { count: pending })),
                h('button', {
                  type: 'button',
                  disabled: state.busy,
                  onClick: () => { void adoptNow() },
                  style: {
                    border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)',
                    color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)',
                    padding: '2px 10px', font: 'inherit', fontSize: '12px', cursor: state.busy ? 'default' : 'pointer',
                  },
                }, state.busy ? t('legacyConfirmBusy') : t('legacyTakeoverNow')),
              )
            : taken > 0
              ? h('p', { role: 'status', style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } }, t('legacyTakenCount', { count: taken }))
              : h('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } }, t('legacyEmpty'))
          : null,
      )
    }

    function LegacyTakeoverConfirm({ t }) {
      const [state, setState] = React.useState({ status: 'loading', items: [], error: '', busy: false, hidden: false })

      React.useEffect(() => {
        let cancelled = false
        const run = async () => {
          try {
            const carrier = resolveFetchCarrier()
            if (!carrier) return
            const response = await carrier(legacyTakeoverUrl(), {
              method: 'GET',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            const payload = await response.json().catch(() => null)
            if (!payload || payload.ok !== true) return
            const value = payload.value || {}
            if (!cancelled) {
              setState(prev => ({ ...prev, status: 'ready', items: Array.isArray(value.items) ? value.items : [] }))
            }
          } catch {
            // The settings page reports fetch errors; the modal stays hidden here.
          }
        }
        void run()
        return () => { cancelled = true }
      }, [])

      const pending = state.items.filter(item => !item.alreadyTakenByUs && !item.alreadyBoundByUs)
      const pendingSig = legacyPendingSignature(pending)
      const dismissed = pendingSig && pendingSig === readDismissedLegacySignature()
      const dismissLater = () => {
        if (pendingSig) writeDismissedLegacySignature(pendingSig)
        setState(prev => ({ ...prev, hidden: true }))
      }
      const confirm = async () => {
        setState(prev => ({ ...prev, busy: true, error: '' }))
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(legacyTakeoverUrl(), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: '{}',
          })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          const value = payload.value || {}
          if (value.failed > 0) {
            setState(prev => ({ ...prev, busy: false, error: t('legacyConfirmFailed', { message: formatTakeoverFailure(value) }) }))
            return
          }
          writeDismissedLegacySignature('')
          setState(prev => ({ ...prev, busy: false, hidden: true, items: [] }))
        } catch (error) {
          setState(prev => ({ ...prev, busy: false, error: t('legacyConfirmFailed', { message: String(error?.message ?? error) }) }))
        }
      }

      if (state.hidden || dismissed || state.status !== 'ready' || pending.length === 0) return null
      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 2200, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.35)',
        },
        onKeyDown: event => { if (event.key === 'Escape' && !state.busy) dismissLater() },
      },
      h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'antigravity-acp-legacy-confirm-title',
        style: {
          width: 'min(480px, calc(100vw - 32px))', maxHeight: 'min(70vh, 640px)', overflow: 'auto', boxSizing: 'border-box',
          padding: '18px 20px', borderRadius: 'var(--dsw-radius-lg, 12px)', background: 'var(--dsw-alias-bg-layer-3)',
          border: '0.5px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 12px 42px rgba(0, 0, 0, 0.28)',
        },
      },
      h('h3', { id: 'antigravity-acp-legacy-confirm-title', style: { margin: '0 0 8px', fontSize: '15px', lineHeight: '22px', fontWeight: 500 } }, t('legacyConfirmTitle')),
      h('p', { style: { margin: '0 0 10px', fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } }, t('legacyConfirmBody', { count: pending.length })),
      pending.length > 0
        ? h('ul', { style: { margin: '0 0 10px', paddingLeft: '18px', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px' } },
          pending.slice(0, 6).map(item => h('li', { key: item.sessionId, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || item.sessionId)))
        : null,
      state.error
        ? h('p', { role: 'alert', style: { margin: '0 0 8px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' } }, state.error)
        : null,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' } },
        h('button', {
          type: 'button',
          disabled: state.busy,
          onClick: dismissLater,
          style: {
            border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)',
            color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)',
            padding: '5px 14px', font: 'inherit', fontSize: '13px', cursor: state.busy ? 'default' : 'pointer',
          },
        }, t('legacyConfirmLater')),
        h('button', {
          type: 'button',
          disabled: state.busy,
          onClick: () => { void confirm() },
          style: {
            border: '1px solid transparent', background: 'var(--dsw-alias-label-primary)',
            color: 'var(--dsw-alias-bg-layer-3)', borderRadius: 'var(--dsw-radius-md, 8px)',
            padding: '5px 14px', font: 'inherit', fontSize: '13px', cursor: state.busy ? 'default' : 'pointer',
            opacity: state.busy ? 0.5 : 1,
          },
        }, state.busy ? t('legacyConfirmBusy') : t('legacyConfirmAccept')),
      )))
    }

    function SettingsSection(props) {
      const snapshot = props.useSettings(value => value)
      const { t } = props
      let content
      if (snapshot.status === 'loading') {
        content = h('div', { className: 'dsh-agy-acp-loading', role: 'status', 'aria-label': t('loading') },
          h('span', { className: 'dsh-agy-acp-spinner' }))
      } else if (snapshot.status !== 'ready' || snapshot.value === undefined) {
        content = h('p', { className: 'dsh-agy-acp-notice', role: 'status' }, t('unavailable'))
      } else {
        content = h(Editor, {
          value: snapshot.value,
          revision: snapshot.revision,
          writable: snapshot.writable,
          save: props.save,
          t,
        })
      }
      return h('div', { className: 'dsh-agy-acp-page' },
        h('style', null, styles),
        h('header', { className: 'dsh-agy-acp-header' },
          h('h2', { className: 'dsh-agy-acp-title' }, t('title')),
          h('p', { className: 'dsh-agy-acp-intro' }, t('intro')),
        ),
        props.quota ? h(QuotaCard, { quota: props.quota, t }) : null,
        content,
        h(LegacyTakeoverSection, { t }),
      )
    }

    const styles = `
      .dsh-agy-acp-page { display: flex; flex-direction: column; width: 100%; max-width: 720px; color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-header { margin-bottom: 16px; }
      .dsh-agy-acp-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
      .dsh-agy-acp-intro { margin: 6px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
      .dsh-agy-acp-form { display: flex; flex-direction: column; }
      .dsh-agy-acp-group { padding: 14px 0 4px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .dsh-agy-acp-group-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
      .dsh-agy-acp-disclosure { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 4px 0; border: 0; background: transparent; font: inherit; cursor: pointer; text-align: left; }
      .dsh-agy-acp-disclosure-left { display: inline-flex; align-items: center; gap: 6px; }
      .dsh-agy-acp-chevron { display: inline-block; font-size: 11px; color: var(--dsw-alias-label-tertiary); transition: transform 120ms ease; }
      .dsh-agy-acp-chevron.is-open { transform: rotate(90deg); }
      .dsh-agy-acp-badge { font-size: 11px; line-height: 16px; padding: 1px 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
      .dsh-agy-acp-advanced-body { padding-top: 4px; }
      .dsh-agy-acp-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
      .dsh-agy-acp-field + .dsh-agy-acp-field { border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .dsh-agy-acp-field-head { display: flex; align-items: center; gap: 12px; min-height: 24px; }
      .dsh-agy-acp-label { flex: 1; min-width: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-inline-actions { display: flex; align-items: center; gap: 10px; flex: 0 0 auto; }
      .dsh-agy-acp-inline-button { border: 0; padding: 0; background: transparent; font: inherit; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-business-primary); cursor: pointer; }
      .dsh-agy-acp-inline-button:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
      .dsh-agy-acp-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
      .dsh-agy-acp-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
      .dsh-agy-acp-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
      .dsh-agy-acp-chips { display: flex; flex-wrap: wrap; gap: 8px; }
      .dsh-agy-acp-chip { border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); padding: 4px 10px; font: inherit; font-size: 12px; line-height: 18px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); cursor: pointer; }
      .dsh-agy-acp-chip.is-checked { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); font-weight: 500; }
      .dsh-agy-acp-chip.is-risk.is-checked { border-color: var(--dsw-alias-state-warn-label); }
      .dsh-agy-acp-chip:disabled { opacity: 0.5; cursor: default; }
      .dsh-agy-acp-hint, .dsh-agy-acp-invalid, .dsh-agy-acp-notice { margin: 0; font-size: 12px; line-height: 18px; }
      .dsh-agy-acp-hint, .dsh-agy-acp-notice { color: var(--dsw-alias-label-tertiary); }
      .dsh-agy-acp-invalid { color: var(--dsw-alias-state-error-primary); }
      .dsh-agy-acp-conflict { margin: 0 0 12px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-warn-label); }
      .dsh-agy-acp-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
      .dsh-agy-acp-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
      .dsh-agy-acp-switch:disabled { cursor: default; opacity: 0.5; }
      .dsh-agy-acp-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
      .dsh-agy-acp-switch[aria-checked='false'] .dsh-agy-acp-thumb { background: var(--dsw-alias-switch-thumb); }
      .dsh-agy-acp-switch[aria-checked='true'] .dsh-agy-acp-thumb { transform: translateX(16px); }
      .dsh-agy-acp-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 16px; }
      .dsh-agy-acp-footer .dsh-agy-acp-invalid { flex: 1 1 240px; }
      .dsh-agy-acp-primary-button, .dsh-agy-acp-secondary-button { box-sizing: border-box; border-radius: var(--dsw-radius-md); padding: 5px 14px; font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; }
      .dsh-agy-acp-primary-button { border: 1px solid transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }
      .dsh-agy-acp-secondary-button { border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-primary-button:disabled, .dsh-agy-acp-secondary-button:disabled { opacity: 0.4; cursor: default; }
      .dsh-agy-acp-loading { display: flex; justify-content: center; padding: 32px; }
      .dsh-agy-acp-spinner { box-sizing: border-box; width: 20px; height: 20px; border: 2px solid var(--dsw-alias-border-l3); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: dsh-agy-acp-spin 800ms linear infinite; }
      .dsh-agy-acp-quota-card { margin-bottom: 16px; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-alias-bg-layer-2, transparent); }
      .dsh-agy-acp-quota-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .dsh-agy-acp-quota-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; }
      .dsh-agy-acp-quota-hint { margin: 4px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
      .dsh-agy-acp-quota-groups { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
      .dsh-agy-acp-quota-group { padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .dsh-agy-acp-quota-group:first-child { padding-top: 0; border-top: 0; }
      .dsh-agy-acp-quota-group-name { font-size: 12px; line-height: 18px; font-weight: 500; }
      .dsh-agy-acp-quota-group-desc { margin: 2px 0 6px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
      .dsh-agy-acp-quota-buckets { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px 16px; margin-top: 6px; }
      .dsh-agy-acp-quota-bucket { display: flex; flex-direction: column; gap: 4px; }
      .dsh-agy-acp-quota-bucket-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 18px; }
      .dsh-agy-acp-quota-bucket-label { color: var(--dsw-alias-label-secondary); }
      .dsh-agy-acp-quota-bucket-pct { font-weight: 500; font-variant-numeric: tabular-nums; }
      .dsh-agy-acp-quota-bar { height: 5px; border-radius: 999px; background: var(--dsw-alias-border-l2); overflow: hidden; }
      .dsh-agy-acp-quota-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width 160ms ease; }
      .dsh-agy-acp-quota-reset, .dsh-agy-acp-quota-meta { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
      .dsh-agy-acp-quota-meta { margin: 10px 0 0; }
      @keyframes dsh-agy-acp-spin { to { transform: rotate(360deg); } }
    `

    function usePopoverPosition(open, rootRef, panelRef, setOpen, optionsOrMinWidth = 312) {
      const opts = typeof optionsOrMinWidth === 'object' && optionsOrMinWidth !== null
        ? optionsOrMinWidth
        : { minWidth: optionsOrMinWidth, maxWidth: optionsOrMinWidth }
      const align = opts.align === 'end' ? 'end' : 'start'
      const minWidth = Number.isFinite(Number(opts.minWidth)) ? Number(opts.minWidth) : 312
      const maxWidth = Number.isFinite(Number(opts.maxWidth)) ? Number(opts.maxWidth) : Math.max(minWidth, 440)
      const [pos, setPos] = React.useState(null)
      React.useEffect(() => {
        if (!open) return undefined
        const update = () => {
          const rect = rootRef.current?.getBoundingClientRect?.()
          if (!rect || typeof window === 'undefined') return
          const vw = window.innerWidth || 0
          const vh = window.innerHeight || 0
          const availW = Math.max(0, vw - 24)
          const measuredW = panelRef.current?.getBoundingClientRect?.()?.width
          const panelW = measuredW && measuredW > 0
            ? Math.min(measuredW, availW)
            : Math.min(Math.max(minWidth, maxWidth), availW)
          const rawLeft = align === 'end' ? rect.right - panelW : rect.left
          const nextLeft = Math.round(Math.max(12, Math.min(rawLeft, Math.max(12, vw - panelW - 12))))
          const nextBottom = Math.round(Math.max(12, vh - rect.top + 8))
          setPos(prev => (prev && prev.left === nextLeft && prev.bottom === nextBottom
            ? prev
            : { left: nextLeft, bottom: nextBottom }))
        }
        update()
        const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : null
        const onKeyDown = event => { if (event?.key === 'Escape') setOpen(false) }
        const onPointerDown = event => {
          const target = event?.target
          if (rootRef.current?.contains?.(target) || panelRef.current?.contains?.(target)) return
          setOpen(false)
        }
        document.addEventListener?.('keydown', onKeyDown)
        document.addEventListener?.('pointerdown', onPointerDown)
        window.addEventListener?.('resize', update)
        return () => {
          if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
          document.removeEventListener?.('keydown', onKeyDown)
          document.removeEventListener?.('pointerdown', onPointerDown)
          window.removeEventListener?.('resize', update)
        }
      }, [open, align, minWidth, maxWidth])
      return pos
    }

    function popoverPanelStyle(pos, minW = 300, maxW = 440) {
      return {
        position: 'fixed',
        zIndex: 1100,
        boxSizing: 'border-box',
        width: 'max-content',
        minWidth: `min(${minW}px, calc(100vw - 24px))`,
        maxWidth: `min(${maxW}px, calc(100vw - 24px))`,
        padding: '16px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 'var(--dsw-radius-lg, 12px)',
        background: 'var(--dsw-specific-menu)',
        backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
        boxShadow: 'var(--dsw-elevation-prominent)',
        fontSize: '12px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'default',
        maxHeight: 'calc(100dvh - 24px)',
        overflowX: 'hidden',
        overflowY: 'auto',
        left: `${pos?.left ?? 12}px`,
        bottom: `${pos?.bottom ?? 56}px`,
        margin: 0,
      }
    }

    function statusRouteUrl(sessionId) {
      const path = `${STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}&stream=1`
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(path, document.baseURI).toString()
        } catch {
          return path
        }
      }
      return path
    }

    /**
     * Shared per-session NDJSON status stream. Both the sandbox chip and the
     * composer status pill subscribe to the same store so each session keeps
     * only one live connection.
     */
    const MAX_STATUS_BUFFER_CHARS = 256 * 1024
    const statusStores = new Map()
    function createStatusStore(sessionId) {
      let state = null
      let subscribers = 0
      let cancelled = false
      let reconnectTimer = null
      let activeController = null
      let activeReader = null
      const listeners = new Set()

      function publish(next) {
        if (cancelled) return
        state = { ...next, _receivedAt: Date.now() }
        for (const listener of [...listeners]) listener()
      }

      function consumeNdjsonText(text) {
        if (!text) return
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const payload = JSON.parse(trimmed)
            publish(payload?.status && typeof payload.status === 'object' ? payload.status : payload)
          } catch {
            // Ignore malformed NDJSON lines.
          }
        }
      }

      const connect = async () => {
        if (cancelled || subscribers === 0) return
        const carrier = resolveFetchCarrier()
        if (!carrier) return
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        activeController = controller
        let retryDelayMs = 3000
        try {
          const response = await carrier(statusRouteUrl(sessionId), {
            method: 'GET',
            credentials: 'same-origin',
            ...(controller ? { signal: controller.signal } : {}),
          })
          if (cancelled || subscribers === 0) return
          if (!response?.ok) {
            retryDelayMs = response?.status === 403 ? 15000 : 4000
          } else {
            const reader = response.body?.getReader?.()
            if (reader && typeof TextDecoder === 'function') {
              activeReader = reader
              const decoder = new TextDecoder()
              let buffer = ''
              while (!cancelled && subscribers > 0) {
                const chunk = await reader.read()
                if (chunk?.done) break
                buffer += decoder.decode(chunk.value, { stream: true })
                if (buffer.length > MAX_STATUS_BUFFER_CHARS && !buffer.includes('\n')) {
                  buffer = ''
                  continue
                }
                const lines = buffer.split(/\r?\n/)
                buffer = lines.pop() ?? ''
                for (const line of lines) {
                  const trimmed = line.trim()
                  if (!trimmed) continue
                  try {
                    const payload = JSON.parse(trimmed)
                    publish(payload?.status && typeof payload.status === 'object' ? payload.status : payload)
                  } catch {
                    // Ignore malformed NDJSON lines.
                  }
                }
              }
              buffer += decoder.decode()
              consumeNdjsonText(buffer)
              retryDelayMs = 2000
            } else if (typeof response.text === 'function') {
              consumeNdjsonText(await response.text())
              retryDelayMs = 5000
            }
          }
        } catch {
          // Reconnect on transient stream failures unless disposed.
        } finally {
          if (activeController === controller) activeController = null
          activeReader = null
        }
        if (!cancelled && subscribers > 0) {
          reconnectTimer = setTimeout(() => { void connect() }, retryDelayMs)
        }
      }

      const self = {
        getSnapshot: () => state,
        publish,
        subscribe(listener) {
          listeners.add(listener)
          subscribers += 1
          if (subscribers === 1) {
            cancelled = false
            void connect()
          }
          return () => {
            listeners.delete(listener)
            subscribers -= 1
            if (subscribers === 0) {
              cancelled = true
              if (reconnectTimer !== null) clearTimeout(reconnectTimer)
              reconnectTimer = null
              try { activeController?.abort?.() } catch {}
              try { void activeReader?.cancel?.().catch?.(() => {}) } catch {}
              activeController = null
              activeReader = null
              if (statusStores.get(sessionId) === self) statusStores.delete(sessionId)
            }
          }
        },
      }
      return self
    }

    function statusStoreFor(sessionId) {
      if (!sessionId) return null
      let store = statusStores.get(sessionId)
      if (!store) {
        store = createStatusStore(sessionId)
        statusStores.set(sessionId, store)
      }
      return store
    }

    function useAntigravityStatus(sessionId) {
      const store = React.useMemo(() => sessionId ? statusStoreFor(sessionId) : null, [sessionId])
      const subscribe = React.useCallback(callback => store?.subscribe(callback) ?? (() => {}), [store])
      const getSnapshot = React.useCallback(() => store?.getSnapshot() ?? null, [store])
      return React.useSyncExternalStore(subscribe, getSnapshot)
    }

    /** Convert a technical tool name into a compact Chinese/English action label. */
    function compactActionLabel(name, t) {
      if (!name) return ''
      const lower = String(name).toLowerCase()
      if (/edit|write|patch|replace/.test(lower)) return t('toolActionEdit')
      if (/read|view|cat|file/.test(lower)) return t('toolActionRead')
      if (/search|grep|glob|find/.test(lower)) return t('toolActionSearch')
      if (/exec|command|shell|bash|run/.test(lower)) return t('toolActionExecute')
      if (/web|fetch|http|browse/.test(lower)) return t('toolActionFetch')
      return t('toolActionTool')
    }

    function formatActiveTool(activeTool) {
      if (!activeTool) return ''
      if (typeof activeTool === 'string') return activeTool.trim()
      if (typeof activeTool === 'object') {
        const candidate = activeTool.title || activeTool.name || activeTool.label || activeTool.kind || ''
        return typeof candidate === 'string' ? candidate.trim() : ''
      }
      return ''
    }

    function isActiveStatusPhase(phase) {
      return phase === 'running' || phase === 'compacting' || phase === 'reconnecting'
    }

    function shortOrchestratorModel(model) {
      if (typeof model !== 'string' || !model.trim()) return ''
      const clean = model.trim()
      if (/orchestrator-neon/i.test(clean)) return 'Neon'
      if (/orchestrator(?:-carbon)?$/i.test(clean)) return 'Carbon'
      if (/flash-worker/i.test(clean)) return 'Flash Worker'
      return clean.replace(/^gemini-/, '').replace(/-agy$/, '')
    }

    function formatRelativeAge(epochMs, t, now) {
      if (!Number.isFinite(epochMs) || epochMs <= 0) return ''
      const diff = Math.max(0, now - epochMs)
      if (diff < 45_000) return t('orchAgeJustNow')
      if (diff < 3_600_000) return t('orchAgeMinutes', { m: Math.max(1, Math.round(diff / 60_000)) })
      return t('orchAgeHours', { h: Math.max(1, Math.round(diff / 3_600_000)) })
    }

    function inferOrchestratorHealthHint(orch, t) {
      if (!orch) return ''
      const planner = orch.planner
      const executor = orch.executor
      const ctxSize = Number(orch.contextSize)
      const pCtx = Number(planner?.contextUsed)
      const eCtx = Number(executor?.contextUsed)
      const maxPct = Number.isFinite(ctxSize) && ctxSize > 0
        ? Math.max(Number.isFinite(pCtx) ? (pCtx / ctxSize) * 100 : 0, Number.isFinite(eCtx) ? (eCtx / ctxSize) * 100 : 0)
        : 0
      if (executor?.lastCacheHitPct === 0 && Number(executor?.lastInputTokens) >= 100_000) {
        return t('orchHealthColdHandoff', { tokens: formatCompactTokens(Number(executor.lastInputTokens)) })
      }
      if ((Number(planner?.coldPrefills) || 0) > 1 || (Number(executor?.coldPrefills) || 0) > 1) {
        return t('orchHealthMultiCold')
      }
      if (maxPct >= 50) {
        return t('orchHealthHighDualCtx')
      }
      return ''
    }

    /** Additive composer dock pill: active action + timer, otherwise a minimal ACP anchor. */
    function ComposerStatusPill({ useProjection, useDocumentPortal, t, getModelDirectories, sessionId }) {
      const selection = useProjection?.('modelSelection')
      const turnUsageMap = useProjection?.(TURN_USAGE_PROJECTION)
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const status = useAntigravityStatus(sessionId)
      const [now, setNow] = React.useState(() => Date.now())
      const [open, setOpen] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const [billingOpen, setBillingOpen] = React.useState(false)
      const [diag, setDiag] = React.useState({ status: 'idle', session: null, error: '', busy: '', notice: '' })
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)

      const sessionBilling = React.useMemo(() => {
        const entries = turnUsageMap && typeof turnUsageMap === 'object' ? Object.values(turnUsageMap) : []
        let uncachedInputTokens = 0
        let cacheReadTokens = 0
        let cacheWriteTokens = 0
        let outputTokens = 0
        let totalTokens = 0
        let hasCacheRead = false
        let hasCacheWrite = false
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object') continue
          uncachedInputTokens += Number(entry.uncachedInputTokens) || 0
          outputTokens += Number(entry.outputTokens) || 0
          totalTokens += Number(entry.totalTokens) || 0
          if (entry.cacheReadTokens !== undefined) {
            hasCacheRead = true
            cacheReadTokens += Number(entry.cacheReadTokens) || 0
          }
          if (entry.cacheWriteTokens !== undefined) {
            hasCacheWrite = true
            cacheWriteTokens += Number(entry.cacheWriteTokens) || 0
          }
        }
        const promptTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
        const cacheHit = hasCacheRead ? formatCacheHitPercent(cacheReadTokens, promptTokens, 1) : null
        return {
          turns: entries.length,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          totalTokens,
          hasCacheRead,
          hasCacheWrite,
          cacheHit,
        }
      }, [turnUsageMap])

      const isActive = isAntigravity && isActiveStatusPhase(status?.phase)
      React.useEffect(() => {
        if (!isActive || typeof setInterval !== 'function') return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => {
          if (typeof clearInterval === 'function') clearInterval(timer)
        }
      }, [isActive])

      const loadDiag = React.useCallback(async signal => {
        if (!sessionId) return
        const carrier = resolveFetchCarrier()
        if (!carrier) {
          setDiag(prev => ({ ...prev, status: 'error', error: 'fetch unavailable' }))
          return
        }
        setDiag(prev => ({ ...prev, status: prev.session ? prev.status : 'loading', error: '' }))
        try {
          const response = await carrier(diagnosticsUrl(sessionId), {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
            ...(signal ? { signal } : {}),
          })
          const payload = await response.json().catch(() => null)
          if (signal?.aborted) return
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          setDiag(prev => ({ ...prev, status: 'ready', session: payload.value?.session ?? null, error: '' }))
        } catch (error) {
          if (signal?.aborted) return
          setDiag(prev => ({ ...prev, status: 'error', error: String(error?.message ?? error) }))
        }
      }, [sessionId])

      React.useEffect(() => {
        if (!open || !isAntigravity || !sessionId) return undefined
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        void loadDiag(controller?.signal)
        return () => { try { controller?.abort?.() } catch {} }
      }, [open, isAntigravity, sessionId, loadDiag])

      const act = async (action, doneKey) => {
        if (!sessionId) return
        setDiag(prev => ({ ...prev, busy: action, notice: '', error: '' }))
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(diagnosticsUrl(), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, action }),
          })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          let notice = doneKey ? t(doneKey) : ''
          if (action === 'probeSessions') {
            const probe = payload.value || {}
            notice = !probe.supported
              ? t('diagnosticsProbeUnsupported')
              : probe.found
                ? t('diagnosticsProbeFound', { id: probe.agySessionId ?? '', total: probe.total ?? 0 })
                : t('diagnosticsProbeMissing', { id: probe.agySessionId ?? '', total: probe.total ?? 0 })
          }
          setDiag(prev => ({ ...prev, busy: '', notice }))
          await loadDiag()
        } catch (error) {
          setDiag(prev => ({ ...prev, busy: '', error: t('diagnosticsError', { message: String(error?.message ?? error) }) }))
        }
      }

      const copySummary = () => {
        try {
          const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
          if (!clipboard || typeof clipboard.writeText !== 'function') return
          void clipboard.writeText(JSON.stringify({ session: diag.session, status, sessionBilling }, null, 2)).then(() => {
            setDiag(prev => ({ ...prev, notice: t('diagnosticsCopied') }))
          }, () => {})
        } catch {
          // Clipboard is best-effort.
        }
      }

      const orch = isOrchestratorModelId(activeRoute?.model) && status?.orchestrator ? status.orchestrator : null
      const popMinW = orch ? 400 : 360
      const popMaxW = orch ? 460 : 420
      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, { align: 'start', minWidth: popMinW, maxWidth: popMaxW })
      if (!isAntigravity || !sessionId || !status) return null

      const baseElapsed = Number.isFinite(Number(status?.elapsedMs)) ? Math.max(0, Number(status.elapsedMs)) : 0
      const drift = Math.max(0, now - (status?._receivedAt ?? now))
      const elapsedSeconds = Math.floor((baseElapsed + drift) / 1000)
      const ph = status?.phase
      const orchRoleLabel = orch ? (orch.activePhase === 'executor' ? t('orchRoleExecutor') : t('orchRolePlanner')) : ''
      const orchStepSuffix = orch?.stepProgress?.total > 0
        ? ` (${orch.stepProgress.done}/${orch.stepProgress.total})`
        : ''
      let summary = 'ACP'
      let tone = status?._receivedAt ? 'success' : 'muted'
      let pulsing = false
      if (isActive) {
        const action = ph === 'compacting' ? t('statusCompacting')
          : ph === 'reconnecting' ? t('statusReconnecting')
          : compactActionLabel(formatActiveTool(status?.activeTool), t) || t('statusActiveFallback')
        if (orch) {
          summary = `${orchRoleLabel} · ${action}${orchStepSuffix} · ${elapsedSeconds}s`
          tone = ph === 'reconnecting' ? 'warn' : (orch.activePhase === 'executor' ? 'success' : 'brand')
        } else {
          summary = t('statusActionFormat', { action, s: elapsedSeconds })
          tone = ph === 'reconnecting' ? 'warn' : 'brand'
        }
        pulsing = true
      } else if (status?.lastErrorCode) {
        summary = `ACP · ${status.lastErrorCode}`
        tone = 'error'
      } else if (status?.rewindNotice) {
        summary = `ACP · ${t('statusNoticeRewind')}`
        tone = 'warn'
      } else if (status?.delivery === 'uncertain' || status?.delivery === 'not-delivered') {
        summary = `ACP · ${t('statusNoticeDelivery')}`
        tone = 'warn'
      } else if (status?.catalogStale) {
        summary = `ACP · ${t('statusNoticeCache')}`
        tone = 'warn'
      } else if (status?.compacted && status?.contextUsed === null) {
        summary = `ACP · ${t('statusCompacted')}`
      } else if (orch) {
        summary = `ACP · ${orchRoleLabel}${orchStepSuffix}`
      }

      const dotColor = {
        brand: 'var(--dsw-alias-brand-primary)',
        warn: 'var(--dsw-alias-state-warn-label)',
        error: 'var(--dsw-alias-state-error-primary)',
        success: 'var(--dsw-alias-state-success-primary)',
        muted: 'var(--dsw-alias-label-tertiary)',
      }[tone]
      const textColor = tone === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : tone === 'warn'
          ? 'var(--dsw-alias-state-warn-label)'
          : open || hovered
            ? 'var(--dsw-alias-label-secondary)'
            : 'var(--dsw-alias-label-tertiary)'

      const contextSize = Number(status?.contextSize)
      const hasContextUsed = status?.contextUsed !== null
        && status?.contextUsed !== undefined
        && Number.isFinite(Number(status?.contextUsed))
      let contextUsedValue = 0
      let contextPct = null
      let contextPctText = ''
      if (Number.isFinite(contextSize) && contextSize > 0 && hasContextUsed) {
        contextUsedValue = Math.max(0, Number(status.contextUsed))
        contextPct = (contextUsedValue / contextSize) * 100
        contextPctText = contextPct > 0 && contextPct < 10 ? `${contextPct.toFixed(1)}%` : `${Math.round(contextPct)}%`
      }

      const actionBtnStyle = {
        border: '0.5px solid var(--dsw-alias-border-l4)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        padding: '2px 8px',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: '18px',
        cursor: diag.busy ? 'default' : 'pointer',
        opacity: diag.busy ? 0.6 : 1,
      }
      const billingRows = sessionBilling.turns > 0
        ? [
            sessionBilling.cacheHit !== null && [t('usageCacheHit'), `${sessionBilling.cacheHit}%`],
            [t('usageInput'), t('usageCount', { count: formatExactTokens(sessionBilling.uncachedInputTokens) })],
            sessionBilling.hasCacheRead && [t('usageCacheRead'), t('usageCount', { count: formatExactTokens(sessionBilling.cacheReadTokens) })],
            sessionBilling.hasCacheWrite && [t('usageCacheWrite'), t('usageCount', { count: formatExactTokens(sessionBilling.cacheWriteTokens) })],
            [t('usageOutput'), t('usageCount', { count: formatExactTokens(sessionBilling.outputTokens) })],
          ].filter(Boolean)
        : []
      const diagItem = diag.session
      const sectionHeadingStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        fontWeight: 500,
        color: 'var(--dsw-alias-label-primary)',
      }
      const cardStyle = {
        boxSizing: 'border-box',
        padding: '10px 12px',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        minWidth: 0,
      }
      const modeLabel = ({ default: t('statusModeDefault'), 'accept-edits': t('statusModeAcceptEdits'), auto: t('statusModeAuto'), plan: t('statusModePlan') })[status?.agyMode] || status?.agyMode
      const audit = diagItem?.permissionAudit
      const orchCtxSize = Number(orch?.contextSize ?? contextSize)
      const orchHealthHint = inferOrchestratorHealthHint(orch, t)

      const renderOrchRoleCard = (roleKey, roleData, label) => {
        const isCurrentRole = orch?.activePhase === roleKey
        const roleActiveNow = isCurrentRole && isActive
        const modelShort = shortOrchestratorModel(roleData?.model)
        const hasUsed = roleData?.contextUsed !== null && roleData?.contextUsed !== undefined && Number.isFinite(Number(roleData?.contextUsed))
        const usedVal = hasUsed ? Math.max(0, Number(roleData.contextUsed)) : null
        const pct = usedVal !== null && Number.isFinite(orchCtxSize) && orchCtxSize > 0
          ? (usedVal / orchCtxSize) * 100
          : null
        const pctText = pct !== null ? (pct > 0 && pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`) : ''
        const lastHit = roleData?.lastCacheHitPct
        const avgHit = roleData?.avgCacheHitPct
        const isColdLast = lastHit === 0 && Number(roleData?.lastInputTokens) >= 10_000
        const ageText = formatRelativeAge(roleData?.lastActiveAt, t, now)
        const ageCool = Number.isFinite(roleData?.lastActiveAt) && (now - roleData.lastActiveAt) >= 5 * 60_000

        return h('div', {
          key: roleKey,
          style: {
            ...cardStyle,
            borderColor: isCurrentRole ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', minWidth: 0, overflow: 'hidden' } },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' } },
            h('span', { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)', flex: 'none', whiteSpace: 'nowrap' } }, label),
            modelShort ? h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', padding: '0 5px', borderRadius: '999px', fontSize: '10px', lineHeight: '14px', background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)' } }, modelShort) : null),
          roleActiveNow ? h('span', { style: { flex: 'none', fontSize: '10px', lineHeight: '14px', color: roleKey === 'executor' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-brand-primary)', fontWeight: 500, whiteSpace: 'nowrap' } }, t('orchActiveBadge')) : null),
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
          pct !== null
            ? h('span', null, `${formatCompactTokens(usedVal)} / ${formatCompactTokens(orchCtxSize)}`)
            : h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 } }, '—'),
          pctText ? h('span', { style: { fontSize: '11px', color: pct >= 50 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-secondary)' } }, pctText) : null),
        pct !== null
          ? h('div', { 'aria-hidden': true, style: { height: '4px', borderRadius: '999px', background: 'var(--dsw-alias-border-l2)', overflow: 'hidden' } },
              h('div', { style: { height: '100%', width: `${Math.max(0, Math.min(100, pct))}%`, borderRadius: '999px', background: pct >= 50 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-brand-primary)' } }))
          : null,
        h('div', { style: { fontSize: '11px', lineHeight: '15px', color: isColdLast ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
          isColdLast
            ? t('orchColdPrefillTag', { tokens: formatCompactTokens(Number(roleData.lastInputTokens)) })
            : (lastHit !== null && lastHit !== undefined)
              ? t('orchLastAvgHit', { last: lastHit, avg: avgHit ?? lastHit })
              : t('orchAcpOnlyMetric')),
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', fontSize: '10px', lineHeight: '14px', color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' } },
          h('span', null, roleData?.steps > 0 ? t('orchStepsCount', { count: roleData.steps }) : t('orchIdleBadge')),
          ageText ? h('span', { style: { color: ageCool ? 'var(--dsw-alias-state-warn-label)' : undefined } }, ageCool ? `${ageText} · ${t('orchStaleHint')}` : ageText) : null))
      }

      return h('span', { ref: rootRef, style: { display: 'inline-flex', alignItems: 'center', flex: '0 1 auto', minWidth: 0, maxWidth: '100%' }, 'data-composer-stat': 'antigravity-acp-status' },
        h('button', {
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': summary,
          title: open ? undefined : summary,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: () => setOpen(current => !current),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            boxSizing: 'border-box',
            padding: '1px 8px',
            border: 'none',
            borderRadius: 'var(--dsw-radius-sm, 6px)',
            background: open || hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            color: textColor,
            font: 'inherit',
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            maxWidth: 'min(340px, 100%)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            cursor: 'pointer',
          },
        },
          h('span', {
            className: pulsing ? 'dsh-agy-acp-status-dot is-pulsing' : 'dsh-agy-acp-status-dot',
            'aria-hidden': true,
            style: { width: '6px', height: '6px', borderRadius: '50%', flex: 'none', background: dotColor },
          }),
          h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, summary)),
        open ? h(PortalOverlay, { useDocumentPortal },
          h('div', { ref: panelRef, role: 'dialog', 'aria-label': t('statusPopoverTitle'), style: popoverPanelStyle(pos, popMinW, popMaxW) },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '10px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } },
              h('span', null, t('statusPopoverTitle')),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px', fontWeight: 400 } },
                status?.accountTier ? h('span', { style: { padding: '0 6px', borderRadius: '999px', background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)' } }, status.accountTier) : null,
                modeLabel ? h('span', { style: { padding: '0 6px', borderRadius: '999px', border: '0.5px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' } }, modeLabel) : null,
                status?.sandbox === true ? h('span', { style: { padding: '0 6px', borderRadius: '999px', border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent)', color: 'var(--dsw-alias-state-business-primary)' } }, t('statusSandboxBadge')) : null,
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--dsw-alias-label-tertiary)' } },
                  h('span', { 'aria-hidden': true, style: { width: '6px', height: '6px', borderRadius: '50%', background: dotColor } }), t('diagnosticsLive')))),
            status?.lastNotice?.title
              ? h('div', {
                  role: 'status',
                  style: {
                    marginBottom: '10px',
                    padding: '6px 10px',
                    borderRadius: 'var(--dsw-radius-md, 8px)',
                    border: `0.5px solid ${status.lastNotice.severity === 'error' ? 'var(--dsw-alias-state-error-primary)' : status.lastNotice.severity === 'warning' ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-border-l2)'}`,
                    background: 'var(--dsw-alias-bg-layer-2, transparent)',
                    fontSize: '11px',
                    lineHeight: '16px',
                  },
                },
                h('div', { style: { fontWeight: 500, color: status.lastNotice.severity === 'error' ? 'var(--dsw-alias-state-error-primary)' : status.lastNotice.severity === 'warning' ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-primary)' } }, `${t('statusNoticeLabel')} · ${status.lastNotice.title}`),
                status.lastNotice.description ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', marginTop: '2px', overflowWrap: 'anywhere' } }, status.lastNotice.description) : null)
              : null,
            orch
              ? h('div', { 'data-antigravity-orchestrator-panel': 'true', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '8px' } },
                  h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(176px, 1fr))', gap: '8px' } },
                    renderOrchRoleCard('planner', orch.planner, t('orchRolePlanner')),
                    renderOrchRoleCard('executor', orch.executor, t('orchRoleExecutor'))),
                  h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' } },
                    h('span', null, t('orchHandoffReviewSummary', { handoffs: orch.handoffCount ?? 0, reviews: orch.reviewCount ?? 0 })),
                    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                      orch.nativeSubagentCalls > 0
                        ? h('span', { style: { color: 'var(--dsw-alias-state-warn-label)' } }, t('orchNativeSubagentWarn', { count: orch.nativeSubagentCalls }))
                        : null,
                      h('span', null, orch.telemetrySource === 'transcript' ? t('orchSourceExact') : t('orchSourceAcp')))),
                  orchHealthHint
                    ? h('div', { style: { fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-state-warn-label)' } }, orchHealthHint)
                    : null)
              : null,
            diag.status === 'ready' && !diagItem
              ? h('p', { style: { margin: '0 0 10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, t('statusSessionNoBinding'))
              : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(156px, 1fr))', gap: '8px' } },
                  h('div', { style: cardStyle },
                    h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' } }, t('statusCardContext')),
                    h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: '20px', fontWeight: 500, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
                      contextPct !== null
                        ? h('span', null, `${formatCompactTokens(contextUsedValue)} / ${formatCompactTokens(contextSize)}`)
                        : h('span', null, status?.compacted ? t('statusCompacted') : '—'),
                      contextPctText ? h('span', { style: { fontSize: '12px', color: contextPct >= 75 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-secondary)' } }, contextPctText) : null),
                    contextPct !== null
                      ? h('div', { 'aria-hidden': true, style: { height: '5px', borderRadius: '999px', background: 'var(--dsw-alias-border-l2)', overflow: 'hidden' } },
                          h('div', { style: { height: '100%', width: `${Math.max(0, Math.min(100, contextPct))}%`, borderRadius: '999px', background: contextPct >= 75 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-brand-primary)' } }))
                      : null,
                    contextPct !== null && contextPct >= 75
                      ? h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-state-warn-label)' } }, t('statusContextHighHint'))
                      : status?.compacted && contextPct === null
                        ? h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' } }, t('statusContextCompactedHint'))
                        : null),
                  h('div', { style: cardStyle },
                    h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' } }, t('statusCardBilling')),
                    h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: '20px', fontWeight: 500, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
                      h('span', null, sessionBilling.turns > 0 ? formatCompactTokens(sessionBilling.totalTokens) : '—'),
                      sessionBilling.cacheHit !== null ? h('span', { style: { fontSize: '11px', fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' } }, `${t('usageCacheHit')} ${sessionBilling.cacheHit}%`) : null),
                    billingRows.length > 0
                      ? h('button', {
                          type: 'button',
                          'aria-expanded': billingOpen,
                          onClick: () => setBillingOpen(current => !current),
                          style: { border: 0, padding: 0, background: 'transparent', color: 'var(--dsw-alias-state-business-primary)', font: 'inherit', fontSize: '11px', lineHeight: '16px', textAlign: 'left', cursor: 'pointer' },
                        }, `${billingOpen ? '▾' : '▸'} ${t('statusBillingDetails', { count: sessionBilling.turns })}`)
                      : null,
                    billingOpen && billingRows.length > 0
                      ? h('dl', { style: { display: 'grid', gridTemplateColumns: 'minmax(60px, auto) minmax(0, 1fr)', gap: '3px 8px', margin: 0, paddingTop: '4px', borderTop: '0.5px solid var(--dsw-alias-border-l2)', fontSize: '11px' } },
                          billingRows.flatMap(([label, val], idx) => [
                            h('dt', { key: `bdt-${idx}`, style: { margin: 0, color: 'var(--dsw-alias-label-tertiary)' } }, label),
                            h('dd', { key: `bdd-${idx}`, style: { margin: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, val),
                          ]))
                      : null))),
            h('div', { style: { marginTop: '10px', paddingTop: '10px', borderTop: '0.5px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { style: sectionHeadingStyle },
                h('span', null, t('statusSessionControls')),
                h('button', {
                  type: 'button',
                  onClick: () => { void loadDiag() },
                  style: {
                    border: 0, padding: 0, background: 'transparent', font: 'inherit', fontSize: '12px',
                    color: 'var(--dsw-alias-state-business-primary)', cursor: 'pointer',
                  },
                }, t('diagnosticsRefresh'))),
              diag.error ? h('p', { role: 'alert', style: { margin: 0, fontSize: '11px', color: 'var(--dsw-alias-state-error-primary)' } }, diag.error) : null,
              diag.notice ? h('p', { role: 'status', style: { margin: 0, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, diag.notice) : null,
              diagItem
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11px', lineHeight: '16px' } },
                    h('div', { style: { color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } },
                      `${t('diagnosticsModel')}: ${diagItem.lastAgyModel ?? '—'}${diagItem.lastReasoningEffort ? ` / ${diagItem.lastReasoningEffort}` : ''}${audit ? ` · ${t('diagnosticsPermAudit', { allowed: audit.allowed, denied: audit.denied })}` : ''}${diagItem.permissionBypassed ? ` · ${t('diagnosticsPermBypassed')}` : ''}`),
                    h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px', flexWrap: 'wrap' } },
                      h('button', { type: 'button', disabled: Boolean(diag.busy), onClick: () => { void act('reconnect', 'diagnosticsReconnectDone') }, style: actionBtnStyle }, diag.busy === 'reconnect' ? t('diagnosticsReconnectBusy') : t('diagnosticsReconnect')),
                      diagItem.hasLiveSession ? h('button', { type: 'button', disabled: Boolean(diag.busy), onClick: () => { void act('probeSessions', '') }, style: actionBtnStyle }, t('diagnosticsProbe')) : null,
                      diagItem.homeChanged ? h('button', { type: 'button', disabled: Boolean(diag.busy), onClick: () => { void act('recoverState', 'diagnosticsRecoverDone') }, style: actionBtnStyle }, t('diagnosticsRecoverHome')) : null,
                      diagItem.useRecordedAgyHome ? h('button', { type: 'button', disabled: Boolean(diag.busy), onClick: () => { void act('clearRecoverState', 'diagnosticsClearRecoverDone') }, style: actionBtnStyle }, t('diagnosticsClearRecoverHome')) : null,
                      h('button', { type: 'button', onClick: copySummary, style: actionBtnStyle }, t('diagnosticsCopy'))))
                : null),
        ) : null,
      )
    }

    function SandboxIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: 'none' },
      },
      h('rect', { x: 2.25, y: 2.75, width: 11.5, height: 10.5, rx: 2.25 }),
      h('path', { d: 'M5.25 6.25 7.25 8l-2 1.75' }),
      h('path', { d: 'M8.5 9.75h2.25' }))
    }

    /** Input-bar left chip toggling per-session agy terminal isolation (Option B). */
    function ComposerSandboxChip({ useProjection, t, getModelDirectories, sessionId }) {
      const selection = useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const status = useAntigravityStatus(sessionId)
      const [sandbox, setSandbox] = React.useState(false)
      const [canToggleSandbox, setCanToggleSandbox] = React.useState(true)
      const [busy, setBusy] = React.useState(false)
      const [errorText, setErrorText] = React.useState('')

      React.useEffect(() => {
        if (!isAntigravity || !sessionId) return undefined
        const carrier = resolveFetchCarrier()
        if (!carrier) return undefined
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        let cancelled = false
        const load = async () => {
          try {
            const response = await carrier(diagnosticsUrl(sessionId), {
              method: 'GET',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
              ...(controller ? { signal: controller.signal } : {}),
            })
            const payload = await response.json().catch(() => null)
            if (cancelled || !payload || payload.ok !== true) return
            const value = payload.value || {}
            setSandbox(value.sandbox === true)
            setCanToggleSandbox(value.canToggleSandbox !== false)
          } catch {
            // Keep the last known state on transient failures.
          }
        }
        void load()
        return () => { cancelled = true; try { controller?.abort?.() } catch {} }
      }, [isAntigravity, sessionId])

      React.useEffect(() => {
        if (status && typeof status.sandbox === 'boolean') setSandbox(status.sandbox === true)
      }, [status?.sandbox])

      const isActive = isAntigravity && isActiveStatusPhase(status?.phase)
      const toggle = async () => {
        if (!isAntigravity || !sessionId || busy || isActive || !canToggleSandbox) return
        const next = !sandbox
        setBusy(true)
        setErrorText('')
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(diagnosticsUrl(), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, action: 'setSandbox', enabled: next }),
          })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          setSandbox(payload.value?.sandbox === true)
        } catch (error) {
          setErrorText(t('sandboxChipError', { message: String(error?.message ?? error) }))
        } finally {
          setBusy(false)
        }
      }

      if (!isAntigravity || !canToggleSandbox) return null
      const disabled = busy || isActive
      const tooltip = busy ? t('sandboxChipBusy')
        : isActive ? t('sandboxChipLocked')
          : errorText || (sandbox ? t('sandboxChipDisableHint') : t('sandboxChipEnableHint'))
      return h('span', { 'data-composer-stat': 'antigravity-acp-sandbox', style: { display: 'inline-flex', alignItems: 'center', minWidth: 0 } },
        h('button', {
          type: 'button',
          className: 'dsh-agy-acp-sandbox-chip',
          disabled,
          'aria-pressed': sandbox,
          'aria-busy': busy,
          title: tooltip,
          'aria-label': tooltip,
          onClick: () => { void toggle() },
          style: {
            opacity: isActive ? 0.5 : busy ? 0.7 : 1,
          },
        }, h(SandboxIcon), h('span', { className: 'dsh-agy-acp-sandbox-label' }, t('sandboxChipLabel'))))
    }

    /** Blocks sending before dispatch when switching between Antigravity ACP and DSH-native models mid-session, and disables DSH Rewind on ACP sessions. */
    function ModelFamilyLockDock({ sessionId, useProjection, getConversation, getModelDirectories, getRewindFace, subscribeRewindFace, t }) {
      const selection = useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const groups = useModelDirectoryGroups(getModelDirectories, sessionId)
      const [busy, setBusy] = React.useState(false)
      const [errorText, setErrorText] = React.useState('')
      const [rewindFaceVersion, setRewindFaceVersion] = React.useState(0)

      React.useEffect(() => {
        if (typeof subscribeRewindFace !== 'function') return undefined
        return subscribeRewindFace(() => setRewindFaceVersion(v => v + 1))
      }, [subscribeRewindFace])

      const isAntigravitySession = Boolean(
        sessionId && (
          selectedProviderOf({ next: selection?.lastUsed ?? directoryCurrent }) === PROVIDER
          || selectedProviderOf({ next: selection?.next }) === PROVIDER
        ),
      )

      React.useEffect(() => {
        if (!isAntigravitySession || !sessionId) return undefined
        let active = true
        let btnHandle = null
        let cmdHandle = null
        const face = getRewindFace?.()
        if (face) {
          try {
            btnHandle = face.buttons?.takeover?.() ?? null
          } catch {
            // Best-effort takeover of dsh-rewind row action button.
          }
          if (typeof face.commands?.takeover === 'function') {
            void Promise.resolve(face.commands.takeover()).then(handle => {
              if (!active) {
                try { handle?.dispose?.() } catch {}
                return
              }
              cmdHandle = handle ?? null
            }).catch(() => {})
          }
        }
        let styleEl = null
        if (typeof document !== 'undefined' && document.head) {
          styleEl = document.createElement('style')
          styleEl.setAttribute('data-antigravity-no-rewind', sessionId)
          const rawEscape = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(sessionId)
            : sessionId.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
          styleEl.textContent = `[data-conversation-session="${rawEscape}"] .dsh-rewind-action:not([data-pending-retract="true"]) { display: none !important; }`
          document.head.appendChild(styleEl)
        }
        return () => {
          active = false
          try { btnHandle?.dispose?.() } catch {}
          try { cmdHandle?.dispose?.() } catch {}
          try { styleEl?.remove?.() } catch {}
        }
      }, [isAntigravitySession, sessionId, getRewindFace, rewindFaceVersion])

      const conflict = detectCrossFamilySwitch(selection, directoryCurrent)
      const anchoredLabel = conflict?.anchoredFamily === 'antigravity'
        ? 'Antigravity ACP'
        : t('familyLockDshLabel')
      const targetLabel = conflict ? formatSelectionLabel(conflict.next, groups) : ''
      const restoreLabel = conflict ? formatSelectionLabel(conflict.lastUsed, groups) : ''
      const reasonText = conflict
        ? t('familyLockReason', { anchored: anchoredLabel, target: targetLabel || conflict.next.model })
        : ''

      React.useEffect(() => {
        if (!sessionId) return undefined
        const blocks = getConversation?.()?.blocks
        if (!blocks || typeof blocks.set !== 'function') return undefined
        if (!reasonText) {
          blocks.set(sessionId, undefined)
          return undefined
        }
        blocks.set(sessionId, { reason: reasonText })
        return () => {
          try {
            blocks.set(sessionId, undefined)
          } catch {
            // Ignore teardown errors if the session store has already been disposed.
          }
        }
      }, [sessionId, reasonText, getConversation])

      React.useEffect(() => {
        setErrorText('')
        setBusy(false)
      }, [conflict?.next?.provider, conflict?.next?.model, sessionId])

      if (!conflict || !sessionId) return null

      const directory = getModelDirectories?.()?.directoryFor?.(sessionId)
      const canRestore = typeof directory?.select === 'function'
      const restore = async () => {
        if (!canRestore || busy) return
        setBusy(true)
        setErrorText('')
        try {
          const result = await directory.select(conflict.lastUsed)
          if (result && result.ok === false) {
            setErrorText(result.error?.message || t('familyLockRestoreFailed'))
          }
        } catch (error) {
          setErrorText(String(error?.message ?? error) || t('familyLockRestoreFailed'))
        } finally {
          setBusy(false)
        }
      }

      return h('div', {
        className: 'dsh-agy-family-lock-dock',
        'data-composer-block': 'antigravity-acp-family-lock',
        role: 'status',
        'aria-live': 'polite',
      },
      h('div', { className: 'dsh-agy-family-lock-panel' },
        h('span', { className: 'dsh-agy-family-lock-dot', 'aria-hidden': true }),
        h('div', { className: 'dsh-agy-family-lock-copy' },
          h('span', { className: 'dsh-agy-family-lock-text' }, reasonText),
          errorText ? h('span', { className: 'dsh-agy-family-lock-err' }, errorText) : null),
        canRestore ? h('button', {
          type: 'button',
          className: 'dsh-agy-family-lock-btn',
          disabled: busy,
          onClick: () => { void restore() },
        }, busy ? t('familyLockRestoring') : t('familyLockRestore', { model: restoreLabel || conflict.lastUsed.model })) : null))
    }

    /** Additive composer dock pill showing 5h / 7d remaining quota with SWR refresh. */
    function ComposerQuotaPill({ useProjection, useDocumentPortal, quota, t, getModelDirectories, sessionId }) {
      const selection = useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const turnUsageMap = useProjection?.(TURN_USAGE_PROJECTION)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const activeModel = isAntigravity ? activeRoute?.model : undefined
      const snapshot = useQuotaSnapshot(quota)
      const [open, setOpen] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const lastTurnRef = React.useRef({ sessionId: undefined, signature: '' })

      const turnEntries = turnUsageMap && typeof turnUsageMap === 'object' ? Object.values(turnUsageMap) : []
      const turnSignature = turnEntries.length > 0
        ? `${turnEntries.length}:${turnEntries.reduce((sum, entry) => sum + (entry?.totalTokens ?? 0), 0)}`
        : ''

      React.useEffect(() => {
        if (!isAntigravity) {
          if (open) setOpen(false)
          return
        }
        quota.ensureLoaded()
      }, [isAntigravity, quota, open])

      React.useEffect(() => {
        if (!isAntigravity) return
        if (lastTurnRef.current.sessionId !== sessionId) {
          lastTurnRef.current = { sessionId, signature: turnSignature }
          return
        }
        if (turnSignature && turnSignature !== lastTurnRef.current.signature) {
          const hadPrevious = lastTurnRef.current.signature !== ''
          lastTurnRef.current = { sessionId, signature: turnSignature }
          if (hadPrevious) quota.maybeRefreshAfterTurn()
        }
      }, [isAntigravity, sessionId, turnSignature, quota])

      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, { align: 'end', minWidth: 320, maxWidth: 420 })
      if (!isAntigravity) return null

      const groups = snapshot.data?.groups ?? []
      const primaryGroup = selectPrimaryQuotaGroup(groups, activeModel)
      const fiveHour = primaryGroup?.buckets?.find(isFiveHourBucket)
      const weekly = primaryGroup?.buckets?.find(isWeeklyBucket)
      const visibleBuckets = (primaryGroup?.buckets ?? []).filter(bucket => isFiveHourBucket(bucket) || isWeeklyBucket(bucket))
      const minPct = visibleBuckets.length > 0
        ? Math.min(...visibleBuckets.map(bucket => Number(bucket.remainingPercent)).filter(Number.isFinite))
        : null
      const warningColor = snapshot.error
        ? 'var(--dsw-alias-state-error-primary)'
        : minPct !== null && minPct <= 10
          ? 'var(--dsw-alias-state-error-primary)'
          : minPct !== null && minPct <= 30
            ? 'var(--dsw-alias-state-warn-label)'
            : open || hovered
              ? 'var(--dsw-alias-label-secondary)'
              : 'var(--dsw-alias-label-tertiary)'
      const parts = []
      if (fiveHour) parts.push(`5h ${fiveHour.remainingPercent}%`)
      if (weekly) parts.push(`7d ${weekly.remainingPercent}%`)
      const pillText = parts.length > 0
        ? parts.join(' · ')
        : snapshot.status === 'loading' || snapshot.refreshing
          ? `${t('quotaPillLabel')} …`
          : snapshot.error
            ? t('quotaPillError')
            : t('quotaPillLabel')
      const tooltipLines = [`${t('quotaTitle')}: ${pillText}`]
      for (const bucket of visibleBuckets) {
        const reset = formatQuotaReset(bucket.resetTime, t)
        tooltipLines.push(`${quotaBucketLabel(bucket, t)}: ${reset || `${bucket.remainingPercent}%`}`)
      }

      const buttonStyle = {
        background: open || hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        color: warningColor,
      }

      return h('span', { ref: rootRef, style: { display: 'inline-flex', alignItems: 'center', minWidth: 0 }, 'data-composer-stat': 'antigravity-acp-quota' },
        h('button', {
          type: 'button',
          className: 'dsh-agy-acp-quota-pill',
          style: buttonStyle,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': `${t('quotaTitle')}: ${pillText}`,
          title: open ? undefined : tooltipLines.join('\n'),
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: () => setOpen(current => !current),
        }, h(QuotaIcon), h('span', null, pillText)),
        open ? h(PortalOverlay, { useDocumentPortal },
          h('div', { ref: panelRef, role: 'dialog', 'aria-label': t('quotaTitle'), style: popoverPanelStyle(pos, 320, 420) },
            h('div', {
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px',
                marginBottom: '8px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500,
              },
            },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h(QuotaIcon), t('quotaTitle')),
            h('button', {
              type: 'button',
              disabled: snapshot.refreshing,
              onClick: () => quota.refresh(),
              style: {
                border: 0, padding: 0, background: 'transparent', font: 'inherit', fontSize: '12px',
                color: snapshot.refreshing ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-state-business-primary)',
                cursor: snapshot.refreshing ? 'default' : 'pointer',
              },
            }, snapshot.refreshing ? t('quotaRefreshing') : t('quotaRefresh'))),
            snapshot.status === 'loading' && !snapshot.data ? h('p', { style: { margin: 0, color: 'var(--dsw-alias-label-tertiary)' } }, t('quotaLoading')) : null,
            snapshot.error ? h('p', { style: { margin: '0 0 8px', color: 'var(--dsw-alias-state-error-primary)' } }, snapshot.error) : null,
            groups.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
              groups.map((group, idx) => {
                const isActive = primaryGroup && group.name === primaryGroup.name
                return h('div', {
                  key: group.name,
                  style: idx > 0 ? { paddingTop: '10px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } : undefined,
                },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: '6px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } },
                  h('span', null, group.name),
                  isActive ? h('span', { style: { fontSize: '11px', padding: '0 6px', borderRadius: '999px', background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)', fontWeight: 400 } }, t('quotaActiveGroup')) : null),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                  orderQuotaBuckets(group.buckets).map(bucket => {
                    const resetText = formatQuotaReset(bucket.resetTime, t)
                    return h('div', { key: bucket.id, style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', fontVariantNumeric: 'tabular-nums' } },
                        h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, quotaBucketLabel(bucket, t)),
                        h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, `${bucket.remainingPercent}%`)),
                      h('div', { 'aria-hidden': true, style: { height: '5px', borderRadius: '999px', background: 'var(--dsw-alias-border-l2)', overflow: 'hidden' } },
                        h('div', { style: { height: '100%', width: `${Math.max(0, Math.min(100, bucket.remainingPercent))}%`, borderRadius: '999px', background: 'var(--dsw-alias-brand-primary)' } })),
                      resetText ? h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' } }, resetText) : null)
                  })))
              })) : null,
            snapshot.data?.fetchedAt ? h('p', { style: { margin: '10px 0 0', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } },
              `${t('quotaUpdatedAt', { time: formatClockTime(snapshot.data.fetchedAt) })}${snapshot.stale ? t('quotaStaleTag') : ''}`) : null),
        ) : null,
      )
    }

    /** Additive assistant-action entry disclosing true multi-step Antigravity per-turn usage. */
    function AssistantTurnUsageAction({ messageId, useProjection, useDocumentPortal, useChatSettings, t }) {
      const usage = useProjection?.(TURN_USAGE_PROJECTION, map => (map && messageId ? map[messageId] : undefined))
      const mode = useChatSettings?.(snapshot => snapshot?.value?.performanceUsage) ?? 'detailed'
      const [open, setOpen] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const visible = mode === 'detailed' && Boolean(usage)

      React.useEffect(() => { if (!visible && open) setOpen(false) }, [visible, open])
      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, { align: 'start', minWidth: 300, maxWidth: 440 })
      if (!visible) return null

      const exactCount = value => t('usageCount', { count: formatExactTokens(value) })
      const compactTotal = t('usageCount', { count: formatCompactTokens(usage.totalTokens) })
      const triggerLabel = t('turnUsageConsumed', { total: compactTotal })
      const promptTokens = Math.max(0, usage.totalTokens - usage.outputTokens)
      const cacheHit = usage.cacheReadTokens === undefined
        ? null
        : formatCacheHitPercent(usage.cacheReadTokens, promptTokens, 1)
      const routeText = usage.route ? `${usage.route.provider}/${usage.route.model}` : ''
      const outputContent = usage.reasoningTokens !== undefined
        ? [exactCount(usage.outputTokens), h('span', { key: 'r', style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('turnUsageReasoning', { tokens: exactCount(usage.reasoningTokens) }))]
        : exactCount(usage.outputTokens)
      const rows = [
        routeText && [t('turnUsageModel'), routeText],
        cacheHit !== null && [t('usageCacheHit'), `${cacheHit}%`],
        [t('usageInput'), exactCount(usage.uncachedInputTokens)],
        usage.cacheReadTokens !== undefined && [t('usageCacheRead'), exactCount(usage.cacheReadTokens)],
        usage.cacheWriteTokens !== undefined && [t('usageCacheWrite'), exactCount(usage.cacheWriteTokens)],
        [t('usageOutput'), outputContent],
      ].filter(Boolean)

      return h('span', { ref: rootRef, 'data-antigravity-turn-usage': 'true', style: { display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '5px', height: '24px', padding: '0 6px',
            border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
            background: open || hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            color: open || hovered ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
            font: 'inherit', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: 'pointer',
          },
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': triggerLabel,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: () => setOpen(current => !current),
        }, h(DatabaseIcon), h('span', null, triggerLabel)),
        open ? h(PortalOverlay, { useDocumentPortal },
          h('div', { ref: panelRef, role: 'dialog', 'aria-label': t('turnUsageTitle'), style: popoverPanelStyle(pos, 300, 440) },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '16px', marginBottom: '8px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h(DatabaseIcon), t('turnUsageTitle')),
              h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, exactCount(usage.totalTokens))),
            h('dl', { style: { display: 'grid', gridTemplateColumns: 'minmax(76px, auto) minmax(0, 1fr)', gap: '6px 16px', margin: 0, paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
              rows.flatMap(([label, val], idx) => [
                h('dt', { key: `dt-${idx}`, style: { margin: 0, color: 'var(--dsw-alias-label-tertiary)' } }, label),
                h('dd', { key: `dd-${idx}`, style: { margin: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' } }, val),
              ])),
            usage.orchestrator && (usage.orchestrator.planner || usage.orchestrator.executor)
              ? h('div', { 'data-antigravity-turn-orchestrator': 'true', style: { marginTop: '10px', paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '6px' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' } },
                    h('span', null, t('orchTurnBreakdownTitle')),
                    h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 } }, usage.orchestrator.telemetrySource === 'transcript' ? t('orchSourceExact') : t('orchSourceAcp'))),
                  ['planner', 'executor'].map(roleKey => {
                    const role = usage.orchestrator[roleKey]
                    if (!role) return null
                    const roleLabel = roleKey === 'planner' ? t('orchRolePlanner') : t('orchRoleExecutor')
                    const shortModel = shortOrchestratorModel(role.model)
                    const hitPct = role.lastCacheHitPct ?? role.avgCacheHitPct
                    return h('div', { key: roleKey, style: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px', lineHeight: '16px', fontVariantNumeric: 'tabular-nums' } },
                      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                        h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, `${roleLabel}${shortModel ? ` · ${shortModel}` : ''}`),
                        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                          role.coldPrefills > 0
                            ? h('span', { style: { color: 'var(--dsw-alias-state-warn-label)' } }, t('orchTurnColdBadge', { count: role.coldPrefills }))
                            : null,
                          hitPct !== undefined && hitPct !== null
                            ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `${t('usageCacheHit')} ${hitPct}%`)
                            : null)),
                      h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('orchTurnRoleStats', {
                        steps: role.steps ?? 0,
                        inTok: formatCompactTokens(role.uncachedInputTokens ?? 0),
                        cacheTok: formatCompactTokens(role.cacheReadTokens ?? 0),
                        outTok: formatCompactTokens(role.outputTokens ?? 0),
                      })))
                  }))
              : null,
            h('p', { style: { margin: '10px 0 0', paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' } }, t('turnUsageExplain'))),
        ) : null,
      )
    }

    function formatActivityDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return ''
      if (ms < 1000) return `${Math.round(ms)}ms`
      if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
      const minutes = Math.floor(ms / 60_000)
      const seconds = Math.round((ms % 60_000) / 1000)
      return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
    }

    function toolActivityStatusText(t, data) {
      if (data?.ended === true && data.status !== 'completed' && data.status !== 'failed') {
        return t('toolActivityInterrupted')
      }
      switch (data?.status) {
        case 'pending': return t('toolActivityPending')
        case 'in_progress': return t('toolActivityRunning')
        case 'completed': return t('toolActivityCompleted')
        case 'failed': return t('toolActivityFailed')
        default: return t('toolActivityUnknown')
      }
    }

    function toolActivityStatusColor(data) {
      if (data?.ended === true && data.status !== 'completed' && data.status !== 'failed') {
        return 'var(--dsw-alias-state-warn-label)'
      }
      if (data?.status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (data?.status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (data?.status === 'in_progress') return 'var(--dsw-alias-brand-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    function toolActivityContentText(content) {
      if (!Array.isArray(content)) return ''
      return content.map(item => {
        if (item?.type === 'text') return item.text
        if (item?.type === 'diff') {
          const parts = [`diff: ${item.path}`]
          if (item.oldText) {
            parts.push(item.oldText.split(/\r?\n/).map(line => `- ${line}`).join('\n'))
          }
          if (item.newText) {
            parts.push(item.newText.split(/\r?\n/).map(line => `+ ${line}`).join('\n'))
          }
          return parts.join('\n')
        }
        if (item?.type === 'terminal') return `terminal: ${item.terminalId}`
        if (item?.type === 'session') return `session: ${item.sessionId}`
        if (item?.type === 'content') return `[${item.contentType || 'content'}]`
        return `[${item?.contentType || item?.type || 'content'}]`
      }).filter(Boolean).join('\n')
    }

    const POSIX_HOME_PREFIX_RE = new RegExp('(^|[\\s"\'`(=:])\\/(?:Users|home)\\/[^/\\s"\'`)]+\\/', 'g')
    const WIN_HOME_PREFIX_RE = new RegExp('(^|[\\s"\'`(=:])[A-Za-z]:\\\\Users\\\\[^\\\\\\s"\'`)]+\\\\', 'g')

    function shortenHomePaths(value) {
      if (typeof value !== 'string' || !value) return ''
      return value
        .replace(POSIX_HOME_PREFIX_RE, '$1~/')
        .replace(WIN_HOME_PREFIX_RE, '$1~\\')
    }

    function formatDisplayPath(rawPath, cwd) {
      if (typeof rawPath !== 'string' || !rawPath) return ''
      const normalizedPath = rawPath.trim()
      if (typeof cwd === 'string' && cwd.trim()) {
        const cleanCwd = cwd.trim().replace(/[\\/]+$/, '')
        if (cleanCwd && (normalizedPath.startsWith(`${cleanCwd}/`) || normalizedPath.startsWith(`${cleanCwd}\\`))) {
          return normalizedPath.slice(cleanCwd.length + 1)
        }
      }
      return shortenHomePaths(normalizedPath)
    }

    function firstLocationLabel(locations, cwd) {
      if (!Array.isArray(locations) || locations.length === 0) return ''
      const first = locations[0]
      if (!first || typeof first.path !== 'string' || !first.path.trim()) return ''
      const shortPath = formatDisplayPath(first.path, cwd)
      return Number.isSafeInteger(first.line) && first.line >= 0 ? `${shortPath}:${first.line}` : shortPath
    }

    function stripActionPrefix(text, category) {
      if (typeof text !== 'string') return ''
      const trimmed = text.trim()
      if (!trimmed) return ''
      if (category === 'read') return trimmed.replace(/^(?:read(?:\s+file)?|view(?:\s+file)?|读取)\s*[:·-]?\s*/i, '').trim()
      if (category === 'edit') return trimmed.replace(/^(?:edit(?:\s+file)?|write(?:\s+file)?|update|patch|编辑|写入)\s*[:·-]?\s*/i, '').trim()
      if (category === 'search') return trimmed.replace(/^(?:search|grep|find|glob|搜索|查找)\s*[:·-]?\s*/i, '').trim()
      if (category === 'execute') return trimmed.replace(/^(?:run(?:\s+command)?|execute|shell|bash|运行命令|执行)\s*[:·-]?\s*/i, '').trim()
      return trimmed
    }

    function classifyToolPresentation(data, t, cwd) {
      const kind = typeof data?.kind === 'string' ? data.kind.trim().toLowerCase() : ''
      const name = typeof data?.name === 'string' ? data.name.trim() : ''
      const title = typeof data?.title === 'string' ? data.title.trim() : ''
      const inputSummary = typeof data?.inputSummary === 'string' ? data.inputSummary.trim() : ''
      const hasDiff = Array.isArray(data?.content) && data.content.some(item => item?.type === 'diff')
      const isMcp = /^(?:mcp_|mcp\s+tool\b)/i.test(name) || /^(?:mcp_|mcp\s+tool\b)/i.test(title)

      let category = 'tool'
      if (isMcp) {
        category = 'tool'
      } else if (kind === 'execute' || /^(?:run_command|bash|shell|exec|terminal)/i.test(name)) {
        category = 'execute'
      } else if (kind === 'read' || /^(?:read_file|view_file|read_resource|read_terminal)$/i.test(name)) {
        category = 'read'
      } else if (kind === 'edit' || kind === 'write' || kind === 'delete' || hasDiff || /^(?:edit_file|write_file|replace_|apply_patch|write_to_file)/i.test(name)) {
        category = 'edit'
      } else if (kind === 'search' || /^(?:search|grep|glob|find_by_name|list_dir)/i.test(name)) {
        category = 'search'
      } else if (kind === 'fetch' || /^(?:search_web|web_fetch|read_url|fetch)/i.test(name)) {
        category = 'fetch'
      }

      const verbMap = {
        read: t('toolActionRead'),
        edit: t('toolActionEdit'),
        search: t('toolActionSearch'),
        execute: t('toolActionExecute'),
        fetch: t('toolActionFetch'),
        tool: t('toolActionTool'),
      }
      const verb = verbMap[category] || t('toolActionTool')
      const locTarget = firstLocationLabel(data?.locations, cwd)
      const shortInput = formatDisplayPath(inputSummary, cwd)
      const shortTitle = formatDisplayPath(title, cwd)
      const cleanTitle = stripActionPrefix(shortTitle, category)

      let toolName = ''
      let target = ''
      if (category === 'tool') {
        toolName = name || cleanTitle || (typeof data?.toolCallId === 'string' ? data.toolCallId : '')
        const candidateTarget = shortInput || locTarget || (cleanTitle && cleanTitle !== toolName ? cleanTitle : '')
        if (candidateTarget && candidateTarget !== toolName) target = candidateTarget
      } else if (category === 'read' || category === 'edit') {
        target = locTarget || shortInput || cleanTitle || name
      } else if (category === 'execute') {
        target = shortInput || cleanTitle || name
      } else {
        target = shortInput || cleanTitle || locTarget || name
      }

      return { category, verb, toolName, target }
    }

    function ToolCategoryIcon({ category, color }) {
      const base = {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: color || 'currentColor',
        strokeWidth: 1.35,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: '0 0 auto' },
      }
      if (category === 'read') {
        return h('svg', base,
          h('rect', { x: 3, y: 2.25, width: 10, height: 11.5, rx: 1.5 }),
          h('path', { d: 'M5.5 5.75h5M5.5 8.25h5M5.5 10.75h3.25' }))
      }
      if (category === 'edit') {
        return h('svg', base,
          h('path', { d: 'M10.8 2.8l2.4 2.4-7.2 7.2-2.8.6.6-2.8 7-7.4z' }),
          h('path', { d: 'M9.2 4.4l2.4 2.4' }))
      }
      if (category === 'search') {
        return h('svg', base,
          h('circle', { cx: 7.25, cy: 7.25, r: 4.25 }),
          h('path', { d: 'M10.5 10.5l2.75 2.75' }))
      }
      if (category === 'execute') {
        return h('svg', base,
          h('path', { d: 'M2.75 4.75L6 8l-3.25 3.25' }),
          h('path', { d: 'M8 11.25h5.25' }))
      }
      if (category === 'fetch') {
        return h('svg', base,
          h('circle', { cx: 8, cy: 8, r: 5.5 }),
          h('path', { d: 'M2.75 8h10.5M8 2.5c1.6 1.6 2.25 3.5 2.25 5.5S9.6 11.9 8 13.5M8 2.5C6.4 4.1 5.75 6 5.75 8S6.4 11.9 8 13.5' }))
      }
      // Default sparkle icon for MCP / general tool calls.
      return h('svg', base,
        h('path', { d: 'M8 2.25l1.2 3.3 3.3 1.2-3.3 1.2L8 11.25l-1.2-3.3-3.3-1.2 3.3-1.2L8 2.25z' }),
        h('path', { d: 'M12.5 10.75l.5 1.25 1.25.5-1.25.5-.5 1.25-.5-1.25-1.25-.5 1.25-.5.5-1.25z' }))
    }

    function toolCategoryIconColor(data) {
      if (data?.ended === true && data.status !== 'completed' && data.status !== 'failed') {
        return 'var(--dsw-alias-state-warn-label)'
      }
      if (data?.status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (data?.status === 'in_progress' || data?.status === 'pending') return 'var(--dsw-alias-brand-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    function renderDiffPreview(item, key, { cwd, openFile } = {}) {
      const oldLines = typeof item.oldText === 'string' && item.oldText ? item.oldText.split(/\r?\n/) : []
      const newLines = typeof item.newText === 'string' && item.newText ? item.newText.split(/\r?\n/) : []
      const displayPath = formatDisplayPath(item.path, cwd)
      return h('div', {
        key,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '2px',
          fontFamily: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)',
          lineHeight: '1.45',
        },
      },
      typeof openFile === 'function' && typeof item.path === 'string' && item.path.trim()
        ? h('button', {
            type: 'button',
            className: 'dsh-agy-file-link-btn',
            onClick: () => openFile(item.path, Number.isSafeInteger(item.line) ? { line: item.line } : undefined),
          }, displayPath)
        : h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, displayPath),
      oldLines.map((line, idx) => h('div', {
        key: `old-${idx}`,
        style: {
          padding: '0 4px',
          borderRadius: '3px',
          background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)',
          color: 'var(--dsw-alias-state-error-primary)',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        },
      }, `- ${line}`)),
      newLines.map((line, idx) => h('div', {
        key: `new-${idx}`,
        style: {
          padding: '0 4px',
          borderRadius: '3px',
          background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
          color: 'var(--dsw-alias-state-success-primary)',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        },
      }, `+ ${line}`)))
    }

    const TOOL_STYLE_ID = 'dsh-agy-tool-styles'
    const toolStyles = `
      .dsh-agy-tool-root { margin: 1px 0; color: var(--dsw-alias-label-tertiary); }
      .dsh-agy-tool-row {
        display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0;
        min-height: calc(24px + var(--dsh-content-font-delta, 0px));
        padding: 0; border: none; background: transparent; color: inherit; font: inherit;
        font-size: var(--dsh-content-font-size-secondary, 13px);
        line-height: calc(24px + var(--dsh-content-font-delta, 0px));
        text-align: left; cursor: default; transition: color 100ms ease;
      }
      .dsh-agy-tool-row[data-expandable="true"] { cursor: pointer; }
      @media (hover: hover) {
        .dsh-agy-tool-row:hover { color: var(--dsw-alias-label-secondary); }
        .dsh-agy-tool-row[data-expandable="true"]:hover .dsh-agy-tool-icon { opacity: 0; }
        .dsh-agy-tool-row[data-expandable="true"]:hover .dsh-agy-tool-chevron { opacity: 1; }
      }
      .dsh-agy-tool-row[aria-expanded="true"] { color: var(--dsw-alias-label-secondary); }
      .dsh-agy-tool-row[aria-expanded="true"] .dsh-agy-tool-icon,
      .dsh-agy-tool-row[data-expandable="true"]:focus-visible .dsh-agy-tool-icon { opacity: 0; }
      .dsh-agy-tool-row[aria-expanded="true"] .dsh-agy-tool-chevron,
      .dsh-agy-tool-row[data-expandable="true"]:focus-visible .dsh-agy-tool-chevron { opacity: 1; }
      .dsh-agy-tool-leading {
        position: relative; flex: none;
        width: calc(16px + var(--dsh-content-font-delta, 0px));
        height: calc(16px + var(--dsh-content-font-delta, 0px));
        display: inline-flex; align-items: center; justify-content: center;
      }
      .dsh-agy-tool-icon, .dsh-agy-tool-chevron {
        position: absolute; inset: 0; display: inline-flex; align-items: center; justify-content: center;
        transition: opacity 100ms ease;
      }
      .dsh-agy-tool-icon { opacity: 1; }
      .dsh-agy-tool-chevron { opacity: 0; }
      .dsh-agy-tool-verb { flex: 0 0 auto; font-weight: 400; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .dsh-agy-tool-dot {
        flex: none; width: 2px; height: 2px; border-radius: 1px;
        margin: 0 2px; background: var(--dsw-alias-label-caption);
      }
      .dsh-agy-tool-name {
        flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-agy-tool-target {
        flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: inherit;
      }
      .dsh-agy-tool-target[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
      .dsh-agy-tool-target[data-tone="warn"] { color: var(--dsw-alias-state-warn-label); }
      .dsh-agy-tool-trail {
        flex: 0 0 auto; margin-left: auto; padding-left: 8px; white-space: nowrap;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
        font-variant-numeric: tabular-nums;
      }
      .dsh-agy-tool-io-card {
        margin: 4px 0 6px 22px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg, 10px);
        background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
        font: var(--dsw-font-markdown-code-block-small, 12px/1.5 var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace));
        overflow: hidden;
      }
      .dsh-agy-tool-io-section {
        display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: 14px; align-items: baseline;
        padding: 8px 12px; max-height: 160px; overflow-y: auto;
      }
      .dsh-agy-tool-io-section + .dsh-agy-tool-io-section {
        border-top: 0.5px solid var(--dsw-alias-border-l2);
      }
      .dsh-agy-tool-io-label {
        position: sticky; top: 0; align-self: start;
        font-family: var(--ds-font-family-sans, inherit);
        font-size: var(--dsh-code-font-size, 11px);
        line-height: calc(16px + var(--dsh-code-font-delta, 0px));
        color: var(--dsw-alias-label-caption);
        user-select: none;
      }
      .dsh-agy-tool-io-body {
        min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere;
        color: var(--dsw-alias-label-secondary);
      }
      .dsh-agy-tool-io-body[data-mono="true"] {
        font-family: var(--ds-font-family-code, var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace));
      }
      .dsh-agy-tool-io-body[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
      .dsh-agy-model-switch {
        display: flex; align-items: center; gap: 8px; margin: 8px 0;
        color: var(--dsw-alias-label-tertiary);
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 20px; min-width: 0;
      }
      .dsh-agy-model-switch-line {
        flex: 1 1 20px; height: 0.5px; background: var(--dsw-alias-border-l2);
      }
      .dsh-agy-model-switch-pill {
        display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-width: 0;
        padding: 1px 10px; border-radius: 999px;
        border: 0.5px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-layer-2, transparent);
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-agy-model-switch-text {
        min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .dsh-agy-model-switch-target { color: var(--dsw-alias-label-secondary); font-weight: 500; }
      .dsh-agy-model-switch-mode {
        flex: none; padding: 0 5px; border-radius: 4px; font-size: 11px; line-height: 16px;
        background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
      }
      .dsh-agy-card-root {
        margin: 2px 0; color: var(--dsw-alias-label-secondary);
        font-size: var(--dsh-content-font-size-secondary, 13px);
        line-height: calc(22px + var(--dsh-content-font-delta, 0px));
      }
      .dsh-agy-card-header {
        display: flex; align-items: center; gap: 6px; width: 100%;
        min-height: calc(24px + var(--dsh-content-font-delta, 0px));
        padding: 0; border: none; background: transparent; color: inherit; font: inherit;
        font-size: var(--dsh-content-font-size-secondary, 13px);
        line-height: calc(24px + var(--dsh-content-font-delta, 0px));
        text-align: left; cursor: pointer;
      }
      .dsh-agy-card-body {
        margin: 4px 0 6px 20px; padding: 8px 12px;
        border: 0.5px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-lg, 10px);
        background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 18px; color: var(--dsw-alias-label-secondary);
        display: flex; flex-direction: column; gap: 5px;
      }
      .dsh-agy-handoff-card {
        margin: 4px 0; border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: var(--dsw-radius-md, 8px);
        background: var(--dsw-alias-bg-layer-2, transparent);
        overflow: hidden;
      }
      .dsh-agy-handoff-card[data-direction="to-executor"] {
        border-left: 2px solid var(--dsw-alias-brand-primary);
      }
      .dsh-agy-handoff-card[data-direction="to-planner"] {
        border-left: 2px solid var(--dsw-alias-state-warn-label);
      }
      .dsh-agy-handoff-header {
        display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0;
        padding: 6px 10px; border: none; background: transparent; color: inherit; font: inherit;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 18px; text-align: left; cursor: pointer;
      }
      .dsh-agy-handoff-header:hover {
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .dsh-agy-handoff-dir {
        flex: none; padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 16px; font-weight: 500;
        background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
      }
      .dsh-agy-handoff-title {
        flex: none; font-weight: 500; color: var(--dsw-alias-label-primary);
      }
      .dsh-agy-handoff-summary {
        flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-agy-handoff-ctx {
        flex: none; padding: 0 5px; border-radius: 4px; font-size: 11px; line-height: 16px;
        border: 0.5px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .dsh-agy-handoff-body {
        padding: 8px 12px 10px; border-top: 0.5px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2));
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 18px; color: var(--dsw-alias-label-secondary);
        white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow-y: auto;
      }
      .dsh-agy-handoff-meta {
        margin-top: 6px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary);
      }
      .dsh-agy-commands-list {
        display: flex; flex-direction: column; gap: 4px;
        max-height: 220px; overflow-y: auto; padding-right: 2px;
      }
      .dsh-agy-command-row {
        display: flex; gap: 8px; align-items: baseline;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 18px;
      }
      .dsh-agy-command-name {
        flex: 0 0 auto;
        font-family: var(--ds-font-family-code, var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace));
        font-size: var(--dsh-code-font-size, 11px);
        color: var(--dsw-alias-label-primary);
      }
      .dsh-agy-file-link { cursor: pointer; }
      .dsh-agy-file-link:hover, .dsh-agy-file-link:focus-visible { text-decoration: underline; outline: none; }
      .dsh-agy-file-link-btn {
        border: 0; padding: 0; background: transparent; font: inherit; font-weight: 500;
        color: var(--dsw-alias-label-secondary); text-align: left; cursor: pointer;
      }
      .dsh-agy-file-link-btn:hover, .dsh-agy-file-link-btn:focus-visible { text-decoration: underline; outline: none; color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-sandbox-chip {
        display: inline-flex; align-items: center; gap: 5px; box-sizing: border-box;
        height: 28px; padding: 0 8px;
        border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 6px);
        background: transparent; color: var(--dsw-alias-label-tertiary);
        font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; cursor: pointer;
      }
      .dsh-agy-acp-sandbox-chip[aria-pressed='true'] {
        border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, var(--dsw-alias-interactive-bg-hover));
        color: var(--dsw-alias-state-business-primary);
      }
      @media (hover: hover) {
        .dsh-agy-acp-sandbox-chip[aria-pressed='false']:not(:disabled):hover {
          background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
        }
      }
      .dsh-agy-acp-sandbox-chip:disabled { cursor: default; }
      .dsh-agy-acp-sandbox-chip[aria-busy='true'] { cursor: wait; }
      .dsh-agy-acp-quota-pill {
        display: inline-flex; align-items: center; gap: 5px; box-sizing: border-box;
        height: 28px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-sm, 6px);
        background: transparent; font: inherit;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 20px; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
      }
      @container (max-width: 560px) {
        .dsh-agy-acp-sandbox-chip { padding: 0 6px; gap: 4px; }
        .dsh-agy-acp-quota-pill { padding: 0 6px; gap: 4px; }
      }
      @container (max-width: 460px) {
        .dsh-agy-acp-sandbox-label { display: none; }
      }
      @keyframes dsh-agy-acp-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
      .dsh-agy-acp-status-dot.is-pulsing { animation: dsh-agy-acp-pulse 1.4s ease-in-out infinite; }
      [data-clock="end"]:has([data-antigravity-turn-usage="true"]) > span:last-child > span:has(> button[aria-haspopup="dialog"]) {
        display: none;
      }
      .dsh-agy-family-lock-dock {
        box-sizing: border-box; flex: none;
        width: calc(100% - var(--dsh-composer-side-clearance, 32px) * 2 - var(--dsh-composer-dock-inset, 12px) * 2);
        max-width: calc(var(--dsh-composer-card-max-width, 768px) - var(--dsh-composer-dock-inset, 12px) * 2);
        margin: 0 auto calc(0px - var(--dsh-composer-stack-gap, 8px) - 3px);
        padding: 0 var(--dsh-composer-dock-inset, 12px);
      }
      .dsh-agy-family-lock-panel {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        padding: 7px 12px 10px;
        border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-label) 40%, var(--dsw-alias-border-l2));
        border-bottom: none;
        border-radius: var(--dsw-radius-lg, 12px) var(--dsw-radius-lg, 12px) 0 0;
        background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2));
        backdrop-filter: var(--dsw-menu-backdrop-filter, none);
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: 18px;
        color: var(--dsw-alias-label-secondary);
      }
      .dsh-agy-family-lock-dot {
        width: 6px; height: 6px; border-radius: 50%; flex: none;
        background: var(--dsw-alias-state-warn-label);
      }
      .dsh-agy-family-lock-copy {
        flex: 1 1 200px; min-width: 0; display: flex; flex-direction: column; gap: 2px;
      }
      .dsh-agy-family-lock-text { overflow-wrap: anywhere; }
      .dsh-agy-family-lock-err { font-size: 11px; color: var(--dsw-alias-state-error-primary); }
      .dsh-agy-family-lock-btn {
        flex: 0 0 auto; margin-left: auto;
        height: 24px; padding: 0 10px;
        border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent);
        border-radius: var(--dsw-radius-sm, 6px);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
        color: var(--dsw-alias-state-business-primary);
        font: inherit; font-size: 12px; font-weight: 500; white-space: nowrap; cursor: pointer;
      }
      .dsh-agy-family-lock-btn:disabled { opacity: 0.6; cursor: default; }
    `

    function ensureToolStyles() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById(TOOL_STYLE_ID)) return
      const el = document.createElement('style')
      el.id = TOOL_STYLE_ID
      el.textContent = toolStyles
      document.head.appendChild(el)
    }

    function formatMcpToolLabel(name) {
      if (typeof name !== 'string' || !name.startsWith('mcp_')) return name
      const rest = name.slice(4)
      if (rest.startsWith('agy-fast_fast_')) return `agy-fast · ${rest.slice('agy-fast_fast_'.length)}`
      if (rest.startsWith('dsh_tools_')) return `dsh_tools · ${rest.slice('dsh_tools_'.length)}`
      if (rest.startsWith('dsh_subagents_')) return `dsh_subagents · ${rest.slice('dsh_subagents_'.length)}`
      const idx = rest.indexOf('_')
      if (idx > 0 && idx < rest.length - 1) return `${rest.slice(0, idx)} · ${rest.slice(idx + 1)}`
      return rest
    }

    function ToolChevronIcon({ open }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 100ms ease' },
      }, h('path', { d: 'M6 4l4 4-4 4' }))
    }

    function normalizeDedupText(text) {
      return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
    }

    function resolveHandoffData(data) {
      if (data?.orchestratorHandoff && typeof data.orchestratorHandoff === 'object') {
        return data.orchestratorHandoff
      }
      const lowerName = typeof data?.name === 'string' ? data.name.trim().toLowerCase() : ''
      if (lowerName === 'exit_plan_mode') {
        return {
          direction: 'to-executor',
          ...(typeof data.inputSummary === 'string' && data.inputSummary ? { summary: data.inputSummary } : {}),
        }
      }
      if (lowerName === 'enter_plan_mode') {
        return {
          direction: 'to-planner',
          ...(typeof data.inputSummary === 'string' && data.inputSummary ? { reason: data.inputSummary } : {}),
        }
      }
      return null
    }

    /** Read-only chat row for an ACP tool snapshot. Never executes or approves anything. */
    function ToolActivityRow({ node, t, cwd, openFile, useDisclosure, usePresentation, stepRunsGrouped }) {
      const data = node?.data
      const isRunning = data?.ended !== true && (data?.status === 'in_progress' || data?.status === 'pending')
      const isFailed = data?.status === 'failed'
      const isInterrupted = data?.ended === true && data?.status !== 'completed' && data?.status !== 'failed'
      const [localOpen, setLocalOpen] = React.useState(false)
      const disclosure = typeof useDisclosure === 'function' ? useDisclosure() : null
      const verboseOpen = typeof usePresentation === 'function' ? Boolean(usePresentation(policy => policy?.mode === 'verbose')) : false
      const open = verboseOpen || (disclosure ? Boolean(disclosure.expanded) : localOpen)
      const toggleOpen = () => {
        if (verboseOpen) return
        if (disclosure) disclosure.toggle()
        else setLocalOpen(current => !current)
      }
      if (!data || typeof data !== 'object') return null

      const handoff = resolveHandoffData(data)
      if (handoff) {
        const toExecutor = handoff.direction !== 'to-planner'
        const dirLabel = toExecutor ? t('orchHandoffDirToExecutor') : t('orchHandoffDirToPlanner')
        const titleLabel = toExecutor ? t('orchHandoffToExecutor') : t('orchHandoffToPlanner')
        const summaryLine = toExecutor ? (handoff.summary || data.inputSummary || '') : (handoff.reason || data.inputSummary || '')
        const nonDiffText = toolActivityContentText((Array.isArray(data.content) ? data.content : []).filter(item => item?.type !== 'diff'))
        const bodyText = toExecutor
          ? (handoff.planPreview || handoff.summary || data.inputSummary || nonDiffText || '')
          : (handoff.reason || data.inputSummary || nonDiffText || '')
        const hasBody = Boolean(bodyText || data.error)
        const duration = Number(data.durationMs)
        const ctxChip = Number.isSafeInteger(handoff.contextUsed) && handoff.contextUsed > 0
          ? t('orchHandoffContextChip', { tokens: formatCompactTokens(handoff.contextUsed) })
          : ''

        return h('div', {
          className: 'dsh-agy-tool-root',
          'data-antigravity-tool-activity': 'handoff',
          'data-handoff-direction': handoff.direction,
          'data-grouped': stepRunsGrouped ? 'true' : undefined,
        },
        h('div', { className: 'dsh-agy-handoff-card', 'data-direction': handoff.direction },
          h('button', {
            type: 'button',
            className: 'dsh-agy-handoff-header',
            'aria-expanded': hasBody ? open : undefined,
            title: hasBody ? t(open ? 'toolActivityHideDetails' : 'toolActivityShowDetails') : undefined,
            onClick: hasBody && !verboseOpen ? toggleOpen : undefined,
          },
          h('span', { style: { flex: 'none', display: 'inline-flex', alignItems: 'center', color: 'var(--dsw-alias-label-tertiary)' } },
            h(ToolChevronIcon, { open })),
          h('span', { className: 'dsh-agy-handoff-dir' }, dirLabel),
          h('span', { className: 'dsh-agy-handoff-title' }, titleLabel),
          summaryLine ? h('span', { className: 'dsh-agy-handoff-summary' }, summaryLine) : null,
          ctxChip ? h('span', { className: 'dsh-agy-handoff-ctx' }, ctxChip) : null,
          isRunning || isFailed || isInterrupted
            ? h('span', { className: 'dsh-agy-tool-trail', style: { color: toolActivityStatusColor(data) } }, toolActivityStatusText(t, data))
            : Number.isFinite(duration) && duration >= 1000
              ? h('span', { className: 'dsh-agy-tool-trail', style: { color: 'var(--dsw-alias-label-tertiary)' } }, formatActivityDuration(duration))
              : null),
          open
            ? h('div', { className: 'dsh-agy-handoff-body' },
                data.error ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary)', marginBottom: bodyText ? '6px' : 0 } }, data.error) : null,
                bodyText ? h('div', null, bodyText) : h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('orchHandoffEmpty')),
                toExecutor && Number.isSafeInteger(handoff.planChars) && handoff.planPreview && handoff.planChars > handoff.planPreview.length
                  ? h('div', { className: 'dsh-agy-handoff-meta' }, t('orchHandoffTruncated', { shown: handoff.planPreview.length, total: handoff.planChars }))
                  : null)
            : null))
      }

      const presentation = classifyToolPresentation(data, t, cwd)
      const displayToolName = presentation.toolName ? formatMcpToolLabel(presentation.toolName) : ''
      const statusText = toolActivityStatusText(t, data)
      const duration = Number(data.durationMs)
      const contentItems = Array.isArray(data.content) ? data.content : []
      const diffItems = contentItems.filter(item => item?.type === 'diff')
      const nonDiffText = toolActivityContentText(contentItems.filter(item => item?.type !== 'diff'))
      const locations = Array.isArray(data.locations)
        ? data.locations.filter(location => location && typeof location.path === 'string' && location.path.trim())
        : []
      const primaryLoc = (presentation.category === 'read' || presentation.category === 'edit') ? locations[0] : undefined
      const normNonDiff = normalizeDedupText(nonDiffText)
      const normOutSummary = normalizeDedupText(data.outputSummary)
      const normError = normalizeDedupText(data.error)
      const rows = []
      if (data.inputSummary) rows.push({ label: t('toolActivityInput'), text: formatDisplayPath(data.inputSummary, cwd), mono: presentation.category === 'execute' })
      if (diffItems.length > 0) rows.push({ label: t('toolActivityFiles'), diffs: diffItems })
      if (nonDiffText && (!isFailed || !normError || normNonDiff !== normError)) {
        rows.push({ label: t('toolActivityOutput'), text: nonDiffText, mono: presentation.category === 'execute' || isFailed })
      }
      if (data.outputSummary && normOutSummary !== normNonDiff && normOutSummary !== normError) {
        rows.push({ label: t('toolActivityOutput'), text: data.outputSummary })
      }
      if (locations.length > 0 && diffItems.length === 0) rows.push({ label: t('toolActivityFiles'), locations, mono: true })
      if (Number.isSafeInteger(data.exitCode)) rows.push({ label: t('toolActivityExitCode'), text: String(data.exitCode), mono: true })
      if (Number.isFinite(duration) && duration >= 0) rows.push({ label: t('toolActivityDuration'), text: formatActivityDuration(duration), mono: true })
      if (data.error) rows.push({ label: t('toolActivityError'), text: data.error, error: true, mono: true })
      const hasDetails = rows.length > 0
      const showTrailingStatus = isRunning || isFailed || isInterrupted
      const showTrailingDuration = !showTrailingStatus && Number.isFinite(duration) && duration >= 1000

      const failureHint = isFailed
        ? (data.error || data.outputSummary || '').split(/\r?\n/)[0]?.trim()
        : ''
      const formattedInput = formatDisplayPath(data.inputSummary, cwd)
      const summaryTarget = isFailed && failureHint && (!presentation.target || presentation.target === formattedInput)
        ? (presentation.target ? `${presentation.target} · ${failureHint}` : failureHint)
        : presentation.target
      const canOpenPrimary = Boolean(typeof openFile === 'function' && primaryLoc?.path)

      const dot = key => h('span', { key, className: 'dsh-agy-tool-dot', 'aria-hidden': true })

      const segments = [
        h('span', { key: 'verb', className: 'dsh-agy-tool-verb' }, presentation.verb),
      ]
      if (displayToolName) {
        segments.push(dot('dot-tool'))
        segments.push(h('span', {
          key: 'toolName',
          className: summaryTarget ? 'dsh-agy-tool-name' : 'dsh-agy-tool-target',
          title: presentation.toolName !== displayToolName ? presentation.toolName : undefined,
        }, displayToolName))
      }
      if (summaryTarget) {
        segments.push(dot('dot-target'))
        if (canOpenPrimary) {
          const openPrimary = event => {
            event?.stopPropagation?.()
            openFile(primaryLoc.path, Number.isSafeInteger(primaryLoc.line) ? { line: primaryLoc.line } : undefined)
          }
          segments.push(h('span', {
            key: 'target',
            role: 'link',
            tabIndex: 0,
            className: 'dsh-agy-tool-target dsh-agy-file-link',
            'data-tone': isFailed ? 'error' : isInterrupted ? 'warn' : undefined,
            onClick: openPrimary,
            onKeyDown: event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                openPrimary(event)
              }
            },
          }, summaryTarget))
        } else {
          segments.push(h('span', {
            key: 'target',
            className: 'dsh-agy-tool-target',
            'data-tone': isFailed ? 'error' : isInterrupted ? 'warn' : undefined,
          }, summaryTarget))
        }
      }

      return h('div', {
        className: 'dsh-agy-tool-root',
        'data-antigravity-tool-activity': presentation.category,
        'data-grouped': stepRunsGrouped ? 'true' : undefined,
      },
      h('button', {
        type: 'button',
        className: 'dsh-agy-tool-row',
        'data-expandable': hasDetails ? 'true' : 'false',
        'aria-expanded': hasDetails ? open : undefined,
        title: hasDetails ? t(open ? 'toolActivityHideDetails' : 'toolActivityShowDetails') : undefined,
        onClick: hasDetails && !verboseOpen ? toggleOpen : undefined,
      },
      h('span', { className: 'dsh-agy-tool-leading' },
        h('span', { className: 'dsh-agy-tool-icon' },
          h(ToolCategoryIcon, { category: presentation.category, color: toolCategoryIconColor(data) })),
        hasDetails ? h('span', { className: 'dsh-agy-tool-chevron' }, h(ToolChevronIcon, { open })) : null),
      ...segments,
      showTrailingStatus
        ? h('span', {
            className: 'dsh-agy-tool-trail',
            style: { color: toolActivityStatusColor(data) },
          }, statusText)
        : showTrailingDuration
          ? h('span', {
              className: 'dsh-agy-tool-trail',
              style: { color: 'var(--dsw-alias-label-tertiary)', opacity: 0.75 },
            }, formatActivityDuration(duration))
          : null,
      ),
      hasDetails && open
        ? h('div', { className: 'dsh-agy-tool-io-card' },
          rows.map((row, index) => h('div', { key: index, className: 'dsh-agy-tool-io-section' },
            h('span', { className: 'dsh-agy-tool-io-label' }, row.label),
            row.diffs
              ? h('div', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '6px' } },
                  row.diffs.map((item, diffIdx) => renderDiffPreview(item, diffIdx, { cwd, openFile })))
              : row.locations
                ? h('div', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
                    row.locations.map((location, locIdx) => {
                      const label = formatDisplayPath(location.path, cwd)
                      const fullLabel = Number.isSafeInteger(location.line) && location.line >= 0 ? `${label}:${location.line}` : label
                      return typeof openFile === 'function'
                        ? h('button', {
                            key: locIdx,
                            type: 'button',
                            className: 'dsh-agy-file-link-btn',
                            onClick: () => openFile(location.path, Number.isSafeInteger(location.line) ? { line: location.line } : undefined),
                          }, fullLabel)
                        : h('span', { key: locIdx, className: 'dsh-agy-tool-io-body', 'data-mono': 'true' }, fullLabel)
                    }))
                : h('span', {
                    className: 'dsh-agy-tool-io-body',
                    'data-mono': row.mono ? 'true' : undefined,
                    'data-tone': row.error ? 'error' : undefined,
                  }, row.text))))
        : null,
      )
    }

    function planEntryMark(status) {
      if (status === 'completed') return '✓'
      if (status === 'in_progress') return '◐'
      return '○'
    }

    /** Read-only chat card for an ACP plan snapshot. Never executes or approves anything. */
    function PlanSnapshotRow({ node, t }) {
      const data = node?.data
      const [open, setOpen] = React.useState(true)
      if (!data || typeof data !== 'object' || data.kind === 'removed') return null
      const entries = Array.isArray(data.entries) ? data.entries : []
      const completed = entries.filter(entry => entry?.status === 'completed').length
      return h('div', { className: 'dsh-agy-card-root' },
        h('button', {
          type: 'button',
          className: 'dsh-agy-card-header',
          'aria-expanded': open,
          onClick: () => setOpen(!open),
        },
          h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-brand-primary)' } }, '▣'),
          h('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, t('planTitle')),
          entries.length ? h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 'var(--dsh-code-font-size, 11px)', fontVariantNumeric: 'tabular-nums' } }, t('planCompletedOf', { completed, total: entries.length })) : null,
          h('span', { 'aria-hidden': true, style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } }, open ? '▾' : '▸'),
        ),
        open
          ? h('div', { className: 'dsh-agy-card-body' },
            entries.length
              ? entries.map((entry, index) => h('div', { key: index, style: { display: 'flex', gap: '6px', alignItems: 'start' } },
                  h('span', { 'aria-hidden': true, style: { flex: '0 0 auto', color: entry?.status === 'completed' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)' } }, planEntryMark(entry?.status)),
                  h('span', { style: { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, entry?.content ?? '')))
              : h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, data.text ?? ''))
          : null,
      )
    }

    /** Historical command catalog events stay hidden so startup never clutters the chat timeline; non-conflicting commands live in `/`. */
    function CommandCatalogRow() {
      return null
    }

    function snapshotViewNode(kind, context) {
      if (!context.state) return null
      const first = context.matches?.[0]
      return {
        key: context.key,
        kind,
        id: context.id,
        target: 'chat',
        anchorSeq: context.start?.event?.seq ?? first?.event?.seq ?? 0,
        location: context.start?.location ?? first?.location ?? { kind: 'unresolved' },
        visibility: 'visible',
        data: context.state,
      }
    }

    const planSnapshotDefinition = {
      kind: PLAN_KIND,
      target: 'chat',
      match: event => event?.type === PLAN_EVENT && event.data && typeof event.data === 'object'
        ? { id: typeof event.data.planId === 'string' && event.data.planId ? event.data.planId : 'antigravity-plan', role: 'start' }
        : null,
      start: (_context, match) => match.event.data,
      update: (_context, match) => match.event.data,
      buildViewNode: context => snapshotViewNode(PLAN_KIND, context),
    }

    const commandsSnapshotDefinition = {
      kind: COMMANDS_KIND,
      target: 'chat',
      match: event => event?.type === COMMANDS_EVENT && event.data && typeof event.data === 'object'
        ? { id: 'antigravity-commands', role: 'start' }
        : null,
      start: (_context, match) => match.event.data,
      update: (_context, match) => match.event.data,
      buildViewNode: context => {
        const node = snapshotViewNode(COMMANDS_KIND, context)
        return node ? { ...node, visibility: 'hidden' } : null
      },
    }

    const toolActivityDefinition = {
      kind: TOOL_ACTIVITY_KIND,
      target: 'chat',
      match: event => event?.type === TOOL_ACTIVITY_EVENT && typeof event.data?.toolCallId === 'string'
        ? { id: event.data.toolCallId, role: 'start' }
        : null,
      start: (_context, match) => match.event.data,
      update: (_context, match) => match.event.data,
      buildViewNode: context => {
        if (!context.state) return null
        const first = context.matches?.[0]
        return {
          key: context.key,
          kind: TOOL_ACTIVITY_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: context.start?.event?.seq ?? first?.event?.seq ?? 0,
          location: context.start?.location ?? first?.location ?? { kind: 'unresolved' },
          visibility: 'visible',
          data: context.state,
        }
      },
    }

    function readSelectionSnapshot(raw) {
      if (!raw || typeof raw !== 'object') return null
      const provider = typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : ''
      const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : ''
      if (!provider || !model) return null
      const reasoningEffort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
        ? raw.reasoningEffort.trim()
        : ''
      return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
    }

    const modelSwitchDefinition = {
      kind: MODEL_SWITCH_KIND,
      target: 'chat',
      match: event => {
        if (!event || !Number.isSafeInteger(event.seq)) return null
        if (event.type === 'request/header') return { id: `rh:${event.seq}`, role: 'start' }
        if (event.type === 'model/selection') return { id: `ms:${event.seq}`, role: 'start' }
        return null
      },
      start: (_context, match, reader) => {
        const prev = reader?.previous?.(MODEL_SWITCH_KIND)?.state
        if (match.event.type === 'request/header') {
          const sel = readSelectionSnapshot(match.event.data?.header?.config)
          return sel ? { kind: 'header', hasActivity: true, ...sel } : { ...(prev ?? {}), kind: 'header', hasActivity: true }
        }
        const sel = readSelectionSnapshot(match.event.data)
        if (!sel) {
          return prev ? { ...prev, kind: 'selection' } : { kind: 'selection', hasActivity: false }
        }
        const inActiveTurn = match.location?.kind === 'turn' || match.location?.kind === 'step'
        const hasActivity = Boolean(prev?.hasActivity) || inActiveTurn
        const hasPrevSelection = Boolean(prev?.provider && prev?.model)
        const involvesAntigravity = sel.provider === PROVIDER || prev?.provider === PROVIDER
        const changed = hasPrevSelection
          ? (prev.provider !== sel.provider
            || prev.model !== sel.model
            || (prev.reasoningEffort ?? '') !== (sel.reasoningEffort ?? ''))
          : inActiveTurn
        if (hasActivity && involvesAntigravity && changed) {
          return {
            kind: 'switch',
            hasActivity: true,
            ...sel,
            ...(hasPrevSelection ? {
              from: {
                provider: prev.provider,
                model: prev.model,
                ...(prev.reasoningEffort ? { reasoningEffort: prev.reasoningEffort } : {}),
              },
            } : {}),
            to: sel,
            time: match.event.time,
          }
        }
        return { kind: 'selection', hasActivity, ...sel }
      },
      update: context => context.state,
      buildViewNode: context => {
        if (context.state?.kind !== 'switch') return null
        const first = context.matches?.[0]
        return {
          key: context.key,
          kind: MODEL_SWITCH_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: context.start?.event?.seq ?? first?.event?.seq ?? 0,
          location: context.start?.location ?? first?.location ?? { kind: 'unresolved' },
          groupTree: 'turn',
          visibility: 'visible',
          data: context.state,
        }
      },
    }

    function ModelSwitchIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 12,
        height: 12,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '12px', height: '12px', flex: 'none' },
      },
      h('path', { d: 'M3 5.5h10M10.5 3L13 5.5 10.5 8' }),
      h('path', { d: 'M13 10.5H3M5.5 8L3 10.5 5.5 13' }))
    }

    function ModelSwitchRow({ node, t, getModelDirectories, sessionId }) {
      const data = node?.data
      const groups = useModelDirectoryGroups(getModelDirectories, sessionId)
      if (!data || data.kind !== 'switch' || !data.to) return null
      const toLabel = formatSelectionLabel(data.to, groups)
      const fromLabel = data.from ? formatSelectionLabel(data.from, groups) : ''
      const modeBadge = data.from
        && data.from.provider === PROVIDER
        && data.to.provider === PROVIDER
        && isOrchestratorModelId(data.from.model) !== isOrchestratorModelId(data.to.model)
        ? (isOrchestratorModelId(data.to.model) ? t('modelSwitchOrchestratorMode') : t('modelSwitchStandardMode'))
        : ''
      const summary = `${t('modelSwitched')} · ${fromLabel ? `${fromLabel} → ` : ''}${toLabel}${modeBadge ? ` · ${modeBadge}` : ''}`
      return h('div', {
        role: 'status',
        'data-antigravity-model-switch': 'true',
        className: 'dsh-agy-model-switch',
        'aria-label': summary,
        title: summary,
      },
      h('span', { className: 'dsh-agy-model-switch-line', 'aria-hidden': true }),
      h('span', { className: 'dsh-agy-model-switch-pill' },
        h(ModelSwitchIcon),
        h('span', { className: 'dsh-agy-model-switch-text' },
          t('modelSwitched'),
          ' · ',
          fromLabel ? `${fromLabel} → ` : '',
          h('span', { className: 'dsh-agy-model-switch-target' }, toLabel)),
        modeBadge ? h('span', { className: 'dsh-agy-model-switch-mode' }, modeBadge) : null),
      h('span', { className: 'dsh-agy-model-switch-line', 'aria-hidden': true }))
    }

    const TIMELINE_REGISTRANT = 'antigravity-acp-timeline'

    function createSnapshotSource(initial) {
      let current = initial
      const listeners = new Set()
      return {
        getSnapshot: () => current,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          if (Object.is(current, next)) return false
          current = next
          return true
        },
        publish() {
          for (const listener of [...listeners]) listener()
        },
      }
    }

    function stepLocationKey(location) {
      if (location?.kind !== 'step') return undefined
      const turn = location.turn?.turn
      const step = location.step?.step
      if (turn === undefined || step === undefined) return undefined
      return `${turn}:${step}`
    }

    function turnLocationKey(location) {
      const turn = location?.turn?.turn
      return turn === undefined ? undefined : String(turn)
    }

    /**
     * Pure chronological interleaver: places `antigravity-tool-activity` nodes
     * between segmented `reasoning` / `text` blocks of their owning
     * `assistant-step` node using `contentIndex`. Non-Antigravity sessions or
     * steps without anchored tool rows are left untouched (`interleaved: false`).
     */
    function interleaveAntigravityNodes(rawNodes) {
      const list = Array.isArray(rawNodes) ? rawNodes : [...(rawNodes ?? [])]
      if (list.length === 0) return { nodes: list, interleaved: false }

      const anchoredTools = list.filter(node =>
        node?.kind === TOOL_ACTIVITY_KIND
        && Number.isSafeInteger(node.data?.contentIndex)
        && node.data.contentIndex >= 0)
      if (anchoredTools.length === 0) return { nodes: list, interleaved: false }

      const assistantSteps = list.filter(node =>
        node?.kind === 'assistant-step'
        && Array.isArray(node.data?.blocks)
        && node.data.blocks.length > 0)
      if (assistantSteps.length === 0) return { nodes: list, interleaved: false }

      const byStep = new Map()
      const byTurn = new Map()
      for (const stepNode of assistantSteps) {
        const sKey = stepLocationKey(stepNode.location)
        if (sKey) byStep.set(sKey, stepNode)
        const tKey = turnLocationKey(stepNode.location)
        if (tKey) {
          const bucket = byTurn.get(tKey) ?? []
          bucket.push(stepNode)
          byTurn.set(tKey, bucket)
        }
      }

      const sortedBySeq = [...list].sort((a, b) => (a?.anchorSeq ?? 0) - (b?.anchorSeq ?? 0))
      const findStepBySeqWindow = toolNode => {
        const toolSeq = toolNode.anchorSeq ?? 0
        for (const candidate of sortedBySeq) {
          const seq = candidate?.anchorSeq ?? 0
          if (seq < toolSeq) continue
          if (candidate.kind === 'user') return undefined
          if (candidate.kind === 'assistant-step' && Array.isArray(candidate.data?.blocks) && candidate.data.blocks.length > 0) {
            return candidate
          }
        }
        return undefined
      }

      const toolsByStepKey = new Map()
      const consumedToolKeys = new Set()
      for (const toolNode of anchoredTools) {
        let owner
        const sKey = stepLocationKey(toolNode.location)
        if (sKey) owner = byStep.get(sKey)
        if (!owner) {
          const tKey = turnLocationKey(toolNode.location)
          const candidates = tKey ? byTurn.get(tKey) : undefined
          if (candidates && candidates.length === 1) owner = candidates[0]
        }
        if (!owner) owner = findStepBySeqWindow(toolNode)
        if (!owner) continue
        let bucket = toolsByStepKey.get(owner.key)
        if (!bucket) {
          bucket = []
          toolsByStepKey.set(owner.key, bucket)
        }
        bucket.push(toolNode)
        consumedToolKeys.add(toolNode.key)
      }

      if (toolsByStepKey.size === 0) return { nodes: list, interleaved: false }

      const replacements = new Map()
      for (const stepNode of assistantSteps) {
        const ownedTools = toolsByStepKey.get(stepNode.key)
        if (!ownedTools || ownedTools.length === 0) continue

        ownedTools.sort((left, right) => {
          const seqDiff = (left.anchorSeq ?? 0) - (right.anchorSeq ?? 0)
          if (seqDiff !== 0) return seqDiff
          return (left.data?.startedAt ?? 0) - (right.data?.startedAt ?? 0)
        })

        const blocks = stepNode.data.blocks.map(block => (
          block?.kind === 'reasoning' && typeof block.text === 'string'
            ? { ...block, text: block.text.replace(/^\s*\n/, '') }
            : block
        ))

        const boundaries = new Map()
        for (const toolNode of ownedTools) {
          const idx = Math.max(0, Math.min(blocks.length, toolNode.data.contentIndex))
          let group = boundaries.get(idx)
          if (!group) {
            group = []
            boundaries.set(idx, group)
          }
          group.push(toolNode)
        }

        const blockRuns = []
        for (let i = 0; i < blocks.length; i += 1) {
          const start = i
          const run = [blocks[i]]
          while (
            i + 1 < blocks.length
            && !boundaries.has(i + 1)
            && (blocks[i]?.kind === 'reasoning') === (blocks[i + 1]?.kind === 'reasoning')
          ) {
            run.push(blocks[++i])
          }
          blockRuns.push({ start, blocks: run })
        }

        let answerRunIndex = -1
        for (let r = blockRuns.length - 1; r >= 0; r -= 1) {
          const hasAnswer = blockRuns[r].blocks.some(b =>
            (b?.kind === 'text' && typeof b.text === 'string' && b.text.trim() !== '') || b?.kind === 'image')
          if (hasAnswer) {
            answerRunIndex = r
            break
          }
        }
        if (answerRunIndex === -1) answerRunIndex = blockRuns.length - 1

        const { finalNode, ...restData } = stepNode.data
        const runByStart = new Map(blockRuns.map((run, runIndex) => [run.start, { run, runIndex }]))
        const segments = []
        for (let idx = 0; idx <= blocks.length; idx += 1) {
          for (const toolNode of boundaries.get(idx) ?? []) {
            segments.push({
              ...toolNode,
              location: stepNode.location ?? toolNode.location,
            })
          }
          const matched = runByStart.get(idx)
          if (!matched) continue
          const { run, runIndex } = matched
          const ownsAnchor = runIndex === answerRunIndex
          const isLastRun = runIndex === blockRuns.length - 1
          const key = ownsAnchor ? stepNode.key : `${stepNode.key}:agy-seg:${run.start}`
          segments.push({
            ...stepNode,
            key,
            id: key,
            data: {
              ...restData,
              blocks: run.blocks,
              ...(ownsAnchor && finalNode !== undefined ? { finalNode } : {}),
              status: stepNode.data.status === 'interrupted'
                ? (ownsAnchor ? 'interrupted' : 'settled')
                : (isLastRun ? stepNode.data.status : 'settled'),
            },
          })
        }

        const baseSeq = Number.isFinite(stepNode.anchorSeq) ? stepNode.anchorSeq : 0
        const placed = segments.map((segment, index) => ({
          ...segment,
          anchorSeq: baseSeq + index / (segments.length + 1),
        }))
        replacements.set(stepNode.key, placed)
      }

      const out = []
      for (const node of list) {
        if (consumedToolKeys.has(node.key)) continue
        const replaced = replacements.get(node.key)
        if (replaced) out.push(...replaced)
        else out.push(node)
      }
      return { nodes: out, interleaved: true }
    }

    function sameSlotCell(left, right) {
      return left?.options?.id === right?.options?.id && left?.options?.key === right?.options?.key
    }

    /**
     * Guarded slot wrapper preserving child slot trees and guaranteeing full
     * teardown on dispose. Returns undefined when the host slot API lacks
     * inspection primitives (graceful Plan A fallback).
     */
    function composeOptionalSlot(ctx, slotName, select, wrap) {
      if (
        typeof ctx.slots?.entries !== 'function'
        || typeof ctx.slots?.entriesOfSlot !== 'function'
        || typeof ctx.slots?.subscribe !== 'function'
      ) {
        return undefined
      }
      return ctx.slots.inject(slotName, () => {
        let current
        let release
        const retired = new WeakSet()

        const mountEntry = (entry, destination, isRoot) => {
          const childrenEntries = entry.children ? Object.entries(entry.children) : []
          const aliases = new Map(childrenEntries.map(([key], idx) => [
            key,
            `antigravity.timeline.${slotName}.${idx}.${Math.random().toString(36).slice(2, 8)}.${key}`,
          ]))
          const Native = entry.component
          const Component = props => {
            const renderSlot = React.useMemo(
              () => (typeof props.renderSlot === 'function'
                ? (key, owner, options) => props.renderSlot(aliases.get(key) ?? key, owner, options)
                : props.renderSlot),
              [props.renderSlot],
            )
            const renderSlotChain = React.useMemo(
              () => (typeof props.renderSlotChain === 'function'
                ? (key, owner, options) => props.renderSlotChain(aliases.get(key) ?? key, owner, options)
                : props.renderSlotChain),
              [props.renderSlotChain],
            )
            const nextProps = {
              ...props,
              ...(renderSlot === props.renderSlot ? {} : { renderSlot }),
              ...(renderSlotChain === props.renderSlotChain ? {} : { renderSlotChain }),
            }
            return isRoot ? wrap(Native, nextProps) : h(Native, nextProps)
          }

          const cell = ctx.slots.entries(destination).filter(row => sameSlotCell(row, entry))
          const rank = (ctx.slots.entriesOfSlot(destination).find(row => sameSlotCell(row, entry)) === entry
            ? cell[0]
            : entry)?.options?.priority ?? 0
          const before = cell.findLast(row => (row.options?.priority ?? 0) < rank)
          const previous = before ? (before.options?.priority ?? 0) : -Number.MAX_VALUE
          const priority = previous >= rank - 1 ? (previous + rank) / 2 : rank - 1

          const registration = {
            name: destination,
            ...entry.options,
            ...(entry.select === undefined ? {} : { select: entry.select }),
            ...(entry.inject === undefined ? {} : { inject: entry.inject }),
            ...(entry.store === undefined ? {} : { store: entry.store }),
            ...(entry.locale === undefined ? {} : { locale: entry.locale }),
            ...(childrenEntries.length === 0 ? {} : {
              children: Object.fromEntries(childrenEntries.map(([key, spec]) => [aliases.get(key), spec])),
            }),
            ...(isRoot ? { priority, registrant: TIMELINE_REGISTRANT } : {}),
          }

          const releases = []
          const close = () => {
            for (const fn of releases.splice(0).reverse()) {
              try { fn() } catch {}
            }
          }
          try {
            releases.push(ctx.slots.register(registration, Component))
            for (const [source, target] of aliases) {
              const mounted = new Map()
              const syncChildren = () => {
                const entries = ctx.slots.entriesOfSlot(source)
                for (const [oldEntry, disposeChild] of mounted) {
                  if (!entries.includes(oldEntry)) {
                    disposeChild()
                    mounted.delete(oldEntry)
                  }
                }
                for (const childEntry of entries) {
                  if (!mounted.has(childEntry)) {
                    mounted.set(childEntry, mountEntry(childEntry, target, false))
                  }
                }
              }
              const unsubscribeChild = ctx.slots.subscribe(source, syncChildren)
              releases.push(() => {
                unsubscribeChild()
                for (const disposeChild of mounted.values()) disposeChild()
                mounted.clear()
              })
              syncChildren()
            }
            return close
          } catch (error) {
            close()
            throw error
          }
        }

        const sync = () => {
          const winners = ctx.slots.entriesOfSlot(slotName)
          const next = ctx.slots.entries(slotName).find(entry => {
            if (entry.registrant === TIMELINE_REGISTRANT || retired.has(entry) || !select(entry)) return false
            const winner = winners.find(item => sameSlotCell(item, entry))
            if (winner && (winner.options?.priority ?? 0) <= (entry.options?.priority ?? 0)) return true
            retired.add(entry)
            return false
          })
          if (next === current) return
          const oldRelease = release
          release = undefined
          current = next
          oldRelease?.()
          if (next) release = mountEntry(next, slotName, true)
        }

        const unsubscribe = ctx.slots.subscribe(slotName, sync)
        const stopErrors = ctx.slots.onEntryError?.((key, entry, _error, info) => {
          if (key === slotName && info?.abdicated) retired.add(entry)
        })
        const stop = () => {
          unsubscribe()
          stopErrors?.()
          release?.()
          release = undefined
          current = undefined
        }
        try {
          sync()
          return stop
        } catch (error) {
          stop()
          throw error
        }
      })
    }

    function createConstantSource(value) {
      return { getSnapshot: () => value, subscribe: () => () => {} }
    }

    const emptyChatSource = createConstantSource(null)
    const emptyNodeSource = createConstantSource(undefined)
    const emptyProcessSource = createConstantSource(undefined)
    const emptyBottomSource = createConstantSource(false)
    const emptyGroupSource = createConstantSource(undefined)
    const emptyRevisionSource = createConstantSource(0)
    const TimelineProjectionContext = typeof React.createContext === 'function' ? React.createContext(undefined) : null
    const emptyTimelineBinding = { projectionRef: { current: undefined }, modeSource: emptyRevisionSource }

    function createTimelineProjection(view, group) {
      const builder = view.create()
      const projection = {
        view,
        group,
        builder,
        chatSource: createSnapshotSource(builder.empty),
        groupRevision: createSnapshotSource(0),
        snapshots: new Map(),
        groupSources: new Map(),
        groupedView: undefined,
        initial: true,
        groupState: group?.create?.(),
        groupedEntries: undefined,
        nodes: new Map(),
        timeline: undefined,
      }
      projection.groupedView = {
        get entries() { return projection.groupedEntries ?? [] },
        groupSource(key) {
          let source = projection.groupSources.get(key)
          if (!source) {
            source = createSnapshotSource(projection.snapshots.get(key))
            projection.groupSources.set(key, source)
          }
          return source
        },
      }
      return projection
    }

    function stageTimelineProjection(projection, nodes, timeline) {
      const nextNodes = new Map(nodes.map(node => [node.key, node]))
      const upserts = nodes.filter(node => projection.nodes.get(node.key) !== node)
      const removed = [...projection.nodes.keys()].some(key => !nextNodes.has(key))
      return {
        nodes,
        nextNodes,
        upserts,
        replace: projection.initial || removed,
        changed: projection.initial || removed || upserts.length > 0 || projection.timeline !== timeline,
        timeline,
      }
    }

    function commitTimelineProjection(projection, change) {
      if (!change.changed) return
      let chat
      if (change.replace) {
        chat = projection.builder.replace({ nodes: change.nodes, timeline: change.timeline })
      } else if (change.upserts.length > 0 || projection.timeline !== change.timeline) {
        chat = projection.builder.apply({ upserts: change.upserts, timeline: change.timeline })
      } else {
        chat = projection.chatSource.getSnapshot()
      }
      projection.initial = false
      projection.nodes = change.nextNodes
      projection.timeline = change.timeline
      const dirty = projection.chatSource.set(chat)
      let groupsChanged = false
      const dirtySources = []
      const refreshGroup = key => {
        const source = projection.groupSources.get(key)
        if (source && source.set(projection.snapshots.get(key))) dirtySources.push(source)
      }
      const input = projection.builder.groupInput?.()
      if (projection.group && input !== undefined) {
        const updatedState = projection.group.update({ state: projection.groupState }, input)
        projection.groupState = updatedState
        const update = projection.group.buildGroups({ state: updatedState })
        if (update != null) {
          groupsChanged = true
          if (update.groups?.kind === 'replace') {
            projection.snapshots.clear()
            for (const snap of update.groups.snapshots ?? []) projection.snapshots.set(snap.key, snap)
            for (const key of projection.groupSources.keys()) refreshGroup(key)
          } else {
            for (const key of update.groups?.removes ?? []) {
              projection.snapshots.delete(key)
              refreshGroup(key)
            }
            for (const snap of update.groups?.upserts ?? []) {
              projection.snapshots.set(snap.key, snap)
              refreshGroup(snap.key)
            }
          }
          if (update.entries !== undefined) projection.groupedEntries = update.entries
        }
      }
      projection.builder.publish?.()
      if (dirty) projection.chatSource.publish()
      for (const source of dirtySources) source.publish()
      if (groupsChanged) {
        projection.groupRevision.set(projection.groupRevision.getSnapshot() + 1)
        projection.groupRevision.publish()
      }
    }

    function useProjectedTimelineHooks(props, { projectionRef, modeSource }) {
      const nativePropsRef = React.useRef(props)
      React.useLayoutEffect(() => { nativePropsRef.current = props })
      const hasUseChat = typeof props.useChat === 'function'
      const hasUseConversation = typeof props.useConversation === 'function'
      const hasUseChatNode = typeof props.useChatNode === 'function'
      const hasUseChatNodeBottom = typeof props.useChatNodeBottom === 'function'
      const hasUseChatNodeProcess = typeof props.useChatNodeProcess === 'function'
      const hasUseChatGroup = typeof props.useChatGroup === 'function'
      return React.useMemo(() => {
        const out = {}
        if (hasUseChat) {
          out.useChat = (selector, equal) => {
            const native = nativePropsRef.current.useChat(
              snapshot => selector(projectionRef.current?.chatSource.getSnapshot() ?? snapshot),
              equal,
            )
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const current = projectionRef.current
            const source = current?.chatSource ?? emptyChatSource
            const snapshot = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
            return current === undefined ? native : selector(snapshot)
          }
        }
        if (hasUseConversation) {
          out.useConversation = (selector, equal) => {
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const current = projectionRef.current
            const chatSource = current?.chatSource ?? emptyChatSource
            React.useSyncExternalStore(chatSource.subscribe, chatSource.getSnapshot)
            const groupRevision = current?.groupRevision ?? emptyRevisionSource
            React.useSyncExternalStore(groupRevision.subscribe, groupRevision.getSnapshot)
            return nativePropsRef.current.useConversation(base => {
              const active = projectionRef.current
              if (active === undefined || base == null) return base == null ? base : selector(base)
              return selector({
                ...base,
                views: {
                  ...base.views,
                  get: target => (target === 'chat' ? active.chatSource.getSnapshot() : base.views.get(target)),
                  grouped: target => (target === 'chat'
                    ? (active.group === undefined ? undefined : active.groupedView)
                    : base.views.grouped(target)),
                },
              })
            }, equal)
          }
        }
        if (hasUseChatNode) {
          out.useChatNode = (key, selector) => {
            const nativeSelector = selector === undefined ? undefined : node => {
              const current = projectionRef.current
              return selector(current === undefined ? node : current.chatSource.getSnapshot().nodes.get(key))
            }
            const native = nativePropsRef.current.useChatNode(key, nativeSelector)
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const current = projectionRef.current
            const source = current?.chatSource.getSnapshot().nodes.source(key) ?? emptyNodeSource
            const value = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
            return current === undefined ? native : (selector === undefined ? value : selector(value))
          }
        }
        if (hasUseChatNodeProcess) {
          out.useChatNodeProcess = (key, selector) => {
            const nativeSelector = selector === undefined ? undefined : value => {
              const current = projectionRef.current
              return selector(current === undefined ? value : current.chatSource.getSnapshot().nodes.processSource(key).getSnapshot())
            }
            const native = nativePropsRef.current.useChatNodeProcess(key, nativeSelector)
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const current = projectionRef.current
            const source = current?.chatSource.getSnapshot().nodes.processSource(key) ?? emptyProcessSource
            const value = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
            return current === undefined ? native : (selector === undefined ? value : selector(value))
          }
        }
        if (hasUseChatGroup) {
          out.useChatGroup = (key, selector) => {
            const nativeSelector = selector === undefined ? undefined : value => {
              const current = projectionRef.current
              return selector(current === undefined ? value : current.groupedView.groupSource(key).getSnapshot())
            }
            const native = nativePropsRef.current.useChatGroup(key, nativeSelector)
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const source = projectionRef.current?.groupedView.groupSource(key) ?? emptyGroupSource
            const value = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
            return projectionRef.current === undefined ? native : (selector === undefined ? value : selector(value))
          }
        }
        if (hasUseChatNodeBottom) {
          out.useChatNodeBottom = key => {
            const native = nativePropsRef.current.useChatNodeBottom(key)
            React.useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot)
            const source = projectionRef.current?.chatSource.getSnapshot().nodes.bottomSource(key) ?? emptyBottomSource
            const value = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
            return projectionRef.current === undefined ? native : value
          }
        }
        return out
      }, [
        projectionRef,
        modeSource,
        hasUseChat,
        hasUseConversation,
        hasUseChatNode,
        hasUseChatNodeBottom,
        hasUseChatNodeProcess,
        hasUseChatGroup,
      ])
    }

    function InterleavedChatView({ Native, props, ctx }) {
      const selectedChat = props.useChat(
        value => ({ nodes: value?.nodes?.values?.() ?? [], timeline: value?.timeline }),
        (left, right) => left.nodes === right.nodes && left.timeline === right.timeline,
      )
      const projectionRef = React.useRef(undefined)
      const modeSourceRef = React.useRef(undefined)
      if (modeSourceRef.current === undefined) modeSourceRef.current = createSnapshotSource(0)
      const modeSource = modeSourceRef.current

      const view = React.useMemo(() => {
        try {
          return ctx.uiConversation?.views?.entries?.()?.find?.(entry => entry?.target === 'chat')
        } catch {
          return undefined
        }
      }, [ctx])
      const group = React.useMemo(() => {
        try {
          return ctx.uiConversation?.groups?.forTarget?.('chat')
        } catch {
          return undefined
        }
      }, [ctx])

      const computed = React.useMemo(() => {
        if (!view || typeof view.create !== 'function') return { nodes: selectedChat.nodes, interleaved: false }
        try {
          return interleaveAntigravityNodes(selectedChat.nodes)
        } catch {
          return { nodes: selectedChat.nodes, interleaved: false }
        }
      }, [view, selectedChat.nodes])

      const committed = projectionRef.current
      let projection
      let change
      if (computed.interleaved && view) {
        try {
          projection = committed?.view === view && committed?.group === group
            ? committed
            : createTimelineProjection(view, group)
          change = stageTimelineProjection(projection, computed.nodes, selectedChat.timeline)
        } catch {
          projection = undefined
          change = undefined
        }
      }

      React.useLayoutEffect(() => {
        try {
          if (projection !== undefined && change !== undefined) {
            commitTimelineProjection(projection, change)
          }
          if (projectionRef.current !== projection) {
            projectionRef.current = projection
            modeSource.set(modeSource.getSnapshot() + 1)
            modeSource.publish()
          }
        } catch {
          if (projectionRef.current !== undefined) {
            projectionRef.current = undefined
            modeSource.set(modeSource.getSnapshot() + 1)
            modeSource.publish()
          }
        }
      }, [projection, change, modeSource])

      const binding = React.useMemo(() => ({ projectionRef, modeSource }), [modeSource])
      const adapters = useProjectedTimelineHooks(props, binding)
      const content = h(Native, { ...props, ...adapters })
      return TimelineProjectionContext
        ? h(TimelineProjectionContext.Provider, { value: binding }, content)
        : content
    }

    function InterleavedChatFlow({ Native, props }) {
      const binding = (TimelineProjectionContext ? React.useContext(TimelineProjectionContext) : undefined) ?? emptyTimelineBinding
      React.useSyncExternalStore(binding.modeSource.subscribe, binding.modeSource.getSnapshot)
      const adapters = useProjectedTimelineHooks(props, binding)
      return h(Native, { ...props, ...adapters })
    }

    const dedupedViewTabsCache = new WeakMap()

    function dedupeViewTabs(tabs) {
      if (!Array.isArray(tabs) || tabs.length <= 1) return tabs
      const cached = dedupedViewTabsCache.get(tabs)
      if (cached !== undefined) return cached
      const seenIds = new Set()
      let hasDuplicate = false
      const deduped = []
      for (const tab of tabs) {
        const id = tab?.id
        if (id !== undefined) {
          if (seenIds.has(id)) {
            hasDuplicate = true
            continue
          }
          seenIds.add(id)
        }
        deduped.push(tab)
      }
      const result = hasDuplicate ? deduped : tabs
      dedupedViewTabsCache.set(tabs, result)
      return result
    }

    function DeduplicatedSessionHeader({ Native, props }) {
      const nativeUseConversationViews = props.useConversationViews
      const useConversationViews = React.useMemo(() => {
        if (typeof nativeUseConversationViews !== 'function') return nativeUseConversationViews
        return (selector, equal) => nativeUseConversationViews(tabs => {
          const deduped = dedupeViewTabs(tabs)
          return typeof selector === 'function' ? selector(deduped) : deduped
        }, equal)
      }, [nativeUseConversationViews])
      return h(Native, useConversationViews === nativeUseConversationViews ? props : { ...props, useConversationViews })
    }

    function installTimelineInterleaver(ctx) {
      if (
        typeof ctx.uiConversation?.views?.entries !== 'function'
        || typeof React.useSyncExternalStore !== 'function'
        || typeof React.useLayoutEffect !== 'function'
      ) {
        return undefined
      }
      const releases = []
      try {
        const chatView = composeOptionalSlot(
          ctx,
          'conversation.view',
          entry => entry?.options?.id === 'chat',
          (Native, props) => h(InterleavedChatView, { key: props.sessionId, Native, props, ctx }),
        )
        if (chatView) {
          releases.push(chatView)
          const sessionHeader = composeOptionalSlot(
            ctx,
            'conversation.session.header',
            () => true,
            (Native, props) => h(DeduplicatedSessionHeader, { Native, props }),
          )
          if (sessionHeader) releases.push(sessionHeader)
        }
        const chatFlow = composeOptionalSlot(
          ctx,
          'conversation.chat.flow',
          () => true,
          (Native, props) => h(InterleavedChatFlow, { Native, props }),
        )
        if (chatFlow) releases.push(chatFlow)
      } catch {
        for (const release of releases.splice(0).reverse()) {
          try { release() } catch {}
        }
        return undefined
      }
      if (releases.length === 0) return undefined
      return () => {
        for (const release of releases.splice(0).reverse()) {
          try { release() } catch {}
        }
      }
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'uiConversation'],
      __testHelpers: {
        shortenHomePaths,
        formatDisplayPath,
        formatMcpToolLabel,
        formatSelectionLabel,
        classifyToolPresentation,
        modelSwitchDefinition,
        interleaveAntigravityNodes,
        dedupeViewTabs,
        DeduplicatedSessionHeader,
        installTimelineInterleaver,
        dictionaries,
        statusStoreFor,
        detectCrossFamilySwitch,
        isOrchestratorModelId,
        toDraft,
        buildOperations,
        ModelFamilyLockDock,
        Editor,
        ComposerSandboxChip,
        ComposerStatusPill,
        ComposerQuotaPill,
        AssistantTurnUsageAction,
        ToolActivityRow,
      },
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'antigravity-acp: locale')
        ensureToolStyles()
        ctx.effect(() => () => {
          if (typeof document !== 'undefined') document.getElementById(TOOL_STYLE_ID)?.remove()
        }, 'antigravity-acp: tool styles')
        const form = ctx.configForms.get(configNamespace)
        const t = ctx.locale.bind(namespace)
        const quota = createQuotaStore()
        const chatForm = ctx.configForms?.get?.('ui-chat')
        // The model directory and conversation block services may attach after us; read lazily.
        const getModelDirectories = () => ctx.get?.('modelDirectories')
        const getConversation = () => ctx.get?.('conversation')
        const getRewindFace = () => ctx.get?.('dshRewind')
        const rewindFaceListeners = new Set()
        const notifyRewindFace = () => {
          for (const listener of [...rewindFaceListeners]) {
            try { listener() } catch {}
          }
        }
        if (typeof ctx.inject === 'function') {
          ctx.inject(['dshRewind'], scope => {
            notifyRewindFace()
            scope.effect(() => () => { notifyRewindFace() }, 'antigravity-acp: dsh-rewind observer')
          })
        }
        const subscribeRewindFace = listener => {
          rewindFaceListeners.add(listener)
          return () => { rewindFaceListeners.delete(listener) }
        }

        ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'antigravity-acp-family-lock',
          order: 0,
          locale: namespace,
          inject: () => ({ t, getConversation, getModelDirectories, getRewindFace, subscribeRewindFace }),
        }, ModelFamilyLockDock)), 'antigravity-acp: input cross-family blocker')

        // Additive dock pill and left input-bar sandbox chip share one NDJSON status stream.
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'antigravity-acp-status',
          order: 20,
          locale: namespace,
          inject: () => ({ t, getModelDirectories }),
        }, ComposerStatusPill)), 'antigravity-acp: composer status pill')

        // Quota shows as a compact bolt pill on the composer tool row, next to the model control.
        ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'antigravity-acp-quota',
          order: 3,
          locale: namespace,
          inject: () => ({ quota, t, getModelDirectories }),
        }, ComposerQuotaPill)), 'antigravity-acp: input quota ring')

        ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'antigravity-acp-sandbox',
          order: 5,
          locale: namespace,
          inject: () => ({ t, getModelDirectories }),
        }, ComposerSandboxChip)), 'antigravity-acp: input sandbox chip')

        ctx.effect(() => ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'antigravity-acp-turn-usage',
          order: 25,
          locale: namespace,
          inject: () => ({ ...(chatForm ? { hooks: { chatSettings: chatForm } } : {}), t }),
        }, AssistantTurnUsageAction)), 'antigravity-acp: turn usage action')

        // Read-only, own-key conversation node for ACP tool activity.
        // It never registers or shadows the native `tool-call` key.
        ctx.effect(() => ctx.uiConversation.events.register(toolActivityDefinition), 'antigravity-acp: tool activity definition')
        ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: TOOL_ACTIVITY_KIND,
          locale: namespace,
          inject: () => ({ t }),
        }, ToolActivityRow)), 'antigravity-acp: tool activity chat node')

        // Read-only, own-key cards for agy's advertised plan and command catalog.
        ctx.effect(() => ctx.uiConversation.events.register(planSnapshotDefinition), 'antigravity-acp: plan snapshot definition')
        ctx.effect(() => ctx.uiConversation.events.register(commandsSnapshotDefinition), 'antigravity-acp: commands snapshot definition')
        ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: PLAN_KIND,
          locale: namespace,
          inject: () => ({ t }),
        }, PlanSnapshotRow)), 'antigravity-acp: plan chat node')
        ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: COMMANDS_KIND,
          locale: namespace,
          inject: () => ({ t }),
        }, CommandCatalogRow)), 'antigravity-acp: commands chat node')

        // Inline read-only notice for mid-session model/effort switches.
        ctx.effect(() => ctx.uiConversation.events.register(modelSwitchDefinition), 'antigravity-acp: model switch definition')
        ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: MODEL_SWITCH_KIND,
          locale: namespace,
          inject: () => ({ t, getModelDirectories }),
        }, ModelSwitchRow)), 'antigravity-acp: model switch chat node')

        // Defensive chronological interleaver (Plan B): weaves antigravity-tool-activity
        // rows between segmented reasoning/text blocks, failing open to standard
        // non-interleaved rendering whenever host view internals differ.
        ctx.effect(() => installTimelineInterleaver(ctx), 'antigravity-acp: timeline interleaver')

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'antigravity-acp-legacy-takeover-confirm',
          locale: namespace,
          inject: () => ({ t }),
        }, LegacyTakeoverConfirm)), 'antigravity-acp: legacy takeover confirmation')

        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@pianner/dsh-antigravity-acp',
          locale: namespace,
          inject: () => ({
            hooks: { settings: form },
            save: (ops, revision) => form.mutate(ops, revision),
            quota,
            t,
          }),
        }, SettingsSection)), 'antigravity-acp: plugin bundle config')
      },
    }
  },
})
