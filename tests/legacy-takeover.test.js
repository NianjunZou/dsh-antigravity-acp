import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { BindingStore } from '../src/host/binding-store.js'
import { LegacyTakeoverService } from '../src/host/legacy-takeover.js'
import { adoptLegacyTakeoverBinding, isHumanMessage, resolvePendingMessages } from '../src/host/model-utils.js'

function createStorageDomain() {
  const open = new Set()
  return {
    async open(spec) {
      if (open.has(spec.name)) throw new Error(`${spec.name} is already-open`)
      open.add(spec.name)
      const tables = {}
      for (const name of Object.keys(spec.tables)) {
        const rows = new Map()
        tables[name] = {
          get: key => rows.get(key),
          keys: () => rows.keys(),
          async put(key, value) { rows.set(key, value) },
          async delete(key) { return rows.delete(key) },
          async deleteMany(keys) {
            let n = 0
            for (const key of keys) if (rows.delete(key)) n += 1
            return n
          },
        }
      }
      return {
        table: name => tables[name],
        async close() { open.delete(spec.name) },
      }
    },
  }
}

function tmpLegacyDb() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-legacy-takeover-'))
  const path = join(dir, 'sidecar.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE bindings (
    dsh_session_id TEXT PRIMARY KEY,
    time INTEGER NOT NULL,
    acp_provider_id TEXT,
    acp_session_id TEXT,
    payload TEXT NOT NULL
  )`)
  const payload = {
    agent: { name: 'Antigravity ACP Server', version: '1.5.32' },
    agentSessionId: 'agy-old-session-1',
    bindingEpoch: 1,
    canonicalCwd: '/repo/legacy',
    committedPromptOrdinal: 2,
    provider: 'antigravity',
    // The old adapter's launch fingerprint blocks resumption after env edits;
    // takeover deliberately ignores it and adopts by the stable agy session id.
    launchFingerprint: {
      command: '/old/path/agy', args: ['acp'], envKeys: ['HTTP_PROXY'],
      nativeStateEnv: [{ key: 'HOME', present: true, hash16: '0000000000000000' }],
    },
  }
  db.prepare('insert into bindings values (?, ?, ?, ?, ?)').run(
    'session-old-1', 1000, 'acp-antigravity-acp', 'agy-old-session-1', JSON.stringify(payload),
  )
  db.close()
  return { dir, path }
}

const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] })

test('legacy takeover lists old ACP bindings, writes our binding, switches model, and never touches the old db', async () => {
  const { dir, path } = tmpLegacyDb()
  const store = await BindingStore.open({ storageDomain: createStorageDomain() })
  const selected = []
  const agent = {
    session: { requestHeader: () => ({ config: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'high' } }) },
    model: { select: selection => selected.push(selection) },
  }
  const sessionController = {
    async list() { return { items: [{ sessionId: 'session-old-1', title: 'Old titled session' }] } },
    async resolveAgent(id) { assert.equal(id, 'session-old-1'); return agent },
  }
  const ctx = { get: key => key === 'sessionController' ? sessionController : undefined }
  const service = new LegacyTakeoverService(ctx, {
    store,
    adapter: { async listModels(provider) { assert.equal(provider, 'antigravity-acp'); return [{ id: 'gemini-4-neon', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'high' } }] } },
    legacyDbPath: path,
  })

  try {
    const listed = await service.listCandidates()
    assert.equal(listed.available, true)
    assert.equal(listed.items.length, 1)
    const candidate = listed.items[0]
    assert.equal(candidate.sessionId, 'session-old-1')
    assert.equal(candidate.title, 'Old titled session')
    assert.equal(candidate.oldProvider, 'acp-antigravity-acp')
    assert.equal(candidate.agentSessionId, 'agy-old-session-1')
    assert.equal(candidate.cwd, '/repo/legacy')
    assert.equal(candidate.promptOrdinal, 2)
    assert.equal(candidate.alreadyBoundByUs, false)

    const taken = await service.takeOver('session-old-1')
    assert.equal(taken.modelSwitched, true)
    assert.deepEqual(selected[0], { provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'high' })

    const binding = store.get('session-old-1')
    assert.equal(binding.agySessionId, 'agy-old-session-1')
    assert.equal(binding.cwd, '/repo/legacy')
    assert.equal(binding.forwardedUserCount, 0)
    assert.equal(binding.legacyTakeover.promptOrdinal, 2)
    assert.equal(binding.legacyTakeover.fromProvider, 'acp-antigravity-acp')

    // Old sidecar stays intact for the old plugin/rollback.
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(db.prepare('select count(*) as n from bindings').get().n, 1)
      assert.equal(db.prepare('select acp_session_id from bindings').get().acp_session_id, 'agy-old-session-1')
    } finally { db.close() }

    const after = await service.listCandidates()
    assert.equal(after.items[0].alreadyTakenByUs, true)
  } finally {
    await store.close()
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy takeover degrades a copied reasoning effort that our fresh per-model catalog does not support', async () => {
  const { dir, path } = tmpLegacyDb()
  try {
    const run = async (model, reasoningEffort, listedModels) => {
      const store = await BindingStore.open({ storageDomain: createStorageDomain() })
      try {
        const selected = []
        const agent = {
          session: { requestHeader: () => ({ config: { provider: 'acp-antigravity-acp', model, reasoningEffort } }) },
          model: { select: selection => selected.push(selection) },
        }
        const ctx = { get: key => key === 'sessionController' ? { resolveAgent: async () => agent } : undefined }
        const service = new LegacyTakeoverService(ctx, {
          store,
          adapter: { async listModels() { return listedModels } },
          legacyDbPath: path,
        })
        await service.takeOver('session-old-1')
        service.dispose()
        return selected[0]
      } finally {
        await store.close()
      }
    }

    const gemini = [{ id: 'gemini-4-neon', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'high' } }]
    // Unsupported old level (xhigh) degrades along the ladder to the nearest supported level.
    const degraded = await run('gemini-4-neon', 'xhigh', gemini)
    assert.equal(degraded.provider, 'antigravity-acp')
    assert.equal(degraded.reasoningEffort, 'high')

    const kept = await run('gemini-4-neon', 'medium', gemini)
    assert.equal(kept.reasoningEffort, 'medium')

    // No reasoning levels on the target model: omit the effort instead of sending an unsupported one.
    const omitted = await run('gemini-pro-orchestrator-neon', 'medium', [{ id: 'gemini-pro-orchestrator-neon' }])
    assert.equal('reasoningEffort' in omitted, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy takeover rejects unknown sessions and requires a local Host', async () => {
  const { dir, path } = tmpLegacyDb()
  const store = await BindingStore.open({ storageDomain: createStorageDomain() })
  const service = new LegacyTakeoverService({ get: () => undefined }, { store, adapter: {}, legacyDbPath: path })
  try {
    await assert.rejects(() => service.takeOver('session-unknown'), err => err.code === 'LEGACY_SESSION_NOT_FOUND')
    const response = await service.handleRequest(new Request('http://localhost/api/antigravity-acp/legacy-takeover'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.value.items.length, 1)
    assert.equal(store.get('session-old-1'), undefined, 'GET must only list candidates; takeover needs confirmation')
  } finally {
    await store.close()
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy takeover requires a local Host', async () => {
  const { dir, path } = tmpLegacyDb()
  const store = await BindingStore.open({ storageDomain: createStorageDomain() })
  const ctx = { get: key => key === 'webServer' ? { host: '0.0.0.0' } : undefined }
  const service = new LegacyTakeoverService(ctx, { store, adapter: {}, legacyDbPath: path })
  try {
    const response = await service.handleRequest(new Request('http://localhost/api/antigravity-acp/legacy-takeover'))
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.code, 'ACP_NON_LOCALHOST_DISABLED')
  } finally {
    await store.close()
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('autoAdopt takes over every legacy Antigravity session by default and is idempotent', async () => {
  const { dir, path } = tmpLegacyDb()
  const db = new DatabaseSync(path)
  const second = JSON.stringify({ agentSessionId: 'agy-old-session-2', canonicalCwd: '/repo/legacy-2', committedPromptOrdinal: 1, provider: 'antigravity' })
  db.prepare('insert into bindings values (?, ?, ?, ?, ?)').run('session-old-2', 2000, 'acp-antigravity-acp', 'agy-old-session-2', second)
  const other = JSON.stringify({ agentSessionId: 'codex-session', canonicalCwd: '/repo/codex' })
  db.prepare('insert into bindings values (?, ?, ?, ?, ?)').run('session-codex', 3000, 'acp-codex-acp', 'codex-session', other)
  db.close()
  const store = await BindingStore.open({ storageDomain: createStorageDomain() })
  const service = new LegacyTakeoverService({ get: () => undefined }, { store, adapter: {}, legacyDbPath: path })
  try {
    const result = await service.autoAdopt()
    assert.equal(result.total, 2)
    assert.equal(result.adopted, 2)
    assert.equal(result.failed, 0)
    assert.equal(store.get('session-old-1').agySessionId, 'agy-old-session-1')
    assert.equal(store.get('session-old-2').agySessionId, 'agy-old-session-2')
    assert.equal(store.get('session-codex'), undefined)

    const again = await service.autoAdopt()
    assert.equal(again.adopted, 0)
    assert.equal(again.skipped, 2)
    assert.equal(again.failed, 0)
  } finally {
    await store.close()
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adoptLegacyTakeoverBinding turns old committedPromptOrdinal into our cursor and leaves only the new prompt pending', () => {
  const messages = [user('u1', 'one'), assistant('a1', 'ok'), user('u2', 'two'), assistant('a2', 'ok2'), user('u3', 'three')]
  const binding = {
    agySessionId: 'agy-old-session-1',
    cwd: '/repo/legacy',
    forwardedUserCount: 0,
    legacyTakeover: { promptOrdinal: 2, fromProvider: 'acp-antigravity-acp' },
  }
  const adopted = adoptLegacyTakeoverBinding(messages, binding, isHumanMessage)
  assert.equal(adopted.forwardedUserCount, 2)
  assert.equal(adopted.lastForwardedMessageId, 'u2')
  assert.equal('legacyTakeover' in adopted, false)
  const resolved = resolvePendingMessages(messages, adopted, isHumanMessage)
  assert.equal(resolved.diverged, false)
  assert.deepEqual(resolved.pendingPrompts.map(m => m.id), ['u3'])

  // If the ordinal is stale after a rewind/compaction, fall back to "all visible but the newest prompt".
  const fallback = adoptLegacyTakeoverBinding(messages, { ...binding, legacyTakeover: { promptOrdinal: 99 } }, isHumanMessage)
  assert.equal(fallback.forwardedUserCount, 2)
  assert.equal(fallback.lastForwardedMessageId, 'u2')
  assert.deepEqual(resolvePendingMessages(messages, fallback, isHumanMessage).pendingPrompts.map(m => m.id), ['u3'])

  const fromFirst = adoptLegacyTakeoverBinding([user('u1', 'only')], { ...binding, legacyTakeover: { promptOrdinal: 0 } }, isHumanMessage)
  assert.equal(fromFirst.forwardedUserCount, 0)
  assert.equal('lastForwardedMessageId' in fromFirst, false)
  assert.deepEqual(resolvePendingMessages([user('u1', 'only')], fromFirst, isHumanMessage).pendingPrompts.map(m => m.id), ['u1'])
})
