import { AcpProcess } from './acp-process.js'
import { resolveTargetEffort } from './catalog.js'
import {
  DEFAULT_CANCEL_WAIT_MS,
  DEFAULT_CLOSE_SESSION_TIMEOUT_MS,
  DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
  DEFAULT_MODEL_CATALOG_WAIT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_TOOL_STALL_TIMEOUT_MS,
} from './config.js'
import { AntigravityError, detectAgyInBandNotice, formatAcpDiagnosticSuffix, isAuthRequired } from './errors.js'
import { EventMapper, finishReason } from './event-mapper.js'
import { OrchestratorPhaseTracker } from './orchestrator-telemetry.js'
import { ToolActivityTracker } from './tool-activity.js'
import { commandsSnapshot, planSnapshot } from './acp-snapshots.js'
import {
  normalizeAcpUsage,
  optionValues,
  scaleUsageToContextWindow,
} from './model-utils.js'
import {
  buildPermissionReason,
  CANCELLED_PERMISSION,
  evaluatePermissionRequest,
  isInteractionPlaceholder,
} from './permission-policy.js'
import { evaluateElicitationRequest } from './elicitation-bridge.js'

export { buildPermissionReason, isInteractionPlaceholder }

export function resolveDesiredAcpMode({
  planActive = false,
  preset,
  approvalPolicy,
  availableModes,
  supportsAutoReview = true,
} = {}) {
  if (!Array.isArray(availableModes) || availableModes.length === 0) return undefined
  const valid = new Set(
    availableModes
      .map(entry => (typeof entry === 'string' ? entry : (entry?.id ?? entry?.value)))
      .filter(id => typeof id === 'string' && id.length > 0),
  )
  if (valid.size === 0) return undefined
  const pick = id => (valid.has(id) ? id : undefined)
  if (planActive === true) return pick('plan')
  if (preset === 'auto' && supportsAutoReview !== false) return pick('auto') ?? pick('default')
  if (preset === 'workspace-write') return pick('accept-edits') ?? pick('default')
  if (preset === 'read-only' || approvalPolicy === 'never') return pick('default')
  return pick('default')
}

const SUBSTANTIVE_TURN_UPDATES = new Set([
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'compaction_update',
  'compaction_summary_chunk',
])

export function isSubstantiveTurnUpdate(update) {
  return Boolean(update && typeof update.sessionUpdate === 'string' && SUBSTANTIVE_TURN_UPDATES.has(update.sessionUpdate))
}

/** One persistent agy session bound to a native DSH Session. */
export class NativeAcpSession {
  #wakeTurn
  #catalogWaiters = new Set()

  constructor({
    runtime, config, ctx, agent, approval, session, process, cwd, additionalDirectories = [],
    bridges = [], onContextWindow, onStatusUpdate, onToolActivity, onToolDetail, onCommandsSnapshot, onPlanSnapshot, onPermissionDecision,
    onModeChange, onSessionTitle, onNotice, onOrchestratorTurn, agyHome, isLocal = true, orchestratorPolicy, estimateMessage, logger,
    firstActivityTimeoutMs = DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    cancelWaitMs = DEFAULT_CANCEL_WAIT_MS,
    closeSessionTimeoutMs = DEFAULT_CLOSE_SESSION_TIMEOUT_MS,
    now = () => Date.now(),
  }) {
    this.runtime = runtime
    this.config = config
    this.ctx = ctx
    this.agent = agent
    this.approval = approval
    this.sessionId = session.sessionId
    this.cwd = cwd
    this.additionalDirectories = Array.isArray(additionalDirectories) ? [...additionalDirectories] : []
    this.configOptions = session.configOptions ?? []
    this.availableModels = session.models?.availableModels ?? []
    this.availableModes = Array.isArray(session.modes?.availableModes)
      ? session.modes.availableModes
      : (this.configOptions.find(option => option.id === 'mode')?.options ?? [])
    this.currentModeId = session.modes?.currentModeId
      ?? this.configOptions.find(option => option.id === 'mode')?.currentValue
      ?? undefined
    this.accountTier = typeof session?._meta?.antigravity?.tier?.name === 'string' && session._meta.antigravity.tier.name.trim()
      ? session._meta.antigravity.tier.name.trim()
      : undefined
    this.promptCapabilities = process.promptCapabilities
    this.process = process
    this.bridges = bridges.filter(Boolean)
    this.onContextWindow = onContextWindow
    this.onStatusUpdate = onStatusUpdate
    this.onToolActivity = onToolActivity
    this.onToolDetail = onToolDetail
    this.onCommandsSnapshot = onCommandsSnapshot
    this.onPlanSnapshot = onPlanSnapshot
    this.onPermissionDecision = onPermissionDecision
    this.onModeChange = onModeChange
    this.onSessionTitle = onSessionTitle
    this.onNotice = onNotice
    this.onOrchestratorTurn = onOrchestratorTurn
    this.agyHome = agyHome
    this.isLocal = isLocal !== false
    this.orchestratorTracker = new OrchestratorPhaseTracker({
      agyHome: this.agyHome,
      agySessionId: this.sessionId,
      policy: orchestratorPolicy ?? config?.orchestratorSubagentPolicy,
      isLocal: this.isLocal,
      now,
    })
    this.orchestratorTracker.setModel(this.currentModel)
    this.lastCommandsKey = ''
    this.lastPlanKey = ''
    this.lastSessionTitle = ''
    this.planCounter = 0
    this.activePlanId = undefined
    this.estimateMessage = estimateMessage
    this.logger = logger
    this.firstActivityTimeoutMs = firstActivityTimeoutMs
    this.stallTimeoutMs = stallTimeoutMs
    this.cancelWaitMs = cancelWaitMs
    this.closeSessionTimeoutMs = closeSessionTimeoutMs
    this.now = now
    this.inTurn = false
    this.compactingInProgress = false
    this.lastUsage = undefined
    this.disconnected = undefined
    this.activeUpdate = undefined
    this.staleAfterSleep = false
    this.replaying = false
    this.pendingPermissions = 0
    this.pendingElicitations = 0
    this.receivedAnyActivity = false
    this.hasSideEffects = false
    this.lastActivityAt = 0
    if (this.accountTier || this.currentModeId || this.orchestratorTracker.active) {
      this.onStatusUpdate?.({
        ...(this.accountTier ? { accountTier: this.accountTier } : {}),
        ...(this.currentModeId ? { agyMode: this.currentModeId } : {}),
        ...(this.orchestratorTracker.active ? { orchestrator: this.orchestratorTracker.getStatusSnapshot() } : {}),
      })
    }
  }

  get currentModel() {
    return this.configOptions.find(option => option.id === 'model')?.currentValue
  }

  hasModelCatalog() {
    const option = this.configOptions.find(candidate => candidate.id === 'model')
    return optionValues(option).length > 0
  }

  #resolveCatalogWaiters(value) {
    if (!this.#catalogWaiters.size) return
    for (const resolve of [...this.#catalogWaiters]) resolve(value)
    this.#catalogWaiters.clear()
  }

  waitForModelCatalog(timeoutMs = DEFAULT_MODEL_CATALOG_WAIT_MS, signal) {
    if (this.hasModelCatalog()) return Promise.resolve(true)
    if (this.disconnected || !this.process || !(timeoutMs > 0) || signal?.aborted) {
      return Promise.resolve(false)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        clearTimeout(timer)
        this.#catalogWaiters.delete(onResolve)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const onResolve = value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(Boolean(value))
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.'))
      }
      timer = setTimeout(() => onResolve(false), timeoutMs)
      timer.unref?.()
      this.#catalogWaiters.add(onResolve)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Wait briefly for a trailing `config_option_update`; if still empty on a
   * living warm process, probe once via `session/new` on the same process
   * before forcing a 20-30s cold restart.
   */
  async refreshModelCatalog(timeoutMs = DEFAULT_MODEL_CATALOG_WAIT_MS, signal) {
    if (await this.waitForModelCatalog(timeoutMs, signal)) return true
    if (this.disconnected || !this.process || signal?.aborted) return false
    if (typeof this.process.newSession !== 'function') return false
    const budgetMs = Math.min(Math.max(timeoutMs > 0 ? timeoutMs : DEFAULT_MODEL_CATALOG_WAIT_MS, 25), 5_000)
    const probeController = new AbortController()
    const probeTimer = setTimeout(() => {
      probeController.abort(new AntigravityError('ACP_TIMEOUT', 'Antigravity warm model catalog probe timed out.'))
    }, budgetMs)
    probeTimer.unref?.()
    const probeSignal = signal ? AbortSignal.any([signal, probeController.signal]) : probeController.signal
    let probeSession
    try {
      probeSession = await this.process.newSession(this.cwd, [], probeSignal)
      if (Array.isArray(probeSession?.configOptions) && probeSession.configOptions.length > 0) {
        const candidate = probeSession.configOptions.find(opt => opt.id === 'model')
        if (optionValues(candidate).length > 0) {
          this.configOptions = probeSession.configOptions
          if (Array.isArray(probeSession?.models?.availableModels)) {
            this.availableModels = probeSession.models.availableModels
          }
          if (Array.isArray(probeSession?.modes?.availableModes)) {
            this.availableModes = probeSession.modes.availableModes
          }
          this.#resolveCatalogWaiters(true)
          return true
        }
      }
      return this.hasModelCatalog()
    } catch (error) {
      if (signal?.aborted) throw error
      return this.hasModelCatalog()
    } finally {
      clearTimeout(probeTimer)
      if (probeSession?.sessionId && typeof this.process?.closeSession === 'function') {
        void this.process.closeSession(probeSession.sessionId, AbortSignal.timeout(DEFAULT_CLOSE_SESSION_TIMEOUT_MS)).catch(() => {})
      }
    }
  }

  #reportToolActivity(snapshot) {
    if (typeof this.onToolActivity !== 'function') return
    try {
      this.onToolActivity(snapshot)
    } catch (error) {
      this.logger?.warn?.(`antigravity-acp: tool activity observer failed: ${String(error)}`)
    }
  }

  #reportToolDetail(snapshot) {
    if (typeof this.onToolDetail !== 'function') return
    try {
      this.onToolDetail(snapshot)
    } catch (error) {
      this.logger?.warn?.(`antigravity-acp: tool detail observer failed: ${String(error)}`)
    }
  }

  #reportCommands(snapshot) {
    if (typeof this.onCommandsSnapshot !== 'function') return
    try {
      this.onCommandsSnapshot(snapshot)
    } catch (error) {
      this.logger?.warn?.(`antigravity-acp: commands snapshot observer failed: ${String(error)}`)
    }
  }

  #reportPlan(snapshot) {
    if (typeof this.onPlanSnapshot !== 'function') return
    try {
      this.onPlanSnapshot(snapshot)
    } catch (error) {
      this.logger?.warn?.(`antigravity-acp: plan snapshot observer failed: ${String(error)}`)
    }
  }

  #observeCommands(update) {
    const snapshot = commandsSnapshot(update?.availableCommands)
    if (!snapshot) return
    const key = JSON.stringify(snapshot)
    if (key === this.lastCommandsKey) return
    this.lastCommandsKey = key
    this.#reportCommands(snapshot)
  }

  #observePlan(update) {
    let planId
    if (update?.sessionUpdate === 'plan_removed') {
      planId = this.activePlanId
      this.activePlanId = undefined
    } else if (this.inTurn) {
      this.activePlanId ??= `plan-${this.now()}-${++this.planCounter}`
      planId = this.activePlanId
    }
    const snapshot = planSnapshot(update, { planId })
    if (!snapshot) return
    const key = JSON.stringify(snapshot)
    if (key === this.lastPlanKey) return
    this.lastPlanKey = key
    this.#reportPlan(snapshot)
  }

  #observeUsageUpdate(update, { emitStatus = true } = {}) {
    if (update?.sessionUpdate !== 'usage_update') return undefined
    const used = typeof update.used === 'number' && Number.isSafeInteger(update.used) && update.used >= 0 && !Object.is(update.used, -0)
      ? update.used
      : undefined
    const size = typeof update.size === 'number' && Number.isSafeInteger(update.size) && update.size > 0
      ? update.size
      : undefined
    if (size !== undefined) this.onContextWindow?.(this.currentModel, size, this.agent)
    if (used !== undefined || size !== undefined) {
      if (emitStatus) {
        this.lastUsage = {
          used: used ?? this.lastUsage?.used,
          size: size ?? this.lastUsage?.size,
        }
        const orchestratorChanged = this.orchestratorTracker.observeUsageUpdate({
          used: this.lastUsage.used,
          size: this.lastUsage.size,
        })
        this.onStatusUpdate?.({
          ...(this.lastUsage.used !== undefined ? { contextUsed: this.lastUsage.used } : {}),
          ...(this.lastUsage.size !== undefined ? { contextSize: this.lastUsage.size } : {}),
          compacted: false,
          ...(orchestratorChanged ? { orchestrator: this.orchestratorTracker.getStatusSnapshot() } : {}),
        })
      } else if (size !== undefined) {
        this.lastUsage = {
          used: this.lastUsage?.used,
          size,
        }
      }
      return { used, size }
    }
    return undefined
  }

  static async start({
    runtime, config, ctx, agent, approval, cwd, additionalDirectories = [], systemPromptAppend, sessionId, forkFromSessionId, envOverrides,
    bridges = [], onDisconnect, onContextWindow, onStatusUpdate, onToolActivity, onToolDetail, onCommandsSnapshot, onPlanSnapshot, onPermissionDecision,
    onModeChange, onSessionTitle, onNotice, onOrchestratorTurn, agyHome, isLocal = true, orchestratorPolicy, enableElicitation, estimateMessage, logger,
    firstActivityTimeoutMs, stallTimeoutMs, cancelWaitMs, closeSessionTimeoutMs, now, signal,
  }) {
    const activeBridges = bridges.filter(Boolean)
    const allowElicitation = typeof enableElicitation === 'boolean'
      ? enableElicitation
      : Boolean(
          typeof ctx?.get?.('userQuestions')?.ask === 'function'
          && agent
          && agent?.session?.header?.origin !== 'subagent',
        )
    const bridgePromptAppends = activeBridges
      .map(bridge => (typeof bridge.systemPromptAppend === 'string' ? bridge.systemPromptAppend.trim() : ''))
      .filter(Boolean)
    const explicitAppend = typeof systemPromptAppend === 'string' ? systemPromptAppend.trim() : ''
    const effectiveSystemPromptAppend = [explicitAppend, ...bridgePromptAppends].filter(Boolean).join('\n\n') || undefined
    const eagerMcpServers = activeBridges
      .filter(bridge => bridge.eagerMcpServer && typeof bridge.mcpServer?.name === 'string' && bridge.mcpServer.name)
      .map(bridge => bridge.mcpServer.name)
    const sessionOptions = (effectiveSystemPromptAppend || eagerMcpServers.length > 0)
      ? {
          ...(effectiveSystemPromptAppend ? { systemPromptAppend: effectiveSystemPromptAppend } : {}),
          ...(eagerMcpServers.length > 0 ? { eagerMcpServers } : {}),
        }
      : undefined
    let session
    let proc
    let replaying = false
    let replayedConfigOptions
    let earlyConfigOptions
    let earlyCommandsUpdate
    try {
      proc = await AcpProcess.start({
        runtime,
        config,
        cwd,
        signal,
        ...(envOverrides ? { envOverrides } : {}),
        onUpdate: params => {
          if (replaying) {
            if (params?.sessionId === sessionId
              && params.update?.sessionUpdate === 'config_option_update'
              && Array.isArray(params.update.configOptions)) {
              replayedConfigOptions = params.update.configOptions
            }
            return
          }
          if (!session) {
            if (params?.update?.sessionUpdate === 'available_commands_update') earlyCommandsUpdate = params
            if (params?.update?.sessionUpdate === 'config_option_update' && Array.isArray(params.update.configOptions)) {
              earlyConfigOptions = params.update.configOptions
            }
          }
          session?.handleUpdate(params)
        },
        onPermission: (params, rpcSignal) =>
          session ? session.onPermission(params, rpcSignal) : CANCELLED_PERMISSION,
        ...(allowElicitation
          ? {
              onElicitation: (params, rpcSignal) =>
                session ? session.onElicitation(params, rpcSignal) : { action: 'cancel' },
            }
          : {}),
        onExit: exitInfo => {
          if (session) {
            const err = new Error('Antigravity disconnected')
            const tail = proc?.stderrTail ?? ''
            if (tail) err.stderrTail = tail
            const info = exitInfo ?? proc?.exitInfo
            if (info?.exitCode !== undefined && info.exitCode !== null) err.exitCode = info.exitCode
            if (typeof info?.signal === 'string' && info.signal) err.exitSignal = info.signal
            session.handleDisconnect(err)
            onDisconnect?.(session)
          }
          void Promise.allSettled(activeBridges.map(bridge => bridge.close()))
        },
      })
      const mcpServers = activeBridges.map(bridge => bridge.mcpServer)
      let response
      if (forkFromSessionId) {
        if (!proc.supportsSessionFork) {
          throw new AntigravityError('ACP_FORK_UNSUPPORTED', 'This Antigravity CLI version does not advertise ACP session/fork.')
        }
        const forked = await proc.forkSession(forkFromSessionId, cwd, mcpServers, signal, additionalDirectories, sessionOptions)
        if (!forked || typeof forked !== 'object' || typeof forked.sessionId !== 'string' || !forked.sessionId) {
          throw new AntigravityError('ACP_FORK_FAILED', 'Antigravity session/fork did not return a new session id.')
        }
        response = forked
      } else if (sessionId) {
        try {
          const resumed = await proc.resumeSession(sessionId, cwd, mcpServers, signal, additionalDirectories, sessionOptions)
          response = {
            ...(resumed && typeof resumed === 'object' ? resumed : {}),
            sessionId: resumed?.sessionId ?? sessionId,
          }
        } catch (resumeError) {
          if (!isAuthRequired(resumeError) && proc.supportsLoadSession && !signal?.aborted) {
            replaying = true
            try {
              const loaded = await proc.loadSession(sessionId, cwd, mcpServers, signal, additionalDirectories, sessionOptions)
              const configOptions = Array.isArray(loaded?.configOptions) && loaded.configOptions.length > 0
                ? loaded.configOptions
                : replayedConfigOptions
              response = {
                ...(loaded && typeof loaded === 'object' ? loaded : {}),
                sessionId: loaded?.sessionId ?? sessionId,
                ...(configOptions ? { configOptions } : {}),
              }
            } finally {
              replaying = false
            }
          } else {
            throw resumeError
          }
        }
      } else {
        response = await proc.newSession(cwd, mcpServers, signal, additionalDirectories, sessionOptions)
      }
      if (Array.isArray(earlyConfigOptions) && earlyConfigOptions.length > 0) {
        const responseHasModels = Array.isArray(response?.configOptions)
          && optionValues(response.configOptions.find(option => option.id === 'model')).length > 0
        const earlyHasModels = optionValues(earlyConfigOptions.find(option => option.id === 'model')).length > 0
        if (!responseHasModels && (earlyHasModels || !Array.isArray(response?.configOptions) || response.configOptions.length === 0)) {
          response = {
            ...(response && typeof response === 'object' ? response : {}),
            configOptions: earlyConfigOptions,
          }
        }
      }
      session = new NativeAcpSession({
        runtime,
        config,
        ctx,
        agent,
        approval,
        session: response,
        process: proc,
        cwd,
        additionalDirectories,
        bridges: activeBridges,
        onContextWindow,
        onStatusUpdate,
        onToolActivity,
        onToolDetail,
        onCommandsSnapshot,
        onPlanSnapshot,
        onPermissionDecision,
        onModeChange,
        onSessionTitle,
        onNotice,
        onOrchestratorTurn,
        agyHome,
        isLocal,
        orchestratorPolicy,
        estimateMessage,
        logger,
        firstActivityTimeoutMs,
        stallTimeoutMs,
        cancelWaitMs,
        closeSessionTimeoutMs,
        now,
      })
      if (earlyCommandsUpdate) session.handleUpdate(earlyCommandsUpdate)
      return session
    } catch (error) {
      await Promise.allSettled([
        proc?.forceTerminate?.() ?? proc?.dispose?.(),
        ...activeBridges.map(bridge => bridge.close()),
      ])
      throw error
    }
  }

  handleDisconnect(error = new Error('Antigravity disconnected')) {
    this.disconnected ??= error
    this.#resolveCatalogWaiters(false)
    this.#wakeTurn?.()
  }

  handleUpdate(params) {
    if (params.sessionId !== this.sessionId) return
    if (params.update?.sessionUpdate === 'config_option_update' && Array.isArray(params.update.configOptions)) {
      this.configOptions = params.update.configOptions
      const modeOption = this.configOptions.find(option => option.id === 'mode')
      if (modeOption) {
        if (Array.isArray(modeOption.options)) this.availableModes = modeOption.options
        if (typeof modeOption.currentValue === 'string' && modeOption.currentValue) {
          this.currentModeId = modeOption.currentValue
        }
      }
      if (this.hasModelCatalog()) this.#resolveCatalogWaiters(true)
    }
    if (params.update?.sessionUpdate === 'available_commands_update') this.#observeCommands(params.update)
    if (this.replaying) return
    if (params.update?.sessionUpdate === 'current_mode_update') {
      const prevMode = this.currentModeId
      const nextMode = params.update.currentModeId
      if (typeof nextMode === 'string' && nextMode && nextMode !== prevMode) {
        this.currentModeId = nextMode
        this.onStatusUpdate?.({ agyMode: nextMode })
        try {
          this.onModeChange?.({ prevMode, modeId: nextMode })
        } catch {
          // Mode sync callback errors must never disrupt streaming.
        }
      }
    }
    if (params.update?.sessionUpdate === 'session_info_update' && typeof params.update.title === 'string') {
      const title = params.update.title.trim()
      if (title && title !== this.lastSessionTitle) {
        this.lastSessionTitle = title
        try {
          this.onSessionTitle?.(title)
        } catch {
          // Title sync errors must never disrupt streaming.
        }
      }
    }
    if (params.update?.sessionUpdate === 'compaction_update') {
      const status = params.update.status
      if (status === 'in_progress') {
        this.compactingInProgress = true
        this.onStatusUpdate?.({ phase: 'compacting', activeTool: null })
      } else if (status === 'completed') {
        this.compactingInProgress = false
        this.onStatusUpdate?.({ phase: this.inTurn ? 'running' : 'idle', compacted: true })
      } else if (status === 'failed' || status === 'cancelled') {
        this.compactingInProgress = false
        this.onStatusUpdate?.({ phase: this.inTurn ? 'running' : 'idle' })
      }
    }
    if (params.update?.sessionUpdate === 'notice' && typeof params.update.title === 'string' && params.update.title.trim()) {
      const notice = {
        severity: String(params.update.severity || 'info'),
        title: params.update.title.trim().slice(0, 200),
        description: typeof params.update.description === 'string' ? params.update.description.trim().slice(0, 400) : '',
        at: this.now(),
      }
      this.onStatusUpdate?.({ lastNotice: notice })
      try {
        this.onNotice?.(notice)
      } catch {
        // Notice callback errors must never disrupt streaming.
      }
    }
    if (params.update?.sessionUpdate === 'plan' || params.update?.sessionUpdate === 'plan_update' || params.update?.sessionUpdate === 'plan_removed') this.#observePlan(params.update)
    this.activeUpdate?.(params)
  }

  onElicitation(request, rpcSignal) {
    const update = this.activeUpdate
    return evaluateElicitationRequest({
      request,
      rpcSignal,
      sessionId: this.sessionId,
      hasActiveTurn: Boolean(update),
      isCurrentTurn: () => this.activeUpdate === update,
      promptSignal: this.promptSignal,
      ctx: this.ctx,
      agent: this.agent,
      onActivity: () => {
        this.receivedAnyActivity = true
        this.lastActivityAt = this.now()
      },
      onPendingChange: delta => {
        if (delta > 0) this.pendingElicitations += 1
        else this.pendingElicitations = Math.max(0, this.pendingElicitations - 1)
        this.lastActivityAt = this.now()
      },
    })
  }

  onPermission(request, rpcSignal) {
    const update = this.activeUpdate
    return evaluatePermissionRequest({
      request,
      rpcSignal,
      sessionId: this.sessionId,
      hasActiveTurn: Boolean(update),
      isCurrentTurn: () => this.activeUpdate === update,
      promptSignal: this.promptSignal,
      ctx: this.ctx,
      agent: this.agent,
      approval: this.approval,
      onPermissionDecision: this.onPermissionDecision,
      onActivity: () => {
        this.receivedAnyActivity = true
        this.hasSideEffects = true
        this.lastActivityAt = this.now()
      },
      onDenied: () => {
        this.permissionDenied = true
      },
      onPendingChange: delta => {
        if (delta > 0) {
          this.pendingPermissions += 1
        } else {
          this.pendingPermissions = Math.max(0, this.pendingPermissions - 1)
          this.lastActivityAt = this.now()
        }
      },
    })
  }

  /**
   * Two-step in-place model & effort switching:
   * 1. Switch `model` first and refresh `this.configOptions` from the ACP response.
   * 2. Align `thought_level` against the new model's actual supported levels,
   *    gracefully degrading (e.g. `xhigh -> high`) or skipping when absent (Orchestrator).
   */
  async applySelection(model, effort, modeId) {
    if (model) {
      const option = this.configOptions.find(candidate => candidate.id === 'model')
      const values = optionValues(option)
      if (values.length === 0) {
        const suffix = formatAcpDiagnosticSuffix({
          stderrTail: this.process?.stderrTail ?? '',
          exitCode: this.process?.exitInfo?.exitCode,
          exitSignal: this.process?.exitInfo?.signal,
        })
        const error = new AntigravityError(
          'ACP_MODEL_UNAVAILABLE',
          `Antigravity started without a model catalog (cold start or upstream timeout). Retry in a moment.${suffix}`,
        )
        error.incompleteCatalog = true
        error.zeroActivity = true
        throw error
      }
      if (!values.includes(model)) {
        const suffix = formatAcpDiagnosticSuffix({
          stderrTail: this.process?.stderrTail ?? '',
          exitCode: this.process?.exitInfo?.exitCode,
          exitSignal: this.process?.exitInfo?.signal,
        })
        const error = new AntigravityError('ACP_MODEL_UNAVAILABLE', `Antigravity model is unavailable: ${model}${suffix}`)
        error.zeroActivity = false
        throw error
      }
      if (option.currentValue !== model) {
        const result = await this.process.setConfigOption(this.sessionId, option.id, model)
        if (Array.isArray(result?.configOptions)) {
          this.configOptions = result.configOptions
        } else {
          option.currentValue = model
        }
      }
      this.orchestratorTracker.configureSession({
        agyHome: this.agyHome,
        agySessionId: this.sessionId,
        isLocal: this.isLocal,
        policy: this.config?.orchestratorSubagentPolicy,
      })
      const modelSync = this.orchestratorTracker.setModel(this.currentModel ?? model)
      if (modelSync.changed) {
        this.onStatusUpdate?.({
          orchestrator: modelSync.active ? this.orchestratorTracker.getStatusSnapshot() : null,
        })
      }
    }
    if (effort) {
      const thinkingOption = this.configOptions.find(candidate => candidate.category === 'thought_level')
      const effectiveEffort = resolveTargetEffort(thinkingOption, effort)
      if (thinkingOption && effectiveEffort && thinkingOption.currentValue !== effectiveEffort) {
        if (effectiveEffort !== effort) {
          this.logger?.info?.(`antigravity-acp: adjusted thought_level ${effort} -> ${effectiveEffort} for model ${model ?? this.currentModel}`)
        }
        const result = await this.process.setConfigOption(this.sessionId, thinkingOption.id, effectiveEffort)
        if (Array.isArray(result?.configOptions)) {
          this.configOptions = result.configOptions
        } else {
          thinkingOption.currentValue = effectiveEffort
        }
      }
    }
    if (typeof modeId === 'string' && modeId && modeId !== this.currentModeId) {
      const validModes = Array.isArray(this.availableModes) ? this.availableModes : []
      const supported = validModes.some(entry =>
        (typeof entry === 'string' ? entry : (entry?.id ?? entry?.value)) === modeId)
      if (supported) {
        let applied = false
        if (typeof this.process.setMode === 'function') {
          try {
            await this.process.setMode(this.sessionId, modeId)
            applied = true
          } catch (error) {
            const modeOption = this.configOptions.find(candidate => candidate.id === 'mode')
            if (modeOption && typeof this.process.setConfigOption === 'function') {
              try {
                await this.process.setConfigOption(this.sessionId, modeOption.id, modeId)
                applied = true
              } catch (fallbackError) {
                this.logger?.warn?.(`antigravity-acp: failed to switch ACP mode to ${modeId}: ${String(fallbackError)}`)
              }
            } else {
              this.logger?.warn?.(`antigravity-acp: failed to switch ACP mode to ${modeId}: ${String(error)}`)
            }
          }
        } else if (typeof this.process.setConfigOption === 'function') {
          const modeOption = this.configOptions.find(candidate => candidate.id === 'mode')
          if (modeOption) {
            try {
              await this.process.setConfigOption(this.sessionId, modeOption.id, modeId)
              applied = true
            } catch (error) {
              this.logger?.warn?.(`antigravity-acp: failed to switch ACP mode to ${modeId}: ${String(error)}`)
            }
          }
        }
        if (applied) {
          this.currentModeId = modeId
          this.onStatusUpdate?.({ agyMode: modeId })
        }
      }
    }
  }

  #startTurnWatchdog(
    turnController,
    {
      firstActivityTimeoutMs = this.firstActivityTimeoutMs,
      stallTimeoutMs = this.stallTimeoutMs,
      hasActiveTools,
    } = {},
  ) {
    const startAt = this.now()
    this.receivedAnyActivity = false
    this.hasSideEffects = false
    this.lastActivityAt = startAt
    let firstActivityDeadline = startAt + firstActivityTimeoutMs
    let lastTick = startAt
    let watchdogError

    const minTimeout = Math.min(firstActivityTimeoutMs, stallTimeoutMs)
    const intervalMs = Number.isFinite(minTimeout) && minTimeout > 0
      ? Math.min(1000, Math.max(20, Math.floor(minTimeout / 4)))
      : 1000

    const timer = setInterval(() => {
      if (watchdogError) return
      const cur = this.now()
      const paused = this.pendingPermissions > 0 || this.pendingElicitations > 0 || this.bridges.some(bridge => (bridge.activeCallCount ?? 0) > 0)
      const extendedActive = Boolean(hasActiveTools?.() || this.compactingInProgress)
      const effectiveStallMs = extendedActive
        ? Math.max(stallTimeoutMs, Math.min(DEFAULT_TOOL_STALL_TIMEOUT_MS, stallTimeoutMs * 5))
        : stallTimeoutMs
      if (paused) {
        firstActivityDeadline += Math.max(0, cur - lastTick)
        this.lastActivityAt = cur
      } else if (!this.receivedAnyActivity && cur >= firstActivityDeadline) {
        const stderrTail = this.process?.stderrTail ?? ''
        const suffix = formatAcpDiagnosticSuffix({
          stderrTail,
          exitCode: this.process?.exitInfo?.exitCode,
          exitSignal: this.process?.exitInfo?.signal,
        })
        const seconds = Math.max(1, Math.round(firstActivityTimeoutMs / 1000))
        watchdogError = new AntigravityError(
          'ACP_STALL_TIMEOUT',
          `Antigravity did not respond within ${seconds}s. The stalled process was terminated cleanly; you can retry.${suffix}`,
        )
        watchdogError.zeroActivity = !this.hasSideEffects
        watchdogError.stderrTail = stderrTail
        turnController.abort(watchdogError)
      } else if (this.receivedAnyActivity && cur - this.lastActivityAt >= effectiveStallMs) {
        const stderrTail = this.process?.stderrTail ?? ''
        const suffix = formatAcpDiagnosticSuffix({
          stderrTail,
          exitCode: this.process?.exitInfo?.exitCode,
          exitSignal: this.process?.exitInfo?.signal,
        })
        const seconds = Math.max(1, Math.round(effectiveStallMs / 1000))
        watchdogError = new AntigravityError(
          'ACP_STALL_TIMEOUT',
          `Antigravity stalled during generation (${seconds}s without activity). The stalled process was terminated cleanly; you can retry.${suffix}`,
        )
        watchdogError.zeroActivity = false
        watchdogError.stderrTail = stderrTail
        turnController.abort(watchdogError)
      }
      lastTick = cur
    }, intervalMs)
    timer.unref?.()

    return {
      get error() { return watchdogError },
      stop: () => clearInterval(timer),
    }
  }

  #enrichError(error) {
    if (error && typeof error === 'object') {
      try {
        if (error.zeroActivity === undefined) {
          error.zeroActivity = !this.receivedAnyActivity && !this.hasSideEffects
        }
        if (!error.stderrTail) {
          error.stderrTail = this.process?.stderrTail ?? ''
        }
      } catch {
        // Ignore frozen or non-extensible error objects.
      }
    }
    return error
  }

  async #finishTurnCleanup({ proc, pending, done, signal, watchdogError }) {
    if (!proc || (done && !signal?.aborted && !watchdogError && !this.disconnected)) return
    let settled = done
    if (!this.disconnected) {
      await proc.cancel(this.sessionId).catch(error => { this.disconnected ??= error })
      if (!settled) {
        const sentinel = Symbol('cancel-timeout')
        let cancelTimer
        const winner = await Promise.race([
          pending.then(() => 'settled', () => 'settled'),
          new Promise(resolve => {
            cancelTimer = setTimeout(() => resolve(sentinel), this.cancelWaitMs)
            cancelTimer.unref?.()
          }),
        ])
        clearTimeout(cancelTimer)
        settled = winner !== sentinel
      }
    }
    if (!settled || watchdogError || this.disconnected) {
      await this.forceClose()
    }
  }

  #openTurnContext({
    phase,
    signal,
    abortMessage,
    firstActivityTimeoutMs = this.firstActivityTimeoutMs,
    stallTimeoutMs = this.stallTimeoutMs,
    includeBridges = false,
    resetPlan = false,
    isDone,
    onUpdate,
  }) {
    if (!this.process) throw new Error('Antigravity process is unavailable')
    if (this.activeUpdate) throw new Error('Antigravity prompt is already running')
    const turnController = new AbortController()
    const effectiveSignal = signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal
    if (effectiveSignal.aborted) {
      throw new AntigravityError('ABORTED', abortMessage)
    }
    const endBridgePrompts = includeBridges
      ? this.bridges
          .map(bridge => bridge.beginPrompt?.(effectiveSignal))
          .filter(fn => typeof fn === 'function')
      : []
    const activity = new ToolActivityTracker({ now: this.now })
    const watchdog = this.#startTurnWatchdog(turnController, {
      firstActivityTimeoutMs,
      stallTimeoutMs,
      hasActiveTools: () => activity.hasActiveTools(),
    })
    let wake
    const wakeUp = () => { wake?.() }
    this.#wakeTurn = wakeUp
    effectiveSignal.addEventListener('abort', wakeUp, { once: true })
    this.promptSignal = effectiveSignal
    this.permissionDenied = false
    if (resetPlan) this.activePlanId = undefined
    this.compactingInProgress = false
    this.inTurn = true
    this.onStatusUpdate?.({
      phase,
      activeTool: null,
      startedAt: this.now(),
      lastErrorCode: null,
    })
    this.activeUpdate = params => {
      if (params.sessionId !== this.sessionId || isDone()) return
      if (!params.update || typeof params.update.sessionUpdate !== 'string') return
      onUpdate(params.update, activity)
    }
    return {
      effectiveSignal,
      activity,
      watchdog,
      endBridgePrompts,
      wakeUp,
      abort: reason => turnController.abort(reason),
      waitWake: async () => {
        await new Promise(resolve => { wake = resolve })
        wake = undefined
      },
    }
  }

  async #closeTurnContext(turn, { pending, done, signal, watchdogError = turn.watchdog.error }) {
    turn.watchdog.stop()
    turn.effectiveSignal.removeEventListener('abort', turn.wakeUp)
    if (this.#wakeTurn === turn.wakeUp) this.#wakeTurn = undefined
    this.inTurn = false
    this.compactingInProgress = false
    this.activeUpdate = undefined
    this.promptSignal = undefined
    this.onStatusUpdate?.({
      phase: 'idle',
      activeTool: null,
      startedAt: null,
    })
    for (const snapshot of turn.activity.finishTurn()) this.#reportToolActivity(snapshot)
    for (const detail of turn.activity.finishTurnDetails()) this.#reportToolDetail(detail)
    for (const end of turn.endBridgePrompts) end()
    await this.#finishTurnCleanup({
      proc: this.process,
      pending,
      done,
      signal,
      watchdogError,
    })
  }

  async *prompt(input, signal, { onFirstActivity, onTurnSummary, steerSignal, onSteered } = {}) {
    if (steerSignal?.aborted) {
      try {
        onSteered?.({ beforePrompt: true, settled: true, hadActivity: false })
      } catch {
        // Caller hook must not fail clean steering handoff.
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const mapper = new EventMapper({
      onProcessUpdate: event => {
        if (event?.type === 'tool') {
          this.onStatusUpdate?.({ activeTool: event.activeTool ?? null })
        }
      },
    })
    const queue = []
    let done = false
    let stop = ''
    let resultUsage
    let failure
    let firstActivityFired = false
    let steered = false
    let cancelRequested = false
    let steerCancelTimedOut = false
    let steerCancelTimer
    let forceCloseNeeded = false
    let provisionalInBandFailure
    let inBandAbortError
    const orchestratorTurnActive = this.orchestratorTracker.beginTurn({
      model: this.currentModel,
      policy: this.config?.orchestratorSubagentPolicy,
    })
    const turn = this.#openTurnContext({
      phase: 'running',
      signal,
      abortMessage: 'Antigravity generation was interrupted.',
      includeBridges: true,
      resetPlan: true,
      isDone: () => done,
      onUpdate: (update, activity) => {
        this.lastActivityAt = this.now()
        this.#observeUsageUpdate(update)
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
          const notice = detectAgyInBandNotice(update.content.text)
          if (notice?.kind === 'transient_ignore') {
            turn.wakeUp()
            return
          }
          if (notice?.kind === 'failure') {
            provisionalInBandFailure = notice
            if (notice.abortImmediately && !this.hasSideEffects) {
              inBandAbortError = new AntigravityError(notice.code, notice.message)
              inBandAbortError.zeroActivity = !firstActivityFired && !this.hasSideEffects
              inBandAbortError.retryable = notice.retryable === true
              if (notice.forceRestart === true) inBandAbortError.forceRestart = true
              turn.abort(inBandAbortError)
            } else {
              turn.wakeUp()
            }
            return
          }
          provisionalInBandFailure = undefined
        }
        if (isSubstantiveTurnUpdate(update)) {
          this.receivedAnyActivity = true
          if (!firstActivityFired) {
            firstActivityFired = true
            try {
              onFirstActivity?.()
            } catch {
              // Keep streaming resilient even if caller hook fails synchronously.
            }
          }
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          this.hasSideEffects = true
        }
        queue.push(...mapper.update(update))
        const activitySnapshot = activity.observe(update, {
          contentIndex: mapper.contentIndex,
          contextUsed: this.lastUsage?.used,
        })
        if (activitySnapshot) this.#reportToolActivity(activitySnapshot)
        const orchObs = this.orchestratorTracker.observeToolUpdate(update)
        if (orchObs.changed) {
          this.onStatusUpdate?.({ orchestrator: this.orchestratorTracker.getStatusSnapshot() })
          void this.orchestratorTracker.refreshTranscript({ force: orchObs.phaseChanged }).then(res => {
            if (res?.changed && this.inTurn) {
              this.onStatusUpdate?.({ orchestrator: this.orchestratorTracker.getStatusSnapshot() })
            }
          }).catch(() => {})
        } else if (this.orchestratorTracker.active) {
          void this.orchestratorTracker.refreshTranscript({ force: false }).then(res => {
            if (res?.changed && this.inTurn) {
              this.onStatusUpdate?.({ orchestrator: this.orchestratorTracker.getStatusSnapshot() })
            }
          }).catch(() => {})
        }
        for (const detail of activity.drainDetails()) this.#reportToolDetail(detail)
        turn.wakeUp()
      },
    })
    if (orchestratorTurnActive) {
      let warmupTimer
      await Promise.race([
        this.orchestratorTracker.refreshTranscript({ force: true }).catch(() => {}),
        new Promise(resolve => {
          warmupTimer = setTimeout(resolve, 200)
          warmupTimer.unref?.()
        }),
      ])
      clearTimeout(warmupTimer)
      this.orchestratorTracker.captureTurnBaseline()
      this.onStatusUpdate?.({ orchestrator: this.orchestratorTracker.getStatusSnapshot() })
    }
    const requestSteerCancel = () => {
      if (cancelRequested || done || this.disconnected || !this.process) return
      cancelRequested = true
      void this.process.cancel(this.sessionId).catch(error => { this.disconnected ??= error })
      steerCancelTimer = setTimeout(() => {
        steerCancelTimedOut = true
        turn.wakeUp()
      }, this.cancelWaitMs)
      steerCancelTimer.unref?.()
    }
    const onSteerAbort = () => {
      steered = true
      requestSteerCancel()
      turn.wakeUp()
    }
    if (steerSignal) {
      steerSignal.addEventListener('abort', onSteerAbort, { once: true })
      if (steerSignal.aborted) onSteerAbort()
    }
    // Do not race the RPC promise against effectiveSignal here: the generator
    // loop reacts to effectiveSignal immediately, while `pending` must track
    // whether the agy server itself genuinely settled after `session/cancel`.
    const pending = this.process.prompt(this.sessionId, input).then(
      result => {
        stop = result.stopReason
        resultUsage = result.usage
        done = true
        turn.wakeUp()
      },
      error => {
        failure = error
        done = true
        turn.wakeUp()
      },
    )
    try {
      while (!done || queue.length) {
        while (queue.length) {
          if (turn.effectiveSignal.aborted) {
            throw inBandAbortError ?? turn.watchdog.error ?? new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
          }
          if (steered) {
            queue.length = 0
            break
          }
          yield queue.shift()
        }
        if (inBandAbortError) throw inBandAbortError
        if (turn.watchdog.error) throw turn.watchdog.error
        if (turn.effectiveSignal.aborted) {
          throw new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
        }
        if (this.disconnected) break
        if (steered) {
          requestSteerCancel()
          if (done || steerCancelTimedOut) break
          await turn.waitWake()
          continue
        }
        if (!done) await turn.waitWake()
      }
      if (inBandAbortError) throw inBandAbortError
      if (turn.watchdog.error) throw turn.watchdog.error
      if (turn.effectiveSignal.aborted) {
        throw new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
      }
      if (this.disconnected && !steered) throw this.disconnected
      if (steered) {
        if (steerCancelTimer !== undefined) {
          clearTimeout(steerCancelTimer)
          steerCancelTimer = undefined
        }
        if (!done) forceCloseNeeded = true
        try {
          onSteered?.({
            beforePrompt: false,
            settled: done,
            hadActivity: firstActivityFired || this.hasSideEffects,
          })
        } catch {
          // Caller hook must not fail clean steering handoff.
        }
        for (const chunk of mapper.end()) {
          yield chunk
        }
        const summary = mapper.buildLastSummary()
        if (summary) {
          try {
            onTurnSummary?.(summary)
          } catch {
            // Summary persistence is best-effort.
          }
        }
        if (done && resultUsage) {
          const billedUsage = normalizeAcpUsage(resultUsage)
          if (billedUsage) {
            yield { type: 'usage', usage: billedUsage }
            const contextUsage = scaleUsageToContextWindow(billedUsage, this.lastUsage?.used)
            if (contextUsage) yield { type: 'usage', usage: contextUsage }
          }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (failure) throw failure
      await pending
      for (const chunk of mapper.end()) {
        yield chunk
      }
      const summary = mapper.buildLastSummary()
      if (summary) {
        try {
          onTurnSummary?.(summary)
        } catch {
          // Summary persistence is best-effort.
        }
      }
      let reason = finishReason(stop)
      if (stop === 'end_turn' && provisionalInBandFailure) {
        if (provisionalInBandFailure.forceRestart) forceCloseNeeded = true
        if (!firstActivityFired && !this.hasSideEffects) {
          const err = new AntigravityError(provisionalInBandFailure.code, provisionalInBandFailure.message)
          err.zeroActivity = true
          err.retryable = provisionalInBandFailure.retryable === true
          if (provisionalInBandFailure.forceRestart === true) err.forceRestart = true
          throw err
        }
        reason = {
          kind: 'error',
          failure: {
            code: provisionalInBandFailure.code,
            message: provisionalInBandFailure.message,
          },
        }
      } else if (!mapper.hasText && this.permissionDenied && (stop === 'end_turn' || stop === 'cancelled')) {
        reason = {
          kind: 'error',
          failure: {
            code: 'ACP_PERMISSION_DENIED',
            message: 'DSH denied an Antigravity tool request and agy ended without a reply. Under the current DSH /permission preset (such as read-only or approval policy "never"), that tool request was rejected; switch the session preset with /permission (e.g. workspace-write or danger-full-access) and retry.',
          },
        }
      } else if (!mapper.hasText && stop === 'end_turn') {
        reason = { kind: 'error', failure: { code: 'ACP_EMPTY_RESPONSE', message: 'Antigravity returned an empty response.' } }
      }
      if (reason.kind !== 'error') {
        if (this.orchestratorTracker.active) {
          let flushTimer
          await Promise.race([
            this.orchestratorTracker.refreshTranscript({ force: true }).catch(() => {}),
            new Promise(resolve => {
              flushTimer = setTimeout(resolve, 300)
              flushTimer.unref?.()
            }),
          ])
          clearTimeout(flushTimer)
          this.onStatusUpdate?.({ orchestrator: this.orchestratorTracker.getStatusSnapshot() })
          const turnRecord = this.orchestratorTracker.buildTurnRecord()
          if (turnRecord && typeof this.onOrchestratorTurn === 'function') {
            try {
              this.onOrchestratorTurn(turnRecord)
            } catch (error) {
              this.logger?.warn?.(`antigravity-acp: orchestrator turn observer failed: ${String(error)}`)
            }
          }
        }
        const billedUsage = normalizeAcpUsage(resultUsage)
        if (billedUsage) {
          yield { type: 'usage', usage: billedUsage }
          const contextUsage = scaleUsageToContextWindow(billedUsage, this.lastUsage?.used)
          if (contextUsage) yield { type: 'usage', usage: contextUsage }
        }
      }
      yield { type: 'finish', reason }
    } catch (error) {
      throw this.#enrichError(error)
    } finally {
      if (steerCancelTimer !== undefined) {
        clearTimeout(steerCancelTimer)
        steerCancelTimer = undefined
      }
      steerSignal?.removeEventListener('abort', onSteerAbort)
      await this.#closeTurnContext(turn, {
        pending,
        done: done || forceCloseNeeded,
        signal,
        watchdogError: inBandAbortError ?? turn.watchdog.error,
      })
      if (forceCloseNeeded) await this.forceClose()
    }
  }

  async compact(signal, focus = '') {
    const trimmedFocus = typeof focus === 'string' ? focus.trim() : ''
    const compactPrompt = trimmedFocus ? `/compact ${trimmedFocus}` : '/compact'
    const before = this.lastUsage ? { ...this.lastUsage } : undefined
    let done = false
    let compactResult
    let compactFailure
    let afterUsed
    let afterSize
    let text = ''
    const turn = this.#openTurnContext({
      phase: 'compacting',
      signal,
      abortMessage: 'Antigravity compaction cancelled.',
      firstActivityTimeoutMs: Math.max(this.firstActivityTimeoutMs, this.stallTimeoutMs),
      stallTimeoutMs: this.stallTimeoutMs,
      isDone: () => done,
      onUpdate: (update, activity) => {
        this.receivedAnyActivity = true
        this.lastActivityAt = this.now()
        const observed = this.#observeUsageUpdate(update, { emitStatus: false })
        const activitySnapshot = activity.observe(update)
        if (activitySnapshot) this.#reportToolActivity(activitySnapshot)
        for (const detail of activity.drainDetails()) this.#reportToolDetail(detail)
        if (observed?.used !== undefined) afterUsed = observed.used
        if (observed?.size !== undefined) afterSize = observed.size
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          text += update.content.text ?? ''
        }
      },
    })
    const pending = this.process.prompt(this.sessionId, compactPrompt).then(
      result => {
        compactResult = result
        done = true
        turn.wakeUp()
      },
      error => {
        compactFailure = error
        done = true
        turn.wakeUp()
      },
    )
    try {
      while (!done) {
        if (turn.watchdog.error) throw turn.watchdog.error
        if (turn.effectiveSignal.aborted) {
          throw new AntigravityError('ABORTED', 'Antigravity compaction cancelled.')
        }
        if (this.disconnected) throw this.disconnected
        await turn.waitWake()
      }
      if (turn.watchdog.error) throw turn.watchdog.error
      if (compactFailure) throw compactFailure
      const result = compactResult
      const size = afterSize ?? this.lastUsage?.size
      const reduced = before?.used !== undefined && afterUsed !== undefined && afterUsed < before.used
      if (reduced) {
        this.lastUsage = { used: afterUsed, size }
        this.onStatusUpdate?.({
          contextUsed: afterUsed,
          ...(size !== undefined ? { contextSize: size } : {}),
          compacted: false,
        })
      } else {
        this.lastUsage = size !== undefined ? { used: undefined, size } : undefined
        this.onStatusUpdate?.({
          contextUsed: null,
          ...(size !== undefined ? { contextSize: size } : {}),
          compacted: true,
        })
      }
      return {
        stopReason: result.stopReason,
        before,
        after: { used: reduced ? afterUsed : undefined, size },
        usage: normalizeAcpUsage(result.usage),
        text: text.trim(),
      }
    } catch (error) {
      throw this.#enrichError(error)
    } finally {
      await this.#closeTurnContext(turn, { pending, done, signal })
    }
  }

  async close() {
    this.#resolveCatalogWaiters(false)
    const proc = this.process
    this.process = undefined
    if (proc && !this.disconnected && this.sessionId && proc.supportsSessionClose && typeof proc.closeSession === 'function') {
      const timeoutMs = Number.isFinite(this.closeSessionTimeoutMs) && this.closeSessionTimeoutMs > 0
        ? this.closeSessionTimeoutMs
        : DEFAULT_CLOSE_SESSION_TIMEOUT_MS
      await proc.closeSession(this.sessionId, AbortSignal.timeout(timeoutMs)).catch(() => {})
    }
    await Promise.allSettled([proc?.dispose?.(), ...this.bridges.map(bridge => bridge.close())])
  }

  async forceClose() {
    this.#resolveCatalogWaiters(false)
    const proc = this.process
    this.process = undefined
    await Promise.allSettled([
      proc?.forceTerminate?.() ?? proc?.dispose?.(),
      ...this.bridges.map(bridge => bridge.close()),
    ])
  }
}
