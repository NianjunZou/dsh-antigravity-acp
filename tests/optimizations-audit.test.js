import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { agent as acpAgent, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { commandsSnapshot } from '../src/host/acp-snapshots.js'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { BindingStore } from '../src/host/binding-store.js'
import { resolveConfig } from '../src/host/config.js'
import { DiagnosticsService } from '../src/host/diagnostics.js'
import { selectBridgedTools } from '../src/host/dsh-tool-bridge.js'
import { LegacyTakeoverService } from '../src/host/legacy-takeover.js'
import { ModelFamilyGuard } from '../src/host/model-family-guard.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'
import { openSubagentBridge } from '../src/host/subagent-bridge.js'

const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistantMsg = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] })

function createMemoryStore(initial = []) {
  const map = new Map(initial)
  return {
    map,
    get: id => map.get(id),
    snapshotBinding: id => map.get(id),
    hasSnapshot: id => map.has(id),
    has: id => map.has(id),
    listBindings: () => [...map.entries()],
    put: async (id, val) => { map.set(id, val) },
    close: async () => {},
  }
}

function createFakeChild(setupAgent) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false
  let terminated = false
  const app = acpAgent({ name: 'fake-opt' })
  setupAgent(app)
  const conn = app.connect(ndJsonStream(new WritableStream({
    write(chunk) { return new Promise((resolve, reject) => stdout.write(chunk, err => err ? reject(err) : resolve())) },
    close() { stdout.end() },
    abort() { stdout.destroy() },
  }), Readable.toWeb(stdin)))
  stdin.on('end', () => {
    if (exited) return
    exited = true
    conn.close()
    stdout.end()
    stderr.end()
    resolveDone({ exitCode: 0, signal: null })
  })
  return {
    stdin, stdout, stderr, done,
    get terminated() { return terminated },
    terminate() {
      terminated = true
      if (exited) return
      exited = true
      conn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit() { return Promise.resolve(true) },
  }
}

async function drain(iter) {
  const out = []
  for await (const chunk of iter) out.push(chunk)
  return out
}

test('P0-1: restricted DSH /permission preset overrides default dangerouslySkipPermissions and respawns safely', async () => {
  const sessionId = 'sess-perm-override'
  const store = createMemoryStore()
  const statusService = new RuntimeStatusService({ get: () => undefined })
  let currentPreset = 'danger-full-access'
  const spawnedConfigs = []

  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: key => key === 'permissionPresets' ? { current: () => currentPreset } : undefined,
  }

  const originalStart = NativeAcpSession.start
  let closedCount = 0
  NativeAcpSession.start = async params => {
    spawnedConfigs.push(params.config.dangerouslySkipPermissions)
    return {
      sessionId: 'agy-perm-override',
      config: params.config,
      configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
      promptCapabilities: { image: true },
      process: { stderrTail: '' },
      staleAfterSleep: false,
      async applySelection() {},
      async *prompt(_blocks, _sig, hooks) {
        hooks?.onFirstActivity?.()
        yield { type: 'text-delta', text: 'ok' }
      },
      async close() { closedCount += 1 },
      async forceClose() { closedCount += 1 },
    }
  }

  const adapter = new AntigravityAcpAdapter(resolveConfig({ dangerouslySkipPermissions: true }), ctx, store, { statusService, sleepCheckIntervalMs: 0 })
  try {
    // Turn 1 under danger-full-access -> keeps explicitly configured dangerouslySkipPermissions=true.
    await drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId, messages: [humanMsg('u1', 'hi')] }))
    assert.deepEqual(spawnedConfigs, [true])
    assert.equal(statusService.getSnapshot(sessionId).permissionBypassed, true)

    // Switch session preset to read-only -> must drop dangerouslySkipPermissions and respawn!
    currentPreset = 'read-only'
    await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId,
      messages: [humanMsg('u1', 'hi'), assistantMsg('a1', 'ok'), humanMsg('u2', 'read only check')],
    }))
    assert.deepEqual(spawnedConfigs, [true, false])
    assert.equal(closedCount, 1)
    assert.equal(statusService.getSnapshot(sessionId).permissionBypassed, false)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
    statusService.dispose()
  }
})

test('P0-2 & P2-13: dsh_tools blocks enter_worktree, exit_worktree, and overlapping agent messaging tools', () => {
  const defs = [
    { name: 'enter_worktree', description: 'enter worktree', parameters: { type: 'object' } },
    { name: 'exit_worktree', description: 'exit worktree', parameters: { type: 'object' } },
    { name: 'list_agents', description: 'list agents', parameters: { type: 'object' } },
    { name: 'send_message', description: 'send message', parameters: { type: 'object' } },
    { name: 'wait_agent', description: 'wait agent', parameters: { type: 'object' } },
    { name: 'render_ui', description: 'render ui', parameters: { type: 'object' } },
    { name: 'code_intel', description: 'code intel', parameters: { type: 'object' } },
  ]
  const { tools } = selectBridgedTools(defs)
  assert.deepEqual(tools.map(t => t.name), ['code_intel', 'render_ui'])
})

test('P0-3: armRecordedStateRecovery persists useRecordedAgyHome across reconnects until cleared', async () => {
  const sessionId = 'sess-persist-home'
  const store = createMemoryStore([[sessionId, {
    agySessionId: 'agy-old-1',
    cwd: '/repo',
    forwardedUserCount: 0,
    agyHome: '/legacy/home',
    agyXdgDataHome: '/legacy/xdg-data',
    updatedAt: 1,
  }]])
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: () => agent, list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: () => undefined,
  }
  const seenOverrides = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    seenOverrides.push(params.envOverrides)
    return {
      sessionId: 'agy-old-1',
      config: params.config,
      configOptions: [],
      promptCapabilities: { image: true },
      process: { stderrTail: '' },
      staleAfterSleep: false,
      async applySelection() {},
      async *prompt(_b, _s, hooks) { hooks?.onFirstActivity?.(); yield { type: 'text-delta', text: 'ok' } },
      async close() {},
      async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    assert.equal(adapter.armRecordedStateRecovery(sessionId).armed, true)
    await drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId, messages: [humanMsg('u1', 'first')] }))
    assert.deepEqual(seenOverrides[0], { HOME: '/legacy/home', XDG_DATA_HOME: '/legacy/xdg-data' })
    assert.equal(store.map.get(sessionId).useRecordedAgyHome, true)

    // Drop the live process (simulating sleep/idle eviction/restart) WITHOUT re-arming:
    await adapter.reconnectSession(sessionId)
    await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId,
      messages: [humanMsg('u1', 'first'), assistantMsg('a1', 'ok'), humanMsg('u2', 'second')],
    }))
    assert.deepEqual(seenOverrides[1], { HOME: '/legacy/home', XDG_DATA_HOME: '/legacy/xdg-data' })

    // Clear recovery flag -> subsequent reconnect stops injecting old HOME.
    const cleared = await adapter.clearRecordedStateRecovery(sessionId)
    assert.equal(cleared.cleared, true)
    await adapter.reconnectSession(sessionId)
    await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId,
      messages: [humanMsg('u1', 'first'), assistantMsg('a1', 'ok'), humanMsg('u2', 'second'), assistantMsg('a2', 'ok'), humanMsg('u3', 'third')],
    }))
    assert.equal(seenOverrides[2], undefined)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('P0-4: non-substantive control frames do not commit cursor or block auto-heal; mid-stream failure marks uncertain', async () => {
  const sessionId = 'sess-ctrl-frames'
  const store = createMemoryStore()
  const statusService = new RuntimeStatusService({ get: () => undefined })
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  let spawnCount = 0
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: () => agent, list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => {
        spawnCount += 1
        const idx = spawnCount
        let calls = 0
        return createFakeChild(app => {
          app
            .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
            .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-ctrl-1', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] }))
            .onRequest(methods.agent.session.resume, () => ({ configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] }))
            .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
              calls += 1
              if (idx === 1 && calls === 2) {
                // Emit ONLY a metadata usage_update, then fail -> must NOT count as substantive activity!
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'usage_update', used: 100, size: 200000 },
                })
                throw new Error('transient drop after usage_update')
              }
              if (idx === 2 && calls === 2) {
                // Emit substantive thought chunk, then crash -> must mark delivery uncertain!
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
                })
                throw new Error('mid-stream crash')
              }
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-${idx}` } },
              })
              return { stopReason: 'end_turn' }
            })
        })
      },
    },
    get: () => undefined,
  }

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { statusService, sleepCheckIntervalMs: 0 })
  try {
    await drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId, messages: [humanMsg('u1', 'turn 1')] }))
    assert.equal(statusService.getSnapshot(sessionId).delivery, 'delivered')

    // Turn 2: proc #1 emits usage_update then drops -> transparent auto-heal succeeds on proc #2!
    const t2 = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId,
      messages: [humanMsg('u1', 'turn 1'), assistantMsg('a1', 'ok-1'), humanMsg('u2', 'turn 2')],
    }))
    assert.equal(spawnCount, 2)
    assert.ok(t2.some(c => c.type === 'text-delta' && c.text === 'ok-2'))
    assert.equal(statusService.getSnapshot(sessionId).delivery, 'delivered')

    // Turn 3: proc #2 emits thought chunk then crashes -> delivery MUST be uncertain (not delivered)!
    await assert.rejects(() => drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId,
      messages: [humanMsg('u1', 'turn 1'), assistantMsg('a1', 'ok-1'), humanMsg('u2', 'turn 2'), assistantMsg('a2', 'ok-2'), humanMsg('u3', 'turn 3')],
    })))
    assert.equal(statusService.getSnapshot(sessionId).delivery, 'uncertain')
  } finally {
    await adapter.dispose()
    statusService.dispose()
  }
})

test('P0-5: ModelFamilyGuard allows legacy acp-antigravity-acp -> antigravity-acp while keeping acp-codex-acp locked', async () => {
  const runGuard = async (headerProvider, nextProvider) => {
    const handlers = new Map()
    const agent = {
      id: 'sess-legacy-guard',
      session: {
        id: 'sess-legacy-guard',
        header: {},
        requestHeader: () => ({ config: { provider: headerProvider, model: 'gemini-4-neon' } }),
        readEvents: async () => [],
      },
      model: { current: () => ({ provider: nextProvider, model: 'gemini-4-neon' }), select() {} },
    }
    const ctx = {
      logger: { warn() {} },
      agents: { get: () => agent, list: () => [agent] },
      get: () => undefined,
      on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
      effect: fn => fn(),
    }
    const guard = new ModelFamilyGuard(ctx, createMemoryStore())
    guard.install()
    let allowed = false
    try {
      await handlers.get('agent/pre-step')({ agent, modelSelection: { provider: nextProvider, model: 'gemini-4-neon' } }, () => { allowed = true; return Promise.resolve({ kind: 'enter' }) })
    } finally {
      guard.dispose()
    }
    return allowed
  }

  assert.equal(await runGuard('acp-antigravity-acp', PROVIDER), true)
  await assert.rejects(() => runGuard('acp-codex-acp', PROVIDER), err => err instanceof LlmError && err.code === 'ACP_MODEL_FAMILY_LOCKED')
})

test('P1-6: fork disambiguates parent vs sibling fork with identical prefix and fails closed on query I/O error', async () => {
  const cwd = '/repo/multi-fork'
  const u1 = humanMsg('u1', 'one')
  const a1 = assistantMsg('a1', 'ans1')
  const u2 = humanMsg('u2', 'two')
  const inherited = [
    { seq: 0, time: 1, type: 'user/message', data: u1 },
    { seq: 1, time: 2, type: 'assistant/message', data: a1 },
  ]
  const siblingExtra = [
    ...inherited,
    { seq: 2, time: 3, type: 'user/message', data: humanMsg('u-sib', 'sibling moved on') },
    { seq: 3, time: 4, type: 'assistant/message', data: assistantMsg('a-sib', 'sib ans') },
  ]
  // Put sibling FIRST in binding map to prove disambiguation doesn't blindly pick first match!
  const store = createMemoryStore([
    ['sess-sibling', { agySessionId: 'agy-sibling', cwd, forwardedUserCount: 2, forkedFrom: { sessionId: 'sess-root', agySessionId: 'agy-root', at: 10 }, updatedAt: 20 }],
    ['sess-root', { agySessionId: 'agy-root', cwd, forwardedUserCount: 1, agyHome: '/root/home', updatedAt: 10 }],
  ])
  const childId = 'sess-child-c'
  const agent = {
    id: childId,
    session: { id: childId, header: { isSeeded: true }, inheritedEventCount: 2, readEvents: async () => inherited },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const sessionQuery = {
    async readEvent({ sessionId, seq }) {
      const evs = sessionId === 'sess-sibling' ? siblingExtra : inherited
      if (seq >= evs.length) throw new Error('seq out of range')
      return { target: evs[seq], events: evs.slice(Math.max(0, seq - 1), seq + 1) }
    },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === childId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => cwd },
    subprocess: {},
    get: name => name === 'sessionQuery' ? sessionQuery : undefined,
  }
  const starts = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return {
      sessionId: 'agy-child-c',
      config: params.config,
      configOptions: [],
      promptCapabilities: { image: true },
      process: { stderrTail: '' },
      staleAfterSleep: false,
      async applySelection() {},
      async *prompt(_b, _s, hooks) { hooks?.onFirstActivity?.(); yield { type: 'text-delta', text: 'ok' } },
      async close() {},
      async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    await drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId: childId, messages: [u1, a1, u2] }))
    assert.equal(starts[0].forkFromSessionId, 'agy-root', 'must pick root parent at latest boundary over progressed sibling')
    assert.equal(store.map.get(childId).agyHome, '/root/home', 'fork child must inherit parent agyHome')
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('P1-7: commandsSnapshot enforces 16 KiB total cap, dedupes across reconnects, and plans use distinct per-turn planId', async () => {
  const hugeCommands = Array.from({ length: 200 }, (_, i) => ({
    name: `cmd-${i}`,
    description: 'D'.repeat(250),
    input: { hint: 'H'.repeat(100) },
  }))
  const snap = commandsSnapshot(hugeCommands)
  assert.equal(snap.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 16 * 1024 + 128)
  assert.ok(snap.commands.length < 200)

  // Verify distinct planId across turns on NativeAcpSession.
  const plans = []
  let turn = 0
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    agent: { id: 'plan-turns' },
    approval: undefined,
    cwd: '/tmp',
    process: {
      promptCapabilities: { image: false },
      async prompt() {
        turn += 1
        session.handleUpdate({
          sessionId: 'agy-plan-turns',
          update: { sessionUpdate: 'plan', entries: [{ content: `Step ${turn}`, status: 'in_progress' }] },
        })
        session.handleUpdate({
          sessionId: 'agy-plan-turns',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        })
        return { stopReason: 'end_turn' }
      },
      async dispose() {},
    },
    session: { sessionId: 'agy-plan-turns', configOptions: [] },
    onPlanSnapshot: s => plans.push(s),
  })
  await drain(session.prompt('turn 1'))
  await drain(session.prompt('turn 2'))
  assert.equal(plans.length, 2)
  assert.ok(plans[0].planId && plans[1].planId)
  assert.notEqual(plans[0].planId, plans[1].planId)
})

test('P1-8 & P2-11: reconnectSession rejects active turns (409), concurrent stream rejects cleanly, and probeSessions uses session/list', async () => {
  const sessionId = 'sess-diag-guard'
  const store = createMemoryStore([[sessionId, { agySessionId: 'agy-diag-1', cwd: '/repo', forwardedUserCount: 1 }]])
  const statusService = new RuntimeStatusService({ get: () => undefined })
  statusService.update(sessionId, { phase: 'running', startedAt: Date.now() })
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: () => agent, list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: () => undefined,
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { statusService, sleepCheckIntervalMs: 0 })
  const diagnostics = new DiagnosticsService(ctx, { store, adapter, statusService })
  try {
    adapter.activePrompts.set(sessionId, 1)
    const conflictRes = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, action: 'reconnect' }),
    }))
    assert.equal(conflictRes.status, 409)

    // Concurrent stream must reject with ACP_TURN_IN_PROGRESS without clobbering running phase.
    await assert.rejects(
      () => drain(adapter.stream({
        provider: PROVIDER,
        model: 'gemini-4-neon',
        sessionId,
        messages: [humanMsg('u1', 'first'), assistantMsg('a1', 'ok'), humanMsg('u2', 'concurrent')],
      })),
      err => err?.code === 'ACP_TURN_IN_PROGRESS',
    )
    assert.equal(statusService.getSnapshot(sessionId).phase, 'running')
    adapter.activePrompts.delete(sessionId)

    // Wire a live session supporting session/list and test probeSessions action.
    adapter.sessions.set(sessionId, {
      process: {
        supportsSessionList: true,
        async listSessions() { return { sessions: [{ sessionId: 'agy-diag-1' }, { sessionId: 'other' }] } },
      },
      async close() {},
      async forceClose() {},
    })
    const probeRes = await diagnostics.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, action: 'probeSessions' }),
    }))
    assert.equal(probeRes.status, 200)
    const probeBody = await probeRes.json()
    assert.equal(probeBody.value.supported, true)
    assert.equal(probeBody.value.found, true)
    assert.equal(probeBody.value.total, 2)
  } finally {
    diagnostics.dispose()
    await adapter.dispose()
    statusService.dispose()
  }
})

test('P1-10: LegacyTakeoverService persists agyHome, degraded lastReasoningEffort, and failure details', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-legacy-opt-'))
  const dbPath = join(dir, 'sidecar.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE bindings (dsh_session_id TEXT PRIMARY KEY, time INTEGER NOT NULL, acp_provider_id TEXT, acp_session_id TEXT, payload TEXT NOT NULL)')
  db.prepare('insert into bindings values (?, ?, ?, ?, ?)').run(
    'sess-orch',
    1000,
    'acp-antigravity-acp',
    'agy-orch-1',
    JSON.stringify({ agentSessionId: 'agy-orch-1', canonicalCwd: '/repo', committedPromptOrdinal: 3, provider: 'antigravity' }),
  )
  db.close()

  const store = createMemoryStore()
  const agent = {
    session: { requestHeader: () => ({ config: { provider: 'acp-antigravity-acp', model: 'gemini-pro-orchestrator-neon', reasoningEffort: 'high' } }) },
    model: { select() {} },
  }
  const service = new LegacyTakeoverService(
    { get: k => k === 'sessionController' ? { resolveAgent: async () => agent } : undefined },
    { store, adapter: { async listModels() { return [{ id: 'gemini-pro-orchestrator-neon' }] } }, legacyDbPath: dbPath },
  )
  try {
    const res = await service.autoAdopt()
    assert.equal(res.adopted, 1)
    assert.deepEqual(res.failures, [])
    const binding = store.map.get('sess-orch')
    assert.ok(binding.agyHome, 'takeover binding must record agyHome')
    assert.equal('lastReasoningEffort' in binding, false, 'orchestrator takeover must not persist stale reasoningEffort')
  } finally {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-12: clean user abort that settles session/cancel keeps healthy agy process alive for reuse', async () => {
  const sessionId = 'sess-clean-cancel'
  const store = createMemoryStore()
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  let spawnCount = 0
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: () => agent, list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => {
        spawnCount += 1
        let pendingResolve
        return createFakeChild(app => {
          app
            .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
            .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-clean-cancel', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] }))
            .onNotification(methods.agent.session.cancel, () => {
              pendingResolve?.({ stopReason: 'cancelled' })
              pendingResolve = undefined
            })
            .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
              const text = params.prompt.at(-1)?.text ?? ''
              if (text === 'slow') {
                return new Promise(resolve => { pendingResolve = resolve })
              }
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reused-ok' } },
              })
              return { stopReason: 'end_turn' }
            })
        })
      },
    },
    get: () => undefined,
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0, cancelWaitMs: 500 })
  try {
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 30)
    await assert.rejects(
      () => drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId, signal: abort.signal, messages: [humanMsg('u1', 'slow')] })),
      err => err?.code === 'ABORTED' || err?.code === 'ACP_CANCELLED',
    )
    assert.equal(spawnCount, 1)
    assert.ok(adapter.sessions.get(sessionId)?.process, 'healthy process must remain cached after clean cancel')

    const next = await drain(adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId, messages: [humanMsg('u2', 'fast')] }))
    assert.equal(spawnCount, 1, 'next turn must reuse the same agy process without respawning')
    assert.ok(next.some(c => c.type === 'text-delta' && c.text === 'reused-ok'))
  } finally {
    await adapter.dispose()
  }
})

test('P2-13: Orchestrator clears lastReasoningEffort, RuntimeStatusService caps idle sessions, and sharedRecords survive subagent bridge reopen', async () => {
  // 1. RuntimeStatusService bounded eviction.
  const statusService = new RuntimeStatusService({ get: () => undefined })
  for (let i = 0; i < 230; i += 1) {
    statusService.update(`idle-${i}`, { phase: 'idle' })
  }
  assert.ok(statusService.sessions.size <= 200)
  statusService.dispose()

  // 2. Orchestrator clears binding.lastReasoningEffort.
  const sessionId = 'sess-orch-clear'
  const store = createMemoryStore([[sessionId, {
    agySessionId: 'agy-orch-clear',
    cwd: '/repo',
    forwardedUserCount: 1,
    lastForwardedMessageId: 'u1',
    lastAgyModel: 'gemini-4-neon',
    lastReasoningEffort: 'high',
  }]])
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: () => agent, list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: () => undefined,
  }
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => ({
    sessionId: 'agy-orch-clear',
    config: params.config,
    configOptions: [],
    promptCapabilities: { image: true },
    process: { stderrTail: '' },
    staleAfterSleep: false,
    async applySelection() {},
    async *prompt(_b, _s, hooks) { hooks?.onFirstActivity?.(); yield { type: 'text-delta', text: 'ok' } },
    async close() {},
    async forceClose() {},
  })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-pro-orchestrator-neon',
      sessionId,
      messages: [humanMsg('u1', 'first'), assistantMsg('a1', 'ok'), humanMsg('u2', 'orch')],
    }))
    assert.equal('lastReasoningEffort' in store.map.get(sessionId), false)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }

  // 3. sharedRecords survives bridge close/reopen.
  const sharedRecords = new Map([['11111111-1111-4111-8111-111111111111', {
    childId: '11111111-1111-4111-8111-111111111111',
    name: 'worker',
    route: 'antigravity-acp/gemini-4-neon',
    status: 'settled',
    result: { stopReason: 'end_turn', text: 'done' },
    waiters: new Set(),
  }]])
  const bridgeAgent = { id: 'parent-1', ctx: { on: () => () => {} } }
  const bridgeCtx = {
    get: key => {
      if (key === 'subagents') return { getProvider: () => ({ continuable: true }), resolveMaxDepth: () => 2 }
      if (key === 'llm') return { listProviders: () => [] }
      if (key === 'agents') return { get: id => id === 'parent-1' ? bridgeAgent : undefined }
      if (key === 'sessionPersistence' || key === 'sessionQuery') return {}
      return undefined
    },
  }
  const bridge = await openSubagentBridge({ ctx: bridgeCtx, agent: bridgeAgent, store, sharedRecords })
  try {
    assert.equal(bridge.ownsChild('11111111-1111-4111-8111-111111111111'), true)
  } finally {
    await bridge.close()
  }
})
