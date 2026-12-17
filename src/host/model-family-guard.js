import { LlmError } from '@deepseek-ai/dsh-llm'
import { announceNotice } from './notice.js'
import { PROVIDER } from './usage-projection.js'

const FAMILY_ANTIGRAVITY = 'antigravity'
const FAMILY_DSH = 'dsh'

function familyOf(provider) {
  return provider === PROVIDER ? FAMILY_ANTIGRAVITY : FAMILY_DSH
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

function sameRoute(left, right) {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model)
}

/**
 * Model-family lock, rebuilt as a stateless plugin-level guard.
 *
 * - host-level `ctx.on('session/event')` only schedules a recovery microtask
 *   (session append cannot reenter while session/event is being published);
 * - host-level `ctx.on('agent/pre-step')` is the last-resort fallback that
 *   restores the selection and throws a visible LlmError;
 * - family anchors come only from committed facts: binding snapshot or
 *   `requestHeader()`; pending model/selection never anchors a family.
 */
export class ModelFamilyGuard {
  constructor(ctx, store, options = {}) {
    this.ctx = ctx
    this.store = store
    this.active = false
    this.disposers = []
    this.announce = options.announce ?? ((session, text) => announceNotice(session, text, this.ctx.logger))
  }

  install() {
    if (this.active) return
    this.active = true

    const offSession = this.ctx.on('session/event', (session, event) => {
      try {
        this.#onSessionEvent(session, event)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: model family guard session listener failed: ${String(error)}`)
      }
    })
    const offPreStep = this.ctx.on('agent/pre-step', (payload, next) => this.#onPreStep(payload, next))
    this.disposers.push(offSession, offPreStep)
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

  #onSessionEvent(session, event) {
    if (!this.active || !session || event?.type !== 'model/selection') return
    const agent = this.ctx.agents?.get?.(session.id)
    if (!agent) return
    const anchor = this.#anchor(agent.session ?? session)
    if (!anchor) return
    const trigger = selectionOf(event.data)
    if (!trigger) return
    if (familyOf(trigger.provider) === anchor) return
    queueMicrotask(() => { void this.#recover(agent, session.id, trigger) })
  }

  async #recover(agent, sessionId, trigger) {
    try {
      if (!this.active) return
      if (this.ctx.agents?.get?.(sessionId) !== agent) return
      if (!sameRoute(agent.model?.current?.(), trigger)) return
      const anchor = this.#anchor(agent.session)
      if (!anchor || familyOf(trigger.provider) === anchor) return

      const lastValid = await this.#resolveLastValid(agent, anchor)
      if (!this.active) return
      if (this.ctx.agents?.get?.(sessionId) !== agent) return
      if (!sameRoute(agent.model?.current?.(), trigger)) return

      if (!lastValid) {
        await this.#announce(agent.session, 'Antigravity ACP could not restore a valid model for this Session. Choose a model in the current family manually, or start a new Session.')
        return
      }
      agent.model.select(lastValid)
      try {
        await this.ctx.agentDefaultModel?.saveSelection?.(lastValid)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to restore the default model: ${String(error)}`)
      }
      await this.#announce(agent.session, this.#restoredText(lastValid))
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: model family guard recovery failed: ${String(error)}`)
    }
  }

  #restoredText(selection) {
    return `This Session is bound to ${familyOf(selection.provider) === FAMILY_ANTIGRAVITY ? 'Antigravity ACP' : 'DSH-native models'}. Restored ${selection.provider}/${selection.model}. Use a subagent or start a new Session to switch model families.`
  }

  async #announce(session, text) {
    try {
      await this.announce(session, text)
    } catch (error) {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to announce the model family notice: ${String(error)}`)
    }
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
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type !== 'model/selection') continue
        const selection = selectionOf(event.data)
        if (selection && familyOf(selection.provider) === anchor) return selection
      }
    }
    const headerSelection = selectionFromHeader(session?.requestHeader?.())
    if (headerSelection && familyOf(headerSelection.provider) === anchor) return headerSelection

    if (anchor === FAMILY_ANTIGRAVITY) {
      const binding = this.#snapshotBinding(session?.id)
      if (binding?.lastAgyModel) return { provider: PROVIDER, model: binding.lastAgyModel }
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

  async #blockPreStep(agent, anchor, modelSelection) {
    const lastValid = await this.#resolveLastValid(agent, anchor)
    if (lastValid) {
      try {
        agent.model.select(lastValid)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to restore the model in pre-step: ${String(error)}`)
      }
      void this.ctx.agentDefaultModel?.saveSelection?.(lastValid)?.catch?.(error => {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to restore the default model: ${String(error)}`)
      })
    }
    throw new LlmError(
      lastValid
        ? `This Session is bound to ${anchor === FAMILY_ANTIGRAVITY ? 'Antigravity ACP' : 'DSH-native models'}; restored ${lastValid.provider}/${lastValid.model}. Use a subagent or start a new Session to switch model families.`
        : `This Session is bound to ${anchor === FAMILY_ANTIGRAVITY ? 'Antigravity ACP' : 'DSH-native models'}; the selected model ${modelSelection?.provider}/${modelSelection?.model} is not allowed here.`,
      'ACP_MODEL_FAMILY_LOCKED',
    )
  }
}
