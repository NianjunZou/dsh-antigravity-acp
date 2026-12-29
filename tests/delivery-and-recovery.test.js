import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agent as acpAgent, ndJsonStream } from '@agentclientprotocol/sdk'
import { AcpProcess } from '../src/host/acp-process.js'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

function harness({ prompt, binding } = {}) {
  const sessionId = 'session-delivery'
  const bindings = new Map(binding ? [[sessionId, binding]] : [])
  const store = {
    get: async id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/delivery' },
    subprocess: {},
    get: () => undefined,
  }
  const statusService = new RuntimeStatusService(ctx)
  const starts = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return {
      sessionId: params.sessionId ?? 'agy-delivery',
      configOptions: [],
      promptCapabilities: { image: true },
      process: { stderrTail: '' },
      staleAfterSleep: false,
      async applySelection() {},
      prompt(_blocks, _signal, hooks) { return prompt(hooks) },
      async close() {}, async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sessionIdleTtlMs: 0, statusService })
  const run = async messages => {
    for await (const _chunk of adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium', sessionId, messages })) { /* drain */ }
  }
  return { adapter, bindings, starts, statusService, sessionId, run, restore: () => { NativeAcpSession.start = originalStart } }
}

test('delivery state: successful turn marks delivered', async () => {
  const h = harness({ prompt: async function* () { yield { type: 'text-delta', text: 'ok' } } })
  try {
    await h.run([humanMsg('u1', 'hello')])
    const snap = h.statusService.getSnapshot(h.sessionId)
    assert.equal(snap.delivery, 'delivered')
    assert.equal(snap.lastErrorCode, null)
  } finally { h.restore(); await h.adapter.dispose() }
})

test('delivery state: error after activity marks uncertain; zero-activity error marks not-delivered', async () => {
  const h1 = harness({ prompt: async function* () { const e = new Error('stalled'); e.zeroActivity = false; throw e } })
  try {
    await assert.rejects(() => h1.run([humanMsg('u1', 'hello')]))
    const snap = h1.statusService.getSnapshot(h1.sessionId)
    assert.equal(snap.delivery, 'uncertain')
    assert.equal(snap.lastErrorCode, 'ACP_DISCONNECTED')
  } finally { h1.restore(); await h1.adapter.dispose() }

  const h2 = harness({ prompt: async function* () { const e = new Error('no activity'); e.zeroActivity = true; throw e } })
  try {
    await assert.rejects(() => h2.run([humanMsg('u1', 'hello')]))
    assert.equal(h2.statusService.getSnapshot(h2.sessionId).delivery, 'not-delivered')
  } finally { h2.restore(); await h2.adapter.dispose() }

  let rejectInFlight
  const h3 = harness({
    prompt: async function* (hooks) {
      hooks?.onFirstActivity?.()
      await new Promise((_resolve, reject) => { rejectInFlight = reject })
    },
  })
  try {
    const running = h3.run([humanMsg('u1', 'hello')])
    await new Promise(resolve => setTimeout(resolve, 10))
    const disposing = h3.adapter.dispose()
    rejectInFlight?.(new Error('Antigravity disconnected'))
    await disposing
    await assert.rejects(
      () => running,
      err => err.code === 'ACP_DISPOSED' && /reloaded or restarted mid-turn/i.test(err.message),
    )
    assert.equal(h3.statusService.getSnapshot(h3.sessionId).lastErrorCode, 'ACP_DISPOSED')
  } finally { h3.restore(); await h3.adapter.dispose() }
})

test('armRecordedStateRecovery passes the recorded agyHome as a spawn HOME override only for that session', async () => {
  const h = harness({
    binding: { agySessionId: 'agy-old-home', cwd: '/repo/delivery', forwardedUserCount: 0, agyHome: '/old/home', updatedAt: 1 },
    prompt: async function* () { yield { type: 'text-delta', text: 'ok' } },
  })
  try {
    const before = process.env.HOME
    assert.deepEqual(h.adapter.armRecordedStateRecovery(h.sessionId).armed, true)
    assert.equal(process.env.HOME, before, 'process env is never mutated')
    await h.run([humanMsg('u1', 'hello')])
    assert.deepEqual(h.starts[0].envOverrides, { HOME: '/old/home' })
    assert.equal(h.starts[0].sessionId, 'agy-old-home')
    // Override is consumed once; the next acquire does not keep injecting HOME.
    assert.equal(h.adapter.pendingEnvOverrides.size, 0)
    // The binding keeps its recorded home while the current HOME still differs, so it can be armed again.
    assert.deepEqual(h.adapter.armRecordedStateRecovery(h.sessionId), { armed: true, home: '/old/home' })
  } finally { h.restore(); await h.adapter.dispose() }
})

test('AcpProcess.start merges envOverrides into the spawned environment', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let spawnedEnv
  const app = acpAgent({ name: 'fake-env-override' })
  app.onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
  const connection = app.connect(ndJsonStream(new WritableStream({
    write(chunk) { return new Promise((resolve, reject) => stdout.write(chunk, err => err ? reject(err) : resolve())) },
    close() { stdout.end() },
    abort() { stdout.destroy() },
  }), Readable.toWeb(stdin)))
  const child = {
    stdin, stdout, stderr: new PassThrough(),
    done: new Promise(resolve => { stdin.on('end', () => { connection.close(); stdout.end(); resolve({ exitCode: 0, signal: null }) }) }),
    terminate() { connection.close(); stdout.end(); stdin.end() },
    async waitForExit() { return true },
  }
  const proc = await AcpProcess.start({
    runtime: {
      resolveExecutable: async bin => bin,
      spawn: params => { spawnedEnv = params.env; return child },
    },
    config: resolveConfig({}),
    cwd: '/repo',
    onUpdate() {},
    onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    onExit() {},
    envOverrides: { HOME: '/old/home' },
  })
  assert.equal(spawnedEnv.HOME, '/old/home')
  await proc.forceTerminate()
})
