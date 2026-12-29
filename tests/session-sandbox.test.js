import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { bindingDomain, BindingStore, modelContextDomain } from '../src/host/binding-store.js'
import { resolveConfig } from '../src/host/config.js'
import { DiagnosticsService } from '../src/host/diagnostics.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistantMsg = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] })

function createMemoryStorageDomain() {
  const backing = new Map()
  return {
    async open(spec) {
      const domainTables = backing.get(spec.name) ?? new Map()
      backing.set(spec.name, domainTables)
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const rawRows = domainTables.get(tableName) ?? new Map()
        domainTables.set(tableName, rawRows)
      }
      return {
        table: tableName => {
          const rawRows = domainTables.get(tableName)
          return {
            keys: () => rawRows.keys(),
            get: key => {
              const raw = rawRows.get(key)
              return raw === undefined ? undefined : spec.tables[tableName].valueSchema.parse(raw)
            },
            async put(key, value) {
              const parsed = spec.tables[tableName].valueSchema.parse(value)
              rawRows.set(key, parsed)
            },
          }
        },
        close: async () => {},
      }
    },
  }
}

function createHarness({ config = {}, subagents, sessions = [] } = {}) {
  const storageDomain = createMemoryStorageDomain()
  return BindingStore.open({ storageDomain }).then(store => {
    const statusService = new RuntimeStatusService({ get: () => undefined })
    const agents = new Map()
    for (const [sessionId, agent] of sessions) agents.set(sessionId, agent)
    const ctx = {
      logger: { warn() {}, info() {} },
      agents: { get: id => agents.get(id), list: () => [...agents.values()] },
      workingDirectory: { get: () => '/repo' },
      subprocess: {},
      get: key => key === 'subagents' ? subagents : undefined,
    }
    const adapter = new AntigravityAcpAdapter(resolveConfig(config), ctx, store, {
      statusService,
      sleepCheckIntervalMs: 0,
    })
    const diagnostics = new DiagnosticsService(ctx, { store, adapter, statusService })
    return { store, adapter, diagnostics, statusService, ctx }
  })
}

function fakeSession(sessionId, config, closeLog) {
  return {
    sessionId,
    config,
    configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
    promptCapabilities: { image: true },
    process: { stderrTail: '' },
    staleAfterSleep: false,
    async applySelection() {},
    async *prompt(_blocks, _sig, hooks) {
      hooks?.onFirstActivity?.()
      yield { type: 'text-delta', text: 'ok' }
    },
    async close() { closeLog.push(sessionId) },
    async forceClose() { closeLog.push(sessionId) },
  }
}

async function drain(iter) {
  const out = []
  for await (const chunk of iter) out.push(chunk)
  return out
}

test('BindingStore v1 parses optional sandbox without migration and tolerates invalid values', async () => {
  const storageDomain = createMemoryStorageDomain()
  const domain = await storageDomain.open(bindingDomain)
  await storageDomain.open(modelContextDomain)
  const table = domain.table('bindings')
  const base = {
    agySessionId: 'agy-1', cwd: '/repo', forwardedUserCount: 0, updatedAt: 1,
  }
  await table.put('s1', { ...base, sandbox: true })
  await table.put('s2', { ...base, sandbox: 'not-a-boolean' })
  await table.put('s3', base)
  assert.equal(table.get('s1').sandbox, true)
  assert.equal(table.get('s2').sandbox, undefined)
  assert.equal(table.get('s3').sandbox, undefined)
})

test('effectiveSandbox resolves override > binding > global config and subagents inherit parent', async () => {
  const agent = id => ({ id, session: { id, header: {}, readEvents: async () => [] } })
  const root = agent('root')
  const child = agent('child')
  const { adapter, store, statusService } = await createHarness({
    config: { sandbox: false },
    sessions: [['root', root], ['child', child]],
    subagents: { rootOf: a => a === child ? root : a },
  })
  try {
    assert.equal(adapter.effectiveSandbox('root'), false)
    assert.equal(adapter.canToggleSandbox('root'), true)
    assert.equal(adapter.canToggleSandbox('child'), false)

    adapter.sandboxOverrideBySession.set('root', true)
    assert.equal(adapter.effectiveSandbox('root'), true)
    assert.equal(adapter.effectiveSandbox('child'), true)

    await store.put('root', {
      agySessionId: 'agy-root', cwd: '/repo', forwardedUserCount: 0, sandbox: false, updatedAt: 1,
    })
    adapter.sandboxOverrideBySession.delete('root')
    assert.equal(adapter.effectiveSandbox('root'), false)
    assert.equal(adapter.effectiveSandbox('child'), false)
    assert.equal(statusService.getSnapshot('root').sandbox, false)
  } finally {
    await adapter.dispose()
    statusService.dispose()
    await store.close()
  }
})

test('setSessionSandbox persists pre-selection without binding, guards active turns, and isolates live resets', async () => {
  const agent = id => ({ id, session: { id, header: {}, readEvents: async () => [] } })
  const { adapter, store, diagnostics, statusService } = await createHarness({
    config: { sandbox: false },
    sessions: [['s1', agent('s1')], ['s2', agent('s2')]],
  })
  const closeLog = []
  const originalStart = NativeAcpSession.start
  const starts = []
  NativeAcpSession.start = async params => {
    starts.push({ sessionId: params.sessionId, config: params.config })
    return fakeSession(`agy-${starts.length}`, params.config, closeLog)
  }
  try {
    // Unbound pre-selection: no binding is created, diagnostics reports effective value.
    const first = await adapter.setSessionSandbox('s1', true)
    assert.deepEqual(first, { sessionId: 's1', sandbox: true, hadLiveSession: false })
    assert.equal(adapter.effectiveSandbox('s1'), true)
    assert.equal(store.has('s1'), false)
    assert.equal(statusService.getSnapshot('s1').sandbox, true)
    const diagGet = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics?sessionId=s1'))
    const diagBody = await diagGet.json()
    assert.equal(diagBody.value.session, null)
    assert.equal(diagBody.value.sandbox, true)
    assert.equal(diagBody.value.canToggleSandbox, true)

    // POST setSandbox works for an unbound session.
    const post = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', action: 'setSandbox', enabled: false }),
    }))
    assert.equal(post.status, 200)
    assert.equal((await post.json()).value.sandbox, false)

    const bad = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', action: 'setSandbox', enabled: 'yes' }),
    }))
    assert.equal(bad.status, 400)

    // Bind both sessions and establish two live processes.
    await drain(adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId: 's1',
      messages: [humanMsg('u1', 'hi')],
    }))
    await drain(adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId: 's2',
      messages: [humanMsg('v1', 'hi')],
    }))
    assert.equal(starts.length, 2)
    const oldAgyId = store.get('s1').agySessionId
    const s2Session = adapter.sessions.get('s2')

    // Active turn blocks sandbox toggling with 409.
    adapter.activePrompts.set('s1', 1)
    const conflict = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', action: 'setSandbox', enabled: true }),
    }))
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).code, 'ACP_TURN_IN_PROGRESS')
    adapter.activePrompts.delete('s1')

    // Idle toggle only resets s1 live process and persists sandbox on its binding.
    const toggled = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', action: 'setSandbox', enabled: true }),
    }))
    assert.equal(toggled.status, 200)
    assert.equal((await toggled.json()).value.hadLiveSession, true)
    assert.equal(store.get('s1').sandbox, true)
    assert.deepEqual(closeLog, ['agy-1'])
    assert.equal(adapter.sessions.get('s2'), s2Session)
    assert.equal(statusService.getSnapshot('s1').sandbox, true)

    // Next turn resumes the same agy session id with --sandbox enabled.
    await drain(adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId: 's1',
      messages: [humanMsg('u1', 'hi'), assistantMsg('a1', 'ok'), humanMsg('u2', 'sandboxed')],
    }))
    assert.equal(starts.length, 3)
    assert.equal(starts[2].sessionId, oldAgyId)
    assert.equal(starts[2].config.sandbox, true)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
    statusService.dispose()
    await store.close()
  }
})
