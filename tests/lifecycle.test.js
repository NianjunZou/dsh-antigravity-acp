import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/host/index.js'

function createDomain() {
  const state = { closed: false }
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) {
      const records = new Map()
      tables.set(name, {
        get(key) {
          assert.equal(state.closed, false, `read ${name}/${key} after domain close`)
          return records.get(key)
        },
        async put(key, value) {
          assert.equal(state.closed, false, `write ${name}/${key} after domain close`)
          records.set(key, value)
        },
        keys() {
          assert.equal(state.closed, false, `keys ${name} after domain close`)
          return records.keys()
        },
        async delete(key) { records.delete(key) },
        async deleteMany(keys) { for (const key of keys) records.delete(key) },
      })
    }
    return tables.get(name)
  }
  return {
    state,
    domain: {
      table,
      async close() { state.closed = true },
    },
  }
}

function createAgent() {
  const handlers = new Map()
  const options = { provider: 'facet-anthropic', model: 'DeepSeek-V4.1' }
  return {
    id: 'session-1',
    options,
    session: {
      id: 'session-1',
      snapshotEvents: () => [],
      requestHeader: () => undefined,
    },
    model: {
      select() {},
      current: () => options,
    },
    inject() {},
    ctx: {
      on(name, handler) {
        const set = handlers.get(name) ?? new Set()
        set.add(handler)
        handlers.set(name, set)
        return () => set.delete(handler)
      },
      effect(execute) {
        const dispose = execute()
        return () => dispose?.()
      },
      inject() {
        return { dispose() {} }
      },
    },
    handlers,
  }
}

function createPluginCtx(agents, domains) {
  const handlers = new Map()
  const disposers = []
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { list: () => agents },
    llm: { registerAdapter: () => ({ replace() {} }) },
    storageDomain: {
      async open(spec) {
        return spec.name === 'antigravity_acp_bindings' ? domains.bindings.domain : domains.models.domain
      },
    },
    on(name, handler) {
      const set = handlers.get(name) ?? new Set()
      set.add(handler)
      handlers.set(name, set)
      return () => set.delete(handler)
    },
    effect(execute) {
      const dispose = execute()
      disposers.push(dispose)
      return dispose
    },
  }
  return {
    ctx,
    handlers,
    async disposeAll() {
      for (const dispose of disposers.reverse()) await dispose?.()
    },
  }
}

test('plugin teardown detaches agent listeners before closing the binding store', async () => {
  const bindings = createDomain()
  const models = createDomain()
  const agent = createAgent()
  const { ctx, disposeAll, handlers } = createPluginCtx([agent], { bindings, models })

  await apply(ctx, {})
  assert.ok(handlers.get('agent/pre-step')?.size > 0)
  assert.ok(handlers.get('session/event')?.size > 0)

  await disposeAll()
  assert.equal(bindings.state.closed, true)
  assert.equal(handlers.get('agent/pre-step')?.size ?? 0, 0)
  assert.equal(handlers.get('session/event')?.size ?? 0, 0)
})

test('a failed startup detaches the guard and closes the store', async () => {
  const bindings = createDomain()
  const models = createDomain()
  const agent = createAgent()
  const { ctx, handlers } = createPluginCtx([agent], { bindings, models })
  ctx.inject = () => { throw new Error('injected startup failure') }

  await assert.rejects(apply(ctx, {}), /injected startup failure/)
  assert.equal(bindings.state.closed, true)
  assert.equal(handlers.get('agent/pre-step')?.size ?? 0, 0)
  assert.equal(handlers.get('session/event')?.size ?? 0, 0)
})
