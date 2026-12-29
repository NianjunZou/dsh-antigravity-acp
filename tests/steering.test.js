import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistantMsg = (id, text) => ({ id, role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: 'gemini-4-neon' }, content: [{ type: 'text', text }] })

function createHarness({ makeProcess, initialNextStep = [] } = {}) {
  const sessionId = 'session-steer'
  const bindings = new Map()
  const store = {
    get: async id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const eventListeners = new Set()
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: {}, readEvents: async () => [] },
    inbox: { nextStep: [...initialNextStep] },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/steer' },
    subprocess: {},
    on: (name, fn) => {
      if (name !== 'session/event') return () => {}
      eventListeners.add(fn)
      return () => { eventListeners.delete(fn) }
    },
    get: () => undefined,
  }
  const emitSessionEvent = (session, event) => {
    for (const listener of [...eventListeners]) listener(session, event)
  }
  const statusService = new RuntimeStatusService(ctx)
  const sessionsCreated = []
  const originalStart = NativeAcpSession.start
  NativeAcpSession.start = async params => {
    const proc = makeProcess(sessionsCreated.length, params)
    const session = new NativeAcpSession({
      runtime: {},
      config: params.config,
      ctx,
      agent,
      cwd: params.cwd,
      process: proc,
      session: {
        sessionId: params.sessionId ?? `agy-steer-${sessionsCreated.length}`,
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      },
      onStatusUpdate: patch => statusService.update(sessionId, patch),
      cancelWaitMs: 60,
    })
    sessionsCreated.push({ session, proc })
    return session
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sessionIdleTtlMs: 60_000, statusService })
  const collect = async (messages, signal) => {
    const chunks = []
    for await (const chunk of adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium', sessionId, messages, signal })) {
      chunks.push(chunk)
    }
    return chunks
  }
  return {
    adapter, agent, bindings, sessionsCreated, sessionId, emitSessionEvent, collect,
    restore: () => { NativeAcpSession.start = originalStart },
  }
}

test('steering mid-turn after partial text cancels agy cleanly, keeps warm session, and step 2 forwards only steering message', async () => {
  const promptCalls = []
  const cancelCalls = []
  let resolveStep1

  const h = createHarness({
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt(sid, input) {
        promptCalls.push({ sid, input })
        if (promptCalls.length === 1) {
          h.sessionsCreated[0].session.handleUpdate({
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial answer' } },
          })
          return await new Promise(resolve => { resolveStep1 = resolve })
        }
        h.sessionsCreated[0].session.handleUpdate({
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered reply' } },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } }
      },
      async cancel(sid) {
        cancelCalls.push(sid)
        resolveStep1?.({ stopReason: 'cancelled' })
      },
      async dispose() {},
      async forceTerminate() {},
    }),
  })

  try {
    const chunks1 = []
    const stream1 = h.adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', reasoningEffort: 'medium',
      sessionId: h.sessionId, messages: [humanMsg('u1', 'first question')],
    })
    for await (const chunk of stream1) {
      chunks1.push(chunk)
      if (chunk.type === 'text-delta') {
        h.emitSessionEvent(h.agent.session, {
          type: 'agent/inbox/spliced',
          data: { target: 'next-step', inserted: [humanMsg('u2', 'pivot now')] },
        })
      }
    }
    assert.equal(cancelCalls.length, 1)
    assert.equal(chunks1.at(-1)?.type, 'finish')
    assert.deepEqual(chunks1.at(-1)?.reason, { kind: 'stop' })
    assert.equal(h.sessionsCreated.length, 1)
    assert.equal(Boolean(h.sessionsCreated[0].session.process), true, 'warm process stays alive after clean cancel')
    assert.equal(h.bindings.get(h.sessionId)?.forwardedUserCount, 1)
    assert.equal(h.bindings.get(h.sessionId)?.lastForwardedMessageId, 'u1')

    const chunks2 = await h.collect([
      humanMsg('u1', 'first question'),
      assistantMsg('a1', 'partial answer'),
      humanMsg('u2', 'pivot now'),
    ])
    assert.equal(promptCalls.length, 2)
    assert.equal(h.sessionsCreated.length, 1, 'step 2 reuses the warm ACP session')
    assert.deepEqual(promptCalls[1].input, [{ type: 'text', text: 'pivot now' }])
    assert.equal(chunks2.at(-1)?.type, 'finish')
    assert.deepEqual(chunks2.at(-1)?.reason, { kind: 'stop' })
    assert.equal(h.bindings.get(h.sessionId)?.forwardedUserCount, 2)
    assert.equal(h.bindings.get(h.sessionId)?.lastForwardedMessageId, 'u2')
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('steering mid-turn before any text or reasoning still finishes cleanly with stop (no ACP_EMPTY_RESPONSE or ABORTED)', async () => {
  let resolvePrompt
  const h = createHarness({
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt() {
        setTimeout(() => {
          h.emitSessionEvent(h.agent.session, {
            type: 'agent/inbox/spliced',
            data: { target: 'next-step', inserted: [humanMsg('u2', 'clarify')] },
          })
        }, 10)
        return await new Promise(resolve => { resolvePrompt = resolve })
      },
      async cancel() {
        resolvePrompt?.({ stopReason: 'cancelled' })
      },
      async dispose() {},
      async forceTerminate() {},
    }),
  })
  try {
    const chunks = await h.collect([humanMsg('u1', 'initial')])
    assert.equal(chunks.at(-1)?.type, 'finish')
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('steering queued before process.prompt skips prompt, keeps cursor unadvanced, and step 2 sends both messages together', async () => {
  const promptCalls = []
  const h = createHarness({
    initialNextStep: [humanMsg('u2', 'add detail')],
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt(sid, input) {
        promptCalls.push(input)
        h.sessionsCreated[0].session.handleUpdate({
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'combined ok' } },
        })
        return { stopReason: 'end_turn' }
      },
      async cancel() {},
      async dispose() {},
      async forceTerminate() {},
    }),
  })
  try {
    const chunks1 = await h.collect([humanMsg('u1', 'base request')])
    assert.equal(promptCalls.length, 0)
    assert.deepEqual(chunks1, [{ type: 'finish', reason: { kind: 'stop' } }])
    assert.equal(h.bindings.get(h.sessionId)?.forwardedUserCount, 0)

    h.agent.inbox.nextStep = []
    const chunks2 = await h.collect([humanMsg('u1', 'base request'), humanMsg('u2', 'add detail')])
    assert.equal(promptCalls.length, 1)
    assert.deepEqual(promptCalls[0], [{ type: 'text', text: 'base request\n\nadd detail' }])
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    assert.equal(h.bindings.get(h.sessionId)?.forwardedUserCount, 2)
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('steering when session/cancel times out force-closes wedged process, yields stop, and step 2 reconnects cleanly', async () => {
  let forceClosed = 0
  const promptCalls = []
  const h = createHarness({
    makeProcess: index => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt(sid, input) {
        promptCalls.push({ index, sid, input })
        if (index === 0) {
          setTimeout(() => {
            h.emitSessionEvent(h.agent.session, {
              type: 'agent/inbox/spliced',
              data: { target: 'next-step', inserted: [humanMsg('u2', 'wake up')] },
            })
          }, 10)
          return await new Promise(() => {})
        }
        h.sessionsCreated[1].session.handleUpdate({
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } },
        })
        return { stopReason: 'end_turn' }
      },
      async cancel() {},
      async dispose() {},
      async forceTerminate() { forceClosed += 1 },
    }),
  })
  try {
    const chunks1 = await h.collect([humanMsg('u1', 'hang')])
    assert.deepEqual(chunks1.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    assert.equal(forceClosed, 1)
    assert.equal(h.sessionsCreated[0].session.process, undefined)

    const chunks2 = await h.collect([humanMsg('u1', 'hang'), humanMsg('u2', 'wake up')])
    assert.equal(h.sessionsCreated.length, 2, 'step 2 spawned a fresh process after forceClose')
    assert.deepEqual(promptCalls[1].input, [{ type: 'text', text: 'wake up' }])
    assert.deepEqual(chunks2.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('non-prompt splices (next-turn or non-user source) do not interrupt the active prompt', async () => {
  let cancelCount = 0
  const h = createHarness({
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt(sid) {
        h.emitSessionEvent(h.agent.session, {
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', inserted: [humanMsg('u-later', 'later')] },
        })
        h.emitSessionEvent(h.agent.session, {
          type: 'agent/inbox/spliced',
          data: { target: 'next-step', inserted: [{ id: 'sys-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] }] },
        })
        h.sessionsCreated[0].session.handleUpdate({
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed uninterrupted' } },
        })
        return { stopReason: 'end_turn' }
      },
      async cancel() { cancelCount += 1 },
      async dispose() {},
      async forceTerminate() {},
    }),
  })
  try {
    const chunks = await h.collect([humanMsg('u1', 'run')])
    assert.equal(cancelCount, 0)
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'completed uninterrupted'))
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('hard user AbortSignal still throws ABORTED even if steering also fired', async () => {
  const abortController = new AbortController()
  let resolvePrompt
  const h = createHarness({
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt() {
        setTimeout(() => {
          h.emitSessionEvent(h.agent.session, {
            type: 'agent/inbox/spliced',
            data: { target: 'next-step', inserted: [humanMsg('u2', 'steer')] },
          })
          abortController.abort()
        }, 10)
        return await new Promise(resolve => { resolvePrompt = resolve })
      },
      async cancel() { resolvePrompt?.({ stopReason: 'cancelled' }) },
      async dispose() {},
      async forceTerminate() {},
    }),
  })
  try {
    await assert.rejects(
      () => h.collect([humanMsg('u1', 'hello')], abortController.signal),
      error => error?.code === 'ABORTED',
    )
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})

test('timeline-priority notice does not cancel in-flight turn and forwards cleanly on step 2', async () => {
  const promptCalls = []
  const cancelCalls = []
  const priorityNotice = {
    id: 'tp1',
    role: 'user',
    source: { kind: 'timeline-priority', form: 'notice', summary: 'P0 changed' },
    content: [{ type: 'text', text: 'Timeline priority update: P0 changed.' }],
  }
  const h = createHarness({
    makeProcess: () => ({
      promptCapabilities: { image: false },
      stderrTail: '',
      async prompt(sid, input) {
        promptCalls.push({ sid, input })
        if (promptCalls.length === 1) {
          h.emitSessionEvent(h.agent.session, {
            type: 'agent/inbox/spliced',
            data: { target: 'next-step', inserted: [priorityNotice] },
          })
          h.sessionsCreated[0].session.handleUpdate({
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step1 done' } },
          })
          return { stopReason: 'end_turn' }
        }
        h.sessionsCreated[0].session.handleUpdate({
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'priority handled' } },
        })
        return { stopReason: 'end_turn' }
      },
      async cancel(sid) { cancelCalls.push(sid) },
      async dispose() {},
      async forceTerminate() {},
    }),
  })
  try {
    const chunks1 = await h.collect([humanMsg('u1', 'start task')])
    assert.equal(cancelCalls.length, 0)
    assert.ok(chunks1.some(c => c.type === 'text-delta' && c.text === 'step1 done'))

    const chunks2 = await h.collect([humanMsg('u1', 'start task'), assistantMsg('a1', 'step1 done'), priorityNotice])
    assert.equal(h.sessionsCreated.length, 1, 'step 2 reuses warm session')
    assert.deepEqual(promptCalls[1].input, [{ type: 'text', text: 'Timeline priority update: P0 changed.' }])
    assert.ok(chunks2.some(c => c.type === 'text-delta' && c.text === 'priority handled'))
    assert.equal(h.bindings.get(h.sessionId)?.lastForwardedMessageId, 'tp1')
    assert.equal(h.bindings.get(h.sessionId)?.forwardedUserCount, 2)
  } finally {
    h.restore()
    await h.adapter.dispose()
  }
})
