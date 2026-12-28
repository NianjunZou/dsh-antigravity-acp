import { LlmError } from '@deepseek-ai/dsh-llm'
import { isSubagentSession } from './model-utils.js'
import { PROVIDER } from './usage-projection.js'

const FAMILY_ANTIGRAVITY = 'antigravity'
const FAMILY_DSH = 'dsh'
const LEGACY_ANTIGRAVITY_PROVIDERS = new Set([
  'acp-antigravity-acp',
  'antigravity-native',
  'antigravity',
])

export function isLegacyAntigravityProvider(provider) {
  if (typeof provider !== 'string' || !provider || provider === PROVIDER) return false
  if (LEGACY_ANTIGRAVITY_PROVIDERS.has(provider)) return true
  return /^acp-.*antigravity/i.test(provider)
}

function familyOf(provider) {
  return provider === PROVIDER || isLegacyAntigravityProvider(provider)
    ? FAMILY_ANTIGRAVITY
    : FAMILY_DSH
}

function selectionOf(data) {
  if (!data?.provider || !data?.model) return undefined
  return {
    provider: data.provider,
    model: data.model,
    ...(data.reasoningEffort === undefined ? {} : { reasoningEffort: data.reasoningEffort }),
  }
}

function selectionFromHeader(header) {
  const config = header?.config
  if (!config?.provider || !config?.model) return undefined
  return selectionOf(config)
}

/**
 * Thin `agent/pre-step`-only model-family lock.
 *
 * - Family anchors come only from committed facts: binding snapshot or
 *   `requestHeader()`; pending model/selection never anchors a family.
 * - On mismatch, restores only the single session's `agent.model.select(lastValid)`
 *   (never mutates global `agentDefaultModel`) and throws a visible `LlmError`.
 */
export class ModelFamilyGuard {
  constructor(ctx, store) {
    this.ctx = ctx
    this.store = store
    this.active = false
    this.disposers = []
  }

  install() {
    if (this.active) return
    this.active = true
    const offPreStep = this.ctx.on('agent/pre-step', (payload, next) => this.#onPreStep(payload, next))
    this.disposers.push(offPreStep)
    this.ctx.effect?.(() => () => this.dispose(), 'antigravity-acp: model family guard')
  }

  dispose() {
    if (!this.active) return
    this.active = false
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose?.()
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to detach the model family guard listener: ${String(error)}`)
      }
    }
  }

  #hasBinding(sessionId) {
    if (!sessionId || !this.store) return false
    try {
      if (typeof this.store.hasSnapshot === 'function') return this.store.hasSnapshot(sessionId)
      if (typeof this.store.has === 'function') return Boolean(this.store.has(sessionId))
      return Boolean(this.store.get?.(sessionId))
    } catch {
      return false
    }
  }

  #snapshotBinding(sessionId) {
    try {
      if (typeof this.store?.snapshotBinding === 'function') return this.store.snapshotBinding(sessionId)
      if (typeof this.store?.get === 'function') return this.store.get(sessionId)
    } catch {
      // Closed store: no binding.
    }
    return undefined
  }

  /** Family anchored by committed facts only (binding snapshot, else the last request header). */
  #anchor(session) {
    if (!session) return undefined
    if (this.#hasBinding(session.id)) return FAMILY_ANTIGRAVITY
    const selection = selectionFromHeader(session.requestHeader?.())
    if (selection) return familyOf(selection.provider)
    return undefined
  }

  /** Most recent committed selection in the anchored family. */
  async #resolveLastValid(agent, anchor) {
    const session = agent.session
    let events = []
    try {
      if (typeof session?.readEvents === 'function') events = await session.readEvents()
    } catch {
      events = []
    }
    if (Array.isArray(events)) {
      let legacyFallback
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type !== 'model/selection') continue
        const selection = selectionOf(event.data)
        if (!selection || familyOf(selection.provider) !== anchor) continue
        if (anchor === FAMILY_ANTIGRAVITY && selection.provider !== PROVIDER) {
          legacyFallback ??= selection
          continue
        }
        return selection
      }
      if (legacyFallback) {
        const binding = this.#snapshotBinding(session?.id)
        if (binding?.lastAgyModel) {
          return {
            provider: PROVIDER,
            model: binding.lastAgyModel,
            ...(binding.lastReasoningEffort === undefined ? {} : { reasoningEffort: binding.lastReasoningEffort }),
          }
        }
        return legacyFallback
      }
    }
    const headerSelection = selectionFromHeader(session?.requestHeader?.())
    if (headerSelection && familyOf(headerSelection.provider) === anchor) return headerSelection

    if (anchor === FAMILY_ANTIGRAVITY) {
      const binding = this.#snapshotBinding(session?.id)
      if (binding?.lastAgyModel) {
        return {
          provider: PROVIDER,
          model: binding.lastAgyModel,
          ...(binding.lastReasoningEffort === undefined ? {} : { reasoningEffort: binding.lastReasoningEffort }),
        }
      }
    }
    const options = selectionOf(agent.options)
    if (options && familyOf(options.provider) === anchor) return options
    return undefined
  }

  #onPreStep(payload, next) {
    if (!this.active) return next()
    try {
      const agent = payload?.agent
      const modelSelection = payload?.modelSelection
      if (!agent || !modelSelection?.provider) return next()
      const anchor = this.#anchor(agent.session)
      if (!anchor || familyOf(modelSelection.provider) === anchor) return next()
      return this.#blockPreStep(agent, anchor, modelSelection)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: model family guard pre-step failed: ${String(error)}`)
      return next()
    }
  }

  #discardRejectedClaim(agent) {
    const inbox = agent?.inbox
    if (!inbox || typeof inbox.clear !== 'function') return
    try {
      const remainingStep = Array.isArray(inbox.nextStep) ? [...inbox.nextStep] : []
      const remainingTurn = Array.isArray(inbox.nextTurn) ? [...inbox.nextTurn] : []
      inbox.clear()
      for (const msg of remainingStep) inbox.append?.('next-step', msg)
      for (const msg of remainingTurn) inbox.append?.('next-turn', msg)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to discard rejected pre-step claim: ${String(error)}`)
    }
  }

  async #blockPreStep(agent, anchor, modelSelection) {
    const lastValid = await this.#resolveLastValid(agent, anchor)
    if (lastValid) {
      try {
        agent.model.select(lastValid)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to restore the model in pre-step: ${String(error)}`)
      }
    }
    this.#discardRejectedClaim(agent)
    const familyLabel = anchor === FAMILY_ANTIGRAVITY ? 'Antigravity ACP' : 'DSH-native models'
    const subagent = isSubagentSession(agent, this.ctx)
    if (subagent) {
      throw new LlmError(
        lastValid
          ? `This subagent Session is bound to ${familyLabel}; restored ${lastValid.provider}/${lastValid.model} and cancelled this blocked message. Delegate a new subagent with the target model instead of switching model families mid-session.`
          : `This subagent Session is bound to ${familyLabel}; the selected model ${modelSelection?.provider}/${modelSelection?.model} is not allowed here.`,
        'ACP_MODEL_FAMILY_LOCKED',
      )
    }
    throw new LlmError(
      lastValid
        ? `This Session is bound to ${familyLabel}; restored ${lastValid.provider}/${lastValid.model} and cancelled this blocked message. Use a subagent or start a new Session to switch model families.`
        : `This Session is bound to ${familyLabel}; the selected model ${modelSelection?.provider}/${modelSelection?.model} is not allowed here. Start a new Session to switch model families.`,
      'ACP_MODEL_FAMILY_LOCKED',
    )
  }
}
