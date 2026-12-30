import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import * as sessionStore from '@deepseek-ai/dsh-session-store'
import { truncateSummary } from './binding-store.js'
import {
  INCOMPLETE_RECONNECT_COOLDOWN_MS,
  isOrchestratorModel,
  withDispatchCompatibleReasoning,
} from './catalog.js'
import { CatalogManager } from './catalog-manager.js'
import {
  CONFIG_KEYS,
  configValueEqual,
  DEFAULT_CANCEL_WAIT_MS,
  DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
  DEFAULT_FORCE_EXIT_WAIT_MS,
  DEFAULT_MODEL_CATALOG_WAIT_MS,
  DEFAULT_SLEEP_CHECK_INTERVAL_MS,
  DEFAULT_SLEEP_DRIFT_THRESHOLD_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'
import { openDshToolBridge } from './dsh-tool-bridge.js'
import { AntigravityError, classifyAcpError, formatAcpDiagnosticSuffix, isAuthRequired, isTemporaryAgyRpcError } from './errors.js'
import {
  adoptLegacyTakeoverBinding,
  buildPromptBlocks,
  hasActiveImages,
  hasDshRewindMarker,
  isAgentMessage,
  isHumanMessage,
  isSubagentSession,
  isTimelinePriorityNotice,
  MAX_SINGLE_IMAGE_BYTES,
  optionValues,
  resolvePendingMessages,
} from './model-utils.js'
import { BRIDGE_CALL_EVENT, COMMANDS_EVENT, PERMISSION_EVENT, PLAN_EVENT } from './acp-snapshots.js'
import {
  buildRecordedStateEnvOverrides,
  currentAgyHome,
  hasRecordedStateChanged,
  recordedAgyStateFields,
} from './agy-state.js'
import { resolveForkSource } from './fork-resolver.js'
import { inheritedForkCount } from './fork-source.js'
import { isLegacyAntigravityProvider } from './model-family-guard.js'
import { NativeAcpSession, resolveDesiredAcpMode } from './native-session.js'
import { resolveOrchestratorSessionPolicy } from './orchestrator-policy.js'
import { ORCHESTRATOR_TURN_EVENT } from './orchestrator-telemetry.js'
import { openSubagentBridge } from './subagent-bridge.js'
import { TOOL_ACTIVITY_EVENT, TOOL_DETAIL_EVENT } from './tool-activity.js'
import { PROVIDER } from './usage-projection.js'

export { PROVIDER }

// Resolved defensively via namespace import so a future 0.4.x DSH release
// removing or renaming this experimental helper degrades log-only cards
// cleanly instead of failing ESM module evaluation.
const appendPluginRecord = typeof sessionStore?.appendPluginRecord === 'function'
  ? sessionStore.appendPluginRecord
  : undefined

const DEFAULT_SESSION_IDLE_TTL_MS = 8 * 60 * 1000
const SUBAGENT_SESSION_IDLE_TTL_MS = 60 * 1000
const DEFAULT_MAX_CACHED_SESSIONS = 4
const MAX_RETAINED_SESSION_STATE = 200

function setBoundedMap(map, key, value, max = MAX_RETAINED_SESSION_STATE) {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function addBoundedSet(set, key, max = MAX_RETAINED_SESSION_STATE) {
  set.delete(key)
  set.add(key)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

const RESTART_CONFIG_KEYS = ['sandbox', 'stripHostProxyEnv', 'dangerouslySkipPermissions']

function failure(message, code) {
  return new LlmError(message, code)
}

function formatTokenCount(count) {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}

function formatCompactSummary(result) {
  const beforeUsed = result.before?.used
  const afterUsed = result.after?.used
  const size = result.after?.size ?? result.before?.size
  if (beforeUsed !== undefined && afterUsed !== undefined && afterUsed < beforeUsed && size !== undefined) {
    return `Compacted Antigravity context (${formatTokenCount(beforeUsed)} → ${formatTokenCount(afterUsed)} / ${formatTokenCount(size)}).`
  }
  if (afterUsed !== undefined && beforeUsed !== undefined && afterUsed < beforeUsed) {
    return `Compacted Antigravity context (${formatTokenCount(beforeUsed)} → ${formatTokenCount(afterUsed)} tokens).`
  }
  return 'Compacted Antigravity context. Reduced occupancy will update in the ACP status pill on the next turn.'
}

function classify(error, { stderrTail = '', lastSummary = '' } = {}) {
  if (error instanceof LlmError) return error
  const classified = classifyAcpError(error, { stderrTail, lastSummary })
  return failure(classified.message, classified.code)
}


function validTitleMessageSeqs(seqs) {
  if (!Array.isArray(seqs) || seqs.length === 0) return []
  const seen = new Set()
  const result = []
  for (const seq of seqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) continue
    seen.add(seq)
    result.push(seq)
  }
  return result
}

function extractHumanMessageSeqs(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  const seen = new Set()
  const result = []
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    if (event?.data?.source?.kind !== 'user') continue
    const seq = event.seq
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) continue
    seen.add(seq)
    result.push(seq)
  }
  return result
}

/**
 * Whether a Session without an existing agy binding may enter Antigravity ACP.
 * - a root Session: allowed while no assistant history exists yet and the
 *   session is not already anchored to another provider (so a failed or timed-out
 *   first turn before binding can be retried cleanly in the same Session);
 * - a delegated subagent: its task arrives as an `agent-message` user prompt
 *   (possibly several queued before the first reply), so allow it under the
 *   same no-assistant-history invariant.
 */
export function canStartAntigravitySession({ subagentSession, messages, userMessages, headerProvider } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const users = Array.isArray(userMessages) ? userMessages : []
  if (users.length < 1) return false
  if (list.some(message => message?.role === 'assistant')) return false
  if (headerProvider !== undefined && headerProvider !== PROVIDER) return false
  return Boolean(subagentSession || users.length >= 1)
}

/**
 * Native DSH LLM adapter backed by persistent, append-only `agy acp` sessions,
 * with per-model reasoning catalogs, curated DSH tool bridging, and all-model subagent routing.
 */
export class AntigravityAcpAdapter extends LlmAdapter {
  constructor(config, ctx, store, options = {}) {
    super()
    this.config = config
    this.ctx = ctx
    this.store = store
    this.sessions = new Map()
    this.sessionMeta = new Map()
    this.idleTimers = new Map()
    this.activePrompts = new Map()
    this.retiring = new Set()
    this.incompleteReconnectBySession = new Map()
    this.pendingEnvOverrides = new Map()
    this.recordedHomeActive = new Set()
    this.sandboxOverrideBySession = new Map()
    this.lastCommandsKeyBySession = new Map()
    this.latestCommandsBySession = new Map()
    this.permissionAuditBySession = new Map()
    this.subagentRecordsBySession = new Map()
    this.configGeneration = 0
    this.lastConfig = snapshotConfig(config)
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS
    this.subagentIdleTtlMs = options.subagentIdleTtlMs ?? SUBAGENT_SESSION_IDLE_TTL_MS
    this.maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS
    this.incompleteReconnectCooldownMs = options.incompleteReconnectCooldownMs ?? INCOMPLETE_RECONNECT_COOLDOWN_MS
    this.onModelsUpdated = options.onModelsUpdated
    this.statusService = options.statusService
    this.dynamicCommands = options.dynamicCommands
    this.now = options.now ?? (() => Date.now())
    this.firstActivityTimeoutMs = options.firstActivityTimeoutMs ?? DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    this.cancelWaitMs = options.cancelWaitMs ?? DEFAULT_CANCEL_WAIT_MS
    this.modelCatalogWaitMs = options.modelCatalogWaitMs ?? DEFAULT_MODEL_CATALOG_WAIT_MS
    this.temporaryRetryDelayMs = options.temporaryRetryDelayMs ?? 500
    this.disposeController = new AbortController()
    this.disposed = false
    this.tasks = new Set()
    this.catalogManager = new CatalogManager({
      config,
      ctx,
      store,
      sessions: this.sessions,
      now: this.now,
      catalogFreshTtlMs: options.catalogFreshTtlMs,
      coldStartWaitMs: options.coldStartWaitMs,
      discoveryTimeoutMs: options.discoveryTimeoutMs,
      firstActivityTimeoutMs: this.firstActivityTimeoutMs,
      stallTimeoutMs: this.stallTimeoutMs,
      cancelWaitMs: this.cancelWaitMs,
      onModelsUpdated: this.onModelsUpdated,
      statusService: this.statusService,
      disposeSignal: this.disposeController.signal,
      track: task => this.#track(task),
      getGeneration: () => this.configGeneration,
      isDisposed: () => this.disposed,
      assertDeployment: cfg => this.assertDeployment(cfg),
      inputModalitiesFor: supportsImage => this.inputModalitiesFor(supportsImage),
    })

    this.sleepCheckIntervalMs = options.sleepCheckIntervalMs ?? DEFAULT_SLEEP_CHECK_INTERVAL_MS
    this.sleepDriftThresholdMs = options.sleepDriftThresholdMs ?? DEFAULT_SLEEP_DRIFT_THRESHOLD_MS
    this.lastSleepTick = this.now()
    this.sleepTimer = undefined
  }

  /** Best-effort, log-only snapshot sink. Never let it affect a prompt. */
  #pluginRecordSink(agent, eventType, label) {
    let warned = false
    return snapshot => {
      if (typeof appendPluginRecord !== 'function') return
      if (!agent?.session || typeof agent.session.append !== 'function') return
      try {
        appendPluginRecord(agent.session, eventType, snapshot)
      } catch (error) {
        if (warned) return
        warned = true
        this.ctx.logger?.warn?.(`antigravity-acp: failed to record ${label}: ${String(error)}`)
      }
    }
  }

  /** Best-effort, log-only view of ACP tool activity. Never let it affect a prompt. */
  #toolActivitySink(agent) {
    return this.#pluginRecordSink(agent, TOOL_ACTIVITY_EVENT, 'tool activity')
  }

  /** Best-effort, log-only view of rich terminal ACP tool details. */
  #toolDetailSink(agent) {
    return this.#pluginRecordSink(agent, TOOL_DETAIL_EVENT, 'tool detail')
  }

  /** Best-effort, log-only audit of host DSH tool/subagent bridge calls. */
  #bridgeCallSink(agent) {
    return this.#pluginRecordSink(agent, BRIDGE_CALL_EVENT, 'bridge call')
  }

  /** Best-effort, log-only record of per-turn Planner vs Executor telemetry. */
  #orchestratorTurnSink(agent) {
    return this.#pluginRecordSink(agent, ORCHESTRATOR_TURN_EVENT, 'orchestrator turn')
  }

  /** Register agy slash commands into DSH's native `/` registry without writing noisy chat cards. */
  #commandsSnapshotSink(sessionId, agent) {
    return snapshot => {
      if (!snapshot) return
      setBoundedMap(this.latestCommandsBySession, sessionId, snapshot)
      const synced = this.dynamicCommands?.sync?.(agent, snapshot) === true
      const key = JSON.stringify(snapshot)
      if (!synced && this.lastCommandsKeyBySession.get(sessionId) === key) return
      setBoundedMap(this.lastCommandsKeyBySession, sessionId, key)
    }
  }

  /** Sync agy-generated titles into DSH session/title without overriding user renames. */
  #sessionTitleSink(agent, getModel) {
    let pendingTitleSeq = 0
    return rawTitle => {
      if (this.disposed || typeof rawTitle !== 'string') return
      const cleaned = rawTitle
        .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
        .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const normalized = truncateSummary(cleaned, 120)
      if (!normalized) return
      if (typeof agent?.session?.append !== 'function') return

      const commit = messageSeqs => {
        if (this.disposed || !messageSeqs.length) return
        const latest = this.ctx.get?.('sessionTitle')?.get?.(agent?.session)
        if (latest?.source?.kind === 'user' || latest?.title === normalized) return
        const upperBound = Number.isSafeInteger(agent?.session?.seq) ? agent.session.seq : undefined
        const boundedSeqs = upperBound === undefined
          ? messageSeqs
          : messageSeqs.filter(seq => seq < upperBound)
        if (!boundedSeqs.length) return
        const model = getModel?.()
        agent.session.append('session/title', {
          title: normalized,
          messageSeqs: boundedSeqs,
          source: {
            kind: 'provider',
            provider: PROVIDER,
            ...(model ? { model: { provider: PROVIDER, model } } : {}),
          },
        })
      }

      try {
        const current = this.ctx.get?.('sessionTitle')?.get?.(agent?.session)
        if (current?.source?.kind === 'user' || current?.title === normalized) return
        const existingSeqs = validTitleMessageSeqs(current?.messageSeqs)
        if (existingSeqs.length > 0) {
          commit(existingSeqs)
          return
        }
        if (typeof agent?.session?.readEvents !== 'function') return
        const token = ++pendingTitleSeq
        void this.#track(
          Promise.resolve()
            .then(() => agent.session.readEvents())
            .then(events => {
              if (token !== pendingTitleSeq) return
              commit(extractHumanMessageSeqs(events))
            })
            .catch(error => {
              this.ctx.logger?.warn?.(`antigravity-acp: failed to sync session title: ${String(error)}`)
            }),
        )
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to sync session title: ${String(error)}`)
      }
    }
  }

  /** Mirror agy current_mode_update transitions back into DSH ctx.planMode (skip internal Orchestrator plan transitions). */
  #modeChangeSink(agent, getModel) {
    return ({ prevMode, modeId } = {}) => {
      try {
        if (isOrchestratorModel(getModel?.())) return
        const planMode = this.ctx.get?.('planMode')
        if (typeof planMode?.get !== 'function' || typeof planMode?.set !== 'function') return
        const current = planMode.get(agent)
        const effectiveActive = Boolean(current?.pending ?? current?.active)
        if (modeId === 'plan' && !effectiveActive) {
          planMode.set(agent, true)
        } else if (prevMode === 'plan' && modeId !== 'plan' && effectiveActive) {
          planMode.set(agent, false)
        }
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to sync plan mode from agy: ${String(error)}`)
      }
    }
  }

  /** Compute the desired ACP mode from DSH planMode and permissionPresets. */
  #resolveDesiredMode(agent, session) {
    const planState = this.ctx.get?.('planMode')?.get?.(agent)
    const planActive = Boolean(planState?.pending ?? planState?.active)
    const preset = this.ctx.get?.('permissionPresets')?.current?.(agent?.session)
    const approval = this.ctx.get?.('approval')
    const approvalPolicy = approval?.overrideOf?.(agent?.session) ?? approval?.config?.policy ?? 'ask'
    return resolveDesiredAcpMode({
      planActive,
      preset,
      approvalPolicy,
      availableModes: session?.availableModes,
      supportsAutoReview: session?.process?.supportsAutoReview,
    })
  }

  /** Record permission audit both in-memory (for Diagnostics UI) and as log-only session record. */
  #permissionDecisionSink(sessionId, agent) {
    const sink = this.#pluginRecordSink(agent, PERMISSION_EVENT, 'permission decision')
    return decision => {
      if (!decision) return
      const current = this.permissionAuditBySession.get(sessionId) ?? {
        allowed: 0,
        denied: 0,
        cancelled: 0,
        lastDecision: null,
      }
      if (decision.selected === 'allow_once' || decision.selected === 'allow_always') current.allowed += 1
      else if (decision.selected === 'reject_once' || decision.selected === 'reject_always') current.denied += 1
      else current.cancelled += 1
      current.lastDecision = {
        toolName: decision.toolName ?? null,
        selected: decision.selected ?? 'cancelled',
        reason: decision.reason ?? null,
        preset: decision.preset ?? null,
        at: this.now(),
      }
      setBoundedMap(this.permissionAuditBySession, sessionId, current)
      sink(decision)
    }
  }

  getPermissionAudit(sessionId) {
    const entry = this.permissionAuditBySession.get(sessionId)
    if (!entry) return null
    return {
      allowed: entry.allowed,
      denied: entry.denied,
      cancelled: entry.cancelled,
      lastDecision: entry.lastDecision ? { ...entry.lastDecision } : null,
    }
  }

  /**
   * Resolve ordered, deduplicated extra workspace directories (DSH 0.4 multi-dir
   * workspaces) excluding the primary `cwd`. Returns `[]` when unavailable.
   */
  #resolveAdditionalDirectories(sessionId, cwd) {
    try {
      const registry = this.ctx.get?.('workspaceRegistry')
      const workspace = registry?.resolveBySession?.(sessionId)
      const envId = workspace?.defaultEnvironmentId
      const env = envId ? registry?.environments?.get?.(envId) : undefined
      const resources = Array.isArray(env?.resources) ? env.resources : []
      const dirs = []
      const seen = new Set(typeof cwd === 'string' && cwd ? [cwd] : [])
      for (const resource of resources) {
        if (resource?.kind !== 'dir') continue
        const dir = typeof resource.path === 'string' ? resource.path.trim() : ''
        if (!dir || seen.has(dir)) continue
        seen.add(dir)
        dirs.push(dir)
      }
      return dirs
    } catch {
      return []
    }
  }

  /**
   * Respect explicit DSH `/permission` restrictions (such as `read-only`,
   * `workspace-write`, `auto`, or `approvalPolicy === 'never'`) even when
   * `config.dangerouslySkipPermissions` defaults to `true`.
   */
  #effectiveSessionConfig(config, agent) {
    let skipPermissions = config.dangerouslySkipPermissions === true
    if (skipPermissions) {
      const preset = this.ctx.get?.('permissionPresets')?.current?.(agent?.session)
      const approval = this.ctx.get?.('approval')
      const policy = approval?.overrideOf?.(agent?.session) ?? approval?.config?.policy
      const restrictedPreset = typeof preset === 'string' && preset.length > 0 && preset !== 'danger-full-access'
      if (restrictedPreset || policy === 'never') skipPermissions = false
    }
    const sessionId = agent?.session?.id ?? agent?.id
    const sandbox = sessionId ? this.effectiveSandbox(sessionId, config) : Boolean(config.sandbox)
    if (skipPermissions === config.dangerouslySkipPermissions && sandbox === config.sandbox) return config
    return Object.freeze({ ...config, dangerouslySkipPermissions: skipPermissions, sandbox })
  }

  get catalog() { return this.catalogManager.catalog }
  set catalog(value) { this.catalogManager.catalog = value }

  get catalogFetchedAt() { return this.catalogManager.catalogFetchedAt }
  set catalogFetchedAt(value) { this.catalogManager.catalogFetchedAt = value }

  get catalogStale() { return this.catalogManager.catalogStale }
  set catalogStale(value) { this.catalogManager.catalogStale = value }

  get discoveredContextWindows() { return this.catalogManager.discoveredContextWindows }
  set discoveredContextWindows(value) { this.catalogManager.discoveredContextWindows = value }

  get discovery() { return this.catalogManager.discovery }
  set discovery(value) { this.catalogManager.discovery = value }

  canToggleSandbox(sessionId) {
    const agent = this.ctx?.agents?.get?.(sessionId)
    return !isSubagentSession(agent, this.ctx)
  }

  /** Resolve the per-session effective `--sandbox` value with zero-migration fallback. */
  effectiveSandbox(sessionId, config = snapshotConfig(this.config)) {
    if (!sessionId) return Boolean(config.sandbox)
    if (this.sandboxOverrideBySession.has(sessionId)) return this.sandboxOverrideBySession.get(sessionId)
    const binding = this.store?.snapshotBinding?.(sessionId) ?? this.store?.get?.(sessionId)
    if (typeof binding?.sandbox === 'boolean') return binding.sandbox
    const agent = this.ctx?.agents?.get?.(sessionId)
    if (isSubagentSession(agent, this.ctx)) {
      try {
        const root = this.ctx.get?.('subagents')?.rootOf?.(agent)
        const parentId = root?.id ?? root?.session?.id
        if (parentId && parentId !== sessionId) {
          if (this.sandboxOverrideBySession.has(parentId)) return this.sandboxOverrideBySession.get(parentId)
          const parentBinding = this.store?.snapshotBinding?.(parentId) ?? this.store?.get?.(parentId)
          if (typeof parentBinding?.sandbox === 'boolean') return parentBinding.sandbox
        }
      } catch {
        // Fall through to the global default.
      }
    }
    return Boolean(config.sandbox)
  }

  /**
   * Toggle agy terminal isolation for one DSH Session only. Preserves the
   * agySessionId on process replacement so conversation context is retained.
   */
  async setSessionSandbox(sessionId, enabled) {
    if (!sessionId || typeof enabled !== 'boolean') {
      const error = new AntigravityError('DIAGNOSTICS_BAD_REQUEST', 'sessionId and boolean enabled are required.')
      error.status = 400
      throw error
    }
    if ((this.activePrompts.get(sessionId) ?? 0) > 0) {
      const error = new AntigravityError(
        'ACP_TURN_IN_PROGRESS',
        'Cannot toggle agy sandbox while an Antigravity turn is actively running.',
      )
      error.status = 409
      throw error
    }
    const binding = await this.store?.get?.(sessionId)
    if (binding) {
      await this.store.put(sessionId, { ...binding, sandbox: enabled, updatedAt: this.now() })
      this.sandboxOverrideBySession.delete(sessionId)
    } else {
      setBoundedMap(this.sandboxOverrideBySession, sessionId, enabled)
    }
    const live = this.sessions.get(sessionId)
    let hadLiveSession = false
    if (live && Boolean(live.config?.sandbox) !== enabled) {
      const result = await this.reconnectSession(sessionId)
      hadLiveSession = result.hadLiveSession
    }
    this.statusService?.update?.(sessionId, { sandbox: enabled })
    return { sessionId, sandbox: enabled, hadLiveSession }
  }

  /** Diagnostics: close the live ACP process for one session but keep its binding. */
  async reconnectSession(sessionId, { force = false } = {}) {
    if (!force && (this.activePrompts.get(sessionId) ?? 0) > 0) {
      const error = new AntigravityError(
        'ACP_TURN_IN_PROGRESS',
        'Cannot reconnect while an Antigravity turn is actively running. Stop the turn first or pass force: true.',
      )
      error.status = 409
      throw error
    }
    const session = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.sessionMeta.delete(sessionId)
    this.clearIdleTimer(sessionId)
    this.clearSleepTimerIfIdle()
    if (session) await (session.forceClose?.() ?? session.close?.())
    return { sessionId, hadLiveSession: Boolean(session), binding: Boolean(await this.store.get(sessionId)) }
  }

  /**
   * Diagnostics: retry this session with the HOME/XDG data directory recorded
   * when the binding was created. Persists `useRecordedAgyHome: true` on the
   * binding so subsequent idle evictions, sleep reconnects, or restarts keep
   * pointing agy at the recorded data directory until cleared.
   */
  armRecordedStateRecovery(sessionId) {
    const binding = this.store?.snapshotBinding?.(sessionId) ?? this.store?.get?.(sessionId)
    if (!binding?.agyHome) return { armed: false, reason: 'no-recorded-home' }
    if (!hasRecordedStateChanged(binding)) return { armed: false, reason: 'home-unchanged', home: binding.agyHome }
    const overrides = buildRecordedStateEnvOverrides(binding)
    setBoundedMap(this.pendingEnvOverrides, sessionId, overrides)
    addBoundedSet(this.recordedHomeActive, sessionId)
    if (binding.useRecordedAgyHome !== true && typeof this.store?.put === 'function') {
      const updated = { ...binding, useRecordedAgyHome: true, updatedAt: this.now() }
      const persist = Promise.resolve(this.store.put(sessionId, updated))
        .catch(error => {
          this.ctx.logger?.warn?.(`antigravity-acp: failed to persist recorded home recovery flag: ${String(error)}`)
        })
      this.#track(persist)
    }
    return { armed: true, home: binding.agyHome }
  }

  async clearRecordedStateRecovery(sessionId) {
    this.pendingEnvOverrides.delete(sessionId)
    this.recordedHomeActive.delete(sessionId)
    const binding = await this.store?.get?.(sessionId)
    if (!binding) return { cleared: false }
    if (!binding.useRecordedAgyHome) return { cleared: false }
    const next = { ...binding, updatedAt: this.now() }
    delete next.useRecordedAgyHome
    await this.store.put(sessionId, next)
    return { cleared: true }
  }

  /** Diagnostics: probe agy `session/list` on a live session to verify remote session presence. */
  async probeRemoteSessions(sessionId) {
    const binding = await this.store?.get?.(sessionId)
    const session = this.sessions.get(sessionId)
    if (!session?.process) return { supported: false, live: false, found: null }
    if (!session.process.supportsSessionList) return { supported: false, live: true, found: null }
    const result = await session.process.listSessions({ cwd: binding?.cwd })
    const sessions = Array.isArray(result?.sessions) ? result.sessions : []
    const found = binding?.agySessionId
      ? sessions.some(item => item?.sessionId === binding.agySessionId)
      : false
    return {
      supported: true,
      live: true,
      found,
      total: sessions.length,
      agySessionId: binding?.agySessionId ?? null,
    }
  }

  providerInfo(provider) {
    return { id: provider, name: 'Antigravity ACP' }
  }

  clearIdleTimer(sessionId) {
    const timer = this.idleTimers.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.idleTimers.delete(sessionId)
  }

  retireSessions(sessions) {
    if (!sessions.length) return
    const closing = Promise.allSettled(sessions.map(session => session.close()))
    this.retiring.add(closing)
    void closing.then(() => { this.retiring.delete(closing) })
  }

  ensureSleepTimer() {
    if (this.disposed || this.sleepTimer) return
    if (!(this.sleepCheckIntervalMs > 0 && Number.isFinite(this.sleepCheckIntervalMs))) return
    this.lastSleepTick = this.now()
    this.sleepTimer = setInterval(() => {
      if (this.sessions.size === 0) {
        this.clearSleepTimer()
        return
      }
      const currentNow = this.now()
      if (currentNow - this.lastSleepTick > this.sleepDriftThresholdMs) {
        for (const [id, session] of this.sessions) {
          if ((this.activePrompts.get(id) ?? 0) === 0) {
            session.staleAfterSleep = true
          }
        }
      }
      this.lastSleepTick = currentNow
    }, this.sleepCheckIntervalMs)
    this.sleepTimer.unref?.()
  }

  clearSleepTimer() {
    if (!this.sleepTimer) return
    clearInterval(this.sleepTimer)
    this.sleepTimer = undefined
  }

  clearSleepTimerIfIdle() {
    if (this.sessions.size === 0) this.clearSleepTimer()
  }

  retireAllSessions() {
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionMeta.clear()
    this.clearSleepTimerIfIdle()
    this.retireSessions(sessions)
  }

  touchSession(sessionId, session) {
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, session)
    this.ensureSleepTimer()
  }

  scheduleIdleEviction(sessionId, session) {
    this.clearIdleTimer(sessionId)
    const isSubagent = this.sessionMeta.get(sessionId)?.isSubagent === true
    const ttlMs = isSubagent ? this.subagentIdleTtlMs : this.sessionIdleTtlMs
    if (this.disposed || !(ttlMs > 0 && Number.isFinite(ttlMs))) return
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId)
      if ((this.activePrompts.get(sessionId) ?? 0) > 0) return
      if (this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
        this.clearSleepTimerIfIdle()
        this.retireSessions([session])
      }
    }, ttlMs)
    timer.unref?.()
    this.idleTimers.set(sessionId, timer)
  }

  evictExcessSessions(protectedSessionId) {
    if (!(this.maxCachedSessions >= 0) || !Number.isFinite(this.maxCachedSessions)) return
    while (this.sessions.size > this.maxCachedSessions) {
      let evicted = false
      // Prefer evicting idle subagent sessions before idle root sessions.
      const entries = [...this.sessions.entries()].sort(([leftId], [rightId]) => {
        const leftSub = this.sessionMeta.get(leftId)?.isSubagent ? 0 : 1
        const rightSub = this.sessionMeta.get(rightId)?.isSubagent ? 0 : 1
        return leftSub - rightSub
      })
      for (const [candidateId, candidateSession] of entries) {
        if (candidateId === protectedSessionId && this.maxCachedSessions > 0) continue
        if ((this.activePrompts.get(candidateId) ?? 0) > 0) continue
        this.clearIdleTimer(candidateId)
        this.sessions.delete(candidateId)
        this.sessionMeta.delete(candidateId)
        this.clearSleepTimerIfIdle()
        this.retireSessions([candidateSession])
        evicted = true
        break
      }
      if (!evicted) break
    }
  }

  clearDiscoveredContextWindows() {
    this.catalogManager.clearDiscoveredContextWindows()
  }

  effectiveContextWindow(model) {
    return this.catalogManager.effectiveContextWindow(model)
  }

  recordContextWindow(model, size, agent) {
    this.catalogManager.recordContextWindow(model, size, agent)
  }

  /** Apply only the invalidations required by changed configuration fields. */
  syncConfig() {
    const next = snapshotConfig(this.config)
    const prev = this.lastConfig
    this.lastConfig = next
    if (!CONFIG_KEYS.some(key => !configValueEqual(next[key], prev[key]))) {
      return { changed: false, replaceModels: false, invalidateQuota: false }
    }
    this.configGeneration += 1
    const restartAll = RESTART_CONFIG_KEYS.some(key => !configValueEqual(next[key], prev[key]))
    if (restartAll) {
      this.catalogManager.reset()
      this.retireAllSessions()
    } else {
      for (const session of this.sessions.values()) session.config = next
    }
    return {
      changed: true,
      replaceModels: restartAll,
      invalidateQuota: restartAll,
    }
  }

  assertGeneration(generation) {
    if (this.disposed) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    if (generation !== this.configGeneration) {
      throw failure('Antigravity settings changed while preparing this request. Prepare it again before dispatch.', 'ACP_CONFIG_CHANGED')
    }
  }

  assertDeployment() {
    if (!isLocalDeployment(this.ctx)) {
      throw failure('Antigravity ACP only runs on localhost DSH deployments.', 'ACP_NON_LOCALHOST_DISABLED')
    }
  }

  inputModalitiesFor(supportsImage) {
    return supportsImage && this.ctx.get?.('attachments') ? ['text', 'image'] : ['text']
  }

  imageRequestTarget(_provider, _model, image) {
    const cap = Number.isSafeInteger(image?.bytes) && image.bytes > 0
      ? Math.min(image.bytes, MAX_SINGLE_IMAGE_BYTES)
      : MAX_SINGLE_IMAGE_BYTES
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: cap,
      imageTargetBytes: cap,
    }
  }

  reusableDiscoverySession(config) {
    return this.catalogManager.reusableDiscoverySession(config)
  }

  discover(config = snapshotConfig(this.config), options = {}) {
    return this.catalogManager.discover(config, options)
  }

  listModels(provider) {
    return this.catalogManager.listModels(provider)
  }

  resolveModel(provider, model, signal) {
    return this.catalogManager.resolveModel(provider, model, signal)
  }

  async prepareCall(provider, model, signal) {
    const generation = this.configGeneration
    const config = snapshotConfig(this.config)
    const resolved = await this.resolveModel(provider, model, signal)
    this.assertGeneration(generation)
    return {
      // DSH validates a Session's persisted reasoningEffort against this
      // metadata before calling stream(). Accept every level the adapter can
      // degrade, otherwise a stale Session effort aborts the step after the
      // inbox claim and the user's message disappears. applySelection() picks
      // a real thought_level on the live ACP session.
      model: { ...resolved, reasoning: withDispatchCompatibleReasoning(resolved.reasoning) },
      stream: options => this.streamWithConfig(options, config, generation),
    }
  }

  stream(options) {
    return this.streamWithConfig(options, snapshotConfig(this.config), this.configGeneration)
  }

  #resolveStreamContext(options) {
    if (options.purpose !== undefined || options.sessionId === undefined) {
      throw failure(
        'Antigravity ACP only serves main conversations and subagents, not host background utility requests.',
        'ACP_UTILITY_DISABLED',
      )
    }
    const sessionId = options.sessionId
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) throw failure('The DSH Session is not active. Reopen it before using Antigravity.', 'ACP_SESSION_UNAVAILABLE')
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const subagentSession = isSubagentSession(agent, this.ctx)
    const isSteerMessage = message => isHumanMessage(message) || (subagentSession && isAgentMessage(message))
    const isPromptMessage = message => isSteerMessage(message) || (!subagentSession && isTimelinePriorityNotice(message))
    const userMessages = options.messages.filter(isSteerMessage)
    return { sessionId, agent, cwd, subagentSession, isSteerMessage, isPromptMessage, userMessages }
  }

  async #resolveBindingAndFork({ options, agent, sessionId, cwd, subagentSession, isPromptMessage, userMessages, generation }) {
    let binding = await this.store.get(sessionId)
    this.assertGeneration(generation)
    let forkSource
    if (!binding && inheritedForkCount(agent.session) !== undefined) {
      forkSource = await resolveForkSource({ ctx: this.ctx, store: this.store, agent, sessionId, isPromptMessage })
      if (forkSource?.forkPointUnsupported) {
        throw failure('agy session/fork has no history cursor and forks the whole parent session; this DSH fork cuts at an earlier point. Fork from the latest turn or start a new Session.', 'ACP_FORK_POINT_UNSUPPORTED')
      }
      if (forkSource) {
        binding = {
          agySessionId: forkSource.binding.agySessionId,
          cwd,
          forwardedUserCount: forkSource.promptCount,
          ...(typeof forkSource.binding.sandbox === 'boolean' ? { sandbox: forkSource.binding.sandbox } : {}),
          ...(forkSource.lastPromptId ? { lastForwardedMessageId: forkSource.lastPromptId } : {}),
          ...(forkSource.binding.lastAgyModel ? { lastAgyModel: forkSource.binding.lastAgyModel } : {}),
          ...(forkSource.binding.lastReasoningEffort ? { lastReasoningEffort: forkSource.binding.lastReasoningEffort } : {}),
          updatedAt: this.now(),
        }
      }
    }
    const headerProvider = agent.session?.requestHeader?.()?.config?.provider
    if (!binding && !canStartAntigravitySession({ subagentSession, messages: options.messages, userMessages, headerProvider })) {
      if (inheritedForkCount(agent.session) !== undefined) {
        throw failure('This forked DSH Session has inherited history but its Antigravity parent binding was not found. Fork from the Antigravity ACP Session again or start a new Session.', 'ACP_FORK_SOURCE_NOT_FOUND')
      }
      if (isLegacyAntigravityProvider(headerProvider)) {
        throw failure('This Session belongs to a legacy Antigravity ACP plugin. Confirm legacy takeover in DSH (or Settings → Antigravity ACP) before sending.', 'ACP_LEGACY_TAKEOVER_REQUIRED')
      }
      throw failure('An existing DSH Session cannot switch to Antigravity ACP. Start a new Session or delegate via a subagent instead.', 'ACP_MODEL_FAMILY_LOCKED')
    }
    if (binding && binding.cwd !== cwd) {
      throw failure('The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.', 'ACP_WORKSPACE_CHANGED')
    }
    return { binding, forkSource }
  }

  #resolvePendingTurn({ options, sessionId, binding, isPromptMessage }) {
    let currentBinding = binding
    let previousCount = currentBinding?.forwardedUserCount ?? 0
    if (currentBinding?.legacyTakeover) {
      currentBinding = adoptLegacyTakeoverBinding(options.messages, currentBinding, isPromptMessage)
      previousCount = currentBinding.forwardedUserCount
    }
    const resolved = resolvePendingMessages(options.messages, currentBinding, isPromptMessage)
    if (resolved.diverged && hasDshRewindMarker(options.messages)) {
      throw failure(
        'Antigravity ACP does not support rewind because upstream ACP sessions cannot roll back context. Start a new Antigravity Session instead.',
        'ACP_REWIND_UNSUPPORTED',
      )
    }
    if (resolved.diverged) {
      throw failure('The DSH history no longer matches the agy history. Start a new Antigravity Session instead.', 'ACP_HISTORY_DIVERGED')
    }
    if (this.statusService?.getSnapshot?.(sessionId)?.rewindNotice) {
      this.statusService.update(sessionId, { rewindNotice: false })
    }
    const { pending, pendingPrompts: pendingHumanMessages } = resolved
    if (!pending.length) {
      throw failure('This message was already sent to Antigravity. Retry is disabled to prevent duplicate tool execution.', 'ACP_DUPLICATE_PROMPT')
    }
    return { binding: currentBinding, previousCount, pendingHumanMessages }
  }

  #wantsTimelineBridge(agent) {
    if (!agent || isSubagentSession(agent, this.ctx)) return false
    const toolsService = this.ctx.get?.('tools')
    if (!toolsService || typeof toolsService.getAll !== 'function') return false
    try {
      const all = toolsService.getAll(agent)
      if (!Array.isArray(all) || (all.length === 1 && all[0]?.name === 'run_code')) return false
      let hasTree = false
      let hasTasks = false
      for (const def of all) {
        if (def?.name === 'timeline_tree') hasTree = true
        else if (def?.name === 'timeline_tasks') hasTasks = true
        if (hasTree && hasTasks) return true
      }
      return false
    } catch {
      return false
    }
  }

  #isSessionReusable(sessionId, effectiveConfig, model, cwd, agent) {
    const cached = this.sessions.get(sessionId)
    const orchPolicy = resolveOrchestratorSessionPolicy({ model, policy: effectiveConfig?.orchestratorSubagentPolicy })
    const orchestratorPolicyKey = orchPolicy.isOrchestrator ? orchPolicy.policy : ''
    const wantsSubagentBridge = orchPolicy.mountDshSubagents
    const wantsTimelineBridge = this.#wantsTimelineBridge(agent)
    const additionalDirectoriesKey = JSON.stringify(this.#resolveAdditionalDirectories(sessionId, cwd))
    return Boolean(
      cached?.process
      && !cached?.disconnected
      && !cached?.staleAfterSleep
      && Boolean(cached.config?.dangerouslySkipPermissions) === Boolean(effectiveConfig.dangerouslySkipPermissions)
      && Boolean(cached.config?.sandbox) === Boolean(effectiveConfig.sandbox)
      && Boolean(this.sessionMeta.get(sessionId)?.subagentBridgeRequested) === wantsSubagentBridge
      && (this.sessionMeta.get(sessionId)?.orchestratorPolicyKey ?? '') === orchestratorPolicyKey
      && Boolean(this.sessionMeta.get(sessionId)?.timelineBridgeRequested) === wantsTimelineBridge
      && (this.sessionMeta.get(sessionId)?.additionalDirectoriesKey ?? '[]') === additionalDirectoriesKey,
    )
  }

  async #acquirePromptSession({ sessionId, agent, cwd, binding, effectiveConfig, generation, signal, model, forkSource, wasReused }) {
    const evictBrokenSession = async target => {
      await (target?.forceClose?.() ?? target?.close?.())
      if (this.sessions.get(sessionId) === target) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
      }
    }

    const waitTemporaryDelay = () => {
      const ms = this.temporaryRetryDelayMs
      if (!(ms > 0) || signal?.aborted || this.disposed) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        timer.unref?.()
        const onAbort = () => {
          clearTimeout(timer)
          reject(failure('Antigravity generation was cancelled.', 'ABORTED'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    let reused = wasReused
    if (!reused) {
      this.statusService?.update?.(sessionId, {
        phase: 'running',
        startedAt: this.now(),
        activeTool: null,
        lastErrorCode: null,
      })
    }
    let session
    try {
      session = await this.acquireSession({
        sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal,
        model,
        ...(forkSource ? { forkFromSessionId: forkSource.binding.agySessionId } : {}),
      })
    } catch (error) {
      const temporary = isTemporaryAgyRpcError(error) || error?.code === 'ACP_TEMPORARY_UNAVAILABLE'
      if (!temporary || signal?.aborted || this.disposed || generation !== this.configGeneration) {
        throw error
      }
      this.ctx.logger?.warn?.('antigravity-acp: temporary agy backend error during session acquire; retrying once')
      this.statusService?.update?.(sessionId, { phase: 'reconnecting', activeTool: null, lastErrorCode: null })
      await waitTemporaryDelay()
      this.assertGeneration(generation)
      reused = false
      session = await this.acquireSession({
        sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal,
        model,
        ...(forkSource ? { forkFromSessionId: forkSource.binding.agySessionId } : {}),
      })
    }
    this.assertGeneration(generation)
    if (model) {
      const supportsModelCatalogProbe = typeof session.hasModelCatalog === 'function'
      if (supportsModelCatalogProbe && !session.hasModelCatalog()) {
        await (session.refreshModelCatalog?.(this.modelCatalogWaitMs, signal) ?? session.waitForModelCatalog?.(this.modelCatalogWaitMs, signal))
        this.assertGeneration(generation)
      }
      const modelOption = session.configOptions?.find(option => option.id === 'model')
      const values = optionValues(modelOption)
      if (supportsModelCatalogProbe && values.length === 0) {
        this.ctx.logger?.warn?.('antigravity-acp: agy session returned an empty model catalog; reconnecting once')
        this.statusService?.update?.(sessionId, { phase: 'reconnecting', activeTool: null, lastErrorCode: null })
        await evictBrokenSession(session)
        session = undefined
        reused = false
        session = await this.acquireSession({
          sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal, model,
          ...(forkSource ? { forkFromSessionId: forkSource.binding.agySessionId } : {}),
        })
        this.assertGeneration(generation)
        if (typeof session.hasModelCatalog === 'function' && !session.hasModelCatalog()) {
          await (session.refreshModelCatalog?.(this.modelCatalogWaitMs, signal) ?? session.waitForModelCatalog?.(this.modelCatalogWaitMs, signal))
          this.assertGeneration(generation)
        }
        const retryValues = optionValues(session.configOptions?.find(option => option.id === 'model'))
        if (retryValues.length === 0) {
          const stderrTail = session.process?.stderrTail ?? ''
          const exitInfo = session.process?.exitInfo
          await evictBrokenSession(session)
          this.statusService?.update?.(sessionId, {
            phase: 'idle',
            activeTool: null,
            startedAt: null,
            lastErrorCode: 'ACP_MODEL_UNAVAILABLE',
            delivery: 'not-delivered',
          })
          const suffix = formatAcpDiagnosticSuffix({
            stderrTail,
            exitCode: exitInfo?.exitCode,
            exitSignal: exitInfo?.signal,
          })
          throw failure(
            `Antigravity started without a model catalog (cold start or upstream timeout). Retry in a moment.${suffix}`,
            'ACP_MODEL_UNAVAILABLE',
          )
        }
      } else if (reused && !values.includes(model)) {
        const lastReconnectAt = this.incompleteReconnectBySession.get(sessionId)
        const cooldownElapsed = lastReconnectAt === undefined
          || (this.now() - lastReconnectAt) >= this.incompleteReconnectCooldownMs
        if (cooldownElapsed) {
          setBoundedMap(this.incompleteReconnectBySession, sessionId, this.now())
          await evictBrokenSession(session)
          session = undefined
          reused = false
          session = await this.acquireSession({ sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal, model })
          this.assertGeneration(generation)
        }
      }
    }
    return { session, wasReused: reused }
  }

  async #persistForkOrNewBinding({ sessionId, session, cwd, binding, forkSource, generation }) {
    if (forkSource) {
      const forkedAt = this.now()
      const parentState = forkSource.binding.agyHome
        ? {
            agyHome: forkSource.binding.agyHome,
            ...(forkSource.binding.agyXdgDataHome ? { agyXdgDataHome: forkSource.binding.agyXdgDataHome } : {}),
            ...(forkSource.binding.agyXdgConfigHome ? { agyXdgConfigHome: forkSource.binding.agyXdgConfigHome } : {}),
            ...(forkSource.binding.useRecordedAgyHome ? { useRecordedAgyHome: true } : {}),
          }
        : recordedAgyStateFields()
      const nextBinding = {
        ...binding,
        ...parentState,
        agySessionId: session.sessionId,
        forkedFrom: {
          ...(forkSource.parentSessionId ? { sessionId: forkSource.parentSessionId } : {}),
          agySessionId: forkSource.binding.agySessionId,
          at: forkedAt,
        },
        updatedAt: forkedAt,
      }
      await this.store.put(sessionId, nextBinding)
      this.assertGeneration(generation)
      return { binding: nextBinding, forkSource: undefined }
    }
    if (!binding) {
      const nextBinding = {
        agySessionId: session.sessionId,
        cwd,
        forwardedUserCount: 0,
        ...(this.sandboxOverrideBySession.has(sessionId)
          ? { sandbox: this.sandboxOverrideBySession.get(sessionId) }
          : {}),
        ...recordedAgyStateFields(),
        updatedAt: this.now(),
      }
      await this.store.put(sessionId, nextBinding)
      this.sandboxOverrideBySession.delete(sessionId)
      this.assertGeneration(generation)
      return { binding: nextBinding, forkSource }
    }
    return { binding, forkSource }
  }

  async #preparePromptBlocks({ options, session, pendingHumanMessages, generation }) {
    if (hasActiveImages(pendingHumanMessages) && !session.promptCapabilities?.image) {
      throw failure('This Antigravity CLI version does not support image attachments.', 'ACP_IMAGE_UNSUPPORTED')
    }
    let promptBlocks
    try {
      promptBlocks = await buildPromptBlocks(pendingHumanMessages, {
        attachments: this.ctx.get?.('attachments'),
        imageTarget: ref => this.imageRequestTarget(options.provider, options.model, ref),
        signal: options.signal,
      })
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (options.signal?.aborted) throw failure('Antigravity generation was cancelled.', 'ABORTED')
      throw failure('Could not read an attached image from DSH storage.', 'ACP_ATTACHMENT_READ_FAILED')
    }
    this.assertGeneration(generation)
    if (!promptBlocks.length) throw failure('Enter a text message or attach an image before using Antigravity.', 'ACP_EMPTY_PROMPT')
    return promptBlocks
  }

  async *#runTurnWithAutoHeal({
    turnState, options, sessionId, agent, cwd, binding: initialBinding,
    effectiveConfig, generation, previousCount, pendingHumanMessages, promptBlocks, wasReused, isPromptMessage, isSteerMessage = isPromptMessage,
  }) {
    let binding = initialBinding
    this.statusService?.update?.(sessionId, { delivery: 'sending' })
    let completed = false
    let hadSubstantiveActivity = false
    let latestSummary
    const commitCursor = (summary, { markDelivered = false } = {}) => {
      if (summary) {
        latestSummary = truncateSummary(summary)
      }
      if (turnState.commitPromise && !summary && !markDelivered) return turnState.commitPromise
      const lastForwardedMessageId = pendingHumanMessages.at(-1)?.id
      const effectiveSummary = latestSummary ?? binding?.lastSummary
      const nextBinding = {
        ...binding,
        agySessionId: turnState.session.sessionId,
        cwd,
        forwardedUserCount: previousCount + pendingHumanMessages.length,
        ...(lastForwardedMessageId ? { lastForwardedMessageId } : {}),
        ...(options.model ? { lastAgyModel: options.model } : {}),
        ...(options.reasoningEffort ? { lastReasoningEffort: options.reasoningEffort } : {}),
        ...(effectiveSummary ? { lastSummary: effectiveSummary } : {}),
        ...(this.recordedHomeActive.has(sessionId) ? { useRecordedAgyHome: true } : {}),
        updatedAt: this.now(),
      }
      if (!options.reasoningEffort) delete nextBinding.lastReasoningEffort
      binding = nextBinding
      const prevCommit = turnState.commitPromise ?? Promise.resolve()
      turnState.commitPromise = this.#track(
        prevCommit
          .then(() => this.store.put(sessionId, nextBinding))
          .then(() => {
            if (markDelivered) {
              completed = true
              this.statusService?.update?.(sessionId, { delivery: 'delivered' })
            }
          })
          .catch(error => {
            this.ctx.logger?.warn?.(`antigravity-acp: failed to commit prompt cursor: ${String(error)}`)
          }),
      )
      return turnState.commitPromise
    }

    const reportFailure = error => {
      const stderrTail = error?.stderrTail ?? turnState.session?.process?.stderrTail ?? ''
      const exitInfo = turnState.session?.process?.exitInfo
      const exitCode = error?.exitCode ?? exitInfo?.exitCode
      const exitSignal = error?.exitSignal ?? exitInfo?.signal
      const diagnosticSuffix = formatAcpDiagnosticSuffix({ stderrTail, exitCode, exitSignal })
      let classified
      if (this.disposed || error?.code === 'ACP_DISPOSED') {
        classified = {
          code: 'ACP_DISPOSED',
          message: hadSubstantiveActivity
            ? `Antigravity plugin reloaded or restarted mid-turn. Send "continue" in this Session to resume from the last step.${diagnosticSuffix}`
            : `Antigravity plugin reloaded or restarted. Retry in this Session to continue.${diagnosticSuffix}`,
        }
      } else {
        classified = classify(error, {
          stderrTail,
          lastSummary: binding?.lastSummary ?? '',
          exitCode,
          exitSignal,
        })
        if (classified.code === 'ACP_DISCONNECTED' && hadSubstantiveActivity) {
          classified = {
            code: 'ACP_DISCONNECTED',
            message: `Antigravity disconnected mid-turn after partial work. Send "continue" in this Session to resume safely.${diagnosticSuffix}`,
          }
        }
      }
      this.statusService?.update?.(sessionId, {
        phase: 'idle',
        activeTool: null,
        startedAt: null,
        lastErrorCode: classified.code,
        ...(completed ? {} : { delivery: (hadSubstantiveActivity || error?.zeroActivity === false) ? 'uncertain' : 'not-delivered' }),
      })
      return failure(classified.message, classified.code)
    }

    const steerController = new AbortController()
    const hasPendingPromptSteer = () => Array.isArray(agent?.inbox?.nextStep) && agent.inbox.nextStep.some(isSteerMessage)
    let stopSteerWatch
    if (typeof this.ctx.on === 'function' && agent?.session) {
      stopSteerWatch = this.ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
        if (event?.type !== 'agent/inbox/spliced') return
        if (event?.data?.target !== 'next-step') return
        if (!Array.isArray(event.data.inserted) || !event.data.inserted.some(isSteerMessage)) return
        if (!steerController.signal.aborted) steerController.abort()
      })
    }
    if (hasPendingPromptSteer() && !steerController.signal.aborted) steerController.abort()

    let steeredBeforePrompt = false
    const runTurn = async function* () {
      steeredBeforePrompt = false
      if (steerController.signal.aborted) {
        steeredBeforePrompt = true
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const desiredMode = this.#resolveDesiredMode(agent, turnState.session)
      await turnState.session.applySelection(options.model, options.reasoningEffort, desiredMode)
      this.assertGeneration(generation)
      yield* turnState.session.prompt(promptBlocks, options.signal, {
        steerSignal: steerController.signal,
        onFirstActivity: () => {
          hadSubstantiveActivity = true
          this.statusService?.update?.(sessionId, { delivery: 'in-flight' })
          commitCursor(undefined, { markDelivered: false })
        },
        onTurnSummary: summary => { void commitCursor(summary, { markDelivered: false }) },
        onSteered: info => {
          if (info?.beforePrompt) steeredBeforePrompt = true
        },
      })
      if (!steeredBeforePrompt) {
        await commitCursor(undefined, { markDelivered: true })
      }
    }.bind(this)

    try {
      yield* runTurn()
    } catch (error) {
      const canAutoHeal = (wasReused || error?.retryable === true)
        && !hadSubstantiveActivity
        && error?.zeroActivity !== false
        && !(error instanceof LlmError)
        && !isAuthRequired(error)
        && !options.signal?.aborted
        && !this.disposed
        && generation === this.configGeneration
      if (!canAutoHeal) {
        const mapped = reportFailure(error)
        if (error?.forceRestart === true && turnState.session) {
          await (turnState.session.forceClose?.() ?? turnState.session.close?.())
          if (this.sessions.get(sessionId) === turnState.session) {
            this.sessions.delete(sessionId)
            this.sessionMeta.delete(sessionId)
          }
          turnState.session = undefined
        }
        throw mapped
      }

      this.statusService?.update?.(sessionId, {
        phase: 'reconnecting',
        activeTool: null,
        lastErrorCode: null,
      })
      await (turnState.session.forceClose?.() ?? turnState.session.close?.())
      if (this.sessions.get(sessionId) === turnState.session) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
      }
      turnState.session = undefined
      try {
        turnState.session = await this.acquireSession({
          sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal: options.signal, model: options.model,
        })
        this.assertGeneration(generation)
        yield* runTurn()
      } catch (retryError) {
        const mapped = reportFailure(retryError)
        if (retryError?.forceRestart === true && turnState.session) {
          await (turnState.session.forceClose?.() ?? turnState.session.close?.())
          if (this.sessions.get(sessionId) === turnState.session) {
            this.sessions.delete(sessionId)
            this.sessionMeta.delete(sessionId)
          }
          turnState.session = undefined
        }
        throw mapped
      }
    } finally {
      if (typeof stopSteerWatch === 'function') stopSteerWatch()
    }
  }

  async *streamWithConfig(options, config, generation) {
    this.assertGeneration(generation)
    this.assertDeployment(config)
    const endTask = this.beginTask()
    try {
      const { sessionId, agent, cwd, subagentSession, isSteerMessage, isPromptMessage, userMessages } = this.#resolveStreamContext(options)
      let { binding, forkSource } = await this.#resolveBindingAndFork({
        options, agent, sessionId, cwd, subagentSession, isPromptMessage, userMessages, generation,
      })
      const pendingTurn = this.#resolvePendingTurn({ options, sessionId, binding, isPromptMessage })
      binding = pendingTurn.binding
      const { previousCount, pendingHumanMessages } = pendingTurn
      if (!pendingHumanMessages.length) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if ((this.activePrompts.get(sessionId) ?? 0) > 0) {
        throw failure('An Antigravity turn is already running in this Session.', 'ACP_TURN_IN_PROGRESS')
      }
      const effectiveConfig = this.#effectiveSessionConfig(config, agent)
      this.statusService?.update?.(sessionId, {
        permissionBypassed: effectiveConfig.dangerouslySkipPermissions === true,
        sandbox: Boolean(effectiveConfig.sandbox),
      })
      let wasReused = this.#isSessionReusable(sessionId, effectiveConfig, options.model, cwd, agent)
      this.activePrompts.set(sessionId, (this.activePrompts.get(sessionId) ?? 0) + 1)
      this.clearIdleTimer(sessionId)
      const turnState = { session: this.sessions.get(sessionId), commitPromise: undefined }
      try {
        const acquired = await this.#acquirePromptSession({
          sessionId, agent, cwd, binding, effectiveConfig, generation,
          signal: options.signal, model: options.model, forkSource, wasReused,
        })
        turnState.session = acquired.session
        wasReused = acquired.wasReused
        ;({ binding, forkSource } = await this.#persistForkOrNewBinding({
          sessionId, session: turnState.session, cwd, binding, forkSource, generation,
        }))
        const promptBlocks = await this.#preparePromptBlocks({
          options, session: turnState.session, pendingHumanMessages, generation,
        })
        yield* this.#runTurnWithAutoHeal({
          turnState, options, sessionId, agent, cwd, binding,
          effectiveConfig, generation, previousCount, pendingHumanMessages, promptBlocks, wasReused, isPromptMessage, isSteerMessage,
        })
      } finally {
        if (turnState.commitPromise) await turnState.commitPromise
        this.releaseSessionPrompt(sessionId, turnState.session)
      }
    } finally {
      endTask()
    }
  }

  async #openBridges({ agent, config, sessionId, model }) {
    const bridges = []
    if (!isLocalDeployment(this.ctx)) return bridges
    const onAudit = this.#bridgeCallSink(agent)
    try {
      const toolBridge = await openDshToolBridge({ ctx: this.ctx, agent, onAudit })
      if (toolBridge) bridges.push(toolBridge)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: curated DSH tool bridge unavailable: ${String(error)}`)
    }

    const orchPolicy = resolveOrchestratorSessionPolicy({ model, policy: config?.orchestratorSubagentPolicy })
    if (!orchPolicy.mountDshSubagents) return bridges
    try {
      let sharedRecords
      if (sessionId) {
        sharedRecords = this.subagentRecordsBySession.get(sessionId)
        if (!sharedRecords) {
          sharedRecords = new Map()
          setBoundedMap(this.subagentRecordsBySession, sessionId, sharedRecords)
        }
      }
      const subagentBridge = await openSubagentBridge({
        ctx: this.ctx,
        agent,
        store: this.store,
        sharedRecords,
        onAudit,
        includeSystemPrompt: orchPolicy.useBridgePrompt,
      })
      if (subagentBridge) bridges.push(subagentBridge)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: built-in subagent bridge unavailable: ${String(error)}`)
    }
    return bridges
  }

  async acquireSession({ sessionId, agent, cwd, binding, config, generation, signal, forkFromSessionId, model }) {
    const pendingOverrides = this.pendingEnvOverrides.get(sessionId)
    this.pendingEnvOverrides.delete(sessionId)
    const persistedOverrides = (binding?.useRecordedAgyHome || this.recordedHomeActive.has(sessionId))
      && hasRecordedStateChanged(binding)
      ? buildRecordedStateEnvOverrides(binding)
      : undefined
    const envOverrides = pendingOverrides ?? persistedOverrides
    let session = this.sessions.get(sessionId)
    const configMismatch = Boolean(session)
      && (
        Boolean(session.config?.dangerouslySkipPermissions) !== Boolean(config.dangerouslySkipPermissions)
        || Boolean(session.config?.sandbox) !== Boolean(config.sandbox)
      )
    const orchPolicy = resolveOrchestratorSessionPolicy({ model, policy: config?.orchestratorSubagentPolicy })
    const orchestratorPolicyKey = orchPolicy.isOrchestrator ? orchPolicy.policy : ''
    const wantsSubagentBridge = orchPolicy.mountDshSubagents
    const wantsTimelineBridge = this.#wantsTimelineBridge(agent)
    const bridgeMismatch = Boolean(session) && (
      Boolean(this.sessionMeta.get(sessionId)?.subagentBridgeRequested) !== wantsSubagentBridge
      || (this.sessionMeta.get(sessionId)?.orchestratorPolicyKey ?? '') !== orchestratorPolicyKey
      || Boolean(this.sessionMeta.get(sessionId)?.timelineBridgeRequested) !== wantsTimelineBridge
    )
    const additionalDirectories = this.#resolveAdditionalDirectories(sessionId, cwd)
    const additionalDirectoriesKey = JSON.stringify(additionalDirectories)
    const additionalDirectoriesMismatch = Boolean(session)
      && (this.sessionMeta.get(sessionId)?.additionalDirectoriesKey ?? '[]') !== additionalDirectoriesKey
    if (!session?.process || session.disconnected || session.staleAfterSleep || configMismatch || bridgeMismatch || additionalDirectoriesMismatch) {
      if (session) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
        await session.close()
      }
      const startSignal = signal
        ? AbortSignal.any([this.disposeController.signal, signal])
        : this.disposeController.signal
      const bridges = await this.#openBridges({ agent, config, sessionId, model })
      const resolvedAgyHome = binding?.agyHome ?? currentAgyHome()
      try {
        session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          ctx: this.ctx,
          agent,
          approval: this.ctx.get?.('approval'),
          cwd,
          additionalDirectories,
          ...(orchPolicy.systemPromptAppend ? { systemPromptAppend: orchPolicy.systemPromptAppend } : {}),
          agyHome: resolvedAgyHome,
          isLocal: isLocalDeployment(this.ctx),
          orchestratorPolicy: orchPolicy.policy,
          onOrchestratorTurn: this.#orchestratorTurnSink(agent),
          sessionId: forkFromSessionId ? undefined : binding?.agySessionId,
          ...(forkFromSessionId ? { forkFromSessionId } : {}),
          ...(envOverrides ? { envOverrides } : {}),
          bridges,
          firstActivityTimeoutMs: this.firstActivityTimeoutMs,
          stallTimeoutMs: this.stallTimeoutMs,
          cancelWaitMs: this.cancelWaitMs,
          now: this.now,
          signal: startSignal,
          onContextWindow: (model, size, activeAgent) => this.recordContextWindow(model, size, activeAgent),
          onStatusUpdate: patch => this.statusService?.update?.(sessionId, patch),
          onToolActivity: this.#toolActivitySink(agent),
          onToolDetail: this.#toolDetailSink(agent),
          onCommandsSnapshot: this.#commandsSnapshotSink(sessionId, agent),
          onPlanSnapshot: this.#pluginRecordSink(agent, PLAN_EVENT, 'plan snapshot'),
          onPermissionDecision: this.#permissionDecisionSink(sessionId, agent),
          onModeChange: this.#modeChangeSink(agent, () => session?.currentModel),
          onSessionTitle: this.#sessionTitleSink(agent, () => session?.currentModel),
          estimateMessage: message => this.ctx.get?.('tokenMeter')?.estimateMessage?.(message),
          logger: this.ctx.logger,
          onDisconnect: exitedSession => {
            if (this.sessions.get(sessionId) === exitedSession) {
              this.clearIdleTimer(sessionId)
              this.sessions.delete(sessionId)
              this.sessionMeta.delete(sessionId)
            }
          },
        })
        this.assertGeneration(generation)
      } catch (error) {
        await Promise.allSettled([
          this.disposed ? (session?.forceClose?.() ?? session?.close?.()) : session?.close?.(),
          ...bridges.map(bridge => bridge.close()),
        ])
        throw classify(error, {
          stderrTail: error?.stderrTail ?? session?.process?.stderrTail ?? '',
          lastSummary: binding?.lastSummary ?? '',
        })
      }
      this.sessionMeta.set(sessionId, {
        isSubagent: isSubagentSession(agent, this.ctx),
        subagentBridgeRequested: wantsSubagentBridge,
        orchestratorPolicyKey,
        timelineBridgeRequested: wantsTimelineBridge,
        additionalDirectoriesKey,
        additionalDirectoriesCount: additionalDirectories.length,
      })
      this.touchSession(sessionId, session)
      this.evictExcessSessions(sessionId)
    } else {
      this.touchSession(sessionId, session)
    }
    return session
  }

  releaseSessionPrompt(sessionId, session) {
    const remaining = (this.activePrompts.get(sessionId) ?? 1) - 1
    if (remaining > 0) {
      this.activePrompts.set(sessionId, remaining)
      return
    }
    this.activePrompts.delete(sessionId)
    if (session && this.sessions.get(sessionId) === session) {
      if (session.disconnected || !session.process) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
      } else {
        this.touchSession(sessionId, session)
        this.scheduleIdleEviction(sessionId, session)
      }
    }
    this.evictExcessSessions(sessionId)
  }

  async compactSession(agent, rawInput = '', signal) {
    const endTask = this.beginTask()
    try {
    const focus = typeof rawInput === 'string' ? rawInput.trim() : ''
    if (signal?.aborted) return { kind: 'error', text: 'Antigravity compaction cancelled.' }
    const config = snapshotConfig(this.config)
    const generation = this.configGeneration
    try {
      this.assertGeneration(generation)
      this.assertDeployment(config)
    } catch (error) {
      return { kind: 'error', text: error.message }
    }
    const sessionId = agent.session?.id ?? agent.id
    const binding = await this.store.get(sessionId)
    if (!binding) {
      return { kind: 'success', text: 'No Antigravity conversation history to compact yet.' }
    }
    const cwd = this.ctx.workingDirectory.get(agent.session)
    if (binding.cwd !== cwd) {
      return { kind: 'error', text: 'The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.' }
    }

    const run = async operationSignal => {
      if (operationSignal?.aborted) return { kind: 'error', text: 'Antigravity compaction cancelled.' }
      if ((this.activePrompts.get(sessionId) ?? 0) > 0) {
        return { kind: 'error', text: 'Antigravity compaction is unavailable while a turn is running.' }
      }
      this.activePrompts.set(sessionId, (this.activePrompts.get(sessionId) ?? 0) + 1)
      this.clearIdleTimer(sessionId)
      let session
      try {
        const effectiveConfig = this.#effectiveSessionConfig(config, agent)
        const selection = agent.model?.current?.()
        session = await this.acquireSession({
          sessionId,
          agent,
          cwd,
          binding,
          config: effectiveConfig,
          generation,
          signal: operationSignal,
          model: selection?.provider === PROVIDER ? selection.model : undefined,
        })
        if (selection?.provider === PROVIDER && selection.model) {
          await session.applySelection(selection.model, selection.reasoningEffort)
          this.assertGeneration(generation)
        }
        const result = await session.compact(operationSignal, focus)
        if (operationSignal?.aborted || result.stopReason === 'cancelled') {
          return { kind: 'error', text: 'Antigravity compaction cancelled.' }
        }
        if (result.stopReason !== 'end_turn') {
          return { kind: 'error', text: `Antigravity compaction ended without completing (${result.stopReason}).` }
        }
        return { kind: 'success', text: formatCompactSummary(result) }
      } catch (error) {
        if (operationSignal?.aborted) return { kind: 'error', text: 'Antigravity compaction cancelled.' }
        const classified = classify(error, {
          stderrTail: error?.stderrTail ?? session?.process?.stderrTail ?? '',
          lastSummary: binding?.lastSummary ?? '',
        })
        return { kind: 'error', text: classified.message }
      } finally {
        this.releaseSessionPrompt(sessionId, session)
      }
    }

    if (typeof agent.runMaintenance === 'function') {
      try {
        return await agent.runMaintenance(agentSignal => {
          const combined = signal ? AbortSignal.any([agentSignal, signal]) : agentSignal
          return run(combined)
        })
      } catch (error) {
        if (signal?.aborted) return { kind: 'error', text: 'Antigravity compaction cancelled.' }
        if (/already has active work/i.test(error?.message ?? '')) {
          return { kind: 'error', text: 'Antigravity compaction is unavailable while a turn is running.' }
        }
        return { kind: 'error', text: error?.message || 'Antigravity compaction failed.' }
      }
    }
    return run(signal)
    } finally {
      endTask()
    }
  }

  beginTask() {
    let resolve
    const promise = new Promise(resolver => { resolve = resolver })
    this.tasks.add(promise)
    let done = false
    return () => {
      if (done) return
      done = true
      this.tasks.delete(promise)
      resolve()
    }
  }

  #track(task) {
    if (!task || typeof task.then !== 'function') return task
    this.tasks.add(task)
    void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task))
    return task
  }

  async dispose() {
    this.disposed = true
    this.configGeneration += 1
    this.disposeController.abort(new AntigravityError('ACP_DISPOSED', 'Antigravity adapter has been disposed.'))
    this.clearSleepTimer()
    this.catalogManager.clearCatalogRetry?.()
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionMeta.clear()
    this.activePrompts.clear()
    this.sandboxOverrideBySession.clear()
    this.pendingEnvOverrides.clear()
    this.recordedHomeActive.clear()
    this.lastCommandsKeyBySession.clear()
    this.latestCommandsBySession.clear()
    this.permissionAuditBySession.clear()
    this.subagentRecordsBySession.clear()
    this.incompleteReconnectBySession.clear()

    const deadline = Date.now() + DEFAULT_FORCE_EXIT_WAIT_MS
    const boundedWait = async promise => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      let timer
      try {
        await Promise.race([
          promise,
          new Promise(resolve => {
            timer = setTimeout(resolve, remaining)
            timer.unref?.()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    await boundedWait(Promise.allSettled([
      ...sessions.map(session => session.forceClose?.() ?? session.close?.()),
      ...this.retiring,
      ...(this.discovery ? [this.discovery] : []),
    ]))
    this.retiring.clear()
    for (let round = 0; round < 3 && this.tasks.size > 0; round += 1) {
      await boundedWait(Promise.allSettled([...this.tasks]))
    }
  }
}
