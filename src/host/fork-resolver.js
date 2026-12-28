import { forkPrefixMatches, forkPromptCursor, inheritedForkCount } from './fork-source.js'

async function readSessionEvents(session, toSeqExclusive) {
  try {
    if (typeof session?.readEvents === 'function') {
      const events = toSeqExclusive === undefined
        ? await session.readEvents()
        : await session.readEvents(0, toSeqExclusive)
      if (Array.isArray(events)) return events
    }
  } catch {
    // A fork whose history cannot be read is left to the normal new-session gate.
  }
  return []
}

/**
 * agy 1.6.1 advertises session/fork but no history cursor (cursor_update is
 * never sent, and session/fork has no cursorId support we can rely on).
 * Forking therefore copies the whole parent agy session. Only accept a DSH
 * fork that cuts at the latest conversation state of the parent; an earlier
 * cut would silently give the child a different context than DSH shows.
 */
export async function forkCutsAtLatestBoundary({ ctx, parentSessionId, inheritedCount }) {
  const hasLaterTurn = events => {
    for (const event of events) {
      const type = event?.type
      if (type === 'user/message' || type === 'assistant/message') return true
    }
    return false
  }
  const liveSession = ctx.agents.get?.(parentSessionId)?.session
  if (typeof liveSession?.readEvents === 'function') {
    try {
      const tail = await liveSession.readEvents(inheritedCount)
      if (Array.isArray(tail)) return !hasLaterTurn(tail)
    } catch {
      return false
    }
  }
  const query = ctx.get?.('sessionQuery')
  if (!query) return true
  if (typeof query.readEvent === 'function') {
    try {
      const window = await query.readEvent({
        sessionId: parentSessionId,
        seq: inheritedCount,
        before: 0,
        after: 64,
      })
      const windowEvents = Array.isArray(window?.events) && window.events.length > 0
        ? window.events.filter(event => event && (event.seq === undefined || event.seq >= inheritedCount))
        : (window?.target ? [window.target] : [])
      if (windowEvents.length > 0) {
        if (hasLaterTurn(windowEvents)) return false
        if (windowEvents.length < 64) return true
      }
    } catch (error) {
      const msg = String(error?.message ?? '')
      if (/out of range|not found|beyond|no event/i.test(msg)) return true
      // Fall through to readSession only when available; otherwise fail-closed.
      if (typeof query.readSession !== 'function') return false
    }
  }
  if (typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(parentSessionId)
      if (!Array.isArray(snapshot?.events)) return false
      return !hasLaterTurn(snapshot.events.slice(inheritedCount))
    } catch {
      return false
    }
  }
  return true
}

/**
 * Resolve the agy parent binding for a DSH fork child. Ordinary DSH forks
 * do not carry parentSession, so the inherited prefix is matched against the
 * bound ACP sessions by the last inherited event(s). Side conversations do
 * carry parentSession and use it directly.
 */
export async function resolveForkSource({ ctx, store, agent, sessionId, isPromptMessage }) {
  const session = agent?.session
  const inheritedCount = inheritedForkCount(session)
  if (inheritedCount === undefined) return undefined
  const events = await readSessionEvents(session, inheritedCount)
  if (events.length < inheritedCount) return undefined
  const inherited = events.slice(0, inheritedCount)
  const cursor = forkPromptCursor(inherited, isPromptMessage)
  const parentSessionId = typeof session.header?.parentSession === 'string' ? session.header.parentSession : undefined
  const candidates = []
  if (parentSessionId) {
    const binding = await store.get(parentSessionId)
    if (binding?.agySessionId) candidates.push([parentSessionId, binding])
  } else {
    const entries = typeof store.listBindings === 'function' ? store.listBindings() : []
    for (const [candidateId, binding] of entries) {
      if (candidateId === sessionId || !binding?.agySessionId) continue
      // A worktree fork legitimately starts the child in a different cwd
      // than the parent binding; the inherited prefix is the identity check.
      candidates.push([candidateId, binding])
    }
  }
  if (!candidates.length) return undefined
  const query = ctx.get?.('sessionQuery')
  const matchedCandidates = []
  for (const [candidateId, binding] of candidates) {
    if (parentSessionId) {
      const latest = await forkCutsAtLatestBoundary({ ctx, parentSessionId: candidateId, inheritedCount })
      return { parentSessionId: candidateId, binding, ...cursor, ...(latest ? {} : { forkPointUnsupported: true }) }
    }
    let matched = false
    try {
      if (query?.readEvent) {
        const window = await query.readEvent({
          sessionId: candidateId,
          seq: inheritedCount - 1,
          before: inheritedCount > 1 ? 1 : 0,
          after: 0,
        })
        matched = forkPrefixMatches(inherited, window.events?.length ? window.events : [window.target], inheritedCount)
      } else {
        const liveSession = ctx.agents.get?.(candidateId)?.session
        const candidateEvents = typeof liveSession?.readEvents === 'function'
          ? await liveSession.readEvents(0, inheritedCount)
          : []
        matched = forkPrefixMatches(inherited, candidateEvents, inheritedCount)
      }
    } catch {
      matched = false
    }
    if (matched) {
      const latest = await forkCutsAtLatestBoundary({ ctx, parentSessionId: candidateId, inheritedCount })
      matchedCandidates.push({
        parentSessionId: candidateId,
        binding,
        latest,
        exactCount: binding.forwardedUserCount === cursor.promptCount,
      })
    }
  }
  if (!matchedCandidates.length) return undefined
  matchedCandidates.sort((a, b) => {
    if (a.latest !== b.latest) return a.latest ? -1 : 1
    if (a.exactCount !== b.exactCount) return a.exactCount ? -1 : 1
    const aRoot = !a.binding.forkedFrom
    const bRoot = !b.binding.forkedFrom
    if (aRoot !== bRoot) return aRoot ? -1 : 1
    return (a.binding.updatedAt ?? Number.MAX_SAFE_INTEGER) - (b.binding.updatedAt ?? Number.MAX_SAFE_INTEGER)
  })
  const best = matchedCandidates[0]
  return {
    parentSessionId: best.parentSessionId,
    binding: best.binding,
    ...cursor,
    ...(best.latest ? {} : { forkPointUnsupported: true }),
  }
}
