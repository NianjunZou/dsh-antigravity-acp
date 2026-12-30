import { z } from 'zod'
import { ORCHESTRATOR_TURN_EVENT } from './orchestrator-telemetry.js'

export const PROVIDER = 'antigravity-acp'
export const ANTIGRAVITY_TURN_USAGE_PROJECTION_KEY = 'antigravityAcpTurnUsage'

const countSchema = z.number().int().nonnegative()
const percentSchema = z.number().min(0).max(100)

const routeSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
}).strict()

const orchestratorRoleSchema = z.object({
  model: z.string().min(1).optional(),
  steps: countSchema,
  uncachedInputTokens: countSchema,
  cacheReadTokens: countSchema,
  outputTokens: countSchema,
  coldPrefills: countSchema,
  lastContextUsed: countSchema.optional(),
  lastCacheHitPct: percentSchema.optional(),
  avgCacheHitPct: percentSchema.optional(),
}).strict()

const orchestratorTurnSchema = z.object({
  telemetrySource: z.enum(['transcript', 'acp-only']),
  policy: z.string().min(1).optional(),
  handoffCount: countSchema,
  reviewCount: countSchema,
  nativeSubagentCalls: countSchema,
  planner: orchestratorRoleSchema.optional(),
  executor: orchestratorRoleSchema.optional(),
}).strict()

const turnEntrySchema = z.object({
  uncachedInputTokens: countSchema,
  outputTokens: countSchema,
  totalTokens: countSchema,
  cacheReadTokens: countSchema.optional(),
  cacheWriteTokens: countSchema.optional(),
  reasoningTokens: countSchema.optional(),
  scaled: z.boolean().optional(),
  route: routeSchema.optional(),
  orchestrator: orchestratorTurnSchema.optional(),
}).strict()

const turnMapSchema = z.record(z.string(), turnEntrySchema)

const turnStateSchema = z.object({
  entries: turnMapSchema,
  lastMessageByTurn: z.record(z.string(), z.string()).optional(),
  pendingOrchestrator: orchestratorTurnSchema.optional(),
  hasEntries: z.boolean(),
}).strict()

const turnViewSchema = turnMapSchema.nullable()

function isAntigravityProvider(provider) {
  return provider === PROVIDER || provider === `${PROVIDER}-vision`
}

function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function isValidUsage(usage) {
  if (!usage || typeof usage !== 'object') return false
  if (!isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return false
  if (usage.cacheReadTokens !== undefined && !isCount(usage.cacheReadTokens)) return false
  if (usage.cacheWriteTokens !== undefined && !isCount(usage.cacheWriteTokens)) return false
  if (usage.reasoningTokens !== undefined && (!isCount(usage.reasoningTokens) || usage.reasoningTokens > usage.outputTokens)) return false
  if (usage.totalTokens !== undefined && !isCount(usage.totalTokens)) return false
  return true
}

function isBilledUsage(usage) {
  if (!isValidUsage(usage)) return false
  return usage.totalTokens !== undefined
    || usage.cacheReadTokens !== undefined
    || usage.cacheWriteTokens !== undefined
    || usage.outputTokens > 0
}

function billedUsageSample(event) {
  const stream = event.data?.stream
  if (Array.isArray(stream)) {
    const usages = []
    for (const record of stream) {
      if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) {
        usages.push(record.chunk.usage)
      }
    }
    if (usages.length >= 2) {
      return isValidUsage(usages[0]) ? { usage: usages[0], scaled: true } : undefined
    }
    if (usages.length === 1) {
      return isBilledUsage(usages[0]) ? { usage: usages[0], scaled: false } : undefined
    }
  }
  return isBilledUsage(event.data?.usage) ? { usage: event.data.usage, scaled: false } : undefined
}

function sumOptional(a, b) {
  if (a === undefined && b === undefined) return undefined
  return (a ?? 0) + (b ?? 0)
}

function parseOrchestratorTurn(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const candidate = {
    telemetrySource: raw.telemetrySource === 'transcript' ? 'transcript' : 'acp-only',
    ...(typeof raw.policy === 'string' && raw.policy ? { policy: raw.policy } : {}),
    handoffCount: isCount(raw.handoffCount) ? raw.handoffCount : 0,
    reviewCount: isCount(raw.reviewCount) ? raw.reviewCount : 0,
    nativeSubagentCalls: isCount(raw.nativeSubagentCalls) ? raw.nativeSubagentCalls : 0,
    ...(raw.planner && typeof raw.planner === 'object' ? { planner: raw.planner } : {}),
    ...(raw.executor && typeof raw.executor === 'object' ? { executor: raw.executor } : {}),
  }
  const parsed = orchestratorTurnSchema.safeParse(candidate)
  return parsed.success ? parsed.data : undefined
}

function mergeOrchestratorRole(prev, next) {
  if (!prev) return next
  if (!next) return prev
  const uncachedInputTokens = prev.uncachedInputTokens + next.uncachedInputTokens
  const cacheReadTokens = prev.cacheReadTokens + next.cacheReadTokens
  const totalPrompt = uncachedInputTokens + cacheReadTokens
  const avgCacheHitPct = totalPrompt > 0
    ? Math.round((Math.min(totalPrompt, cacheReadTokens) / totalPrompt) * 1000) / 10
    : undefined
  const model = next.model ?? prev.model
  const lastContextUsed = next.lastContextUsed ?? prev.lastContextUsed
  const lastCacheHitPct = next.lastCacheHitPct ?? prev.lastCacheHitPct
  return {
    ...(model !== undefined ? { model } : {}),
    steps: prev.steps + next.steps,
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    coldPrefills: prev.coldPrefills + next.coldPrefills,
    ...(lastContextUsed !== undefined ? { lastContextUsed } : {}),
    ...(lastCacheHitPct !== undefined ? { lastCacheHitPct } : {}),
    ...(avgCacheHitPct !== undefined ? { avgCacheHitPct } : {}),
  }
}

function mergeOrchestratorBreakdown(prev, next) {
  if (!prev) return next
  if (!next) return prev
  const policy = next.policy ?? prev.policy
  const planner = mergeOrchestratorRole(prev.planner, next.planner)
  const executor = mergeOrchestratorRole(prev.executor, next.executor)
  return {
    telemetrySource: (prev.telemetrySource === 'transcript' || next.telemetrySource === 'transcript')
      ? 'transcript'
      : 'acp-only',
    ...(policy !== undefined ? { policy } : {}),
    handoffCount: prev.handoffCount + next.handoffCount,
    reviewCount: prev.reviewCount + next.reviewCount,
    nativeSubagentCalls: prev.nativeSubagentCalls + next.nativeSubagentCalls,
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
  }
}

function mergeTurnEntries(prev, next) {
  const cacheReadTokens = sumOptional(prev.cacheReadTokens, next.cacheReadTokens)
  const cacheWriteTokens = sumOptional(prev.cacheWriteTokens, next.cacheWriteTokens)
  const reasoningTokens = sumOptional(prev.reasoningTokens, next.reasoningTokens)
  const scaled = Boolean(prev.scaled || next.scaled)
  const route = next.route ?? prev.route
  const orchestrator = mergeOrchestratorBreakdown(prev.orchestrator, next.orchestrator)
  return {
    uncachedInputTokens: prev.uncachedInputTokens + next.uncachedInputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    totalTokens: prev.totalTokens + next.totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(scaled ? { scaled: true } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(orchestrator ? { orchestrator } : {}),
  }
}

function turnEntryFrom(sample, source, scaled, orchestrator) {
  const knownPrompt = sample.inputTokens
    + (sample.cacheReadTokens ?? 0)
    + (sample.cacheWriteTokens ?? 0)
  const derivedTotal = knownPrompt + sample.outputTokens
  const totalTokens = sample.totalTokens !== undefined && sample.totalTokens >= derivedTotal
    ? sample.totalTokens
    : derivedTotal
  const route = typeof source?.provider === 'string' && source.provider.length > 0
    && typeof source?.model === 'string' && source.model.length > 0
    ? { provider: source.provider, model: source.model }
    : undefined
  return {
    uncachedInputTokens: sample.inputTokens,
    outputTokens: sample.outputTokens,
    totalTokens,
    ...(sample.cacheReadTokens !== undefined ? { cacheReadTokens: sample.cacheReadTokens } : {}),
    ...(sample.cacheWriteTokens !== undefined ? { cacheWriteTokens: sample.cacheWriteTokens } : {}),
    ...(sample.reasoningTokens !== undefined ? { reasoningTokens: sample.reasoningTokens } : {}),
    ...(scaled ? { scaled: true } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(orchestrator ? { orchestrator } : {}),
  }
}

export const antigravityTurnUsageProjectionDefinition = {
  key: ANTIGRAVITY_TURN_USAGE_PROJECTION_KEY,
  stateVersion: 3,
  stateSchema: turnStateSchema,
  init: () => ({ entries: {}, lastMessageByTurn: {}, hasEntries: false }),
  apply: (state, event) => {
    if (event.type === ORCHESTRATOR_TURN_EVENT) {
      const parsed = parseOrchestratorTurn(event.data)
      if (!parsed) return state
      const mergedPending = mergeOrchestratorBreakdown(state.pendingOrchestrator, parsed)
      return {
        ...state,
        pendingOrchestrator: mergedPending,
      }
    }
    if (event.type !== 'assistant/message') return state
    const message = event.data?.message
    if (!isAntigravityProvider(message?.source?.provider)) return state
    const messageId = message.id
    if (typeof messageId !== 'string' || messageId.length === 0) return state
    const billed = billedUsageSample(event)
    if (!billed) return state
    const entry = turnEntryFrom(billed.usage, message.source, billed.scaled, state.pendingOrchestrator)
    const turn = event.data?.turn
    const hasTurn = typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0
    const turnKey = hasTurn ? String(turn) : undefined
    const prevMsgId = turnKey !== undefined ? state.lastMessageByTurn?.[turnKey] : undefined
    const prevEntry = prevMsgId && prevMsgId !== messageId ? state.entries[prevMsgId] : undefined
    const merged = prevEntry ? mergeTurnEntries(prevEntry, entry) : entry
    const entries = { ...state.entries }
    if (prevMsgId && prevMsgId !== messageId) delete entries[prevMsgId]
    entries[messageId] = merged
    return {
      entries,
      lastMessageByTurn: turnKey !== undefined
        ? { ...(state.lastMessageByTurn ?? {}), [turnKey]: messageId }
        : (state.lastMessageByTurn ?? {}),
      hasEntries: true,
    }
  },
  wire: {
    viewSchema: turnViewSchema,
    view: state => (state.hasEntries ? state.entries : null),
    summary: false,
  },
}
