import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test, { after, before } from 'node:test'
import { agent as acpAgent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'
import { AcpProcess, MAX_STDERR_TAIL_BYTES } from '../src/host/acp-process.js'
import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { BindingStore, bindingDomain, modelContextDomain } from '../src/host/binding-store.js'
import { resolveConfig } from '../src/host/config.js'
import { apply } from '../src/host/index.js'
import { NativeAcpSession } from '../src/host/native-session.js'

function createConfigOptions(model = 'gemini-4-neon', effort = 'high') {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

function createFakeAcpChild(setupAgent, {
  holdChildDone = false,
  ignoreGracefulEnd = false,
  ignoreTerminate = false,
  stderrChunks = [],
} = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()

  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false
  let terminated = false
  const waitForExitCalls = []

  const app = acpAgent({ name: 'fake-agy' })
  setupAgent(app, {
    emitStderr(data) {
      stderr.write(data)
    },
    closeTransport() {
      stdout.end()
    },
    finishChild(code = 0, signal = null) {
      if (exited) return
      exited = true
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: code, signal })
    },
  })
  const serverConn = app.connect(ndJsonStream(WritableStreamFromPassThrough(stdout), Readable.toWeb(stdin)))

  for (const chunk of stderrChunks) stderr.write(chunk)

  if (!holdChildDone) {
    stdin.on('end', () => {
      if (ignoreGracefulEnd || exited) return
      exited = true
      serverConn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: 0, signal: null })
    })
  }

  const child = {
    stdin,
    stdout,
    stderr,
    done,
    get terminated() { return terminated },
    get waitForExitCalls() { return waitForExitCalls },
    terminate() {
      terminated = true
      if (ignoreTerminate || exited) return
      exited = true
      serverConn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit(signal) {
      waitForExitCalls.push(signal)
      if (exited) return Promise.resolve(true)
      return new Promise(resolve => {
        const onAbort = () => {
          cleanup()
          resolve(false)
        }
        const onDone = () => {
          cleanup()
          resolve(true)
        }
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort)
        }
        void done.then(onDone, onDone)
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
    finishChild(code = 0, signal = null) {
      if (exited) return
      exited = true
      serverConn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: code, signal })
    },
    closeStdoutOnly() {
      serverConn.close()
      stdout.end()
    },
  }
  return child
}

function WritableStreamFromPassThrough(passThrough) {
  return new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        passThrough.write(chunk, err => (err ? reject(err) : resolve()))
      })
    },
    close() {
      passThrough.end()
    },
    abort() {
      passThrough.destroy()
    },
  })
}

function createMemoryStorageDomain({ enforceSingleOpen = false } = {}) {
  const openDomains = new Set()
  const backing = new Map()

  return {
    openDomains,
    async open(spec) {
      if (enforceSingleOpen && openDomains.has(spec.name)) {
        const error = new Error(`Domain "${spec.name}" is already-open`)
        error.code = 'already-open'
        throw error
      }
      openDomains.add(spec.name)
      const domainTables = backing.get(spec.name) ?? new Map()
      backing.set(spec.name, domainTables)
      const parsedTables = new Map()

      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const rawRows = domainTables.get(tableName) ?? new Map()
        domainTables.set(tableName, rawRows)
        const validated = new Map()
        for (const [k, v] of rawRows.entries()) {
          validated.set(k, tableSpec.valueSchema.parse(v))
        }
        parsedTables.set(tableName, {
          get: key => validated.get(key),
          keys: () => validated.keys(),
          async put(key, value) {
            const parsed = tableSpec.valueSchema.parse(value)
            validated.set(key, parsed)
            rawRows.set(key, parsed)
          },
          async delete(key) {
            validated.delete(key)
            return rawRows.delete(key)
          },
          async deleteMany(keys) {
            let count = 0
            for (const key of keys) {
              validated.delete(key)
              if (rawRows.delete(key)) count += 1
            }
            return count
          },
        })
      }

      return {
        table: name => parsedTables.get(name),
        async close() {
          openDomains.delete(spec.name)
        },
      }
    },
  }
}

function createTestAgent(sessionId = 'dsh-sess-1', cwd = '/repo/work') {
  return {
    id: sessionId,
    session: {
      id: sessionId,
      header: { origin: 'root', delegationDepth: 0 },
      requestHeader: () => undefined,
    },
    model: {
      current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'high' }),
      select() {},
    },
    cwd,
  }
}

function createAdapterCtx({ agent, spawnFn, approval = undefined }) {
  const agentsMap = new Map(agent ? [[agent.id, agent]] : [])
  return {
    logger: { warn() {}, info() {} },
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    workingDirectory: {
      get: session => agent?.cwd ?? `/repo/${session?.id ?? 'default'}`,
    },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: spawnFn,
    },
    get(key) {
      if (key === 'approval') return approval
      return undefined
    },
  }
}

// Node 22's test runner ends the process when only unref'ed timers remain (watchdog,
// AbortSignal.timeout). Production always has host handles; tests must hold the loop.
let keepAliveTimer
before(() => { keepAliveTimer = setInterval(() => {}, 1000) })
after(() => clearInterval(keepAliveTimer))

const humanMsg = (id, text) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

async function drainChunks(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('Case 1: clock drift >25s marks idle session staleAfterSleep and reconnects cleanly on next prompt', async () => {
  let fakeNow = 1_000_000
  let spawnCount = 0
  const resumedIds = []
  const spawnedChildren = []
  const agent = createTestAgent('sess-sleep')

  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const ctx = createAdapterCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      const idx = spawnCount
      const child = createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, () => ({ sessionId: `agy-sleep-${idx}`, configOptions: createConfigOptions() }))
          .onRequest(methods.agent.session.resume, ({ params }) => {
            resumedIds.push(params.sessionId)
            return { configOptions: createConfigOptions() }
          })
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${idx}` } },
            })
            return { stopReason: 'end_turn' }
          })
      })
      spawnedChildren.push(child)
      return child
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    now: () => fakeNow,
    sleepCheckIntervalMs: 15,
    sleepDriftThresholdMs: 25_000,
  })

  try {
    // Turn 1 establishes cached session #1.
    const t1 = await drainChunks(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'sess-sleep',
      messages: [humanMsg('u1', 'first')],
    }))
    assert.equal(spawnCount, 1)
    assert.ok(t1.some(c => c.type === 'text-delta' && c.text === 'reply-1'))

    // Turn 2 without clock jump reuses session #1.
    const t2 = await drainChunks(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'sess-sleep',
      messages: [
        humanMsg('u1', 'first'),
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'reply-1' }] },
        humanMsg('u2', 'second'),
      ],
    }))
    assert.equal(spawnCount, 1)
    assert.ok(t2.some(c => c.type === 'text-delta' && c.text === 'reply-1'))

    // Simulate Mac lid-close sleep > 25s.
    fakeNow += 30_000
    await new Promise(resolve => setTimeout(resolve, 35))
    const cached = adapter.sessions.get('sess-sleep')
    assert.equal(cached?.staleAfterSleep, true)

    // Turn 3 must retire stale session #1 and reconnect via resumeSession on fresh process #2.
    const t3 = await drainChunks(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'sess-sleep',
      messages: [
        humanMsg('u1', 'first'),
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'reply-1' }] },
        humanMsg('u2', 'second'),
        { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'reply-1' }] },
        humanMsg('u3', 'third after wake'),
      ],
    }))
    assert.equal(spawnCount, 2)
    assert.deepEqual(resumedIds, ['agy-sleep-1'])
    assert.ok(t3.some(c => c.type === 'text-delta' && c.text === 'reply-2'))

    // Active prompt session must NOT be marked staleAfterSleep during clock drift.
    adapter.activePrompts.set('sess-sleep', 1)
    fakeNow += 30_000
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(adapter.sessions.get('sess-sleep')?.staleAfterSleep, false)
    adapter.activePrompts.delete('sess-sleep')
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 2: first-activity zero-activity timeout on reused session triggers transparent auto-heal max 1x', async () => {
  let spawnCount = 0
  const agent = createTestAgent('sess-heal')
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const promptsPerSpawn = []
  let failAllSubsequent = false

  const ctx = createAdapterCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      const idx = spawnCount
      let callsOnProc = 0
      const child = createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, () => ({ sessionId: `agy-heal-${idx}`, configOptions: createConfigOptions() }))
          .onRequest(methods.agent.session.resume, () => ({ configOptions: createConfigOptions() }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            callsOnProc += 1
            promptsPerSpawn.push({ idx, callsOnProc })
            // Proc #1 succeeds on turn 1, then hangs silently (0 updates) on turn 2.
            // Proc #2 succeeds on replayed turn 2, then hangs silently on turn 3.
            // Proc #3 (if failAllSubsequent) also hangs silently to verify max-1 retry cap.
            const shouldHang = (idx === 1 && callsOnProc >= 2)
              || (failAllSubsequent && idx >= 2)
            if (shouldHang) {
              return new Promise(() => {})
            }
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-from-${idx}` } },
            })
            return { stopReason: 'end_turn' }
          })
      }, { ignoreGracefulEnd: true })
      return child
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    firstActivityTimeoutMs: 50,
    stallTimeoutMs: 500,
    cancelWaitMs: 30,
    sleepCheckIntervalMs: 0,
  })

  try {
    // Turn 1 succeeds on proc #1.
    const t1 = await drainChunks(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'sess-heal',
      messages: [humanMsg('u1', 'turn 1')],
    }))
    assert.ok(t1.some(c => c.type === 'text-delta' && c.text === 'ok-from-1'))
    assert.equal(spawnCount, 1)

    // Turn 2 on reused proc #1 hangs with 0 updates -> auto-heals once -> proc #2 answers transparently!
    const t2 = await drainChunks(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'sess-heal',
      messages: [
        humanMsg('u1', 'turn 1'),
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok-from-1' }] },
        humanMsg('u2', 'turn 2'),
      ],
    }))
    assert.equal(spawnCount, 2)
    assert.ok(t2.some(c => c.type === 'text-delta' && c.text === 'ok-from-2'))
    assert.equal(store.get('sess-heal').forwardedUserCount, 2)
    assert.equal(store.get('sess-heal').lastForwardedMessageId, 'u2')

    // Turn 3: both reused proc #2 and healed proc #3 hang -> must stop after max 1 retry (spawnCount === 3).
    failAllSubsequent = true
    await assert.rejects(
      () => drainChunks(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'sess-heal',
        messages: [
          humanMsg('u1', 'turn 1'),
          { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok-from-1' }] },
          humanMsg('u2', 'turn 2'),
          { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'ok-from-2' }] },
          humanMsg('u3', 'turn 3'),
        ],
      })),
      error => error.code === 'ACP_STALL_TIMEOUT',
    )
    assert.equal(spawnCount, 3)
    assert.equal(adapter.activePrompts.size, 0)
    // Cursor must NOT have advanced past u2 on zero-activity failure.
    assert.equal(store.get('sess-heal').forwardedUserCount, 2)
    assert.equal(store.get('sess-heal').lastForwardedMessageId, 'u2')
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 3: watchdog pauses during pendingPermissions > 0 and MCP activeCallCount > 0, and rpcSignal cancels permission', async () => {
  // Part A: pendingPermissions > 0 pauses watchdog beyond firstActivityTimeoutMs & stallTimeoutMs.
  let observedPendingDuringApproval = 0
  const fakeProcessA = {
    promptCapabilities: { image: false },
    async cancel() {},
    async dispose() {},
    async forceTerminate() {},
    prompt() {
      return (async () => {
        const outcome = await sessionA.onPermission({
          sessionId: 'agy-perm',
          toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'run test' },
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
          ],
        })
        assert.deepEqual(outcome, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
        sessionA.handleUpdate({
          sessionId: 'agy-perm',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved-ok' } },
        })
        return { stopReason: 'end_turn' }
      })()
    },
  }
  const sessionA = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    agent: { id: 'a1' },
    approval: {
      async request({ signal }) {
        observedPendingDuringApproval = sessionA.pendingPermissions
        assert.equal(signal.aborted, false)
        await new Promise(resolve => setTimeout(resolve, 140)) // > 3x 45ms timeout!
        return 'allowed-once'
      },
    },
    session: { sessionId: 'agy-perm', configOptions: createConfigOptions() },
    process: fakeProcessA,
    cwd: '/repo',
    firstActivityTimeoutMs: 45,
    stallTimeoutMs: 45,
    cancelWaitMs: 30,
  })
  const chunksA = await drainChunks(sessionA.prompt('run command'))
  assert.equal(observedPendingDuringApproval, 1)
  assert.equal(sessionA.pendingPermissions, 0)
  assert.ok(chunksA.some(c => c.type === 'text-delta' && c.text === 'approved-ok'))

  // Part B: MCP bridge activeCallCount > 0 pauses watchdog.
  let mcpActiveCalls = 1
  const fakeBridge = {
    get activeCallCount() { return mcpActiveCalls },
    beginPrompt() { return () => {} },
    async close() {},
  }
  const fakeProcessB = {
    promptCapabilities: { image: false },
    async cancel() {},
    async dispose() {},
    async forceTerminate() {},
    prompt() {
      return (async () => {
        await new Promise(resolve => setTimeout(resolve, 140)) // > 3x 45ms timeout while activeCallCount = 1!
        mcpActiveCalls = 0
        sessionB.handleUpdate({
          sessionId: 'agy-mcp',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mcp-ok' } },
        })
        return { stopReason: 'end_turn' }
      })()
    },
  }
  const sessionB = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    agent: { id: 'a2' },
    approval: undefined,
    session: { sessionId: 'agy-mcp', configOptions: createConfigOptions() },
    process: fakeProcessB,
    cwd: '/repo',
    bridges: [fakeBridge],
    firstActivityTimeoutMs: 45,
    stallTimeoutMs: 45,
    cancelWaitMs: 30,
  })
  const chunksB = await drainChunks(sessionB.prompt('use mcp tool'))
  assert.ok(chunksB.some(c => c.type === 'text-delta' && c.text === 'mcp-ok'))

  // Part C: ACP rpcSignal ($/cancel_request) aborts approval.request and returns cancelled outcome.
  let approvalSignalObserved
  let permissionResultPromise
  const childC = createFakeAcpChild((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-rpc-cancel', configOptions: createConfigOptions() }))
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        const permCancel = new AbortController()
        permissionResultPromise = client.request(
          methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'tc-cancel', kind: 'execute', title: 'slow command' },
            options: [{ optionId: 'allow-1', kind: 'allow_once', name: 'Allow' }],
          },
          { cancellationSignal: permCancel.signal, stopWaitingOnCancel: false },
        )
        setTimeout(() => permCancel.abort(), 30)
        const outcome = await permissionResultPromise
        assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-cancel' } },
        })
        return { stopReason: 'end_turn' }
      })
  })
  const sessionC = await NativeAcpSession.start({
    runtime: { resolveExecutable: async bin => bin, spawn: () => childC },
    config: resolveConfig({}),
    agent: { id: 'a3' },
    approval: {
      request({ signal }) {
        approvalSignalObserved = signal
        return new Promise(resolve => {
          signal.addEventListener('abort', () => resolve('allowed-once'), { once: true })
        })
      },
    },
    cwd: '/repo',
  })
  try {
    const chunksC = await drainChunks(sessionC.prompt('trigger cancel perm'))
    assert.equal(approvalSignalObserved?.aborted, true)
    assert.ok(chunksC.some(c => c.type === 'text-delta' && c.text === 'after-cancel'))
  } finally {
    await sessionC.close()
  }
})

test('Case 4: stall timeout and user abort trigger session/cancel -> bounded cancelWait -> forceTerminate + bounded waitForExit and release activePrompts', async () => {
  const events = []
  let spawnedChild
  const agent = createTestAgent('sess-stall')
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })

  let mode = 'stall'
  const ctx = createAdapterCtx({
    agent,
    spawnFn: () => {
      const child = createFakeAcpChild((app) => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.new, () => ({ sessionId: `agy-${mode}`, configOptions: createConfigOptions() }))
          .onRequest(methods.agent.session.resume, () => ({ configOptions: createConfigOptions() }))
          .onNotification(methods.agent.session.cancel, () => {
            events.push('session/cancel')
          })
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            if (mode === 'stall') {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
              })
            }
            // Hang without responding even after session/cancel to exercise forceTerminate + bounded waitForExit.
            return new Promise(() => {})
          })
      }, { ignoreGracefulEnd: true })
      spawnedChild = child
      return child
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    firstActivityTimeoutMs: 60,
    stallTimeoutMs: 60,
    cancelWaitMs: 30,
    sleepCheckIntervalMs: 0,
  })

  try {
    // 1. Stall timeout after initial activity (zeroActivity must be false -> no auto-heal).
    await assert.rejects(
      () => drainChunks(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'sess-stall',
        messages: [humanMsg('u1', 'hang mid stream')],
      })),
      error => error.code === 'ACP_STALL_TIMEOUT',
    )
    assert.ok(events.includes('session/cancel'))
    assert.equal(spawnedChild.terminated, true)
    assert.ok(spawnedChild.waitForExitCalls.length >= 1)
    assert.ok(spawnedChild.waitForExitCalls.every(sig => sig instanceof AbortSignal))
    assert.equal(adapter.activePrompts.size, 0)

    // 2. User abort via AbortController also runs cancel -> bounded cleanup and releases activePrompts.
    mode = 'abort'
    events.length = 0
    const userAbort = new AbortController()
    setTimeout(() => userAbort.abort(), 35)
    await assert.rejects(
      () => drainChunks(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'sess-stall',
        signal: userAbort.signal,
        messages: [
          humanMsg('u1', 'hang mid stream'),
          { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
          humanMsg('u2', 'user cancels'),
        ],
      })),
      error => error.code === 'ABORTED' || error.code === 'ACP_CANCELLED',
    )
    // Allow server notification stream to deliver session/cancel before asserting.
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(events.includes('session/cancel'))
    assert.equal(spawnedChild.terminated, true)
    assert.ok(spawnedChild.waitForExitCalls.every(sig => sig instanceof AbortSignal))
    assert.equal(adapter.activePrompts.size, 0)

    // 3. Verify cancelWait escalation timing: when prompt ignores signal and cancel, waits cancelWaitMs then calls forceTerminate.
    const timeline = []
    const escalationSession = new NativeAcpSession({
      runtime: {},
      config: resolveConfig({}),
      agent: { id: 'escalation-agent' },
      approval: undefined,
      session: { sessionId: 'agy-escalate', configOptions: createConfigOptions() },
      process: {
        promptCapabilities: { image: false },
        prompt() { return new Promise(() => {}) },
        async cancel() { timeline.push({ event: 'cancel', at: Date.now() }) },
        async dispose() { timeline.push({ event: 'dispose', at: Date.now() }) },
        async forceTerminate() { timeline.push({ event: 'forceTerminate', at: Date.now() }) },
      },
      cwd: '/repo',
      firstActivityTimeoutMs: 500,
      stallTimeoutMs: 500,
      cancelWaitMs: 45,
    })
    const escAbort = new AbortController()
    setTimeout(() => escAbort.abort(), 15)
    await assert.rejects(
      () => drainChunks(escalationSession.prompt('stuck', escAbort.signal)),
      error => error.code === 'ABORTED',
    )
    assert.equal(timeline[0]?.event, 'cancel')
    assert.equal(timeline[1]?.event, 'forceTerminate')
    assert.ok(timeline[1].at - timeline[0].at >= 35, `expected cancelWaitMs before forceTerminate, got ${timeline[1].at - timeline[0].at}ms`)

    // 4. compact() also enforces watchdog + bounded cancel/forceClose.
    let compactCancelled = false
    let compactForceTerminated = false
    const compactSession = new NativeAcpSession({
      runtime: {},
      config: resolveConfig({}),
      agent: { id: 'compact-agent' },
      approval: undefined,
      session: { sessionId: 'agy-compact-stall', configOptions: createConfigOptions() },
      process: {
        promptCapabilities: { image: false },
        prompt() { return new Promise(() => {}) },
        async cancel() { compactCancelled = true },
        async dispose() {},
        async forceTerminate() { compactForceTerminated = true },
      },
      cwd: '/repo',
      firstActivityTimeoutMs: 40,
      stallTimeoutMs: 40,
      cancelWaitMs: 25,
    })
    await assert.rejects(
      () => compactSession.compact(),
      error => error.code === 'ACP_STALL_TIMEOUT' && error.zeroActivity === true,
    )
    assert.equal(compactCancelled, true)
    assert.equal(compactForceTerminated, true)
    assert.equal(compactSession.process, undefined)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 5: connection.closed triggers disconnect independently of child.done, and 8 KiB stderr ring buffer retains tail', async () => {
  let exitCount = 0
  const child = createFakeAcpChild((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: false } }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-conn-close', configOptions: createConfigOptions() }))
      .onRequest(methods.agent.session.prompt, () => new Promise(() => {}))
  }, { holdChildDone: true })

  const proc = await AcpProcess.start({
    runtime: { resolveExecutable: async bin => bin, spawn: () => child },
    config: resolveConfig({}),
    cwd: '/repo',
    onUpdate() {},
    onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    onExit: () => { exitCount += 1 },
  })

  // Feed > 10 KiB into stderr; only the last 8 KiB must survive in stderrTail.
  const noise = 'X'.repeat(10 * 1024)
  const sentinelTail = 'HTTP 400 Bad Request: region ip drift detected'
  child.stderr.write(noise)
  child.stderr.write(sentinelTail)
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.ok(Buffer.byteLength(proc.stderrTail, 'utf8') <= MAX_STDERR_TAIL_BYTES)
  assert.ok(proc.stderrTail.endsWith(sentinelTail))

  // Close transport stdout while child.done is still unresolved -> connection.closed must fire onExit once!
  child.closeStdoutOnly()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(exitCount, 1)

  // Resolving child.done afterward must be idempotent (still 1).
  child.finishChild(1, null)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(exitCount, 1)
  assert.equal(child.stderr.listenerCount('data'), 0)

  await proc.forceTerminate()

  // Also verify AcpProcess.start respects pre-aborted and mid-initialize AbortSignal with bounded termination.
  const preAborted = new AbortController()
  preAborted.abort()
  let spawnedOnPreAbort = false
  await assert.rejects(
    () => AcpProcess.start({
      runtime: { resolveExecutable: async bin => bin, spawn: () => { spawnedOnPreAbort = true } },
      config: resolveConfig({}),
      cwd: '/repo',
      onUpdate() {},
      onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
      onExit() {},
      signal: preAborted.signal,
    }),
    error => error.code === 'ACP_CANCELLED',
  )
  assert.equal(spawnedOnPreAbort, false)

  const midInitChild = createFakeAcpChild((app) => {
    app.onRequest(methods.agent.initialize, () => new Promise(() => {}))
  }, { holdChildDone: true, ignoreGracefulEnd: true, stderrChunks: ['ECONNRESET during handshake\n'] })
  const midAbort = new AbortController()
  setTimeout(() => midAbort.abort(), 25)
  await assert.rejects(
    () => AcpProcess.start({
      runtime: { resolveExecutable: async bin => bin, spawn: () => midInitChild },
      config: resolveConfig({}),
      cwd: '/repo',
      onUpdate() {},
      onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
      onExit() {},
      signal: midAbort.signal,
    }),
    error => error.code === 'ACP_CANCELLED' && /ECONNRESET/.test(error.stderrTail ?? ''),
  )
  assert.equal(midInitChild.terminated, true)
  assert.ok(midInitChild.waitForExitCalls.every(sig => sig instanceof AbortSignal))
})

test('Case 6: hot-reload converges discover(), quotaService, and hung sessions boundedly before BindingStore.close() with zero already-open, and rejects utility()', async () => {
  const storageDomain = createMemoryStorageDomain({ enforceSingleOpen: true })
  const spawned = []
  let quotaPending = false

  function makeHotReloadCtx(baseCtxOverrides = {}) {
    const handlers = new Map()
    const effects = []
    const agentsMap = new Map()
    const ctx = {
      logger: { warn() {}, info() {} },
      agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
      workingDirectory: { get: () => '/repo/hot' },
      llm: { registerAdapter: (_providers, adapter) => { ctx._adapter = adapter; return { replace() {} } } },
      storageDomain,
      subprocess: {
        resolveExecutable: async bin => bin,
        spawn: spec => {
          const isUsage = spec.argv.includes('usage')
          if (isUsage) {
            quotaPending = true
            const stdout = new PassThrough()
            const stderr = new PassThrough()
            let resolveDone
            const done = new Promise(resolve => { resolveDone = resolve })
            let terminated = false
            const handle = {
              stdin: { end() {} },
              stdout,
              stderr,
              done,
              terminate() {
                terminated = true
                quotaPending = false
                stdout.end()
                stderr.end()
                resolveDone({ exitCode: null, signal: 'SIGTERM' })
              },
              waitForExit: async signal => {
                if (terminated) return true
                return new Promise(resolve => {
                  const onDone = () => resolve(true)
                  void done.then(onDone, onDone)
                  signal?.addEventListener('abort', () => resolve(false), { once: true })
                })
              },
            }
            spawned.push(handle)
            return handle
          }
          // Hang initialize for discover() probe, OR hang prompt for cached session, and ignore stdin.end()!
          const child = createFakeAcpChild((app) => {
            app.onRequest(methods.agent.initialize, () => new Promise(() => {}))
          }, { holdChildDone: true, ignoreGracefulEnd: true })
          spawned.push(child)
          return child
        },
      },
      on(name, handler) {
        const set = handlers.get(name) ?? new Set()
        set.add(handler)
        handlers.set(name, set)
        return () => set.delete(handler)
      },
      effect(execute) {
        const dispose = execute()
        effects.push(dispose)
        return dispose
      },
      inject(services, cb) {
        if (services.includes('connection')) {
          cb({
            connection: {
              fetch: {
                register(route) {
                  ctx._routes ??= {}
                  ctx._routes[route.path] = route
                  if (route.path === '/api/antigravity-acp/quota') ctx._quotaRoute = route
                  return () => {}
                },
              },
            },
            effect(fn) {
              const d = fn()
              effects.push(d)
              return d
            },
          })
        }
      },
      ...baseCtxOverrides,
    }
    return {
      ctx,
      async disposeAll() {
        for (const dispose of effects.reverse()) await dispose?.()
      },
    }
  }

  const h1 = makeHotReloadCtx()
  await apply(h1.ctx, {})
  assert.equal(storageDomain.openDomains.has(bindingDomain.name), true)
  assert.equal(typeof h1.ctx._routes?.['/api/antigravity-acp/diagnostics']?.fetch, 'function', 'diagnostics route must be registered')
  assert.equal(storageDomain.openDomains.has(modelContextDomain.name), true)

  // Verify utility() requests (purpose !== undefined or sessionId === undefined) are rejected immediately without spawning.
  const spawnCountBeforeUtility = spawned.length
  await assert.rejects(
    () => drainChunks(h1.ctx._adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      messages: [humanMsg('u0', 'title')],
    })),
    error => error.code === 'ACP_UTILITY_DISABLED',
  )
  await assert.rejects(
    () => drainChunks(h1.ctx._adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [humanMsg('u0', 'missing session')],
    })),
    error => error.code === 'ACP_UTILITY_DISABLED',
  )
  assert.equal(spawned.length, spawnCountBeforeUtility)

  // Start hanging discover() probe and hanging quota query concurrently.
  const discoverPromise = h1.ctx._adapter.discover().catch(err => err)
  const quotaPromise = h1.ctx._quotaRoute.fetch(new Request('http://localhost/api/antigravity-acp/quota?refresh=1'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(quotaPending, true)

  // Hot-reload teardown MUST force-terminate all probes/quota/sessions boundedly and close BindingStore BEFORE resolving.
  const startDispose = Date.now()
  await h1.disposeAll()
  const elapsedMs = Date.now() - startDispose
  assert.ok(elapsedMs < 1500, `teardown took too long: ${elapsedMs}ms`)
  assert.equal(storageDomain.openDomains.size, 0)

  const discoverResult = await discoverPromise
  assert.ok(discoverResult instanceof Error)
  const quotaRes = await quotaPromise
  assert.equal(quotaRes.status, 503)

  // Immediately re-open on reload #2: zero already-open errors!
  const h2 = makeHotReloadCtx()
  await apply(h2.ctx, {})
  assert.equal(storageDomain.openDomains.has(bindingDomain.name), true)
  assert.equal(storageDomain.openDomains.has(modelContextDomain.name), true)
  await h2.disposeAll()
  assert.equal(storageDomain.openDomains.size, 0)
})

test('compact() uses stallTimeoutMs budget instead of 20s firstActivityTimeoutMs for non-streaming summarization', async () => {
  const { NativeAcpSession } = await import('../src/host/native-session.js')
  let forceTerminated = 0
  let cancelCalled = 0
  const makeSession = delayMs => new NativeAcpSession({
    runtime: {},
    config: {},
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    firstActivityTimeoutMs: 40,
    stallTimeoutMs: 180,
    cancelWaitMs: 30,
    session: { sessionId: 'agy-compact-1', configOptions: [] },
    process: {
      promptCapabilities: { image: false },
      async cancel() { cancelCalled += 1 },
      async dispose() {},
      async forceTerminate() { forceTerminated += 1 },
      prompt(_sid, _input, signal) {
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } }), delayMs)
          signal?.addEventListener('abort', () => {
            clearTimeout(t)
            reject(new Error('aborted'))
          }, { once: true })
        })
      },
    },
  })

  // 90ms > firstActivityTimeoutMs (40ms) and < stallTimeoutMs (180ms): MUST succeed!
  const okSession = makeSession(90)
  const res = await okSession.compact()
  assert.equal(res.stopReason, 'end_turn')
  assert.equal(cancelCalled, 0)
  assert.equal(forceTerminated, 0)

  // Hanging beyond stallTimeoutMs (180ms): MUST abort & force-terminate cleanly.
  const hungSession = makeSession(500)
  await assert.rejects(() => hungSession.compact(), error => error.code === 'ACP_STALL_TIMEOUT')
  assert.equal(cancelCalled, 1)
  assert.equal(forceTerminated, 1)
})

test('compaction_update in_progress extends stall watchdog and completed restores stallTimeoutMs', async () => {
  const makePromptSession = ({ emitUpdates }) => {
    const timers = []
    let session
    const proc = {
      promptCapabilities: { image: false },
      async cancel() {},
      async dispose() {},
      async forceTerminate() {},
      prompt(sessionId, _input, signal) {
        return new Promise((resolve, reject) => {
          emitUpdates(session, sessionId, resolve, timers)
          signal?.addEventListener('abort', () => {
            for (const timer of timers) clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      },
    }
    session = new NativeAcpSession({
      runtime: {},
      config: {},
      agent: undefined,
      approval: undefined,
      cwd: '/tmp',
      firstActivityTimeoutMs: 50,
      stallTimeoutMs: 80,
      cancelWaitMs: 25,
      session: { sessionId: 'agy-compact-watchdog', configOptions: [] },
      process: proc,
    })
    return session
  }

  // Subcase 1: silent for 130ms (> stallTimeoutMs 80ms, < 5x 400ms) while compaction is in_progress -> succeeds.
  const extendedSession = makePromptSession({
    emitUpdates(session, sessionId, resolve, timers) {
      timers.push(setTimeout(() => {
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } })
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'compaction_update', status: 'in_progress' } })
      }, 10))
      timers.push(setTimeout(() => {
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'compaction_update', status: 'completed' } })
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } })
        resolve({ stopReason: 'end_turn' })
      }, 145))
    },
  })
  const okChunks = await drainChunks(extendedSession.prompt('work'))
  assert.ok(okChunks.some(c => c.type === 'text-delta' && c.text === 'done'))

  // Subcase 2: after compaction_update completed, normal stallTimeoutMs (80ms) is restored -> times out on silence.
  const restoredSession = makePromptSession({
    emitUpdates(session, sessionId, _resolve, timers) {
      timers.push(setTimeout(() => {
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } })
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'compaction_update', status: 'in_progress' } })
      }, 10))
      timers.push(setTimeout(() => {
        session.handleUpdate({ sessionId, update: { sessionUpdate: 'compaction_update', status: 'completed' } })
      }, 25))
    },
  })
  await assert.rejects(
    () => drainChunks(restoredSession.prompt('hang after compaction')),
    error => error.code === 'ACP_STALL_TIMEOUT' && /stalled during generation/i.test(error.message),
  )
})

test('ACP_STALL_TIMEOUT and ACP_TIMEOUT messages include timeout seconds, method name, and sanitized stderrTail', async t => {
  // 1. First-activity ACP_STALL_TIMEOUT includes rounded seconds and redacted stderrTail.
  const stallChild = createFakeAcpChild(app => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-stall-diag', configOptions: createConfigOptions() }))
      .onRequest(methods.agent.session.prompt, () => new Promise(() => {}))
  }, { ignoreGracefulEnd: true, stderrChunks: ['upstream HTTP 503 token=sk-secret-value\n'] })

  const agent = createTestAgent('dsh-stall-diag', '/repo/diag')
  const store = await BindingStore.open({ storageDomain: createMemoryStorageDomain() })
  const ctx = createAdapterCtx({ agent, spawnFn: () => stallChild })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    firstActivityTimeoutMs: 60,
    stallTimeoutMs: 60,
    cancelWaitMs: 25,
    sleepCheckIntervalMs: 0,
  })

  try {
    await assert.rejects(
      () => drainChunks(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-stall-diag',
        messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      })),
      error => (
        error.code === 'ACP_STALL_TIMEOUT'
        && /within 1s/i.test(error.message)
        && /stderr:.*HTTP 503/i.test(error.message)
        && !/sk-secret-value/.test(error.message)
      ),
    )
  } finally {
    await adapter.dispose()
    await store.close()
  }

  // 2. ACP_TIMEOUT includes the timed-out ACP RPC method name and rounded timeout seconds.
  const timeoutChild = createFakeAcpChild(app => {
    app.onRequest(methods.agent.initialize, () => new Promise(() => {}))
  }, { stderrChunks: ['handshake slow warning\n'] })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const startPromise = AcpProcess.start({
      runtime: { resolveExecutable: async bin => bin, spawn: () => timeoutChild },
      config: resolveConfig({}),
      cwd: '/repo',
      onUpdate() {},
      onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
      onExit() {},
    })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(120_000)
    await assert.rejects(
      () => startPromise,
      error => (
        error.code === 'ACP_TIMEOUT'
        && /initialize/i.test(error.message)
        && /after 120s/i.test(error.message)
        && /stderr:.*handshake slow warning/i.test(error.message)
      ),
    )
  } finally {
    t.mock.timers.reset()
  }
})
