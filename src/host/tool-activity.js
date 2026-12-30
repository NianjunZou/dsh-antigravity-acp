import { isInteractionPlaceholder, isSubagentSessionToolName, summarizeOrchestratorToolInput } from './process-updates.js'
import { boundJsonValue, clipUtf8 as clipUtf8Redacted, redactSecrets } from './redact.js'

/**
 * Persisted artifacts of the read-only Antigravity tool activity & detail views.
 *
 * They are plugin records (`ignorable: true`) emitted solely through the
 * `@deepseek-ai/dsh-session-store` plugin-record writer in `adapter.js`. They stay log-only
 * and never enter `deriveMessages()` or the model surface.
 */
export const TOOL_ACTIVITY_EVENT = 'plugin:antigravity-acp/tool-activity'
export const TOOL_ACTIVITY_VERSION = 1
export const TOOL_DETAIL_EVENT = 'plugin:antigravity-acp/tool-detail'
export const TOOL_DETAIL_VERSION = 1

const MAX_NAME_CHARS = 120
const MAX_TITLE_CHARS = 200
const MAX_KIND_CHARS = 40
const MAX_SUMMARY_CHARS = 200
const MAX_TEXT_BYTES = 1024
const MAX_CONTENT_BYTES = 2048
const MAX_CONTENT_ITEMS = 8
const MAX_LOCATIONS = 5
const MAX_PATH_CHARS = 300
const MAX_EVENT_BYTES = 4096
const MAX_DIFF_TEXT_BYTES = 512
const MAX_HANDOFF_SUMMARY_CHARS = 160
const MAX_HANDOFF_PREVIEW_BYTES = 1600
const MAX_HANDOFF_REASON_BYTES = 400

const DETAIL_TEXT_BYTES = 4096
const DETAIL_CONTENT_BYTES = 12 * 1024
const DETAIL_CONTENT_ITEMS = 12
const DETAIL_LOCATIONS = 20
const DETAIL_DIFF_TEXT_BYTES = 4096
const DETAIL_INPUT_BYTES = 8 * 1024
const DETAIL_OUTPUT_BYTES = 12 * 1024
const DETAIL_EVENT_BYTES = 32 * 1024

const INPUT_KEYS = [
  'toolSummary',
  'command', 'CommandLine', 'cmd',
  'path', 'Path', 'file_path', 'filePath', 'file',
  'target', 'pattern', 'query', 'url',
  'cwd', 'dir', 'directory',
]
const OUTPUT_KEYS = ['error', 'message', 'stderr', 'output', 'stdout', 'text', 'result', 'reply', 'summary', 'status']

function isTerminalStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function clipChars(value, max) {
  if (typeof value !== 'string') return ''
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function clipUtf8(value, maxBytes) {
  if (typeof value !== 'string') return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let out = value
  while (out.length > 0 && Buffer.byteLength(`${out}…`, 'utf8') > maxBytes) {
    out = out.slice(0, -1)
  }
  return `${out}…`
}

function singleLine(value, maxChars = MAX_SUMMARY_CHARS) {
  if (typeof value !== 'string') return ''
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return clipChars(collapsed, maxChars)
}

function bytesOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return Infinity
  }
}

function summarizeInput(rawInput, toolName) {
  const structured = summarizeOrchestratorToolInput(rawInput, toolName)
  if (structured) return structured
  if (typeof rawInput === 'string') return singleLine(rawInput) || undefined
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined
  for (const key of INPUT_KEYS) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim()) return singleLine(value) || undefined
  }
  return undefined
}

function extractSessionRefs(rawOutput, toolName) {
  if (!isSubagentSessionToolName(toolName) || !rawOutput) return []
  const ids = []
  if (typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    for (const candidate of [rawOutput.conversationId, rawOutput.sessionId, rawOutput.data?.conversationId, rawOutput.data?.sessionId]) {
      if (typeof candidate === 'string' && candidate.trim()) ids.push(clipChars(candidate.trim(), 120))
    }
  } else if (typeof rawOutput === 'string') {
    const match = /"(?:conversationId|sessionId)"\s*:\s*"([^"]{4,120})"/.exec(rawOutput)
    if (match?.[1]) ids.push(clipChars(match[1].trim(), 120))
  }
  return [...new Set(ids)]
}

function summarizeOutput(rawOutput) {
  if (typeof rawOutput === 'string') return singleLine(rawOutput) || undefined
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return undefined
  for (const key of OUTPUT_KEYS) {
    const value = rawOutput[key]
    if (typeof value === 'string' && value.trim()) return singleLine(value) || undefined
  }
  return undefined
}

function extractExitCode(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return undefined
  const candidate = rawOutput.exit_code ?? rawOutput.exitCode
  return Number.isSafeInteger(candidate) ? candidate : undefined
}

function extractErrorMessage(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return undefined
  for (const key of ['error', 'message', 'stderr']) {
    const value = rawOutput[key]
    if (typeof value === 'string' && value.trim()) return singleLine(value) || undefined
  }
  return undefined
}

function extractOrchestratorHandoff(rawInput, toolName, contextUsed) {
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (name !== 'exit_plan_mode' && name !== 'enter_plan_mode') return undefined
  const obj = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}
  const ctxField = Number.isSafeInteger(contextUsed) && contextUsed >= 0 ? { contextUsed } : {}
  if (name === 'exit_plan_mode') {
    const planText = typeof obj.plan === 'string' ? obj.plan.trim() : ''
    const firstLine = planText
      ? (planText.split(/\r?\n/).map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '')
      : ''
    return {
      direction: 'to-executor',
      ...(firstLine ? { summary: clipChars(redactSecrets(firstLine), MAX_HANDOFF_SUMMARY_CHARS) } : {}),
      ...(planText ? { planPreview: clipUtf8(redactSecrets(planText), MAX_HANDOFF_PREVIEW_BYTES), planChars: planText.length } : {}),
      ...ctxField,
    }
  }
  const reasonText = typeof obj.reason === 'string' ? obj.reason.trim() : ''
  return {
    direction: 'to-planner',
    ...(reasonText ? { reason: clipUtf8(redactSecrets(reasonText), MAX_HANDOFF_REASON_BYTES) } : {}),
    ...ctxField,
  }
}

function normalizeContent(
  content,
  {
    textBytes = MAX_TEXT_BYTES,
    diffTextBytes = MAX_DIFF_TEXT_BYTES,
    contentBytes = MAX_CONTENT_BYTES,
    maxItems = MAX_CONTENT_ITEMS,
    redact = false,
  } = {},
) {
  if (!Array.isArray(content)) return undefined
  const items = []
  const sanitize = text => (redact ? redactSecrets(text) : text)
  for (const item of content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    if (item.type === 'content') {
      const inner = item.content
      if (inner && typeof inner === 'object' && inner.type === 'text' && typeof inner.text === 'string') {
        items.push({ type: 'text', text: clipUtf8(sanitize(inner.text), textBytes) })
      } else if (inner && typeof inner === 'object' && typeof inner.type === 'string') {
        items.push({ type: 'content', contentType: clipChars(inner.type, MAX_KIND_CHARS) })
      } else {
        items.push({ type: 'content', contentType: 'unknown' })
      }
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      const diff = { type: 'diff', path: clipChars(item.path, MAX_PATH_CHARS) }
      if (typeof item.oldText === 'string' && item.oldText) diff.oldText = clipUtf8(sanitize(item.oldText), diffTextBytes)
      if (typeof item.newText === 'string' && item.newText) diff.newText = clipUtf8(sanitize(item.newText), diffTextBytes)
      items.push(diff)
    } else if (item.type === 'terminal' && typeof item.terminalId === 'string') {
      items.push({ type: 'terminal', terminalId: clipChars(item.terminalId, 120) })
    } else if (item.type === 'session' && typeof item.sessionId === 'string') {
      items.push({ type: 'session', sessionId: clipChars(item.sessionId, 120) })
    } else {
      items.push({ type: 'other', contentType: typeof item.type === 'string' ? clipChars(item.type, MAX_KIND_CHARS) : 'unknown' })
    }
    if (items.length >= maxItems) break
  }

  const limited = []
  let total = 0
  for (const item of items) {
    const itemBytes = bytesOf(item)
    if (total + itemBytes > contentBytes) break
    limited.push(item)
    total += itemBytes
  }
  return limited.length > 0 ? limited : undefined
}

function normalizeLocations(locations, maxLocations = MAX_LOCATIONS) {
  if (!Array.isArray(locations)) return undefined
  const out = []
  for (const location of locations) {
    if (!location || typeof location !== 'object') continue
    if (typeof location.path !== 'string' || !location.path.trim()) continue
    const entry = { path: clipChars(location.path.trim(), MAX_PATH_CHARS) }
    if (Number.isSafeInteger(location.line) && location.line >= 0) entry.line = location.line
    out.push(entry)
    if (out.length >= maxLocations) break
  }
  return out.length > 0 ? out : undefined
}

function firstText(content) {
  if (!Array.isArray(content)) return undefined
  for (const item of content) {
    if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      return singleLine(item.text)
    }
  }
  return undefined
}

/** Keep every snapshot bounded even when an adapter sends very large content. */
function boundSnapshot(snapshot) {
  if (bytesOf(snapshot) <= MAX_EVENT_BYTES) return snapshot
  const out = snapshot.orchestratorHandoff
    ? { ...snapshot, orchestratorHandoff: { ...snapshot.orchestratorHandoff } }
    : { ...snapshot }
  if (out.orchestratorHandoff?.planPreview && bytesOf(out) > MAX_EVENT_BYTES) {
    out.orchestratorHandoff.planPreview = clipUtf8(out.orchestratorHandoff.planPreview, 512)
  }
  if (out.orchestratorHandoff?.planPreview && bytesOf(out) > MAX_EVENT_BYTES) {
    delete out.orchestratorHandoff.planPreview
  }
  while (Array.isArray(out.content) && out.content.length > 0 && bytesOf(out) > MAX_EVENT_BYTES) {
    out.content = out.content.slice(0, -1)
  }
  if (out.content?.length === 0) delete out.content
  while (Array.isArray(out.locations) && out.locations.length > 0 && bytesOf(out) > MAX_EVENT_BYTES) {
    out.locations = out.locations.slice(0, -1)
  }
  if (out.locations?.length === 0) delete out.locations
  for (const key of ['title', 'inputSummary', 'outputSummary', 'error', 'name']) {
    if (bytesOf(out) <= MAX_EVENT_BYTES) break
    if (typeof out[key] === 'string') out[key] = clipChars(out[key], 80)
  }
  return out
}

/** Progressively bound rich detail snapshots so arguments & paths survive longest. */
function boundDetailSnapshot(snapshot) {
  if (bytesOf(snapshot) <= DETAIL_EVENT_BYTES) return snapshot
  const out = { ...snapshot }
  if (out.rawOutput !== undefined && bytesOf(out) > DETAIL_EVENT_BYTES) {
    out.rawOutput = boundJsonValue(out.rawOutput, 4096)
  }
  if (out.rawInput !== undefined && bytesOf(out) > DETAIL_EVENT_BYTES) {
    out.rawInput = boundJsonValue(out.rawInput, 4096)
  }
  while (Array.isArray(out.content) && out.content.length > 0 && bytesOf(out) > DETAIL_EVENT_BYTES) {
    out.content = out.content.slice(0, -1)
  }
  if (out.content?.length === 0) delete out.content
  if (out.rawOutput !== undefined && bytesOf(out) > DETAIL_EVENT_BYTES) delete out.rawOutput
  if (out.rawInput !== undefined && bytesOf(out) > DETAIL_EVENT_BYTES) delete out.rawInput
  while (Array.isArray(out.locations) && out.locations.length > 0 && bytesOf(out) > DETAIL_EVENT_BYTES) {
    out.locations = out.locations.slice(0, -1)
  }
  if (out.locations?.length === 0) delete out.locations
  for (const key of ['error', 'outputSummary', 'inputSummary', 'title', 'name']) {
    if (bytesOf(out) <= DETAIL_EVENT_BYTES) break
    if (typeof out[key] === 'string') out[key] = clipUtf8Redacted(out[key], 256)
  }
  return out
}

export class ToolActivityTracker {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now
    this.states = new Map()
    this.lastSignatures = new Map()
    this.detailStates = new Map()
    this.lastDetailSignatures = new Map()
    this.pendingDetails = []
  }

  /**
   * Consume one ACP session update. Returns a full display snapshot only when
   * the merge produces a visible change; duplicate/irrelevant updates return
   * undefined. Rich terminal payloads are queued for `drainDetails()`.
   */
  observe(update, { contentIndex, contextUsed } = {}) {
    if (!update || typeof update !== 'object') return undefined
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return undefined
    if (typeof update.toolCallId !== 'string' || !update.toolCallId) return undefined
    if (isInteractionPlaceholder(update)) return undefined

    const toolCallId = update.toolCallId
    const now = this.now()
    const prev = this.states.get(toolCallId)
    const state = { ...(prev ?? { toolCallId, startedAt: now }), toolCallId }
    const prevDetail = this.detailStates.get(toolCallId)
    const detailState = { ...(prevDetail ?? { toolCallId, startedAt: now }), toolCallId }

    if (state.contentIndex === undefined && Number.isSafeInteger(contentIndex) && contentIndex >= 0) {
      state.contentIndex = contentIndex
    }
    if (detailState.contentIndex === undefined && Number.isSafeInteger(contentIndex) && contentIndex >= 0) {
      detailState.contentIndex = contentIndex
    }

    if ('name' in update) {
      setString(state, 'name', update.name, MAX_NAME_CHARS)
      setString(detailState, 'name', update.name, MAX_NAME_CHARS)
    }
    if ('title' in update) {
      setString(state, 'title', update.title, MAX_TITLE_CHARS)
      setString(detailState, 'title', update.title, MAX_TITLE_CHARS)
    }
    if ('kind' in update) {
      setString(state, 'kind', update.kind, MAX_KIND_CHARS)
      setString(detailState, 'kind', update.kind, MAX_KIND_CHARS)
    }
    if ('status' in update) {
      setString(state, 'status', update.status, MAX_KIND_CHARS)
      setString(detailState, 'status', update.status, MAX_KIND_CHARS)
    }

    if ('content' in update) {
      const content = normalizeContent(update.content)
      if (content) state.content = content
      else delete state.content
      const detailContent = normalizeContent(update.content, {
        textBytes: DETAIL_TEXT_BYTES,
        diffTextBytes: DETAIL_DIFF_TEXT_BYTES,
        contentBytes: DETAIL_CONTENT_BYTES,
        maxItems: DETAIL_CONTENT_ITEMS,
        redact: true,
      })
      if (detailContent) detailState.content = detailContent
      else delete detailState.content
    }
    if ('locations' in update) {
      const locations = normalizeLocations(update.locations)
      if (locations) state.locations = locations
      else delete state.locations
      const detailLocations = normalizeLocations(update.locations, DETAIL_LOCATIONS)
      if (detailLocations) detailState.locations = detailLocations
      else delete detailState.locations
    }
    if ('rawInput' in update) {
      const inputSummary = summarizeInput(update.rawInput, state.name)
      if (inputSummary) {
        state.inputSummary = inputSummary
        detailState.inputSummary = redactSecrets(inputSummary)
      } else {
        delete state.inputSummary
        delete detailState.inputSummary
      }
      const handoff = extractOrchestratorHandoff(update.rawInput, state.name, contextUsed)
      if (handoff) {
        state.orchestratorHandoff = handoff
        detailState.orchestratorHandoff = handoff
      } else {
        delete state.orchestratorHandoff
        delete detailState.orchestratorHandoff
      }
      const boundedInput = update.rawInput === null ? undefined : boundJsonValue(update.rawInput, DETAIL_INPUT_BYTES)
      if (boundedInput !== undefined) detailState.rawInput = boundedInput
      else delete detailState.rawInput
    }
    if (!('rawInput' in update) && (state.name === 'exit_plan_mode' || state.name === 'enter_plan_mode') && !state.orchestratorHandoff) {
      const handoff = extractOrchestratorHandoff({}, state.name, contextUsed)
      if (handoff) {
        state.orchestratorHandoff = handoff
        detailState.orchestratorHandoff = handoff
      }
    }
    if ('rawOutput' in update) {
      const outputSummary = summarizeOutput(update.rawOutput)
      if (outputSummary) {
        state.outputSummary = outputSummary
        detailState.outputSummary = redactSecrets(outputSummary)
      } else {
        delete state.outputSummary
        delete detailState.outputSummary
      }
      const boundedOutput = update.rawOutput === null ? undefined : boundJsonValue(update.rawOutput, DETAIL_OUTPUT_BYTES)
      if (boundedOutput !== undefined) detailState.rawOutput = boundedOutput
      else delete detailState.rawOutput
      const exitCode = extractExitCode(update.rawOutput)
      if (exitCode !== undefined) {
        state.exitCode = exitCode
        detailState.exitCode = exitCode
      } else {
        delete state.exitCode
        delete detailState.exitCode
      }
      const errorMessage = extractErrorMessage(update.rawOutput)
      if (errorMessage) {
        state.error = errorMessage
        detailState.error = redactSecrets(errorMessage)
      } else {
        delete state.error
        delete detailState.error
      }
      const sessionRefs = extractSessionRefs(update.rawOutput, state.name)
      if (sessionRefs.length > 0) {
        const existing = Array.isArray(state.content) ? [...state.content] : []
        const seen = new Set(existing.filter(item => item?.type === 'session').map(item => item.sessionId))
        for (const sessionId of sessionRefs) {
          if (seen.has(sessionId) || existing.length >= MAX_CONTENT_ITEMS) continue
          existing.push({ type: 'session', sessionId })
          seen.add(sessionId)
        }
        const bounded = normalizeContent(existing)
        if (bounded) state.content = bounded

        const existingDetail = Array.isArray(detailState.content) ? [...detailState.content] : []
        const seenDetail = new Set(existingDetail.filter(item => item?.type === 'session').map(item => item.sessionId))
        for (const sessionId of sessionRefs) {
          if (seenDetail.has(sessionId) || existingDetail.length >= DETAIL_CONTENT_ITEMS) continue
          existingDetail.push({ type: 'session', sessionId })
          seenDetail.add(sessionId)
        }
        const boundedDetail = normalizeContent(existingDetail, {
          textBytes: DETAIL_TEXT_BYTES,
          diffTextBytes: DETAIL_DIFF_TEXT_BYTES,
          contentBytes: DETAIL_CONTENT_BYTES,
          maxItems: DETAIL_CONTENT_ITEMS,
          redact: true,
        })
        if (boundedDetail) detailState.content = boundedDetail
      }
    }

    this.detailStates.set(toolCallId, detailState)
    if (isTerminalStatus(detailState.status)) {
      const detailSnap = this.#detailSnapshot(detailState, now)
      const { updatedAt: _dUpdatedAt, durationMs: _dDurationMs, ...detailSigFields } = detailSnap
      const detailSig = JSON.stringify(detailSigFields)
      if (this.lastDetailSignatures.get(toolCallId) !== detailSig) {
        this.lastDetailSignatures.set(toolCallId, detailSig)
        this.pendingDetails.push(detailSnap)
      }
    }

    const snapshot = this.#snapshot(state, now)
    const { updatedAt: _updatedAt, durationMs: _durationMs, ...signatureFields } = snapshot
    const signature = JSON.stringify(signatureFields)
    if (this.lastSignatures.get(toolCallId) === signature) return undefined

    this.states.set(toolCallId, state)
    this.lastSignatures.set(toolCallId, signature)
    return snapshot
  }

  /** Return true while any ACP tool call in the current turn is still non-terminal. */
  hasActiveTools() {
    for (const state of this.states.values()) {
      if (!isTerminalStatus(state.status)) return true
    }
    return false
  }

  /** Drain queued rich `TOOL_DETAIL_EVENT` snapshots emitted on terminal status. */
  drainDetails() {
    if (this.pendingDetails.length === 0) return []
    return this.pendingDetails.splice(0, this.pendingDetails.length)
  }

  /** Emit rich `TOOL_DETAIL_EVENT` snapshots for calls left unresolved at turn end, and clear detail state. */
  finishTurnDetails() {
    const now = this.now()
    const out = this.drainDetails()
    for (const state of this.detailStates.values()) {
      if (isTerminalStatus(state.status)) continue
      out.push(boundDetailSnapshot({
        ...this.#detailSnapshot(state, now),
        ended: true,
        updatedAt: now,
        durationMs: Math.max(0, now - state.startedAt),
      }))
    }
    this.detailStates.clear()
    this.lastDetailSignatures.clear()
    return out
  }

  #detailSnapshot(state, now) {
    const snapshot = {
      v: TOOL_DETAIL_VERSION,
      toolCallId: state.toolCallId,
      startedAt: state.startedAt,
      updatedAt: now,
    }
    if (state.name) snapshot.name = state.name
    if (state.kind) snapshot.kind = state.kind
    if (state.title) snapshot.title = state.title
    if (state.status) snapshot.status = state.status
    if (Number.isSafeInteger(state.contentIndex) && state.contentIndex >= 0) snapshot.contentIndex = state.contentIndex
    if (state.inputSummary) snapshot.inputSummary = state.inputSummary
    if (state.outputSummary) snapshot.outputSummary = state.outputSummary
    if (state.rawInput !== undefined) snapshot.rawInput = state.rawInput
    if (state.rawOutput !== undefined) snapshot.rawOutput = state.rawOutput
    if (state.content) snapshot.content = state.content
    if (state.locations) snapshot.locations = state.locations
    if (state.exitCode !== undefined) snapshot.exitCode = state.exitCode
    if (state.error) snapshot.error = state.error
    if (state.orchestratorHandoff) snapshot.orchestratorHandoff = state.orchestratorHandoff
    if (!state.error && state.status === 'failed') {
      const fallback = firstText(state.content)
      if (fallback) snapshot.error = fallback
    }
    if (isTerminalStatus(state.status)) snapshot.durationMs = Math.max(0, now - state.startedAt)
    return boundDetailSnapshot(snapshot)
  }

  /**
   * Called when a prompt/compact turn ends. Non-terminal tool calls get an
   * explicit `ended` marker (a local display state), never a fabricated ACP
   * status. Returns the final snapshots to append.
   */
  finishTurn() {
    const now = this.now()
    const out = []
    for (const state of this.states.values()) {
      if (isTerminalStatus(state.status)) continue
      out.push(boundSnapshot({
        ...this.#snapshot(state, now),
        ended: true,
        updatedAt: now,
        durationMs: Math.max(0, now - state.startedAt),
      }))
    }
    this.states.clear()
    this.lastSignatures.clear()
    return out
  }

  #snapshot(state, now) {
    const snapshot = {
      v: TOOL_ACTIVITY_VERSION,
      toolCallId: state.toolCallId,
      startedAt: state.startedAt,
      updatedAt: now,
    }
    if (state.name) snapshot.name = state.name
    if (state.kind) snapshot.kind = state.kind
    if (state.title) snapshot.title = state.title
    if (state.status) snapshot.status = state.status
    if (Number.isSafeInteger(state.contentIndex) && state.contentIndex >= 0) snapshot.contentIndex = state.contentIndex
    if (state.inputSummary) snapshot.inputSummary = state.inputSummary
    if (state.outputSummary) snapshot.outputSummary = state.outputSummary
    if (state.content) snapshot.content = state.content
    if (state.locations) snapshot.locations = state.locations
    if (state.exitCode !== undefined) snapshot.exitCode = state.exitCode
    if (state.error) snapshot.error = state.error
    if (state.orchestratorHandoff) snapshot.orchestratorHandoff = state.orchestratorHandoff
    if (!state.error && state.status === 'failed') {
      const fallback = firstText(state.content)
      if (fallback) snapshot.error = fallback
    }
    if (isTerminalStatus(state.status)) snapshot.durationMs = Math.max(0, now - state.startedAt)
    return boundSnapshot(snapshot)
  }
}

function setString(state, key, value, max) {
  if (value === null || value === undefined) {
    delete state[key]
    return
  }
  if (typeof value !== 'string') return
  const clean = value.trim()
  if (!clean) {
    delete state[key]
    return
  }
  state[key] = clipChars(clean, max)
}
