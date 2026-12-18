import assert from 'node:assert/strict'
import test from 'node:test'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { resolveTargetEffort, withDispatchCompatibleReasoning } from '../src/host/catalog.js'

const PROVIDER = 'antigravity-acp'

// A persisted catalog that still says gemini-4-hydrogen only offers low/high
// (exactly the stale-cache situation that produced UNSUPPORTED_REASONING_EFFORT
// while the Session still carried reasoningEffort "medium").
const staleCatalog = {
  models: [{
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    reasoning: {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      defaultEffort: 'high',
    },
  }],
  supportsImage: false,
}

function createAdapter() {
  const store = { getCatalogCache: () => staleCatalog, close: async () => {} }
  const ctx = { get: () => undefined, logger: { warn() {} } }
  return new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {})
}

test('DSH core rejects a persisted effort missing from the resolved model metadata (regression facts)', async () => {
  const adapter = createAdapter()
  const runtime = Object.create(LlmRuntime.prototype)
  runtime.registration = () => ({ provider: { id: PROVIDER }, adapter })
  runtime.detachedModalities = modalities => modalities

  const resolved = await adapter.resolveModel(PROVIDER, 'gemini-4-hydrogen')
  assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), ['low', 'high'], 'resolveModel stays exact for the picker')
  const info = runtime.normalizeModelInfo({ provider: { id: PROVIDER } }, 'gemini-4-hydrogen', resolved)
  assert.throws(
    () => runtime.resolveCallWithInfo({ provider: PROVIDER, model: 'gemini-4-hydrogen', reasoningEffort: 'medium' }, info),
    error => error?.code === 'UNSUPPORTED_REASONING_EFFORT',
  )
})

test('adapter.prepareCall admits a Session effort the stale catalog no longer lists; applySelection owns the degrade', async () => {
  const adapter = createAdapter()
  const runtime = Object.create(LlmRuntime.prototype)
  runtime.registration = () => ({ provider: { id: PROVIDER }, adapter })
  runtime.detachedModalities = modalities => modalities

  for (const reasoningEffort of ['medium', 'xhigh', 'max', 'off']) {
    const prepared = await runtime.prepareCall({ provider: PROVIDER, model: 'gemini-4-hydrogen', reasoningEffort })
    assert.equal(prepared.config.reasoningEffort, reasoningEffort)
  }

  // A model with no per-model reasoning metadata (e.g. Orchestrator, or a
  // catalog miss during cold start) must also stay dispatchable when a stale
  // effort is still stored in the Session.
  const preparedUnknown = await runtime.prepareCall({ provider: PROVIDER, model: 'not-in-catalog', reasoningEffort: 'medium' })
  assert.equal(preparedUnknown.config.reasoningEffort, 'medium')
})

test('withDispatchCompatibleReasoning only widens; it keeps real effort labels and defaultEffort', () => {
  const exact = { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }
  const widened = withDispatchCompatibleReasoning(exact)
  const ids = widened.efforts.map(e => e.id)
  for (const id of ['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'off']) assert.ok(ids.includes(id), `missing ${id}`)
  assert.equal(new Set(ids).size, ids.length, 'deduplicated')
  assert.equal(widened.efforts.find(e => e.id === 'low').name, 'Low')
  assert.equal(widened.defaultEffort, 'low')
  assert.equal(withDispatchCompatibleReasoning(undefined).defaultEffort, undefined)
  assert.ok(withDispatchCompatibleReasoning(undefined).efforts.length > 0)
})

test('resolveTargetEffort maps DSH-native max/minimal onto the agy ladder', () => {
  const claudeThinking = {
    id: 'thought_level', category: 'thought_level', currentValue: 'medium',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  }
  assert.equal(resolveTargetEffort(claudeThinking, 'max'), 'high')
  assert.equal(resolveTargetEffort(claudeThinking, 'minimal'), 'low')
  assert.equal(resolveTargetEffort(claudeThinking, 'off'), 'low')
})
