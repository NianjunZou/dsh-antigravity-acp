import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { NativeAcpSession } from '../src/host/native-session.js'

test('NativeAcpSession.applySelection switches models in-place and degrades unsupported effort cleanly', async () => {
  const calls = []
  const fakeProcess = {
    promptCapabilities: { image: true },
    async setConfigOption(sessionId, configId, value) {
      calls.push([sessionId, configId, value])
      if (configId === 'model' && value === 'claude-opus-5-5') {
        return {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'claude-opus-5-5', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }, { value: 'gemini-pro-orchestrator-neon' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          ],
        }
      }
      if (configId === 'model' && value === 'gemini-pro-orchestrator-neon') {
        return {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gemini-pro-orchestrator-neon', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }, { value: 'gemini-pro-orchestrator-neon' }] },
          ],
        }
      }
      return {}
    },
    async dispose() {},
  }
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    process: fakeProcess,
    session: {
      sessionId: 'agy-sess-1',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }, { value: 'gemini-pro-orchestrator-neon' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      ],
    },
  })

  // Neon (xhigh) -> Claude Opus 5.5 (max high): degrades xhigh -> high without error.
  await session.applySelection('claude-opus-5-5', 'xhigh')
  // Claude Opus 5.5 -> Orchestrator (no thought_level): skips thought_level without error.
  await session.applySelection('gemini-pro-orchestrator-neon', 'high')

  assert.deepEqual(calls, [
    ['agy-sess-1', 'model', 'claude-opus-5-5'],
    ['agy-sess-1', 'thought_level', 'high'],
    ['agy-sess-1', 'model', 'gemini-pro-orchestrator-neon'],
  ])
})

test('AntigravityAcpAdapter.syncConfig retires sessions and invalidates catalog/quota when launch switches change', async () => {
  const backing = {
    sandbox: false,
    stripHostProxyEnv: false,
    dangerouslySkipPermissions: false,
  }
  const refs = Object.fromEntries(Object.keys(backing).map(k => [k, { get: () => backing[k] }]))
  const config = resolveConfig(refs)
  const store = { close: async () => {}, clearContextWindows: async () => {} }
  const adapter = new AntigravityAcpAdapter(config, { get: () => undefined }, store)

  let closedCount = 0
  const fakeSession = { config: adapter.lastConfig, close: async () => { closedCount += 1 } }
  adapter.sessions.set('s1', fakeSession)
  adapter.catalog = { models: [], supportsImage: true }

  const noop = adapter.syncConfig()
  assert.equal(noop.changed, false)
  assert.equal(closedCount, 0)

  backing.stripHostProxyEnv = true
  const changed = adapter.syncConfig()
  assert.equal(changed.changed, true)
  assert.equal(changed.replaceModels, true)
  assert.equal(changed.invalidateQuota, true)
  assert.equal(adapter.sessions.size, 0)
  assert.equal(adapter.catalog, undefined)

  await adapter.dispose()
})
