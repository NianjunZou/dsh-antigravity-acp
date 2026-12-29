import assert from 'node:assert/strict'
import test from 'node:test'
import { DiagnosticsService } from '../src/host/diagnostics.js'
import { currentAgyHome } from '../src/host/agy-state.js'

function createService() {
  const bindings = new Map([
    ['session-a', {
      agySessionId: 'agy-a', cwd: '/repo', forwardedUserCount: 2,
      lastAgyModel: 'gemini-4-neon', lastReasoningEffort: 'medium',
      agyHome: currentAgyHome(), updatedAt: 10,
    }],
    ['session-b', {
      agySessionId: 'agy-b', cwd: '/repo', forwardedUserCount: 1,
      agyHome: '/old/home', updatedAt: 20,
    }],
  ])
  const calls = []
  const adapter = {
    sessions: new Map([['session-a', {}]]),
    async reconnectSession(sessionId) { calls.push(['reconnect', sessionId]); return { sessionId, hadLiveSession: sessionId === 'session-a' } },
    armRecordedStateRecovery(sessionId) { calls.push(['arm', sessionId]); return { armed: sessionId === 'session-b', home: '/old/home' } },
  }
  const store = {
    listBindings: () => [...bindings.entries()],
    get: id => bindings.get(id),
  }
  const statusService = { getSnapshot: id => id === 'session-a' ? { phase: 'idle', lastErrorCode: 'ACP_STALL_TIMEOUT' } : { phase: 'idle' } }
  const ctx = { get: () => undefined }
  return { service: new DiagnosticsService(ctx, { store, adapter, statusService }), calls }
}

test('diagnostics lists bindings with recorded agyHome, live state, error code and fork/takeover flags', async () => {
  const { service } = createService()
  const list = await service.list()
  const a = list.find(item => item.sessionId === 'session-a')
  const b = list.find(item => item.sessionId === 'session-b')
  assert.equal(a.agySessionId, 'agy-a')
  assert.equal(a.hasLiveSession, true)
  assert.equal(a.lastErrorCode, 'ACP_STALL_TIMEOUT')
  assert.equal(a.homeChanged, false)
  assert.equal(a.agyHome, currentAgyHome())
  assert.equal(b.homeChanged, true)
  assert.equal(b.currentAgyHome, currentAgyHome())
  assert.equal(b.legacyTakeover, false)
  assert.equal(b.forkedFrom, null)
})

test('diagnostics POST reconnect and recoverState call the adapter and validate sessionId/action', async () => {
  const { service, calls } = createService()
  const request = (body, method = 'POST') => new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  const reconnect = await service.handleRequest(request({ sessionId: 'session-a', action: 'reconnect' }))
  assert.equal(reconnect.status, 200)
  assert.equal((await reconnect.json()).ok, true)

  const recover = await service.handleRequest(request({ sessionId: 'session-b', action: 'recoverState' }))
  assert.equal(recover.status, 200)
  const recoverBody = await recover.json()
  assert.equal(recoverBody.value.armed.armed, true)

  assert.deepEqual(calls, [['reconnect', 'session-a'], ['arm', 'session-b'], ['reconnect', 'session-b']])

  const missing = await service.handleRequest(request({ sessionId: 'nope', action: 'reconnect' }))
  assert.equal(missing.status, 404)
  const badAction = await service.handleRequest(request({ sessionId: 'session-a', action: 'nope' }))
  assert.equal(badAction.status, 400)
  const badMethod = await service.handleRequest(request(undefined, 'DELETE'))
  assert.equal(badMethod.status, 405)
})

test('diagnostics GET with sessionId performs single-session lookup without scanning all bindings', async () => {
  const { service } = createService()
  service.store.listBindings = () => { throw new Error('listBindings must not be called for single-session lookup') }

  const hit = await service.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics?sessionId=session-a'))
  assert.equal(hit.status, 200)
  const hitBody = await hit.json()
  assert.equal(hitBody.ok, true)
  assert.equal(hitBody.value.session.sessionId, 'session-a')
  assert.equal(hitBody.value.session.agySessionId, 'agy-a')
  assert.equal(hitBody.value.sessions, undefined)

  const miss = await service.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics?sessionId=unknown'))
  assert.equal(miss.status, 200)
  const missBody = await miss.json()
  assert.equal(missBody.ok, true)
  assert.equal(missBody.value.session, null)
})
