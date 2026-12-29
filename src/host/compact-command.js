import { bindingExists } from './binding-store.js'
import { PROVIDER } from './usage-projection.js'

function isAntigravityProvider(provider) {
  if (typeof provider !== 'string' || !provider) return false
  const base = provider.endsWith('-vision') ? provider.slice(0, -7) : provider
  return base === PROVIDER
}

function isAntigravityAgent(agent, store) {
  const selectedProvider = agent?.model?.current?.()?.provider
  if (typeof selectedProvider === 'string' && selectedProvider) {
    return isAntigravityProvider(selectedProvider)
  }
  const sessionId = agent?.session?.id ?? agent?.id
  if (bindingExists(store, sessionId)) return true
  const headerProvider = agent?.session?.requestHeader?.()?.config?.provider
  if (typeof headerProvider === 'string' && headerProvider) {
    return isAntigravityProvider(headerProvider)
  }
  return isAntigravityProvider(agent?.options?.provider)
}

/**
 * Registers an agent-scoped `/compact` shadow on Antigravity ACP sessions only,
 * leaving DSH-native sessions on the global `/compact` command untouched.
 */
export class AntigravityCompactCommand {
  constructor(ctx, adapter, store) {
    this.ctx = ctx
    this.adapter = adapter
    this.store = store
    this.fibers = new Map()
    this.watchers = new Map()
    this.disposals = new Set()
    this.disposed = false
  }

  install() {
    if (this.disposed) return

    const attach = agent => {
      if (this.disposed || !agent || this.watchers.has(agent) || typeof agent.ctx?.inject !== 'function') return
      const disposers = []
      if (typeof agent.ctx.on === 'function') {
        disposers.push(agent.ctx.on('session/event', (session, event) => {
          if (session === agent.session && (event.type === 'model/selection' || event.type === 'request/header')) {
            this.syncAgent(agent)
          }
        }))
        disposers.push(agent.ctx.on('agent/disposed', () => {
          this.detachAgent(agent)
        }))
      }
      this.watchers.set(agent, disposers)
      this.syncAgent(agent)
    }

    for (const agent of this.ctx.agents?.list?.() ?? []) attach(agent)
    this.ctx.on('agent/created', ({ agent }) => { attach(agent) }, { global: true })
    this.ctx.effect(() => () => this.dispose(), 'antigravity-acp: scoped /compact command')
  }

  syncAgent(agent) {
    if (this.disposed) return
    const want = isAntigravityAgent(agent, this.store)
    if (want && !this.fibers.has(agent)) {
      try {
        const fiber = agent.ctx.inject(['commands'], scope => {
          scope.commands.register({
            name: 'compact',
            description: 'Compact the Antigravity ACP conversation history now (/compact [focus])',
            handler: invocation => this.adapter.compactSession(invocation.agent, invocation.rawInput, invocation.signal),
          })
        })
        this.fibers.set(agent, fiber)
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: scoped /compact registration failed: ${String(error)}`)
      }
    } else if (!want && this.fibers.has(agent)) {
      this.disposeFiber(agent)
    }
  }

  disposeFiber(agent) {
    const fiber = this.fibers.get(agent)
    if (!fiber) return
    this.fibers.delete(agent)
    if (typeof fiber.dispose !== 'function') return
    const task = Promise.resolve(fiber.dispose()).catch(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: scoped /compact cleanup failed: ${String(error)}`)
    })
    this.disposals.add(task)
    void task.finally(() => { this.disposals.delete(task) })
  }

  detachAgent(agent) {
    const disposers = this.watchers.get(agent)
    if (disposers) {
      this.watchers.delete(agent)
      for (const dispose of disposers) {
        if (typeof dispose === 'function') dispose()
      }
    }
    this.disposeFiber(agent)
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const agent of [...this.watchers.keys()]) this.detachAgent(agent)
    for (const agent of [...this.fibers.keys()]) this.disposeFiber(agent)
    await Promise.allSettled([...this.disposals])
  }
}
