import { AcpProcess } from './acp-process.js'
import { resolveTargetEffort } from './catalog.js'
import {
  DEFAULT_CANCEL_WAIT_MS,
  DEFAULT_CLOSE_SESSION_TIMEOUT_MS,
  DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
} from './config.js'
import { AntigravityError, isAuthRequired } from './errors.js'
import { EventMapper, finishReason } from './event-mapper.js'
import { ToolActivityTracker } from './tool-activity.js'
import { commandsSnapshot, planSnapshot } from './acp-snapshots.js'
import {
  normalizeAcpUsage,
  optionValues,
} from './model-utils.js'

const cancelledPermission = { outcome: { outcome: 'cancelled' } }
const INTERACTION_PLACEHOLDER_RE = /interaction_[0-9a-f]{8}/i
const SUBSTANTIVE_TURN_UPDATES = new Set([
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
])

export function isSubstantiveTurnUpdate(update) {
  return Boolean(update && typeof update.sessionUpdate === 'string' && SUBSTANTIVE_TURN_UPDATES.has(update.sessionUpdate))
}

export function isInteractionPlaceholder(request) {
  const tc = request?.toolCall
  if (!tc) return false
  return INTERACTION_PLACEHOLDER_RE.test(String(tc.name ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(tc.title ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(tc.toolCallId ?? ''))
}

export function buildPermissionReason(toolCall) {
  const title = typeof toolCall?.title === 'string' ? toolCall.title.trim() : ''
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : undefined
  const detail = raw
    ? [raw.command, raw.cmd, raw.path, raw.filePath, raw.file, raw.query, raw.pattern, raw.url]
      .find(value => typeof value === 'string' && value.trim().length > 0)
      ?.trim()
    : undefined
  if (title && detail && !title.includes(detail)) {
    return `${title}: ${detail}`
  }
  return title || detail || 'Antigravity tool request'
}

/** One persistent agy session bound to a native DSH Session. */
export class NativeAcpSession {
  #wakeTurn

  constructor({
    runtime, config, ctx, agent, approval, session, process, cwd, additionalDirectories = [],
    bridges = [], onContextWindow, onStatusUpdate, onToolActivity, onCommandsSnapshot, onPlanSnapshot, onPermissionDecision, estimateMessage, logger,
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
    this.promptCapabilities = process.promptCapabilities
    this.process = process
    this.bridges = bridges.filter(Boolean)
    this.onContextWindow = onContextWindow
    this.onStatusUpdate = onStatusUpdate
    this.onToolActivity = onToolActivity
    this.onCommandsSnapshot = onCommandsSnapshot
    this.onPlanSnapshot = onPlanSnapshot
    this.onPermissionDecision = onPermissionDecision
    this.lastCommandsKey = ''
    this.lastPlanKey = ''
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
    this.lastUsage = undefined
    this.disconnected = undefined
    this.activeUpdate = undefined
    this.staleAfterSleep = false
    this.replaying = false
    this.pendingPermissions = 0
    this.receivedAnyActivity = false
    this.hasSideEffects = false
    this.lastActivityAt = 0
  }

  get currentModel() {
    return this.configOptions.find(option => option.id === 'model')?.currentValue
  }

  #reportToolActivity(snapshot) {
    if (typeof this.onToolActivity !== 'function') return
    try {
      this.onToolActivity(snapshot)
    } catch (error) {
      this.logger?.warn?.(`antigravity-acp: tool activity observer failed: ${String(error)}`)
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
    if (size !== undefined) this.onContextWindow?.(this.currentModel, size, this.inTurn ? this.agent : undefined)
    if (used !== undefined || size !== undefined) {
      if (emitStatus) {
        this.lastUsage = {
          used: used ?? this.lastUsage?.used,
          size: size ?? this.lastUsage?.size,
        }
        this.onStatusUpdate?.({
          ...(this.lastUsage.used !== undefined ? { contextUsed: this.lastUsage.used } : {}),
          ...(this.lastUsage.size !== undefined ? { contextSize: this.lastUsage.size } : {}),
          compacted: false,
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
    runtime, config, ctx, agent, approval, cwd, additionalDirectories = [], sessionId, forkFromSessionId, envOverrides,
    bridges = [], onDisconnect, onContextWindow, onStatusUpdate, onToolActivity, onCommandsSnapshot, onPlanSnapshot, onPermissionDecision, estimateMessage, logger,
    firstActivityTimeoutMs, stallTimeoutMs, cancelWaitMs, closeSessionTimeoutMs, now, signal,
  }) {
    const activeBridges = bridges.filter(Boolean)
    let session
    let proc
    let replaying = false
    let replayedConfigOptions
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
          if (!session && params?.update?.sessionUpdate === 'available_commands_update') earlyCommandsUpdate = params
          session?.handleUpdate(params)
        },
        onPermission: (params, rpcSignal) =>
          session ? session.onPermission(params, rpcSignal) : cancelledPermission,
        onExit: () => {
          if (session) {
            const err = new Error('Antigravity disconnected')
            const tail = proc?.stderrTail ?? ''
            if (tail) err.stderrTail = tail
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
        const forked = await proc.forkSession(forkFromSessionId, cwd, mcpServers, signal, additionalDirectories)
        if (!forked || typeof forked !== 'object' || typeof forked.sessionId !== 'string' || !forked.sessionId) {
          throw new AntigravityError('ACP_FORK_FAILED', 'Antigravity session/fork did not return a new session id.')
        }
        response = forked
      } else if (sessionId) {
        try {
          const resumed = await proc.resumeSession(sessionId, cwd, mcpServers, signal, additionalDirectories)
          response = {
            ...(resumed && typeof resumed === 'object' ? resumed : {}),
            sessionId: resumed?.sessionId ?? sessionId,
          }
        } catch (resumeError) {
          if (!isAuthRequired(resumeError) && proc.supportsLoadSession && !signal?.aborted) {
            replaying = true
            try {
              const loaded = await proc.loadSession(sessionId, cwd, mcpServers, signal, additionalDirectories)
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
        response = await proc.newSession(cwd, mcpServers, signal, additionalDirectories)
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
        onCommandsSnapshot,
        onPlanSnapshot,
        onPermissionDecision,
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
    this.#wakeTurn?.()
  }

  handleUpdate(params) {
    if (params.sessionId !== this.sessionId) return
    if (params.update?.sessionUpdate === 'config_option_update' && Array.isArray(params.update.configOptions)) {
      this.configOptions = params.update.configOptions
    }
    if (params.update?.sessionUpdate === 'available_commands_update') this.#observeCommands(params.update)
    if (this.replaying) return
    if (params.update?.sessionUpdate === 'plan' || params.update?.sessionUpdate === 'plan_update' || params.update?.sessionUpdate === 'plan_removed') this.#observePlan(params.update)
    this.activeUpdate?.(params)
  }

  async onPermission(request, rpcSignal) {
    const update = this.activeUpdate
    const signal = this.promptSignal
    const combinedSignal = AbortSignal.any([signal, rpcSignal].filter(Boolean))
    if (!update || request?.sessionId !== this.sessionId || combinedSignal.aborted) {
      return cancelledPermission
    }
    if (isInteractionPlaceholder(request)) {
      return cancelledPermission
    }

    const preset = this.ctx?.get?.('permissionPresets')?.current?.(this.agent?.session)
    const policy = this.approval?.overrideOf?.(this.agent?.session) ?? this.approval?.config?.policy ?? 'ask'
    const offeredKinds = [...new Set((Array.isArray(request.options) ? request.options : []).map(option => option?.kind).filter(Boolean))]
    const respond = (kind, reason) => {
      let option = kind && request.options?.find(candidate => candidate.kind === kind)
      let selectedKind = option?.kind
      // Under the explicit danger-full-access preset the user already granted
      // full access; if agy only offers a persistent allow, that is the only
      // allow option available. Never map to allow_always for ordinary /permission asks.
      if (!option && kind === 'allow_once' && preset === 'danger-full-access') {
        option = request.options?.find(candidate => candidate.kind === 'allow_always')
        selectedKind = option?.kind
      }
      try {
        this.onPermissionDecision?.({
          v: 1,
          toolName: String(request.toolCall?.title ?? request.toolCall?.kind ?? 'antigravity').slice(0, 120),
          toolKind: String(request.toolCall?.kind ?? '').slice(0, 40) || null,
          offeredKinds,
          selected: selectedKind ?? 'cancelled',
          reason,
          preset: preset ?? null,
          policy,
        })
      } catch {
        // Audit logging is best-effort and must never change the permission decision.
      }
      return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelledPermission
    }

    this.receivedAnyActivity = true
    this.hasSideEffects = true
    this.lastActivityAt = this.now()

    if (preset === 'danger-full-access') {
      return respond('allow_once', 'preset-danger-full-access')
    }

    if (preset === 'read-only') {
      const kind = String(request.toolCall?.kind ?? '').trim().toLowerCase()
      if (kind === 'read' || kind === 'search') {
        return respond('allow_once', 'preset-read-only-allowed')
      }
      this.permissionDenied = true
      return respond('reject_once', 'preset-read-only-denied')
    }

    if (policy === 'never') {
      this.permissionDenied = true
      return respond('reject_once', 'policy-never')
    }

    this.pendingPermissions += 1
    try {
      const outcome = await this.approval?.request({
        agent: this.agent,
        toolName: request.toolCall?.kind || 'antigravity',
        callId: request.toolCall?.toolCallId,
        reason: buildPermissionReason(request.toolCall),
        signal: combinedSignal,
      })
      if (this.activeUpdate !== update || combinedSignal.aborted) return respond(undefined, 'cancelled-stale')
      if (outcome === 'allowed-once') return respond('allow_once', 'approved-once')
      this.permissionDenied = true
      return respond('reject_once', 'denied')
    } catch {
      return respond(undefined, 'cancelled-error')
    } finally {
      this.pendingPermissions = Math.max(0, this.pendingPermissions - 1)
      this.lastActivityAt = this.now()
    }
  }

  /**
   * Two-step in-place model & effort switching:
   * 1. Switch `model` first and refresh `this.configOptions` from the ACP response.
   * 2. Align `thought_level` against the new model's actual supported levels,
   *    gracefully degrading (e.g. `xhigh -> high`) or skipping when absent (Orchestrator).
   */
  async applySelection(model, effort) {
    if (model) {
      const option = this.configOptions.find(candidate => candidate.id === 'model')
      if (!option || !optionValues(option).includes(model)) {
        const error = new AntigravityError('ACP_MODEL_UNAVAILABLE', `Antigravity model is unavailable: ${model}`)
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
  }

  #startTurnWatchdog(
    turnController,
    {
      firstActivityTimeoutMs = this.firstActivityTimeoutMs,
      stallTimeoutMs = this.stallTimeoutMs,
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
      const paused = this.pendingPermissions > 0 || this.bridges.some(bridge => (bridge.activeCallCount ?? 0) > 0)
      if (paused) {
        firstActivityDeadline += Math.max(0, cur - lastTick)
        this.lastActivityAt = cur
      } else if (!this.receivedAnyActivity && cur >= firstActivityDeadline) {
        watchdogError = new AntigravityError(
          'ACP_STALL_TIMEOUT',
          'Antigravity did not respond in time. The stalled process was terminated cleanly; you can retry.',
        )
        watchdogError.zeroActivity = !this.hasSideEffects
        watchdogError.stderrTail = this.process?.stderrTail ?? ''
        turnController.abort(watchdogError)
      } else if (this.receivedAnyActivity && cur - this.lastActivityAt >= stallTimeoutMs) {
        watchdogError = new AntigravityError(
          'ACP_STALL_TIMEOUT',
          'Antigravity stalled during generation. The stalled process was terminated cleanly; you can retry.',
        )
        watchdogError.zeroActivity = false
        watchdogError.stderrTail = this.process?.stderrTail ?? ''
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

  async *prompt(input, signal, { onFirstActivity, onTurnSummary } = {}) {
    if (!this.process) throw new Error('Antigravity process is unavailable')
    if (this.activeUpdate) throw new Error('Antigravity prompt is already running')
    const turnController = new AbortController()
    const effectiveSignal = signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal
    if (effectiveSignal.aborted) {
      throw new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
    }
    const endBridgePrompts = this.bridges
      .map(bridge => bridge.beginPrompt?.(effectiveSignal))
      .filter(fn => typeof fn === 'function')
    const mapper = new EventMapper({
      onProcessUpdate: event => {
        if (event?.type === 'tool') {
          this.onStatusUpdate?.({ activeTool: event.activeTool ?? null })
        }
      },
    })
    const activity = new ToolActivityTracker({ now: this.now })
    const queue = []
    let wake
    let done = false
    let stop = ''
    let resultUsage
    let failure
    let firstActivityFired = false
    const watchdog = this.#startTurnWatchdog(turnController)
    const wakeUp = () => { wake?.() }
    this.#wakeTurn = wakeUp
    effectiveSignal.addEventListener('abort', wakeUp, { once: true })
    this.promptSignal = effectiveSignal
    this.permissionDenied = false
    this.activePlanId = undefined
    this.inTurn = true
    this.onStatusUpdate?.({
      phase: 'running',
      activeTool: null,
      startedAt: this.now(),
      lastErrorCode: null,
    })
    this.activeUpdate = params => {
      if (params.sessionId !== this.sessionId || done) return
      if (!params.update || typeof params.update.sessionUpdate !== 'string') return
      this.lastActivityAt = this.now()
      this.#observeUsageUpdate(params.update)
      const substantive = isSubstantiveTurnUpdate(params.update)
      if (substantive) {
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
      if (params.update.sessionUpdate === 'tool_call' || params.update.sessionUpdate === 'tool_call_update') {
        this.hasSideEffects = true
      }
      const activitySnapshot = activity.observe(params.update)
      if (activitySnapshot) this.#reportToolActivity(activitySnapshot)
      queue.push(...mapper.update(params.update))
      wake?.()
    }
    // Do not race the RPC promise against effectiveSignal here: the generator
    // loop reacts to effectiveSignal immediately, while `pending` must track
    // whether the agy server itself genuinely settled after `session/cancel`.
    const pending = this.process.prompt(this.sessionId, input).then(
      result => {
        stop = result.stopReason
        resultUsage = result.usage
        done = true
        wake?.()
      },
      error => {
        failure = error
        done = true
        wake?.()
      },
    )
    try {
      while (!done || queue.length) {
        while (queue.length) {
          if (effectiveSignal.aborted) {
            throw watchdog.error ?? new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
          }
          yield queue.shift()
        }
        if (watchdog.error) throw watchdog.error
        if (effectiveSignal.aborted) {
          throw new AntigravityError('ABORTED', 'Antigravity generation was interrupted.')
        }
        if (this.disconnected) throw this.disconnected
        if (!done) {
          await new Promise(resolve => { wake = resolve })
          wake = undefined
        }
      }
      if (watchdog.error) throw watchdog.error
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
      if (!mapper.hasText && this.permissionDenied && (stop === 'end_turn' || stop === 'cancelled')) {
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
        const billedUsage = normalizeAcpUsage(resultUsage)
        if (billedUsage) yield { type: 'usage', usage: billedUsage }
      }
      yield { type: 'finish', reason }
    } catch (error) {
      throw this.#enrichError(error)
    } finally {
      watchdog.stop()
      effectiveSignal.removeEventListener('abort', wakeUp)
      if (this.#wakeTurn === wakeUp) this.#wakeTurn = undefined
      this.inTurn = false
      this.activeUpdate = undefined
      this.promptSignal = undefined
      this.onStatusUpdate?.({
        phase: 'idle',
        activeTool: null,
        startedAt: null,
      })
      for (const snapshot of activity.finishTurn()) this.#reportToolActivity(snapshot)
      for (const end of endBridgePrompts) end()
      await this.#finishTurnCleanup({
        proc: this.process,
        pending,
        done,
        signal,
        watchdogError: watchdog.error,
      })
    }
  }

  async compact(signal, focus = '') {
    if (!this.process) throw new Error('Antigravity process is unavailable')
    if (this.activeUpdate) throw new Error('Antigravity prompt is already running')
    const trimmedFocus = typeof focus === 'string' ? focus.trim() : ''
    const compactPrompt = trimmedFocus ? `/compact ${trimmedFocus}` : '/compact'
    const turnController = new AbortController()
    const effectiveSignal = signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal
    if (effectiveSignal.aborted) {
      throw new AntigravityError('ABORTED', 'Antigravity compaction cancelled.')
    }
    const activity = new ToolActivityTracker({ now: this.now })
    const before = this.lastUsage ? { ...this.lastUsage } : undefined
    let done = false
    let compactResult
    let compactFailure
    let afterUsed
    let afterSize
    let text = ''
    let wake
    const watchdog = this.#startTurnWatchdog(turnController, {
      firstActivityTimeoutMs: Math.max(this.firstActivityTimeoutMs, this.stallTimeoutMs),
      stallTimeoutMs: this.stallTimeoutMs,
    })
    const wakeUp = () => { wake?.() }
    this.#wakeTurn = wakeUp
    effectiveSignal.addEventListener('abort', wakeUp, { once: true })
    this.promptSignal = effectiveSignal
    this.permissionDenied = false
    this.inTurn = true
    this.onStatusUpdate?.({
      phase: 'compacting',
      activeTool: null,
      startedAt: this.now(),
      lastErrorCode: null,
    })
    this.activeUpdate = params => {
      if (params.sessionId !== this.sessionId || done) return
      if (!params.update || typeof params.update.sessionUpdate !== 'string') return
      this.receivedAnyActivity = true
      this.lastActivityAt = this.now()
      const observed = this.#observeUsageUpdate(params.update, { emitStatus: false })
      const activitySnapshot = activity.observe(params.update)
      if (activitySnapshot) this.#reportToolActivity(activitySnapshot)
      if (observed?.used !== undefined) afterUsed = observed.used
      if (observed?.size !== undefined) afterSize = observed.size
      if (params.update?.sessionUpdate === 'agent_message_chunk' && params.update.content?.type === 'text') {
        text += params.update.content.text ?? ''
      }
    }
    const pending = this.process.prompt(this.sessionId, compactPrompt).then(
      result => {
        compactResult = result
        done = true
        wake?.()
      },
      error => {
        compactFailure = error
        done = true
        wake?.()
      },
    )
    try {
      while (!done) {
        if (watchdog.error) throw watchdog.error
        if (effectiveSignal.aborted) {
          throw new AntigravityError('ABORTED', 'Antigravity compaction cancelled.')
        }
        if (this.disconnected) throw this.disconnected
        await new Promise(resolve => { wake = resolve })
        wake = undefined
      }
      if (watchdog.error) throw watchdog.error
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
      watchdog.stop()
      effectiveSignal.removeEventListener('abort', wakeUp)
      if (this.#wakeTurn === wakeUp) this.#wakeTurn = undefined
      this.inTurn = false
      this.activeUpdate = undefined
      this.promptSignal = undefined
      this.onStatusUpdate?.({
        phase: 'idle',
        activeTool: null,
        startedAt: null,
      })
      for (const snapshot of activity.finishTurn()) this.#reportToolActivity(snapshot)
      await this.#finishTurnCleanup({
        proc: this.process,
        pending,
        done,
        signal,
        watchdogError: watchdog.error,
      })
    }
  }

  async close() {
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
    const proc = this.process
    this.process = undefined
    await Promise.allSettled([
      proc?.forceTerminate?.() ?? proc?.dispose?.(),
      ...this.bridges.map(bridge => bridge.close()),
    ])
  }
}
