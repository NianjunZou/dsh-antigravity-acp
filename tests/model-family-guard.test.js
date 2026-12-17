import assert from 'node:assert/strict'
import test from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { ModelFamilyGuard } from '../src/host/model-family-guard.js'

function createHarness({
  header = undefined,
  events = [],
  hasSnapshot = false,
  snapshot = { lastAgyModel: 'gemini-4-hydrogen' },
  sessionHeader = undefined,
  subagents = undefined,
} = {}) {
  const handlers = new Map()
  const state = { selection: { provider: 'other-anthropic', model: 'DeepSeek-V4.1' } }
  const saved = []
  const selects = []
  const agent = {
    id: 'session-1',
    options: { provider: 'other-anthropic', model: 'DeepSeek-V4.1' },
    session: {
      id: 'session-1',
      header: sessionHeader,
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
    get(serviceName) {
      if (serviceName === 'subagents') return subagents
      return undefined
    },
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
    ? { hasSnapshot: id => id === agent.id, snapshotBinding: () => snapshot }
    : { hasSnapshot: () => false, snapshotBinding: () => undefined }

  const guard = new ModelFamilyGuard(ctx, store)
  guard.install()

  return {
    agent,
    ctx,
    guard,
    state,
    saved,
    selects,
    handlers,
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

test('guard installs only agent/pre-step listener (no session/event listener)', () => {
  const h = createHarness()
  assert.equal(h.handlers.get('agent/pre-step')?.size, 1)
  assert.equal(h.handlers.get('session/event')?.size ?? 0, 0)
})

test('blank session (no binding, no header) is not locked: switching provider is allowed', async () => {
  const h = createHarness()
  const step = h.emitPreStep(OTHER_PROVIDER)
  await step.result
  assert.equal(step.nextCalled(), 1)
  assert.equal(h.selects.length, 0)
  assert.equal(h.saved.length, 0)
})

test('same-family switches are allowed in pre-step', async () => {
  const h = createHarness({
    header: { config: ANTI },
    events: [{ type: 'model/selection', data: ANTI }],
  })
  const other = { provider: 'antigravity-acp', model: 'claude-opus-5-5', reasoningEffort: 'high' }
  const step = h.emitPreStep(other)
  await step.result
  assert.equal(step.nextCalled(), 1)
  assert.equal(h.selects.length, 0)
  assert.equal(h.saved.length, 0)
})

test('pre-step mismatch restores single-session selection without saveSelection and throws root LlmError', async () => {
  const h = createHarness({
    hasSnapshot: true,
    snapshot: { lastAgyModel: 'gemini-4-hydrogen', lastReasoningEffort: 'high' },
    events: [],
  })
  h.agent.options = OTHER_PROVIDER
  h.state.selection = OTHER_PROVIDER
  await assert.rejects(
    async () => { await h.emitPreStep(OTHER_PROVIDER).result },
    error => (
      error instanceof LlmError &&
      error.code === 'ACP_MODEL_FAMILY_LOCKED' &&
      /Use a subagent or start a new Session/.test(error.message)
    ),
  )
  assert.deepEqual(h.selects, [{ provider: 'antigravity-acp', model: 'gemini-4-hydrogen', reasoningEffort: 'high' }])
  assert.equal(h.saved.length, 0, 'must never mutate global agentDefaultModel')
})

test('pre-step mismatch in a subagent session throws distinct subagent LlmError', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
    sessionHeader: { origin: 'subagent', delegationDepth: 1 },
  })
  await assert.rejects(
    async () => { await h.emitPreStep(OTHER_PROVIDER).result },
    error => (
      error instanceof LlmError &&
      error.code === 'ACP_MODEL_FAMILY_LOCKED' &&
      /subagent Session/.test(error.message) &&
      !/Use a subagent/.test(error.message)
    ),
  )
  assert.deepEqual(h.selects, [ANTI])
  assert.equal(h.saved.length, 0)
})

test('pre-step mismatch when lastValid is unknown does not select undefined and throws LlmError', async () => {
  const h = createHarness({
    hasSnapshot: true,
    snapshot: {},
    events: [],
  })
  h.agent.options = OTHER_PROVIDER
  await assert.rejects(
    async () => { await h.emitPreStep(OTHER_PROVIDER).result },
    error => error instanceof LlmError && error.code === 'ACP_MODEL_FAMILY_LOCKED',
  )
  assert.equal(h.selects.length, 0)
  assert.equal(h.saved.length, 0)
})

test('dispose stops the guard from reacting', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  const retainedListener = [...(h.handlers.get('agent/pre-step') ?? [])][0]
  h.guard.dispose()
  assert.equal(h.handlers.get('agent/pre-step')?.size ?? 0, 0)
  let nextCalled = 0
  await retainedListener({ agent: h.agent, modelSelection: OTHER_PROVIDER }, () => {
    nextCalled += 1
    return Promise.resolve({ kind: 'enter', messages: [] })
  })
  assert.equal(nextCalled, 1)
  assert.equal(h.selects.length, 0)
  assert.equal(h.saved.length, 0)
})

test('pre-step mismatch discards the rejected claim so agent-loop returnClaims does not re-queue it out of order', async () => {
  const h = createHarness({
    hasSnapshot: true,
    events: [{ type: 'model/selection', data: ANTI }],
  })
  const queuedOther = { id: 'm-queued', role: 'user', content: [{ type: 'text', text: 'queued' }] }
  let claimDiscarded = false
  const claimed = [{ id: 'm-blocked', role: 'user', content: [{ type: 'text', text: 'blocked' }] }]
  const inboxState = { nextStep: [], nextTurn: [queuedOther] }
  h.agent.inbox = {
    get nextStep() { return inboxState.nextStep },
    get nextTurn() { return inboxState.nextTurn },
    clear() {
      claimDiscarded = true
      inboxState.nextStep = []
      inboxState.nextTurn = []
    },
    append(target, msg) {
      if (target === 'next-step') inboxState.nextStep.push(msg)
      else inboxState.nextTurn.push(msg)
    },
    returnClaims() {
      if (!claimDiscarded) inboxState.nextTurn.unshift(...claimed)
    },
  }

  await assert.rejects(
    async () => { await h.emitPreStep(OTHER_PROVIDER).result },
    error => error instanceof LlmError && error.code === 'ACP_MODEL_FAMILY_LOCKED',
  )
  h.agent.inbox.returnClaims()
  assert.equal(claimDiscarded, true)
  assert.deepEqual(inboxState.nextTurn.map(m => m.id), ['m-queued'])
})
