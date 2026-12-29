import { createUserMessage } from '@deepseek-ai/dsh-llm'

const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/u
const RESERVED_COMMANDS = new Set(['compact', 'plan', 'permission', 'model', 'help', 'clear', 'goal', 'feedback'])

/**
 * Registers `agy`'s advertised slash commands (`available_commands_update`) as
 * agent-scoped DSH commands so they appear natively in `/` completion menus
 * without shadowing built-in DSH commands.
 */
export class AntigravityDynamicCommands {
  constructor(ctx) {
    this.ctx = ctx
    this.agentState = new Map()
    this.disposed = false
  }

  #resolveCommandsService(agent) {
    const rootSvc = this.ctx?.get?.('commands')
    if (typeof rootSvc?.find === 'function') return rootSvc
    const agentSvc = agent?.ctx?.get?.('commands')
    if (typeof agentSvc?.find === 'function') return agentSvc
    return undefined
  }

  isAvailable(agent) {
    return Boolean(
      !this.disposed
      && this.#resolveCommandsService(agent)
      && typeof agent?.ctx?.inject === 'function',
    )
  }

  sync(agent, snapshot) {
    if (!this.isAvailable(agent) || !snapshot || !Array.isArray(snapshot.commands)) return false
    const commandsService = this.#resolveCommandsService(agent)
    const existingEntry = this.agentState.get(agent)
    const ourNames = existingEntry?.names ?? new Set()

    const desired = new Map()
    for (const cmd of snapshot.commands) {
      const rawName = typeof cmd?.name === 'string' ? cmd.name.trim() : ''
      const name = rawName.startsWith('/') ? rawName.slice(1).trim() : rawName
      if (!name || !COMMAND_NAME_RE.test(name) || RESERVED_COMMANDS.has(name)) continue
      if (desired.has(name)) continue
      if (!ourNames.has(name)) {
        try {
          if (commandsService.find(agent, name)) continue
        } catch {
          continue
        }
      }
      const description = (typeof cmd.description === 'string' ? cmd.description.trim() : '')
        || `Run /${name} in Antigravity`
      const inputHint = typeof cmd.inputHint === 'string' && cmd.inputHint.trim()
        ? cmd.inputHint.trim()
        : undefined
      const input = inputHint
        ? { hint: inputHint }
        : (cmd.acceptsInput ? { hint: '[args]' } : undefined)
      desired.set(name, { name, description, ...(input ? { input } : {}) })
    }

    const signature = JSON.stringify([...desired.values()])
    if (existingEntry && existingEntry.signature === signature) {
      return true
    }

    this.#disposeFiber(existingEntry)
    const entry = existingEntry ?? {
      names: new Set(),
      signature: '',
      fiber: undefined,
      detach: typeof agent.ctx.on === 'function'
        ? agent.ctx.on('agent/disposed', () => { this.#detachAgent(agent) })
        : undefined,
    }
    entry.names = new Set(desired.keys())
    entry.signature = signature
    this.agentState.set(agent, entry)

    if (desired.size > 0) {
      entry.fiber = agent.ctx.inject(['commands'], scope => {
        for (const cmd of desired.values()) {
          try {
            scope.commands.register({
              name: cmd.name,
              description: cmd.description,
              ...(cmd.input ? { input: cmd.input } : {}),
              handler: ({ agent: targetAgent, rawInput }) => {
                const text = rawInput ? `/${cmd.name}${rawInput}` : `/${cmd.name}`
                targetAgent.steer(createUserMessage({
                  content: [{ type: 'text', text }],
                  source: { kind: 'user' },
                }))
                return { kind: 'success', text: `Sent /${cmd.name} to Antigravity.` }
              },
            })
          } catch (error) {
            this.ctx?.logger?.warn?.(`antigravity-acp: skipped dynamic command /${cmd.name}: ${String(error)}`)
          }
        }
      })
    }
    return true
  }

  #disposeFiber(entry) {
    if (!entry?.fiber) return
    const fiber = entry.fiber
    entry.fiber = undefined
    if (typeof fiber.dispose === 'function') {
      try {
        const result = fiber.dispose()
        if (result && typeof result.catch === 'function') {
          result.catch(error => {
            this.ctx.logger?.warn?.(`antigravity-acp: dynamic command cleanup failed: ${String(error)}`)
          })
        }
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: dynamic command cleanup failed: ${String(error)}`)
      }
    }
  }

  #detachAgent(agent) {
    const entry = this.agentState.get(agent)
    if (!entry) return
    this.agentState.delete(agent)
    if (typeof entry.detach === 'function') {
      try { entry.detach() } catch {}
    }
    this.#disposeFiber(entry)
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const agent of [...this.agentState.keys()]) {
      this.#detachAgent(agent)
    }
  }
}
