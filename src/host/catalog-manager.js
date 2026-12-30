import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  buildCatalogFromSession,
  CACHED_MODEL_BADGE,
  CATALOG_FRESH_TTL_MS,
  COLD_START_WAIT_MS,
  DISCOVERY_TIMEOUT_MS,
} from './catalog.js'
import { DEFAULT_CONTEXT_WINDOW, snapshotConfig } from './config.js'
import { classifyAcpError } from './errors.js'
import { NativeAcpSession } from './native-session.js'
import { PROVIDER } from './usage-projection.js'

function failure(message, code) {
  return new LlmError(message, code)
}

function classify(error, { stderrTail = '', lastSummary = '' } = {}) {
  if (error instanceof LlmError) return error
  const classified = classifyAcpError(error, { stderrTail, lastSummary })
  return failure(classified.message, classified.code)
}

/**
 * Manages Antigravity ACP model catalog SWR caching (in-memory + BindingStore),
 * single-flight background discovery, bounded cold-start waits, and per-model
 * discovered context windows.
 */
export class CatalogManager {
  constructor({
    config,
    ctx,
    store,
    sessions,
    now,
    catalogFreshTtlMs = CATALOG_FRESH_TTL_MS,
    coldStartWaitMs = COLD_START_WAIT_MS,
    discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS,
    firstActivityTimeoutMs,
    stallTimeoutMs,
    cancelWaitMs,
    onModelsUpdated,
    statusService,
    disposeSignal,
    track,
    getGeneration,
    isDisposed,
    assertDeployment,
    inputModalitiesFor,
  }) {
    this.config = config
    this.ctx = ctx
    this.store = store
    this.sessions = sessions
    this.now = now
    this.catalogFreshTtlMs = catalogFreshTtlMs
    this.coldStartWaitMs = coldStartWaitMs
    this.discoveryTimeoutMs = discoveryTimeoutMs
    this.firstActivityTimeoutMs = firstActivityTimeoutMs
    this.stallTimeoutMs = stallTimeoutMs
    this.cancelWaitMs = cancelWaitMs
    this.onModelsUpdated = onModelsUpdated
    this.statusService = statusService
    this.disposeSignal = disposeSignal
    this.track = track
    this.getGeneration = getGeneration
    this.isDisposed = isDisposed
    this.assertDeployment = assertDeployment
    this.inputModalitiesFor = inputModalitiesFor

    this.discoveredContextWindows = new Map()
    this.catalogRetryTimer = undefined
    this.catalogRetryPending = false
    this.catalogRetryCount = 0
    const persistedCatalog = store?.getCatalogCache?.()
    // An agy cold start can answer session/new before its model catalog is
    // ready (configOptions carries only `mode`). Never hydrate such an empty
    // record: it would keep the provider model-less until the fresh TTL ends.
    if (Array.isArray(persistedCatalog?.models) && persistedCatalog.models.length > 0) {
      this.catalog = {
        models: persistedCatalog.models,
        defaultReasoning: persistedCatalog.defaultReasoning,
        supportsImage: persistedCatalog.supportsImage === true,
      }
      this.catalogFetchedAt = typeof persistedCatalog.fetchedAt === 'number'
        ? persistedCatalog.fetchedAt
        : undefined
    } else {
      this.catalog = undefined
      this.catalogFetchedAt = undefined
    }
    this.catalogStale = false
    this.discovery = undefined
  }

  reset() {
    this.catalog = undefined
    this.catalogFetchedAt = undefined
    this.catalogStale = false
    this.discovery = undefined
    this.clearCatalogRetry()
    this.clearDiscoveredContextWindows()
  }

  clearCatalogRetry() {
    if (this.catalogRetryTimer) clearTimeout(this.catalogRetryTimer)
    this.catalogRetryTimer = undefined
    this.catalogRetryPending = false
    this.catalogRetryCount = 0
  }

  #scheduleCatalogRetry() {
    if (this.catalogRetryPending || this.isDisposed()) return
    this.catalogRetryPending = true
    const attempt = this.catalogRetryCount
    this.catalogRetryCount = Math.min(attempt + 1, 6)
    const delayMs = Math.min(30_000, Math.round(1500 * (2 ** Math.min(attempt, 4))))
    this.catalogRetryTimer = setTimeout(() => {
      this.catalogRetryTimer = undefined
      if (this.isDisposed()) return
      if (this.catalog && this.catalog.models.length > 0) {
        this.catalogRetryPending = false
        this.catalogRetryCount = 0
        return
      }
      this.#startBackgroundDiscovery(snapshotConfig(this.config))
        .catch(error => {
          this.ctx.logger?.warn?.(`antigravity-acp: model catalog retry failed: ${String(error)}`)
        })
        .finally(() => {
          this.catalogRetryPending = false
        })
    }, delayMs)
    this.catalogRetryTimer.unref?.()
  }

  clearDiscoveredContextWindows() {
    this.discoveredContextWindows.clear()
    void this.store?.clearContextWindows?.()?.catch?.(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to clear cached model context windows: ${String(error)}`)
    })
  }

  effectiveContextWindow(model) {
    return this.discoveredContextWindows.get(model)
      ?? this.store?.getContextWindow?.(model)
      ?? DEFAULT_CONTEXT_WINDOW
  }

  recordContextWindow(model, size, agent) {
    if (!model || !Number.isSafeInteger(size) || size <= 0) return
    const current = this.discoveredContextWindows.get(model) ?? this.store?.getContextWindow?.(model)
    this.discoveredContextWindows.set(model, size)
    if (agent?.session && typeof agent.session.requestContext === 'function' && typeof agent.session.append === 'function') {
      try {
        const previous = agent.session.requestContext()
        if (previous
          && (previous.provider === PROVIDER || previous.provider === `${PROVIDER}-vision`)
          && previous.model === model
          && previous.contextWindow !== size) {
          agent.session.append('request/context', { ...previous, contextWindow: size })
        }
      } catch (error) {
        this.ctx.logger?.warn?.(`antigravity-acp: failed to update session request/context window: ${String(error)}`)
      }
    }
    if (current === size) return
    const writeTask = this.store?.putContextWindow?.(model, size)?.catch?.(error => {
      this.ctx.logger?.warn?.(`antigravity-acp: failed to persist model context window: ${String(error)}`)
    })
    this.track(writeTask)
    if (this.isDisposed()) return
    this.onModelsUpdated?.()
  }

  reusableDiscoverySession(config) {
    for (const session of this.sessions.values()) {
      if (!session?.process || session.disconnected || session.staleAfterSleep) continue
      if (session.config?.sandbox !== config.sandbox
        || session.config?.stripHostProxyEnv !== config.stripHostProxyEnv
        || Boolean(session.config?.dangerouslySkipPermissions) !== Boolean(config.dangerouslySkipPermissions)) continue
      if (Array.isArray(session.configOptions) && session.configOptions.some(option => option.id === 'model')) {
        return session
      }
    }
    return undefined
  }

  #isCatalogFresh() {
    return typeof this.catalogFetchedAt === 'number'
      && (this.now() - this.catalogFetchedAt) <= this.catalogFreshTtlMs
  }

  #formatListedModels(provider, catalog, stale) {
    const inputModalities = this.inputModalitiesFor(catalog.supportsImage)
    return catalog.models.map(model => ({
      ...model,
      provider,
      inputModalities,
      ...(stale ? { badge: CACHED_MODEL_BADGE } : {}),
    }))
  }

  #commitCatalog(catalog, { notify = true } = {}) {
    if (!Array.isArray(catalog?.models) || catalog.models.length === 0) {
      // Treat an empty discovery as incomplete rather than authoritative:
      // keep any previously known good catalog, don't refresh its TTL, and
      // retry once shortly so a cold agy daemon can finish loading models.
      this.ctx.logger?.warn?.('antigravity-acp: model catalog discovery returned no models; retrying')
      if (!this.catalog || !Array.isArray(this.catalog.models) || this.catalog.models.length === 0) {
        this.catalog = undefined
        this.catalogFetchedAt = undefined
      }
      this.catalogStale = true
      this.#scheduleCatalogRetry()
      return
    }
    const prev = this.catalog
    const wasEmpty = !prev
    const wasStale = this.catalogStale
    const wasExpired = !wasEmpty && !this.#isCatalogFresh()
    const changed = wasEmpty
      || prev.supportsImage !== catalog.supportsImage
      || JSON.stringify(prev.models) !== JSON.stringify(catalog.models)
      || JSON.stringify(prev.defaultReasoning) !== JSON.stringify(catalog.defaultReasoning)
    const fetchedAt = this.now()
    this.catalog = catalog
    this.catalogFetchedAt = fetchedAt
    this.catalogStale = false
    this.catalogRetryCount = 0
    this.statusService?.setCatalogStale?.(false)
    if (this.store?.putCatalogCache) {
      const cacheRecord = {
        fetchedAt: Math.max(0, Math.trunc(fetchedAt)),
        supportsImage: catalog.supportsImage,
        models: catalog.models,
        ...(catalog.defaultReasoning ? { defaultReasoning: catalog.defaultReasoning } : {}),
      }
      const writeTask = Promise.resolve()
        .then(() => this.store.putCatalogCache(cacheRecord))
        .catch(error => {
          this.ctx.logger?.warn?.(`antigravity-acp: failed to persist model catalog cache: ${String(error)}`)
        })
      this.track(writeTask)
    }
    if (notify && (changed || wasStale || wasExpired) && !this.isDisposed()) {
      this.onModelsUpdated?.()
    }
  }

  #startBackgroundDiscovery(config) {
    if (this.discovery) return this.discovery
    const generation = this.getGeneration()
    const discoverySignal = AbortSignal.any([
      this.disposeSignal,
      AbortSignal.timeout(this.discoveryTimeoutMs),
    ])
    let discovery
    discovery = this.track((async () => {
      try {
        const session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          ctx: this.ctx,
          agent: undefined,
          approval: undefined,
          cwd: process.cwd(),
          firstActivityTimeoutMs: this.firstActivityTimeoutMs,
          stallTimeoutMs: this.stallTimeoutMs,
          cancelWaitMs: this.cancelWaitMs,
          now: this.now,
          signal: discoverySignal,
          logger: this.ctx.logger,
        })
        try {
          const catalog = buildCatalogFromSession(session)
          if (generation === this.getGeneration() && this.discovery === discovery && !this.isDisposed()) {
            this.#commitCatalog(catalog, { notify: true })
          }
          return catalog
        } finally {
          await (discoverySignal.aborted ? session.forceClose() : session.close())
        }
      } catch (error) {
        throw classify(error, { stderrTail: error?.stderrTail ?? '' })
      } finally {
        if (this.discovery === discovery) this.discovery = undefined
      }
    })())
    this.discovery = discovery
    return discovery
  }

  async #waitBoundedDiscovery(config, signal) {
    if (signal?.aborted) throw failure('Antigravity operation was cancelled.', 'ACP_CANCELLED')
    const discovery = this.#startBackgroundDiscovery(config)
    let timer
    let onAbort
    try {
      await Promise.race([
        discovery.catch(() => undefined),
        new Promise(resolve => {
          timer = setTimeout(resolve, this.coldStartWaitMs)
          timer.unref?.()
        }),
        ...(signal ? [new Promise((_, reject) => {
          onAbort = () => reject(failure('Antigravity operation was cancelled.', 'ACP_CANCELLED'))
          signal.addEventListener('abort', onAbort, { once: true })
        })] : []),
      ])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
    return this.catalog
  }

  async discover(config = snapshotConfig(this.config), { allowStale = false } = {}) {
    this.assertDeployment(config)
    if (this.isDisposed()) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.getGeneration()
      const catalog = buildCatalogFromSession(liveSession)
      if (generation === this.getGeneration()) {
        this.#commitCatalog(catalog, { notify: false })
      }
      return catalog
    }
    if (this.catalog && (this.#isCatalogFresh() || allowStale)) {
      return this.catalog
    }
    return this.#startBackgroundDiscovery(config)
  }

  async listModels(provider) {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    if (this.isDisposed()) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.getGeneration()
      const catalog = buildCatalogFromSession(liveSession)
      if (generation === this.getGeneration()) {
        this.#commitCatalog(catalog, { notify: false })
      }
      return this.#formatListedModels(provider, catalog, false)
    }
    if (this.catalog) {
      if (this.#isCatalogFresh()) {
        this.catalogStale = false
        this.statusService?.setCatalogStale?.(false)
        return this.#formatListedModels(provider, this.catalog, false)
      }
      this.catalogStale = true
      this.statusService?.setCatalogStale?.(true)
      void this.#startBackgroundDiscovery(config).catch(() => {})
      return this.#formatListedModels(provider, this.catalog, true)
    }
    const catalog = await this.#waitBoundedDiscovery(config)
    if (!catalog) return []
    const stale = !this.#isCatalogFresh()
    return this.#formatListedModels(provider, catalog, stale)
  }

  async resolveModel(provider, model, signal) {
    const config = snapshotConfig(this.config)
    this.assertDeployment(config)
    if (this.isDisposed()) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    let catalog
    const liveSession = this.reusableDiscoverySession(config)
    if (liveSession) {
      const generation = this.getGeneration()
      catalog = buildCatalogFromSession(liveSession)
      if (generation === this.getGeneration()) {
        this.#commitCatalog(catalog, { notify: false })
      }
    } else if (this.catalog) {
      catalog = this.catalog
    } else {
      catalog = await this.#waitBoundedDiscovery(config, signal)
    }
    const { models, defaultReasoning, supportsImage } = catalog ?? {
      models: [],
      defaultReasoning: undefined,
      supportsImage: false,
    }
    const selected = models.find(candidate => candidate.id === model)
    const reasoning = selected === undefined ? defaultReasoning : selected.reasoning
    return {
      provider,
      id: model,
      name: selected?.name ?? model,
      inputModalities: this.inputModalitiesFor(supportsImage),
      context: { contextWindow: this.effectiveContextWindow(model) },
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }
}
