import os from 'node:os'
import { AcpProcess } from './acp-process.js'
import { resolveTargetEffort } from './catalog.js'
import {
  DEFAULT_CLOSE_SESSION_TIMEOUT_MS,
  DEFAULT_MODEL_CATALOG_WAIT_MS,
  resolveBinaryPath,
  snapshotConfig,
} from './config.js'
import { isLocalDeployment } from './deployment.js'
import { optionValues } from './model-utils.js'
import { CANCELLED_PERMISSION, isInteractionPlaceholder } from './permission-policy.js'
import { PROVIDER } from './usage-projection.js'

const DEFAULT_SEARCH_TIMEOUT_MS = 45_000
const DEFAULT_MAX_RESULTS = 8
const MAX_ALLOWED_RESULTS = 20
const DEFAULT_WARM_IDLE_TTL_MS = 90_000
const DEFAULT_MAX_CONCURRENT_SEARCHES = 2
const DEFAULT_BINARY_CHECK_TTL_MS = 30_000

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

function buildSearchPermissionHandler(entry, isDisposed) {
  return async (request, rpcSignal) => {
    const activeSearch = request?.sessionId
      ? entry.activeSearches.get(request.sessionId)
      : (entry.activeSearches.size === 1 ? [...entry.activeSearches.values()][0] : undefined)
    if (isDisposed() || rpcSignal?.aborted || activeSearch?.signal?.aborted || isInteractionPlaceholder(request)) {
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

function raceWithAbort(promise, signal, message = 'Antigravity ACP web search aborted.') {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error(message))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(message))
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

export function createAntigravitySearchDriver({
  ctx,
  config,
  provider = PROVIDER,
  startProcess = AcpProcess.start,
  timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
  catalogWaitMs = DEFAULT_MODEL_CATALOG_WAIT_MS,
  idleTtlMs = DEFAULT_WARM_IDLE_TTL_MS,
  maxConcurrent = DEFAULT_MAX_CONCURRENT_SEARCHES,
  binaryCheckTtlMs = DEFAULT_BINARY_CHECK_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const effectiveMaxConcurrent = Number.isFinite(maxConcurrent) && maxConcurrent > 0
    ? Math.trunc(maxConcurrent)
    : 1
  const effectiveIdleTtlMs = Number.isFinite(idleTtlMs) && idleTtlMs >= 0
    ? idleTtlMs
    : DEFAULT_WARM_IDLE_TTL_MS
  const effectiveBinaryCheckTtlMs = Number.isFinite(binaryCheckTtlMs) && binaryCheckTtlMs >= 0
    ? binaryCheckTtlMs
    : DEFAULT_BINARY_CHECK_TTL_MS

  let disposed = false
  let warmEntry
  let startingPromise
  let startingEntry
  let inFlightCount = 0
  const waiters = []
  let binaryAvailable
  let binaryCheckedAt = 0
  let binaryCheckInflight

  const getRuntime = () => ctx?.subprocess ?? ctx?.get?.('subprocess')

  const refreshBinaryAvailability = () => {
    const runtime = getRuntime()
    if (!runtime || typeof runtime.resolveExecutable !== 'function') return undefined
    const ts = now()
    if (binaryAvailable !== undefined && ts - binaryCheckedAt < effectiveBinaryCheckTtlMs) {
      return binaryAvailable
    }
    if (!binaryCheckInflight) {
      binaryCheckInflight = Promise.resolve()
        .then(() => runtime.resolveExecutable(resolveBinaryPath()))
        .then(
          resolved => {
            binaryAvailable = Boolean(resolved)
            binaryCheckedAt = now()
          },
          () => {
            binaryAvailable = false
            binaryCheckedAt = now()
          },
        )
        .finally(() => {
          binaryCheckInflight = undefined
        })
    }
    return binaryAvailable
  }

  const clearWarmIdleTimer = entry => {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  const isEntryBusy = entry => Boolean(entry && (entry.activeSearches.size > 0 || entry.pendingStarts > 0))

  const retireEntry = (entry, { force = false } = {}) => {
    if (!entry) return Promise.resolve()
    if (warmEntry === entry) warmEntry = undefined
    clearWarmIdleTimer(entry)
    if (entry.retirePromise && !(force && !entry.forceTerminated)) {
      return entry.retirePromise
    }
    entry.forceTerminated = entry.forceTerminated || force
    entry.retirePromise = Promise.resolve()
      .then(() => {
        if (!entry.proc) return undefined
        return force ? entry.proc.forceTerminate() : entry.proc.dispose()
      })
      .catch(() => {})
    return entry.retirePromise
  }

  const scheduleWarmIdleTimer = entry => {
    clearWarmIdleTimer(entry)
    if (disposed || warmEntry !== entry || isEntryBusy(entry) || entry.broken) return
    if (effectiveIdleTtlMs === 0) {
      void retireEntry(entry, { force: false })
      return
    }
    if (!Number.isFinite(effectiveIdleTtlMs) || effectiveIdleTtlMs < 0) return
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (warmEntry === entry && !isEntryBusy(entry)) {
        void retireEntry(entry, { force: false })
      }
    }, effectiveIdleTtlMs)
    entry.idleTimer.unref?.()
  }

  const acquireSlot = signal => {
    if (disposed) {
      return Promise.reject(new Error('Antigravity ACP web search driver has been disposed.'))
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Antigravity ACP web search aborted.'))
    }
    const createReleaser = () => {
      let released = false
      return () => {
        if (released) return
        released = true
        const next = waiters.shift()
        if (next) {
          next.cleanup()
          next.resolve(createReleaser())
          return
        }
        inFlightCount = Math.max(0, inFlightCount - 1)
      }
    }
    if (inFlightCount < effectiveMaxConcurrent) {
      inFlightCount += 1
      return Promise.resolve(createReleaser())
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        cleanup() {
          signal?.removeEventListener('abort', onAbort)
        },
      }
      const onAbort = () => {
        const idx = waiters.indexOf(waiter)
        if (idx >= 0) waiters.splice(idx, 1)
        waiter.cleanup()
        reject(signal.reason ?? new Error('Antigravity ACP web search aborted.'))
      }
      waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  const ensureWarmEntry = async (runtime, searchConfig, signal) => {
    if (warmEntry && !warmEntry.broken && !warmEntry.retirePromise) {
      clearWarmIdleTimer(warmEntry)
      return warmEntry
    }
    if (startingPromise) {
      const entry = await raceWithAbort(startingPromise, signal)
      if (!entry || entry.broken || entry.retirePromise || disposed) {
        throw new Error('Antigravity ACP search process unavailable.')
      }
      clearWarmIdleTimer(entry)
      return entry
    }

    const entry = {
      proc: undefined,
      latestConfigOptions: [],
      catalogWaiters: new Set(),
      activeSearches: new Map(),
      pendingStarts: 0,
      idleTimer: undefined,
      retirePromise: undefined,
      forceTerminated: false,
      broken: false,
      startController: new AbortController(),
    }

    const startPromise = (async () => {
      if (typeof runtime.resolveExecutable === 'function'
        && (binaryAvailable === undefined || now() - binaryCheckedAt >= effectiveBinaryCheckTtlMs)) {
        try {
          const resolved = await runtime.resolveExecutable(resolveBinaryPath())
          binaryAvailable = Boolean(resolved)
          binaryCheckedAt = now()
          if (!resolved) {
            throw new Error('Antigravity CLI (agy) executable was not found on this host.')
          }
        } catch (error) {
          binaryAvailable = false
          binaryCheckedAt = now()
          throw error
        }
      }

      const startSignal = signal
        ? AbortSignal.any([entry.startController.signal, signal])
        : entry.startController.signal

      const proc = await startProcess({
        runtime,
        config: searchConfig,
        cwd: os.tmpdir(),
        signal: startSignal,
        onUpdate: params => {
          const update = params?.update
          if (!update || typeof update !== 'object') return
          if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
            entry.latestConfigOptions = update.configOptions
            for (const notify of entry.catalogWaiters) notify(update.configOptions)
            return
          }
          const target = typeof params?.sessionId === 'string' && params.sessionId
            ? entry.activeSearches.get(params.sessionId)
            : (entry.activeSearches.size === 1 ? [...entry.activeSearches.values()][0] : undefined)
          target?.onUpdate?.(params)
        },
        onPermission: buildSearchPermissionHandler(entry, () => disposed),
        onExit: () => {
          entry.broken = true
          if (warmEntry === entry) {
            clearWarmIdleTimer(entry)
            warmEntry = undefined
          }
        },
      })

      if (disposed) {
        await proc.dispose?.().catch(() => {})
        throw new Error('Antigravity ACP web search driver has been disposed.')
      }

      entry.proc = proc
      warmEntry = entry
      return entry
    })().finally(() => {
      if (startingPromise === startPromise) {
        startingPromise = undefined
        startingEntry = undefined
      }
    })

    startingEntry = entry
    startingPromise = startPromise
    return startPromise
  }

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
      if (refreshBinaryAvailability() === false) {
        return {
          supported: false,
          reason: 'Antigravity CLI (agy) executable was not found on this host.',
        }
      }
      return true
    },

    async dispose() {
      disposed = true
      while (waiters.length > 0) {
        const waiter = waiters.shift()
        waiter.cleanup()
        waiter.reject(new Error('Antigravity ACP web search driver has been disposed.'))
      }
      const pending = startingPromise
      const pendingEntry = startingEntry
      const current = warmEntry
      warmEntry = undefined
      if (pendingEntry) {
        pendingEntry.startController?.abort()
      }
      if (current) {
        current.startController?.abort()
        await retireEntry(current, { force: false })
      } else if (pending) {
        const started = await pending.catch(() => undefined)
        if (started) await retireEntry(started, { force: true })
      }
    },

    async search({ model, reasoningEffort, query, maxResults } = {}, callerSignal) {
      if (disposed) {
        throw new Error('Antigravity ACP web search driver has been disposed.')
      }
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
      const runtime = getRuntime()
      if (!runtime || typeof runtime.spawn !== 'function') {
        throw new Error('Antigravity ACP subprocess service is unavailable.')
      }

      const searchConfig = Object.freeze({
        ...snapshotConfig(config),
        sandbox: false,
        dangerouslySkipPermissions: false,
      })

      const releaseSlot = await acquireSlot(combinedSignal)
      let entry
      let pendingStartTracked = false
      let sessionId
      let latestConfigOptions = []
      let catalogNotify
      let assistantText = ''
      let searchToolExecuted = false
      const searchToolCallIds = new Set()
      const toolSources = []

      const waitForCatalogIfNeeded = async () => {
        if (hasPopulatedModelOption(latestConfigOptions) || catalogWaitMs <= 0) return
        await new Promise((resolve, reject) => {
          let settled = false
          const cleanup = () => {
            clearTimeout(timer)
            combinedSignal.removeEventListener('abort', onAbort)
            if (catalogNotify) {
              entry?.catalogWaiters.delete(catalogNotify)
              catalogNotify = undefined
            }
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
          catalogNotify = nextOptions => {
            if (Array.isArray(nextOptions)) latestConfigOptions = nextOptions
            if (hasPopulatedModelOption(latestConfigOptions)) finish()
          }
          entry?.catalogWaiters.add(catalogNotify)
          const timer = setTimeout(finish, catalogWaitMs)
          timer.unref?.()
          if (combinedSignal.aborted) onAbort()
          else combinedSignal.addEventListener('abort', onAbort, { once: true })
        })
      }

      try {
        entry = await ensureWarmEntry(runtime, searchConfig, combinedSignal)
        clearWarmIdleTimer(entry)
        entry.pendingStarts += 1
        pendingStartTracked = true
        if (Array.isArray(entry.latestConfigOptions) && entry.latestConfigOptions.length > 0) {
          latestConfigOptions = entry.latestConfigOptions
        }

        const session = await entry.proc.newSession(os.tmpdir(), [], combinedSignal)
        sessionId = session?.sessionId
        if (!sessionId) {
          throw new Error('Antigravity ACP did not return a sessionId for web search.')
        }
        if (Array.isArray(session.configOptions) && session.configOptions.length > 0) {
          latestConfigOptions = session.configOptions
          if (entry.latestConfigOptions.length === 0) {
            entry.latestConfigOptions = session.configOptions
          }
        } else if (entry.latestConfigOptions.length > 0) {
          latestConfigOptions = entry.latestConfigOptions
        }

        entry.activeSearches.set(sessionId, {
          signal: combinedSignal,
          onUpdate: params => {
            const update = params?.update
            if (!update || typeof update !== 'object') return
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
        })
        entry.pendingStarts = Math.max(0, entry.pendingStarts - 1)
        pendingStartTracked = false

        if (typeof model === 'string' && model.trim()) {
          const requestedModel = model.trim()
          await waitForCatalogIfNeeded()
          const modelOpt = latestConfigOptions.find(candidate => candidate?.id === 'model')
          const availableModels = optionValues(modelOpt)
          if (availableModels.length > 0 && !availableModels.includes(requestedModel)) {
            throw new Error(`Antigravity model is unavailable: ${requestedModel}`)
          }
          if (modelOpt && availableModels.length > 0 && modelOpt.currentValue !== requestedModel) {
            const updated = await entry.proc.setConfigOption(sessionId, 'model', requestedModel, combinedSignal)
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
            const updated = await entry.proc.setConfigOption(sessionId, thoughtOpt.id, targetEffort, combinedSignal)
            if (Array.isArray(updated?.configOptions)) {
              latestConfigOptions = updated.configOptions
            }
          }
        }

        await entry.proc.prompt(sessionId, buildSearchPrompt(trimmedQuery, limit), combinedSignal)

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
        if (entry) {
          if (catalogNotify) {
            entry.catalogWaiters.delete(catalogNotify)
            catalogNotify = undefined
          }
          if (pendingStartTracked) {
            entry.pendingStarts = Math.max(0, entry.pendingStarts - 1)
          }
          if (sessionId) {
            entry.activeSearches.delete(sessionId)
          }
          if (entry.proc) {
            if (sessionId && combinedSignal.aborted) {
              await entry.proc.cancel(sessionId).catch(() => {})
            }
            if (combinedSignal.aborted || entry.broken) {
              if (!isEntryBusy(entry)) {
                await retireEntry(entry, { force: combinedSignal.aborted })
              }
            } else if (sessionId && typeof entry.proc.closeSession === 'function') {
              await entry.proc.closeSession(sessionId, AbortSignal.timeout(DEFAULT_CLOSE_SESSION_TIMEOUT_MS)).catch(() => {})
            }
          }
          if (!disposed && warmEntry === entry && !isEntryBusy(entry) && !entry.broken) {
            scheduleWarmIdleTimer(entry)
          }
        }
        releaseSlot()
      }
    },
  }
}
