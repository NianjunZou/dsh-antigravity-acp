import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { NativeAcpSession } from '../src/host/native-session.js'

const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistantMsg = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] })

function fakeSession(sessionId) {
  return {
    sessionId,
    configOptions: [],
    promptCapabilities: { image: true },
    process: { stderrTail: '' },
    disconnected: undefined,
    staleAfterSleep: false,
    async applySelection() {},
    async *prompt() { yield { type: 'text-delta', text: 'ok' } },
    async close() {},
    async forceClose() {},
  }
}

test('changing launch env/config preserves the binding and resumes the same agySessionId (no launch fingerprint gate)', async () => {
  const sessionId = 'session-fingerprint'
  const backing = { sandbox: false, stripHostProxyEnv: false, dangerouslySkipPermissions: false }
  const refs = Object.fromEntries(Object.keys(backing).map(key => [key, { get: () => backing[key] }]))
  const config = resolveConfig(refs)
  const bindings = new Map()
  const store = {
    get: async id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    hasSnapshot: id => bindings.has(id),
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, snapshotEvents: () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/fingerprint' },
    subprocess: {},
    get: () => undefined,
  }
  const starts = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return fakeSession(params.sessionId ?? 'agy-fp-1')
  }
  const adapter = new AntigravityAcpAdapter(config, ctx, store, { sessionIdleTtlMs: 0 })
  const stream = messages => (async () => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium', sessionId, messages,
    })) chunks.push(chunk)
    return chunks
  })()
  try {
    await stream([humanMsg('u1', 'one')])
    assert.equal(starts[0].sessionId, undefined)
    assert.equal(starts[0].config.sandbox, false)
    assert.equal(bindings.get(sessionId).agySessionId, 'agy-fp-1')
    assert.ok(bindings.get(sessionId).agyHome, 'binding records the agy data-directory home')

    // Simulate changing launch-environment parameters: sandbox, proxy stripping,
    // and the dangerous permission flag. The process must restart with the new
    // config, but the session binding (agySessionId/cwd) stays valid.
    backing.sandbox = true
    backing.stripHostProxyEnv = true
    backing.dangerouslySkipPermissions = true
    const changed = adapter.syncConfig()
    assert.equal(changed.changed, true)
    assert.equal(adapter.sessions.size, 0)
    assert.equal(bindings.get(sessionId).agySessionId, 'agy-fp-1', 'binding is not dropped on env change')

    await stream([humanMsg('u1', 'one'), assistantMsg('a1', 'ok'), humanMsg('u2', 'two')])
    assert.equal(starts.length, 2)
    assert.equal(starts[1].sessionId, 'agy-fp-1', 'same agy session is resumed under the new launch config')
    assert.equal(starts[1].config.sandbox, true)
    assert.equal(starts[1].config.stripHostProxyEnv, true)
    assert.equal(starts[1].config.dangerouslySkipPermissions, true)
    assert.equal(starts[1].forkFromSessionId, undefined)
    assert.equal(bindings.get(sessionId).forwardedUserCount, 2)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})
