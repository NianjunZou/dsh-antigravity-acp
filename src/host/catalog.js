import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { optionEntries, reasoningMetadata } from './model-utils.js'

export const CATALOG_FRESH_TTL_MS = 10 * 60 * 1000
export const COLD_START_WAIT_MS = 2_500
export const DISCOVERY_TIMEOUT_MS = 45_000
export const INCOMPLETE_RECONNECT_COOLDOWN_MS = 60_000
export const CACHED_MODEL_BADGE = { text: { en: 'Cached', zh: '缓存' }, tone: 'warning' }

const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_LABELS = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
}
const EFFORT_FALLBACK_LADDER = {
  max: ['max', 'xhigh', 'high', 'medium', 'low', 'none'],
  xhigh: ['xhigh', 'max', 'high', 'medium', 'low', 'none'],
  high: ['high', 'medium', 'low', 'xhigh', 'max', 'none'],
  medium: ['medium', 'high', 'low', 'xhigh', 'max', 'none'],
  low: ['low', 'medium', 'high', 'none', 'xhigh', 'max'],
  none: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  // DSH's own vocabulary (used by other providers) can end up in a persisted
  // Session selection. Map it onto the agy thought_level ladder instead of
  // letting DSH reject the call before the adapter can adjust the level.
  minimal: ['low', 'none', 'medium', 'high', 'xhigh', 'max'],
  off: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
}

/**
 * Effort ids accepted by the dispatch path only (`adapter.prepareCall`).
 *
 * DSH validates the requested effort against the metadata it gets from
 * `prepareCall` and throws UNSUPPORTED_REASONING_EFFORT before our adapter
 * `stream()` runs. At that point the inbox claim is already settled, so the
 * user's message is swallowed. The agy catalog can change (or be a stale
 * cache) while a Session still holds the previous effort. Make the dispatch
 * metadata a supportive superset: DSH lets the call through and
 * `NativeAcpSession.applySelection` degrades to a thought_level the live
 * session actually offers. The picker/selection metadata (`resolveModel`)
 * stays exact.
 */
const DISPATCH_EFFORT_NAMES = {
  ...EFFORT_LABELS,
  max: 'Max',
  minimal: 'Minimal',
  off: 'Off',
}

export function withDispatchCompatibleReasoning(reasoning) {
  const byId = new Map()
  for (const effort of Array.isArray(reasoning?.efforts) ? reasoning.efforts : []) {
    if (effort && typeof effort.id === 'string' && effort.id.length > 0) byId.set(effort.id, effort)
  }
  for (const id of [...EFFORT_ORDER, 'minimal', 'off']) {
    if (!byId.has(id)) byId.set(id, { id: ReasoningEffortId(id), name: DISPATCH_EFFORT_NAMES[id] })
  }
  const efforts = [...byId.values()]
  const defaultEffort = reasoning?.defaultEffort && byId.has(reasoning.defaultEffort)
    ? reasoning.defaultEffort
    : undefined
  return {
    efforts,
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  }
}

function modelFamilyRank(model) {
  const identity = `${model?.id ?? ''} ${model?.name ?? ''}`
  if (/orchestrator/i.test(identity)) return 2
  if (/gemini/i.test(identity)) return 0
  if (/claude/i.test(identity)) return 1
  return 3
}

/**
 * Build per-model catalog metadata from ACP `session/new` (`configOptions` + `models.availableModels`).
 *
 * Unlike copying the active model's `thought_level` to every model, this matches each
 * base model against `availableModels` so Gemini 4 Carbon / Claude Opus 5.5 do not
 * falsely advertise `xhigh` and Orchestrator models advertise no thinking levels.
 */
export function buildCatalogFromSession(session) {
  const modelOption = session.configOptions?.find(option => option.id === 'model')
  const thinkingOption = session.configOptions?.find(option => option.category === 'thought_level')
  const fallbackReasoning = reasoningMetadata(thinkingOption)
  const labelMap = new Map(Object.entries(EFFORT_LABELS))
  for (const entry of optionEntries(thinkingOption)) {
    if (entry.value && entry.name) labelMap.set(entry.value, entry.name)
  }

  const available = Array.isArray(session.availableModels) ? session.availableModels : []
  const availableIds = new Set(
    available
      .map(item => (typeof item?.modelId === 'string' ? item.modelId.trim() : ''))
      .filter(Boolean),
  )
  const supportsImage = session.promptCapabilities?.image === true

  const models = optionEntries(modelOption).map(entry => {
    const id = entry.value
    const name = entry.name || id
    let reasoning = fallbackReasoning

    if (availableIds.size > 0) {
      const matchedEfforts = []
      for (const level of EFFORT_ORDER) {
        if (availableIds.has(`${id}-${level}`)) matchedEfforts.push(level)
      }
      if (matchedEfforts.length > 0) {
        const preferredDefault = thinkingOption?.currentValue && matchedEfforts.includes(thinkingOption.currentValue)
          ? thinkingOption.currentValue
          : matchedEfforts.includes('high')
            ? 'high'
            : matchedEfforts.includes('medium')
              ? 'medium'
              : matchedEfforts[0]
        reasoning = {
          efforts: matchedEfforts.map(level => ({
            id: ReasoningEffortId(level),
            name: labelMap.get(level) ?? level,
          })),
          defaultEffort: ReasoningEffortId(preferredDefault),
        }
      } else if (availableIds.has(id)) {
        // Exact model without `-low/-medium/-high/-xhigh` variants (e.g. Orchestrator).
        // DSH rejects a LlmResolvedModelInfo whose `reasoning.efforts` is empty,
        // so "no thinking levels" must be represented by omitting reasoning entirely.
        reasoning = undefined
      }
    }

    return {
      id,
      name,
      description: isOrchestratorModel(id) ? 'ACP · Planner + Executor' : 'ACP · Native tools',
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  })

  models.sort((left, right) => modelFamilyRank(left) - modelFamilyRank(right))

  return { models, defaultReasoning: fallbackReasoning, supportsImage }
}

/**
 * Resolve the effective `thought_level` for the target model after `setConfigOption(model)`.
 * Gracefully degrades unsupported levels (e.g. `xhigh -> high` when switching Neon -> Claude Opus 5.5)
 * and returns `undefined` when the target model has no `thought_level` option (e.g. Orchestrator).
 */
export function resolveTargetEffort(thinkingOption, requestedEffort) {
  if (!thinkingOption || !requestedEffort) return undefined
  const allowed = optionEntries(thinkingOption).map(entry => entry.value).filter(Boolean)
  if (allowed.length === 0) return undefined
  if (allowed.includes(requestedEffort)) return requestedEffort
  const ladder = EFFORT_FALLBACK_LADDER[requestedEffort] ?? [thinkingOption.currentValue, ...EFFORT_ORDER].filter(Boolean)
  for (const candidate of ladder) {
    if (allowed.includes(candidate)) return candidate
  }
  return thinkingOption.currentValue && allowed.includes(thinkingOption.currentValue)
    ? thinkingOption.currentValue
    : allowed[0]
}

/** agy's Orchestrator models own native (`invoke_subagent`) orchestration. */
export function isOrchestratorModel(model) {
  return typeof model === 'string' && /orchestrator/i.test(model)
}
