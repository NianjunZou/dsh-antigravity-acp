import { isLocalDeployment } from './deployment.js'

export const STATUS_ROUTE = '/api/antigravity-acp/status'

const ACTIVE_ELAPSED_PHASES = new Set(['running', 'compacting', 'reconnecting'])
const MAX_STATUS_SESSIONS = 200
const textEncoder = new TextEncoder()

export class RuntimeStatusService {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.now = options.now ?? (() => Date.now())
    this.sessions = new Map()
    this.subscribers = new Map()
    this.activeStreams = new Set()
    this.catalogStale = false
    this.disposed = false
  }

  getSnapshot(sessionId) {
    const state = sessionId ? this.sessions.get(sessionId) : undefined
    const phase = state?.phase ?? 'idle'
    const startedAt = state?.startedAt ?? null
    const elapsedMs = startedAt && ACTIVE_ELAPSED_PHASES.has(phase)
      ? Math.max(0, this.now() - startedAt)
      : 0
    return {
      phase,
      activeTool: state?.activeTool ? { ...state.activeTool } : null,
      startedAt,
      elapsedMs,
      contextUsed: state?.contextUsed ?? null,
      contextSize: state?.contextSize ?? null,
      compacted: state?.compacted === true,
      rewindNotice: state?.rewindNotice === true,
      permissionBypassed: state?.permissionBypassed === true,
      sandbox: state?.sandbox === true,
      catalogStale: this.catalogStale,
      lastErrorCode: state?.lastErrorCode ?? null,
      delivery: state?.delivery ?? null,
      agyMode: state?.agyMode ?? null,
      accountTier: state?.accountTier ?? null,
      lastNotice: state?.lastNotice ? { ...state.lastNotice } : null,
      orchestrator: state?.orchestrator ? structuredClone(state.orchestrator) : null,
      updatedAt: state?.updatedAt ?? this.now(),
    }
  }

  #notifySession(sessionId) {
    const listeners = this.subscribers.get(sessionId)
    if (!listeners || listeners.size === 0) return
    const snapshot = this.getSnapshot(sessionId)
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  update(sessionId, patch = {}) {
    if (!sessionId || this.disposed) return undefined
    const prev = this.sessions.get(sessionId) ?? {
      phase: 'idle',
      activeTool: null,
      startedAt: null,
      contextUsed: null,
      contextSize: null,
      lastErrorCode: null,
      updatedAt: this.now(),
    }
    const next = {
      ...prev,
      ...patch,
      updatedAt: this.now(),
    }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, next)
    this.#evictIdleSessions(sessionId)
    this.#notifySession(sessionId)
    return this.getSnapshot(sessionId)
  }

  #evictIdleSessions(protectedSessionId) {
    if (this.sessions.size <= MAX_STATUS_SESSIONS) return
    for (const [id, entry] of this.sessions) {
      if (this.sessions.size <= MAX_STATUS_SESSIONS) break
      if (id === protectedSessionId) continue
      if (ACTIVE_ELAPSED_PHASES.has(entry?.phase)) continue
      if (this.subscribers.has(id)) continue
      this.sessions.delete(id)
    }
  }

  setCatalogStale(stale) {
    this.catalogStale = Boolean(stale)
    if (this.disposed) return
    for (const sessionId of [...this.subscribers.keys()]) {
      this.#notifySession(sessionId)
    }
  }

  clear(sessionId) {
    if (!sessionId) return
    this.sessions.delete(sessionId)
    if (!this.disposed) {
      this.#notifySession(sessionId)
    }
  }

  subscribe(sessionId, listener) {
    if (this.disposed || !sessionId || typeof listener !== 'function') {
      return () => {}
    }
    let listeners = this.subscribers.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.subscribers.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.subscribers.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.subscribers.delete(sessionId)
      }
    }
  }

  handleRequest(request) {
    if (this.disposed) {
      return Response.json(
        { ok: false, code: 'ACP_DISPOSED', message: 'Runtime status service has been disposed.' },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      )
    }
    if (!isLocalDeployment(this.ctx)) {
      return Response.json(
        { ok: false, code: 'ACP_NON_LOCALHOST_DISABLED', message: 'Runtime status is only available on localhost DSH deployments.' },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      )
    }

    const url = new URL(request.url, 'http://localhost')
    const sessionId = url.searchParams.get('sessionId') || ''
    const stream = url.searchParams.get('stream') === '1' || url.searchParams.get('stream') === 'true'

    if (!sessionId) {
      return Response.json(
        { ok: false, code: 'BAD_REQUEST', message: 'sessionId is required.' },
        { status: 400, headers: { 'cache-control': 'no-store' } },
      )
    }

    if (!stream) {
      return Response.json(
        { ok: true, status: this.getSnapshot(sessionId) },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      )
    }

    let cleanup = () => {}
    const readableStream = new ReadableStream({
      start: controller => {
        let closed = false
        let unsubscribe = () => {}
        const onAbort = () => cleanup()
        const streamEntry = {
          controller,
          close: () => cleanup(),
        }
        cleanup = () => {
          if (closed) return
          closed = true
          this.activeStreams.delete(streamEntry)
          unsubscribe()
          request?.signal?.removeEventListener?.('abort', onAbort)
          try {
            controller.close()
          } catch {
            // Ignore if controller is already closed.
          }
        }
        const enqueueSnapshot = snapshot => {
          if (closed) return
          try {
            controller.enqueue(textEncoder.encode(`${JSON.stringify(snapshot)}\n`))
          } catch {
            cleanup()
          }
        }

        this.activeStreams.add(streamEntry)
        enqueueSnapshot(this.getSnapshot(sessionId))

        if (this.disposed || request?.signal?.aborted) {
          cleanup()
          return
        }

        unsubscribe = this.subscribe(sessionId, enqueueSnapshot)
        request?.signal?.addEventListener?.('abort', onAbort, { once: true })
      },
      cancel: () => {
        cleanup()
      },
    })

    return new Response(readableStream, {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  dispose() {
    this.disposed = true
    for (const entry of [...this.activeStreams]) {
      entry.close()
    }
    this.activeStreams.clear()
    this.subscribers.clear()
  }
}
