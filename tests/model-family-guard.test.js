import assert from 'node:assert/strict'
import test from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { ModelFamilyGuard } from '../src/host/model-family-guard.js'
import { antigravityNoticeProjectionDefinition } from '../src/host/notice.js'

function tick() {
  return new Promise(resolve => setTimeout(resolve, 5))
}

function createHarness({ header = undefined, events = [], hasSnapshot = false } = {}) {
  const handlers = new Map()
  const state = { selection: { provider: 'other-anthropic', model: 'DeepSeek-V4.1' } }
  const saved = []
  const selects = []
  const notices = []
  const agent = {
    id: 'session-1',
    options: { provider: 'other-anthropic', model: 'DeepSeek-V4.1' },
    session: {
      id: 'session-1',
      requestHeader: () => header,
      readEvents: async () => events,
    },
    model: {
      current: () => state.selection,
      select(selection) {
        selects.push(selection)
        state.selection = selection
      },
    },
  }
  const agents = new Map([[agent.id, agent]])
  const ctx = {
    logger: { warn() {} },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    agentDefaultModel: { async saveSelection(selection) { saved.push(selection) } },
    on(name, handler) {
      const set = handlers.get(name) ?? new Set()
      set.add(handler)
      handlers.set(name, set)
      return () => set.delete(handler)
    },
    effect(execute) {
      const dispose = execute()
      return dispose
    },
  }
  const store = hasSnapshot
    ? { hasSnapshot: id => id === agent.id, snapshotBinding: () => ({ lastAgyModel: 'gemini-4-hydrogen' }) }
    : { hasSnapshot: () => false, snapshotBinding: () => undefined }

  const guard = new ModelFamilyGuard(ctx, store, {
    announce: (session, text) => { notices.push(text) },
  })
  guard.install()

  return {
    agent,
    ctx,
    guard,
    state,
    saved,
    selects,
    notices,
    handlers,
    emitSessionEvent(event) {
      for (const handler of [...(handlers.get('session/event') ?? [])]) handler(agent.session, event)
    },
    emitPreStep(modelSelection) {
      const listener = [...(handlers.get('agent/pre-step') ?? [])][0]
      let nextCalled = 0
      const result = listener(
        { agent, modelSelection },
        () => { nextCalled += 1; return Promise.resolve({ kind: 'enter', messages: [] }) },
      )
      return { result, nextCalled: () => nextCalled }
    },
  }
}

const ANTI = { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' }
const OTHER_PROVIDER = { provider: 'other-anthropic', model: 'DeepSeek-V4.1' }

test('blank session (no binding, no header) is not locked: switching provider is allowed', async () => {
  const h = createHarness()
  h.state.selection = OTHER_PROVIDER
  h.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  await tick()
  assert.equal(h.selects.length, 0)
  assert.equal(h.notices.length, 0)
})

test('a committed Antigravity session restores lastValid after a switch (delayed microtask)', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  h.state.selection = OTHER_PROVIDER
  h.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  assert.equal(h.selects.length, 0, 'no append inside the session/event callback')

  await tick()
  assert.deepEqual(h.selects.at(-1), ANTI)
  assert.equal(h.saved.at(-1).model, ANTI.model)
  assert.match(h.notices.at(-1), /Restored/)
})

test('same-family switches are allowed', async () => {
  const h = createHarness({
    header: { config: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } },
    events: [{ type: 'model/selection', data: ANTI }],
  })
  const other = { provider: 'antigravity-acp', model: 'claude-opus-5-5' }
  h.state.selection = other
  h.emitSessionEvent({ type: 'model/selection', data: other })
  await tick()
  assert.equal(h.selects.length, 0)
})

test('pre-step mismatch restores the selection and throws a visible LlmError', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  h.state.selection = OTHER_PROVIDER
  await assert.rejects(
    async () => { await h.emitPreStep(OTHER_PROVIDER).result },
    error => error instanceof LlmError && error.code === 'ACP_MODEL_FAMILY_LOCKED',
  )
  assert.deepEqual(h.selects.at(-1), ANTI)
})

test('when lastValid is unknown the microtask path does not select undefined and announces failure', async () => {
  const h = createHarness({ hasSnapshot: true, events: [] })
  // no selection event, no header, no lastAgyModel → fallback binding has lastAgyModel though
  // use a store snapshot that has no lastAgyModel to test the undefined branch
  h.state.selection = OTHER_PROVIDER
  const h2 = createHarness({ hasSnapshot: true, events: [] })
  h2.agent.options = { provider: 'other-anthropic', model: 'DeepSeek-V4.1' }
  h2.state.selection = OTHER_PROVIDER
  h2.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  await tick()
  // binding lastAgyModel fallback is used when available (this harness has it)
  assert.deepEqual(h2.selects.at(-1), ANTI)

  // Without any same-family source, nothing is selected and a failure notice is emitted.
  const h3 = createHarness({ hasSnapshot: true, events: [] })
  h3.guard.store.snapshotBinding = () => ({})
  h3.state.selection = OTHER_PROVIDER
  h3.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  await tick()
  assert.equal(h3.selects.length, 0)
  assert.match(h3.notices.at(-1), /could not restore/)
  assert.equal(h.notices.length, 0)
})

test('stale microtask does not override a newer selection', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  h.state.selection = OTHER_PROVIDER
  h.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  h.state.selection = { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' }
  await tick()
  assert.equal(h.selects.length, 0)
})

test('dispose stops the guard from reacting', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  h.guard.dispose()
  h.state.selection = OTHER_PROVIDER
  h.emitSessionEvent({ type: 'model/selection', data: OTHER_PROVIDER })
  await tick()
  assert.equal(h.selects.length, 0)
})

test('notice projection folds the carrier record and ignores malformed data', () => {
  const def = antigravityNoticeProjectionDefinition
  assert.equal(def.stateVersion, 1)
  assert.ok(def.stateSchema, 'stateSchema is required')
  assert.equal(def.init(), null)
  const state = def.apply(null, {
    type: 'plugin:antigravity-acp/notice',
    ignorable: true,
    seq: 42,
    data: { text: 'hello' },
  })
  assert.deepEqual(state, { seq: 42, text: 'hello' })
  assert.equal(def.apply(state, { type: 'plugin:antigravity-acp/notice', ignorable: true, seq: 43, data: { text: 7 } }), state)
  assert.equal(def.apply(state, { type: 'plugin:antigravity-acp/notice', ignorable: true, seq: 44, data: {} }), state)
  assert.equal(def.apply(state, { type: 'plugin:antigravity-acp/notice', seq: 45, data: { text: 'x' } }), state)
  assert.equal(def.apply(state, { type: 'turn/start', seq: 46, data: {} }), state)
})
