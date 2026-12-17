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

const NETWORK_OR_PROXY_RE = /\b400\b|bad\s*request|region|geo|ip\s*drift|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket\s*hang\s*up|EOF|proxy|TLS|SSL|fetch\s*failed/i
const SESSION_NOT_FOUND_RE = /session\s+(not\s+found|expired|unknown|does\s+not\s+exist|invalid)|unknown\s+session/i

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

export function classifyAcpError(error, { stderrTail = '', lastSummary = '' } = {}) {
  if (error instanceof AntigravityError) {
    return { code: error.code, message: error.message }
  }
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
    return {
      code: 'ACP_NETWORK_OR_PROXY',
      message: 'Antigravity encountered a network, IP, or proxy error. Check your network/TUN node or enable "Strip inherited proxy env vars" in Settings.',
    }
  }
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
    return {
      code: 'ACP_RPC_ERROR',
      message: `Antigravity rejected the ACP request (${error.code}).`,
    }
  }
  return {
    code: 'ACP_DISCONNECTED',
    message: 'Antigravity disconnected. Reopen the Session and retry.',
  }
}

export function publicError(error) {
  return classifyAcpError(error)
}
