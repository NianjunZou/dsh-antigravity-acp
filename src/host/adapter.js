import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { RequestError } from '@agentclientprotocol/sdk'
import { buildCatalogFromSession } from './catalog.js'
import {
  CONFIG_KEYS,
  configValueEqual,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_PROMPT_BYTES,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'
import { openDshToolBridge } from './dsh-tool-bridge.js'
import { AntigravityError } from './errors.js'
import {
  buildPromptBlocks,
  hasActiveImages,
  isAgentMessage,
  isHumanMessage,
  MAX_SINGLE_IMAGE_BYTES,
  messageSignature,
  pendingUserMessages,
  utilityPrompt,
} from './model-utils.js'
import { NativeAcpSession } from './native-session.js'
import { openSubagentBridge } from './subagent-bridge.js'
import { PROVIDER } from './usage-projection.js'

export { PROVIDER }

const DEFAULT_SESSION_IDLE_TTL_MS = 15 * 60 * 1000
const SUBAGENT_SESSION_IDLE_TTL_MS = 3 * 60 * 1000
const DEFAULT_MAX_CACHED_SESSIONS = 6

const RESTART_CONFIG_KEYS = ['sandbox', 'autoApproveTools', 'stripHostProxyEnv']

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
  if (afterUsed !== undefined && size !== undefined) {
    if (beforeUsed !== undefined && beforeUsed > 0) {
      return `Compacted Antigravity context (${formatTokenCount(beforeUsed)} → ${formatTokenCount(afterUsed)} / ${formatTokenCount(size)}).`
    }
    return `Compacted Antigravity context (${formatTokenCount(afterUsed)} / ${formatTokenCount(size)}).`
  }
  if (afterUsed !== undefined) {
    return `Compacted Antigravity context (${formatTokenCount(afterUsed)} tokens).`
  }
  return 'Compacted Antigravity conversation history.'
}

function classify(error) {
  if (error instanceof LlmError) return error
  if (error instanceof AntigravityError) return failure(error.message, error.code)
  if (error instanceof RequestError) {
    if (error.code === -32000) {
      return failure('Sign in with the official agy outside DSH, then retry. This plugin never starts authentication.', 'ACP_AUTH_REQUIRED')
    }
    return failure(`Antigravity rejected the ACP request (${error.code}).`, 'ACP_RPC_ERROR')
  }
  return failure('Antigravity disconnected. Reopen the Session and check the agy history before retrying.', 'ACP_DISCONNECTED')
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

function isSubagentSession(agent, ctx) {
  try {
    const header = agent?.session?.header
    if (header?.origin === 'subagent') return true
    if (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0) return true
  } catch {
    // Fall through to the subagent service lookup.
  }
  return isSubagentAgent(ctx, agent)
}

function isSubagentAgent(ctx, agent) {
  try {
    const subagents = ctx.get?.('subagents')
    if (!subagents || typeof subagents.rootOf !== 'function' || !agent) return false
    return subagents.rootOf(agent) !== agent
  } catch {
    return false
  }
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
    this.catalog = undefined
    this.discovery = undefined
    this.preferFreshDiscovery = false
    this.configGeneration = 0
    this.lastConfig = snapshotConfig(config)
    this.sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS
    this.subagentIdleTtlMs = options.subagentIdleTtlMs ?? SUBAGENT_SESSION_IDLE_TTL_MS
    this.maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS
    this.onModelsUpdated = options.onModelsUpdated
    this.disposed = false
    this.tasks = new Set()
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
      this.discovery = undefined
      this.preferFreshDiscovery = false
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
    if (this.preferFreshDiscovery) return undefined
    for (const session of this.sessions.values()) {
      if (!session?.process || session.disconnected) continue
      if (session.config?.sandbox !== config.sandbox
        || session.config?.autoApproveTools !== config.autoApproveTools
        || session.config?.stripHostProxyEnv !== config.stripHostProxyEnv) continue
      if (Array.isArray(session.configOptions) && session.configOptions.some(option => option.id === 'model')) {
        return session
      }
    }
    return undefined
  }

  async discover(config = snapshotConfig(this.config)) {
    this.assertDeployment(config)
    if (this.catalog) return this.catalog
    const generation = this.configGeneration
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const catalog = buildCatalogFromSession(liveSession)
      if (generation === this.configGeneration) this.catalog = catalog
      return catalog
    }
    this.discovery ??= (async () => {
      const session = await NativeAcpSession.start({
        runtime: this.ctx.subprocess,
        config,
        agent: undefined,
        approval: undefined,
        cwd: process.cwd(),
        logger: this.ctx.logger,
      })
      try {
        return buildCatalogFromSession(session)
      } finally {
        await session.close()
      }
    })()
    const discovery = this.discovery
    try {
      const catalog = await discovery
      if (generation === this.configGeneration && this.discovery === discovery) {
        this.catalog = catalog
        this.preferFreshDiscovery = false
      }
      return catalog
    } catch (error) {
      if (this.discovery === discovery) this.discovery = undefined
      throw classify(error)
    }
  }

  async listModels(provider) {
    const { models, supportsImage } = await this.discover()
    const inputModalities = this.inputModalitiesFor(supportsImage)
    return models.map(model => ({ ...model, provider, inputModalities }))
  }

  async resolveModel(provider, model) {
    const config = snapshotConfig(this.config)
    const { models, defaultReasoning, supportsImage } = await this.discover(config)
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
      model: resolved,
      stream: options => this.streamWithConfig(options, config, generation),
    }
  }

  async *utility(options, config, generation) {
    this.assertGeneration(generation)
    if (options.purpose === 'session-title') {
      throw failure('DSH handles session titles directly for Antigravity ACP sessions.', 'ACP_TITLE_DISABLED')
    }
    const session = await NativeAcpSession.start({
      runtime: this.ctx.subprocess,
      config,
      agent: undefined,
      approval: undefined,
      cwd: process.cwd(),
      onContextWindow: (model, size) => this.recordContextWindow(model, size),
      logger: this.ctx.logger,
    })
    try {
      this.assertGeneration(generation)
      await session.applySelection(options.model, options.reasoningEffort)
      this.assertGeneration(generation)
      const prompt = utilityPrompt(options)
      if (Buffer.byteLength(prompt, 'utf8') > DEFAULT_MAX_PROMPT_BYTES) {
        throw failure('The Antigravity utility request is too large. Shorten the conversation or utility input.', 'ACP_PROMPT_TOO_LARGE')
      }
      yield* session.prompt(prompt, options.signal)
    } finally {
      await session.close()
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
    if (options.purpose === 'compaction') {
      throw failure('DSH compaction is not supported for an Antigravity-bound Session. Use /compact instead.', 'ACP_UNSUPPORTED_PURPOSE')
    }
    if (options.purpose !== undefined || options.sessionId === undefined) {
      yield* this.utility(options, config, generation)
      return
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
    if (!binding && !canStartAntigravitySession({ subagentSession, messages: options.messages, userMessages })) {
      throw failure('An existing DSH Session cannot switch to Antigravity ACP. Start a new Session or delegate via a subagent instead.', 'ACP_MODEL_FAMILY_LOCKED')
    }
    if (binding && binding.cwd !== cwd) {
      throw failure('The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.', 'ACP_WORKSPACE_CHANGED')
    }
    const previousCount = binding?.forwardedUserCount ?? 0
    if (userMessages.length < previousCount) {
      throw failure('Editing, forking, regeneration and DSH compaction are disabled for Antigravity-bound Sessions.', 'ACP_HISTORY_DIVERGED')
    }
    if (previousCount > 0 && messageSignature(userMessages[previousCount - 1]) !== binding.lastUserSignature) {
      throw failure('The DSH history no longer matches the agy history. Start a new Antigravity Session instead.', 'ACP_HISTORY_DIVERGED')
    }
    const pending = pendingUserMessages(options.messages, previousCount, isPromptMessage)
    const pendingHumanMessages = pending.filter(isPromptMessage)
    if (!pending.length) {
      throw failure('This message was already sent to Antigravity. Retry is disabled to prevent duplicate tool execution.', 'ACP_DUPLICATE_PROMPT')
    }
    if (!pendingHumanMessages.length) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.activePrompts.set(sessionId, (this.activePrompts.get(sessionId) ?? 0) + 1)
    this.clearIdleTimer(sessionId)
    try {
      session = await this.acquireSession({ sessionId, agent, cwd, binding, config, generation })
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
      try {
        await session.applySelection(options.model, options.reasoningEffort)
        this.assertGeneration(generation)
        binding = {
          agySessionId: session.sessionId,
          cwd,
          forwardedUserCount: previousCount + pendingHumanMessages.length,
          lastUserSignature: messageSignature(pendingHumanMessages.at(-1)),
          ...(options.model ? { lastAgyModel: options.model } : {}),
        }
        await this.store.put(sessionId, binding)
        this.assertGeneration(generation)
        yield* session.prompt(promptBlocks, options.signal)
      } catch (error) {
        throw classify(error)
      }
    } finally {
      this.releaseSessionPrompt(sessionId, session)
    }
    } finally {
      endTask()
    }
  }

  async #openBridges({ agent }) {
    const bridges = []
    if (!isLocalDeployment(this.ctx)) return bridges
    let toolBridge
    try {
      toolBridge = await openDshToolBridge({ ctx: this.ctx, agent })
      if (toolBridge) bridges.push(toolBridge)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: curated DSH tool bridge unavailable: ${String(error)}`)
    }

    const alreadyHasSubagentRoutes = Boolean(toolBridge?.hasTool('delegate_with_choice'))
    if (!alreadyHasSubagentRoutes) {
      try {
        const subagentBridge = await openSubagentBridge({ ctx: this.ctx, agent })
        if (subagentBridge) bridges.push(subagentBridge)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: built-in subagent bridge unavailable: ${String(error)}`)
      }
    }
    return bridges
  }

  async acquireSession({ sessionId, agent, cwd, binding, config, generation }) {
    let session = this.sessions.get(sessionId)
    if (!session?.process || session.disconnected) {
      if (session) {
        this.sessions.delete(sessionId)
        this.sessionMeta.delete(sessionId)
        await session.close()
      }
      const bridges = await this.#openBridges({ agent, config })
      try {
        session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          agent,
          approval: this.ctx.get?.('approval'),
          cwd,
          sessionId: binding?.agySessionId,
          bridges,
          onContextWindow: (model, size, activeAgent) => this.recordContextWindow(model, size, activeAgent),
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
        await Promise.allSettled([session?.close(), ...bridges.map(bridge => bridge.close())])
        throw classify(error)
      }
      this.sessionMeta.set(sessionId, { isSubagent: isSubagentAgent(this.ctx, agent) })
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
    if (typeof rawInput === 'string' && rawInput.trim().length > 0) {
      return { kind: 'error', text: 'Usage: /compact (no arguments)' }
    }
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
        session = await this.acquireSession({ sessionId, agent, cwd, binding, config, generation })
        const selection = agent.model?.current?.()
        if (selection?.provider === PROVIDER && selection.model) {
          await session.applySelection(selection.model, selection.reasoningEffort)
          this.assertGeneration(generation)
        }
        const result = await session.compact(operationSignal)
        if (operationSignal?.aborted || result.stopReason === 'cancelled') {
          return { kind: 'error', text: 'Antigravity compaction cancelled.' }
        }
        if (result.stopReason !== 'end_turn') {
          return { kind: 'error', text: `Antigravity compaction ended without completing (${result.stopReason}).` }
        }
        return { kind: 'success', text: formatCompactSummary(result) }
      } catch (error) {
        if (operationSignal?.aborted) return { kind: 'error', text: 'Antigravity compaction cancelled.' }
        const classified = classify(error)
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
    for (const sessionId of this.idleTimers.keys()) this.clearIdleTimer(sessionId)
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.sessionMeta.clear()
    await Promise.allSettled([
      ...sessions.map(session => session.close()),
      ...this.retiring,
    ])
    this.retiring.clear()
    for (let round = 0; round < 3 && this.tasks.size > 0; round += 1) {
      await Promise.allSettled([...this.tasks])
    }
  }
}
