import assert from 'node:assert/strict'
import os from 'node:os'
import test from 'node:test'
import { resolveConfig } from '../src/host/config.js'
import { apply } from '../src/host/index.js'
import { PROVIDER } from '../src/host/usage-projection.js'
import { createAntigravitySearchDriver } from '../src/host/web-search-driver.js'

function createFakeCtx({ local = true } = {}) {
  return {
    subprocess: { spawn() { throw new Error('unexpected real spawn') } },
    get(key) {
      if (key === 'webServer') return { host: local ? '127.0.0.1' : '0.0.0.0' }
      if (key === 'subprocess') return this.subprocess
      return undefined
    },
  }
}

test('web-search-driver executes read-only ACP search_web with model selection and cleanup', async () => {
  const events = []
  let capturedStartOptions

  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig({ dangerouslySkipPermissions: true, sandbox: false }),
    catalogWaitMs: 50,
    startProcess: async options => {
      capturedStartOptions = options
      return {
        async newSession(cwd, mcpServers) {
          events.push({ type: 'newSession', cwd, mcpServers })
          return {
            sessionId: 'agy-search-1',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Neon' },
                  { value: 'gemini-4-flash', name: 'Flash' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          }
        },
        async setConfigOption(sessionId, configId, value) {
          events.push({ type: 'setConfigOption', sessionId, configId, value })
          return undefined
        },
        async prompt(sessionId, input) {
          events.push({ type: 'prompt', sessionId, input })
          options.onUpdate({
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              name: 'search_web',
              kind: 'search',
              status: 'in_progress',
            },
          })
          options.onUpdate({
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-1',
              status: 'completed',
              rawOutput: {
                results: [
                  { title: 'Raw Doc', url: 'https://example.com/raw-only' },
                  { title: 'JSON Guide', url: 'https://example.com/guide' },
                ],
              },
            },
          })
          options.onUpdate({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: JSON.stringify({
                  summary: 'Grounded summary from ACP search_web.',
                  sources: [
                    { title: 'Official Guide', url: 'https://example.com/guide', snippet: 'Relevant snippet' },
                    { title: 'Bad Scheme', url: 'javascript:alert(1)' },
                  ],
                }),
              },
            },
          })
          return { stopReason: 'end_turn' }
        },
        async closeSession(sessionId) {
          events.push({ type: 'closeSession', sessionId })
        },
        async dispose() {
          events.push({ type: 'dispose' })
        },
        async forceTerminate() {
          events.push({ type: 'forceTerminate' })
        },
      }
    },
  })

  assert.equal(driver.supportsModel(PROVIDER, 'gemini-4-flash'), true)
  const result = await driver.search({
    provider: PROVIDER,
    model: 'gemini-4-flash',
    reasoningEffort: 'minimal',
    query: 'dsh webSearchDrivers',
    maxResults: 5,
  })

  assert.equal(capturedStartOptions.config.sandbox, false)
  assert.equal(capturedStartOptions.config.dangerouslySkipPermissions, false)
  assert.equal(capturedStartOptions.cwd, os.tmpdir())

  assert.deepEqual(events.filter(e => e.type === 'setConfigOption'), [
    { type: 'setConfigOption', sessionId: 'agy-search-1', configId: 'model', value: 'gemini-4-flash' },
    { type: 'setConfigOption', sessionId: 'agy-search-1', configId: 'thought_level', value: 'low' },
  ])
  assert.equal(events.some(e => e.type === 'closeSession'), true)
  assert.equal(events.some(e => e.type === 'dispose'), false)
  assert.equal(events.some(e => e.type === 'forceTerminate'), false)

  await driver.dispose()
  assert.equal(events.some(e => e.type === 'dispose'), true)

  assert.equal(result.protocol, 'acp-search-web')
  assert.equal(result.content, 'Grounded summary from ACP search_web.')
  assert.deepEqual(result.sources, [
    { url: 'https://example.com/guide', title: 'Official Guide', snippet: 'Relevant snippet' },
    { url: 'https://example.com/raw-only', title: 'Raw Doc' },
  ])
})

test('web-search-driver waits for delayed cold-start config_option_update before switching model', async () => {
  let switchedTo
  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig(),
    catalogWaitMs: 500,
    startProcess: async options => ({
      async newSession() {
        setTimeout(() => {
          options.onUpdate({
            sessionId: 'agy-cold-1',
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  id: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [
                    { value: 'gemini-4-neon', name: 'Neon' },
                    { value: 'gemini-4-carbon', name: 'Carbon' },
                  ],
                },
              ],
            },
          })
        }, 15)
        return { sessionId: 'agy-cold-1', configOptions: [] }
      },
      async setConfigOption(_sid, configId, value) {
        if (configId === 'model') switchedTo = value
      },
      async prompt(sessionId) {
        options.onUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-cold', name: 'search_web', kind: 'search' },
        })
        options.onUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '{"summary":"ok","sources":[{"url":"https://docs.example.org/cold"}]}' },
          },
        })
      },
      async dispose() {},
      async forceTerminate() {},
    }),
  })

  const out = await driver.search({ model: 'gemini-4-carbon', query: 'cold start catalog' })
  assert.equal(switchedTo, 'gemini-4-carbon')
  assert.equal(out.sources[0].url, 'https://docs.example.org/cold')
})

test('web-search-driver rejects hallucinated URLs when no search tool executed', async () => {
  let disposed = false
  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig(),
    catalogWaitMs: 10,
    startProcess: async options => ({
      async newSession() {
        return { sessionId: 'agy-no-search', configOptions: [] }
      },
      async prompt(sessionId) {
        options.onUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '{"summary":"Guessed from memory","sources":[{"url":"https://example.com/hallucinated"}]}',
            },
          },
        })
      },
      async dispose() { disposed = true },
      async forceTerminate() {},
    }),
  })

  await assert.rejects(
    () => driver.search({ query: 'ungrounded query' }),
    /did not execute a web search tool/i,
  )
  assert.equal(disposed, false)
  await driver.dispose()
  assert.equal(disposed, true)
})

test('web-search-driver permission policy allows only read-only search/fetch tools and rejects writes or bash', async () => {
  let searchDecision
  let bashDecision
  let writeDecision
  let placeholderDecision

  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig({ dangerouslySkipPermissions: true }),
    catalogWaitMs: 10,
    startProcess: async options => ({
      async newSession() {
        return { sessionId: 'agy-perm-1', configOptions: [] }
      },
      async prompt(sessionId) {
        searchDecision = await options.onPermission({
          sessionId,
          toolCall: { toolCallId: 'p1', name: 'search_web', kind: 'search' },
          options: [
            { optionId: 'allow-1', kind: 'allow_once' },
            { optionId: 'reject-1', kind: 'reject_once' },
          ],
        })
        bashDecision = await options.onPermission({
          sessionId,
          toolCall: { toolCallId: 'p2', name: 'run_command', kind: 'execute' },
          options: [
            { optionId: 'allow-2', kind: 'allow_once' },
            { optionId: 'reject-2', kind: 'reject_once' },
          ],
        })
        writeDecision = await options.onPermission({
          sessionId,
          toolCall: { toolCallId: 'p3', name: 'write_to_file', kind: 'edit' },
          options: [
            { optionId: 'allow-3', kind: 'allow_once' },
            { optionId: 'reject-3', kind: 'reject_once' },
          ],
        })
        placeholderDecision = await options.onPermission({
          sessionId,
          toolCall: { toolCallId: 'interaction_deadbeef', name: 'search_web', kind: 'search' },
          options: [{ optionId: 'allow-4', kind: 'allow_once' }],
        })
        options.onUpdate({
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'p1', name: 'search_web', kind: 'search' },
        })
        options.onUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Found: https://example.com/permitted' },
          },
        })
      },
      async dispose() {},
      async forceTerminate() {},
    }),
  })

  const out = await driver.search({ query: 'permission test' })
  assert.deepEqual(searchDecision, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.deepEqual(bashDecision, { outcome: { outcome: 'selected', optionId: 'reject-2' } })
  assert.deepEqual(writeDecision, { outcome: { outcome: 'selected', optionId: 'reject-3' } })
  assert.deepEqual(placeholderDecision, { outcome: { outcome: 'cancelled' } })
  assert.equal(out.sources[0].url, 'https://example.com/permitted')
})

test('web-search-driver forceTerminates and cancels on caller abort', async () => {
  const controller = new AbortController()
  let cancelled = false
  let forceTerminated = false
  let disposed = false

  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig(),
    catalogWaitMs: 10,
    startProcess: async () => ({
      async newSession() {
        return { sessionId: 'agy-abort-1', configOptions: [] }
      },
      async prompt(_sessionId, _input, signal) {
        controller.abort(new Error('caller cancelled'))
        throw signal?.reason ?? new Error('aborted')
      },
      async cancel() { cancelled = true },
      async dispose() { disposed = true },
      async forceTerminate() { forceTerminated = true },
    }),
  })

  await assert.rejects(() => driver.search({ query: 'abort query' }, controller.signal))
  assert.equal(cancelled, true)
  assert.equal(forceTerminated, true)
  assert.equal(disposed, false)
})

test('apply registers optional webSearchDrivers and succeeds when service is absent', async () => {
  const createTable = () => {
    const map = new Map()
    return {
      get: key => map.get(key),
      async put(key, val) { map.set(key, val) },
      keys: () => map.keys(),
      async delete(key) { map.delete(key) },
      async deleteMany(keys) { for (const k of keys) map.delete(k) },
    }
  }
  const createMockDomain = () => ({ table: () => createTable(), async close() {} })

  const registered = []
  let disposedDriver = false
  const disposers = []
  const injectCallbacks = []
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    agents: { list: () => [] },
    llm: { registerAdapter: () => ({ replace() {}, dispose() {} }) },
    storageDomain: { async open() { return createMockDomain() } },
    on() { return () => {} },
    emit() {},
    get() { return undefined },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(deps, fn) {
      injectCallbacks.push({ deps, fn })
    },
  }

  await apply(ctx, {})
  const wsdEntry = injectCallbacks.find(entry => Array.isArray(entry.deps) && entry.deps.includes('webSearchDrivers'))
  assert.ok(wsdEntry, 'apply must register optional inject(["webSearchDrivers"]) callback')

  const scopeDisposers = []
  const mockSubprocess = { spawn() { throw new Error('unexpected spawn') } }
  wsdEntry.fn({
    subprocess: mockSubprocess,
    get(key) {
      if (key === 'webServer') return { host: '127.0.0.1' }
      if (key === 'subprocess') return mockSubprocess
      return undefined
    },
    webSearchDrivers: {
      register(providers, driver) {
        registered.push({ providers, driver })
        return () => { disposedDriver = true }
      },
    },
    effect(execute) {
      const d = execute()
      if (typeof d === 'function') scopeDisposers.push(d)
      return d
    },
  })

  assert.equal(registered.length, 1)
  assert.deepEqual(registered[0].providers, [PROVIDER])
  assert.equal(typeof registered[0].driver.search, 'function')

  for (const d of scopeDisposers) await d()
  assert.equal(disposedDriver, true)

  for (const d of disposers.reverse()) await d()
})

test('web-search-driver reuses warm AcpProcess across sequential searches and enforces maxConcurrent', async () => {
  let startCount = 0
  let closeCount = 0
  let disposeCount = 0
  let nextSid = 0
  let activePrompts = 0
  let peakPrompts = 0

  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig(),
    catalogWaitMs: 10,
    idleTtlMs: 90_000,
    maxConcurrent: 2,
    startProcess: async options => {
      startCount += 1
      return {
        async newSession() {
          nextSid += 1
          return { sessionId: `warm-${nextSid}`, configOptions: [] }
        },
        async prompt(sessionId) {
          activePrompts += 1
          peakPrompts = Math.max(peakPrompts, activePrompts)
          await new Promise(resolve => setTimeout(resolve, 25))
          activePrompts -= 1
          options.onUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: `tc-${sessionId}`, name: 'search_web', kind: 'search' },
          })
          options.onUpdate({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `https://example.com/${sessionId}` },
            },
          })
        },
        async closeSession() { closeCount += 1 },
        async dispose() { disposeCount += 1 },
        async forceTerminate() {},
      }
    },
  })

  const results = await Promise.all([
    driver.search({ query: 'first query' }),
    driver.search({ query: 'second query' }),
    driver.search({ query: 'third query' }),
  ])
  assert.equal(results.length, 3)
  assert.equal(startCount, 1)
  assert.equal(peakPrompts, 2)
  assert.equal(closeCount, 3)
  assert.equal(disposeCount, 0)

  await driver.dispose()
  assert.equal(disposeCount, 1)
})

test('web-search-driver caches resolveExecutable missing agy result in supportsModel', async () => {
  let resolveCalls = 0
  const ctx = {
    subprocess: {
      spawn() { throw new Error('unexpected spawn') },
      async resolveExecutable() {
        resolveCalls += 1
        return ''
      },
    },
    get(key) {
      if (key === 'webServer') return { host: '127.0.0.1' }
      if (key === 'subprocess') return this.subprocess
      return undefined
    },
  }
  const driver = createAntigravitySearchDriver({ ctx, config: resolveConfig(), binaryCheckTtlMs: 30_000 })
  assert.equal(driver.supportsModel(PROVIDER, 'gemini-4-flash'), true)
  await new Promise(resolve => setTimeout(resolve, 10))
  const res = driver.supportsModel(PROVIDER, 'gemini-4-flash')
  assert.equal(res.supported, false)
  assert.match(res.reason, /agy/i)
  assert.equal(resolveCalls, 1)
  await driver.dispose()
})

test('web-search-driver dispose() aborts in-flight startProcess without hanging', async () => {
  let aborted = false
  const driver = createAntigravitySearchDriver({
    ctx: createFakeCtx(),
    config: resolveConfig(),
    startProcess: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('aborted on dispose'))
      }, { once: true })
    }),
  })

  const searchPromise = driver.search({ query: 'hanging start' })
  await new Promise(resolve => setTimeout(resolve, 15))
  const t0 = Date.now()
  await driver.dispose()
  assert.ok(Date.now() - t0 < 500, 'dispose must abort in-flight startup promptly')
  assert.equal(aborted, true)
  await assert.rejects(() => searchPromise)
})
