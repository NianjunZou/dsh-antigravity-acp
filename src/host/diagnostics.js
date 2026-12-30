import { currentAgyHome, hasRecordedStateChanged } from './agy-state.js'
import { isLocalDeployment } from './deployment.js'
import { buildAntigravitySessionTrace, readSessionSnapshot } from './session-inspect-tools.js'

export const DIAGNOSTICS_ROUTE = '/api/antigravity-acp/diagnostics'

/**
 * Localhost-only read/diagnostic endpoints for Antigravity-bound sessions.
 * Lists binding state without secrets and can drop the live ACP process
 * (keeping the binding) or retry with the HOME recorded at binding creation.
 */
export class DiagnosticsService {
  constructor(ctx, { store, adapter, statusService } = {}) {
    this.ctx = ctx
    this.store = store
    this.adapter = adapter
    this.statusService = statusService
    this.disposed = false
  }

  #formatEntry(sessionId, binding, home = currentAgyHome()) {
    const status = this.statusService?.getSnapshot?.(sessionId)
    const permissionAudit = this.adapter?.getPermissionAudit?.(sessionId) ?? null
    const commandsCount = this.adapter?.latestCommandsBySession?.get?.(sessionId)?.count ?? null
    const sandbox = typeof this.adapter?.effectiveSandbox === 'function'
      ? Boolean(this.adapter.effectiveSandbox(sessionId))
      : binding?.sandbox === true
    const canToggleSandbox = typeof this.adapter?.canToggleSandbox === 'function'
      ? Boolean(this.adapter.canToggleSandbox(sessionId))
      : true
    return {
      sessionId,
      agySessionId: binding?.agySessionId ?? null,
      cwd: binding?.cwd ?? null,
      forwardedUserCount: binding?.forwardedUserCount ?? 0,
      sandbox,
      canToggleSandbox,
      lastAgyModel: binding?.lastAgyModel ?? null,
      lastReasoningEffort: binding?.lastReasoningEffort ?? null,
      agyHome: binding?.agyHome ?? null,
      currentAgyHome: home,
      homeChanged: hasRecordedStateChanged(binding),
      useRecordedAgyHome: binding?.useRecordedAgyHome === true,
      hasLiveSession: Boolean(this.adapter?.sessions?.has?.(sessionId)),
      phase: status?.phase ?? 'idle',
      lastErrorCode: status?.lastErrorCode ?? null,
      delivery: status?.delivery ?? null,
      permissionBypassed: status?.permissionBypassed === true,
      permissionAudit,
      commandsCount,
      orchestratorSubagentPolicy: this.adapter?.config?.orchestratorSubagentPolicy ?? 'restrict',
      orchestrator: status?.orchestrator ?? null,
      additionalDirectoriesCount: this.adapter?.sessionMeta?.get?.(sessionId)?.additionalDirectoriesCount ?? 0,
      legacyTakeover: Boolean(binding?.legacyTakeover),
      forkedFrom: binding?.forkedFrom ? { sessionId: binding.forkedFrom.sessionId ?? null, agySessionId: binding.forkedFrom.agySessionId ?? null } : null,
      updatedAt: binding?.updatedAt ?? null,
    }
  }

  get(sessionId) {
    if (!sessionId) return null
    const binding = this.store?.get?.(sessionId)
    return binding ? this.#formatEntry(sessionId, binding) : null
  }

  async list() {
    const entries = typeof this.store?.listBindings === 'function' ? this.store.listBindings() : []
    const home = currentAgyHome()
    return entries.map(([sessionId, binding]) => this.#formatEntry(sessionId, binding, home))
  }

  async handleRequest(request) {
    if (this.disposed) {
      return Response.json({ ok: false, code: 'ACP_DISPOSED', message: 'Diagnostics service has been disposed.' }, { status: 503 })
    }
    if (!isLocalDeployment(this.ctx)) {
      return Response.json(
        { ok: false, code: 'ACP_NON_LOCALHOST_DISABLED', message: 'Diagnostics is only available on localhost DSH deployments.' },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      )
    }
    try {
      if (request.method === 'GET') {
        const url = new URL(request.url, 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') || ''
        if (sessionId) {
          const sandbox = typeof this.adapter?.effectiveSandbox === 'function'
            ? Boolean(this.adapter.effectiveSandbox(sessionId))
            : Boolean(this.store?.get?.(sessionId)?.sandbox)
          const canToggleSandbox = typeof this.adapter?.canToggleSandbox === 'function'
            ? Boolean(this.adapter.canToggleSandbox(sessionId))
            : true
          const includeTrace = url.searchParams.get('includeTrace') === '1'
          let trace
          if (includeTrace) {
            const snapshot = await readSessionSnapshot(this.ctx, sessionId, request.signal)
            trace = buildAntigravitySessionTrace({
              sessionId,
              snapshot,
              binding: this.store?.get?.(sessionId),
              statusSnapshot: this.statusService?.getSnapshot?.(sessionId),
              permissionAudit: this.adapter?.getPermissionAudit?.(sessionId) ?? null,
            })
          }
          return Response.json({
            ok: true,
            value: {
              session: this.get(sessionId),
              sandbox,
              canToggleSandbox,
              currentAgyHome: currentAgyHome(),
              ...(trace ? { trace } : {}),
            },
          }, { headers: { 'cache-control': 'no-store' } })
        }
        return Response.json({ ok: true, value: { sessions: await this.list(), currentAgyHome: currentAgyHome() } }, { headers: { 'cache-control': 'no-store' } })
      }
      if (request.method !== 'POST') {
        return Response.json({ ok: false, code: 'DIAGNOSTICS_BAD_REQUEST', message: 'Use GET or POST.' }, { status: 405 })
      }
      let body
      try { body = await request.json() } catch { body = undefined }
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) {
        return Response.json({ ok: false, code: 'DIAGNOSTICS_BAD_REQUEST', message: 'sessionId is required.' }, { status: 400 })
      }
      if (body?.action === 'setSandbox') {
        if (typeof body?.enabled !== 'boolean') {
          return Response.json({ ok: false, code: 'DIAGNOSTICS_BAD_REQUEST', message: 'enabled must be a boolean.' }, { status: 400 })
        }
        if (typeof this.adapter?.canToggleSandbox === 'function' && !this.adapter.canToggleSandbox(sessionId)) {
          return Response.json({ ok: false, code: 'ACP_SANDBOX_LOCKED', message: 'Sandbox is inherited and cannot be toggled for this session.' }, { status: 403 })
        }
        const value = await this.adapter.setSessionSandbox(sessionId, body.enabled)
        return Response.json({ ok: true, value }, { headers: { 'cache-control': 'no-store' } })
      }
      const binding = this.store?.get?.(sessionId)
      if (!binding) {
        return Response.json({ ok: false, code: 'DIAGNOSTICS_SESSION_NOT_FOUND', message: 'No Antigravity binding for this session.' }, { status: 404 })
      }
      if (body?.action === 'reconnect') {
        const value = await this.adapter.reconnectSession(sessionId, { force: body?.force === true })
        return Response.json({ ok: true, value }, { headers: { 'cache-control': 'no-store' } })
      }
      if (body?.action === 'recoverState') {
        const armed = this.adapter.armRecordedStateRecovery(sessionId)
        const value = await this.adapter.reconnectSession(sessionId, { force: body?.force === true })
        return Response.json({ ok: true, value: { ...value, armed } }, { headers: { 'cache-control': 'no-store' } })
      }
      if (body?.action === 'clearRecoverState') {
        const cleared = await this.adapter.clearRecordedStateRecovery?.(sessionId)
        return Response.json({ ok: true, value: cleared ?? { cleared: false } }, { headers: { 'cache-control': 'no-store' } })
      }
      if (body?.action === 'probeSessions') {
        const probe = await this.adapter.probeRemoteSessions?.(sessionId)
        return Response.json({ ok: true, value: probe ?? { supported: false, found: null } }, { headers: { 'cache-control': 'no-store' } })
      }
      return Response.json({ ok: false, code: 'DIAGNOSTICS_BAD_REQUEST', message: 'Unknown action.' }, { status: 400 })
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      return Response.json(
        { ok: false, code: error?.code ?? 'DIAGNOSTICS_FAILED', message: String(error?.message ?? error) },
        { status, headers: { 'cache-control': 'no-store' } },
      )
    }
  }

  dispose() {
    this.disposed = true
  }
}
