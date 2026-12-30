import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agent as acpAgent, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { BindingStore } from '../src/host/binding-store.js'
import {
  buildCatalogFromSession,
  CACHED_MODEL_BADGE,
  CATALOG_FRESH_TTL_MS,
  COLD_START_WAIT_MS,
  DISCOVERY_TIMEOUT_MS,
  INCOMPLETE_RECONNECT_COOLDOWN_MS,
} from '../src/host/catalog.js'
import { resolveConfig } from '../src/host/config.js'
import { apply } from '../src/host/index.js'

function writableFromPassThrough(passThrough) {
  return new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        passThrough.write(chunk, err => (err ? reject(err) : resolve()))
      })
    },
    close() { passThrough.end() },
    abort() { passThrough.destroy() },
  })
}

function createFakeAcpChild(setupAgent, { ignoreGracefulEnd = false } = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false
  let terminated = false
  const waitForExitCalls = []

  const app = acpAgent({ name: 'fake-agy-swr' })
  setupAgent(app)
  const serverConn = app.connect(ndJsonStream(writableFromPassThrough(stdout), Readable.toWeb(stdin)))

  stdin.on('end', () => {
    if (ignoreGracefulEnd || exited) return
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
    get terminated() { return terminated },
    get waitForExitCalls() { return waitForExitCalls },
    terminate() {
      terminated = true
      if (exited) return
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
        const onAbort = () => { cleanup(); resolve(false) }
        const onDone = () => { cleanup(); resolve(true) }
        const cleanup = () => { signal?.removeEventListener('abort', onAbort) }
        void done.then(onDone, onDone)
        if (signal) {
          if (signal.aborted) { onAbort(); return }
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
  }
}

function createMemoryStorageDomain() {
  const backing = new Map()
  return {
    async open(spec) {
      const domainTables = backing.get(spec.name) ?? new Map()
      backing.set(spec.name, domainTables)
      const parsedTables = new Map()
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const rawRows = domainTables.get(tableName) ?? new Map()
        domainTables.set(tableName, rawRows)
        const validated = new Map()
        for (const [k, v] of rawRows.entries()) validated.set(k, tableSpec.valueSchema.parse(v))
        parsedTables.set(tableName, {
          get: key => validated.get(key),
          keys: () => validated.keys(),
          async put(key, value) {
            const parsed = tableSpec.valueSchema.parse(value)
            validated.set(key, parsed)
            rawRows.set(key, parsed)
          },
          async delete(key) { validated.delete(key); return rawRows.delete(key) },
          async deleteMany(keys) {
            let count = 0
            for (const key of keys) { validated.delete(key); if (rawRows.delete(key)) count += 1 }
            return count
          },
        })
      }
      return { table: name => parsedTables.get(name), async close() {} }
    },
  }
}

function createSampleSession(modelIds = ['gemini-4-neon', 'claude-opus-5-5', 'gemini-pro-orchestrator-neon']) {
  return {
    sessionId: 'agy-cat-1',
    promptCapabilities: { image: true },
    configOptions: [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: modelIds[0],
        options: modelIds.map(id => ({ value: id, name: id })),
      },
      {
        type: 'select',
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  }
}

function createTestCtx({ spawnFn, agent } = {}) {
  const agentsMap = new Map(agent ? [[agent.id, agent]] : [])
  return {
    logger: { warn() {}, info() {} },
    agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
    workingDirectory: { get: () => '/repo/swr' },
    subprocess: { resolveExecutable: async bin => bin, spawn: spawnFn },
    get: () => undefined,
  }
}

test('SWR constants and family priority ordering match specification', () => {
  assert.equal(CATALOG_FRESH_TTL_MS, 10 * 60 * 1000)
  assert.equal(COLD_START_WAIT_MS, 2_500)
  assert.equal(DISCOVERY_TIMEOUT_MS, 45_000)
  assert.equal(INCOMPLETE_RECONNECT_COOLDOWN_MS, 60_000)
  assert.deepEqual(CACHED_MODEL_BADGE, { text: { en: 'Cached', zh: '缓存' }, tone: 'warning' })

  const catalog = buildCatalogFromSession({
    promptCapabilities: { image: false },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'other-z',
        options: [
          { value: 'other-z', name: 'Other Z' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Gemini Pro Orchestrator Neon' },
          { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'other-a', name: 'Other A' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator-carbon', name: 'Orchestrator Carbon' },
        ],
      },
    ],
  })

  assert.deepEqual(
    catalog.models.map(m => m.id),
    [
      'gemini-4-carbon',
      'gemini-4-neon',
      'claude-sonnet-4-5',
      'claude-opus-5-5',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator-carbon',
      'other-z',
      'other-a',
    ],
  )
  assert.ok(catalog.models.every(m => m.description === (/orchestrator/i.test(m.id) ? 'ACP · Planner + Executor' : 'ACP · Native tools')))
})

test('Case 1: listModels() returns in 0ms from persisted lastGoodCatalog without spawning when fresh', async () => {
  let fakeNow = 10_000_000
  let spawnCount = 0
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  await store.putCatalogCache({
    fetchedAt: fakeNow - 60_000,
    supportsImage: true,
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'ACP · Native tools' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'ACP · Native tools' },
    ],
  })

  const ctx = createTestCtx({ spawnFn: () => { spawnCount += 1; throw new Error('must not spawn') } })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    now: () => fakeNow,
    sleepCheckIntervalMs: 0,
  })

  try {
    const t0 = Date.now()
    const models = await adapter.listModels(PROVIDER)
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 50, `expected 0ms fresh cache return, took ${elapsed}ms`)
    assert.equal(spawnCount, 0)
    assert.deepEqual(models.map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
    assert.ok(models.every(m => m.badge === undefined))

    const resolved = await adapter.resolveModel(PROVIDER, 'claude-opus-5-5')
    assert.equal(resolved.id, 'claude-opus-5-5')
    assert.equal(spawnCount, 0)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 1b: cold-start empty catalog is ignored, not cached, and retried to recovery', async () => {
  const fakeNow = 30_000_000
  let spawnCount = 0
  let refreshUpdates = 0
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  await store.putCatalogCache({
    fetchedAt: fakeNow,
    supportsImage: true,
    models: [],
  })

  const ctx = createTestCtx({
    spawnFn: () => {
      spawnCount += 1
      const empty = spawnCount === 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.new, async () =>
            empty ? createSampleSession([]) : createSampleSession(['gemini-4-neon', 'claude-opus-5-5']))
      })
    },
  })
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    now: () => fakeNow,
    sleepCheckIntervalMs: 0,
    onModelsUpdated: () => { refreshUpdates += 1 },
  })

  try {
    const first = await adapter.listModels(PROVIDER)
    assert.deepEqual(first, [])
    assert.equal(spawnCount, 1)
    assert.deepEqual(store.getCatalogCache().models, [])

    for (let i = 0; i < 150 && refreshUpdates === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(refreshUpdates, 1)
    assert.ok(spawnCount >= 2)
    assert.deepEqual(store.getCatalogCache().models.map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])

    const recovered = await adapter.listModels(PROVIDER)
    assert.deepEqual(recovered.map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 2: stale cache returns 0ms with Cached badge, runs single-flight background refresh, and emits llm/models-updated', async () => {
  let fakeNow = 20_000_000
  let spawnCount = 0
  let refreshUpdates = 0
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  await store.putCatalogCache({
    fetchedAt: fakeNow - CATALOG_FRESH_TTL_MS - 1_000,
    supportsImage: false,
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'ACP · Native tools' }],
  })

  const ctx = createTestCtx({
    spawnFn: () => {
      spawnCount += 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.new, async () => {
            await new Promise(resolve => setTimeout(resolve, 25))
            return createSampleSession(['gemini-4-neon', 'claude-opus-5-5'])
          })
      })
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    now: () => fakeNow,
    sleepCheckIntervalMs: 0,
    onModelsUpdated: () => { refreshUpdates += 1 },
  })

  try {
    // Concurrent calls on stale cache must return immediately with Cached badge and coalesce to 1 spawn.
    const [first, second] = await Promise.all([
      adapter.listModels(PROVIDER),
      adapter.listModels(PROVIDER),
    ])
    assert.equal(first.length, 1)
    assert.deepEqual(first[0].badge, CACHED_MODEL_BADGE)
    assert.deepEqual(second[0].badge, CACHED_MODEL_BADGE)

    // Verify DSH LlmRuntime accepts models carrying CACHED_MODEL_BADGE.
    const runtime = Object.create(LlmRuntime.prototype)
    runtime.registration = () => ({ provider: { id: PROVIDER }, adapter })
    runtime.detachedModalities = m => m
    const listedViaRuntime = await runtime.listModels(PROVIDER)
    assert.deepEqual(listedViaRuntime[0].badge, CACHED_MODEL_BADGE)

    // Wait for background single-flight refresh to settle (bounded polling; parallel suites can be slow).
    for (let i = 0; i < 100 && (spawnCount === 0 || refreshUpdates === 0); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(spawnCount, 1)
    assert.equal(refreshUpdates, 1)
    assert.equal(adapter.catalogStale, false)

    // Subsequent listModels() returns fresh models without badge and without spawning again.
    const fresh = await adapter.listModels(PROVIDER)
    assert.deepEqual(fresh.map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
    assert.ok(fresh.every(m => m.badge === undefined))
    assert.equal(spawnCount, 1)

    // Persisted catalog cache is updated too.
    assert.deepEqual(store.getCatalogCache().models.map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
  } finally {
    await adapter.dispose()
    await store.close()
  }

  // Also verify host index wires onModelsUpdated -> ctx.emit('llm/models-updated', PROVIDER) (not registration.replace).
  const emitted = []
  let replaceCount = 0
  const effects = []
  const hostStorage = createMemoryStorageDomain()
  let registeredAdapter
  const hostCtx = {
    logger: { warn() {}, info() {} },
    agents: { list: () => [] },
    llm: {
      registerAdapter: (_providers, inst) => {
        registeredAdapter = inst
        return { replace: () => { replaceCount += 1 } }
      },
    },
    storageDomain: hostStorage,
    emit: (event, payload) => { emitted.push([event, payload]) },
    on: () => () => {},
    effect: fn => { const d = fn(); effects.push(d); return d },
  }
  await apply(hostCtx, {})
  registeredAdapter.onModelsUpdated?.()
  assert.deepEqual(emitted, [['llm/models-updated', PROVIDER]])
  assert.equal(replaceCount, 0)
  for (const dispose of effects.reverse()) await dispose?.()
})

test('Case 3: cold start with hanging probe returns [] within bounded wait without blocking other providers, then notifies when ready', async () => {
  let resolveNewSession
  let spawnCount = 0
  let updatedCount = 0
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })

  const ctx = createTestCtx({
    spawnFn: () => {
      spawnCount += 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.new, () => new Promise(resolve => {
            resolveNewSession = resolve
          }))
      })
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    coldStartWaitMs: 60,
    discoveryTimeoutMs: 5_000,
    sleepCheckIntervalMs: 0,
    onModelsUpdated: () => { updatedCount += 1 },
  })

  try {
    const startAt = Date.now()
    const [otherProviderModels, agyModels] = await Promise.all([
      Promise.resolve([{ id: 'deepseek-chat', provider: 'deepseek' }]),
      adapter.listModels(PROVIDER),
    ])
    const elapsed = Date.now() - startAt
    assert.deepEqual(otherProviderModels.map(m => m.id), ['deepseek-chat'])
    assert.deepEqual(agyModels, [])
    assert.ok(elapsed < 250, `expected bounded cold-start return, took ${elapsed}ms`)
    assert.equal(spawnCount, 1)

    // resolveModel() while still unpopulated also returns bounded fallback without throwing.
    const fallbackResolved = await adapter.resolveModel(PROVIDER, 'gemini-4-neon')
    assert.equal(fallbackResolved.id, 'gemini-4-neon')
    assert.equal(fallbackResolved.provider, PROVIDER)
    assert.equal(spawnCount, 1) // still coalesced single-flight!

    // Now the slow background probe finishes: catalog populates, persists, and emits onModelsUpdated.
    resolveNewSession(createSampleSession(['gemini-4-neon', 'claude-opus-5-5']))
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(updatedCount, 1)
    assert.deepEqual((await adapter.listModels(PROVIDER)).map(m => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
    assert.equal(store.getCatalogCache().models.length, 2)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 4: 15s discovery timeout force-terminates hanging probe with zero lingering process', async () => {
  let spawnedChild
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })

  const ctx = createTestCtx({
    spawnFn: () => {
      spawnedChild = createFakeAcpChild(app => {
        app.onRequest(methods.agent.initialize, () => new Promise(() => {}))
      }, { ignoreGracefulEnd: true })
      return spawnedChild
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    coldStartWaitMs: 20,
    discoveryTimeoutMs: 70,
    sleepCheckIntervalMs: 0,
  })

  try {
    const models = await adapter.listModels(PROVIDER)
    assert.deepEqual(models, [])
    assert.equal(spawnedChild.terminated, false)

    // Wait past discoveryTimeoutMs (70ms).
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(spawnedChild.terminated, true)
    assert.ok(spawnedChild.waitForExitCalls.every(sig => sig instanceof AbortSignal))
    assert.equal(adapter.discovery, undefined)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 5: incomplete catalog reconnect in streamWithConfig obeys 60s cooldown', async () => {
  let fakeNow = 1_000_000
  let spawnCount = 0
  const spawnedChildren = []
  const agent = {
    id: 'dsh-incomp-1',
    session: { id: 'dsh-incomp-1', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }

  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const ctx = createTestCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      const idx = spawnCount
      const offeredModels = idx === 1
        ? ['gemini-4-neon']
        : idx === 2
          ? ['gemini-4-neon', 'claude-opus-5-5']
          : ['gemini-4-neon', 'claude-opus-5-5', 'gemini-4-carbon']
      const child = createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, () => createSampleSession(offeredModels))
          .onRequest(methods.agent.session.resume, () => createSampleSession(offeredModels))
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
            configOptions: createSampleSession(offeredModels).configOptions.map(opt =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt),
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `proc-${idx}` } },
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
    incompleteReconnectCooldownMs: INCOMPLETE_RECONNECT_COOLDOWN_MS,
    sleepCheckIntervalMs: 0,
  })

  const humanMsg = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const drain = async iter => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }

  try {
    // Turn 1 caches proc #1 (only knows gemini-4-neon).
    const t1 = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'dsh-incomp-1',
      messages: [humanMsg('u1', 'turn 1')],
    }))
    assert.ok(t1.some(c => c.type === 'text-delta' && c.text === 'proc-1'))
    assert.equal(spawnCount, 1)

    // Turn 2 asks for claude-opus-5-5 (missing from cached proc #1) -> reconnects once to proc #2!
    const t2 = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'claude-opus-5-5',
      sessionId: 'dsh-incomp-1',
      messages: [humanMsg('u1', 'turn 1'), { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'proc-1' }] }, humanMsg('u2', 'turn 2')],
    }))
    assert.ok(t2.some(c => c.type === 'text-delta' && c.text === 'proc-2'))
    assert.equal(spawnCount, 2)

    // Turn 3 asks for gemini-4-carbon 10s later (within 60s cooldown) -> must NOT reconnect!
    fakeNow += 10_000
    await assert.rejects(
      () => drain(adapter.stream({
        provider: PROVIDER,
        model: 'gemini-4-carbon',
        sessionId: 'dsh-incomp-1',
        messages: [
          humanMsg('u1', 'turn 1'), { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'proc-1' }] },
          humanMsg('u2', 'turn 2'), { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'proc-2' }] },
          humanMsg('u3', 'turn 3'),
        ],
      })),
      /unavailable/i,
    )
    assert.equal(spawnCount, 2)

    // Turn 4 advances past 60s cooldown -> reconnects to proc #3 and succeeds!
    fakeNow += 55_000
    const t4 = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-carbon',
      sessionId: 'dsh-incomp-1',
      messages: [
        humanMsg('u1', 'turn 1'), { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'proc-1' }] },
        humanMsg('u2', 'turn 2'), { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'proc-2' }] },
        humanMsg('u3', 'turn 3'),
      ],
    }))
    assert.ok(t4.some(c => c.type === 'text-delta' && c.text === 'proc-3'))
    assert.equal(spawnCount, 3)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 6: early config_option_update before session/new settles is retained without reconnecting', async () => {
  let spawnCount = 0
  const agent = {
    id: 'dsh-early-cfg',
    session: { id: 'dsh-early-cfg', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const modeOnlyConfig = [{
    id: 'mode',
    category: 'mode',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }],
  }]

  const ctx = createTestCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, async ({ client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: 'agy-early-1',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: createSampleSession(['gemini-4-neon']).configOptions,
              },
            })
            return { sessionId: 'agy-early-1', configOptions: modeOnlyConfig }
          })
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
            configOptions: createSampleSession(['gemini-4-neon']).configOptions.map(opt =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt),
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'early-ok' } },
            })
            return { stopReason: 'end_turn' }
          })
      })
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
    modelCatalogWaitMs: 50,
  })
  const drain = async iter => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }

  try {
    const chunks = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'dsh-early-cfg',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'early-ok'))
    assert.equal(spawnCount, 1)
    assert.equal(store.get('dsh-early-cfg')?.agySessionId, 'agy-early-1')
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 7: trailing config_option_update after mode-only session/new unblocks waitForModelCatalog without reconnect', async () => {
  let spawnCount = 0
  const agent = {
    id: 'dsh-trailing-cfg',
    session: { id: 'dsh-trailing-cfg', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const modeOnlyConfig = [{
    id: 'mode',
    category: 'mode',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }],
  }]

  const ctx = createTestCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, ({ client }) => {
            setTimeout(() => {
              void client.notify(methods.client.session.update, {
                sessionId: 'agy-trailing-1',
                update: {
                  sessionUpdate: 'config_option_update',
                  configOptions: createSampleSession(['gemini-4-neon']).configOptions,
                },
              }).catch(() => {})
            }, 30)
            return { sessionId: 'agy-trailing-1', configOptions: modeOnlyConfig }
          })
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
            configOptions: createSampleSession(['gemini-4-neon']).configOptions.map(opt =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt),
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'trailing-ok' } },
            })
            return { stopReason: 'end_turn' }
          })
      })
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
    modelCatalogWaitMs: 300,
  })
  const drain = async iter => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }

  try {
    const chunks = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'dsh-trailing-cfg',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'trailing-ok'))
    assert.equal(spawnCount, 1)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 8: cold-start mode-only session reconnects once automatically and double-empty fails without caching or orphan binding', async () => {
  let spawnCount = 0
  let alwaysEmpty = false
  const spawnedChildren = []
  const statusUpdates = []
  const agent = {
    id: 'dsh-cold-empty',
    session: { id: 'dsh-cold-empty', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const modeOnlyConfig = [{
    id: 'mode',
    category: 'mode',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }],
  }]

  const ctx = createTestCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      const empty = alwaysEmpty || spawnCount === 1
      const child = createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, () => (
            empty
              ? { sessionId: `agy-empty-${spawnCount}`, configOptions: modeOnlyConfig }
              : { ...createSampleSession(['gemini-4-neon']), sessionId: `agy-full-${spawnCount}` }
          ))
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
            configOptions: createSampleSession(['gemini-4-neon']).configOptions.map(opt =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt),
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered-cold' } },
            })
            return { stopReason: 'end_turn' }
          })
      })
      spawnedChildren.push(child)
      return child
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
    modelCatalogWaitMs: 35,
    statusService: { update: (_id, patch) => statusUpdates.push(patch) },
  })
  const drain = async iter => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }

  try {
    // 1. Cold-start empty -> auto-evict + 1x reconnect -> succeeds transparently!
    const chunks = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'dsh-cold-empty',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'recovered-cold'))
    assert.equal(spawnCount, 2)
    assert.equal(spawnedChildren[0].terminated, true)
    assert.ok(statusUpdates.some(patch => patch.phase === 'reconnecting'))
    assert.equal(store.get('dsh-cold-empty')?.agySessionId, 'agy-full-2')

    // 2. Double empty catalog on a fresh session -> ACP_MODEL_UNAVAILABLE, no cached session, no orphan binding.
    alwaysEmpty = true
    spawnCount = 0
    spawnedChildren.length = 0
    const agent2 = {
      id: 'dsh-double-empty',
      session: { id: 'dsh-double-empty', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
      model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
    }
    ctx.agents = {
      get: id => (id === 'dsh-double-empty' ? agent2 : id === 'dsh-cold-empty' ? agent : undefined),
      list: () => [agent, agent2],
    }
    await assert.rejects(
      () => drain(adapter.stream({
        provider: PROVIDER,
        model: 'gemini-4-neon',
        sessionId: 'dsh-double-empty',
        messages: [{ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
      })),
      error => error.code === 'ACP_MODEL_UNAVAILABLE' && /without a model catalog/i.test(error.message),
    )
    assert.equal(spawnCount, 2)
    assert.equal(spawnedChildren.every(c => c.terminated), true)
    assert.equal(adapter.sessions.has('dsh-double-empty'), false)
    assert.equal(store.get('dsh-double-empty'), undefined)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 9: warm session probes same AcpProcess via session/new when initial catalog is empty before evicting', async () => {
  let spawnCount = 0
  let newSessionCalls = 0
  let closedProbeSessions = 0
  const agent = {
    id: 'dsh-warm-probe',
    session: { id: 'dsh-warm-probe', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const modeOnlyConfig = [{
    id: 'mode',
    category: 'mode',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }],
  }]

  const ctx = createTestCtx({
    agent,
    spawnFn: () => {
      spawnCount += 1
      return createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
          .onRequest(methods.agent.session.new, () => {
            newSessionCalls += 1
            if (newSessionCalls === 1) return { sessionId: 'agy-warm-1', configOptions: modeOnlyConfig }
            return { ...createSampleSession(['gemini-4-neon']), sessionId: 'agy-probe-2' }
          })
          .onRequest('session/close', () => {
            closedProbeSessions += 1
            return {}
          })
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
            configOptions: createSampleSession(['gemini-4-neon']).configOptions.map(opt =>
              opt.id === params.configId ? { ...opt, currentValue: params.value } : opt),
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'warm-probe-ok' } },
            })
            return { stopReason: 'end_turn' }
          })
      })
    },
  })

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, {
    sleepCheckIntervalMs: 0,
    modelCatalogWaitMs: 30,
  })
  const drain = async iter => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }

  try {
    const chunks = await drain(adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'dsh-warm-probe',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'warm-probe-ok'))
    assert.equal(spawnCount, 1)
    assert.equal(newSessionCalls, 2)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(closedProbeSessions, 1)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})
