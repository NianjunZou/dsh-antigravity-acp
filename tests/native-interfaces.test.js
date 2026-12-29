import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agent as acpAgent, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import { AcpProcess } from '../src/host/acp-process.js'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { AntigravityDynamicCommands } from '../src/host/dynamic-commands.js'
import {
  elicitationToUserQuestions,
  evaluateElicitationRequest,
  userQuestionsAnswerToElicitation,
} from '../src/host/elicitation-bridge.js'
import { NativeAcpSession, resolveDesiredAcpMode } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

function createFakeChild(setupAgent) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false
  const app = acpAgent({ name: 'fake-agy-native' })
  setupAgent(app)
  const conn = app.connect(ndJsonStream(new WritableStream({
    write(chunk) { return new Promise((resolve, reject) => stdout.write(chunk, err => (err ? reject(err) : resolve()))) },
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
    terminate() {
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

test('P1: resolveDesiredAcpMode maps DSH planMode and permissionPresets accurately', () => {
  const modes = [
    { id: 'default' },
    { id: 'accept-edits' },
    { id: 'auto' },
    { id: 'plan' },
  ]
  assert.equal(resolveDesiredAcpMode({ planActive: true, preset: 'workspace-write', availableModes: modes }), 'plan')
  assert.equal(resolveDesiredAcpMode({ planActive: false, preset: 'auto', availableModes: modes }), 'auto')
  assert.equal(resolveDesiredAcpMode({ planActive: false, preset: 'auto', supportsAutoReview: false, availableModes: modes }), 'default')
  assert.equal(resolveDesiredAcpMode({ planActive: false, preset: 'workspace-write', availableModes: modes }), 'accept-edits')
  assert.equal(resolveDesiredAcpMode({ planActive: false, preset: 'read-only', availableModes: modes }), 'default')
  assert.equal(resolveDesiredAcpMode({ planActive: false, approvalPolicy: 'never', availableModes: modes }), 'default')
  assert.equal(resolveDesiredAcpMode({ planActive: true, availableModes: [{ id: 'default' }] }), undefined)
  assert.equal(resolveDesiredAcpMode({ planActive: false, preset: 'workspace-write', availableModes: [] }), undefined)
})

test('P1: NativeAcpSession syncs mode forward via setMode and backward via current_mode_update without loops', async () => {
  const setModeCalls = []
  const statusUpdates = []
  let planActive = false
  const planSetCalls = []
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    cwd: '/repo',
    process: {
      promptCapabilities: { image: false },
      async setMode(sid, modeId) { setModeCalls.push([sid, modeId]) },
      async dispose() {},
    },
    session: {
      sessionId: 'agy-mode-1',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
      _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
      configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
    },
    onStatusUpdate: patch => statusUpdates.push(patch),
    onModeChange: ({ prevMode, modeId }) => {
      if (modeId === 'plan' && !planActive) { planActive = true; planSetCalls.push(true) }
      else if (prevMode === 'plan' && modeId !== 'plan' && planActive) { planActive = false; planSetCalls.push(false) }
    },
  })

  assert.equal(session.accountTier, 'Google AI Pro')
  assert.equal(statusUpdates[0].accountTier, 'Google AI Pro')
  assert.equal(statusUpdates[0].agyMode, 'default')

  await session.applySelection('gemini-4-neon', undefined, 'plan')
  assert.deepEqual(setModeCalls, [['agy-mode-1', 'plan']])
  assert.equal(session.currentModeId, 'plan')

  // No-op when already in target mode.
  await session.applySelection('gemini-4-neon', undefined, 'plan')
  assert.equal(setModeCalls.length, 1)

  // Reverse sync from agy exiting plan mode.
  planActive = true
  session.handleUpdate({ sessionId: 'agy-mode-1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } })
  assert.equal(session.currentModeId, 'default')
  assert.equal(planActive, false)
  assert.deepEqual(planSetCalls, [false])
})

test('P2: elicitation-bridge translates ACP form schemas to/from DSH userQuestions and handles fallbacks', async () => {
  const mapping = elicitationToUserQuestions({
    mode: 'form',
    message: 'Configure deployment',
    requestedSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', title: 'Environment', oneOf: [{ const: 'prod', title: 'Production' }, { const: 'stg', title: 'Staging' }] },
        region: { type: 'string', title: 'Region', enum: ['us', 'eu'] },
        features: { type: 'array', title: 'Features', items: { anyOf: [{ const: 'tls', title: 'TLS' }, { const: 'cdn', title: 'CDN' }] } },
        tags: { type: 'array', title: 'Tags', items: { enum: ['alpha', 'beta'] } },
        dryRun: { type: 'boolean', title: 'Dry run' },
        replicas: { type: 'integer', title: 'Replicas' },
        note: { type: 'string', title: 'Note' },
      },
    },
  })
  assert.equal(mapping.questions.length, 7)
  assert.equal(mapping.questions[0].options[0].label, 'Production')
  assert.equal(mapping.questions[2].multiSelect, true)
  assert.equal(mapping.questions[4].options[0].label, 'Yes')

  const result = userQuestionsAnswerToElicitation({
    answers: [
      { id: 'env', selected: ['Production'] },
      { id: 'region', selected: ['eu'] },
      { id: 'features', selected: ['TLS', 'CDN'] },
      { id: 'tags', selected: ['alpha'], custom: 'beta' },
      { id: 'dryRun', selected: ['Yes'] },
      { id: 'replicas', selected: [], custom: '3.9' },
      { id: 'note', selected: [], custom: 'ship it' },
    ],
  }, mapping)
  assert.deepEqual(result, {
    action: 'accept',
    content: {
      env: 'prod',
      region: 'eu',
      features: ['tls', 'cdn'],
      tags: ['alpha', 'beta'],
      dryRun: true,
      replicas: 3,
      note: 'ship it',
    },
  })

  // Confirm-only form.
  const confirmMap = elicitationToUserQuestions({ mode: 'form', message: 'Proceed?' })
  assert.deepEqual(userQuestionsAnswerToElicitation({ answers: [{ id: '__confirm__', selected: ['Confirm'] }] }, confirmMap), { action: 'accept', content: {} })
  assert.deepEqual(userQuestionsAnswerToElicitation({ answers: [{ id: '__confirm__', selected: ['Decline'] }] }, confirmMap), { action: 'decline' })

  // evaluateElicitationRequest: happy path, missing service, subagent, cancel.
  const pendingDeltas = []
  const agent = { id: 'root-1', session: { header: { origin: 'root' } } }
  const accepted = await evaluateElicitationRequest({
    request: { sessionId: 'agy-1', mode: 'form', message: 'Pick', requestedSchema: { properties: { choice: { type: 'string', enum: ['a', 'b'] } } } },
    sessionId: 'agy-1',
    hasActiveTurn: true,
    isCurrentTurn: () => true,
    ctx: { get: k => (k === 'userQuestions' ? { ask: async () => ({ answers: [{ id: 'choice', selected: ['b'] }] }) } : undefined) },
    agent,
    onPendingChange: d => pendingDeltas.push(d),
  })
  assert.deepEqual(accepted, { action: 'accept', content: { choice: 'b' } })
  assert.deepEqual(pendingDeltas, [1, -1])

  const noService = await evaluateElicitationRequest({
    request: { sessionId: 'agy-1', mode: 'form', message: 'Pick' },
    sessionId: 'agy-1', hasActiveTurn: true, isCurrentTurn: () => true, ctx: { get: () => undefined }, agent,
  })
  assert.deepEqual(noService, { action: 'decline' })

  const subagentDeclined = await evaluateElicitationRequest({
    request: { sessionId: 'agy-1', mode: 'form', message: 'Pick' },
    sessionId: 'agy-1', hasActiveTurn: true, isCurrentTurn: () => true,
    ctx: { get: k => (k === 'userQuestions' ? { ask: async () => { throw new Error('must not call') } } : undefined) },
    agent: { id: 'sub-1', session: { header: { origin: 'subagent' } } },
  })
  assert.deepEqual(subagentDeclined, { action: 'decline' })

  const cancelled = await evaluateElicitationRequest({
    request: { sessionId: 'agy-1', mode: 'form', message: 'Pick' },
    sessionId: 'agy-1', hasActiveTurn: true, isCurrentTurn: () => true,
    ctx: { get: k => (k === 'userQuestions' ? { ask: async () => { const e = new Error('cancelled'); e.code = 'ASK_CANCELLED'; throw e } } : undefined) },
    agent,
  })
  assert.deepEqual(cancelled, { action: 'cancel' })
})

test('P2 & P5: AcpProcess advertises plan, session.compaction, session.notices, and conditional elicitation.form', async () => {
  let seenCaps
  const child = createFakeChild(app => {
    app
      .onRequest(methods.agent.initialize, ({ params }) => {
        seenCaps = params.clientCapabilities
        return { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { autoReview: true, tier: true } } } }
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-cap', configOptions: [] }))
  })
  const proc = await AcpProcess.start({
    runtime: { resolveExecutable: async b => b, spawn: () => child },
    config: resolveConfig({}),
    cwd: '/tmp',
    onUpdate() {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    onElicitation: async () => ({ action: 'decline' }),
  })
  try {
    assert.deepEqual(seenCaps.plan, {})
    assert.deepEqual(seenCaps.session, { compaction: {}, notices: {} })
    assert.deepEqual(seenCaps.elicitation, { form: {} })
    assert.equal(proc.supportsAutoReview, true)
    assert.equal(proc.supportsTier, true)
  } finally {
    await proc.dispose()
  }

  let seenCapsNoElicit
  const child2 = createFakeChild(app => {
    app.onRequest(methods.agent.initialize, ({ params }) => {
      seenCapsNoElicit = params.clientCapabilities
      return { protocolVersion: 1 }
    })
  })
  const proc2 = await AcpProcess.start({
    runtime: { resolveExecutable: async b => b, spawn: () => child2 },
    config: resolveConfig({}),
    cwd: '/tmp',
    onUpdate() {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  try {
    assert.equal(seenCapsNoElicit.elicitation, undefined)
  } finally {
    await proc2.dispose()
  }
})

test('P3: AntigravityDynamicCommands registers non-conflicting commands, skips reserved ones, steers on invoke, and cleans up', async () => {
  const registered = new Map()
  const steered = []
  let disposedCount = 0
  let onDisposed
  const agent = {
    id: 'cmd-agent',
    steer: msg => steered.push(msg),
    ctx: {
      on: (name, fn) => {
        if (name === 'agent/disposed') onDisposed = fn
        return () => {}
      },
      inject: (_deps, fn) => {
        const localNames = []
        fn({
          commands: {
            register: def => {
              registered.set(def.name, def)
              localNames.push(def.name)
            },
          },
        })
        return {
          dispose: () => {
            disposedCount += 1
            for (const n of localNames) registered.delete(n)
          },
        }
      },
    },
  }
  const ctx = {
    logger: { warn() {} },
    get: name => (name === 'commands' ? { find: (_a, cmdName) => (cmdName === 'existing' ? { name: 'existing' } : undefined) } : undefined),
  }

  const dyn = new AntigravityDynamicCommands(ctx)
  const ok = dyn.sync(agent, {
    commands: [
      { name: 'compact', description: 'reserved' },
      { name: 'existing', description: 'already owned' },
      { name: 'boost', description: 'Boost mode', acceptsInput: true },
      { name: 'usage', description: 'Show usage' },
    ],
  })
  assert.equal(ok, true)
  assert.deepEqual([...registered.keys()].sort(), ['boost', 'usage'])

  const result = registered.get('boost').handler({ agent, rawInput: ' run tests' })
  assert.equal(result.kind, 'success')
  assert.equal(steered[0].content[0].text, '/boost run tests')

  // Updating commands disposes old fiber and replaces cleanly.
  dyn.sync(agent, { commands: [{ name: 'usage', description: 'Show usage updated' }] })
  assert.equal(disposedCount, 1)
  assert.deepEqual([...registered.keys()], ['usage'])

  // agent/disposed cleans up remaining registrations.
  onDisposed?.()
  assert.equal(registered.size, 0)
  assert.equal(disposedCount, 2)

  // Leading slash names normalize cleanly and one failing register() never drops siblings.
  let throwOnBad = true
  const tolerantAgent = {
    id: 'tolerant-agent',
    steer() {},
    ctx: {
      on: () => () => {},
      inject: (_deps, fn) => {
        fn({
          commands: {
            register: def => {
              if (throwOnBad && def.name === 'bad_one') throw new Error('boom')
              registered.set(def.name, def)
            },
          },
        })
        return { dispose() {} }
      },
    },
  }
  const tolerantOk = dyn.sync(tolerantAgent, {
    commands: [
      { name: '/good', description: 'Leading slash' },
      { name: 'bad_one', description: 'Throws on register' },
    ],
  })
  assert.equal(tolerantOk, true)
  assert.equal(registered.has('good'), true)
})

test('P4: session_info_update syncs session/title with valid messageSeqs and never overrides user-pinned titles', async () => {
  const appended = []
  let currentTitle = { title: 'fallback', messageSeqs: [9], source: { kind: 'fallback' } }
  const sessionId = 'session-title-1'
  const bindings = new Map()
  const store = {
    get: async id => bindings.get(id),
    put: async (id, v) => { bindings.set(id, v) },
    listBindings: () => [...bindings.entries()],
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const agent = {
    id: sessionId,
    session: {
      id: sessionId,
      seq: 20,
      header: {},
      readEvents: async () => [],
      append: (type, data) => {
        appended.push({ type, data })
        if (type === 'session/title') currentTitle = { title: data.title, messageSeqs: data.messageSeqs, source: data.source }
      },
    },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: k => (k === 'sessionTitle' ? { get: () => currentTitle } : undefined),
  }
  const statusService = new RuntimeStatusService(ctx)
  const originalStart = NativeAcpSession.start
  let createdSession
  NativeAcpSession.start = async params => {
    createdSession = new NativeAcpSession({
      runtime: {},
      config: params.config,
      ctx,
      agent,
      cwd: params.cwd,
      onSessionTitle: params.onSessionTitle,
      onStatusUpdate: params.onStatusUpdate,
      session: {
        sessionId: 'agy-t1',
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
      },
      process: {
        promptCapabilities: { image: false },
        async prompt() {
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'session_info_update', title: 'Inspect DSH APIs' } })
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'session_info_update', title: 'Inspect DSH APIs' } })
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'compaction_update', status: 'in_progress' } })
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'compaction_update', status: 'completed' } })
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'notice', severity: 'warning', title: 'Rate limit near', description: '5h at 10%' } })
          createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
          return { stopReason: 'end_turn' }
        },
        async dispose() {},
      },
    })
    return createdSession
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sessionIdleTtlMs: 0, statusService })
  try {
    for await (const _ of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId,
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) { /* drain */ }

    assert.equal(appended.length, 1)
    assert.equal(appended[0].type, 'session/title')
    assert.equal(appended[0].data.title, 'Inspect DSH APIs')
    assert.deepEqual(appended[0].data.messageSeqs, [9])
    assert.deepEqual(appended[0].data.source, { kind: 'provider', provider: PROVIDER, model: { provider: PROVIDER, model: 'gemini-4-neon' } })

    const snap = statusService.getSnapshot(sessionId)
    assert.equal(snap.lastNotice.title, 'Rate limit near')
    assert.equal(snap.lastNotice.severity, 'warning')
    assert.equal(snap.lastNotice.description, '5h at 10%')

    // User-pinned title must never be overwritten.
    currentTitle = { title: 'My pinned title', messageSeqs: [], source: { kind: 'user' } }
    createdSession.handleUpdate({ sessionId: 'agy-t1', update: { sessionUpdate: 'session_info_update', title: 'Another AI Title' } })
    assert.equal(appended.length, 1)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('P4 regression: session_info_update resolves human user/message seqs via readEvents and skips when none exist', async () => {
  const appended = []
  let currentTitle
  let storedEvents = [
    { type: 'user/message', seq: 4, data: { source: { kind: 'runtime-context' } } },
    { type: 'user/message', seq: 7, data: { source: { kind: 'agent-message' } } },
    { type: 'user/message', seq: 9, data: { source: { kind: 'user' } } },
    { type: 'user/message', seq: 15, data: { source: { kind: 'user' } } },
  ]
  const sessionId = 'session-title-fallback-read'
  const bindings = new Map()
  const store = {
    get: async id => bindings.get(id),
    put: async (id, v) => { bindings.set(id, v) },
    listBindings: () => [...bindings.entries()],
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const agent = {
    id: sessionId,
    session: {
      id: sessionId,
      seq: 20,
      header: {},
      readEvents: async () => storedEvents,
      append: (type, data) => {
        appended.push({ type, data })
        if (type === 'session/title') currentTitle = { title: data.title, messageSeqs: data.messageSeqs, source: data.source }
      },
    },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: k => (k === 'sessionTitle' ? { get: () => currentTitle } : undefined),
  }
  const originalStart = NativeAcpSession.start
  let createdSession
  NativeAcpSession.start = async params => {
    createdSession = new NativeAcpSession({
      runtime: {},
      config: params.config,
      ctx,
      agent,
      cwd: params.cwd,
      onSessionTitle: params.onSessionTitle,
      session: {
        sessionId: 'agy-t2',
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
      },
      process: {
        promptCapabilities: { image: false },
        async prompt() {
          // Case 1: no currentTitle yet -> resolves [9, 15] via readEvents()
          createdSession.handleUpdate({ sessionId: 'agy-t2', update: { sessionUpdate: 'session_info_update', title: 'Resolved From Events' } })
          createdSession.handleUpdate({ sessionId: 'agy-t2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
          return { stopReason: 'end_turn' }
        },
        async dispose() {},
      },
    })
    return createdSession
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sessionIdleTtlMs: 0 })
  try {
    for await (const _ of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId,
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) { /* drain */ }
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(appended.length, 1)
    assert.equal(appended[0].data.title, 'Resolved From Events')
    assert.deepEqual(appended[0].data.messageSeqs, [9, 15])

    // Case 2: subagent / no human user/message -> must NOT append provider title with empty messageSeqs
    currentTitle = undefined
    storedEvents = [{ type: 'user/message', seq: 3, data: { source: { kind: 'agent-message' } } }]
    createdSession.handleUpdate({ sessionId: 'agy-t2', update: { sessionUpdate: 'session_info_update', title: 'Subagent Title Should Skip' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(appended.length, 1)
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('AntigravityCompactCommand prioritizes current model selection including -vision routes and survives model switches', async () => {
  const { AntigravityCompactCommand } = await import('../src/host/compact-command.js')
  const registered = new Map()
  const listeners = new Map()
  let agentDisposedCount = 0
  let headerProvider = 'deepseek'
  let currentProvider = `${PROVIDER}-vision`
  const agent = {
    id: 'compact-switch-1',
    session: {
      id: 'compact-switch-1',
      requestHeader: () => ({ config: { provider: headerProvider } }),
    },
    model: { current: () => ({ provider: currentProvider, model: 'gemini-4-neon' }) },
    ctx: {
      on: (event, fn) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      inject: (_deps, fn) => {
        const names = []
        fn({
          commands: {
            register: def => {
              registered.set(def.name, def)
              names.push(def.name)
            },
          },
        })
        return {
          dispose: () => {
            agentDisposedCount += 1
            for (const name of names) registered.delete(name)
          },
        }
      },
    },
  }
  const rootListeners = new Map()
  const ctx = {
    logger: { warn() {} },
    agents: { list: () => [agent] },
    on: (event, fn) => {
      const list = rootListeners.get(event) ?? []
      list.push(fn)
      rootListeners.set(event, list)
      return () => {}
    },
    effect: () => () => {},
  }
  const compactCalls = []
  const cmd = new AntigravityCompactCommand(
    ctx,
    { compactSession: async (a, raw) => { compactCalls.push({ id: a.id, raw }); return { kind: 'success', text: 'ok' } } },
    { snapshotBinding: () => ({ agySessionId: 'agy-1' }) },
  )
  cmd.install()

  // Even when prior requestHeader was deepseek, active antigravity-acp-vision route shadows /compact.
  assert.equal(registered.has('compact'), true)
  const out = await registered.get('compact').handler({ agent, rawInput: ' keep facts' })
  assert.equal(out.kind, 'success')
  assert.deepEqual(compactCalls, [{ id: 'compact-switch-1', raw: ' keep facts' }])

  // Switching active model to deepseek hands /compact back to global DSH handler.
  currentProvider = 'deepseek'
  for (const fn of listeners.get('session/event') ?? []) fn(agent.session, { type: 'model/selection' })
  assert.equal(registered.has('compact'), false)
  assert.equal(agentDisposedCount, 1)

  await cmd.dispose()
})
