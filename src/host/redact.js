const SENSITIVE_KEY_RE = /^(?:.*[-_])?(?:token|accessToken|refreshToken|idToken|apiKey|apikey|secret|password|passwd|authorization|cookie|setCookie|credential|credentials|privateKey|clientSecret)$/i

/**
 * Redact bearer tokens, query secrets, inline credentials, and known API key
 * prefixes from a text string while preserving workspace paths and formatting.
 */
export function redactSecrets(text, { maskHome = false } = {}) {
  if (typeof text !== 'string' || !text) return ''
  let out = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|token|auth|secret|sig|signature|password)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b((?:access_|refresh_|api_)?(?:token|api_?key|secret|password|authorization|cookie|session_?id))\s*[:=]\s*(['"]?)[^\s,;'"}\]]+\2/gi, '$1=[REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,})/g, '[REDACTED]')
  if (maskHome) {
    out = out
      .replace(/(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+/g, '~')
      .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, '~')
  }
  return out
}

export function clipUtf8(text, maxBytes) {
  if (typeof text !== 'string' || !text) return ''
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = maxBytes >= 16 ? '\n…[truncated]' : '…'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let out = ''
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > budget) break
    out += ch
    used += size
  }
  return out ? `${out.trimEnd()}${suffix}` : suffix.slice(0, maxBytes)
}

export function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/**
 * Recursively clone, redact sensitive keys/strings, and bound JSON values so
 * persisted tool payloads remain lossless JSON without leaking credentials.
 */
export function redactJsonValue(
  value,
  { maxStringBytes = 4096, maxDepth = 5, maxKeys = 40, maxItems = 30 } = {},
  depth = 0,
  seen = new WeakSet(),
) {
  if (value === null || value === undefined) return value === null ? null : undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') return clipUtf8(redactSecrets(value), maxStringBytes)
  if (typeof value !== 'object') return clipUtf8(redactSecrets(String(value)), maxStringBytes)
  if (seen.has(value)) return '[Circular]'
  if (depth >= maxDepth) return '[Truncated]'

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const limit = Math.min(value.length, maxItems)
      const out = []
      for (let i = 0; i < limit; i += 1) {
        const next = redactJsonValue(value[i], { maxStringBytes, maxDepth, maxKeys, maxItems }, depth + 1, seen)
        out.push(next === undefined ? null : next)
      }
      if (value.length > limit) out.push(`… (${value.length - limit} more items)`)
      return out
    }
    const entries = Object.entries(value)
    const out = {}
    let count = 0
    for (const [key, entryVal] of entries) {
      if (count >= maxKeys) {
        out.__truncatedKeys = entries.length - count
        break
      }
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]'
        count += 1
        continue
      }
      const next = redactJsonValue(entryVal, { maxStringBytes, maxDepth, maxKeys, maxItems }, depth + 1, seen)
      if (next !== undefined) {
        out[key] = next
        count += 1
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function boundJsonValue(value, maxBytes) {
  if (value === undefined) return undefined
  const clean = redactJsonValue(value)
  if (clean === undefined) return undefined
  if (jsonBytes(clean) <= maxBytes) return clean
  for (const strCap of [2048, 1024, 512, 256]) {
    const shrunk = redactJsonValue(value, { maxStringBytes: strCap, maxDepth: 4, maxKeys: 24, maxItems: 16 })
    if (jsonBytes(shrunk) <= maxBytes) return shrunk
  }
  const serialized = typeof clean === 'string' ? clean : JSON.stringify(clean)
  return clipUtf8(serialized, maxBytes)
}
