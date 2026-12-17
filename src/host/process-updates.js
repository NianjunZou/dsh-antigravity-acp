import { rewriteFileUri } from './file-links.js'

const MAX_LOCATIONS = 5
const MAX_SUMMARY_LENGTH = 200
const MAX_PLAN_ENTRIES = 20
const MAX_PLAN_MARKDOWN_LENGTH = 600

function singleLine(text, maxLength = MAX_SUMMARY_LENGTH) {
  if (typeof text !== 'string') return ''
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}…` : collapsed
}

function escapeLabel(text) {
  return text.replace(/[\\[\]]/g, '\\$&')
}

function formatTag(kind, name) {
  const cleanKind = typeof kind === 'string' ? kind.trim() : ''
  const cleanName = typeof name === 'string' ? name.trim() : ''
  if (cleanKind && cleanName && cleanKind !== cleanName) return `${cleanKind} · ${cleanName}`
  return cleanKind || cleanName || 'tool'
}

function formatLocation(location) {
  if (!location || typeof location.path !== 'string' || !location.path.trim()) return ''
  const rawPath = location.path.trim()
  const basePath = rawPath.startsWith('file://') ? (rewriteFileUri(rawPath) ?? rawPath) : rawPath
  const hasLine = Number.isSafeInteger(location.line) && location.line >= 1
  const href = hasLine ? `${basePath.split('#')[0]}#L${location.line}` : basePath
  const label = hasLine ? `${basePath.split('#')[0]}:${location.line}` : basePath
  return `- [${escapeLabel(label)}](<${href}>)`
}

function formatLocations(locations) {
  if (!Array.isArray(locations) || locations.length === 0) return ''
  const lines = locations.map(formatLocation).filter(Boolean).slice(0, MAX_LOCATIONS)
  return lines.length ? lines.join('\n') : ''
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

function formatToolEntry(prefix, entry, includeLocations, suffix = '') {
  const tag = formatTag(entry.kind, entry.name)
  const cleanTitle = singleLine(entry.title, MAX_SUMMARY_LENGTH)
  const cleanName = typeof entry.name === 'string' ? entry.name.trim() : ''
  const header = cleanTitle && cleanTitle !== cleanName
    ? `${prefix} [${tag}] ${cleanTitle}${suffix}`
    : `${prefix} [${tag}]${suffix}`
  if (!includeLocations) return header
  const locs = formatLocations(entry.locations)
  return locs ? `${header}\n${locs}` : header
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

export class ProcessTracker {
  constructor() {
    this.toolCalls = new Map()
    this.lastPlanKey = ''
  }

  consume(update) {
    switch (update.sessionUpdate) {
      case 'tool_call':
        return this.#onToolCall(update)
      case 'tool_call_update':
        return this.#onToolCallUpdate(update)
      case 'plan':
        return this.#onPlanEntries(update.entries)
      case 'plan_update':
        return this.#onPlanUpdate(update.plan)
      default:
        return ''
    }
  }

  #onToolCall(update) {
    if (!update.toolCallId) return ''
    const entry = {
      title: update.title ?? '',
      name: update.name ?? '',
      kind: update.kind ?? '',
      locations: Array.isArray(update.locations) ? update.locations : [],
      terminalEmitted: false,
    }
    this.toolCalls.set(update.toolCallId, entry)
    return this.#emitToolStatus(entry, update, true)
  }

  #onToolCallUpdate(update) {
    if (!update.toolCallId) return ''
    const prev = this.toolCalls.get(update.toolCallId)
    const entry = {
      title: update.title ?? prev?.title ?? '',
      name: update.name ?? prev?.name ?? '',
      kind: update.kind ?? prev?.kind ?? '',
      locations: Array.isArray(update.locations) ? update.locations : (prev?.locations ?? []),
      terminalEmitted: prev?.terminalEmitted ?? false,
    }
    this.toolCalls.set(update.toolCallId, entry)
    if (update.status === 'completed' || update.status === 'failed') {
      return this.#emitToolStatus(entry, update, !prev)
    }
    if (!prev) return this.#emitToolStatus(entry, update, true)
    const nextTitle = singleLine(update.title, MAX_SUMMARY_LENGTH)
    const prevTitle = singleLine(prev.title, MAX_SUMMARY_LENGTH)
    if (nextTitle && nextTitle !== prevTitle) {
      return formatToolEntry('▸', entry, Array.isArray(update.locations))
    }
    return ''
  }

  #emitToolStatus(entry, update, includeLocations) {
    if (update.status === 'completed') {
      if (entry.terminalEmitted) return ''
      entry.terminalEmitted = true
      const exitCode = update.rawOutput && typeof update.rawOutput === 'object' ? update.rawOutput.exit_code : undefined
      const suffix = Number.isInteger(exitCode) && exitCode !== 0 ? ` (exit ${exitCode})` : ''
      return formatToolEntry('✓', entry, includeLocations, suffix)
    }
    if (update.status === 'failed') {
      if (entry.terminalEmitted) return ''
      entry.terminalEmitted = true
      const detail = extractErrorSnippet(update)
      const suffix = detail ? ` — ${detail}` : ''
      return formatToolEntry('✗', entry, includeLocations, suffix)
    }
    return formatToolEntry('▸', entry, includeLocations)
  }

  #onPlanEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) return ''
    const text = formatPlanEntries(entries)
    if (!text || text === this.lastPlanKey) return ''
    this.lastPlanKey = text
    return text
  }

  #onPlanUpdate(plan) {
    if (!plan || typeof plan !== 'object') return ''
    if (plan.type === 'items') return this.#onPlanEntries(plan.items)
    if (plan.type === 'markdown' && typeof plan.markdown === 'string') {
      const trimmed = plan.markdown.trim()
      if (!trimmed) return ''
      const bounded = trimmed.length > MAX_PLAN_MARKDOWN_LENGTH
        ? `${trimmed.slice(0, MAX_PLAN_MARKDOWN_LENGTH - 1)}…`
        : trimmed
      const text = `Plan:\n${bounded}`
      if (text === this.lastPlanKey) return ''
      this.lastPlanKey = text
      return text
    }
    return ''
  }
}
