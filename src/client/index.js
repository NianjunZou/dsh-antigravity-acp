window.__ModuleLoader__.load({
  id: '@pianner/dsh-antigravity-acp',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const namespace = 'antigravityAcp'
    const configNamespace = 'antigravity-acp'
    const PROVIDER = 'antigravity-acp'
    const USAGE_PROJECTION = 'antigravityAcpUsage'
    const TURN_USAGE_PROJECTION = 'antigravityAcpTurnUsage'
    const NOTICE_PROJECTION = 'antigravityAcpNotice'
    const QUOTA_ROUTE = '/api/antigravity-acp/quota'
    const CLIENT_QUOTA_STALE_MS = 30 * 1000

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
        autoApproveTools: 'Auto-approve agy native tools',
        autoApproveToolsHint: 'Skip per-tool confirmation for agy native tools (--dangerously-skip-permissions). Bridged DSH tools still obey DSH approval and sandbox rules.',
        sandbox: 'Enable agy sandbox',
        sandboxHint: 'Pass --sandbox to agy acp for extra command isolation.',
        stripHostProxyEnv: 'Strip inherited proxy env vars',
        stripHostProxyEnvHint: 'Clear HTTP_PROXY / HTTPS_PROXY when launching agy. Enable this when using Clash TUN to avoid region errors.',
        approveRiskTitle: 'Auto-approve agy native tools?',
        approveRiskBody: 'agy will execute its own native tools (shell commands, file writes) without asking DSH for permission. Bridged DSH tools remain protected by DSH approval and sandbox policies.',
        approveRiskTerms: 'Use only in trusted workspaces. Turning this off restores per-tool prompts.',
        approveRiskNote: 'Confirmation stages the switch in your draft. Click Save changes to apply.',
        riskCancel: 'Cancel',
        riskConfirm: 'I understand, enable',
        failedReasoning: 'Thinking from interrupted Antigravity response',
        usageTitle: 'Antigravity token usage',
        usageCacheHitPill: 'Cache {percent}%',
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
        autoApproveTools: '自动批准 agy 原生工具',
        autoApproveToolsHint: '跳过 agy 原生工具的逐次确认（--dangerously-skip-permissions）；桥接的 DSH 工具仍受 DSH 审批与沙箱保护。',
        sandbox: '启用 agy 沙箱',
        sandboxHint: '向 agy acp 传递 --sandbox，提供额外的命令隔离。',
        stripHostProxyEnv: '清理代理环境变量',
        stripHostProxyEnvHint: '启动 agy 时清除 HTTP_PROXY / HTTPS_PROXY，Clash TUN 环境推荐开启以避免区域 400。',
        approveRiskTitle: '要自动批准 agy 原生工具吗？',
        approveRiskBody: 'agy 将直接执行其原生工具（含 shell 与文件写入），不再向 DSH 请求逐次确认。经桥接调用的 DSH 工具仍严格遵循 DSH 审批与沙箱。',
        approveRiskTerms: '仅在可信工作区开启；关闭即可恢复逐次确认。',
        approveRiskNote: '确认后仅写入草稿，点击“保存更改”生效。',
        riskCancel: '取消',
        riskConfirm: '我已了解，启用',
        failedReasoning: 'Antigravity 中断前的思考',
        usageTitle: 'Antigravity Token 用量',
        usageCacheHitPill: '缓存命中 {percent}%',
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
        autoApproveTools: value.autoApproveTools === true,
        sandbox: value.sandbox === true,
        stripHostProxyEnv: value.stripHostProxyEnv === true,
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

    function RiskDialog(props) {
      const { t, kind, useDocumentPortal } = props
      const cancelRef = React.useRef(null)
      const confirmRef = React.useRef(null)
      const dialogRef = React.useRef(null)
      const latest = React.useRef(props)
      latest.current = props

      React.useEffect(() => {
        const previous = typeof document !== 'undefined' ? document.activeElement : null
        cancelRef.current?.focus?.()
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopImmediatePropagation()
            latest.current.onCancel()
            return
          }
          if (event.key !== 'Tab') return
          const first = cancelRef.current
          const last = confirmRef.current
          if (!first || !last) return
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          } else if (!dialogRef.current?.contains(document.activeElement)) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener?.('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener?.('keydown', onKeyDown, true)
          if (previous?.isConnected) previous.focus?.()
        }
      }, [])

      const titleId = `dsh-agy-acp-${kind}-risk-title`
      const bodyId = `dsh-agy-acp-${kind}-risk-body`
      return h(PortalOverlay, { useDocumentPortal },
        h('div', { className: 'dsh-agy-acp-risk-root', role: 'presentation' },
          h('div', { className: 'dsh-agy-acp-risk-mask', 'aria-hidden': true, onClick: props.onCancel }),
          h('div', {
            ref: dialogRef,
            className: 'dsh-agy-acp-risk-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': titleId,
            'aria-describedby': bodyId,
            tabIndex: -1,
          },
          h('div', { className: 'dsh-agy-acp-risk-content' },
            h('h2', { id: titleId, className: 'dsh-agy-acp-risk-title' }, t(`${kind}RiskTitle`)),
            h('div', { id: bodyId, className: 'dsh-agy-acp-risk-body' },
              h('p', null, t(`${kind}RiskBody`)),
              h('p', null, t(`${kind}RiskTerms`)),
              h('p', { className: 'dsh-agy-acp-risk-note' }, t(`${kind}RiskNote`)),
            ),
          ),
          h('div', { className: 'dsh-agy-acp-risk-footer' },
            h('button', { ref: cancelRef, type: 'button', className: 'dsh-agy-acp-secondary-button', onClick: props.onCancel }, t('riskCancel')),
            h('button', { ref: confirmRef, type: 'button', className: 'dsh-agy-acp-primary-button', onClick: props.onConfirm }, t('riskConfirm')),
          )),
        ),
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
      const { t, useDocumentPortal } = props
      const [edits, setEdits] = React.useState({})
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const [confirming, setConfirming] = React.useState(undefined)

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
          id: 'dsh-agy-acp-autoApproveTools',
          label: t('autoApproveTools'),
          hint: t('autoApproveToolsHint'),
          checked: draft.autoApproveTools,
          disabled,
          onChange: value => {
            if (value) setConfirming('approve')
            else edit('autoApproveTools', false)
          },
        }),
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
      ),

      confirming ? h(RiskDialog, {
        t,
        key: confirming,
        kind: confirming,
        useDocumentPortal,
        onCancel: () => { setConfirming(undefined) },
        onConfirm: () => {
          edit('autoApproveTools', true)
          setConfirming(undefined)
        },
      }) : null)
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
          useDocumentPortal: props.useDocumentPortal,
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
      .dsh-agy-acp-risk-root { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; }
      .dsh-agy-acp-risk-mask { position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1); backdrop-filter: var(--dsw-mask-blur); }
      .dsh-agy-acp-risk-dialog { box-sizing: border-box; position: relative; display: flex; flex-direction: column; gap: 20px; width: min(420px, 100%); max-height: 100%; padding: 22px 0 24px; overflow: auto; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); }
      .dsh-agy-acp-risk-content { padding: 0 24px; }
      .dsh-agy-acp-risk-title { margin: 0 0 12px; font-size: 16px; line-height: 24px; font-weight: 500; }
      .dsh-agy-acp-risk-body { font-size: 13px; line-height: 20px; }
      .dsh-agy-acp-risk-body p { margin: 0; }
      .dsh-agy-acp-risk-body p + p { margin-top: 12px; }
      .dsh-agy-acp-risk-note { color: var(--dsw-alias-label-secondary); }
      .dsh-agy-acp-risk-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 0 24px; }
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

    const ROUTE_EVENT_KIND = 'antigravity-acp/request-route'
    const FAILED_REASONING_KIND = 'antigravity-acp/failed-reasoning'
    const CHAT_NODE_SLOT = 'conversation.chat.node'
    const startMatch = event => ({ id: String(event.seq), role: 'start' })
    const unchanged = context => context.state

    function extractFailedReasoning(stream) {
      if (!Array.isArray(stream)) return []
      const blocks = new Map()
      let finish
      const blockOf = index => {
        if (!Number.isSafeInteger(index) || index < 0) return undefined
        if (!blocks.has(index)) blocks.set(index, { parts: [] })
        return blocks.get(index)
      }
      const append = (index, texts) => {
        if (!Array.isArray(texts) || !texts.every(item => typeof item === 'string')) return
        const block = blockOf(index)
        if (block && block.final === undefined) {
          for (const item of texts) block.parts.push(item)
        }
      }
      for (const record of stream) {
        if (record?.type === 'reasoning-chunks') { append(record.index, record.texts); continue }
        if (record?.type !== 'chunk') continue
        const chunk = record.chunk
        if (chunk?.type === 'block-start' && chunk.blockType === 'reasoning') blockOf(chunk.index)
        else if (chunk?.type === 'reasoning-delta') append(chunk.index, [chunk.text])
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'reasoning' && typeof chunk.block.text === 'string') {
          const block = blockOf(chunk.index)
          if (block && block.final === undefined) block.final = chunk.block.text
        } else if (chunk?.type === 'finish') finish = chunk.reason?.kind
      }
      if (finish !== 'error' && finish !== 'aborted') return []
      return [...blocks.values()].map(b => b.final ?? b.parts.join('')).filter(text => text.trim() !== '')
    }

    function registerFailedReasoning(ctx, label) {
      ctx.uiConversation.events.register({
        kind: ROUTE_EVENT_KIND,
        match: { 'request/header': startMatch },
        start: (_context, { event }) => ({ provider: event.data?.header?.config?.provider }),
        update: unchanged,
      })
      ctx.uiConversation.events.register({
        kind: FAILED_REASONING_KIND,
        target: 'chat',
        match: { 'assistant/attempt': startMatch },
        start: (_context, { event }, reader) => ({
          blocks: reader.previous(ROUTE_EVENT_KIND)?.state?.provider === PROVIDER
            ? extractFailedReasoning(event.data?.stream)
            : [],
        }),
        update: unchanged,
        buildViewNode(context) {
          const blocks = context.state?.blocks
          if (!blocks?.length || !context.start) return null
          return {
            key: context.key,
            kind: FAILED_REASONING_KIND,
            id: context.id,
            target: 'chat',
            anchorSeq: context.start.event.seq,
            location: context.start.location,
            visibility: 'visible',
            groupTree: 'process',
            data: { blocks },
          }
        },
      })
      const FailedReasoning = ({ node, locale }) => h('details', null,
        h('summary', null, label(locale)),
        node.data.blocks.map((text, index) => h('p', {
          key: index,
          style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
        }, text)),
      )
      ctx.slots.inject(CHAT_NODE_SLOT, () => ctx.slots.register({ name: CHAT_NODE_SLOT, key: FAILED_REASONING_KIND }, FailedReasoning))
    }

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

    /** Additive composer dock pill showing true Antigravity cumulative usage & weighted cache-hit rate. */
    function ComposerUsagePill({ useProjection, useDocumentPortal, t }) {
      const agyUsage = useProjection?.(USAGE_PROJECTION)
      const [open, setOpen] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)

      const uncachedInputTokens = agyUsage?.uncachedInputTokens ?? 0
      const cacheReadTokens = agyUsage?.cacheReadTokens ?? 0
      const cacheWriteTokens = agyUsage?.cacheWriteTokens ?? 0
      const outputTokens = agyUsage?.outputTokens ?? 0
      const billedInput = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
      const total = billedInput + outputTokens
      const visible = Boolean(agyUsage) && (billedInput > 0 || outputTokens > 0)

      React.useEffect(() => { if (!visible && open) setOpen(false) }, [visible, open])
      const pos = usePopoverPosition(open, rootRef, panelRef, setOpen, 312)
      if (!visible) return null

      const cacheHit = formatCacheHitPercent(cacheReadTokens, billedInput)
      const cacheHitText = cacheHit !== null ? t('usageCacheHitPill', { percent: cacheHit }) : null
      const totalText = t('usageCount', { count: formatCompactTokens(total) })
      const fullText = cacheHitText ? `${totalText} · ${cacheHitText}` : totalText
      const exactCount = value => t('usageCount', { count: formatExactTokens(value) })
      const rows = [
        cacheHit !== null && [t('usageCacheHit'), `${cacheHit}%`],
        [t('usageInput'), exactCount(uncachedInputTokens)],
        [t('usageCacheRead'), exactCount(cacheReadTokens)],
        cacheWriteTokens !== 0 && [t('usageCacheWrite'), exactCount(cacheWriteTokens)],
        [t('usageOutput'), exactCount(outputTokens)],
      ].filter(Boolean)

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

      return h('span', { ref: rootRef, style: { display: 'inline-flex', minWidth: 0 }, 'data-composer-stat': 'antigravity-acp-usage' },
        h('button', {
          type: 'button',
          style: buttonStyle,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': fullText,
          title: open ? undefined : fullText,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: () => setOpen(current => !current),
        }, h(DatabaseIcon), h('span', null, fullText)),
        open ? h(PortalOverlay, { useDocumentPortal },
          h('div', { ref: panelRef, role: 'dialog', 'aria-label': t('usageTitle'), style: popoverPanelStyle(pos, 300, 420) },
            h('div', {
              style: {
                display: 'flex', justifyContent: 'space-between', gap: '16px',
                marginBottom: '8px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500,
              },
            },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h(DatabaseIcon), t('usageTitle')),
            h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, exactCount(total))),
            h('dl', {
              style: {
                display: 'grid', gridTemplateColumns: 'minmax(76px, auto) minmax(0, 1fr)',
                gap: '6px 16px', margin: 0, paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)',
              },
            }, rows.flatMap(([label, val], idx) => [
              h('dt', { key: `dt-${idx}`, style: { margin: 0, color: 'var(--dsw-alias-label-tertiary)' } }, label),
              h('dd', { key: `dd-${idx}`, style: { margin: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, val),
            ]))),
        ) : null,
      )
    }

    /**
     * DSH 0.3.0-rc.3 renders a native `usage` pill from the `tokenUsage`
     * projection. That projection's last-wins usage sample is the synthetic
     * context-pressure chunk this adapter emits after the billed chunk (needed
     * for ContextMeter), so the native numbers lose cache fields. Shadow the
     * native `usage` cell at a lower priority: Antigravity sessions show the
     * true billed totals from `antigravityAcpUsage`, all other sessions keep
     * the native pill untouched.
     */
    /**
     * Invisible session-scope bridge: subscribes to the `antigravityAcpNotice`
     * projection and surfaces its text through the official composer notice
     * channel (`conversation.input.for(actx).notify`). First observed seq is
     * only a baseline, so reopening a Session never replays an old notice.
     */
    function AntigravityNoticeBridge({ useProjection, sessionId, getSessions }) {
      const notice = useProjection?.(NOTICE_PROJECTION)
      const stateRef = React.useRef({ sessionId: null, baseline: 0 })

      React.useEffect(() => {
        if (notice === undefined) return
        const state = stateRef.current
        if (state.sessionId !== sessionId) {
          stateRef.current = { sessionId, baseline: notice?.seq ?? 0 }
          return
        }
        if (!notice || typeof notice.seq !== 'number' || notice.seq <= state.baseline) return
        state.baseline = notice.seq
        try {
          const sessions = getSessions?.()
          const actx = sessions?.scope?.(sessionId)
          if (!actx) return
          const conversation = actx.get?.('conversation')
          conversation?.input?.for?.(actx)?.notify?.('info', notice.text)
        } catch (error) {
          // Notice is best-effort; never break rendering.
          console.warn('antigravity-acp: failed to surface the composer notice', error)
        }
      }, [notice, sessionId, getSessions])

      return null
    }

    function AntigravityUsageDockEntry(props) {
      const agyUsage = props.useProjection?.(USAGE_PROJECTION)
      const selection = props.useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(props.getModelDirectories, props.sessionId)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const mode = props.useChatSettings?.(snapshot => snapshot?.value?.performanceUsage) ?? 'detailed'
      if (isAntigravity) return agyUsage ? h(ComposerUsagePill, props) : null
      const NativeUsagePill = props.findNativeUsage?.()
      if (!NativeUsagePill) return null
      return h(NativeUsagePill, {
        useProjection: props.useProjection,
        usePerformanceUsage: selector => selector(mode),
        t: props.chatT,
      })
    }

    /** Additive composer dock pill showing 5h / 7d remaining quota with SWR refresh. */
    function ComposerQuotaPill({ useProjection, useDocumentPortal, quota, t, getModelDirectories, sessionId }) {
      const selection = useProjection?.('modelSelection')
      const directoryCurrent = useModelDirectoryCurrent(getModelDirectories, sessionId)
      const agyUsage = useProjection?.(USAGE_PROJECTION)
      const activeRoute = selection?.next ?? selection?.lastUsed ?? directoryCurrent ?? undefined
      const isAntigravity = selectedProviderOf({ next: activeRoute }) === PROVIDER
      const activeModel = isAntigravity ? activeRoute?.model : undefined
      const snapshot = useQuotaSnapshot(quota)
      const [open, setOpen] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const lastUsageTotalRef = React.useRef(0)

      const usageTotal = agyUsage
        ? (agyUsage.uncachedInputTokens ?? 0) + (agyUsage.cacheReadTokens ?? 0)
          + (agyUsage.cacheWriteTokens ?? 0) + (agyUsage.outputTokens ?? 0)
        : 0

      React.useEffect(() => {
        if (!isAntigravity) {
          if (open) setOpen(false)
          return
        }
        quota.ensureLoaded()
      }, [isAntigravity, quota, open])

      React.useEffect(() => {
        if (!isAntigravity) return
        if (usageTotal > 0 && usageTotal !== lastUsageTotalRef.current) {
          const hadPrevious = lastUsageTotalRef.current > 0
          lastUsageTotalRef.current = usageTotal
          if (hadPrevious) quota.maybeRefreshAfterTurn()
        }
      }, [isAntigravity, usageTotal, quota])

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

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'antigravity-acp: locale')
        const form = ctx.configForms.get(configNamespace)
        const t = ctx.locale.bind(namespace)
        const quota = createQuotaStore()
        const chatForm = ctx.configForms?.get?.('ui-chat')
        // The model directory service may attach after us; read lazily.
        const getModelDirectories = () => ctx.get?.('modelDirectories')

        ctx.inject(['uiConversation'], scope => registerFailedReasoning(scope, () => t('failedReasoning')))

        // Shadow the native `usage` dock cell (same id, lower priority) so
        // Antigravity sessions show true billed usage instead of the
        // context-pressure sample; other sessions still get the native pill.
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'usage',
          order: 1,
          priority: -1,
          locale: namespace,
          inject: () => ({
            ...(chatForm ? { hooks: { chatSettings: chatForm } } : {}),
            t,
            chatT: ctx.locale.bind('chat'),
            getModelDirectories,
            findNativeUsage: () => {
              for (const entry of ctx.slots.entries('conversation.composer.dock')) {
                if (entry?.options?.id === 'usage' && entry.component !== AntigravityUsageDockEntry) return entry.component
              }
              return null
            },
          }),
        }, AntigravityUsageDockEntry)), 'antigravity-acp: usage pill shadow')

        // Invisible bridge that turns the notice projection into an immediate
        // composer notice via the official conversation.input interface.
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'antigravity-acp-notice',
          order: 100,
          locale: namespace,
          inject: () => ({ t, getSessions: () => ctx.get?.('sessions') }),
        }, AntigravityNoticeBridge)), 'antigravity-acp: notice bridge')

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

        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: configNamespace,
          order: 62,
          label: () => t('nav'),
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
