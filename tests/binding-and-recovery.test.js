import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agent as acpAgent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'
import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { BindingStore, bindingDomain, modelContextDomain, truncateSummary } from '../src/host/binding-store.js'
import { resolveConfig } from '../src/host/config.js'
import {
  AntigravityError,
  classifyAcpError,
  isAuthRequired,
  isNetworkOrProxyError,
  isSessionNotFoundError,
  publicError,
} from '../src/host/errors.js'
import { isAgentMessage, isHumanMessage, rebaseBindingAfterRewind, resolvePendingMessages } from '../src/host/model-utils.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

function createSchemaValidatingStorageDomain(initialData = {}) {
  const backing = new Map()
  for (const [domainName, tables] of Object.entries(initialData)) {
    const tableMap = new Map()
    for (const [tableName, rows] of Object.entries(tables)) {
      tableMap.set(tableName, new Map(Object.entries(rows)))
    }
    backing.set(domainName, tableMap)
  }

  return {
    async open(spec) {
      const domainTables = backing.get(spec.name) ?? new Map()
      backing.set(spec.name, domainTables)
      const parsedTables = new Map()

      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const rawRows = domainTables.get(tableName) ?? new Map()
        domainTables.set(tableName, rawRows)
        const validated = new Map()
        for (const [key, value] of rawRows.entries()) {
          validated.set(key, tableSpec.valueSchema.parse(value))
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
        async close() {},
      }
    },
  }
}

test('BindingStore.open reads legacy v0.1.0 binding records cleanly without migration', async () => {
  const storageDomain = createSchemaValidatingStorageDomain({
    [bindingDomain.name]: {
      bindings: {
        'dsh-sess-1': {
          agySessionId: 'agy-legacy-1',
          cwd: '/repo/project',
          forwardedUserCount: 3,
          lastUserSignature: 'deadbeef'.repeat(8),
          lastAgyModel: 'gemini-4-hydrogen',
        },
      },
    },
    [modelContextDomain.name]: {},
  })

  const store = await BindingStore.open({ storageDomain })
  try {
    const legacy = store.get('dsh-sess-1')
    assert.equal(legacy.agySessionId, 'agy-legacy-1')
    assert.equal(legacy.cwd, '/repo/project')
    assert.equal(legacy.forwardedUserCount, 3)
    assert.equal(legacy.lastUserSignature, 'deadbeef'.repeat(8))
    assert.equal(legacy.lastAgyModel, 'gemini-4-hydrogen')
    assert.equal(legacy.lastForwardedMessageId, undefined)
    assert.equal(legacy.lastSummary, undefined)
  } finally {
    await store.close()
  }
})

test('truncateSummary enforces <= 2048 bytes and chars cleanly on multi-byte text', () => {
  assert.equal(truncateSummary(undefined), undefined)
  assert.equal(truncateSummary('   \n\t  '), undefined)
  assert.equal(truncateSummary('  short summary  '), 'short summary')

  const cjk = '测'.repeat(1000) // 1000 chars, 3000 UTF-8 bytes
  const truncatedCjk = truncateSummary(cjk, 2048)
  assert.ok(truncatedCjk.endsWith('…'))
  assert.ok(truncatedCjk.length <= 2048)
  assert.ok(Buffer.byteLength(truncatedCjk, 'utf8') <= 2048)

  const ascii = 'a'.repeat(3000)
  const truncatedAscii = truncateSummary(ascii, 2048)
  assert.equal(truncatedAscii.length, 2046)
  assert.equal(Buffer.byteLength(truncatedAscii, 'utf8'), 2048)
  assert.ok(truncatedAscii.endsWith('…'))

  const emojis = '🚀'.repeat(600) // each emoji is 2 UTF-16 code units, 4 UTF-8 bytes
  const truncatedEmoji = truncateSummary(emojis, 21)
  assert.ok(truncatedEmoji.endsWith('…'))
  assert.ok(truncatedEmoji.length <= 21)
  assert.ok(Buffer.byteLength(truncatedEmoji, 'utf8') <= 21)
  assert.equal(Buffer.from(truncatedEmoji, 'utf8').toString('utf8'), truncatedEmoji)
})

test('BindingStore persists, loads, and clears catalog_cache', async () => {
  const storageDomain = createSchemaValidatingStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  try {
    assert.equal(store.getCatalogCache(), undefined)
    const sampleCatalog = {
      fetchedAt: 1734500000000,
      supportsImage: true,
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          description: 'ACP · Native tools',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'high',
          },
        },
        {
          id: 'gemini-pro-orchestrator-neon',
          name: 'Orchestrator',
        },
      ],
      defaultReasoning: {
        efforts: [{ id: 'medium', name: 'Medium' }],
        defaultEffort: 'medium',
      },
    }
    await store.putCatalogCache(sampleCatalog)
    assert.deepEqual(store.getCatalogCache(), sampleCatalog)
    await store.clearCatalogCache()
    assert.equal(store.getCatalogCache(), undefined)
  } finally {
    await store.close()
  }
})

const userMsg = (id, text, extraContent = []) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }, ...extraContent],
})
const ctxMsg = (id, text) => ({
  id,
  role: 'user',
  source: { kind: 'runtime-context', form: 'snapshot' },
  content: [{ type: 'text', text }],
})
const assistantMsg = (id, text) => ({
  id,
  role: 'assistant',
  content: [{ type: 'text', text }],
})
const checkpointMsg = (id, text) => ({
  id,
  role: 'user',
  source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
  content: [{ type: 'text', text }],
})

test('resolvePendingMessages with lastForwardedMessageId survives offloaded images and re-serialization', () => {
  const messages = [
    userMsg('m1', 'look at this image', [{ type: 'image', offloaded: true, attachment: { attachmentId: 'att-1', name: 'a.png' } }]),
    ctxMsg('m1-ctx-after', 'trailing context from turn 1'),
    assistantMsg('a1', 'I see a.png'),
    ctxMsg('m2-ctx-before', 'fresh snapshot before turn 2'),
    userMsg('m2', 'now edit foo.js'),
    ctxMsg('m2-ctx-after', 'trailing context from turn 2'),
  ]
  const binding = {
    agySessionId: 'agy-1',
    cwd: '/repo',
    forwardedUserCount: 1,
    lastForwardedMessageId: 'm1',
  }

  const res = resolvePendingMessages(messages, binding, isHumanMessage)
  assert.equal(res.diverged, false)
  assert.equal(res.matchedBy, 'message-id')
  assert.deepEqual(res.pending.map(m => m.id), ['m2-ctx-before', 'm2', 'm2-ctx-after'])
  assert.deepEqual(res.pendingPrompts.map(m => m.id), ['m2'])

  // Retrying before any new prompt arrives returns empty pending (no diverged error).
  const noNew = resolvePendingMessages(messages.slice(0, 3), binding, isHumanMessage)
  assert.equal(noNew.diverged, false)
  assert.equal(noNew.matchedBy, 'message-id')
  assert.deepEqual(noNew.pending, [])
  assert.deepEqual(noNew.pendingPrompts, [])
})

test('resolvePendingMessages recovers after compact-checkpoint when lastForwardedMessageId was compacted away', () => {
  const messages = [
    checkpointMsg('cp-1', 'Summary of earlier conversation'),
    assistantMsg('a-cp', 'Acknowledged summary'),
    ctxMsg('c-new', 'runtime context'),
    userMsg('m5', 'continue with step 2'),
  ]
  const binding = {
    agySessionId: 'agy-1',
    cwd: '/repo',
    forwardedUserCount: 4,
    lastForwardedMessageId: 'm4-compacted-away',
  }

  const res = resolvePendingMessages(messages, binding, isHumanMessage)
  assert.equal(res.diverged, false)
  assert.equal(res.matchedBy, 'compact-checkpoint')
  assert.deepEqual(res.pending.map(m => m.id), ['c-new', 'm5'])
  assert.deepEqual(res.pendingPrompts.map(m => m.id), ['m5'])

  // Without checkpoint and without matching ID, history truly diverged.
  const trulyDiverged = resolvePendingMessages([userMsg('m99', 'rewritten')], binding, isHumanMessage)
  assert.equal(trulyDiverged.diverged, true)
  assert.equal(trulyDiverged.matchedBy, 'diverged')
})

test('resolvePendingMessages falls back to forwardedUserCount for legacy bindings without lastForwardedMessageId', () => {
  const messages = [
    { id: 'r1', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'task 1' }] },
    assistantMsg('a1', 'done 1'),
    { id: 'r2', role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'task 2' }] },
  ]
  const promptPred = m => isHumanMessage(m) || isAgentMessage(m)
  const legacyBinding = {
    agySessionId: 'agy-legacy',
    cwd: '/repo',
    forwardedUserCount: 1,
    lastUserSignature: 'legacy-sig',
  }

  const res = resolvePendingMessages(messages, legacyBinding, promptPred)
  assert.equal(res.diverged, false)
  assert.equal(res.matchedBy, 'count-fallback')
  assert.deepEqual(res.pendingPrompts.map(m => m.id), ['r2'])

  const shrunk = resolvePendingMessages([], legacyBinding, promptPred)
  assert.equal(shrunk.diverged, true)
  assert.equal(shrunk.matchedBy, 'diverged')
})

test('DSH rewind re-anchors the cursor and continues the same agy session with a reminder notice', async () => {
  const marker = { id: 'rw-1', role: 'user', source: { kind: 'dsh-rewind' }, content: [{ type: 'text', text: '(empty message)' }] }
  const bound = { agySessionId: 'agy-before-rewind', cwd: '/repo/recovery', forwardedUserCount: 2, lastForwardedMessageId: 'u2' }
  const rebased = rebaseBindingAfterRewind([userMsg('u1', 'one'), assistantMsg('a1', 'ok'), marker], bound, isHumanMessage)
  assert.equal(rebased.forwardedUserCount, 1)
  assert.equal(rebased.lastForwardedMessageId, 'u1')
  assert.equal(rebased.agySessionId, 'agy-before-rewind')
  const afterRebase = resolvePendingMessages([userMsg('u1', 'one'), assistantMsg('a1', 'ok'), marker, userMsg('u3', 'continue')], rebased, isHumanMessage)
  assert.equal(afterRebase.diverged, false)
  assert.deepEqual(afterRebase.pendingPrompts.map(m => m.id), ['u3'])
  const toFirst = rebaseBindingAfterRewind([marker, userMsg('u3', 'only one retained prompt')], bound, isHumanMessage)
  assert.equal(toFirst.forwardedUserCount, 0)
  assert.equal('lastForwardedMessageId' in toFirst, false)
  assert.deepEqual(
    resolvePendingMessages([marker, userMsg('u3', 'only one retained prompt')], toFirst, isHumanMessage).pendingPrompts.map(m => m.id),
    ['u3'],
  )
  assert.equal(rebaseBindingAfterRewind([userMsg('u1', 'one')], bound, isHumanMessage), undefined)

  const storageDomain = createSchemaValidatingStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  let spawnCount = 0
  let resumedId
  const promptedTexts = []
  const { ctx } = makeRecoveryEnv(storageDomain, () => {
    spawnCount += 1
    return createRecoveryChild((app) => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
        .onRequest(methods.agent.session.resume, ({ params }) => {
          resumedId = params.sessionId
          return { configOptions: sampleConfigOptions() }
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
          promptedTexts.push(params.prompt.map(block => block.text ?? '').join(''))
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } },
          })
          return { stopReason: 'end_turn' }
        })
    })
  })
  await store.put('dsh-rec-1', bound)
  const statusService = new RuntimeStatusService({ get: () => undefined })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0, statusService })

  try {
    const messages = [
      userMsg('u1', 'one'),
      assistantMsg('a1', 'ok'),
      marker,
      userMsg('u3', 'continue after rewind'),
    ]
    const chunks = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-rec-1',
      messages,
    }))
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'continued'))
    assert.equal(spawnCount, 1)
    assert.equal(resumedId, 'agy-before-rewind')
    assert.equal(promptedTexts[0], 'continue after rewind')
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 2)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u3')
    assert.equal(statusService.getSnapshot('dsh-rec-1').rewindNotice, true)

    // The marker stays in the transcript, but later turns must NOT re-anchor again.
    const next = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-rec-1',
      messages: [...messages, assistantMsg('a3', 'continued'), userMsg('u4', 'next question')],
    }))
    assert.ok(next.some(chunk => chunk.type === 'text-delta' && chunk.text === 'continued'))
    assert.equal(promptedTexts[1], 'next question')
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 3)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u4')
    assert.equal(statusService.getSnapshot('dsh-rec-1').rewindNotice, false)
  } finally {
    await adapter.dispose()
    await statusService.dispose()
    await store.close()
  }
})

test('errors.js classifies auth, network/proxy, session-not-found, RPC, AntigravityError, and disconnect accurately', () => {
  assert.equal(isAuthRequired({ code: -32000 }), true)
  assert.equal(classifyAcpError({ code: -32000 }).code, 'ACP_AUTH_REQUIRED')

  assert.equal(isNetworkOrProxyError(new Error('fetch failed'), 'HTTP 400 Bad Request'), true)
  assert.equal(isNetworkOrProxyError({ code: 'ECONNRESET' }), true)
  assert.equal(isNetworkOrProxyError(new Error('ok'), 'proxy TLS handshake EOF'), true)
  assert.equal(classifyAcpError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }).code, 'ACP_NETWORK_OR_PROXY')

  assert.equal(isSessionNotFoundError({ code: -32002 }), true)
  assert.equal(isSessionNotFoundError(new Error('Session expired on upstream')), true)
  assert.equal(isSessionNotFoundError(new Error('generic failure'), 'Unknown session agy-123'), true)

  // Generic disconnect and network errors must NEVER be classified as session-not-found.
  assert.equal(isSessionNotFoundError(new Error('Process exited unexpectedly')), false)
  assert.equal(isSessionNotFoundError({ code: 'ECONNRESET', message: 'socket hang up' }), false)
  assert.equal(classifyAcpError(new Error('Process exited unexpectedly')).code, 'ACP_DISCONNECTED')

  const withSummary = classifyAcpError({ code: -32002 }, { lastSummary: 'Edited auth.js and passed 4 tests' })
  assert.equal(withSummary.code, 'ACP_SESSION_NOT_FOUND')
  assert.match(withSummary.message, /Edited auth\.js and passed 4 tests/)

  const withoutSummary = classifyAcpError(new Error('session not found'))
  assert.equal(withoutSummary.code, 'ACP_SESSION_NOT_FOUND')
  assert.doesNotMatch(withoutSummary.message, /Last execution/i)

  const stall = new AntigravityError('ACP_STALL_TIMEOUT', 'stalled for 120s')
  assert.deepEqual(classifyAcpError(stall), { code: 'ACP_STALL_TIMEOUT', message: 'stalled for 120s' })
  assert.equal(classifyAcpError({ code: -32602, message: 'Invalid params' }).code, 'ACP_RPC_ERROR')
  assert.deepEqual(publicError(new Error('disconnected')), {
    code: 'ACP_DISCONNECTED',
    message: 'Antigravity disconnected. Reopen the Session and retry.',
  })
})

function writableFromPassThrough(passThrough) {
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

function createRecoveryChild(setupAgent) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false

  const app = acpAgent({ name: 'fake-agy-recovery' })
  setupAgent(app, {
    emitStderr(chunk) { stderr.write(chunk) },
  })
  const serverConn = app.connect(ndJsonStream(writableFromPassThrough(stdout), Readable.toWeb(stdin)))

  stdin.on('end', () => {
    if (exited) return
    exited = true
    serverConn.close()
    stdout.end()
    stderr.end()
    resolveDone({ exitCode: 0, signal: null })
  })

  return {
    stdin,
    stdout,
    stderr,
    done,
    terminate() {
      if (exited) return
      exited = true
      serverConn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit(signal) {
      if (exited) return Promise.resolve(true)
      return new Promise(resolve => {
        void done.then(() => resolve(true), () => resolve(true))
        if (signal) {
          if (signal.aborted) { resolve(false); return }
          signal.addEventListener('abort', () => resolve(false), { once: true })
        }
      })
    },
  }
}

function sampleConfigOptions(model = 'gemini-4-neon') {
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
  ]
}

function makeRecoveryEnv(storageDomain, spawnFn) {
  const agent = {
    id: 'dsh-rec-1',
    session: { id: 'dsh-rec-1', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === 'dsh-rec-1' ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/recovery' },
    subprocess: { resolveExecutable: async bin => bin, spawn: spawnFn },
    get: () => undefined,
  }
  return { agent, ctx, storageDomain }
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

test('two-stage cursor: zero-activity failure never advances cursor, so retry succeeds without ACP_DUPLICATE_PROMPT', async () => {
  const storageDomain = createSchemaValidatingStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  let spawnCount = 0

  const { ctx } = makeRecoveryEnv(storageDomain, () => {
    spawnCount += 1
    const idx = spawnCount
    return createRecoveryChild((app, helpers) => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-cursor-1', configOptions: sampleConfigOptions() }))
        .onRequest(methods.agent.session.resume, () => ({ configOptions: sampleConfigOptions() }))
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
          const lastBlock = params.prompt.at(-1)?.text ?? ''
          // First turn succeeds. Turn 2 fails with zero activity on attempt 1 (and auto-heal attempt 2).
          if (lastBlock.includes('turn 2') && idx <= 2) {
            helpers.emitStderr('ECONNRESET while contacting upstream\n')
            throw RequestError.internalError(undefined, 'ECONNRESET')
          }
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${lastBlock}` } },
          })
          return { stopReason: 'end_turn' }
        })
    })
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
  })
  try {
    // Turn 1 advances cursor to 1 / u1.
    const t1 = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-rec-1',
      messages: [userMsg('u1', 'turn 1')],
    }))
    assert.ok(t1.some(c => c.type === 'text-delta' && c.text === 'ok:turn 1'))
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 1)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u1')

    // Turn 2 fails with zero activity -> classified as ACP_NETWORK_OR_PROXY, cursor stays at 1 / u1!
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-rec-1',
        messages: [userMsg('u1', 'turn 1'), assistantMsg('a1', 'ok:turn 1'), userMsg('u2', 'turn 2')],
      })),
      error => error.code === 'ACP_NETWORK_OR_PROXY',
    )
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 1)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u1')

    // Manual retry of u2 succeeds cleanly without ACP_DUPLICATE_PROMPT!
    const t2Retry = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-rec-1',
      messages: [userMsg('u1', 'turn 1'), assistantMsg('a1', 'ok:turn 1'), userMsg('u2', 'turn 2')],
    }))
    assert.ok(t2Retry.some(c => c.type === 'text-delta' && c.text === 'ok:turn 2'))
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 2)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u2')
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('two-stage cursor commits on first session/update even if a mid-stream failure follows', async () => {
  const storageDomain = createSchemaValidatingStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const { ctx } = makeRecoveryEnv(storageDomain, () => createRecoveryChild((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'agy-mid-fail', configOptions: sampleConfigOptions() }))
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial chunk' } },
        })
        throw RequestError.internalError(undefined, 'mid-stream crash')
      })
  }))
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-rec-1',
        messages: [userMsg('u1', 'turn 1')],
      })),
      error => error.code === 'ACP_RPC_ERROR',
    )
    assert.equal(store.get('dsh-rec-1').forwardedUserCount, 1)
    assert.equal(store.get('dsh-rec-1').lastForwardedMessageId, 'u1')
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('resumeSession falls back to loadSession with replaying gate dropping historical tool/usage updates while preserving config_option_update', async () => {
  const replayedConfig = sampleConfigOptions('claude-opus-5-5')
  let contextWindowCalls = 0
  let loadCalled = 0

  const child = createRecoveryChild((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.resume, () => {
        throw RequestError.methodNotFound('session/resume')
      })
      .onRequest(methods.agent.session.load, async ({ params, client }) => {
        loadCalled += 1
        // Emit historical updates during replay; only config_option_update should be retained.
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'hist-tc-1', title: 'Old Bash', kind: 'execute', status: 'in_progress' },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'hist-tc-1', status: 'completed' },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 99999, size: 123456 },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'old thought' } },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'plan', entries: [{ content: 'old step', status: 'completed', priority: 'medium' }] },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: replayedConfig },
        })
        return {}
      })
  })

  const session = await NativeAcpSession.start({
    runtime: { resolveExecutable: async bin => bin, spawn: () => child },
    config: resolveConfig({}),
    agent: { id: 'dsh-rec-load' },
    approval: undefined,
    cwd: '/repo/recovery',
    sessionId: 'agy-load-1',
    onContextWindow: () => { contextWindowCalls += 1 },
  })
  try {
    assert.equal(loadCalled, 1)
    assert.equal(session.sessionId, 'agy-load-1')
    assert.equal(session.replaying, false)
    assert.equal(session.currentModel, 'claude-opus-5-5')
    assert.equal(session.lastUsage, undefined)
    assert.equal(contextWindowCalls, 0)

    // Also verify handleUpdate directly respects session.replaying = true.
    let forwardedUpdates = 0
    session.activeUpdate = () => { forwardedUpdates += 1 }
    session.replaying = true
    session.handleUpdate({
      sessionId: 'agy-load-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-ignored', title: 'ignored', kind: 'read' },
    })
    session.handleUpdate({
      sessionId: 'agy-load-1',
      update: { sessionUpdate: 'usage_update', used: 500, size: 1000 },
    })
    session.handleUpdate({
      sessionId: 'agy-load-1',
      update: { sessionUpdate: 'config_option_update', configOptions: sampleConfigOptions('gemini-4-neon') },
    })
    assert.equal(forwardedUpdates, 0)
    assert.equal(session.currentModel, 'gemini-4-neon')
    assert.equal(session.lastUsage, undefined)
    session.replaying = false
  } finally {
    await session.close()
  }

  // Auth error on resumeSession must NOT fall back to loadSession.
  let loadCalledOnAuth = 0
  const authChild = createRecoveryChild((app) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
      .onRequest(methods.agent.session.resume, () => { throw RequestError.authRequired() })
      .onRequest(methods.agent.session.load, () => { loadCalledOnAuth += 1; return {} })
  })
  await assert.rejects(
    () => NativeAcpSession.start({
      runtime: { resolveExecutable: async bin => bin, spawn: () => authChild },
      config: resolveConfig({}),
      agent: { id: 'dsh-rec-auth' },
      approval: undefined,
      cwd: '/repo/recovery',
      sessionId: 'agy-auth-1',
    }),
    error => isAuthRequired(error),
  )
  assert.equal(loadCalledOnAuth, 0)
})

test('transient failure preserves agySessionId, and ACP_SESSION_NOT_FOUND preserves and surfaces lastSummary', async () => {
  const persistedSummary = 'Edited auth.js and verified 12 tests'
  const storageDomain = createSchemaValidatingStorageDomain({
    [bindingDomain.name]: {
      bindings: {
        'dsh-rec-1': {
          agySessionId: 'agy-keep-42',
          cwd: '/repo/recovery',
          forwardedUserCount: 1,
          lastForwardedMessageId: 'u1',
          lastSummary: persistedSummary,
        },
      },
    },
    [modelContextDomain.name]: {},
  })
  const store = await BindingStore.open({ storageDomain })

  let failKind = 'transient'
  const { ctx } = makeRecoveryEnv(storageDomain, () => createRecoveryChild((app, helpers) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: false } }))
      .onRequest(methods.agent.session.resume, () => {
        if (failKind === 'transient') {
          helpers.emitStderr('ECONNRESET upstream\n')
          throw RequestError.internalError(undefined, 'ECONNRESET')
        }
        throw RequestError.sessionNotFound('agy-keep-42')
      })
  }))

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
  })
  try {
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-rec-1',
        messages: [userMsg('u1', 'first'), assistantMsg('a1', 'done'), userMsg('u2', 'second')],
      })),
      error => error.code === 'ACP_NETWORK_OR_PROXY',
    )
    assert.equal(store.get('dsh-rec-1').agySessionId, 'agy-keep-42')
    assert.equal(store.get('dsh-rec-1').lastSummary, persistedSummary)

    failKind = 'not-found'
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-rec-1',
        messages: [userMsg('u1', 'first'), assistantMsg('a1', 'done'), userMsg('u2', 'second')],
      })),
      error => (
        error.code === 'ACP_SESSION_NOT_FOUND'
        && error.message.includes(persistedSummary)
      ),
    )
    assert.equal(store.get('dsh-rec-1').agySessionId, 'agy-keep-42')
    assert.equal(store.get('dsh-rec-1').lastSummary, persistedSummary)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('legacy takeover binding adopts the old prompt ordinal and resumes the same agy session', async () => {
  const storageDomain = createSchemaValidatingStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  let spawnCount = 0
  let resumedId
  const prompted = []
  const { ctx } = makeRecoveryEnv(storageDomain, () => {
    spawnCount += 1
    return createRecoveryChild(app => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
        .onRequest(methods.agent.session.resume, ({ params }) => {
          resumedId = params.sessionId
          return { configOptions: sampleConfigOptions() }
        })
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
          prompted.push(params.prompt.map(block => block.text ?? '').join(''))
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'adopted ok' } },
          })
          return { stopReason: 'end_turn' }
        })
    })
  })
  await store.put('dsh-rec-1', {
    agySessionId: 'agy-legacy-adopt',
    cwd: '/repo/recovery',
    forwardedUserCount: 0,
    legacyTakeover: { promptOrdinal: 2, fromProvider: 'acp-antigravity-acp' },
  })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    const chunks = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-rec-1',
      messages: [
        userMsg('u1', 'one'), assistantMsg('a1', 'ok'),
        userMsg('u2', 'two'), assistantMsg('a2', 'ok2'),
        userMsg('u3', 'three'),
      ],
    }))
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'adopted ok'))
    assert.equal(spawnCount, 1)
    assert.equal(resumedId, 'agy-legacy-adopt')
    assert.deepEqual(prompted, ['three'])
    const after = store.get('dsh-rec-1')
    assert.equal(after.forwardedUserCount, 3)
    assert.equal(after.lastForwardedMessageId, 'u3')
    assert.equal('legacyTakeover' in after, false)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})
