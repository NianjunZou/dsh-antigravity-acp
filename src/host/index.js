import { AntigravityAcpAdapter, PROVIDER } from './adapter.js'
import { BindingStore } from './binding-store.js'
import { AntigravityCompactCommand } from './compact-command.js'
import { AntigravityDynamicCommands } from './dynamic-commands.js'
import { Config, resolveConfig } from './config.js'
import { ModelFamilyGuard } from './model-family-guard.js'
import { AntigravityQuotaService, QUOTA_ROUTE } from './quota-service.js'
import { RuntimeStatusService, STATUS_ROUTE } from './runtime-status.js'
import { LEGACY_TAKEOVER_ROUTE, LegacyTakeoverService } from './legacy-takeover.js'
import { DIAGNOSTICS_ROUTE, DiagnosticsService } from './diagnostics.js'
import { createAntigravityInspectToolDefinitions } from './session-inspect-tools.js'
import { antigravityTurnUsageProjectionDefinition } from './usage-projection.js'
import { createAntigravitySearchDriver } from './web-search-driver.js'

export const name = 'antigravity-acp'
export const inject = [
  'llm',
  'subprocess',
  'workingDirectory',
  'storageDomain',
  'approval',
  'agents',
]
export { Config }

export async function apply(ctx, input) {
  const config = resolveConfig(input)
  const store = await BindingStore.open(ctx)
  let guard
  let compactCommand
  let active = true
  const statusService = new RuntimeStatusService(ctx)
  const dynamicCommands = new AntigravityDynamicCommands(ctx)
  const adapter = new AntigravityAcpAdapter(config, ctx, store, {
    statusService,
    dynamicCommands,
    onModelsUpdated: () => {
      if (active) ctx.emit?.('llm/models-updated', PROVIDER)
    },
  })
  const quotaService = new AntigravityQuotaService(config, ctx, { store })
  const legacyTakeover = new LegacyTakeoverService(ctx, { store, adapter })
  const diagnostics = new DiagnosticsService(ctx, { store, adapter, statusService })

  try {
    ctx.llm.registerAdapter([PROVIDER], adapter)
    ctx.on('loader/volatile-update', () => {
      if (!active) return
      const { replaceModels, invalidateQuota } = adapter.syncConfig()
      if (invalidateQuota) quotaService.invalidate({ clearPersisted: false })
      if (replaceModels && active) ctx.emit?.('llm/models-updated', PROVIDER)
    })

    guard = new ModelFamilyGuard(ctx, store)
    guard.install()

    compactCommand = new AntigravityCompactCommand(ctx, adapter, store)
    compactCommand.install()

    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], scope => {
        if (typeof scope.tools?.register !== 'function') return
        for (const def of createAntigravityInspectToolDefinitions({
          ctx: scope,
          store,
          adapter,
          statusService,
        })) {
          scope.effect(() => scope.tools.register(def), `antigravity-acp: tool ${def.name}`)
        }
      })

      ctx.inject(['sessionProjections'], async scope => {
        try {
          await scope.sessionProjections.register(antigravityTurnUsageProjectionDefinition)
        } catch (error) {
          ctx.logger?.warn?.(`antigravity-acp: failed to register session usage projections: ${String(error)}`)
        }
      })

      ctx.inject(['webSearchDrivers'], scope => {
        if (typeof scope.webSearchDrivers?.register !== 'function') return
        const driver = createAntigravitySearchDriver({ ctx: scope, config })
        scope.effect(
          () => {
            const unregister = scope.webSearchDrivers.register([PROVIDER], driver)
            return async () => {
              try {
                unregister?.()
              } finally {
                await driver.dispose?.()
              }
            }
          },
          'antigravity-acp: web search driver',
        )
      })

      ctx.inject(['connection'], scope => {
        if (typeof scope.connection?.fetch?.register !== 'function') return
        scope.effect(() => scope.connection.fetch.register({
          path: QUOTA_ROUTE,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: request => quotaService.handleRequest(request),
        }), 'antigravity-acp: quota route')
        scope.effect(() => scope.connection.fetch.register({
          path: STATUS_ROUTE,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: request => statusService.handleRequest(request),
        }), 'antigravity-acp: status route')
        scope.effect(() => scope.connection.fetch.register({
          path: LEGACY_TAKEOVER_ROUTE,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: request => legacyTakeover.handleRequest(request),
        }), 'antigravity-acp: legacy takeover route')
        scope.effect(() => scope.connection.fetch.register({
          path: DIAGNOSTICS_ROUTE,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: request => diagnostics.handleRequest(request),
        }), 'antigravity-acp: diagnostics route')
      })
    }

    ctx.effect(() => () => {
      active = false
      guard?.dispose()
      return (async () => {
        try {
          try {
            await compactCommand?.dispose()
          } finally {
            await Promise.allSettled([
              dynamicCommands.dispose(),
              quotaService.dispose(),
              statusService.dispose(),
              legacyTakeover.dispose(),
              diagnostics.dispose(),
              adapter.dispose(),
            ])
          }
        } finally {
          await store.close()
        }
      })()
    }, 'antigravity-acp: sessions and binding store')
  } catch (error) {
    active = false
    guard?.dispose()
    try {
      try {
        await compactCommand?.dispose?.()
      } finally {
        await Promise.allSettled([
          dynamicCommands.dispose(),
          quotaService.dispose(),
          statusService.dispose(),
          legacyTakeover.dispose(),
          diagnostics.dispose(),
          adapter.dispose(),
        ])
      }
    } finally {
      await store.close()
    }
    throw error
  }
}
