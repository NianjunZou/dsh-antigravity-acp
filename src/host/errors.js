import { redactSecrets } from './redact.js'

export class AntigravityError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'AntigravityError'
    this.code = code
  }
}

function collectErrorDataText(data) {
  if (typeof data === 'string') return data
  if (!data || typeof data !== 'object') return ''
  const bits = []
  if (typeof data.errorName === 'string' && data.errorName) bits.push(data.errorName)
  if (typeof data.details === 'string' && data.details) bits.push(data.details)
  return bits.join(' ')
}

function collectErrorText(error, stderrTail = '', { includeCode = false } = {}) {
  const parts = []
  if (typeof error === 'string') {
    parts.push(error)
  } else if (error && typeof error === 'object') {
    if (typeof error.message === 'string') parts.push(error.message)
    if (typeof error.errorMessage === 'string') parts.push(error.errorMessage)
    if (typeof error.cause?.message === 'string') parts.push(error.cause.message)
    const dataText = collectErrorDataText(error.data)
    if (dataText) parts.push(dataText)
    if (includeCode && (typeof error.code === 'string' || typeof error.code === 'number')) {
      parts.push(String(error.code))
    }
  }
  if (typeof stderrTail === 'string' && stderrTail.length > 0) parts.push(stderrTail)
  return parts.join('\n')
}

export function isAuthRequired(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (('code' in error && error.code === -32000) ||
        ('errorMessage' in error && typeof error.errorMessage === 'string' && /authentication required/i.test(error.errorMessage)) ||
        ('message' in error && typeof error.message === 'string' && /authentication required/i.test(error.message))),
  )
}

const NETWORK_OR_PROXY_RE = /\b(?:400|429|500|502|503|504)\b|bad\s*request|region|geo|ip\s*drift|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket\s*hang\s*up|EOF|proxy|TLS|SSL|fetch\s*failed|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|GOAWAY|RST_STREAM|rate\s*limit|too\s*many\s*requests|service\s*unavailable|bad\s*gateway|gateway\s*timeout|stream\s*closed/i
const SESSION_NOT_FOUND_RE = /session\s+(not\s+found|expired|unknown|does\s+not\s+exist|invalid)|unknown\s+session/i
const TEMPORARY_RPC_NAMES = new Set(['CatalogNotReady', 'ServerUnavailable', 'ServiceUnavailableError'])
const TEMPORARY_RPC_RE = /\b(?:CatalogNotReady|ServerUnavailable|ServiceUnavailableError|session_busy)\b|\bwhen\s+the\s+session\s+is\s+idle\b/i
const LOST_MODELS_RE = /\bunknown\s+model\s+key\s+MODEL_PLACEHOLDER_[A-Za-z0-9_]+\b|(?:^|:\s*)Unknown\s+model\s+ID:\s*\S+|failed\s+to\s+construct\s+executor:\s*plan\s+model\s+not\s+specified/i
const STORAGE_FULL_RE = /no\s+space\s+left\s+on\s+device|database\s+or\s+disk\s+is\s+full/i
const EXPLICIT_QUOTA_RE = /quota\s+(?:exceeded|reached)|usage\s+limit\s+reached|insufficient_quota|ai\s+credits\s+balance|out\s+of\s+budget/i

const MAX_IN_BAND_NOTICE_CHARS = 16_384
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/
const IN_BAND_STREAM_INTERRUPTED_RE = /^\s*\u26a0\s*The stream was interrupted\.\s*Please continue the task you were working on\.\s*$/i
const IN_BAND_INVALID_OUTPUT_RE = /^\s*\u26a0\s*Model produced invalid output\.\s*$/i
const IN_BAND_MEDIA_BUDGET_RE = /\bmediaresolve:\s*request inline media budget exceeded\b/i
const IN_BAND_MEDIA_LIMIT_RE = /\bexceeds limit (\d{1,15})\b/i
const IN_BAND_CORRUPTED_THOUGHT_RE = /Corrupted thought signature/i
const IN_BAND_AUTH_RE = /\bUNAUTHENTICATED\b|API key not valid|reason:API_KEY_[A-Z_]+/i
const IN_BAND_NETWORK_ISSUE_RE = /^\u26a0\s*There was a network issue connecting to the server, please try again\.$/i
const IN_BAND_API_ERROR_RE = /^\u26a0\s*(?:API error \(attempt \d+\):\s*)?(?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED)\s*\(code \d+\)/
const IN_BAND_EXECUTOR_ERROR_RE = /^\u26a0\s*(?:agent executor error|failed to construct executor|request failed \((?:code|status) [45]\d{2}\)|request failed with (?:status|empty body)(?: \(code [45]\d{2}\)| [45]\d{2})):?/i
const IN_BAND_REBUILD_FAILED_RE = /^Agent connection was lost and could not be re-established: Failed to rebuild agent:/i
const IN_BAND_UNFRAMED_API_KEY_RE = /^API key not valid\. Please pass a valid API key\.$/i
const MIB = 1024 * 1024

export function isTemporaryAgyRpcError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === -32603 && typeof error.data === 'object' && error.data !== null && TEMPORARY_RPC_NAMES.has(error.data.errorName)) {
    return true
  }
  const text = collectErrorText(error)
  return Boolean(text && TEMPORARY_RPC_RE.test(text))
}

export function isAgyLostModelsError(error, stderrTail = '') {
  const text = collectErrorText(error, stderrTail)
  return Boolean(text && LOST_MODELS_RE.test(text))
}

export function isAgyStorageFullError(error, stderrTail = '') {
  const text = collectErrorText(error, stderrTail)
  return Boolean(text && STORAGE_FULL_RE.test(text))
}

export function isAgyQuotaError(error, stderrTail = '') {
  const text = collectErrorText(error, stderrTail)
  return Boolean(text && EXPLICIT_QUOTA_RE.test(text))
}

/**
 * Detect agy-specific in-band `⚠ ...` failure/noise banners emitted as
 * `agent_message_chunk` before `end_turn`, avoiding false positives on normal prose.
 */
export function detectAgyInBandNotice(chunkText) {
  if (typeof chunkText !== 'string') return undefined
  const trimmed = chunkText.trim()
  if (!trimmed || trimmed.length > MAX_IN_BAND_NOTICE_CHARS || BLANK_LINE_RE.test(trimmed)) {
    return undefined
  }
  if (IN_BAND_STREAM_INTERRUPTED_RE.test(trimmed) || IN_BAND_INVALID_OUTPUT_RE.test(trimmed)) {
    return { kind: 'transient_ignore' }
  }
  const isFailureShape = trimmed.startsWith('\u26a0 ')
    || IN_BAND_REBUILD_FAILED_RE.test(trimmed)
    || IN_BAND_UNFRAMED_API_KEY_RE.test(trimmed)
    || LOST_MODELS_RE.test(trimmed)
  if (!isFailureShape) return undefined

  if (IN_BAND_MEDIA_BUDGET_RE.test(trimmed)) {
    const limitMatch = IN_BAND_MEDIA_LIMIT_RE.exec(trimmed)
    const rawLimit = limitMatch ? Number(limitMatch[1]) : NaN
    const mib = Number.isFinite(rawLimit) && rawLimit >= MIB
      ? `${Math.round((rawLimit / MIB) * 10) / 10} MiB `
      : ''
    return {
      kind: 'failure',
      code: 'ACP_MEDIA_BUDGET_EXCEEDED',
      message: `Images or attachments in this conversation exceed Antigravity's ${mib}inline media limit. Start a new Session to continue.`,
      retryable: false,
      abortImmediately: false,
    }
  }
  if (IN_BAND_CORRUPTED_THOUGHT_RE.test(trimmed) && /\b(?:INVALID_ARGUMENT|code 400|Error 400)\b/i.test(trimmed)) {
    return {
      kind: 'failure',
      code: 'ACP_CORRUPTED_THOUGHT_SIGNATURE',
      message: 'Antigravity rejected a corrupted thought signature in session context. Retry or start a new Session if it persists.',
      retryable: false,
      abortImmediately: false,
    }
  }
  if (LOST_MODELS_RE.test(trimmed)) {
    return {
      kind: 'failure',
      code: 'ACP_MODEL_UNAVAILABLE',
      message: 'Antigravity lost track of its models. Retry in this Session to restart agy and continue.',
      retryable: true,
      abortImmediately: false,
      forceRestart: true,
    }
  }
  if (IN_BAND_AUTH_RE.test(trimmed)) {
    return {
      kind: 'failure',
      code: 'ACP_AUTH_REQUIRED',
      message: 'Antigravity authentication failed. Sign in with agy in a terminal and retry.',
      retryable: false,
      abortImmediately: true,
    }
  }
  if (EXPLICIT_QUOTA_RE.test(trimmed)) {
    return {
      kind: 'failure',
      code: 'ACP_QUOTA_EXCEEDED',
      message: `Antigravity account or model quota is exhausted: ${sanitizeStderrLine(trimmed, 220)}`,
      retryable: false,
      abortImmediately: true,
    }
  }
  if (/\bTOS_VIOLATION\b/i.test(trimmed) || (/\bPERMISSION_DENIED\b/i.test(trimmed) && /\b(?:403|code 403)\b/i.test(trimmed))) {
    return {
      kind: 'failure',
      code: 'ACP_RPC_ERROR',
      message: `Antigravity upstream rejected the request: ${sanitizeStderrLine(trimmed, 220)}`,
      retryable: false,
      abortImmediately: true,
    }
  }
  const recognizedBanner = IN_BAND_NETWORK_ISSUE_RE.test(trimmed)
    || IN_BAND_API_ERROR_RE.test(trimmed)
    || IN_BAND_EXECUTOR_ERROR_RE.test(trimmed)
    || IN_BAND_REBUILD_FAILED_RE.test(trimmed)
  if (!recognizedBanner) return undefined

  if (/\b(?:RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|429|5\d{2})\b|network issue/i.test(trimmed)) {
    return {
      kind: 'failure',
      code: 'ACP_NETWORK_OR_PROXY',
      message: `Antigravity encountered an upstream network or rate-limit failure: ${sanitizeStderrLine(trimmed, 220)}`,
      retryable: true,
      abortImmediately: false,
    }
  }
  return {
    kind: 'failure',
    code: 'ACP_RPC_ERROR',
    message: `Antigravity executor failed: ${sanitizeStderrLine(trimmed, 220)}`,
    retryable: false,
    abortImmediately: false,
    forceRestart: IN_BAND_REBUILD_FAILED_RE.test(trimmed),
  }
}

export function sanitizeStderrLine(text, maxLen = 160) {
  if (typeof text !== 'string' || !text.trim()) return ''
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  let line = redactSecrets(lines[lines.length - 1], { maskHome: true })
    .replace(/\s+/g, ' ')
    .trim()
  if (line.length > maxLen) line = `${line.slice(0, maxLen - 1)}…`
  return line
}

export function formatAcpDiagnosticSuffix({ stderrTail = '', exitCode, exitSignal } = {}) {
  const parts = []
  if (exitCode !== undefined && exitCode !== null) parts.push(`exit ${exitCode}`)
  if (typeof exitSignal === 'string' && exitSignal) parts.push(`signal ${exitSignal}`)
  const summary = sanitizeStderrLine(stderrTail)
  if (summary) parts.push(`stderr: ${summary}`)
  return parts.length > 0 ? ` [${parts.join(' | ')}]` : ''
}

export function isNetworkOrProxyError(error, stderrTail = '') {
  const text = collectErrorText(error, stderrTail, { includeCode: true })
  return Boolean(text && NETWORK_OR_PROXY_RE.test(text))
}

export function isSessionNotFoundError(error, stderrTail = '') {
  if (error && typeof error === 'object' && 'code' in error && error.code === -32002) {
    return true
  }
  const text = collectErrorText(error, stderrTail)
  return Boolean(text && SESSION_NOT_FOUND_RE.test(text))
}

export function classifyAcpError(error, { stderrTail = '', lastSummary = '', exitCode, exitSignal } = {}) {
  if (error instanceof AntigravityError) {
    return { code: error.code, message: error.message }
  }
  const effectiveCode = exitCode ?? error?.exitCode
  const effectiveSignal = exitSignal ?? error?.exitSignal
  const diagnosticSuffix = formatAcpDiagnosticSuffix({ stderrTail, exitCode: effectiveCode, exitSignal: effectiveSignal })
  if (isAuthRequired(error)) {
    return {
      code: 'ACP_AUTH_REQUIRED',
      message: 'Antigravity CLI is not signed in. Sign in with the official agy outside DSH, then retry.',
    }
  }
  if (isSessionNotFoundError(error, stderrTail)) {
    const summary = typeof lastSummary === 'string' ? lastSummary.trim() : ''
    return {
      code: 'ACP_SESSION_NOT_FOUND',
      message: summary
        ? `Upstream Antigravity session was not found or expired. Start a new Session to continue with this summary:\n${summary}`
        : 'Upstream Antigravity session was not found or expired. Start a new Session to continue.',
    }
  }
  if (isAgyStorageFullError(error, stderrTail)) {
    return {
      code: 'ACP_STORAGE_FULL',
      message: `Antigravity could not save the turn because disk space or its local database is full. Free disk space and retry.${diagnosticSuffix}`,
    }
  }
  if (isAgyLostModelsError(error, stderrTail)) {
    return {
      code: 'ACP_MODEL_UNAVAILABLE',
      message: `Antigravity lost track of its models. Retry in this Session to restart agy and continue.${diagnosticSuffix}`,
    }
  }
  if (isTemporaryAgyRpcError(error)) {
    const rpcDetail = sanitizeStderrLine(collectErrorDataText(error?.data) || (typeof error?.message === 'string' ? error.message : ''))
    const tempSuffix = diagnosticSuffix || (rpcDetail ? ` [${rpcDetail}]` : '')
    return {
      code: 'ACP_TEMPORARY_UNAVAILABLE',
      message: `Antigravity backend is temporarily unavailable or busy. Retry in a moment.${tempSuffix}`,
    }
  }
  if (isAgyQuotaError(error, stderrTail)) {
    return {
      code: 'ACP_QUOTA_EXCEEDED',
      message: `Antigravity account or model quota is exhausted. Check quota status or switch to another model.${diagnosticSuffix}`,
    }
  }
  if (isNetworkOrProxyError(error, stderrTail)) {
    const fallbackDetail = !stderrTail && typeof error?.message === 'string' && error.message && error.message !== 'Antigravity disconnected'
      ? sanitizeStderrLine(error.message)
      : ''
    const netSuffix = diagnosticSuffix || (fallbackDetail ? ` [${fallbackDetail}]` : '')
    return {
      code: 'ACP_NETWORK_OR_PROXY',
      message: `Antigravity encountered a network, rate-limit, or upstream error. Check your network/TUN node or enable "Strip inherited proxy env vars" in Settings.${netSuffix}`,
    }
  }
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
    const rpcDetail = sanitizeStderrLine(collectErrorDataText(error.data) || (typeof error.message === 'string' ? error.message : ''))
    const rpcSuffix = diagnosticSuffix || (rpcDetail ? ` [${rpcDetail}]` : '')
    return {
      code: 'ACP_RPC_ERROR',
      message: `Antigravity rejected the ACP request (${error.code}).${rpcSuffix}`,
    }
  }
  return {
    code: 'ACP_DISCONNECTED',
    message: `Antigravity disconnected. Retry or send a message in this Session to resume.${diagnosticSuffix}`,
  }
}

export function publicError(error) {
  return classifyAcpError(error)
}
