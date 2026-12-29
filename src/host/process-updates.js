import { truncateSummary } from './binding-store.js'
import { rewriteFileUri } from './file-links.js'

const INTERACTION_PLACEHOLDER_RE = /interaction_[0-9a-f]{8}/i
const MAX_LOCATIONS = 5
const MAX_SUMMARY_LENGTH = 200
const MAX_PLAN_ENTRIES = 20
const MAX_PLAN_MARKDOWN_LENGTH = 600
const RAW_INPUT_KEYS = [
  'toolSummary',
  'command', 'CommandLine', 'cmd',
  'path', 'Path', 'file_path', 'filePath', 'file',
  'target', 'pattern', 'query', 'url',
  'cwd', 'dir', 'directory',
]

export function isInteractionPlaceholder(item) {
  if (!item || typeof item !== 'object') return false
  return INTERACTION_PLACEHOLDER_RE.test(String(item.name ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(item.title ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(item.toolCallId ?? ''))
}

function isTerminalStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function singleLine(text, maxLength = MAX_SUMMARY_LENGTH) {
  if (typeof text !== 'string') return ''
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}…` : collapsed
}

function normalizePath(rawPath) {
  if (typeof rawPath !== 'string') return ''
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  return trimmed.startsWith('file://') ? (rewriteFileUri(trimmed) ?? trimmed) : trimmed
}

function formatTag(kind, name) {
  const cleanKind = typeof kind === 'string' ? kind.trim() : ''
  const cleanName = typeof name === 'string' ? name.trim() : ''
  if (cleanKind && cleanName && cleanKind !== cleanName) return `${cleanKind} · ${cleanName}`
  return cleanKind || cleanName || 'tool'
}

const ORCHESTRATOR_TOOLS_WITH_SESSION_REFS = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'define_subagent',
  'run_workflow',
  'swarm',
])

function readNonEmptyString(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return ''
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

export function isSubagentSessionToolName(toolName) {
  return typeof toolName === 'string' && ORCHESTRATOR_TOOLS_WITH_SESSION_REFS.has(toolName.trim().toLowerCase())
}

/**
 * Extract compact single-line summary for Orchestrator / agy native planning & subagent tools.
 * Returns undefined for other tools so callers fall back to generic path/command keys.
 */
export function summarizeOrchestratorToolInput(rawInput, toolName) {
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (!name || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined

  if (name === 'invoke_subagent') {
    const role = readNonEmptyString(rawInput, 'Role', 'role')
    const typeName = readNonEmptyString(rawInput, 'TypeName', 'typeName')
    const model = readNonEmptyString(rawInput, 'Model', 'model')
    const workspace = readNonEmptyString(rawInput, 'Workspace', 'workspace')
    const prompt = readNonEmptyString(rawInput, 'Prompt', 'prompt')
    const head = role || typeName || 'subagent'
    const meta = [
      typeName && role && typeName !== role ? typeName : '',
      model && model !== 'inherit' ? model : '',
      workspace && workspace !== 'inherit' ? workspace : '',
    ].filter(Boolean).join(', ')
    const promptFirst = prompt ? singleLine(prompt, 110) : ''
    return singleLine(`${head}${meta ? ` (${meta})` : ''}${promptFirst ? ` — ${promptFirst}` : ''}`, MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'send_message') {
    const recipient = readNonEmptyString(rawInput, 'Recipient', 'recipient')
    const message = readNonEmptyString(rawInput, 'Message', 'message')
    if (!recipient && !message) return undefined
    const text = recipient && message
      ? `→ ${recipient}: ${singleLine(message, 140)}`
      : (recipient || singleLine(message, MAX_SUMMARY_LENGTH))
    return singleLine(text, MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'manage_subagents' || name === 'manage_task') {
    const action = readNonEmptyString(rawInput, 'Action', 'action')
    const taskId = readNonEmptyString(rawInput, 'TaskId', 'taskId')
    const rawIds = Array.isArray(rawInput.ConversationIds)
      ? rawInput.ConversationIds
      : (Array.isArray(rawInput.conversationIds) ? rawInput.conversationIds : [])
    const ids = rawIds.filter(Boolean).join(', ')
    const targets = taskId || ids
    const input = readNonEmptyString(rawInput, 'Input', 'input')
    return singleLine(`${action}${targets ? ` ${targets}` : ''}${input ? ` — ${singleLine(input, 80)}` : ''}`.trim(), MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'define_subagent') {
    const defName = readNonEmptyString(rawInput, 'Name', 'name')
    const desc = readNonEmptyString(rawInput, 'Description', 'description')
    return singleLine(`${defName}${desc ? ` — ${singleLine(desc, 130)}` : ''}`.trim(), MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'run_workflow') {
    return singleLine(readNonEmptyString(rawInput, 'Description', 'description') || readNonEmptyString(rawInput, 'ScriptPath', 'scriptPath'), MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'swarm') {
    const action = readNonEmptyString(rawInput, 'action', 'Action')
    const targetName = readNonEmptyString(rawInput, 'name', 'title')
    const model = readNonEmptyString(rawInput, 'model')
    const brief = readNonEmptyString(rawInput, 'brief')
    return singleLine(`${action}${targetName ? ` ${targetName}` : ''}${model ? ` (${model})` : ''}${brief ? ` — ${singleLine(brief, 100)}` : ''}`.trim(), MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'update_steps' && Array.isArray(rawInput.steps)) {
    const steps = rawInput.steps.filter(s => s && typeof s.title === 'string')
    if (steps.length > 0) {
      const done = steps.filter(s => s.status === 'done' || s.status === 'completed').length
      const active = steps.find(s => s.status === 'in_progress') ?? steps.findLast?.(s => s.status === 'done' || s.status === 'completed')
      return singleLine(`${done}/${steps.length} done${active ? ` · ${singleLine(active.title, 120)}` : ''}`, MAX_SUMMARY_LENGTH) || undefined
    }
  }
  if (name === 'update_focus') {
    return singleLine(readNonEmptyString(rawInput, 'focus'), MAX_SUMMARY_LENGTH) || undefined
  }
  if (name === 'exit_plan_mode') {
    const plan = readNonEmptyString(rawInput, 'plan')
    if (plan) {
      const firstLine = plan.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? ''
      return singleLine(firstLine, MAX_SUMMARY_LENGTH) || undefined
    }
  }
  if (name === 'enter_plan_mode') {
    return singleLine(readNonEmptyString(rawInput, 'reason'), MAX_SUMMARY_LENGTH) || undefined
  }
  return undefined
}

function extractInputSummary(rawInput, toolName) {
  const structured = summarizeOrchestratorToolInput(rawInput, toolName)
  if (structured) return structured
  if (typeof rawInput === 'string') {
    const normalized = rawInput.trim().startsWith('file://')
      ? (rewriteFileUri(rawInput.trim()) ?? rawInput.trim())
      : rawInput
    return singleLine(normalized, MAX_SUMMARY_LENGTH)
  }
  if (!rawInput || typeof rawInput !== 'object') return ''
  for (const key of RAW_INPUT_KEYS) {
    const val = rawInput[key]
    if (typeof val === 'string' && val.trim()) {
      const normalized = val.trim().startsWith('file://')
        ? (rewriteFileUri(val.trim()) ?? val.trim())
        : val
      return singleLine(normalized, MAX_SUMMARY_LENGTH)
    }
  }
  return ''
}

function extractDiffPaths(update, prevPaths = []) {
  const seen = new Set(prevPaths)
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (item?.type === 'diff') {
        const path = normalizePath(item.path)
        if (path) seen.add(path)
      }
    }
  }
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      const path = normalizePath(loc?.path)
      if (path) seen.add(path)
    }
  }
  return [...seen].slice(0, MAX_LOCATIONS)
}

function extractExitCode(update, prevExitCode = null) {
  const raw = update.rawOutput
  if (raw && typeof raw === 'object') {
    const candidate = raw.exit_code ?? raw.exitCode
    if (Number.isInteger(candidate)) return candidate
  }
  return prevExitCode
}

function extractErrorSnippet(update) {
  const raw = update.rawOutput
  let candidate = ''
  if (typeof raw === 'string') {
    candidate = raw
  } else if (raw && typeof raw === 'object') {
    candidate = raw.error ?? raw.message ?? raw.stderr ?? raw.output ?? ''
  }
  if (!candidate && Array.isArray(update.content)) {
    for (const item of update.content) {
      if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
        candidate = item.content.text
        break
      }
    }
  }
  return singleLine(candidate, MAX_SUMMARY_LENGTH)
}

function planStatusMark(status) {
  if (status === 'completed') return 'x'
  if (status === 'in_progress') return '~'
  return ' '
}

function formatPlanEntries(entries) {
  const normalized = entries
    .map(entry => ({
      content: singleLine(entry?.content ?? entry?.title ?? '', MAX_SUMMARY_LENGTH),
      status: entry?.status ?? 'pending',
    }))
    .filter(entry => entry.content)
  if (!normalized.length) return ''
  const completed = normalized.filter(entry => entry.status === 'completed').length
  const lines = [`Plan (${completed}/${normalized.length}):`]
  for (const entry of normalized.slice(0, MAX_PLAN_ENTRIES)) {
    lines.push(`- [${planStatusMark(entry.status)}] ${entry.content}`)
  }
  if (normalized.length > MAX_PLAN_ENTRIES) {
    lines.push(`- … (${normalized.length - MAX_PLAN_ENTRIES} more)`)
  }
  return lines.join('\n')
}

function statusMark(status) {
  if (status === 'completed') return '✓'
  if (status === 'failed' || status === 'cancelled') return '✗'
  return '▸'
}

function formatSummaryToolLine(entry) {
  const mark = statusMark(entry.status)
  const tag = formatTag(entry.kind, entry.name)
  const title = singleLine(entry.title, MAX_SUMMARY_LENGTH)
  const input = singleLine(entry.inputSummary, MAX_SUMMARY_LENGTH)
  const cleanName = typeof entry.name === 'string' ? entry.name.trim() : ''

  let detail = ''
  if (title && title !== cleanName) {
    detail = input && !title.includes(input) ? ` ${title} (${input})` : ` ${title}`
  } else if (input) {
    detail = ` ${input}`
  }

  const exitPart = Number.isInteger(entry.exitCode) && entry.exitCode !== 0 ? ` (exit ${entry.exitCode})` : ''
  const errorPart = entry.errorSnippet ? ` — ${entry.errorSnippet}` : ''
  const filesPart = entry.diffPaths.length > 0 ? ` [${entry.diffPaths.join(', ')}]` : ''
  return `${mark} [${tag}]${detail}${exitPart}${errorPart}${filesPart}`
}

export class ProcessTracker {
  constructor({ now } = {}) {
    this.now = now ?? (() => Date.now())
    this.toolCalls = new Map()
    this.activeTool = null
    this.planSummary = ''
    this.lastPlanKey = ''
  }

  consume(update) {
    if (!update || typeof update !== 'object') return null
    switch (update.sessionUpdate) {
      case 'tool_call':
      case 'tool_call_update':
        return this.#onToolUpdate(update)
      case 'plan':
        return this.#onPlanEntries(update.entries)
      case 'plan_update':
        return this.#onPlanUpdate(update.plan)
      default:
        return null
    }
  }

  #resolveActiveTool() {
    let latest = null
    for (const entry of this.toolCalls.values()) {
      if (!isTerminalStatus(entry.status)) {
        latest = {
          name: entry.name,
          kind: entry.kind,
          title: entry.title,
          startedAt: entry.startedAt,
        }
      }
    }
    return latest
  }

  #onToolUpdate(update) {
    if (isInteractionPlaceholder(update)) return null
    if (!update.toolCallId) return null

    const prev = this.toolCalls.get(update.toolCallId)
    const now = this.now()
    const startedAt = prev?.startedAt ?? now
    const status = typeof update.status === 'string' && update.status.trim()
      ? update.status.trim()
      : (prev?.status ?? 'in_progress')
    const terminal = isTerminalStatus(status)
    const durationMs = prev && isTerminalStatus(prev.status) && prev.status === status
      ? prev.durationMs
      : Math.max(0, now - startedAt)

    const nextName = typeof update.name === 'string' && update.name.trim() ? update.name.trim() : (prev?.name ?? '')
    const nextKind = typeof update.kind === 'string' && update.kind.trim() ? update.kind.trim() : (prev?.kind ?? '')
    const nextTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : (prev?.title ?? '')
    const nextInput = extractInputSummary(update.rawInput, nextName) || prev?.inputSummary || ''
    const nextDiffPaths = extractDiffPaths(update, prev?.diffPaths ?? [])
    const nextExitCode = extractExitCode(update, prev?.exitCode ?? null)
    const nextError = status === 'failed'
      ? (extractErrorSnippet(update) || prev?.errorSnippet || '')
      : (prev?.errorSnippet ?? '')

    const entry = {
      toolCallId: update.toolCallId,
      name: nextName,
      kind: nextKind,
      title: nextTitle,
      status,
      inputSummary: nextInput,
      diffPaths: nextDiffPaths,
      exitCode: nextExitCode,
      errorSnippet: nextError,
      startedAt,
      updatedAt: now,
      durationMs,
    }

    this.toolCalls.set(update.toolCallId, entry)
    this.activeTool = this.#resolveActiveTool()
    return {
      type: 'tool',
      activeTool: this.activeTool,
      lastTool: entry,
    }
  }

  #onPlanEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) return null
    const text = formatPlanEntries(entries)
    if (!text || text === this.lastPlanKey) return null
    this.lastPlanKey = text
    this.planSummary = text
    return {
      type: 'plan',
      planSummary: this.planSummary,
    }
  }

  #onPlanUpdate(plan) {
    if (!plan || typeof plan !== 'object') return null
    if (plan.type === 'items') return this.#onPlanEntries(plan.items)
    if (plan.type === 'markdown' && typeof plan.markdown === 'string') {
      const trimmed = plan.markdown.trim()
      if (!trimmed) return null
      const bounded = trimmed.length > MAX_PLAN_MARKDOWN_LENGTH
        ? `${trimmed.slice(0, MAX_PLAN_MARKDOWN_LENGTH - 1)}…`
        : trimmed
      const text = `Plan:\n${bounded}`
      if (text === this.lastPlanKey) return null
      this.lastPlanKey = text
      this.planSummary = text
      return {
        type: 'plan',
        planSummary: this.planSummary,
      }
    }
    return null
  }

  buildLastSummary(maxBytes = 2048) {
    if (this.toolCalls.size === 0 && !this.planSummary) return undefined
    const sections = []
    for (const entry of this.toolCalls.values()) {
      sections.push(formatSummaryToolLine(entry))
    }
    if (this.planSummary) {
      sections.push(this.planSummary)
    }
    return truncateSummary(sections.join('\n'), maxBytes)
  }
}
