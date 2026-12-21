import { createHash } from 'node:crypto'

/**
 * A DSH fork child has a seeded prefix of inherited events. Only those
 * sessions can be mapped onto an agy `session/fork`; a normal fresh session
 * has no inherited prefix.
 *
 * @param {object | undefined} session
 * @returns {number | undefined} inherited event count when this is a seeded fork
 */
export function inheritedForkCount(session) {
  if (session?.header?.isSeeded !== true) return undefined
  const count = Number(session.inheritedEventCount ?? 0)
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  return count
}

/**
 * Count the prompts inside the inherited prefix and remember the last prompt
 * id. The child binding starts from this cursor so the first new prompt is the
 * only one forwarded to the forked agy session.
 *
 * @param {readonly object[]} events inherited events only
 * @param {(message: object) => boolean} isPromptMessage
 * @returns {{ promptCount: number, lastPromptId?: string }}
 */
export function forkPromptCursor(events, isPromptMessage) {
  let promptCount = 0
  let lastPromptId
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message') continue
    const message = event.data
    if (!isPromptMessage(message)) continue
    promptCount += 1
    if (typeof message?.id === 'string' && message.id) lastPromptId = message.id
  }
  return {
    promptCount,
    ...(lastPromptId === undefined ? {} : { lastPromptId }),
  }
}

/** Stable digest of one session event, ignoring any non-data bookkeeping. */
export function forkEventDigest(event) {
  if (!event || typeof event !== 'object') return undefined
  return createHash('sha256')
    .update(JSON.stringify({ type: event.type, time: event.time, data: event.data }))
    .digest('hex')
}

/**
 * Compare the last one or two inherited events with a candidate parent's
 * events at the same seq. `candidateEvents` may contain only the target event.
 */
export function forkPrefixMatches(childInheritedEvents, candidateEvents, inheritedCount) {
  const child = Array.isArray(childInheritedEvents) ? childInheritedEvents : []
  const candidate = Array.isArray(candidateEvents) ? candidateEvents : []
  if (inheritedCount <= 0 || child.length < inheritedCount) return false
  const target = candidate.find(event => event?.seq === inheritedCount - 1) ?? candidate.at(-1)
  if (!target || forkEventDigest(target) !== forkEventDigest(child[inheritedCount - 1])) return false
  if (inheritedCount < 2) return true
  const previous = candidate.find(event => event?.seq === inheritedCount - 2)
  if (!previous) return true
  return forkEventDigest(previous) === forkEventDigest(child[inheritedCount - 2])
}
