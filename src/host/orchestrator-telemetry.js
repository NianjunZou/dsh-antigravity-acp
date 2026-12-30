import fs from 'node:fs'
import { join } from 'node:path'
import { currentAgyHome } from './agy-state.js'
import { isOrchestratorModel } from './catalog.js'
import { normalizeOrchestratorSubagentPolicy } from './orchestrator-policy.js'
import { isSubagentSessionToolName } from './process-updates.js'

export const ORCHESTRATOR_TURN_EVENT = 'plugin:antigravity-acp/orchestrator-turn'
export const ORCHESTRATOR_TURN_VERSION = 1

const VALID_AGY_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/
const DEFAULT_READ_CHUNK_BYTES = 64 * 1024
const DEFAULT_TRANSCRIPT_THROTTLE_MS = 1500
const COLD_PREFILL_MIN_TOKENS = 10_000

function safeCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0
}

export function computeCacheHitPercent(cacheReadTokens, uncachedInputTokens, cacheWriteTokens = 0) {
  const read = safeCount(cacheReadTokens)
  const input = safeCount(uncachedInputTokens)
  const write = safeCount(cacheWriteTokens)
  const totalPrompt = read + input + write
  if (totalPrompt <= 0) return null
  const clamped = Math.min(totalPrompt, read)
  return Math.round((clamped / totalPrompt) * 1000) / 10
}

export function resolveCliTranscriptPath({ agyHome, agySessionId } = {}) {
  if (typeof agySessionId !== 'string' || !VALID_AGY_SESSION_ID_RE.test(agySessionId)) {
    return undefined
  }
  const baseHome = typeof agyHome === 'string' && agyHome.trim()
    ? agyHome.trim()
    : currentAgyHome()
  if (!baseHome) return undefined
  return join(baseHome, '.gemini', 'antigravity-cli', 'brain', agySessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
}

export function classifyOrchestratorRole(stepModel, { seenOrchestratorStep = true } = {}) {
  if (typeof stepModel !== 'string' || !stepModel.trim()) return null
  const clean = stepModel.trim()
  if (isOrchestratorModel(clean)) return 'planner'
  if (seenOrchestratorStep || /worker/i.test(clean)) return 'executor'
  return null
}

function emptyRoleTotals() {
  return {
    model: null,
    steps: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    coldPrefills: 0,
    lastInputTokens: null,
    lastCacheReadTokens: null,
    lastOutputTokens: null,
    contextUsed: null,
    lastActiveAt: null,
  }
}

function formatRoleSnapshot(roleState, fallbackAcpState) {
  const hasTranscriptSteps = roleState && roleState.steps > 0
  const hasAcpState = fallbackAcpState && (fallbackAcpState.contextUsed !== null || fallbackAcpState.lastActiveAt !== null)
  if (!hasTranscriptSteps && !hasAcpState) {
    return {
      model: roleState?.model ?? fallbackAcpState?.model ?? null,
      steps: 0,
      contextUsed: null,
      lastInputTokens: null,
      lastCacheReadTokens: null,
      lastCacheHitPct: null,
      avgCacheHitPct: null,
      coldPrefills: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      lastActiveAt: null,
    }
  }
  const transcriptAt = roleState?.lastActiveAt ?? 0
  const acpAt = fallbackAcpState?.lastActiveAt ?? 0
  const useAcpCtx = fallbackAcpState?.contextUsed !== null
    && fallbackAcpState?.contextUsed !== undefined
    && (!hasTranscriptSteps || acpAt > transcriptAt)
  const contextUsed = useAcpCtx ? fallbackAcpState.contextUsed : (roleState?.contextUsed ?? null)
  const lastActiveAt = Math.max(transcriptAt, acpAt) || null
  const lastCacheHitPct = hasTranscriptSteps && roleState.lastInputTokens !== null
    ? computeCacheHitPercent(roleState.lastCacheReadTokens ?? 0, roleState.lastInputTokens, 0)
    : null
  const avgCacheHitPct = hasTranscriptSteps
    ? computeCacheHitPercent(roleState.cacheReadTokens, roleState.uncachedInputTokens, roleState.cacheWriteTokens)
    : null
  return {
    model: roleState?.model ?? fallbackAcpState?.model ?? null,
    steps: roleState?.steps ?? 0,
    contextUsed,
    lastInputTokens: roleState?.lastInputTokens ?? null,
    lastCacheReadTokens: roleState?.lastCacheReadTokens ?? null,
    lastCacheHitPct,
    avgCacheHitPct,
    coldPrefills: roleState?.coldPrefills ?? 0,
    uncachedInputTokens: roleState?.uncachedInputTokens ?? 0,
    cacheReadTokens: roleState?.cacheReadTokens ?? 0,
    outputTokens: roleState?.outputTokens ?? 0,
    lastActiveAt,
  }
}

/**
 * Incremental read-only parser for `agy acp`'s local `transcript_full.jsonl`.
 * Tracks byte offset so hot turns only read newly appended bytes (<1ms) and
 * cleanly falls back when absent, unreadable, or rotated/truncated.
 */
export class OrchestratorTranscriptReader {
  #inFlight = null

  constructor({ filePath, now = () => Date.now(), enabled = true } = {}) {
    this.filePath = typeof filePath === 'string' && filePath ? filePath : undefined
    this.now = now
    this.enabled = enabled !== false && Boolean(this.filePath)
    this.reset()
  }

  reset() {
    this.byteOffset = 0
    this.partialLine = ''
    this.seenSteps = new Set()
    this.seenOrchestratorStep = false
    this.available = false
    this.roles = {
      planner: emptyRoleTotals(),
      executor: emptyRoleTotals(),
    }
  }

  setFilePath(filePath, { enabled = true } = {}) {
    const next = typeof filePath === 'string' && filePath ? filePath : undefined
    const nextEnabled = enabled !== false && Boolean(next)
    if (next === this.filePath && nextEnabled === this.enabled) return
    this.filePath = next
    this.enabled = nextEnabled
    this.reset()
  }

  snapshotCounters() {
    return {
      planner: { ...this.roles.planner },
      executor: { ...this.roles.executor },
    }
  }

  diffSince(baseline) {
    const out = {}
    for (const roleKey of ['planner', 'executor']) {
      const cur = this.roles[roleKey]
      const base = baseline?.[roleKey] ?? emptyRoleTotals()
      const steps = Math.max(0, cur.steps - base.steps)
      const uncachedInputTokens = Math.max(0, cur.uncachedInputTokens - base.uncachedInputTokens)
      const cacheReadTokens = Math.max(0, cur.cacheReadTokens - base.cacheReadTokens)
      const outputTokens = Math.max(0, cur.outputTokens - base.outputTokens)
      const coldPrefills = Math.max(0, cur.coldPrefills - base.coldPrefills)
      if (steps === 0 && uncachedInputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue
      const cacheWriteTokens = Math.max(0, cur.cacheWriteTokens - base.cacheWriteTokens)
      out[roleKey] = {
        ...(cur.model ? { model: cur.model } : {}),
        steps,
        uncachedInputTokens,
        cacheReadTokens,
        outputTokens,
        coldPrefills,
        ...(cur.contextUsed !== null ? { lastContextUsed: cur.contextUsed } : {}),
        ...(computeCacheHitPercent(cacheReadTokens, uncachedInputTokens, cacheWriteTokens) !== null
          ? { avgCacheHitPct: computeCacheHitPercent(cacheReadTokens, uncachedInputTokens, cacheWriteTokens) }
          : {}),
        ...(cur.lastInputTokens !== null && computeCacheHitPercent(cur.lastCacheReadTokens ?? 0, cur.lastInputTokens, 0) !== null
          ? { lastCacheHitPct: computeCacheHitPercent(cur.lastCacheReadTokens ?? 0, cur.lastInputTokens, 0) }
          : {}),
      }
    }
    return out
  }

  #consumeLine(rawLine) {
    const trimmed = rawLine.trim()
    if (!trimmed) return false
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return false
    }
    if (!obj || typeof obj !== 'object' || obj.type !== 'PLANNER_RESPONSE') return false
    if (Number.isSafeInteger(obj.step_index)) {
      if (this.seenSteps.has(obj.step_index)) return false
      this.seenSteps.add(obj.step_index)
    }
    if (isOrchestratorModel(obj.model)) this.seenOrchestratorStep = true
    const role = classifyOrchestratorRole(obj.model, { seenOrchestratorStep: this.seenOrchestratorStep })
    if (!role) return false

    const bucket = this.roles[role]
    const inp = safeCount(obj.input_tokens)
    const cacheRead = safeCount(obj.cache_read_tokens)
    const cacheWrite = safeCount(obj.cache_write_tokens)
    const out = safeCount(obj.output_tokens)
    const parsedTime = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN
    const at = Number.isFinite(parsedTime) ? parsedTime : this.now()

    bucket.model = obj.model.trim()
    bucket.steps += 1
    bucket.uncachedInputTokens += inp
    bucket.cacheReadTokens += cacheRead
    bucket.cacheWriteTokens += cacheWrite
    bucket.outputTokens += out
    bucket.lastInputTokens = inp
    bucket.lastCacheReadTokens = cacheRead
    bucket.lastOutputTokens = out
    bucket.contextUsed = inp + cacheRead + cacheWrite
    bucket.lastActiveAt = bucket.lastActiveAt === null ? at : Math.max(bucket.lastActiveAt, at)
    if (cacheRead === 0 && inp >= COLD_PREFILL_MIN_TOKENS) {
      bucket.coldPrefills += 1
    }
    return true
  }

  async refresh() {
    if (!this.enabled || !this.filePath) {
      return { available: false, changed: false }
    }
    if (this.#inFlight) return this.#inFlight
    this.#inFlight = this.#doRefresh().finally(() => { this.#inFlight = null })
    return this.#inFlight
  }

  async #doRefresh() {
    try {
      const stat = await fs.promises.stat(this.filePath)
      if (!stat.isFile()) return { available: false, changed: false }
      if (stat.size < this.byteOffset) {
        this.reset()
      }
      this.available = true
      if (stat.size === this.byteOffset) {
        return { available: true, changed: false }
      }

      const handle = await fs.promises.open(this.filePath, 'r')
      let changed = false
      try {
        let offset = this.byteOffset
        const chunks = []
        const buf = Buffer.allocUnsafe(Math.min(DEFAULT_READ_CHUNK_BYTES, Math.max(1024, stat.size - offset)))
        while (offset < stat.size) {
          const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, stat.size - offset), offset)
          if (bytesRead <= 0) break
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
          offset += bytesRead
        }
        if (chunks.length > 0) {
          const text = this.partialLine + Buffer.concat(chunks).toString('utf8')
          const lines = text.split(/\r?\n/)
          this.partialLine = lines.pop() ?? ''
          this.byteOffset = offset
          for (const line of lines) {
            if (this.#consumeLine(line)) changed = true
          }
        }
      } finally {
        await handle.close()
      }
      return { available: true, changed }
    } catch {
      return { available: this.available, changed: false }
    }
  }
}

/**
 * Combines real-time ACP tool/usage notifications (Layer 1) with optional
 * read-only incremental `transcript_full.jsonl` accounting (Layer 2).
 */
export class OrchestratorPhaseTracker {
  constructor({
    agyHome,
    agySessionId,
    policy = 'restrict',
    isLocal = true,
    now = () => Date.now(),
    throttleMs = DEFAULT_TRANSCRIPT_THROTTLE_MS,
  } = {}) {
    this.now = now
    this.throttleMs = throttleMs
    this.policy = normalizeOrchestratorSubagentPolicy(policy)
    this.active = false
    this.currentModel = undefined
    this.activePhase = 'planner'
    this.handoffCount = 0
    this.reviewCount = 0
    this.nativeSubagentCalls = 0
    this.stepProgress = null
    this.contextSize = null
    this.lastTranscriptRefreshAt = 0
    this.seenHandoffIds = new Set()
    this.seenReviewIds = new Set()
    this.seenSubagentIds = new Set()
    this.toolNamesById = new Map()
    this.acpFallback = {
      planner: { model: null, contextUsed: null, lastActiveAt: null },
      executor: { model: null, contextUsed: null, lastActiveAt: null },
    }
    this.turnBaseline = null
    this.turnHandoffs = 0
    this.turnReviews = 0
    this.turnNativeSubagents = 0
    this.reader = new OrchestratorTranscriptReader({
      filePath: resolveCliTranscriptPath({ agyHome, agySessionId }),
      now,
      enabled: isLocal,
    })
  }

  configureSession({ agyHome, agySessionId, isLocal = true, policy } = {}) {
    if (policy !== undefined) this.policy = normalizeOrchestratorSubagentPolicy(policy)
    this.reader.setFilePath(resolveCliTranscriptPath({ agyHome, agySessionId }), { enabled: isLocal })
  }

  setModel(model) {
    this.currentModel = model
    const nextActive = isOrchestratorModel(model)
    const changed = nextActive !== this.active
    this.active = nextActive
    if (nextActive) {
      this.acpFallback.planner.model = model
    }
    return { active: this.active, changed }
  }

  captureTurnBaseline() {
    this.turnBaseline = this.reader.snapshotCounters()
    return this.turnBaseline
  }

  beginTurn({ model, policy } = {}) {
    if (policy !== undefined) this.policy = normalizeOrchestratorSubagentPolicy(policy)
    if (model !== undefined) this.setModel(model)
    if (!this.active) return false
    this.activePhase = 'planner'
    this.turnHandoffs = 0
    this.turnReviews = 0
    this.turnNativeSubagents = 0
    this.acpFallback.planner.lastActiveAt = this.now()
    this.captureTurnBaseline()
    return true
  }

  observeUsageUpdate({ used, size } = {}) {
    if (!this.active) return false
    let changed = false
    if (typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size !== this.contextSize) {
      this.contextSize = size
      changed = true
    }
    if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0) {
      const bucket = this.acpFallback[this.activePhase]
      if (bucket.contextUsed !== used) {
        bucket.contextUsed = used
        changed = true
      }
      bucket.lastActiveAt = this.now()
    }
    return changed
  }

  observeToolUpdate(update) {
    if (!this.active || !update || typeof update !== 'object') return { changed: false, phaseChanged: false }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      return { changed: false, phaseChanged: false }
    }
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    let rawName = typeof update.name === 'string' ? update.name.trim().toLowerCase() : ''
    if (rawName && id) {
      this.toolNamesById.set(id, rawName)
      while (this.toolNamesById.size > 200) {
        const oldest = this.toolNamesById.keys().next().value
        if (oldest === undefined) break
        this.toolNamesById.delete(oldest)
      }
    } else if (!rawName && id) {
      rawName = this.toolNamesById.get(id) ?? ''
    }
    const name = rawName
    let changed = false
    let phaseChanged = false

    if (name === 'exit_plan_mode') {
      if (id && !this.seenHandoffIds.has(id)) {
        this.seenHandoffIds.add(id)
        this.handoffCount += 1
        this.turnHandoffs += 1
        changed = true
      }
      if (this.activePhase !== 'executor') {
        this.activePhase = 'executor'
        this.acpFallback.executor.lastActiveAt = this.now()
        phaseChanged = true
        changed = true
      }
    } else if (name === 'enter_plan_mode') {
      if (id && !this.seenReviewIds.has(id)) {
        this.seenReviewIds.add(id)
        this.reviewCount += 1
        this.turnReviews += 1
        changed = true
      }
      if (this.activePhase !== 'planner') {
        this.activePhase = 'planner'
        this.acpFallback.planner.lastActiveAt = this.now()
        phaseChanged = true
        changed = true
      }
    } else if (name === 'update_steps' && Array.isArray(update.rawInput?.steps)) {
      const steps = update.rawInput.steps.filter(s => s && typeof s.title === 'string')
      if (steps.length > 0) {
        const done = steps.filter(s => s.status === 'done' || s.status === 'completed').length
        const active = steps.find(s => s.status === 'in_progress')
          ?? steps.findLast?.(s => s.status === 'done' || s.status === 'completed')
        const nextProgress = {
          done,
          total: steps.length,
          ...(active?.title ? { current: active.title.trim().slice(0, 120) } : {}),
        }
        if (JSON.stringify(nextProgress) !== JSON.stringify(this.stepProgress)) {
          this.stepProgress = nextProgress
          changed = true
        }
      }
    } else if (isSubagentSessionToolName(name) && id && !this.seenSubagentIds.has(id)) {
      this.seenSubagentIds.add(id)
      this.nativeSubagentCalls += 1
      this.turnNativeSubagents += 1
      changed = true
    }

    return { changed, phaseChanged }
  }

  async refreshTranscript({ force = false } = {}) {
    if (!this.active || !this.reader.enabled) return { available: false, changed: false }
    const now = this.now()
    if (!force && (now - this.lastTranscriptRefreshAt) < this.throttleMs) {
      return { available: this.reader.available, changed: false }
    }
    this.lastTranscriptRefreshAt = now
    const res = await this.reader.refresh()
    if (res.available && this.turnBaseline === null) {
      // If baseline was captured before reader existed on first turn, keep zero baseline safely.
      this.turnBaseline = { planner: emptyRoleTotals(), executor: emptyRoleTotals() }
    }
    return res
  }

  getStatusSnapshot() {
    if (!this.active) return null
    const planner = formatRoleSnapshot(this.reader.roles.planner, this.acpFallback.planner)
    const executor = formatRoleSnapshot(this.reader.roles.executor, this.acpFallback.executor)
    const telemetrySource = this.reader.available && (planner.steps > 0 || executor.steps > 0)
      ? 'transcript'
      : 'acp-only'
    return {
      activePhase: this.activePhase,
      policy: this.policy,
      handoffCount: this.handoffCount,
      reviewCount: this.reviewCount,
      nativeSubagentCalls: this.nativeSubagentCalls,
      stepProgress: this.stepProgress ? { ...this.stepProgress } : null,
      telemetrySource,
      contextSize: this.contextSize,
      planner,
      executor,
    }
  }

  buildTurnRecord() {
    if (!this.active) return undefined
    const diff = this.reader.available ? this.reader.diffSince(this.turnBaseline) : {}
    const hasDiff = Boolean(diff.planner || diff.executor)
    const acpPlannerCtx = this.acpFallback.planner.contextUsed
    const acpExecutorCtx = this.acpFallback.executor.contextUsed
    if (!hasDiff && this.turnHandoffs === 0 && this.turnReviews === 0 && this.turnNativeSubagents === 0) {
      return undefined
    }
    const telemetrySource = hasDiff ? 'transcript' : 'acp-only'
    const record = {
      v: ORCHESTRATOR_TURN_VERSION,
      policy: this.policy,
      telemetrySource,
      handoffCount: this.turnHandoffs,
      reviewCount: this.turnReviews,
      nativeSubagentCalls: this.turnNativeSubagents,
      ...(diff.planner
        ? { planner: diff.planner }
        : acpPlannerCtx !== null
          ? { planner: { ...(this.currentModel ? { model: this.currentModel } : {}), steps: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, coldPrefills: 0, lastContextUsed: acpPlannerCtx } }
          : {}),
      ...(diff.executor
        ? { executor: diff.executor }
        : acpExecutorCtx !== null
          ? { executor: { steps: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, coldPrefills: 0, lastContextUsed: acpExecutorCtx } }
          : {}),
    }
    return record
  }
}
