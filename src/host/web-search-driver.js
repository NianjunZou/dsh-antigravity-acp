import os from 'node:os'
import { AcpProcess } from './acp-process.js'
import { resolveTargetEffort } from './catalog.js'
import {
  DEFAULT_CLOSE_SESSION_TIMEOUT_MS,
  DEFAULT_MODEL_CATALOG_WAIT_MS,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'
import { optionValues } from './model-utils.js'
import { CANCELLED_PERMISSION, isInteractionPlaceholder } from './permission-policy.js'
import { PROVIDER } from './usage-projection.js'

const DEFAULT_SEARCH_TIMEOUT_MS = 45_000
const DEFAULT_MAX_RESULTS = 8
const MAX_ALLOWED_RESULTS = 20

const ALLOWED_SEARCH_KINDS = new Set(['search', 'fetch'])
const ALLOWED_SEARCH_TOOLS_RE = /^(?:search_web|web_search|google_search|fetch_web|read_url_content)$/i
const WRITE_OR_EXEC_TOOLS_RE = /^(?:run_command|execute_command|bash|sh|zsh|write_to_file|write_file|replace_file_content|edit_file|multi_replace_file_content|delete_file|remove_file|read_file|view_file|list_dir|find_by_name|grep_search)$/i
const SEARCH_TOOL_HINT_RE = /(?:search_web|web_search|google_search|web search|网页搜索|联网搜索)/i
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`)\]]+/gi
const MD_LINK_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^)\s]+)\)/gi
const FENCED_JSON_RE = /```(?:json)?\s*([\s\S]*?)\s*```/gi

function clampMaxResults(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RESULTS
  return Math.max(1, Math.min(MAX_ALLOWED_RESULTS, Math.trunc(n)))
}

export function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return undefined
  const stripped = raw.trim().replace(/[),.;:\]}>'"]+$/g, '')
  if (!stripped) return undefined
  try {
    const parsed = new URL(stripped)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function normalizeSourceRecord(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
  const url = normalizeHttpUrl(candidate.url ?? candidate.link ?? candidate.href ?? '')
  if (!url) return undefined
  const title = typeof candidate.title === 'string' && candidate.title.trim()
    ? candidate.title.trim()
    : undefined
  const snippet = typeof (candidate.snippet ?? candidate.description ?? candidate.summary) === 'string'
    && String(candidate.snippet ?? candidate.description ?? candidate.summary).trim()
    ? String(candidate.snippet ?? candidate.description ?? candidate.summary).trim()
    : undefined
  const publishedAt = typeof candidate.publishedAt === 'string' && candidate.publishedAt.trim()
    ? candidate.publishedAt.trim()
    : undefined
  return {
    url,
    ...(title ? { title } : {}),
    ...(snippet ? { snippet } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  }
}

function collectSourcesFromValue(value, sink, depth = 0, seen = new WeakSet()) {
  if (value == null || depth > 6) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        collectSourcesFromValue(JSON.parse(trimmed), sink, depth + 1, seen)
        return
      } catch {
        // Not valid JSON; fall back to URL extraction below.
      }
    }
    for (const match of trimmed.matchAll(URL_IN_TEXT_RE)) {
      const url = normalizeHttpUrl(match[0])
      if (url) sink.push({ url })
    }
    return
  }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectSourcesFromValue(item, sink, depth + 1, seen)
    return
  }
  const direct = normalizeSourceRecord(value)
  if (direct) sink.push(direct)
  for (const nested of Object.values(value)) {
    collectSourcesFromValue(nested, sink, depth + 1, seen)
  }
}

function tryParseSearchJson(text) {
  if (typeof text !== 'string') return undefined
  const candidates = []
  for (const match of text.matchAll(FENCED_JSON_RE)) {
    if (match[1]) candidates.push(match[1].trim())
  }
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1).trim())
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') continue
      if (Array.isArray(parsed.sources) || typeof parsed.summary === 'string' || typeof parsed.content === 'string') {
        return parsed
      }
    } catch {
      // Ignore malformed candidate and try next.
    }
  }
  return undefined
}

function parseAssistantSearchPayload(text) {
  const sources = []
  if (typeof text !== 'string' || !text.trim()) {
    return { summary: '', sources }
  }
  const parsedJson = tryParseSearchJson(text)
  const summary = typeof parsedJson?.summary === 'string'
    ? parsedJson.summary.trim()
    : (typeof parsedJson?.content === 'string' ? parsedJson.content.trim() : '')
  if (Array.isArray(parsedJson?.sources)) {
    for (const item of parsedJson.sources) {
      const normalized = normalizeSourceRecord(item)
      if (normalized) sources.push(normalized)
    }
  }
  for (const match of text.matchAll(MD_LINK_RE)) {
    const url = normalizeHttpUrl(match[2])
    if (!url) continue
    const title = match[1].trim()
    sources.push({ url, ...(title ? { title } : {}) })
  }
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const url = normalizeHttpUrl(match[0])
    if (url) sources.push({ url })
  }
  return { summary, sources }
}

function mergeSources(primary, secondary, limit) {
  const byUrl = new Map()
  for (const candidate of [...primary, ...secondary]) {
    const normalized = normalizeSourceRecord(candidate)
    if (!normalized) continue
    const prev = byUrl.get(normalized.url)
    if (!prev) {
      if (byUrl.size >= limit) continue
      byUrl.set(normalized.url, normalized)
      continue
    }
    byUrl.set(normalized.url, {
      url: prev.url,
      ...(prev.title || normalized.title ? { title: prev.title || normalized.title } : {}),
      ...(prev.snippet || normalized.snippet ? { snippet: prev.snippet || normalized.snippet } : {}),
      ...(prev.publishedAt || normalized.publishedAt ? { publishedAt: prev.publishedAt || normalized.publishedAt } : {}),
    })
  }
  return [...byUrl.values()]
}

function isSearchToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : ''
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : ''
  if (WRITE_OR_EXEC_TOOLS_RE.test(name)) return false
  return ALLOWED_SEARCH_KINDS.has(kind)
    || ALLOWED_SEARCH_TOOLS_RE.test(name)
    || (!name && SEARCH_TOOL_HINT_RE.test(title))
}

function selectPermissionOption(options, preferredKinds) {
  if (!Array.isArray(options)) return undefined
  for (const kind of preferredKinds) {
    const hit = options.find(candidate => candidate?.kind === kind && typeof candidate?.optionId === 'string')
    if (hit) return { outcome: { outcome: 'selected', optionId: hit.optionId } }
  }
  return CANCELLED_PERMISSION
}

function buildSearchPermissionHandler(signal) {
  return async (request, rpcSignal) => {
    if (signal.aborted || rpcSignal?.aborted || isInteractionPlaceholder(request)) {
      return CANCELLED_PERMISSION
    }
    if (isSearchToolCall(request?.toolCall)) {
      return selectPermissionOption(request.options, ['allow_once', 'allow_always'])
    }
    return selectPermissionOption(request?.options, ['reject_once', 'reject_always'])
  }
}

function isSearchToolUpdate(update) {
  if (!update || isInteractionPlaceholder(update)) return false
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false
  const kind = typeof update.kind === 'string' ? update.kind.trim().toLowerCase() : ''
  const name = typeof update.name === 'string' ? update.name.trim() : ''
  const title = typeof update.title === 'string' ? update.title.trim() : ''
  if (WRITE_OR_EXEC_TOOLS_RE.test(name)) return false
  return ALLOWED_SEARCH_KINDS.has(kind)
    || ALLOWED_SEARCH_TOOLS_RE.test(name)
    || SEARCH_TOOL_HINT_RE.test(`${name} ${title}`)
}

function hasPopulatedModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return false
  const opt = configOptions.find(candidate => candidate?.id === 'model')
  return optionValues(opt).length > 0
}

function buildSearchPrompt(query, maxResults) {
  return [
    `Use your built-in web search tool (\`search_web\`) to research this query and cite live web sources (maximum ${maxResults} results):`,
    query,
    '',
    'Requirements:',
    '- You MUST call `search_web` before answering. Do not answer from memory alone.',
    '- Do not run shell commands or inspect/modify local files.',
    '- Reply concisely in JSON matching:',
    '  {"summary":"concise grounded synthesis","sources":[{"title":"page title","url":"https://...","snippet":"relevant excerpt"}]}',
  ].join('\n')
}

export function createAntigravitySearchDriver({
  ctx,
  config,
  provider = PROVIDER,
  startProcess = AcpProcess.start,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  catalogWaitMs = DEFAULT_MODEL_CATALOG_WAIT_MS,
} = {}) {
  return {
    id: provider,
    displayName: 'Antigravity ACP',

    supportsModel(_requestedProvider, _model) {
      if (!isLocalDeployment(ctx)) {
        return {
          supported: false,
          reason: 'Antigravity ACP only runs on localhost DSH deployments.',
        }
      }
      return true
    },

    async search({ model, reasoningEffort, query, maxResults } = {}, callerSignal) {
      if (!isLocalDeployment(ctx)) {
        throw new Error('Antigravity ACP only runs on localhost DSH deployments.')
      }
      const trimmedQuery = typeof query === 'string' ? query.trim() : ''
      if (!trimmedQuery) {
        throw new Error('Search query must be a non-empty string.')
      }
      const limit = clampMaxResults(maxResults)
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combinedSignal = callerSignal
        ? AbortSignal.any([callerSignal, timeoutSignal])
        : timeoutSignal
      const runtime = ctx?.subprocess ?? ctx?.get?.('subprocess')
      if (!runtime || typeof runtime.spawn !== 'function') {
        throw new Error('Antigravity ACP subprocess service is unavailable.')
      }

      const searchConfig = Object.freeze({
        ...snapshotConfig(config),
        sandbox: false,
        dangerouslySkipPermissions: false,
      })

      let latestConfigOptions = []
      let catalogResolve
      let assistantText = ''
      let searchToolExecuted = false
      const searchToolCallIds = new Set()
      const toolSources = []
      let proc
      let sessionId

      const waitForCatalogIfNeeded = async () => {
        if (hasPopulatedModelOption(latestConfigOptions) || catalogWaitMs <= 0) return
        await new Promise((resolve, reject) => {
          let settled = false
          const cleanup = () => {
            clearTimeout(timer)
            combinedSignal.removeEventListener('abort', onAbort)
            catalogResolve = undefined
          }
          const finish = () => {
            if (settled) return
            settled = true
            cleanup()
            resolve()
          }
          const onAbort = () => {
            if (settled) return
            settled = true
            cleanup()
            reject(combinedSignal.reason ?? new Error('Antigravity ACP web search aborted.'))
          }
          catalogResolve = () => {
            if (hasPopulatedModelOption(latestConfigOptions)) finish()
          }
          const timer = setTimeout(finish, catalogWaitMs)
          timer.unref?.()
          if (combinedSignal.aborted) onAbort()
          else combinedSignal.addEventListener('abort', onAbort, { once: true })
        })
      }

      try {
        proc = await startProcess({
          runtime,
          config: searchConfig,
          cwd: os.tmpdir(),
          signal: combinedSignal,
          onUpdate: params => {
            const update = params?.update
            if (!update || typeof update !== 'object') return
            if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
              latestConfigOptions = update.configOptions
              catalogResolve?.()
              return
            }
            if (sessionId && params.sessionId && params.sessionId !== sessionId) return
            if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
              assistantText += update.content.text
              return
            }
            const isKnownSearchCall = typeof update.toolCallId === 'string' && searchToolCallIds.has(update.toolCallId)
            if (isKnownSearchCall || isSearchToolUpdate(update)) {
              searchToolExecuted = true
              if (typeof update.toolCallId === 'string' && update.toolCallId) {
                searchToolCallIds.add(update.toolCallId)
              }
              collectSourcesFromValue(update.rawOutput, toolSources)
              collectSourcesFromValue(update.content, toolSources)
              collectSourcesFromValue(update.locations, toolSources)
            }
          },
          onPermission: buildSearchPermissionHandler(combinedSignal),
          onExit: () => {},
        })

        const session = await proc.newSession(os.tmpdir(), [], combinedSignal)
        sessionId = session?.sessionId
        if (!sessionId) {
          throw new Error('Antigravity ACP did not return a sessionId for web search.')
        }
        if (Array.isArray(session.configOptions) && session.configOptions.length > 0) {
          latestConfigOptions = session.configOptions
        }

        if (typeof model === 'string' && model.trim()) {
          const requestedModel = model.trim()
          await waitForCatalogIfNeeded()
          const modelOpt = latestConfigOptions.find(candidate => candidate?.id === 'model')
          const availableModels = optionValues(modelOpt)
          if (availableModels.length > 0 && !availableModels.includes(requestedModel)) {
            throw new Error(`Antigravity model is unavailable: ${requestedModel}`)
          }
          if (modelOpt && availableModels.length > 0 && modelOpt.currentValue !== requestedModel) {
            const updated = await proc.setConfigOption(sessionId, 'model', requestedModel, combinedSignal)
            if (Array.isArray(updated?.configOptions)) {
              latestConfigOptions = updated.configOptions
            }
          }
        }

        if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
          const thoughtOpt = latestConfigOptions.find(
            candidate => candidate?.category === 'thought_level' || candidate?.id === 'thought_level',
          )
          const targetEffort = resolveTargetEffort(thoughtOpt, reasoningEffort.trim())
          if (thoughtOpt && targetEffort && thoughtOpt.currentValue !== targetEffort) {
            const updated = await proc.setConfigOption(sessionId, thoughtOpt.id, targetEffort, combinedSignal)
            if (Array.isArray(updated?.configOptions)) {
              latestConfigOptions = updated.configOptions
            }
          }
        }

        await proc.prompt(sessionId, buildSearchPrompt(trimmedQuery, limit), combinedSignal)

        if (!searchToolExecuted) {
          throw new Error('Antigravity ACP model did not execute a web search tool call for this query.')
        }

        const parsedAssistant = parseAssistantSearchPayload(assistantText)
        const sources = mergeSources(parsedAssistant.sources, toolSources, limit)
        if (sources.length === 0) {
          throw new Error('Antigravity ACP web search did not return any grounded HTTP(S) source URLs.')
        }

        const content = parsedAssistant.summary || assistantText.trim()
        return {
          sources,
          ...(content ? { content } : {}),
          protocol: 'acp-search-web',
        }
      } finally {
        if (proc) {
          if (sessionId && combinedSignal.aborted) {
            await proc.cancel(sessionId).catch(() => {})
          }
          if (sessionId && !combinedSignal.aborted && typeof proc.closeSession === 'function') {
            await proc.closeSession(sessionId, AbortSignal.timeout(DEFAULT_CLOSE_SESSION_TIMEOUT_MS)).catch(() => {})
          }
          await (combinedSignal.aborted ? proc.forceTerminate() : proc.dispose()).catch(() => {})
        }
      }
    },
  }
}
