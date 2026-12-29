import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

const bindingSchema = z.object({
  agySessionId: z.string().min(1),
  cwd: z.string().min(1),
  forwardedUserCount: z.number().int().nonnegative(),
  sandbox: z.boolean().optional().catch(undefined),
  lastForwardedMessageId: z.string().min(1).optional().catch(undefined),
  lastUserSignature: z.string().optional().catch(undefined),
  lastAgyModel: z.string().min(1).optional().catch(undefined),
  lastReasoningEffort: z.string().min(1).optional().catch(undefined),
  lastSummary: z.string().max(2048).optional().catch(undefined),
  agyHome: z.string().min(1).optional().catch(undefined),
  agyXdgDataHome: z.string().min(1).optional().catch(undefined),
  agyXdgConfigHome: z.string().min(1).optional().catch(undefined),
  useRecordedAgyHome: z.boolean().optional().catch(undefined),
  legacyTakeover: z.object({
    promptOrdinal: z.number().int().nonnegative().optional().catch(undefined),
    fromProvider: z.string().optional().catch(undefined),
    at: z.number().int().nonnegative().optional().catch(undefined),
  }).optional().catch(undefined),
  forkedFrom: z.object({
    sessionId: z.string().min(1).optional().catch(undefined),
    agySessionId: z.string().min(1).optional().catch(undefined),
    at: z.number().int().nonnegative().optional().catch(undefined),
  }).optional().catch(undefined),
  updatedAt: z.number().int().nonnegative().optional().catch(undefined),
})

export function truncateSummary(text, maxBytes = 2048) {
  if (typeof text !== 'string' || !Number.isInteger(maxBytes) || maxBytes <= 0) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= maxBytes && Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return trimmed
  }
  const ellipsis = maxBytes >= 3 ? '…' : ''
  const charBudget = maxBytes - ellipsis.length
  const byteBudget = maxBytes - Buffer.byteLength(ellipsis, 'utf8')
  let result = ''
  let bytes = 0
  for (const ch of trimmed) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (result.length + ch.length > charBudget || bytes + chBytes > byteBudget) break
    result += ch
    bytes += chBytes
  }
  const out = `${result.trimEnd()}${ellipsis}`
  return out || undefined
}

const modelContextSchema = z.object({
  contextWindow: z.number().int().positive(),
})

const quotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  window: z.string().min(1),
  remainingFraction: z.number().min(0).max(1),
  remainingPercent: z.number().int().min(0).max(100),
  resetTime: z.string().nullable(),
  description: z.string().optional(),
})

const quotaGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  buckets: z.array(quotaBucketSchema),
})

const quotaCacheSchema = z.object({
  fetchedAt: z.number().int().nonnegative(),
  description: z.string().optional(),
  groups: z.array(quotaGroupSchema),
})

const catalogReasoningSchema = z.object({
  efforts: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
  })),
  defaultEffort: z.string().min(1).optional().catch(undefined),
})

const catalogModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional().catch(undefined),
  reasoning: catalogReasoningSchema.optional().catch(undefined),
})

const catalogCacheSchema = z.object({
  fetchedAt: z.number().int().nonnegative(),
  supportsImage: z.boolean().optional().catch(undefined),
  models: z.array(catalogModelSchema),
  defaultReasoning: catalogReasoningSchema.optional().catch(undefined),
})

export const bindingDomain = defineDomain({
  name: 'antigravity_acp_bindings',
  version: 1,
  tables: { bindings: domainTable(bindingSchema) },
})

export const modelContextDomain = defineDomain({
  name: 'antigravity_acp_models',
  version: 1,
  invalidRecords: 'backup-and-skip',
  tables: {
    context_windows: domainTable(modelContextSchema),
    quota_cache: domainTable(quotaCacheSchema),
    catalog_cache: domainTable(catalogCacheSchema),
  },
})

/**
 * Best-effort binding lookup for auxiliary decisions (model-family guard and
 * scoped `/compact`). The binding table is not required to answer those
 * questions, so a closed or failed domain degrades to "not bound" instead of
 * failing an unrelated turn.
 */
export function bindingExists(store, sessionId) {
  if (!sessionId || !store) return false
  try {
    if (typeof store.has === 'function') return Boolean(store.has(sessionId))
    return Boolean(store.get?.(sessionId))
  } catch {
    return false
  }
}

function storageGate(service) {
  const key = Symbol.for('dsh-antigravity-acp.storage-gate')
  const registry = globalThis[key] ?? (globalThis[key] = { byService: new WeakMap() })
  let entry = registry.byService.get(service)
  if (!entry) {
    entry = { tail: Promise.resolve() }
    registry.byService.set(service, entry)
  }
  return entry
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class BindingStore {
  constructor(domain, modelDomain, storageDomain) {
    this.domain = domain
    this.table = domain.table('bindings')
    this.modelDomain = modelDomain
    this.contextWindows = modelDomain?.table('context_windows')
    this.quotaCache = modelDomain?.table('quota_cache')
    this.catalogCache = modelDomain?.table('catalog_cache')
    this.storageDomain = storageDomain

    // Read-only snapshot view for hot paths (guard / compact / context window).
    // Missing at open time (fresh store) is fine: these grow as writes land.
    this.bindingMap = new Map()
    this.contextWindowMap = new Map()
    try {
      for (const id of this.table.keys()) {
        const record = this.table.get(id)
        if (record) this.bindingMap.set(id, record)
      }
    } catch {
      // Snapshot stays empty; the persistent store is still usable.
    }
    try {
      for (const model of this.contextWindows?.keys?.() ?? []) {
        const row = this.contextWindows.get(model)
        if (row) this.contextWindowMap.set(model, row.contextWindow)
      }
    } catch {
      // Snapshot stays empty.
    }
  }

  static async open(ctx) {
    const entry = storageGate(ctx.storageDomain)
    const task = entry.tail.then(async () => {
      let attempt = 0
      for (;;) {
        try {
          const domain = await ctx.storageDomain.open(bindingDomain)
          try {
            const modelDomain = await ctx.storageDomain.open(modelContextDomain)
            return new BindingStore(domain, modelDomain, ctx.storageDomain)
          } catch (error) {
            await domain.close()
            throw error
          }
        } catch (error) {
          if (attempt < 3 && (error?.code === 'already-open' || /already open|already-open/i.test(String(error?.message ?? '')))) {
            attempt += 1
            await delay(50 * attempt)
            continue
          }
          throw error
        }
      }
    })
    entry.tail = task.then(() => undefined, () => undefined)
    return task
  }

  /** Synchronous snapshot read used by hot paths; never touches the domain. */
  hasSnapshot(sessionId) {
    return this.bindingMap.has(sessionId)
  }

  snapshotBinding(sessionId) {
    return this.bindingMap.get(sessionId)
  }

  get(sessionId) {
    if (this.bindingMap.has(sessionId)) return this.bindingMap.get(sessionId)
    try {
      const record = this.table.get(sessionId)
      if (record) this.bindingMap.set(sessionId, record)
      return record
    } catch {
      return undefined
    }
  }

  has(sessionId) {
    return this.hasSnapshot(sessionId)
  }

  /** Snapshot entries for fork-parent matching (never includes half-written values). */
  listBindings() {
    return [...this.bindingMap.entries()]
  }

  async put(sessionId, record) {
    await this.table.put(sessionId, record)
    this.bindingMap.set(sessionId, record)
  }

  getContextWindow(model) {
    return this.contextWindowMap.get(model)
  }

  async putContextWindow(model, contextWindow) {
    if (!this.contextWindows) return
    await this.contextWindows.put(model, { contextWindow })
    this.contextWindowMap.set(model, contextWindow)
  }

  async clearContextWindows() {
    this.contextWindowMap.clear()
    if (!this.contextWindows) return
    const keys = [...this.contextWindows.keys()]
    if (keys.length > 0) await this.contextWindows.deleteMany(keys)
  }

  getQuotaCache() {
    return this.quotaCache?.get('latest')
  }

  async putQuotaCache(quota) {
    if (!this.quotaCache) return
    await this.quotaCache.put('latest', quota)
  }

  async clearQuotaCache() {
    if (!this.quotaCache) return
    await this.quotaCache.delete('latest')
  }

  getCatalogCache() {
    return this.catalogCache?.get('latest')
  }

  async putCatalogCache(catalog) {
    if (!this.catalogCache) return
    await this.catalogCache.put('latest', catalog)
  }

  async clearCatalogCache() {
    if (!this.catalogCache) return
    await this.catalogCache.delete('latest')
  }

  async close() {
    const entry = this.storageDomain ? storageGate(this.storageDomain) : undefined
    const finish = async () => {
      this.bindingMap.clear()
      this.contextWindowMap.clear()
      await Promise.allSettled([
        this.domain.close(),
        this.modelDomain?.close(),
      ])
    }
    if (!entry) return finish()
    const task = entry.tail.then(finish, finish)
    entry.tail = task.then(() => undefined, () => undefined)
    return task
  }
}
