import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { forkEventDigest, forkPrefixMatches, forkPromptCursor, inheritedForkCount } from '../src/host/fork-source.js'
import { isSubagentSession } from '../src/host/model-utils.js'
import { NativeAcpSession } from '../src/host/native-session.js'

const humanMsg = (id, text) => ({
  id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
})
const assistantMsg = (id, text) => ({
  id, role: 'assistant', content: [{ type: 'text', text }],
})
const userEvent = message => ({ seq: 0, time: 0, type: 'user/message', data: message })
const assistantEvent = message => ({ seq: 1, time: 1, type: 'assistant/message', data: message })

test('fork-source helpers: seeded sessions only, prompt cursor, prefix matching', () => {
  assert.equal(inheritedForkCount({ header: { isSeeded: true }, inheritedEventCount: 4 }), 4)
  assert.equal(inheritedForkCount({ header: { isSeeded: false }, inheritedEventCount: 4 }), undefined)
  assert.equal(inheritedForkCount({ header: { isSeeded: true }, inheritedEventCount: 0 }), undefined)

  const u1 = humanMsg('u1', 'one')
  const a1 = assistantMsg('a1', 'ok')
  const u2 = humanMsg('u2', 'two')
  const events = [userEvent(u1), assistantEvent(a1), userEvent(u2)]
  assert.deepEqual(forkPromptCursor(events, m => m.role === 'user'), { promptCount: 2, lastPromptId: 'u2' })
  assert.deepEqual(forkPromptCursor([], () => true), { promptCount: 0 })

  const parentEvents = events.map((event, seq) => ({ ...event, seq }))
  assert.equal(forkPrefixMatches(events.map((e, seq) => ({ ...e, seq })), parentEvents, 3), true)
  assert.equal(forkPrefixMatches(events.map((e, seq) => ({ ...e, seq })), parentEvents.slice(0, 2), 3), false)
  const changed = parentEvents.map((e, i) => i === 2 ? { ...e, data: humanMsg('u2', 'different') } : e)
  assert.equal(forkPrefixMatches(events.map((e, seq) => ({ ...e, seq })), changed, 3), false)
  assert.equal(forkEventDigest(events[0]), forkEventDigest({ ...events[0], seq: 99 }), 'seq is positional, not part of the digest')
})

function createForkHarness() {
  const cwd = '/repo/fork'
  const parentId = 'session-parent'
  const childId = 'session-child'
  const u1 = humanMsg('u1', 'first')
  const a1 = assistantMsg('a1', 'first answer')
  const u2 = humanMsg('u2', 'second')
  const a2 = assistantMsg('a2', 'second answer')
  const u3 = humanMsg('u3', 'forked question')
  const inheritedEvents = [
    { seq: 0, time: 1, type: 'user/message', data: u1 },
    { seq: 1, time: 2, type: 'assistant/message', data: a1 },
    { seq: 2, time: 3, type: 'user/message', data: u2 },
    { seq: 3, time: 4, type: 'assistant/message', data: a2 },
  ]
  const messages = [u1, a1, u2, a2, u3]
  const bindings = new Map([[parentId, {
    agySessionId: 'agy-parent',
    cwd,
    forwardedUserCount: 2,
    lastForwardedMessageId: 'u2',
    lastAgyModel: 'gemini-4-neon',
    lastReasoningEffort: 'medium',
  }]])
  const store = {
    get: async id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    hasSnapshot: id => bindings.has(id),
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const sessionQuery = {
    async readEvent({ sessionId, seq }) {
      if (sessionId !== parentId) throw new Error('unknown session')
      return { target: inheritedEvents[seq], events: inheritedEvents.slice(Math.max(0, seq - 1), seq + 1) }
    },
    async readSession(sessionId) {
      if (sessionId !== parentId) throw new Error('unknown session')
      return { events: inheritedEvents }
    },
  }
  const childSession = {
    id: childId,
    header: { isSeeded: true },
    inheritedEventCount: inheritedEvents.length,
    snapshotEvents: () => inheritedEvents,
    requestHeader: () => undefined,
    readEvents: async () => inheritedEvents,
  }
  const agent = {
    id: childId,
    session: childSession,
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === childId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => cwd },
    subprocess: {},
    get: name => (name === 'sessionQuery' ? sessionQuery : undefined),
  }
  return { cwd, parentId, childId, u1, a1, u2, a2, u3, messages, bindings, store, ctx, agent, inheritedEvents }
}

test('a DSH fork child is bound to an agy session/fork of the matched parent and forwards only the new prompt', async () => {
  const h = createForkHarness()
  const starts = []
  const applied = []
  const prompted = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return {
      sessionId: 'agy-child-fork',
      configOptions: [],
      promptCapabilities: { image: true },
      process: { stderrTail: '' },
      disconnected: undefined,
      staleAfterSleep: false,
      async applySelection(model, effort) { applied.push([model, effort]) },
      async *prompt(blocks, signal, hooks) {
        prompted.push(blocks)
        hooks?.onFirstActivity?.()
        yield { type: 'text-delta', text: 'forked ok' }
      },
      async close() {},
      async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      sessionId: h.childId,
      messages: h.messages,
    })) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'forked ok'))
    assert.equal(starts.length, 1)
    assert.equal(starts[0].forkFromSessionId, 'agy-parent')
    assert.equal(starts[0].sessionId, undefined)
    assert.deepEqual(applied, [['gemini-4-neon', 'medium']])
    assert.deepEqual(prompted[0].map(block => block.text), ['forked question'])
    const childBinding = h.bindings.get(h.childId)
    assert.equal(childBinding.agySessionId, 'agy-child-fork')
    assert.equal(childBinding.forwardedUserCount, 3)
    assert.equal(childBinding.lastForwardedMessageId, 'u3')
    assert.equal(childBinding.forkedFrom.sessionId, h.parentId)
    assert.equal(childBinding.forkedFrom.agySessionId, 'agy-parent')
    assert.equal(Number.isSafeInteger(childBinding.forkedFrom.at), true)
    assert.equal(h.bindings.get(h.parentId).agySessionId, 'agy-parent', 'the parent binding is untouched')
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('a forked session with no matching Antigravity parent fails with ACP_FORK_SOURCE_NOT_FOUND', async () => {
  const h = createForkHarness()
  h.bindings.clear()
  const originalStart = NativeAcpSession.start
  let startCalled = 0
  NativeAcpSession.start = async () => { startCalled += 1; throw new Error('must not start') }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
          sessionId: h.childId, messages: h.messages,
        })) { /* drain */ }
      },
      error => error?.code === 'ACP_FORK_SOURCE_NOT_FOUND',
    )
    assert.equal(startCalled, 0)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('a side conversation fork uses its parentSession header directly', async () => {
  const h = createForkHarness()
  h.agent.session.header = { isSeeded: true, origin: 'side', parentSession: h.parentId }
  // No sessionQuery matching is needed for a side child.
  h.ctx.get = () => undefined
  const starts = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return {
      sessionId: 'agy-side-fork', configOptions: [], promptCapabilities: { image: true },
      process: { stderrTail: '' }, disconnected: undefined, staleAfterSleep: false,
      async applySelection() {}, async *prompt() {}, async close() {}, async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    for await (const _chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
      sessionId: h.childId, messages: h.messages,
    })) { /* drain */ }
    assert.equal(starts[0].forkFromSessionId, 'agy-parent')
    assert.equal(h.bindings.get(h.childId).agySessionId, 'agy-side-fork')
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

function createForkAcpChild(setup) {
  return import('node:stream').then(async ({ PassThrough, Readable }) => {
    const { agent: acpAgent, ndJsonStream } = await import('@agentclientprotocol/sdk')
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let resolveDone
    const done = new Promise(resolve => { resolveDone = resolve })
    let exited = false
    const app = acpAgent({ name: 'fake-agy-fork' })
    setup(app)
    const connection = app.connect(ndJsonStream(new WritableStream({
      write(chunk) { return new Promise((resolve, reject) => stdout.write(chunk, err => err ? reject(err) : resolve())) },
      close() { stdout.end() },
      abort() { stdout.destroy() },
    }), Readable.toWeb(stdin)))
    stdin.on('end', () => { if (exited) return; exited = true; connection.close(); stdout.end(); stderr.end(); resolveDone({ exitCode: 0, signal: null }) })
    return {
      stdin, stdout, stderr, done,
      terminate() { if (exited) return; exited = true; connection.close(); stdout.end(); stderr.end(); resolveDone({ exitCode: null, signal: 'SIGTERM' }) },
      waitForExit(signal) { if (exited) return Promise.resolve(true); return new Promise(resolve => { const onDone = () => resolve(true); const onAbort = () => resolve(false); void done.then(onDone, onDone); signal?.addEventListener('abort', onAbort, { once: true }) }) },
    }
  })
}

test('NativeAcpSession.start calls ACP session/fork for forkFromSessionId and rejects when the capability is absent', async () => {
  const { methods } = await import('@agentclientprotocol/sdk')
  let forkParams
  const child = await createForkAcpChild(app => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } }))
    app.request({ method: 'session/fork' }, ({ params }) => {
      forkParams = params
      return { sessionId: 'agy-forked-1', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] }
    })
  })
  const session = await NativeAcpSession.start({
    runtime: { resolveExecutable: async bin => bin, spawn: () => child },
    config: resolveConfig({}),
    agent: { id: 'fork-session' },
    approval: undefined,
    cwd: '/repo/fork',
    forkFromSessionId: 'agy-parent',
  })
  try {
    assert.equal(forkParams.sessionId, 'agy-parent')
    assert.equal(forkParams.cwd, '/repo/fork')
    assert.deepEqual(forkParams.mcpServers, [])
    assert.equal(session.sessionId, 'agy-forked-1')
  } finally {
    await session.close()
  }

  const noForkChild = await createForkAcpChild(app => {
    app.onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } }))
  })
  await assert.rejects(
    () => NativeAcpSession.start({
      runtime: { resolveExecutable: async bin => bin, spawn: () => noForkChild },
      config: resolveConfig({}),
      agent: { id: 'fork-session-2' },
      approval: undefined,
      cwd: '/repo/fork',
      forkFromSessionId: 'agy-parent',
    }),
    error => error?.code === 'ACP_FORK_UNSUPPORTED',
  )
})

test('an earlier DSH fork cut is rejected because agy session/fork only forks the whole parent session', async () => {
  const h = createForkHarness()
  const later = [...h.inheritedEvents,
    { seq: 4, time: 5, type: 'user/message', data: humanMsg('u4', 'later prompt') },
    { seq: 5, time: 6, type: 'assistant/message', data: assistantMsg('a4', 'later answer') },
  ]
  h.ctx.get = name => (name === 'sessionQuery'
    ? {
        async readEvent({ seq }) { return { target: h.inheritedEvents[seq], events: h.inheritedEvents.slice(Math.max(0, seq - 1), seq + 1) } },
        async readSession() { return { events: later } },
      }
    : undefined)
  const originalStart = NativeAcpSession.start
  let startCalled = 0
  NativeAcpSession.start = async () => { startCalled += 1; throw new Error('must not start') }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
          sessionId: h.childId, messages: h.messages,
        })) { /* drain */ }
      },
      error => error?.code === 'ACP_FORK_POINT_UNSUPPORTED',
    )
    assert.equal(startCalled, 0)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('a worktree fork with a new cwd still matches its parent binding by inherited prefix', async () => {
  const h = createForkHarness()
  h.ctx.workingDirectory = { get: () => '/repo/worktree-new' }
  const starts = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    starts.push(params)
    return {
      sessionId: 'agy-worktree-fork', configOptions: [], promptCapabilities: { image: true },
      process: { stderrTail: '' }, disconnected: undefined, staleAfterSleep: false,
      async applySelection() {}, async *prompt() {}, async close() {}, async forceClose() {},
    }
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    for await (const _chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
      sessionId: h.childId, messages: h.messages,
    })) { /* drain */ }
    assert.equal(starts[0].forkFromSessionId, 'agy-parent')
    assert.equal(starts[0].cwd, '/repo/worktree-new')
    assert.equal(h.bindings.get(h.childId).cwd, '/repo/worktree-new')
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('DSH 0.4.x origin: "rewind" seeded child is not classified as subagent and rejects historical cuts with ACP_FORK_POINT_UNSUPPORTED', async () => {
  const h = createForkHarness()
  h.agent.session.header = { isSeeded: true, origin: 'rewind', parentSession: h.parentId }
  assert.equal(isSubagentSession(h.agent, h.ctx), false)

  const later = [...h.inheritedEvents,
    { seq: 4, time: 5, type: 'user/message', data: humanMsg('u4', 'later prompt') },
    { seq: 5, time: 6, type: 'assistant/message', data: assistantMsg('a4', 'later answer') },
  ]
  h.ctx.get = name => (name === 'sessionQuery'
    ? {
        async readEvent({ seq }) {
          const slice = later.slice(Math.max(0, seq), seq + 65)
          return { target: later[seq], events: slice }
        },
        async readSession() { return { events: later } },
      }
    : undefined)
  const originalStart = NativeAcpSession.start
  let startCalled = 0
  NativeAcpSession.start = async () => { startCalled += 1; throw new Error('must not start') }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), h.ctx, h.store, { sessionIdleTtlMs: 0 })
  try {
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
          sessionId: h.childId, messages: h.messages,
        })) { /* drain */ }
      },
      error => error?.code === 'ACP_FORK_POINT_UNSUPPORTED',
    )
    assert.equal(startCalled, 0)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})
