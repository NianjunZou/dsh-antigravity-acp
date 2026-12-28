import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import * as sessionStore from '@deepseek-ai/dsh-session-store'
import { truncateSummary } from './binding-store.js'
import {
  buildCatalogFromSession,
  CACHED_MODEL_BADGE,
  CATALOG_FRESH_TTL_MS,
  COLD_START_WAIT_MS,
  DISCOVERY_TIMEOUT_MS,
  INCOMPLETE_RECONNECT_COOLDOWN_MS,
  isOrchestratorModel,
  withDispatchCompatibleReasoning,
} from './catalog.js'
import {
  CONFIG_KEYS,
  configValueEqual,
  DEFAULT_CANCEL_WAIT_MS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
  DEFAULT_FORCE_EXIT_WAIT_MS,
  DEFAULT_SLEEP_CHECK_INTERVAL_MS,
  DEFAULT_SLEEP_DRIFT_THRESHOLD_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'
import { openDshToolBridge } from './dsh-tool-bridge.js'
import { AntigravityError, classifyAcpError, isAuthRequired } from './errors.js'
import {
  adoptLegacyTakeoverBinding,
  buildPromptBlocks,
  hasActiveImages,
  hasDshRewindMarker,
  isAgentMessage,
  isHumanMessage,
  isSubagentSession,
  MAX_SINGLE_IMAGE_BYTES,
  optionValues,
  rebaseBindingAfterRewind,
  resolvePendingMessages,
} from './model-utils.js'
import { COMMANDS_EVENT, PERMISSION_EVENT, PLAN_EVENT } from './acp-snapshots.js'
import {
  buildRecordedStateEnvOverrides,
  currentAgyHome,
  hasRecordedStateChanged,
  recordedAgyStateFields,
} from './agy-state.js'
import { forkPrefixMatches, forkPromptCursor, inheritedForkCount } from './fork-source.js'
import { isLegacyAntigravityProvider } from './model-family-guard.js'
import { NativeAcpSession } from './native-session.js'
import { openSubagentBridge } from './subagent-bridge.js'
import { TOOL_ACTIVITY_EVENT } from './tool-activity.js'
import { PROVIDER } from './usage-projection.js'

export { PROVIDER }

// Resolved defensively via namespace import so a future 0.4.x DSH release
// removing or renaming this experimental helper degrades log-only cards
// cleanly instead of failing ESM module evaluation.
const appendPluginRecord = typeof sessionStore?.appendPluginRecord === 'function'
  ? sessionStore.appendPluginRecord
  : undefined

const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60 * 1000
const SUBAGENT_SESSION_IDLE_TTL_MS = 3 * 60 * 1000
const DEFAULT_MAX_CACHED_SESSIONS = 6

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


/**
 * Whether a Session without an existing agy binding may enter Antigravity ACP.
 * - a root Session: only as a brand new Session with exactly one human prompt;
 * - a delegated subagent: its task arrives as an `agent-message` user prompt
 *   (possibly several queued before the first reply), so allow it while no
 *   assistant history exists yet.
 */
export function canStartAntigravitySession({ subagentSession, messages, userMessages }) {
  if (subagentSession) {
    const hasAssistantHistory = messages.some(message => message.role === 'assistant')
    return !hasAssistantHistory && userMessages.length >= 1
  }
  return userMessages.length === 1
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
    this.discoveredContextWindows = new Map()
    const persistedCatalog = store?.getCatalogCache?.()
    if (persistedCatalog?.models) {
      this.catalog = {
        models: persistedCatalog.models,
        defaultReasoning: persistedCatalog.defaultReasoning,
        supportsImage: persistedCatalog.supportsImage === true,
      }
      this.catalogFetchedAt = typeof persistedCatalog.fetchedAt === 'number'
        ? persistedCatalog.fetchedAt
        : undefined
    } else {
      this.catalog = undefined
      this.catalogFetchedAt = undefined
    }
    this.catalogStale = false
    this.incompleteReconnectBySession = new Map()
    this.discovery = undefined
    this.pendingEnvOverrides = new Map()
    this.recordedHomeActive = new Set()
    this.lastCommandsKeyBySession = new Map()
    this.latestCommandsBySession = new Map()
    this.permissionAuditBySession = new Map()
    this.subagentRecordsBySession = new Map()
    this.configGeneration = 0
    this.lastConfig = snapshotConfig(config)
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS
    this.subagentIdleTtlMs = options.subagentIdleTtlMs ?? SUBAGENT_SESSION_IDLE_TTL_MS
    this.maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS
    this.catalogFreshTtlMs = options.catalogFreshTtlMs ?? CATALOG_FRESH_TTL_MS
    this.coldStartWaitMs = options.coldStartWaitMs ?? COLD_START_WAIT_MS
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS
    this.incompleteReconnectCooldownMs = options.incompleteReconnectCooldownMs ?? INCOMPLETE_RECONNECT_COOLDOWN_MS
    this.onModelsUpdated = options.onModelsUpdated
    this.statusService = options.statusService
    this.now = options.now ?? (() => Date.now())
    this.firstActivityTimeoutMs = options.firstActivityTimeoutMs ?? DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    this.cancelWaitMs = options.cancelWaitMs ?? DEFAULT_CANCEL_WAIT_MS
    this.disposeController = new AbortController()
    this.disposed = false
    this.tasks = new Set()

    const sleepCheckIntervalMs = options.sleepCheckIntervalMs ?? DEFAULT_SLEEP_CHECK_INTERVAL_MS
    const sleepDriftThresholdMs = options.sleepDriftThresholdMs ?? DEFAULT_SLEEP_DRIFT_THRESHOLD_MS
    let lastSleepTick = this.now()
    if (sleepCheckIntervalMs > 0 && Number.isFinite(sleepCheckIntervalMs)) {
      this.sleepTimer = setInterval(() => {
        const currentNow = this.now()
        if (currentNow - lastSleepTick > sleepDriftThresholdMs) {
          for (const [id, session] of this.sessions) {
            if ((this.activePrompts.get(id) ?? 0) === 0) {
              session.staleAfterSleep = true
            }
          }
        }
        lastSleepTick = currentNow
      }, sleepCheckIntervalMs)
      this.sleepTimer.unref?.()
    }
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

  /** Deduplicate command catalog writes across process reconnects for the same DSH session. */
  #commandsSnapshotSink(sessionId, agent) {
    const sink = this.#pluginRecordSink(agent, COMMANDS_EVENT, 'commands snapshot')
    return snapshot => {
      if (!snapshot) return
      this.latestCommandsBySession.set(sessionId, snapshot)
      const key = JSON.stringify(snapshot)
      if (this.lastCommandsKeyBySession.get(sessionId) === key) return
      this.lastCommandsKeyBySession.set(sessionId, key)
      sink(snapshot)
    }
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
      this.permissionAuditBySession.set(sessionId, current)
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
    if (!config.dangerouslySkipPermissions) return config
    const preset = this.ctx.get?.('permissionPresets')?.current?.(agent?.session)
    const approval = this.ctx.get?.('approval')
    const policy = approval?.overrideOf?.(agent?.session) ?? approval?.config?.policy
    const restrictedPreset = typeof preset === 'string' && preset.length > 0 && preset !== 'danger-full-access'
    if (restrictedPreset || policy === 'never') {
      return Object.freeze({ ...config, dangerouslySkipPermissions: false })
    }
    return config
  }

  async #readSessionEvents(session, toSeqExclusive) {
    try {
      if (typeof session?.readEvents === 'function') {
        const events = toSeqExclusive === undefined
          ? await session.readEvents()
          : await session.readEvents(0, toSeqExclusive)
        if (Array.isArray(events)) return events
      }
    } catch {
      // A fork whose history cannot be read is left to the normal new-session gate.
    }
    return []
  }

  /**
   * agy 1.6.1 advertises session/fork but no history cursor (cursor_update is
   * never sent, and session/fork has no cursorId support we can rely on).
   * Forking therefore copies the whole parent agy session. Only accept a DSH
   * fork that cuts at the latest conversation state of the parent; an earlier
   * cut would silently give the child a different context than DSH shows.
   */
  async #forkCutsAtLatestBoundary(parentSessionId, inheritedCount) {
    const hasLaterTurn = events => {
      for (const event of events) {
        const type = event?.type
        if (type === 'user/message' || type === 'assistant/message') return true
      }
      return false
    }
    const liveSession = this.ctx.agents.get?.(parentSessionId)?.session
    if (typeof liveSession?.readEvents === 'function') {
      try {
        const tail = await liveSession.readEvents(inheritedCount)
        if (Array.isArray(tail)) return !hasLaterTurn(tail)
      } catch {
        return false
      }
    }
    const query = this.ctx.get?.('sessionQuery')
    if (!query) return true
    if (typeof query.readEvent === 'function') {
      try {
        const window = await query.readEvent({
          sessionId: parentSessionId,
          seq: inheritedCount,
          before: 0,
          after: 64,
        })
        const windowEvents = Array.isArray(window?.events) && window.events.length > 0
          ? window.events.filter(event => event && (event.seq === undefined || event.seq >= inheritedCount))
          : (window?.target ? [window.target] : [])
        if (windowEvents.length > 0) {
          if (hasLaterTurn(windowEvents)) return false
          if (windowEvents.length < 64) return true
        }
      } catch (error) {
        const msg = String(error?.message ?? '')
        if (/out of range|not found|beyond|no event/i.test(msg)) return true
        // Fall through to readSession only when available; otherwise fail-closed.
        if (typeof query.readSession !== 'function') return false
      }
    }
    if (typeof query.readSession === 'function') {
      try {
        const snapshot = await query.readSession(parentSessionId)
        if (!Array.isArray(snapshot?.events)) return false
        return !hasLaterTurn(snapshot.events.slice(inheritedCount))
      } catch {
        return false
      }
    }
    return true
  }

  /**
   * Resolve the agy parent binding for a DSH fork child. Ordinary DSH forks
   * do not carry parentSession, so the inherited prefix is matched against the
   * bound ACP sessions by the last inherited event(s). Side conversations do
   * carry parentSession and use it directly.
   */
  async #resolveForkSource(agent, sessionId, cwd, isPromptMessage) {
    const session = agent?.session
    const inheritedCount = inheritedForkCount(session)
    if (inheritedCount === undefined) return undefined
    const events = await this.#readSessionEvents(session, inheritedCount)
    if (events.length < inheritedCount) return undefined
    const inherited = events.slice(0, inheritedCount)
    const cursor = forkPromptCursor(inherited, isPromptMessage)
    const parentSessionId = typeof session.header?.parentSession === 'string' ? session.header.parentSession : undefined
    const candidates = []
    if (parentSessionId) {
      const binding = await this.store.get(parentSessionId)
      if (binding?.agySessionId) candidates.push([parentSessionId, binding])
    } else {
      const entries = typeof this.store.listBindings === 'function' ? this.store.listBindings() : []
      for (const [candidateId, binding] of entries) {
        if (candidateId === sessionId || !binding?.agySessionId) continue
        // A worktree fork legitimately starts the child in a different cwd
        // than the parent binding; the inherited prefix is the identity check.
        candidates.push([candidateId, binding])
      }
    }
    if (!candidates.length) return undefined
    const query = this.ctx.get?.('sessionQuery')
    const matchedCandidates = []
    for (const [candidateId, binding] of candidates) {
      if (parentSessionId) {
        const latest = await this.#forkCutsAtLatestBoundary(candidateId, inheritedCount)
        return { parentSessionId: candidateId, binding, ...cursor, ...(latest ? {} : { forkPointUnsupported: true }) }
      }
      let matched = false
      try {
        if (query?.readEvent) {
          const window = await query.readEvent({
            sessionId: candidateId,
            seq: inheritedCount - 1,
            before: inheritedCount > 1 ? 1 : 0,
            after: 0,
          })
          matched = forkPrefixMatches(inherited, window.events?.length ? window.events : [window.target], inheritedCount)
        } else {
          const liveSession = this.ctx.agents.get?.(candidateId)?.session
          const candidateEvents = typeof liveSession?.readEvents === 'function'
            ? await liveSession.readEvents(0, inheritedCount)
            : []
          matched = forkPrefixMatches(inherited, candidateEvents, inheritedCount)
        }
      } catch {
        matched = false
      }
      if (matched) {
        const latest = await this.#forkCutsAtLatestBoundary(candidateId, inheritedCount)
        matchedCandidates.push({
          parentSessionId: candidateId,
          binding,
          latest,
          exactCount: binding.forwardedUserCount === cursor.promptCount,
        })
      }
    }
    if (!matchedCandidates.length) return undefined
    matchedCandidates.sort((a, b) => {
      if (a.latest !== b.latest) return a.latest ? -1 : 1
      if (a.exactCount !== b.exactCount) return a.exactCount ? -1 : 1
      const aRoot = !a.binding.forkedFrom
      const bRoot = !b.binding.forkedFrom
      if (aRoot !== bRoot) return aRoot ? -1 : 1
      return (a.binding.updatedAt ?? Number.MAX_SAFE_INTEGER) - (b.binding.updatedAt ?? Number.MAX_SAFE_INTEGER)
    })
    const best = matchedCandidates[0]
    return {
      parentSessionId: best.parentSessionId,
      binding: best.binding,
      ...cursor,
      ...(best.latest ? {} : { forkPointUnsupported: true }),
    }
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
    this.pendingEnvOverrides.set(sessionId, overrides)
    this.recordedHomeActive.add(sessionId)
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

  retireAllSessions() {
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionMeta.clear()
    this.retireSessions(sessions)
  }

  touchSession(sessionId, session) {
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, session)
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
        this.retireSessions([candidateSession])
        evicted = true
        break
      }
      if (!evicted) break
    }
  }

  clearDiscoveredContextWindows() {
    this.discoveredContextWindows.clear()
    void this.store?.clearContextWindows?.()?.catch?.(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to clear cached model context windows: ${String(error)}`)
    })
  }

  effectiveContextWindow(model) {
    return this.discoveredContextWindows.get(model)
      ?? this.store?.getContextWindow?.(model)
      ?? DEFAULT_CONTEXT_WINDOW
  }

  recordContextWindow(model, size, agent) {
    if (!model || !Number.isSafeInteger(size) || size <= 0) return
    const current = this.discoveredContextWindows.get(model) ?? this.store?.getContextWindow?.(model)
    this.discoveredContextWindows.set(model, size)
    if (agent?.session && typeof agent.session.requestContext === 'function' && typeof agent.session.append === 'function') {
      try {
        const previous = agent.session.requestContext()
        if (previous && previous.provider === PROVIDER && previous.model === model && previous.contextWindow !== size) {
          agent.session.append('request/context', { ...previous, contextWindow: size })
        }
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to update session request/context window: ${String(error)}`)
      }
    }
    if (current === size) return
    const writeTask = this.store?.putContextWindow?.(model, size)?.catch?.(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to persist model context window: ${String(error)}`)
    })
    this.#track(writeTask)
    if (this.disposed) return
    this.onModelsUpdated?.()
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
      this.catalog = undefined
      this.catalogFetchedAt = undefined
      this.catalogStale = false
      this.discovery = undefined
      this.clearDiscoveredContextWindows()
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
    for (const session of this.sessions.values()) {
      if (!session?.process || session.disconnected || session.staleAfterSleep) continue
      if (session.config?.sandbox !== config.sandbox
        || session.config?.stripHostProxyEnv !== config.stripHostProxyEnv
        || Boolean(session.config?.dangerouslySkipPermissions) !== Boolean(config.dangerouslySkipPermissions)) continue
      if (Array.isArray(session.configOptions) && session.configOptions.some(option => option.id === 'model')) {
        return session
      }
    }
    return undefined
  }

  #isCatalogFresh() {
    return typeof this.catalogFetchedAt === 'number'
      && (this.now() - this.catalogFetchedAt) <= this.catalogFreshTtlMs
  }

  #formatListedModels(provider, catalog, stale) {
    const inputModalities = this.inputModalitiesFor(catalog.supportsImage)
    return catalog.models.map(model => ({
      ...model,
      provider,
      inputModalities,
      ...(stale ? { badge: CACHED_MODEL_BADGE } : {}),
    }))
  }

  #commitCatalog(catalog, { notify = true } = {}) {
    const prev = this.catalog
    const wasEmpty = !prev
    const wasStale = this.catalogStale
    const wasExpired = !wasEmpty && !this.#isCatalogFresh()
    const changed = wasEmpty
      || prev.supportsImage !== catalog.supportsImage
      || JSON.stringify(prev.models) !== JSON.stringify(catalog.models)
      || JSON.stringify(prev.defaultReasoning) !== JSON.stringify(catalog.defaultReasoning)
    const fetchedAt = this.now()
    this.catalog = catalog
    this.catalogFetchedAt = fetchedAt
    this.catalogStale = false
    this.statusService?.setCatalogStale?.(false)
    if (this.store?.putCatalogCache) {
      const cacheRecord = {
        fetchedAt: Math.max(0, Math.trunc(fetchedAt)),
        supportsImage: catalog.supportsImage,
        models: catalog.models,
        ...(catalog.defaultReasoning ? { defaultReasoning: catalog.defaultReasoning } : {}),
      }
      const writeTask = Promise.resolve()
        .then(() => this.store.putCatalogCache(cacheRecord))
        .catch(error => {
          this.ctx.logger?.warn?.(`antigravity-acp: failed to persist model catalog cache: ${String(error)}`)
        })
      this.#track(writeTask)
    }
    if (notify && (changed || wasStale || wasExpired) && !this.disposed) {
      this.onModelsUpdated?.()
    }
  }

  #startBackgroundDiscovery(config) {
    if (this.discovery) return this.discovery
    const generation = this.configGeneration
    const discoverySignal = AbortSignal.any([
      this.disposeController.signal,
      AbortSignal.timeout(this.discoveryTimeoutMs),
    ])
    let discovery
    discovery = this.#track((async () => {
      try {
        const session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          ctx: this.ctx,
          agent: undefined,
          approval: undefined,
          cwd: process.cwd(),
          firstActivityTimeoutMs: this.firstActivityTimeoutMs,
          stallTimeoutMs: this.stallTimeoutMs,
          cancelWaitMs: this.cancelWaitMs,
          now: this.now,
          signal: discoverySignal,
          logger: this.ctx.logger,
        })
        try {
          const catalog = buildCatalogFromSession(session)
          if (generation === this.configGeneration && this.discovery === discovery && !this.disposed) {
            this.#commitCatalog(catalog, { notify: true })
          }
          return catalog
        } finally {
          await (discoverySignal.aborted ? session.forceClose() : session.close())
        }
      } catch (error) {
        throw classify(error, { stderrTail: error?.stderrTail ?? '' })
      } finally {
        if (this.discovery === discovery) this.discovery = undefined
      }
    })())
    this.discovery = discovery
    return discovery
  }

  async #waitBoundedDiscovery(config, signal) {
    if (signal?.aborted) throw failure('Antigravity operation was cancelled.', 'ACP_CANCELLED')
    const discovery = this.#startBackgroundDiscovery(config)
    let timer
    let onAbort
    try {
      await Promise.race([
        discovery.catch(() => undefined),
        new Promise(resolve => {
          timer = setTimeout(resolve, this.coldStartWaitMs)
          timer.unref?.()
        }),
        ...(signal ? [new Promise((_, reject) => {
          onAbort = () => reject(failure('Antigravity operation was cancelled.', 'ACP_CANCELLED'))
          signal.addEventListener('abort', onAbort, { once: true })
        })] : []),
      ])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
    return this.catalog
  }

  async discover(config = snapshotConfig(this.config), { allowStale = false } = {}) {
    this.assertDeployment(config)
    if (this.disposed) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.configGeneration
      const catalog = buildCatalogFromSession(liveSession)
      if (generation === this.configGeneration) {
        this.#commitCatalog(catalog, { notify: false })
      }
      return catalog
    }
    if (this.catalog && (this.#isCatalogFresh() || allowStale)) {
      return this.catalog
    }
    return this.#startBackgroundDiscovery(config)
  }

  async listModels(provider) {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    if (this.disposed) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.configGeneration
      const catalog = buildCatalogFromSession(liveSession)
      if (generation === this.configGeneration) {
        this.#commitCatalog(catalog, { notify: false })
      }
      return this.#formatListedModels(provider, catalog, false)
    }
    if (this.catalog) {
      if (this.#isCatalogFresh()) {
        this.catalogStale = false
        this.statusService?.setCatalogStale?.(false)
        return this.#formatListedModels(provider, this.catalog, false)
      }
      this.catalogStale = true
      this.statusService?.setCatalogStale?.(true)
      void this.#startBackgroundDiscovery(config).catch(() => {})
      return this.#formatListedModels(provider, this.catalog, true)
    }
    const catalog = await this.#waitBoundedDiscovery(config)
    if (!catalog) return []
    const stale = !this.#isCatalogFresh()
    return this.#formatListedModels(provider, catalog, stale)
  }

  async resolveModel(provider, model, signal) {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    if (this.disposed) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    let catalog
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.configGeneration
      catalog = buildCatalogFromSession(liveSession)
      if (generation === this.configGeneration) {
        this.#commitCatalog(catalog, { notify: false })
      }
    } else if (this.catalog) {
      catalog = this.catalog
    } else {
      catalog = await this.#waitBoundedDiscovery(config, signal)
    }
    const { models, defaultReasoning, supportsImage } = catalog ?? {
      models: [],
      defaultReasoning: undefined,
      supportsImage: false,
    }
    const selected = models.find(candidate => candidate.id === model)
    const reasoning = selected === undefined ? defaultReasoning : selected.reasoning
    return {
      provider,
      id: model,
      name: selected?.name ?? model,
      inputModalities: this.inputModalitiesFor(supportsImage),
      context: { contextWindow: this.effectiveContextWindow(model) },
      ...(reasoning === undefined ? {} : { reasoning }),
    }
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

  async *streamWithConfig(options, config, generation) {
    this.assertGeneration(generation)
    this.assertDeployment(config)
    const endTask = this.beginTask()
    try {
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
    const isPromptMessage = message => isHumanMessage(message) || (subagentSession && isAgentMessage(message))
    const userMessages = options.messages.filter(isPromptMessage)
    let binding = await this.store.get(sessionId)
    this.assertGeneration(generation)
    let session = this.sessions.get(sessionId)
    let forkSource
    if (!binding && inheritedForkCount(agent.session) !== undefined) {
      forkSource = await this.#resolveForkSource(agent, sessionId, cwd, isPromptMessage)
      if (forkSource?.forkPointUnsupported) {
        throw failure('agy session/fork has no history cursor and forks the whole parent session; this DSH fork cuts at an earlier point. Fork from the latest turn or start a new Session.', 'ACP_FORK_POINT_UNSUPPORTED')
      }
      if (forkSource) {
        binding = {
          agySessionId: forkSource.binding.agySessionId,
          cwd,
          forwardedUserCount: forkSource.promptCount,
          ...(forkSource.lastPromptId ? { lastForwardedMessageId: forkSource.lastPromptId } : {}),
          ...(forkSource.binding.lastAgyModel ? { lastAgyModel: forkSource.binding.lastAgyModel } : {}),
          ...(forkSource.binding.lastReasoningEffort ? { lastReasoningEffort: forkSource.binding.lastReasoningEffort } : {}),
          updatedAt: this.now(),
        }
      }
    }
    if (!binding && !canStartAntigravitySession({ subagentSession, messages: options.messages, userMessages })) {
      if (inheritedForkCount(agent.session) !== undefined) {
        throw failure('This forked DSH Session has inherited history but its Antigravity parent binding was not found. Fork from the Antigravity ACP Session again or start a new Session.', 'ACP_FORK_SOURCE_NOT_FOUND')
      }
      const headerProvider = agent.session?.requestHeader?.()?.config?.provider
      if (isLegacyAntigravityProvider(headerProvider)) {
        throw failure('This Session belongs to a legacy Antigravity ACP plugin. Confirm legacy takeover in DSH (or Settings → Antigravity ACP) before sending.', 'ACP_LEGACY_TAKEOVER_REQUIRED')
      }
      throw failure('An existing DSH Session cannot switch to Antigravity ACP. Start a new Session or delegate via a subagent instead.', 'ACP_MODEL_FAMILY_LOCKED')
    }
    if (binding && binding.cwd !== cwd) {
      throw failure('The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.', 'ACP_WORKSPACE_CHANGED')
    }
    let previousCount = binding?.forwardedUserCount ?? 0
    if (binding?.legacyTakeover) {
      binding = adoptLegacyTakeoverBinding(options.messages, binding, isPromptMessage)
      previousCount = binding.forwardedUserCount
    }
    let resolved = resolvePendingMessages(options.messages, binding, isPromptMessage)
    let rewindRebased = false
    if (resolved.diverged && hasDshRewindMarker(options.messages)) {
      const rebased = rebaseBindingAfterRewind(options.messages, binding, isPromptMessage)
      if (rebased) {
        binding = rebased
        previousCount = binding.forwardedUserCount
        resolved = resolvePendingMessages(options.messages, binding, isPromptMessage)
        rewindRebased = !resolved.diverged
      }
    }
    if (resolved.diverged) {
      throw failure('The DSH history no longer matches the agy history. Start a new Antigravity Session instead.', 'ACP_HISTORY_DIVERGED')
    }
    if (rewindRebased) {
      this.statusService?.update?.(sessionId, { rewindNotice: true })
    } else if (this.statusService?.getSnapshot?.(sessionId)?.rewindNotice) {
      this.statusService.update(sessionId, { rewindNotice: false })
    }
    const { pending, pendingPrompts: pendingHumanMessages } = resolved
    if (!pending.length) {
      throw failure('This message was already sent to Antigravity. Retry is disabled to prevent duplicate tool execution.', 'ACP_DUPLICATE_PROMPT')
    }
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
    })
    const cachedBeforeAcquire = this.sessions.get(sessionId)
    const wantsSubagentBridge = !isOrchestratorModel(options.model)
    const additionalDirectories = this.#resolveAdditionalDirectories(sessionId, cwd)
    const additionalDirectoriesKey = JSON.stringify(additionalDirectories)
    let wasReused = Boolean(
      cachedBeforeAcquire?.process
      && !cachedBeforeAcquire?.disconnected
      && !cachedBeforeAcquire?.staleAfterSleep
      && Boolean(cachedBeforeAcquire.config?.dangerouslySkipPermissions) === Boolean(effectiveConfig.dangerouslySkipPermissions)
      && Boolean(this.sessionMeta.get(sessionId)?.subagentBridgeRequested) === wantsSubagentBridge
      && (this.sessionMeta.get(sessionId)?.additionalDirectoriesKey ?? '[]') === additionalDirectoriesKey,
    )
    this.activePrompts.set(sessionId, (this.activePrompts.get(sessionId) ?? 0) + 1)
    this.clearIdleTimer(sessionId)
    let commitPromise
    try {
      session = await this.acquireSession({
        sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal: options.signal,
        model: options.model,
        ...(forkSource ? { forkFromSessionId: forkSource.binding.agySessionId } : {}),
      })
      this.assertGeneration(generation)
      if (wasReused && options.model) {
        const modelOption = session.configOptions?.find(option => option.id === 'model')
        const hasRequestedModel = Boolean(modelOption && optionValues(modelOption).includes(options.model))
        const lastReconnectAt = this.incompleteReconnectBySession.get(sessionId)
        const cooldownElapsed = lastReconnectAt === undefined
          || (this.now() - lastReconnectAt) >= this.incompleteReconnectCooldownMs
        if (!hasRequestedModel && cooldownElapsed) {
          this.incompleteReconnectBySession.set(sessionId, this.now())
          await (session.forceClose?.() ?? session.close?.())
          if (this.sessions.get(sessionId) === session) {
            this.sessions.delete(sessionId)
            this.sessionMeta.delete(sessionId)
          }
          session = undefined
          wasReused = false
          session = await this.acquireSession({ sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal: options.signal, model: options.model })
          this.assertGeneration(generation)
        }
      }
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
        binding = {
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
        forkSource = undefined
        await this.store.put(sessionId, binding)
        this.assertGeneration(generation)
      } else if (!binding) {
        binding = {
          agySessionId: session.sessionId,
          cwd,
          forwardedUserCount: 0,
          ...recordedAgyStateFields(),
          updatedAt: this.now(),
        }
        await this.store.put(sessionId, binding)
        this.assertGeneration(generation)
      }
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

      this.statusService?.update?.(sessionId, { delivery: 'sending' })
      let completed = false
      let hadSubstantiveActivity = false
      let latestSummary
      const commitCursor = (summary, { markDelivered = false } = {}) => {
        if (summary) {
          latestSummary = truncateSummary(summary)
        }
        if (commitPromise && !summary && !markDelivered) return commitPromise
        const lastForwardedMessageId = pendingHumanMessages.at(-1)?.id
        const effectiveSummary = latestSummary ?? binding?.lastSummary
        const nextBinding = {
          ...binding,
          agySessionId: session.sessionId,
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
        const prevCommit = commitPromise ?? Promise.resolve()
        commitPromise = this.#track(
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
        return commitPromise
      }

      const runTurn = async function* () {
        await session.applySelection(options.model, options.reasoningEffort)
        this.assertGeneration(generation)
        yield* session.prompt(promptBlocks, options.signal, {
          onFirstActivity: () => {
            hadSubstantiveActivity = true
            this.statusService?.update?.(sessionId, { delivery: 'in-flight' })
            commitCursor(undefined, { markDelivered: false })
          },
          onTurnSummary: summary => { void commitCursor(summary, { markDelivered: false }) },
        })
        await commitCursor(undefined, { markDelivered: true })
      }.bind(this)

      try {
        yield* runTurn()
      } catch (error) {
        const canAutoHeal = wasReused
          && !hadSubstantiveActivity
          && error?.zeroActivity !== false
          && !(error instanceof LlmError)
          && !isAuthRequired(error)
          && !options.signal?.aborted
          && !this.disposed
          && generation === this.configGeneration
        if (!canAutoHeal) {
          const classified = classify(error, {
            stderrTail: error?.stderrTail ?? session?.process?.stderrTail ?? '',
            lastSummary: binding?.lastSummary ?? '',
          })
          this.statusService?.update?.(sessionId, {
            phase: 'idle',
            activeTool: null,
            startedAt: null,
            lastErrorCode: classified.code,
            ...(completed ? {} : { delivery: (hadSubstantiveActivity || error?.zeroActivity === false) ? 'uncertain' : 'not-delivered' }),
          })
          throw classified
        }
        this.statusService?.update?.(sessionId, {
          phase: 'reconnecting',
          activeTool: null,
          lastErrorCode: null,
        })
        await (session.forceClose?.() ?? session.close?.())
        if (this.sessions.get(sessionId) === session) {
          this.sessions.delete(sessionId)
          this.sessionMeta.delete(sessionId)
        }
        session = undefined
        try {
          session = await this.acquireSession({ sessionId, agent, cwd, binding, config: effectiveConfig, generation, signal: options.signal, model: options.model })
          this.assertGeneration(generation)
          yield* runTurn()
        } catch (retryError) {
          const classified = classify(retryError, {
            stderrTail: retryError?.stderrTail ?? session?.process?.stderrTail ?? '',
            lastSummary: binding?.lastSummary ?? '',
          })
          this.statusService?.update?.(sessionId, {
            phase: 'idle',
            activeTool: null,
            startedAt: null,
            lastErrorCode: classified.code,
            ...(completed ? {} : { delivery: (hadSubstantiveActivity || retryError?.zeroActivity === false) ? 'uncertain' : 'not-delivered' }),
          })
          throw classified
        }
      }
    } finally {
      if (commitPromise) await commitPromise
      this.releaseSessionPrompt(sessionId, session)
    }
    } finally {
      endTask()
    }
  }

  async #openBridges({ agent, sessionId, model }) {
    const bridges = []
    if (!isLocalDeployment(this.ctx)) return bridges
    try {
      const toolBridge = await openDshToolBridge({ ctx: this.ctx, agent })
      if (toolBridge) bridges.push(toolBridge)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: curated DSH tool bridge unavailable: ${String(error)}`)
    }

    // Orchestrator models own their native invoke_subagent orchestration. Do
    // not mount the DSH subagent bridge for them, so delegation cannot fall
    // back to DSH Agent Teams/subagents. Other models keep the cross-family bridge.
    if (isOrchestratorModel(model)) return bridges
    try {
      let sharedRecords
      if (sessionId) {
        sharedRecords = this.subagentRecordsBySession.get(sessionId)
        if (!sharedRecords) {
          sharedRecords = new Map()
          this.subagentRecordsBySession.set(sessionId, sharedRecords)
        }
      }
      const subagentBridge = await openSubagentBridge({ ctx: this.ctx, agent, store: this.store, sharedRecords })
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
      && Boolean(session.config?.dangerouslySkipPermissions) !== Boolean(config.dangerouslySkipPermissions)
    const wantsSubagentBridge = !isOrchestratorModel(model)
    const bridgeMismatch = Boolean(session)
      && Boolean(this.sessionMeta.get(sessionId)?.subagentBridgeRequested) !== wantsSubagentBridge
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
      try {
        session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          ctx: this.ctx,
          agent,
          approval: this.ctx.get?.('approval'),
          cwd,
          additionalDirectories,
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
          onCommandsSnapshot: this.#commandsSnapshotSink(sessionId, agent),
          onPlanSnapshot: this.#pluginRecordSink(agent, PLAN_EVENT, 'plan snapshot'),
          onPermissionDecision: this.#permissionDecisionSink(sessionId, agent),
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
    if (this.sleepTimer) {
      clearInterval(this.sleepTimer)
      this.sleepTimer = undefined
    }
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionMeta.clear()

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
