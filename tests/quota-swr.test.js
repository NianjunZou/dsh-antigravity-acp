import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { resolveConfig } from '../src/host/config.js'
import { AntigravityQuotaService, hasExpiredQuotaWindow } from '../src/host/quota-service.js'

function makeUsageJson(pct, resetIso) {
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini',
          buckets: [{ id: '5h', name: '5-hour', window: '5h', remaining_fraction: pct, reset_time: resetIso }],
        }],
      },
    },
  })
}

test('AntigravityQuotaService serves fresh cache, triggers SWR background refresh, and expires on resetTime', async () => {
  let now = 1_000_000
  let spawnCount = 0
  let persisted = null
  const resetIso = new Date(now + 120_000).toISOString()

  const store = {
    getQuotaCache: () => persisted,
    putQuotaCache: async value => { persisted = value },
    clearQuotaCache: async () => { persisted = null },
  }
  const ctx = {
    get: () => undefined,
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => {
        spawnCount += 1
        const pct = spawnCount === 1 ? 0.9 : 0.85
        return {
          stdin: { end() {} },
          stdout: Readable.from([makeUsageJson(pct, resetIso)]),
          stderr: Readable.from([]),
          waitForExit: async () => true,
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate() {},
        }
      },
    },
  }
  const config = resolveConfig({})
  const service = new AntigravityQuotaService(config, ctx, { store, now: () => now })

  // 1. Cold start executes agy usage --json once and persists.
  const first = await service.getQuota()
  assert.equal(spawnCount, 1)
  assert.equal(first.stale, false)
  assert.equal(first.quota.groups[0].buckets[0].remainingPercent, 90)
  assert.ok(persisted)

  // 2. Within fresh window (10s later) returns immediately without spawning.
  now += 10_000
  const fresh = await service.getQuota()
  assert.equal(spawnCount, 1)
  assert.equal(fresh.stale, false)

  // 3. Inside SWR window (45s after fetch) returns stale immediately and refreshes in background.
  now += 35_000
  const swr = await service.getQuota()
  assert.equal(swr.stale, true)
  assert.equal(swr.quota.groups[0].buckets[0].remainingPercent, 90)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(spawnCount, 2)
  const afterBg = await service.getQuota()
  assert.equal(afterBg.quota.groups[0].buckets[0].remainingPercent, 85)

  // 4. Past resetTime invalidates cache even inside fresh window.
  assert.equal(hasExpiredQuotaWindow(afterBg.quota, Date.parse(resetIso) + 1), true)

  // 5. Cold restart loads persisted cache immediately.
  const service2 = new AntigravityQuotaService(config, ctx, { store, now: () => now })
  const warmRestart = await service2.getQuota()
  assert.equal(spawnCount, 2)
  assert.equal(warmRestart.quota.groups[0].buckets[0].remainingPercent, 85)

  service.dispose()
  service2.dispose()
})

test('quota failure reports the agy stderr instead of claiming empty output', async () => {
  const ctx = {
    get: () => undefined,
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => ({
        stdin: { end() {} },
        stdout: Readable.from([]),
        stderr: Readable.from(['Error: Eligibility check failed: Post "https://example.invalid": EOF\n']),
        waitForExit: async () => true,
        done: Promise.resolve({ exitCode: 1, signal: null }),
        terminate() {},
      }),
    },
  }
  const service = new AntigravityQuotaService(resolveConfig({}), ctx)
  await assert.rejects(() => service.getQuota(), /agy usage failed: .*Eligibility check failed/)
  service.dispose()
})
