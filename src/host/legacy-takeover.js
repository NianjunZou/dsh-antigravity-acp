import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { recordedAgyStateFields } from './agy-state.js'
import { resolveTargetEffort } from './catalog.js'
import { isLocalDeployment } from './deployment.js'
import { PROVIDER } from './usage-projection.js'

export const LEGACY_TAKEOVER_ROUTE = '/api/antigravity-acp/legacy-takeover'

export class LegacyTakeoverError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'LegacyTakeoverError'
    this.code = code
    this.status = status
  }
}

function payloadOf(row) {
  if (row?.payload && typeof row.payload === 'object') return row.payload
  try {
    const value = JSON.parse(String(row?.payload ?? ''))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * Read @zaimokuza/dsh-acp-adapter's SQLite binding table (read-only). The old
 * plugin owns this file; takeover never writes or deletes it.
 */
async function readLegacyBindingRows(dbPath) {
  if (!existsSync(dbPath)) return null
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const table = db.prepare("select name from sqlite_master where type='table' and name='bindings'").get()
    if (!table) return null
    return db.prepare('select dsh_session_id, time, acp_provider_id, acp_session_id, payload from bindings').all()
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * Takeover service for Antigravity ACP sessions owned by another plugin.
 * Reads the other ACP adapter's sidecar bindings, offers candidates, and
 * creates our binding + switches the session's model selection on demand.
 */
export class LegacyTakeoverService {
  constructor(ctx, { store, adapter, legacyDbPath } = {}) {
    this.ctx = ctx
    this.store = store
    this.adapter = adapter
    this.legacyDbPath = legacyDbPath
    this.disposed = false
  }

  #getDshHomePath() {
    try {
      const service = this.ctx?.get?.('dshHomePath') ?? this.ctx?.dshHomePath
      if (typeof service === 'function') return service
    } catch { /* fall through */ }
    return undefined
  }

  getLegacyDbPath() {
    if (this.legacyDbPath) return this.legacyDbPath
    const homePath = this.#getDshHomePath()
    if (homePath) {
      try { return join(homePath('dsh-acp'), 'sidecar.sqlite') } catch { /* fall through */ }
    }
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    return join(home, 'dsh-acp', 'sidecar.sqlite')
  }

  async #titles() {
    const titles = new Map()
    try {
      const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
      if (controller && typeof controller.list === 'function') {
        const list = await controller.list({}, AbortSignal.timeout(5000))
        for (const item of list?.items ?? []) {
          const title = typeof item.title === 'string' && item.title ? item.title : item.displayTitle
          if (title) titles.set(String(item.sessionId), title)
        }
      }
    } catch {
      // Titles are a convenience only; the candidate list still works without them.
    }
    return titles
  }

  async #readCandidates(withTitles = true) {
    const dbPath = this.getLegacyDbPath()
    const rows = await readLegacyBindingRows(dbPath)
    if (rows === null) return { source: dbPath, available: false, items: [] }
    const titles = withTitles ? await this.#titles() : new Map()
    const items = []
    for (const row of rows) {
      const oldProvider = String(row.acp_provider_id ?? '')
      const payload = payloadOf(row)
      const providerName = String(payload.provider ?? '')
      if (!/antigravity/i.test(oldProvider) && !/antigravity/i.test(providerName)) continue
      const sessionId = String(row.dsh_session_id ?? '')
      if (!sessionId) continue
      const agentSessionId = String(payload.agentSessionId ?? row.acp_session_id ?? '')
      const cwd = String(payload.canonicalCwd ?? '')
      if (!agentSessionId || !cwd) continue
      const ordinal = Number.isSafeInteger(payload.committedPromptOrdinal) ? payload.committedPromptOrdinal : undefined
      const ours = this.store?.get?.(sessionId)
      const ourTakeover = ours?.legacyTakeover && ours?.agySessionId === agentSessionId
      items.push({
        sessionId,
        title: titles.get(sessionId) ?? null,
        cwd,
        oldProvider,
        agentSessionId,
        promptOrdinal: ordinal ?? null,
        oldTime: Number(row.time) || null,
        alreadyTakenByUs: Boolean(ourTakeover),
        alreadyBoundByUs: Boolean(ours) && !ourTakeover,
        agentVersion: typeof payload.agent?.version === 'string' ? payload.agent.version : null,
      })
    }
    items.sort((a, b) => (b.oldTime ?? 0) - (a.oldTime ?? 0))
    return { source: dbPath, available: true, items }
  }

  async listCandidates() {
    if (this.disposed) throw new LegacyTakeoverError('LEGACY_DISPOSED', 'Legacy takeover service is disposed.', 503)
    const result = await this.#readCandidates()
    return { ...result, items: result.items }
  }

  async #wakeAgent(sessionId) {
    const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
    let agent = this.ctx?.agents?.get?.(sessionId)
    if (!agent && controller && typeof controller.resolveAgent === 'function') {
      agent = await controller.resolveAgent(sessionId)
    }
    return agent
  }

  async #switchModel(sessionId, oldConfig) {
    try {
      const agent = await this.#wakeAgent(sessionId)
      if (!agent) return { switched: false, reason: 'session-not-live' }
      const config = oldConfig ?? agent.session?.requestHeader?.()?.config
      const model = typeof config?.model === 'string' ? config.model : undefined
      if (!model) return { switched: false, reason: 'no-current-model' }
      const listed = await this.adapter?.listModels?.(PROVIDER)
      const target = (listed ?? []).find(item => item?.id === model)
      if (!target) return { switched: false, reason: 'model-not-in-our-catalog', model }
      const efforts = Array.isArray(target.reasoning?.efforts)
        ? target.reasoning.efforts.map(effort => effort?.id).filter(id => typeof id === 'string' && id)
        : []
      // The old plugin's reasoningEffort may not exist for the same model in
      // our fresh per-model catalog. DSH rejects unsupported values before
      // dispatch (UNSUPPORTED_REASONING_EFFORT), so degrade here.
      const requested = typeof config?.reasoningEffort === 'string' ? config.reasoningEffort : undefined
      const effectiveEffort = resolveTargetEffort(
        { options: efforts.map(value => ({ value })) },
        requested,
      )
      const selected = { provider: PROVIDER, model }
      if (effectiveEffort) selected.reasoningEffort = effectiveEffort
      agent.model.select(selected)
      return { switched: true, model, ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}) }
    } catch (error) {
      return { switched: false, reason: 'switch-failed', message: String(error?.message ?? error) }
    }
  }

  async #takeOverCandidate(candidate) {
    if (candidate.alreadyBoundByUs) {
      throw new LegacyTakeoverError('LEGACY_ALREADY_BOUND', 'This session already has a binding from this plugin.', 409)
    }
    if (candidate.alreadyTakenByUs) {
      return { sessionId: candidate.sessionId, alreadyTaken: true, modelSwitched: false }
    }

    const now = Date.now()
    let oldConfig
    let agent
    try {
      agent = await this.#wakeAgent(candidate.sessionId)
      oldConfig = agent?.session?.requestHeader?.()?.config
    } catch {
      agent = undefined
    }

    const switchResult = await this.#switchModel(candidate.sessionId, oldConfig)
    const effectiveEffort = switchResult.switched
      ? switchResult.reasoningEffort
      : (typeof oldConfig?.reasoningEffort === 'string' && oldConfig.reasoningEffort ? oldConfig.reasoningEffort : undefined)

    const record = {
      agySessionId: candidate.agentSessionId,
      cwd: candidate.cwd,
      forwardedUserCount: 0,
      ...recordedAgyStateFields(),
      ...(typeof oldConfig?.model === 'string' && oldConfig.model ? { lastAgyModel: oldConfig.model } : {}),
      ...(effectiveEffort ? { lastReasoningEffort: effectiveEffort } : {}),
      legacyTakeover: {
        promptOrdinal: candidate.promptOrdinal ?? undefined,
        fromProvider: candidate.oldProvider,
        at: now,
      },
      updatedAt: now,
    }
    await this.store.put(candidate.sessionId, record)
    return { sessionId: candidate.sessionId, alreadyTaken: false, modelSwitched: switchResult.switched === true, modelSwitch: switchResult }
  }

  async takeOver(sessionId) {
    if (this.disposed) throw new LegacyTakeoverError('LEGACY_DISPOSED', 'Legacy takeover service is disposed.', 503)
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new LegacyTakeoverError('LEGACY_BAD_REQUEST', 'sessionId is required.', 400)
    }
    const { items } = await this.#readCandidates()
    const candidate = items.find(item => item.sessionId === sessionId)
    if (!candidate) throw new LegacyTakeoverError('LEGACY_SESSION_NOT_FOUND', 'No legacy Antigravity ACP session with this id was found.', 404)
    return this.#takeOverCandidate(candidate)
  }

  /**
   * Default behavior: adopt every recognizable legacy Antigravity ACP session.
   * No user choice/settings; repeated calls are safe (already-taken sessions are skipped).
   */
  async autoAdopt() {
    if (this.disposed) throw new LegacyTakeoverError('LEGACY_DISPOSED', 'Legacy takeover service is disposed.', 503)
    const { items, available } = await this.#readCandidates(false)
    let adopted = 0
    let skipped = 0
    let failed = 0
    let modelSwitched = 0
    const failures = []
    for (const item of items) {
      if (item.alreadyTakenByUs || item.alreadyBoundByUs) { skipped += 1; continue }
      try {
        const result = await this.#takeOverCandidate(item)
        if (result.alreadyTaken) skipped += 1
        else adopted += 1
        if (result.modelSwitched) modelSwitched += 1
      } catch (error) {
        failed += 1
        failures.push({
          sessionId: item.sessionId,
          code: error?.code ?? 'LEGACY_FAILED',
          message: String(error?.message ?? error),
        })
      }
    }
    return { available, total: items.length, adopted, skipped, failed, modelSwitched, failures }
  }

  async handleRequest(request) {
    if (!isLocalDeployment(this.ctx)) {
      return Response.json(
        { ok: false, code: 'ACP_NON_LOCALHOST_DISABLED', message: 'Legacy takeover is only available on localhost DSH deployments.' },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      )
    }
    try {
      if (request.method === 'GET') {
        return Response.json({ ok: true, value: await this.listCandidates() }, { headers: { 'cache-control': 'no-store' } })
      }
      if (request.method === 'POST') {
        let body
        try { body = await request.json() } catch { body = undefined }
        if (typeof body?.sessionId === 'string' && body.sessionId) {
          return Response.json({ ok: true, value: await this.takeOver(body.sessionId) }, { headers: { 'cache-control': 'no-store' } })
        }
        return Response.json({ ok: true, value: await this.autoAdopt() }, { headers: { 'cache-control': 'no-store' } })
      }
      return Response.json({ ok: false, code: 'LEGACY_BAD_REQUEST', message: 'Use GET or POST.' }, { status: 405 })
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      return Response.json(
        { ok: false, code: error?.code ?? 'LEGACY_FAILED', message: String(error?.message ?? error) },
        { status, headers: { 'cache-control': 'no-store' } },
      )
    }
  }

  dispose() {
    this.disposed = true
  }
}
