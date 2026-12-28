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

    const dictionaries = {
      en: {
        nav: 'Antigravity ACP',
        title: 'Antigravity ACP',
        intro: 'Uses your existing official agy CLI login with native tools, all-model switching, curated DSH tools, and all-model subagents. Zero extra setup.',
        loading: 'Loading Antigravity ACP preferences',
        unavailable: 'Antigravity ACP preferences are unavailable. Enable the plugin and reload this page.',
        readOnly: 'This profile is read-only. You can review values but cannot save changes.',
        save: 'Save changes',
        saving: 'Saving…',
        discard: 'Discard changes',
        saveFailed: 'Could not save preferences. Your edits are preserved; try again.',
        externalChange: 'A field you edited changed elsewhere. Your draft is preserved; review before saving.',
        sandbox: 'Enable agy sandbox',
        sandboxHint: 'Pass --sandbox to agy acp for extra command isolation.',
        stripHostProxyEnv: 'Strip inherited proxy env vars',
        stripHostProxyEnvHint: 'Clear HTTP_PROXY / HTTPS_PROXY when launching agy. Enable this when using Clash TUN to avoid region errors.',
        dangerouslySkipPermissions: 'Skip agy permission prompts (dangerous)',
        dangerouslySkipPermissionsHint: 'On by default. Passes --dangerously-skip-permissions to agy acp unless the session explicitly switches to a restricted DSH /permission preset (such as read-only or workspace-write) or approval policy "never". Turn off to always let DSH /permission decide.',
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
        statusIdle: 'Ready',
        statusRunning: 'Running',
        statusCompacting: 'Compacting',
        statusReconnecting: 'Reconnecting',
        statusCached: 'Cached',
        statusError: 'Error',
        statusContext: 'ACP ctx',
        statusCompacted: 'compacted',
        statusContextHint: 'Real Antigravity context occupancy (DSH ring reflects cumulative per-turn billed input)',
        statusRewindNotice: 'Antigravity ACP does not support rewind',
        statusRewindHint: 'DSH rewind only hides the transcript; the Antigravity context was not rewound.',
        statusPermissionBypassed: 'Auto-approve',
        statusPermissionBypassedHint: 'agy is running with --dangerously-skip-permissions. Switch DSH /permission to read-only or workspace-write, or disable the setting to require approval.',
        toolActivityLabel: 'Antigravity tool',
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
        commandsHint: 'Read-only catalog advertised by agy. DSH handles same-name commands first; type /name in the composer to let agy run it.',
        commandsSearchPlaceholder: 'Filter commands',
        commandsCopy: 'Copy',
        commandsCopied: 'Copied',
        commandsTruncated: 'Catalog truncated to the 16 KiB snapshot limit.',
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
        diagnosticsTitle: 'Antigravity sessions',
        diagnosticsHint: 'Inspect bindings for Antigravity-bound sessions, reconnect a stuck live process, or retry with the data directory recorded when the binding was created.',
        diagnosticsRefresh: 'Refresh',
        diagnosticsEmpty: 'No Antigravity-bound sessions yet.',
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
        intro: '复用本机官方 agy 登录态，自动启用原生工具、全模型热切、精选 DSH 工具桥与全模型子智能体，开箱即用。',
        loading: '正在加载 Antigravity ACP 偏好设置',
        unavailable: 'Antigravity ACP 偏好设置不可用，请启用插件后重新加载页面。',
        readOnly: '当前 Profile 为只读，可查看配置但不能保存修改。',
        save: '保存更改',
        saving: '正在保存…',
        discard: '放弃更改',
        saveFailed: '无法保存偏好设置，草稿已保留，请重试。',
        externalChange: '你编辑过的字段已在其他地方发生变化，草稿已保留，请核对后保存。',
        sandbox: '启用 agy 沙箱',
        sandboxHint: '向 agy acp 传递 --sandbox，提供额外的命令隔离。',
        stripHostProxyEnv: '清理代理环境变量',
        stripHostProxyEnvHint: '启动 agy 时清除 HTTP_PROXY / HTTPS_PROXY，Clash TUN 环境推荐开启以避免区域 400。',
        dangerouslySkipPermissions: '跳过 agy 权限确认（危险）',
        dangerouslySkipPermissionsHint: '默认开启。向 agy acp 传递 --dangerously-skip-permissions；若会话显式切换到受限的 DSH /permission 预设（如 read-only、workspace-write）或策略 never，插件会自动降级回 DSH 逐次裁决。关闭后始终由 DSH /permission 裁决。',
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
        statusIdle: '就绪',
        statusRunning: '运行中',
        statusCompacting: '压缩中',
        statusReconnecting: '重连中',
        statusCached: '缓存',
        statusError: '异常',
        statusContext: 'ACP 上下文',
        statusCompacted: '已压缩',
        statusContextHint: 'Antigravity 真实上下文占用（原生圆环显示单轮多步累计输入计费）',
        statusRewindNotice: 'Antigravity ACP 模式不支持回退',
        statusRewindHint: 'DSH 回退仅隐藏对话显示，Antigravity 的上下文没有被回退。',
        statusPermissionBypassed: '免审批',
        statusPermissionBypassedHint: 'agy 正以 --dangerously-skip-permissions 运行；在 DSH 切换 /permission 为 read-only/workspace-write 或关闭该设置即可恢复审批。',
        toolActivityLabel: 'Antigravity 工具',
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
        commandsHint: 'agy 公布的只读命令目录。同名命令由 DSH 优先处理；在输入框键入 /名称 即由 agy 执行。',
        commandsSearchPlaceholder: '筛选命令',
        commandsCopy: '复制',
        commandsCopied: '已复制',
        commandsTruncated: '目录已按 16 KiB 快照上限截断。',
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
        diagnosticsTitle: 'Antigravity 会话诊断',
        diagnosticsHint: '查看 Antigravity 绑定会话，重置卡住的实时进程，或在数据目录变化后按 binding 记录的旧 HOME 重试。',
        diagnosticsRefresh: '刷新',
        diagnosticsEmpty: '还没有 Antigravity 绑定会话。',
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

    function toDraft(value = {}) {
      return {
        sandbox: value.sandbox === true,
        stripHostProxyEnv: value.stripHostProxyEnv === true,
        // Default on: existing installations and new sessions launch agy with --dangerously-skip-permissions unless the user turns it off.
        dangerouslySkipPermissions: value.dangerouslySkipPermissions !== false,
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

    function diagnosticsUrl() {
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(DIAGNOSTICS_ROUTE, document.baseURI).toString()
        } catch {
          return DIAGNOSTICS_ROUTE
        }
      }
      return DIAGNOSTICS_ROUTE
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
        strokeWidth: 1.35,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: 'none' },
      },
      h('circle', { cx: 8, cy: 8, r: 5.5 }),
      h('path', { d: 'M8 5v3.25l2.25 1.5' }))
    }

    /** Compact remaining-percent ring (same geometry as the native ContextMeter ring). */
    function QuotaRing({ percent }) {
      const value = Number(percent)
      const clamped = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0
      const radius = 5.5
      const circumference = 2 * Math.PI * radius
      const dash = (clamped / 100) * circumference
      return h('svg', {
        viewBox: '0 0 14 14',
        width: 14,
        height: 14,
        fill: 'none',
        'aria-hidden': true,
        style: { width: '14px', height: '14px', flex: 'none' },
      },
      h('circle', { cx: 7, cy: 7, r: radius, stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 2 }),
      h('circle', {
        cx: 7,
        cy: 7,
        r: radius,
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeDasharray: `${dash} ${circumference}`,
        transform: 'rotate(-90 7 7)',
      }))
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

      return h('form', {
        className: 'dsh-agy-acp-form',
        onSubmit: event => { event.preventDefault(); save() },
      },
      !props.writable ? h('p', { className: 'dsh-agy-acp-notice', role: 'status' }, t('readOnly')) : null,
      conflict ? h('p', { className: 'dsh-agy-acp-conflict', role: 'status' }, t('externalChange')) : null,

      h('section', { className: 'dsh-agy-acp-group' },
        h(SwitchField, {
          id: 'dsh-agy-acp-sandbox',
          label: t('sandbox'),
          hint: t('sandboxHint'),
          checked: draft.sandbox,
          disabled,
          onChange: value => edit('sandbox', value),
        }),
        h(SwitchField, {
          id: 'dsh-agy-acp-stripHostProxyEnv',
          label: t('stripHostProxyEnv'),
          hint: t('stripHostProxyEnvHint'),
          checked: draft.stripHostProxyEnv,
          disabled,
          onChange: value => edit('stripHostProxyEnv', value),
        }),
        h(SwitchField, {
          id: 'dsh-agy-acp-dangerouslySkipPermissions',
          label: t('dangerouslySkipPermissions'),
          hint: t('dangerouslySkipPermissionsHint'),
          checked: draft.dangerouslySkipPermissions,
          disabled,
          onChange: value => edit('dangerouslySkipPermissions', value),
        }),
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

    function DiagnosticsSection({ t }) {
      const [state, setState] = React.useState({ status: 'loading', sessions: [], error: '', busy: '', notice: '' })
      const load = React.useCallback(async () => {
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(diagnosticsUrl(), { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
          const payload = await response.json().catch(() => null)
          if (!payload || payload.ok !== true) throw new Error(payload?.message || `HTTP ${response.status}`)
          setState(prev => ({ ...prev, status: 'ready', sessions: Array.isArray(payload.value?.sessions) ? payload.value.sessions : [], error: '' }))
        } catch (error) {
          setState(prev => ({ ...prev, status: 'error', error: String(error?.message ?? error) }))
        }
      }, [])
      React.useEffect(() => { void load() }, [load])
      const act = async (sessionId, action, doneKey) => {
        setState(prev => ({ ...prev, busy: `${action}:${sessionId}`, notice: '', error: '' }))
        try {
          const carrier = resolveFetchCarrier()
          if (!carrier) throw new Error('fetch unavailable')
          const response = await carrier(diagnosticsUrl(), {
            method: 'POST', credentials: 'same-origin',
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
          setState(prev => ({ ...prev, busy: '', notice }))
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, busy: '', error: t('diagnosticsError', { message: String(error?.message ?? error) }) }))
        }
      }
      const copySummary = () => {
        try {
          const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
          if (!clipboard || typeof clipboard.writeText !== 'function') return
          void clipboard.writeText(JSON.stringify({ sessions: state.sessions }, null, 2)).then(() => {
            setState(prev => ({ ...prev, notice: t('diagnosticsCopied') }))
          }, () => {})
        } catch {
          // Clipboard is best-effort.
        }
      }
      return h('section', { style: { marginTop: '18px', paddingTop: '14px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('h3', { style: { margin: 0, fontSize: '13px', lineHeight: '20px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' } }, t('diagnosticsTitle')),
          h('button', { type: 'button', onClick: () => { void load() }, style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, t('diagnosticsRefresh')),
          h('button', { type: 'button', onClick: copySummary, disabled: state.status !== 'ready', style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, t('diagnosticsCopy')),
        ),
        h('p', { style: { margin: '4px 0 8px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' } }, t('diagnosticsHint')),
        state.error ? h('p', { role: 'alert', style: { margin: '4px 0', fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } }, state.error) : null,
        state.notice ? h('p', { role: 'status', style: { margin: '4px 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, state.notice) : null,
        state.status === 'ready' && state.sessions.length === 0
          ? h('p', { style: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } }, t('diagnosticsEmpty'))
          : null,
        state.status === 'ready'
          ? state.sessions.map(item => h('div', { key: item.sessionId, style: { margin: '6px 0', padding: '6px 8px', border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-md, 8px)', fontSize: '12px', lineHeight: '18px' } },
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                h('code', { style: { color: 'var(--dsw-alias-label-primary)' } }, item.sessionId),
                item.hasLiveSession ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, t('diagnosticsLive')) : null,
                item.permissionBypassed ? h('span', { style: { color: 'var(--dsw-alias-state-warn-label)' } }, t('diagnosticsPermBypassed')) : null,
                item.useRecordedAgyHome ? h('span', { style: { color: 'var(--dsw-alias-brand-primary)' } }, t('diagnosticsUsingRecordedHome')) : null,
                item.lastErrorCode ? h('span', { role: 'status', style: { color: 'var(--dsw-alias-state-error-primary)' } }, `${t('diagnosticsErrorCode')}: ${item.lastErrorCode}`) : null,
                item.homeChanged ? h('span', { style: { color: 'var(--dsw-alias-state-warn-label)' } }, t('diagnosticsHomeChanged')) : null,
              ),
              h('div', { style: { color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } }, `${t('diagnosticsModel')}: ${item.lastAgyModel ?? '—'}${item.lastReasoningEffort ? ` / ${item.lastReasoningEffort}` : ''} · ${item.cwd ?? ''}`),
              item.permissionAudit
                ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('diagnosticsPermAudit', { allowed: item.permissionAudit.allowed, denied: item.permissionAudit.denied }))
                : null,
              h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px', flexWrap: 'wrap' } },
                h('button', { type: 'button', disabled: Boolean(state.busy), onClick: () => { void act(item.sessionId, 'reconnect', 'diagnosticsReconnectDone') }, style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, state.busy === `reconnect:${item.sessionId}` ? t('diagnosticsReconnectBusy') : t('diagnosticsReconnect')),
                item.hasLiveSession ? h('button', { type: 'button', disabled: Boolean(state.busy), onClick: () => { void act(item.sessionId, 'probeSessions', '') }, style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, t('diagnosticsProbe')) : null,
                item.homeChanged ? h('button', { type: 'button', disabled: Boolean(state.busy), onClick: () => { void act(item.sessionId, 'recoverState', 'diagnosticsRecoverDone') }, style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, t('diagnosticsRecoverHome')) : null,
                item.useRecordedAgyHome ? h('button', { type: 'button', disabled: Boolean(state.busy), onClick: () => { void act(item.sessionId, 'clearRecoverState', 'diagnosticsClearRecoverDone') }, style: { border: '0.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', borderRadius: 'var(--dsw-radius-md, 8px)', padding: '2px 8px', font: 'inherit', fontSize: '12px', cursor: 'pointer' } }, t('diagnosticsClearRecoverHome')) : null,
              ),
            ))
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
        h(DiagnosticsSection, { t }),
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

    function usePopoverPosition(open, rootRef, panelRef, setOpen, minWidth = 312) {
      const [pos, setPos] = React.useState(null)
      React.useEffect(() => {
        if (!open) return undefined
        const update = () => {
          const rect = rootRef.current?.getBoundingClientRect?.()
          if (!rect || typeof window === 'undefined') return
          const vw = window.innerWidth || 0
          const vh = window.innerHeight || 0
          setPos({
            left: Math.max(12, Math.min(rect.left, Math.max(12, vw - minWidth))),
            bottom: Math.max(12, vh - rect.top + 8),
          })
        }
        update()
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
          document.removeEventListener?.('keydown', onKeyDown)
          document.removeEventListener?.('pointerdown', onPointerDown)
          window.removeEventListener?.('resize', update)
        }
      }, [open, minWidth])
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

    /** Additive composer dock pill showing live Antigravity runtime phase, elapsed time, context occupancy, and health. */
    function ComposerStatusPill({ useProjection, t, getModelDirectories, sessionId }) {
      const selection = useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const [status, setStatus] = React.useState(null)
      const [now, setNow] = React.useState(() => Date.now())

      React.useEffect(() => {
        if (!isAntigravity || !sessionId) {
          setStatus(null)
          return undefined
        }
        const carrier = resolveFetchCarrier()
        if (!carrier) return undefined

        let cancelled = false
        let reconnectTimer = null
        let activeController = null
        let activeReader = null

        const applySnapshot = payload => {
          if (cancelled || !payload || typeof payload !== 'object') return
          const next = payload.status && typeof payload.status === 'object' ? payload.status : payload
          if (typeof next !== 'object' || next === null) return
          const receivedAt = Date.now()
          setStatus({ ...next, _receivedAt: receivedAt })
          setNow(receivedAt)
        }

        const consumeNdjsonText = text => {
          if (!text) return
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim()
            if (!trimmed) continue
            try {
              applySnapshot(JSON.parse(trimmed))
            } catch {
              // Ignore malformed NDJSON lines.
            }
          }
        }

        const connect = async () => {
          if (cancelled) return
          const controller = typeof AbortController === 'function' ? new AbortController() : null
          activeController = controller
          let retryDelayMs = 3000
          try {
            const response = await carrier(statusRouteUrl(sessionId), {
              method: 'GET',
              credentials: 'same-origin',
              ...(controller ? { signal: controller.signal } : {}),
            })
            if (cancelled) return
            if (!response?.ok) {
              retryDelayMs = response?.status === 403 ? 15000 : 4000
            } else {
              const reader = response.body?.getReader?.()
              if (reader && typeof TextDecoder === 'function') {
                activeReader = reader
                const decoder = new TextDecoder()
                let buffer = ''
                while (!cancelled) {
                  const chunk = await reader.read()
                  if (chunk?.done) break
                  buffer += decoder.decode(chunk.value, { stream: true })
                  const lines = buffer.split(/\r?\n/)
                  buffer = lines.pop() ?? ''
                  for (const line of lines) {
                    const trimmed = line.trim()
                    if (!trimmed) continue
                    try {
                      applySnapshot(JSON.parse(trimmed))
                    } catch {
                      // Ignore malformed NDJSON lines.
                    }
                  }
                }
                buffer += decoder.decode()
                consumeNdjsonText(buffer)
                retryDelayMs = 2000
              } else if (typeof response.text === 'function') {
                const text = await response.text()
                consumeNdjsonText(text)
                retryDelayMs = 5000
              }
            }
          } catch {
            // Reconnect on transient stream failures unless disposed.
          } finally {
            if (activeController === controller) activeController = null
            activeReader = null
          }
          if (!cancelled) {
            reconnectTimer = setTimeout(() => { void connect() }, retryDelayMs)
          }
        }

        void connect()

        return () => {
          cancelled = true
          if (reconnectTimer !== null) clearTimeout(reconnectTimer)
          try { activeController?.abort?.() } catch {}
          try { void activeReader?.cancel?.().catch?.(() => {}) } catch {}
        }
      }, [isAntigravity, sessionId])

      const isActive = isAntigravity && isActiveStatusPhase(status?.phase)
      React.useEffect(() => {
        if (!isActive || typeof setInterval !== 'function') return undefined
        const timer = setInterval(() => setNow(Date.now()), 500)
        return () => {
          if (typeof clearInterval === 'function') clearInterval(timer)
        }
      }, [isActive])

      if (!isAntigravity || !sessionId || !status) return null

      const phaseLabels = {
        idle: t('statusIdle'),
        running: t('statusRunning'),
        compacting: t('statusCompacting'),
        reconnecting: t('statusReconnecting'),
      }
      const phaseLabel = phaseLabels[status.phase] || t('statusIdle')
      const parts = []

      if (isActive) {
        const baseElapsed = Number.isFinite(Number(status.elapsedMs)) ? Math.max(0, Number(status.elapsedMs)) : 0
        const drift = Math.max(0, now - (status._receivedAt ?? now))
        const elapsedSeconds = Math.floor((baseElapsed + drift) / 1000)
        const activity = formatActiveTool(status.activeTool) || phaseLabel
        parts.push(`${activity} ${elapsedSeconds}s`)
      }

      const contextSize = Number(status.contextSize)
      const hasContextUsed = status.contextUsed !== null
        && status.contextUsed !== undefined
        && Number.isFinite(Number(status.contextUsed))
      let hasContextPart = false
      if (Number.isFinite(contextSize) && contextSize > 0 && hasContextUsed) {
        const contextUsed = Math.max(0, Number(status.contextUsed))
        const pct = (contextUsed / contextSize) * 100
        const pctText = pct > 0 && pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`
        parts.push(`${t('statusContext')} ${formatCompactTokens(contextUsed)}/${formatCompactTokens(contextSize)} (${pctText})`)
        hasContextPart = true
      } else if (status.compacted) {
        parts.push(`${t('statusContext')} ${t('statusCompacted')}`)
        hasContextPart = true
      }

      if (status.rewindNotice) {
        parts.push(t('statusRewindNotice'))
      }

      if (status.permissionBypassed) {
        parts.push(t('statusPermissionBypassed'))
      }

      if (status.catalogStale) {
        parts.push(t('statusCached'))
      }

      if (status.lastErrorCode) {
        parts.push(`${t('statusError')}: ${status.lastErrorCode}`)
      }

      if (status.delivery === 'uncertain') {
        parts.push(t('statusDeliveryUncertain'))
      } else if (status.delivery === 'not-delivered') {
        parts.push(t('statusDeliveryNotDelivered'))
      }

      if (parts.length === 0) return null

      const summary = parts.join(' · ')
      const tooltipLines = [summary]
      if (hasContextPart) tooltipLines.push(t('statusContextHint'))
      if (status.rewindNotice) tooltipLines.push(t('statusRewindHint'))
      if (status.permissionBypassed) tooltipLines.push(t('statusPermissionBypassedHint'))
      const tooltip = tooltipLines.join('\n')
      return h('span', {
        'data-composer-stat': 'antigravity-acp-status',
        title: tooltip,
        'aria-label': summary,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '1px 8px',
          borderRadius: 'var(--dsw-radius-sm, 6px)',
          color: status.lastErrorCode
            ? 'var(--dsw-alias-state-error-primary)'
            : status.catalogStale || status.rewindNotice
              ? 'var(--dsw-alias-state-warn-label)'
              : 'var(--dsw-alias-label-tertiary)',
          font: 'inherit',
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          maxWidth: '320px',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
      }, h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, summary))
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

      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, 332)
      if (!isAntigravity) return null

      const groups = snapshot.data?.groups ?? []
      const primaryGroup = selectPrimaryQuotaGroup(groups, activeModel)
      const fiveHour = primaryGroup?.buckets?.find(isFiveHourBucket)
      const weekly = primaryGroup?.buckets?.find(isWeeklyBucket)
      const ringPercent = fiveHour ? fiveHour.remainingPercent : weekly ? weekly.remainingPercent : null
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

      const buttonStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '1px 8px',
        border: 'none',
        borderRadius: 'var(--dsw-radius-sm, 6px)',
        background: open || hovered ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        color: open || hovered ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
        font: 'inherit',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
        cursor: 'pointer',
      }

      return h('span', { ref: rootRef, style: { display: 'inline-flex', minWidth: 0 }, 'data-composer-stat': 'antigravity-acp-quota' },
        h('button', {
          type: 'button',
          style: buttonStyle,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': `${t('quotaTitle')}: ${pillText}`,
          title: open ? undefined : `${t('quotaTitle')}: ${pillText}`,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: () => setOpen(current => !current),
        }, ringPercent !== null ? h(QuotaRing, { percent: ringPercent }) : h(QuotaIcon), h('span', null, pillText)),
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
      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, 312)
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

      return h('span', { ref: rootRef, style: { display: 'inline-flex', alignItems: 'center' } },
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
              ]))),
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

    /** Read-only chat row for an ACP tool snapshot. Never executes or approves anything. */
    function ToolActivityRow({ node, t }) {
      const data = node?.data
      const defaultOpen = data?.ended !== true && (data?.status === 'in_progress' || data?.status === 'pending')
      const [manualOpen, setManualOpen] = React.useState(null)
      const open = manualOpen === null ? defaultOpen : manualOpen
      if (!data || typeof data !== 'object') return null

      const title = typeof data.title === 'string' && data.title
        ? data.title
        : typeof data.name === 'string' && data.name
          ? data.name
          : typeof data.toolCallId === 'string' ? data.toolCallId : t('toolActivityLabel')
      const statusText = toolActivityStatusText(t, data)
      const duration = Number(data.durationMs)
      const contentText = toolActivityContentText(data.content)
      const filesText = Array.isArray(data.locations)
        ? data.locations.map(location => location.line === undefined
          ? location.path
          : `${location.path}:${location.line}`).join('\n')
        : ''
      const rows = []
      if (data.inputSummary) rows.push([t('toolActivityInput'), data.inputSummary])
      if (contentText) rows.push([t('toolActivityOutput'), contentText])
      if (data.outputSummary && data.outputSummary !== contentText) rows.push([t('toolActivityOutput'), data.outputSummary])
      if (filesText) rows.push([t('toolActivityFiles'), filesText])
      if (Number.isSafeInteger(data.exitCode)) rows.push([t('toolActivityExitCode'), String(data.exitCode)])
      if (data.error) rows.push([t('toolActivityError'), data.error])
      const hasDetails = rows.length > 0

      return h('div', { style: { margin: '2px 0', color: 'var(--dsw-alias-label-secondary)' } },
        h('button', {
          type: 'button',
          'aria-expanded': hasDetails ? open : undefined,
          title: hasDetails ? t(open ? 'toolActivityHideDetails' : 'toolActivityShowDetails') : undefined,
          onClick: hasDetails ? () => setManualOpen(!open) : undefined,
          style: {
            display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: '2px 0',
            border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left',
            cursor: hasDetails ? 'pointer' : 'default', minWidth: 0,
          },
        },
        h('span', { 'aria-hidden': true, style: { flex: '0 0 auto', width: '7px', height: '7px', borderRadius: '999px', background: toolActivityStatusColor(data) } }),
        h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' } }, title),
        typeof data.kind === 'string' && data.kind
          ? h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, data.kind)
          : null,
        h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, statusText),
        Number.isFinite(duration) && duration >= 0
          ? h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)', fontVariantNumeric: 'tabular-nums' } }, formatActivityDuration(duration))
          : null,
        hasDetails ? h('span', { 'aria-hidden': true, style: { flex: '0 0 auto', marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } }, open ? '▾' : '▸') : null,
        ),
        hasDetails && open
          ? h('div', { style: { margin: '4px 0 6px 13px', paddingLeft: '10px', borderLeft: '1px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '4px' } },
            rows.map(([label, value], index) => h('div', { key: index, style: { display: 'grid', gridTemplateColumns: '64px minmax(0, 1fr)', gap: '8px', alignItems: 'start' } },
              h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, label),
              h('span', { style: { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-secondary)' } }, value))))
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
      return h('div', { style: { margin: '4px 0', color: 'var(--dsw-alias-label-secondary)' } },
        h('button', {
          type: 'button',
          'aria-expanded': open,
          onClick: () => setOpen(!open),
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', width: '100%', padding: '3px 0',
            border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left',
          },
        },
          h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-brand-primary)' } }, '▣'),
          h('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, t('planTitle')),
          entries.length ? h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, t('planCompletedOf', { completed, total: entries.length })) : null,
          h('span', { 'aria-hidden': true, style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } }, open ? '▾' : '▸'),
        ),
        open
          ? h('div', { style: { margin: '2px 0 4px 13px', paddingLeft: '10px', borderLeft: '1px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '3px' } },
            entries.length
              ? entries.map((entry, index) => h('div', { key: index, style: { display: 'flex', gap: '6px', alignItems: 'start' } },
                  h('span', { 'aria-hidden': true, style: { flex: '0 0 auto', color: entry?.status === 'completed' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)' } }, planEntryMark(entry?.status)),
                  h('span', { style: { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, entry?.content ?? '')))
              : h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, data.text ?? ''))
          : null,
      )
    }

    /** Read-only command catalog card. Commands are still executed by agy through the prompt. */
    function CommandCatalogRow({ node, t }) {
      const data = node?.data
      const [open, setOpen] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const [copied, setCopied] = React.useState('')
      if (!data || typeof data !== 'object') return null
      const allCommands = Array.isArray(data.commands) ? data.commands : []
      const needle = query.trim().toLowerCase()
      const commands = needle
        ? allCommands.filter(command => `${command.name} ${command.description ?? ''}`.toLowerCase().includes(needle))
        : allCommands
      const copyCommand = name => {
        try {
          const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
          if (!clipboard || typeof clipboard.writeText !== 'function') return
          void clipboard.writeText(`/${name} `).then(() => {
            setCopied(name)
            setTimeout(() => setCopied(current => current === name ? '' : current), 1500)
          }, () => {})
        } catch {
          // Clipboard is best-effort; the command name remains visible for manual typing.
        }
      }
      return h('div', { style: { margin: '4px 0', color: 'var(--dsw-alias-label-secondary)' } },
        h('button', {
          type: 'button',
          'aria-expanded': open,
          onClick: () => setOpen(!open),
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', width: '100%', padding: '3px 0',
            border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left',
          },
        },
          h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-brand-primary)' } }, '⌘'),
          h('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, t('commandsTitle')),
          h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, t('commandsCount', { count: allCommands.length })),
          h('span', { 'aria-hidden': true, style: { marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } }, open ? '▾' : '▸'),
        ),
        open
          ? h('div', { style: { margin: '2px 0 4px 13px', paddingLeft: '10px', borderLeft: '1px solid var(--dsw-alias-border-l2)', display: 'flex', flexDirection: 'column', gap: '3px' } },
            h('div', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } },
              data.truncated ? `${t('commandsHint')} ${t('commandsTruncated')}` : t('commandsHint')),
            h('input', {
              type: 'search',
              value: query,
              placeholder: t('commandsSearchPlaceholder'),
              'aria-label': t('commandsSearchPlaceholder'),
              onChange: event => setQuery(event.currentTarget.value),
              style: {
                width: '100%', boxSizing: 'border-box', padding: '3px 6px', font: 'inherit',
                color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-3)',
                border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-sm, 6px)',
              },
            }),
            commands.length
              ? commands.map((command, index) => h('div', { key: index, style: { display: 'flex', gap: '8px', alignItems: 'baseline' } },
                  h('code', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-primary)' } }, `/${command.name}`),
                  h('span', { style: { minWidth: 0, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' } }, command.description ?? ''),
                  command.acceptsInput ? h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)' } }, '…') : null,
                  h('button', {
                    type: 'button',
                    onClick: () => copyCommand(command.name),
                    title: t('commandsCopy'),
                    style: {
                      flex: '0 0 auto', marginLeft: 'auto', padding: '0 6px', border: 'none', background: 'transparent',
                      color: 'var(--dsw-alias-label-tertiary)', font: 'inherit', cursor: 'pointer',
                    },
                  }, copied === command.name ? t('commandsCopied') : t('commandsCopy'))))
              : h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, '—')
          )
          : null,
      )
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
      buildViewNode: context => snapshotViewNode(COMMANDS_KIND, context),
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

    return {
      inject: ['slots', 'locale', 'configForms', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'antigravity-acp: locale')
        const form = ctx.configForms.get(configNamespace)
        const t = ctx.locale.bind(namespace)
        const quota = createQuotaStore()
        const chatForm = ctx.configForms?.get?.('ui-chat')
        // The model directory service may attach after us; read lazily.
        const getModelDirectories = () => ctx.get?.('modelDirectories')

        // Additive dock pill showing live Antigravity runtime status, elapsed time, and context occupancy.
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'antigravity-acp-status',
          order: 20,
          locale: namespace,
          inject: () => ({ t, getModelDirectories }),
        }, ComposerStatusPill)), 'antigravity-acp: composer status pill')

        // Quota shows as a compact ring on the composer tool row, next to the
        // permission and model controls (rendered in hero and composer alike).
        ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'antigravity-acp-quota',
          order: 3,
          locale: namespace,
          inject: () => ({ quota, t, getModelDirectories }),
        }, ComposerQuotaPill)), 'antigravity-acp: input quota ring')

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

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'antigravity-acp-legacy-takeover-confirm',
          locale: namespace,
          inject: () => ({ t }),
        }, LegacyTakeoverConfirm)), 'antigravity-acp: legacy takeover confirmation')

        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: configNamespace,
          order: 62,
          label: () => t('nav'),
          // DSH 0.4's plugin page associates a settings section with its
          // owning bundle by this package name.
          module: '@pianner/dsh-antigravity-acp',
          inject: () => ({
            hooks: { settings: form },
            save: (ops, revision) => form.mutate(ops, revision),
            quota,
            t,
          }),
        }, SettingsSection)), 'antigravity-acp: settings section')
      },
    }
  },
})
