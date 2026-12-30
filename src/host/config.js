import z from '@deepseek-ai/schemastery'

export const DEFAULT_CONTEXT_WINDOW = 200000
export const DEFAULT_QUOTA_FRESH_MS = 30_000
export const DEFAULT_QUOTA_STALE_MAX_MS = 10 * 60_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
export const DEFAULT_SESSION_SETUP_TIMEOUT_MS = 45_000
export const DEFAULT_STOP_GRACE_MS = 2_000
export const DEFAULT_FIRST_ACTIVITY_TIMEOUT_MS = 180_000
export const DEFAULT_STALL_TIMEOUT_MS = 300_000
export const DEFAULT_TOOL_STALL_TIMEOUT_MS = 600_000
export const DEFAULT_MODEL_CATALOG_WAIT_MS = 4_000
export const DEFAULT_CANCEL_WAIT_MS = 2_500
export const DEFAULT_CLOSE_SESSION_TIMEOUT_MS = 1_500
export const DEFAULT_FORCE_EXIT_WAIT_MS = 5_000
export const DEFAULT_SLEEP_CHECK_INTERVAL_MS = 10_000
export const DEFAULT_SLEEP_DRIFT_THRESHOLD_MS = 25_000
export const DEFAULT_MAX_PROMPT_BYTES = 180_000

export const ORCHESTRATOR_SUBAGENT_POLICIES = Object.freeze(['restrict', 'dsh-bridge', 'native'])
export const DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY = 'restrict'

export const Config = z.object({
  sandbox: z.boolean().default(false).volatile(),
  stripHostProxyEnv: z.boolean().default(false).volatile(),
  dangerouslySkipPermissions: z.boolean().default(false).volatile(),
  orchestratorSubagentPolicy: z.union(['restrict', 'dsh-bridge', 'native']).default(DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY).volatile(),
})

export const CONFIG_KEYS = [
  'sandbox',
  'stripHostProxyEnv',
  'dangerouslySkipPermissions',
  'orchestratorSubagentPolicy',
]

function read(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

export function resolveBinaryPath(env = process.env) {
  const override = typeof env?.AGY_PATH === 'string' ? env.AGY_PATH.trim() : ''
  return override || 'agy'
}

export function parseModelRoute(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new Error('Model route must be a valid DSH provider/model string')
  }
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const match = /^([\w.-]+)\/([^\s]+)$/.exec(trimmed)
  if (!match) {
    throw new Error('Model route must be formatted as provider/model')
  }
  return Object.freeze({ provider: match[1], model: match[2] })
}

function validateConfigValue(key, value) {
  if (key === 'orchestratorSubagentPolicy') {
    if (typeof value !== 'string' || !ORCHESTRATOR_SUBAGENT_POLICIES.includes(value)) {
      throw new Error(`${key} must be one of: ${ORCHESTRATOR_SUBAGENT_POLICIES.join(', ')}`)
    }
    return value
  }
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`)
  return value
}

export function resolveConfig(input = {}) {
  const hasReferences = Object.values(input).some(value => typeof value?.get === 'function')
  const parsed = hasReferences ? input : Config(input)
  const config = {}
  for (const key of CONFIG_KEYS) {
    Object.defineProperty(config, key, {
      enumerable: true,
      get: () => {
        if (hasReferences && key === 'orchestratorSubagentPolicy' && (!(key in parsed) || parsed[key] === undefined)) {
          return DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY
        }
        const raw = read(parsed[key])
        if (hasReferences && key === 'orchestratorSubagentPolicy' && raw === undefined) {
          return DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY
        }
        return validateConfigValue(key, raw)
      },
    })
  }
  for (const key of CONFIG_KEYS) void config[key]
  return Object.freeze(config)
}

export function snapshotConfig(config) {
  return Object.freeze(Object.fromEntries(CONFIG_KEYS.map(key => [key, config[key]])))
}

export function configValueEqual(left, right) {
  return left === right
}
