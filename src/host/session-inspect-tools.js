import { BRIDGE_CALL_EVENT, PERMISSION_EVENT, PLAN_EVENT } from './acp-snapshots.js'
import { AntigravityError } from './errors.js'
import { clipUtf8 } from './redact.js'
import { TOOL_ACTIVITY_EVENT, TOOL_DETAIL_EVENT } from './tool-activity.js'

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 50
const DEFAULT_TRACE_LIMIT = 50
const MAX_TRACE_LIMIT = 100
const MAX_READ_CALL_IDS = 10
const MAX_TOOL_OUTPUT_CHARS = 48 * 1024
const TURN_USAGE_EVENT = 'plugin:antigravity-acp/turn-usage'

function clampInt(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < min) return min
  if (n > max) return max
  return n
}

function normalizeQuery(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function callerOf(exec) {
  const agent = exec?.agent
  if (!agent?.session?.id) {
    throw new AntigravityError(
      'ACP_INSPECT_MISSING_AGENT',
      'Antigravity session inspection tools require an active agent caller.',
    )
  }
  return {
    id: agent.session.id,
    cwd: agent.session.header?.cwd,
  }
}

function getLiveSessionHeaderAndEvents(ctx, sessionId) {
  const sessions = ctx?.get?.('sessions')
  const live = sessions?.get?.(sessionId)
  if (!live || typeof live.snapshotEvents !== 'function') return undefined
  return {
    session: live.header ?? { id: sessionId },
    inheritedEventCount: typeof live.inheritedEventCount === 'number' ? live.inheritedEventCount : 0,
    events: live.snapshotEvents(),
    source: 'live',
  }
}

export async function readSessionSnapshot(ctx, sessionId, signal) {
  const sessionQuery = ctx?.get?.('sessionQuery')
  if (sessionQuery && typeof sessionQuery.readSession === 'function') {
    try {
      const snap = await sessionQuery.readSession(sessionId, signal)
      if (snap && Array.isArray(snap.events)) {
        return {
          session: snap.session ?? { id: sessionId },
          inheritedEventCount: typeof snap.inheritedEventCount === 'number' ? snap.inheritedEventCount : 0,
          events: snap.events,
          source: 'sessionQuery',
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error
      // Fall through to live store snapshot if sessionQuery does not observe an unpublished session yet.
    }
  }
  return getLiveSessionHeaderAndEvents(ctx, sessionId)
}

function assertAuthorizedSession({ caller, targetSessionId, snapshot, binding }) {
  if (targetSessionId === caller.id) return
  if (typeof caller.cwd !== 'string' || !caller.cwd) {
    throw new AntigravityError(
      'ACP_INSPECT_UNAUTHORIZED',
      'Cross-session Antigravity inspection is unavailable because the caller session has no workspace.',
    )
  }
  const targetCwd = snapshot?.session?.cwd ?? binding?.cwd
  if (!targetCwd || targetCwd !== caller.cwd) {
    throw new AntigravityError(
      'ACP_INSPECT_UNAUTHORIZED',
      `Target session "${targetSessionId}" is outside the caller workspace or does not exist.`,
    )
  }
}

function previewJsonOrText(value, maxBytes = 240) {
  if (value === undefined) return ''
  if (typeof value === 'string') return clipUtf8(value.replace(/\s+/g, ' ').trim(), maxBytes)
  try {
    return clipUtf8(JSON.stringify(value), maxBytes)
  } catch {
    return ''
  }
}

/**
 * Fold a session's raw log + binding/status state into a unified chronological trace
 * covering ACP turns, tool calls (`tool-detail` upgraded over `tool-activity`),
 * DSH bridge calls (`dsh_tools` / `dsh_subagents`), plans, permissions, and usage.
 */
export function buildAntigravitySessionTrace({
  sessionId,
  snapshot,
  binding,
  statusSnapshot,
  permissionAudit,
} = {}) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  const inheritedEventCount = typeof snapshot?.inheritedEventCount === 'number' ? snapshot.inheritedEventCount : 0

  const toolsById = new Map()
  const toolOrder = []
  const bridgeCalls = []
  const plans = []
  const permissions = []
  const turns = []
  let activeTurn = null
  let turnIndex = 0
  let lastUsage = null

  const ensureTool = (toolCallId, seq, currentTurnIndex) => {
    let entry = toolsById.get(toolCallId)
    if (!entry) {
      entry = {
        toolCallId,
        turnIndex: currentTurnIndex,
        firstSeq: seq,
        lastSeq: seq,
        hasDetail: false,
      }
      toolsById.set(toolCallId, entry)
      toolOrder.push(entry)
    } else {
      entry.lastSeq = seq
    }
    return entry
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const seq = event.seq
    const data = event.data

    if (event.type === 'turn/start') {
      turnIndex += 1
      activeTurn = {
        turnIndex,
        startSeq: seq,
        startedAt: event.time,
        endSeq: null,
        endedAt: null,
        reason: null,
        errorMessage: null,
      }
      turns.push(activeTurn)
      continue
    }

    if (event.type === 'turn/end') {
      const reasonKind = data?.reason?.kind ?? null
      const errorMessage = reasonKind === 'error' ? (data?.reason?.error?.message ?? null) : null
      if (activeTurn) {
        activeTurn.endSeq = seq
        activeTurn.endedAt = event.time
        activeTurn.reason = reasonKind
        if (errorMessage) activeTurn.errorMessage = errorMessage
      }
      continue
    }

    if (event.type === TOOL_ACTIVITY_EVENT && data && typeof data.toolCallId === 'string') {
      const entry = ensureTool(data.toolCallId, seq, turnIndex)
      entry.activitySeq = seq
      for (const field of [
        'name', 'kind', 'title', 'status', 'contentIndex',
        'inputSummary', 'outputSummary', 'exitCode', 'error',
        'startedAt', 'updatedAt', 'durationMs', 'ended',
      ]) {
        if (data[field] !== undefined) entry[field] = data[field]
      }
      if (!entry.hasDetail) {
        if (data.content !== undefined) entry.content = data.content
        if (data.locations !== undefined) entry.locations = data.locations
      }
      continue
    }

    if (event.type === TOOL_DETAIL_EVENT && data && typeof data.toolCallId === 'string') {
      const entry = ensureTool(data.toolCallId, seq, turnIndex)
      entry.detailSeq = seq
      entry.hasDetail = true
      for (const field of [
        'name', 'kind', 'title', 'status', 'contentIndex',
        'inputSummary', 'outputSummary', 'rawInput', 'rawOutput',
        'content', 'locations', 'exitCode', 'error',
        'startedAt', 'updatedAt', 'durationMs', 'ended',
      ]) {
        if (data[field] !== undefined) entry[field] = data[field]
      }
      continue
    }

    if (event.type === BRIDGE_CALL_EVENT && data && typeof data.toolName === 'string') {
      bridgeCalls.push({
        seq,
        turnIndex,
        time: event.time,
        server: data.server ?? 'dsh_tools',
        callId: data.callId ?? null,
        toolName: data.toolName,
        status: data.status ?? (data.isError ? 'failed' : 'completed'),
        isError: data.isError === true,
        durationMs: data.durationMs ?? null,
        arguments: data.arguments,
        resultText: data.resultText,
        error: data.error,
      })
      continue
    }

    if (event.type === PLAN_EVENT && data) {
      plans.push({
        seq,
        turnIndex,
        time: event.time,
        ...data,
      })
      continue
    }

    if (event.type === PERMISSION_EVENT && data) {
      permissions.push({
        seq,
        turnIndex,
        time: event.time,
        ...data,
      })
      continue
    }

    if (event.type === TURN_USAGE_EVENT && data) {
      lastUsage = {
        seq,
        turnIndex,
        time: event.time,
        ...data,
      }
    }
  }

  return {
    sessionId,
    source: snapshot?.source ?? (binding ? 'binding-only' : 'none'),
    cwd: snapshot?.session?.cwd ?? binding?.cwd ?? null,
    inheritedEventCount,
    totalEvents: events.length,
    binding: binding ? {
      agySessionId: binding.agySessionId ?? null,
      lastAgyModel: binding.lastAgyModel ?? null,
      lastReasoningEffort: binding.lastReasoningEffort ?? null,
      sandbox: binding.sandbox === true,
      forwardedUserCount: binding.forwardedUserCount ?? 0,
      lastSummary: binding.lastSummary ?? null,
      updatedAt: binding.updatedAt ?? null,
    } : null,
    runtime: statusSnapshot ? {
      phase: statusSnapshot.phase ?? 'idle',
      lastErrorCode: statusSnapshot.lastErrorCode ?? null,
      contextUsed: statusSnapshot.contextUsed ?? null,
      contextSize: statusSnapshot.contextSize ?? null,
      agyMode: statusSnapshot.agyMode ?? null,
      permissionBypassed: statusSnapshot.permissionBypassed === true,
      permissionAudit: permissionAudit ?? null,
    } : (permissionAudit ? { permissionAudit } : null),
    turns,
    toolCalls: toolOrder,
    bridgeCalls,
    plans,
    permissions,
    lastUsage,
  }
}

function summarizeTraceTool(entry) {
  const inputPreview = entry.inputSummary || previewJsonOrText(entry.rawInput, 220)
  const outputPreview = entry.error || entry.outputSummary || previewJsonOrText(entry.rawOutput, 220)
  return {
    toolCallId: entry.toolCallId,
    turnIndex: entry.turnIndex,
    seq: entry.detailSeq ?? entry.activitySeq ?? entry.lastSeq,
    name: entry.name ?? null,
    kind: entry.kind ?? null,
    title: entry.title ?? null,
    status: entry.status ?? null,
    ended: entry.ended === true,
    exitCode: Number.isSafeInteger(entry.exitCode) ? entry.exitCode : null,
    durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : null,
    locations: Array.isArray(entry.locations) ? entry.locations.map(l => (l.line !== undefined ? `${l.path}:${l.line}` : l.path)) : [],
    inputPreview: inputPreview || null,
    outputPreview: outputPreview || null,
    hasDetail: entry.hasDetail === true,
  }
}

function matchesToolFilter(entry, { toolName, status, kind, query }) {
  if (toolName && String(entry.name ?? '').toLowerCase() !== toolName) return false
  if (kind && String(entry.kind ?? '').toLowerCase() !== kind) return false
  if (status && status !== 'all') {
    const s = String(entry.status ?? '').toLowerCase()
    if (status === 'ended') {
      if (entry.ended !== true) return false
    } else if (status === 'running') {
      if (s !== 'in_progress' && s !== 'pending') return false
    } else if (s !== status) {
      return false
    }
  }
  if (query) {
    const haystack = [
      entry.toolCallId,
      entry.name,
      entry.kind,
      entry.title,
      entry.inputSummary,
      entry.outputSummary,
      entry.error,
      previewJsonOrText(entry.rawInput, 1024),
      previewJsonOrText(entry.rawOutput, 1024),
      JSON.stringify(entry.locations ?? ''),
    ].filter(Boolean).join('\n').toLowerCase()
    if (!haystack.includes(query)) return false
  }
  return true
}

function matchesBridgeFilter(entry, { toolName, status, query }) {
  if (toolName && String(entry.toolName ?? '').toLowerCase() !== toolName) return false
  if (status && status !== 'all') {
    const s = String(entry.status ?? '').toLowerCase()
    if (status === 'failed' && s !== 'failed') return false
    if (status === 'completed' && s !== 'completed') return false
  }
  if (query) {
    const haystack = [
      entry.server,
      entry.callId,
      entry.toolName,
      entry.error,
      entry.resultText,
      previewJsonOrText(entry.arguments, 1024),
    ].filter(Boolean).join('\n').toLowerCase()
    if (!haystack.includes(query)) return false
  }
  return true
}

function boundedJsonReply(payload) {
  const text = JSON.stringify(payload, null, 2)
  return text.length > MAX_TOOL_OUTPUT_CHARS ? clipUtf8(text, MAX_TOOL_OUTPUT_CHARS) : text
}

const STRING_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? '') }],
}

/**
 * Create read-only, workspace-authorized DSH tools allowing any DSH session to
 * discover and inspect Antigravity ACP sessions, tool arguments/outputs/diffs,
 * and DSH bridge calls without modifying DSH core packages.
 */
export function createAntigravityInspectToolDefinitions({ ctx, store, adapter, statusService } = {}) {
  async function loadTitles(sessionIds, signal) {
    const titles = new Map()
    const sessionQuery = ctx?.get?.('sessionQuery')
    if (sessionQuery && typeof sessionQuery.getTitles === 'function' && sessionIds.length > 0) {
      try {
        const res = await sessionQuery.getTitles(sessionIds, signal)
        if (res instanceof Map) return res
      } catch {
        // Titles are optional UI enrichment; ignore query failures.
      }
    }
    const sessions = ctx?.get?.('sessions')
    for (const id of sessionIds) {
      const title = ctx?.get?.('sessionTitle')?.get?.(sessions?.get?.(id))?.title
      if (title) titles.set(id, title)
    }
    return titles
  }

  const listTool = {
    name: 'antigravity_session_list',
    description: 'List Antigravity ACP sessions in the current workspace (cwd) so another DSH session can discover their sessionId, agySessionId, model, status, error code, and summary before reading detailed tool traces.',
    environment: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Optional case-insensitive filter matching sessionId, agySessionId, model, summary, or errorCode.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum sessions to return (1-50, default 20).',
        },
      },
    },
    output: STRING_OUTPUT,
    async execute(args = {}, exec) {
      const caller = callerOf(exec)
      if (typeof caller.cwd !== 'string' || !caller.cwd) {
        throw new AntigravityError(
          'ACP_INSPECT_UNAUTHORIZED',
          'Workspace listing is unavailable because the caller session has no cwd.',
        )
      }
      const query = normalizeQuery(args?.query)
      const limit = clampInt(args?.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT)
      const entries = typeof store?.listBindings === 'function' ? store.listBindings() : []
      const liveSessions = adapter?.sessions
      const byId = new Map()

      for (const [sessionId, binding] of entries) {
        if (binding?.cwd !== caller.cwd) continue
        byId.set(sessionId, { sessionId, binding })
      }
      if (liveSessions instanceof Map) {
        for (const [sessionId, live] of liveSessions) {
          if (live?.cwd !== caller.cwd || byId.has(sessionId)) continue
          byId.set(sessionId, {
            sessionId,
            binding: {
              agySessionId: live.sessionId ?? null,
              cwd: live.cwd,
              lastAgyModel: live.currentModel ?? null,
              sandbox: Boolean(live.config?.sandbox),
              updatedAt: live.lastActivityAt || null,
            },
          })
        }
      }

      const items = [...byId.values()].map(({ sessionId, binding }) => {
        const status = statusService?.getSnapshot?.(sessionId)
        return {
          sessionId,
          isSelf: sessionId === caller.id,
          agySessionId: binding?.agySessionId ?? null,
          cwd: binding?.cwd ?? null,
          model: binding?.lastAgyModel ?? null,
          reasoningEffort: binding?.lastReasoningEffort ?? null,
          sandbox: typeof adapter?.effectiveSandbox === 'function'
            ? Boolean(adapter.effectiveSandbox(sessionId))
            : binding?.sandbox === true,
          forwardedUserCount: binding?.forwardedUserCount ?? 0,
          hasLiveProcess: Boolean(liveSessions?.has?.(sessionId)),
          phase: status?.phase ?? 'idle',
          lastErrorCode: status?.lastErrorCode ?? null,
          updatedAt: binding?.updatedAt ?? null,
          lastSummary: binding?.lastSummary ?? null,
        }
      })

      items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      const filtered = query
        ? items.filter(item => [
            item.sessionId,
            item.agySessionId,
            item.model,
            item.lastErrorCode,
            item.lastSummary,
          ].filter(Boolean).join('\n').toLowerCase().includes(query))
        : items

      const sliced = filtered.slice(0, limit)
      const titles = await loadTitles(sliced.map(item => item.sessionId), exec?.signal)
      return boundedJsonReply({
        workspace: caller.cwd,
        total: filtered.length,
        returned: sliced.length,
        sessions: sliced.map(item => ({
          ...item,
          title: titles.get(item.sessionId) ?? null,
        })),
      })
    },
  }

  const traceTool = {
    name: 'antigravity_session_trace',
    description: 'Inspect an Antigravity ACP session timeline (turns, model, permissions, plans, DSH bridge calls, and ACP tool calls with compact previews). Native session_search ignores plugin:* events, so always use this tool + antigravity_tool_call_read when analyzing an Antigravity ACP session.',
    environment: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: {
          type: 'string',
          description: 'Target DSH session ID in the same workspace. Omit to inspect the current session.',
        },
        tool_name: {
          type: 'string',
          description: 'Optional case-insensitive exact tool name filter (e.g. "run_command", "edit_file", "timeline_tasks").',
        },
        status: {
          type: 'string',
          enum: ['all', 'failed', 'completed', 'running', 'cancelled', 'ended'],
          description: 'Filter tool calls by status (default "all").',
        },
        kind: {
          type: 'string',
          description: 'Optional ACP tool kind filter (e.g. "read", "edit", "execute", "search", "fetch").',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter matching tool name, path, args, output, or error.',
        },
        include_plans: {
          type: 'boolean',
          description: 'Include Antigravity ACP plan snapshots (default true).',
        },
        include_permissions: {
          type: 'boolean',
          description: 'Include Antigravity permission audit events (default true).',
        },
        include_bridge_calls: {
          type: 'boolean',
          description: 'Include host DSH bridge calls (`dsh_tools` / `dsh_subagents`, default true).',
        },
        offset: {
          type: 'integer',
          description: 'Pagination offset into matching tool calls (default 0).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum tool calls to return (1-100, default 50).',
        },
      },
    },
    output: STRING_OUTPUT,
    async execute(args = {}, exec) {
      const caller = callerOf(exec)
      const targetSessionId = typeof args?.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : caller.id
      const binding = store?.get?.(targetSessionId) ?? store?.snapshotBinding?.(targetSessionId)
      const snapshot = await readSessionSnapshot(ctx, targetSessionId, exec?.signal)
      if (!snapshot && !binding) {
        throw new AntigravityError(
          'ACP_INSPECT_NOT_FOUND',
          `No DSH session or Antigravity binding found for "${targetSessionId}".`,
        )
      }
      assertAuthorizedSession({ caller, targetSessionId, snapshot, binding })

      const trace = buildAntigravitySessionTrace({
        sessionId: targetSessionId,
        snapshot,
        binding,
        statusSnapshot: statusService?.getSnapshot?.(targetSessionId),
        permissionAudit: adapter?.getPermissionAudit?.(targetSessionId) ?? null,
      })

      const filter = {
        toolName: normalizeQuery(args?.tool_name),
        status: normalizeQuery(args?.status) || 'all',
        kind: normalizeQuery(args?.kind),
        query: normalizeQuery(args?.query),
      }
      const offset = clampInt(args?.offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const limit = clampInt(args?.limit, DEFAULT_TRACE_LIMIT, 1, MAX_TRACE_LIMIT)

      const matchingTools = trace.toolCalls.filter(entry => matchesToolFilter(entry, filter))
      const pagedTools = matchingTools.slice(offset, offset + limit).map(summarizeTraceTool)
      const includeBridgeCalls = args?.include_bridge_calls !== false
      const matchingBridges = includeBridgeCalls
        ? trace.bridgeCalls.filter(entry => matchesBridgeFilter(entry, filter))
        : []

      return boundedJsonReply({
        sessionId: trace.sessionId,
        source: trace.source,
        cwd: trace.cwd,
        inheritedEventCount: trace.inheritedEventCount,
        totalEvents: trace.totalEvents,
        binding: trace.binding,
        runtime: trace.runtime,
        turns: trace.turns,
        lastUsage: trace.lastUsage,
        toolCallsTotal: trace.toolCalls.length,
        toolCallsMatched: matchingTools.length,
        offset,
        limit,
        toolCalls: pagedTools,
        ...(includeBridgeCalls ? { bridgeCalls: matchingBridges.slice(0, limit) } : {}),
        ...(args?.include_plans !== false ? { plans: trace.plans.slice(-10) } : {}),
        ...(args?.include_permissions !== false ? { permissions: trace.permissions.slice(-50) } : {}),
      })
    },
  }

  const readTool = {
    name: 'antigravity_tool_call_read',
    description: 'Read the full persisted arguments (`rawInput`), outputs (`rawOutput`), diffs/content, locations, and DSH bridge audit payload for specific Antigravity ACP tool call IDs or sequence numbers.',
    environment: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: {
          type: 'string',
          description: 'Target DSH session ID in the same workspace. Omit to inspect the current session.',
        },
        tool_call_id: {
          type: 'string',
          description: 'Single ACP toolCallId or DSH bridge callId to read.',
        },
        call_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple ACP toolCallIds or bridge callIds to read in one request (max 10).',
        },
        seq: {
          type: 'integer',
          description: 'Optional session event sequence number (matching a tool-activity, tool-detail, or bridge-call event).',
        },
      },
    },
    output: STRING_OUTPUT,
    async execute(args = {}, exec) {
      const caller = callerOf(exec)
      const targetSessionId = typeof args?.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : caller.id
      const binding = store?.get?.(targetSessionId) ?? store?.snapshotBinding?.(targetSessionId)
      const snapshot = await readSessionSnapshot(ctx, targetSessionId, exec?.signal)
      if (!snapshot && !binding) {
        throw new AntigravityError(
          'ACP_INSPECT_NOT_FOUND',
          `No DSH session or Antigravity binding found for "${targetSessionId}".`,
        )
      }
      assertAuthorizedSession({ caller, targetSessionId, snapshot, binding })

      const requestedIds = []
      if (typeof args?.tool_call_id === 'string' && args.tool_call_id.trim()) {
        requestedIds.push(args.tool_call_id.trim())
      }
      if (Array.isArray(args?.call_ids)) {
        for (const id of args.call_ids) {
          if (typeof id === 'string' && id.trim() && !requestedIds.includes(id.trim())) {
            requestedIds.push(id.trim())
          }
          if (requestedIds.length >= MAX_READ_CALL_IDS) break
        }
      }
      const seq = Number.isSafeInteger(args?.seq) && args.seq >= 0 ? args.seq : undefined
      if (requestedIds.length === 0 && seq === undefined) {
        throw new AntigravityError(
          'ACP_INSPECT_BAD_ARGS',
          'Provide tool_call_id, call_ids, or seq.',
        )
      }

      const trace = buildAntigravitySessionTrace({
        sessionId: targetSessionId,
        snapshot,
        binding,
        statusSnapshot: statusService?.getSnapshot?.(targetSessionId),
        permissionAudit: adapter?.getPermissionAudit?.(targetSessionId) ?? null,
      })
      const idSet = new Set(requestedIds)
      const matchedTools = trace.toolCalls.filter(entry => (
        idSet.has(entry.toolCallId)
        || (seq !== undefined && (entry.detailSeq === seq || entry.activitySeq === seq || entry.firstSeq === seq || entry.lastSeq === seq))
      ))
      const matchedBridgeCalls = trace.bridgeCalls.filter(entry => (
        (entry.callId && idSet.has(entry.callId))
        || (seq !== undefined && entry.seq === seq)
      ))

      return boundedJsonReply({
        sessionId: trace.sessionId,
        source: trace.source,
        matchedTools,
        matchedBridgeCalls,
      })
    },
  }

  return [listTool, traceTool, readTool]
}
