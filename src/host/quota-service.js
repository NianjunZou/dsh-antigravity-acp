import { buildSubprocessEnv } from './acp-process.js'
import {
  DEFAULT_FORCE_EXIT_WAIT_MS,
  DEFAULT_QUOTA_FRESH_MS,
  DEFAULT_QUOTA_STALE_MAX_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  resolveBinaryPath,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'

export const QUOTA_ROUTE = '/api/antigravity-acp/quota'
export const MAX_QUOTA_STREAM_BYTES = 1024 * 1024

function clampFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(1, value))
}

function normalizeResetTime(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString()
}

function parseJsonOutput(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) throw new Error('Antigravity returned empty quota output.')
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].startsWith('{')) continue
      try {
        return JSON.parse(lines[index])
      } catch {
        // Try earlier lines.
      }
    }
    throw new Error('Antigravity returned invalid JSON quota output.')
  }
}

export function parseAgyQuotaOutput(stdout, now = Date.now()) {
  const payload = parseJsonOutput(stdout)
  if (payload?.status && payload.status !== 'SUCCESS') {
    const detail = typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : `status ${payload.status}`
    throw new Error(`Antigravity quota query failed (${detail}).`)
  }
  const data = payload?.command?.data
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('Antigravity quota output is missing quota groups.')
  }
  const groups = []
  for (const rawGroup of data.groups) {
    if (!rawGroup || typeof rawGroup.name !== 'string' || !rawGroup.name.trim()) continue
    const buckets = []
    for (const rawBucket of Array.isArray(rawGroup.buckets) ? rawGroup.buckets : []) {
      const remainingFraction = clampFraction(rawBucket?.remaining_fraction)
      if (remainingFraction === undefined) continue
      const window = typeof rawBucket.window === 'string' && rawBucket.window.trim()
        ? rawBucket.window.trim()
        : typeof rawBucket.id === 'string' && rawBucket.id.trim()
          ? rawBucket.id.trim()
          : 'unknown'
      const id = typeof rawBucket.id === 'string' && rawBucket.id.trim()
        ? rawBucket.id.trim()
        : `${rawGroup.name}:${window}`
      const name = typeof rawBucket.name === 'string' && rawBucket.name.trim()
        ? rawBucket.name.trim()
        : window
      buckets.push({
        id,
        name,
        window,
        remainingFraction,
        remainingPercent: Math.round(remainingFraction * 100),
        resetTime: normalizeResetTime(rawBucket.reset_time),
        ...(typeof rawBucket.description === 'string' && rawBucket.description.trim()
          ? { description: rawBucket.description.trim() }
          : {}),
      })
    }
    if (buckets.length === 0) continue
    groups.push({
      name: rawGroup.name.trim(),
      ...(typeof rawGroup.description === 'string' && rawGroup.description.trim()
        ? { description: rawGroup.description.trim() }
        : {}),
      buckets,
    })
  }
  return {
    fetchedAt: now,
    ...(typeof data.description === 'string' && data.description.trim()
      ? { description: data.description.trim() }
      : {}),
    groups,
  }
}

export function hasExpiredQuotaWindow(quota, now = Date.now()) {
  if (!quota || !Array.isArray(quota.groups)) return true
  for (const group of quota.groups) {
    for (const bucket of group?.buckets ?? []) {
      if (typeof bucket?.resetTime === 'string' && bucket.resetTime) {
        const ts = Date.parse(bucket.resetTime)
        if (Number.isFinite(ts) && ts > 0 && ts <= now) return true
      }
    }
  }
  return false
}

export async function readStreamText(stream, maxBytes = MAX_QUOTA_STREAM_BYTES) {
  if (!stream) return ''
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    if (total + buf.length >= maxBytes) {
      if (maxBytes > total) chunks.push(buf.subarray(0, maxBytes - total))
      break
    }
    chunks.push(buf)
    total += buf.length
  }
  return Buffer.concat(chunks).toString('utf8')
}

function classifyQuotaError(error) {
  if (error?.code === 'ACP_NON_LOCALHOST_DISABLED') {
    return { status: 403, code: 'ACP_NON_LOCALHOST_DISABLED', message: error.message }
  }
  if (error?.code === 'ACP_QUOTA_TIMEOUT') {
    return { status: 504, code: 'ACP_QUOTA_TIMEOUT', message: error.message }
  }
  if (error?.code === 'ACP_DISPOSED') {
    return { status: 503, code: 'ACP_DISPOSED', message: error.message }
  }
  const message = error instanceof Error && error.message
    ? error.message
    : 'Failed to query Antigravity quota.'
  return { status: 503, code: 'ACP_QUOTA_UNAVAILABLE', message }
}

/**
 * SWR (Stale-While-Revalidate) Antigravity quota service backed by official `agy usage --json`.
 * - Memory + StorageDomain disk persistence (instant <50ms open even after DSH restart).
 * - Fresh window (`quotaFreshMs`, default 30s): instant return, zero background work.
 * - Stale window (`quotaStaleMaxMs`, default 10min): instant return + single-flight background refresh.
 * - Expired reset window or `?refresh=1`: synchronous refresh, degrading to stale cache on failure.
 */
export class AntigravityQuotaService {
  constructor(config, ctx, options = {}) {
    this.config = config
    this.ctx = ctx
    this.store = options.store
    this.now = options.now ?? (() => Date.now())
    this.cached = this.#loadPersistedCache()
    this.inFlight = undefined
    this.inFlightGeneration = 0
    this.generation = 0
    this.activeControllers = new Set()
    this.pendingWrites = new Set()
    this.disposed = false
  }

  #trackWrite(promise, label) {
    if (!promise || typeof promise.then !== 'function') return
    const tracked = promise.catch(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: ${label}: ${String(error)}`)
    })
    this.pendingWrites.add(tracked)
    void tracked.finally(() => { this.pendingWrites.delete(tracked) })
  }

  #loadPersistedCache() {
    try {
      const persisted = this.store?.getQuotaCache?.()
      if (persisted && typeof persisted.fetchedAt === 'number' && Array.isArray(persisted.groups)) {
        return persisted
      }
    } catch {
      // Ignore corrupt persisted cache; next query refreshes cleanly.
    }
    return undefined
  }

  invalidate({ clearPersisted = false } = {}) {
    this.generation += 1
    this.cached = undefined
    if (clearPersisted) {
      this.#trackWrite(this.store?.clearQuotaCache?.(), 'failed to clear quota cache')
    }
  }

  assertAllowed() {
    if (this.disposed) {
      const error = new Error('Antigravity quota service has been disposed.')
      error.code = 'ACP_DISPOSED'
      throw error
    }
    if (!isLocalDeployment(this.ctx)) {
      const error = new Error('Antigravity quota is only available on localhost DSH deployments.')
      error.code = 'ACP_NON_LOCALHOST_DISABLED'
      throw error
    }
  }

  #startRefresh(config) {
    if (this.inFlight && this.inFlightGeneration === this.generation) {
      return this.inFlight
    }
    const generation = this.generation
    const task = this.#runUsageCommand(config).then(
      quota => {
        if (!this.disposed && generation === this.generation) {
          this.cached = quota
          this.#trackWrite(this.store?.putQuotaCache?.(quota), 'failed to persist quota cache')
        }
        return quota
      },
    ).finally(() => {
      if (this.inFlight === task) this.inFlight = undefined
    })
    this.inFlight = task
    this.inFlightGeneration = generation
    return task
  }

  async getQuota({ forceRefresh = false, signal } = {}) {
    const config = snapshotConfig(this.config)
    this.assertAllowed(config)
    const now = this.now()
    const freshMs = DEFAULT_QUOTA_FRESH_MS
    const staleMaxMs = DEFAULT_QUOTA_STALE_MAX_MS

    const cached = this.cached
    const cacheUsable = Boolean(
      cached
      && cached.fetchedAt <= now
      && !hasExpiredQuotaWindow(cached, now),
    )

    if (!forceRefresh && cacheUsable) {
      const ageMs = now - cached.fetchedAt
      if (ageMs <= freshMs) {
        return { quota: cached, stale: false, refreshing: Boolean(this.inFlight) }
      }
      if (ageMs <= staleMaxMs) {
        // Stale-While-Revalidate: return cached immediately and refresh once in background.
        void this.#startRefresh(config).catch(error => {
          this.ctx.logger?.warn?.(`antigravity-acp: background quota refresh failed: ${String(error)}`)
        })
        return { quota: cached, stale: true, refreshing: true }
      }
    }

    const task = this.#startRefresh(config)
    try {
      const quota = await this.#awaitWithSignal(task, signal)
      return { quota, stale: false, refreshing: false }
    } catch (error) {
      // Graceful degradation on refresh failure if we still have a non-expired snapshot.
      if (!signal?.aborted && cacheUsable) {
        return {
          quota: cached,
          stale: true,
          refreshing: false,
          warning: error instanceof Error ? error.message : String(error),
        }
      }
      throw error
    }
  }

  #awaitWithSignal(promise, signal) {
    if (!signal) return promise
    if (signal.aborted) return Promise.reject(new Error('Antigravity quota request was cancelled.'))
    return new Promise((resolve, reject) => {
      const onAbort = () => { reject(new Error('Antigravity quota request was cancelled.')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        error => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  async #runUsageCommand(config) {
    const runtime = this.ctx.subprocess
    const executable = await runtime.resolveExecutable(resolveBinaryPath())
    const env = buildSubprocessEnv(config)
    const child = runtime.spawn({
      argv: [executable, 'usage', '--json'],
      cwd: process.cwd(),
      ...(env ? { env } : {}),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: DEFAULT_STOP_GRACE_MS,
    })
    child.stdin?.end()
    const controller = new AbortController()
    this.activeControllers.add(controller)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      child.terminate()
    }, DEFAULT_REQUEST_TIMEOUT_MS)
    timer.unref?.()
    const onAbort = () => { child.terminate() }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const [stdout, stderr] = await Promise.all([
        readStreamText(child.stdout),
        readStreamText(child.stderr),
        child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false),
      ])
      if (timedOut) {
        const error = new Error('Timed out while querying Antigravity quota.')
        error.code = 'ACP_QUOTA_TIMEOUT'
        throw error
      }
      if (this.disposed) {
        const error = new Error('Antigravity quota service has been disposed.')
        error.code = 'ACP_DISPOSED'
        throw error
      }
      // SubprocessHandle.waitForExit resolves whether the managed range is
      // gone (a boolean), not an exit code. The exit facts are the outcome of
      // SubprocessHandle.done (SubprocessOutcome: { exitCode, signal }).
      const outcome = await child.done?.then?.(value => value, () => undefined)
      const exitCode = outcome?.exitCode
      const detail = stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)
      if (exitCode !== 0) {
        if (detail) throw new Error(`agy usage failed: ${detail}`)
        if (outcome?.signal) throw new Error(`agy usage was terminated by ${outcome.signal}.`)
        if (exitCode === undefined) throw new Error('agy usage exited without an exit status.')
        if (exitCode === null) throw new Error('agy usage was terminated by a signal.')
        throw new Error(`agy usage exited with code ${exitCode}.`)
      }
      return parseAgyQuotaOutput(stdout, this.now())
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAbort)
      this.activeControllers.delete(controller)
    }
  }

  async handleRequest(request) {
    try {
      const url = new URL(request.url, 'http://localhost')
      const forceRefresh = url.searchParams.get('refresh') === '1'
        || url.searchParams.get('refresh') === 'true'
      const { quota, stale, refreshing, warning } = await this.getQuota({ forceRefresh, signal: request.signal })
      return Response.json(
        {
          ok: true,
          quota,
          stale,
          refreshing,
          ...(warning ? { warning } : {}),
        },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      )
    } catch (error) {
      const classified = classifyQuotaError(error)
      return Response.json(
        { ok: false, code: classified.code, message: classified.message },
        { status: classified.status, headers: { 'cache-control': 'no-store' } },
      )
    }
  }

  async dispose() {
    this.disposed = true
    this.generation += 1
    this.cached = undefined
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()
    const pending = [this.inFlight, ...this.pendingWrites].filter(Boolean)
    if (pending.length === 0) return
    let timer
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(resolve => {
          timer = setTimeout(resolve, DEFAULT_FORCE_EXIT_WAIT_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
