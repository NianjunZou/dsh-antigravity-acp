import { redactSecrets } from './redact.js'

export class AntigravityError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'AntigravityError'
    this.code = code
  }
}

function collectErrorText(error, stderrTail = '', { includeCode = false } = {}) {
  const parts = []
  if (typeof error === 'string') {
    parts.push(error)
  } else if (error && typeof error === 'object') {
    if (typeof error.message === 'string') parts.push(error.message)
    if (typeof error.errorMessage === 'string') parts.push(error.errorMessage)
    if (typeof error.cause?.message === 'string') parts.push(error.cause.message)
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
    const rpcDetail = sanitizeStderrLine(typeof error.message === 'string' ? error.message : '')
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
