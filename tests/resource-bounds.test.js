import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { MAX_QUOTA_STREAM_BYTES, readStreamText } from '../src/host/quota-service.js'

test('AntigravityAcpAdapter defaults tighten subprocess pool and clear bounded session maps on dispose', async () => {
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), {}, {
    get: async () => null,
    put: async () => {},
  })

  assert.equal(adapter.maxCachedSessions, 4)
  assert.equal(adapter.sessionIdleTtlMs, 8 * 60 * 1000)
  assert.equal(adapter.subagentIdleTtlMs, 60 * 1000)

  for (let i = 0; i < 250; i += 1) {
    const sid = `sess-${i}`
    await adapter.setSessionSandbox(sid, i % 2 === 0)
  }
  assert.equal(adapter.sandboxOverrideBySession.size, 200)
  assert.equal(adapter.sandboxOverrideBySession.has('sess-0'), false)
  assert.equal(adapter.sandboxOverrideBySession.has('sess-249'), true)

  await adapter.dispose()
  assert.equal(adapter.sandboxOverrideBySession.size, 0)
  assert.equal(adapter.permissionAuditBySession.size, 0)
  assert.equal(adapter.latestCommandsBySession.size, 0)
  assert.equal(adapter.lastCommandsKeyBySession.size, 0)
  assert.equal(adapter.subagentRecordsBySession.size, 0)
  assert.equal(adapter.incompleteReconnectBySession.size, 0)
  assert.equal(adapter.pendingEnvOverrides.size, 0)
  assert.equal(adapter.recordedHomeActive.size, 0)
})

test('readStreamText caps quota subprocess output at MAX_QUOTA_STREAM_BYTES', async () => {
  assert.equal(MAX_QUOTA_STREAM_BYTES, 1024 * 1024)
  const chunk = Buffer.alloc(256 * 1024, 0x61)
  const stream = Readable.from([chunk, chunk, chunk, chunk, chunk, chunk])
  const text = await readStreamText(stream, 600 * 1024)
  assert.equal(Buffer.byteLength(text, 'utf8'), 600 * 1024)
})
