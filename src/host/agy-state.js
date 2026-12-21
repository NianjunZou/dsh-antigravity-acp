import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Where agy keeps its conversations and login by default. Recorded on a
 * binding at creation time so a later environment change (different HOME)
 * can still point agy back at the old data directory for recovery.
 */
export function agyStateSnapshot(env = process.env) {
  const home = typeof env?.HOME === 'string' && env.HOME ? env.HOME : homedir()
  return { home, stateDir: join(home, '.gemini', 'antigravity-cli') }
}

export function currentAgyHome(env = process.env) {
  return agyStateSnapshot(env).home
}
