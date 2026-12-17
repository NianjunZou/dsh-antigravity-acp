import assert from 'node:assert/strict'
import test from 'node:test'
import { BindingStore, bindingDomain, modelContextDomain, truncateSummary } from '../src/host/binding-store.js'
import {
  AntigravityError,
  classifyAcpError,
  isAuthRequired,
  isNetworkOrProxyError,
  isSessionNotFoundError,
  publicError,
} from '../src/host/errors.js'
import { isAgentMessage, isHumanMessage, resolvePendingMessages } from '../src/host/model-utils.js'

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
  source: { kind: 'compaction-checkpoint' },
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

test('resolvePendingMessages recovers after compaction-checkpoint when lastForwardedMessageId was compacted away', () => {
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
  assert.equal(res.matchedBy, 'compaction-checkpoint')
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
