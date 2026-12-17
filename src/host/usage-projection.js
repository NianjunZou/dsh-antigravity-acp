import { z } from 'zod'

export const PROVIDER = 'antigravity-acp'
export const ANTIGRAVITY_TURN_USAGE_PROJECTION_KEY = 'antigravityAcpTurnUsage'

const countSchema = z.number().int().nonnegative()

const routeSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
}).strict()

const turnEntrySchema = z.object({
  uncachedInputTokens: countSchema,
  outputTokens: countSchema,
  totalTokens: countSchema,
  cacheReadTokens: countSchema.optional(),
  cacheWriteTokens: countSchema.optional(),
  reasoningTokens: countSchema.optional(),
  route: routeSchema.optional(),
}).strict()

const turnMapSchema = z.record(z.string(), turnEntrySchema)

const turnStateSchema = z.object({
  entries: turnMapSchema,
  hasEntries: z.boolean(),
}).strict()

const turnViewSchema = turnMapSchema.nullable()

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

function billedUsageOf(event) {
  const stream = event.data?.stream
  if (Array.isArray(stream)) {
    const usages = []
    for (const record of stream) {
      if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) {
        usages.push(record.chunk.usage)
      }
    }
    if (usages.length >= 2) {
      return isValidUsage(usages[0]) ? usages[0] : undefined
    }
    if (usages.length === 1) {
      return isBilledUsage(usages[0]) ? usages[0] : undefined
    }
  }
  return isBilledUsage(event.data?.usage) ? event.data.usage : undefined
}

function turnEntryFrom(sample, source) {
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
    ...(route !== undefined ? { route } : {}),
  }
}

export const antigravityTurnUsageProjectionDefinition = {
  key: ANTIGRAVITY_TURN_USAGE_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: turnStateSchema,
  init: () => ({ entries: {}, hasEntries: false }),
  apply: (state, event) => {
    if (event.type !== 'assistant/message') return state
    const message = event.data?.message
    if (message?.source?.provider !== PROVIDER) return state
    const messageId = message.id
    if (typeof messageId !== 'string' || messageId.length === 0) return state
    const sample = billedUsageOf(event)
    if (!sample) return state
    const entry = turnEntryFrom(sample, message.source)
    return {
      entries: { ...state.entries, [messageId]: entry },
      hasEntries: true,
    }
  },
  wire: {
    viewSchema: turnViewSchema,
    view: state => (state.hasEntries ? state.entries : null),
    summary: false,
  },
}
