import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where agy keeps its conversations and login by default. Recorded on a
 * binding at creation time so a later environment change (different HOME)
 * can still point agy back at the old data directory for recovery.
 */
export function agyStateSnapshot(env = process.env) {
  const home = typeof env?.HOME === 'string' && env.HOME ? env.HOME : homedir()
  const xdgDataHome = typeof env?.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME ? env.XDG_DATA_HOME : undefined
  const xdgConfigHome = typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : undefined
  return {
    home,
    stateDir: join(home, '.gemini', 'antigravity-cli'),
    ...(xdgDataHome ? { xdgDataHome } : {}),
    ...(xdgConfigHome ? { xdgConfigHome } : {}),
  }
}

export function currentAgyHome(env = process.env) {
  return agyStateSnapshot(env).home
}

export function recordedAgyStateFields(env = process.env) {
  const snap = agyStateSnapshot(env)
  return {
    agyHome: snap.home,
    ...(snap.xdgDataHome ? { agyXdgDataHome: snap.xdgDataHome } : {}),
    ...(snap.xdgConfigHome ? { agyXdgConfigHome: snap.xdgConfigHome } : {}),
  }
}

export function buildRecordedStateEnvOverrides(binding) {
  if (!binding?.agyHome) return undefined
  return {
    HOME: binding.agyHome,
    ...(binding.agyXdgDataHome ? { XDG_DATA_HOME: binding.agyXdgDataHome } : {}),
    ...(binding.agyXdgConfigHome ? { XDG_CONFIG_HOME: binding.agyXdgConfigHome } : {}),
  }
}

export function hasRecordedStateChanged(binding, env = process.env) {
  if (!binding?.agyHome) return false
  const current = agyStateSnapshot(env)
  if (binding.agyHome !== current.home) return true
  if (binding.agyXdgDataHome && binding.agyXdgDataHome !== current.xdgDataHome) return true
  if (binding.agyXdgConfigHome && binding.agyXdgConfigHome !== current.xdgConfigHome) return true
  return false
}
