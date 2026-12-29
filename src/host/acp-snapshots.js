import { boundJsonValue, clipUtf8, jsonBytes, redactSecrets } from './redact.js'

/** Log-only, read-only snapshots of agy's advertised commands and plan. */

export const COMMANDS_EVENT = 'plugin:antigravity-acp/commands'
export const PLAN_EVENT = 'plugin:antigravity-acp/plan'
export const PERMISSION_EVENT = 'plugin:antigravity-acp/permission'
export const BRIDGE_CALL_EVENT = 'plugin:antigravity-acp/bridge-call'
export const NATIVE_SNAPSHOT_VERSION = 1
export const BRIDGE_CALL_VERSION = 1

const MAX_BRIDGE_EVENT_BYTES = 16 * 1024
const MAX_BRIDGE_ARGS_BYTES = 6 * 1024
const MAX_BRIDGE_RESULT_BYTES = 8 * 1024

const MAX_COMMANDS = 200
const MAX_COMMANDS_EVENT_BYTES = 16 * 1024
const MAX_COMMAND_NAME = 120
const MAX_COMMAND_DESCRIPTION = 280
const MAX_INPUT_HINT = 120
const MAX_PLAN_ENTRIES = 80
const MAX_PLAN_ENTRY_CONTENT = 400
const MAX_PLAN_TEXT = 8000

function clip(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

/**
 * Normalize ACP `available_commands_update.availableCommands` into a bounded,
 * read-only snapshot. It only names commands agy advertises; DSH does not
 * intercept or rewrite them.
 *
 * @param {unknown} commands
 * @returns {{ v: number, count: number, commands: Array<{name: string, description?: string, inputHint?: string, acceptsInput?: boolean}>, truncated?: boolean } | undefined}
 */
export function commandsSnapshot(commands) {
  if (!Array.isArray(commands)) return undefined
  const list = []
  const seen = new Set()
  let totalBytes = 64
  let truncated = false
  for (const raw of commands) {
    if (list.length >= MAX_COMMANDS) {
      truncated = true
      break
    }
    const name = clip(raw?.name, MAX_COMMAND_NAME)
    if (!name || seen.has(name)) continue
    seen.add(name)
    const description = clip(raw?.description, MAX_COMMAND_DESCRIPTION)
    const inputHint = typeof raw?.input === 'string'
      ? clip(raw.input, MAX_INPUT_HINT)
      : raw?.input && typeof raw.input === 'object'
        ? clip(raw.input.hint, MAX_INPUT_HINT)
        : ''
    const entry = {
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
      ...(raw?.input === true ? { acceptsInput: true } : {}),
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (list.length > 0 && totalBytes + entryBytes > MAX_COMMANDS_EVENT_BYTES) {
      truncated = true
      break
    }
    totalBytes += entryBytes
    list.push(entry)
  }
  if (!list.length) return undefined
  return {
    v: NATIVE_SNAPSHOT_VERSION,
    count: list.length,
    commands: list,
    ...(truncated ? { truncated: true } : {}),
  }
}

function planEntries(entries) {
  if (!Array.isArray(entries)) return []
  const list = []
  for (const entry of entries) {
    if (list.length >= MAX_PLAN_ENTRIES) break
    const content = clip(entry?.content ?? entry?.title ?? entry?.text, MAX_PLAN_ENTRY_CONTENT)
    if (!content) continue
    const status = clip(entry?.status, 40) || 'pending'
    list.push({ content, status })
  }
  return list
}

/**
 * Normalize the two ACP plan update shapes agy can send (`plan` with entries
 * and `plan_update` with an items/markdown plan). `plan_removed` is ignored.
 *
 * @param {unknown} update
 * @returns {{ v: number, kind: 'entries', entries: Array<{content: string, status: string}> } | { v: number, kind: 'markdown', text: string } | undefined}
 */
export function planSnapshot(update, { planId } = {}) {
  if (!update || typeof update !== 'object') return undefined
  const idPart = typeof planId === 'string' && planId ? { planId } : {}
  if (update.sessionUpdate === 'plan') {
    const entries = planEntries(update.entries)
    return entries.length ? { v: NATIVE_SNAPSHOT_VERSION, ...idPart, kind: 'entries', entries } : undefined
  }
  if (update.sessionUpdate === 'plan_removed') return { v: NATIVE_SNAPSHOT_VERSION, ...idPart, kind: 'removed' }
  if (update.sessionUpdate === 'plan_update') {
    const plan = update.plan
    if (!plan || typeof plan !== 'object') return undefined
    if (plan.type === 'items') {
      const entries = planEntries(plan.items)
      return entries.length ? { v: NATIVE_SNAPSHOT_VERSION, ...idPart, kind: 'entries', entries } : undefined
    }
    if (plan.type === 'markdown') {
      const text = clip(plan.markdown, MAX_PLAN_TEXT)
      return text ? { v: NATIVE_SNAPSHOT_VERSION, ...idPart, kind: 'markdown', text } : undefined
    }
  }
  return undefined
}

/**
 * Normalize one DSH host bridge tool invocation (`dsh_tools` or `dsh_subagents`)
 * into a sanitized, bounded audit record for cross-session inspection.
 */
export function bridgeCallSnapshot({
  server,
  callId,
  toolName,
  status,
  startedAt,
  updatedAt,
  durationMs,
  args,
  resultText,
  isError = false,
  error,
} = {}) {
  const cleanServer = clip(server, 64)
  const cleanCallId = clip(callId, 120)
  const cleanToolName = clip(toolName, 160)
  if (!cleanServer || !cleanToolName) return undefined

  const snapshot = {
    v: BRIDGE_CALL_VERSION,
    server: cleanServer,
    ...(cleanCallId ? { callId: cleanCallId } : {}),
    toolName: cleanToolName,
    status: status === 'failed' || isError ? 'failed' : 'completed',
    ...(Number.isSafeInteger(startedAt) ? { startedAt } : {}),
    ...(Number.isSafeInteger(updatedAt) ? { updatedAt } : {}),
    ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs: Math.round(durationMs) } : {}),
    ...(isError ? { isError: true } : {}),
  }
  if (args !== undefined) {
    const cleanArgs = boundJsonValue(args, MAX_BRIDGE_ARGS_BYTES)
    if (cleanArgs !== undefined) snapshot.arguments = cleanArgs
  }
  if (typeof resultText === 'string' && resultText.trim()) {
    snapshot.resultText = clipUtf8(redactSecrets(resultText.trim()), MAX_BRIDGE_RESULT_BYTES)
  }
  if (typeof error === 'string' && error.trim()) {
    snapshot.error = clipUtf8(redactSecrets(error.trim()), 1024)
  }

  if (jsonBytes(snapshot) <= MAX_BRIDGE_EVENT_BYTES) return snapshot
  const out = { ...snapshot }
  if (typeof out.resultText === 'string' && jsonBytes(out) > MAX_BRIDGE_EVENT_BYTES) {
    out.resultText = clipUtf8(out.resultText, 2048)
  }
  if (out.arguments !== undefined && jsonBytes(out) > MAX_BRIDGE_EVENT_BYTES) {
    out.arguments = boundJsonValue(out.arguments, 2048)
  }
  if (typeof out.resultText === 'string' && jsonBytes(out) > MAX_BRIDGE_EVENT_BYTES) {
    delete out.resultText
  }
  return out
}
