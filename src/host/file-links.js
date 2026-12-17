const FILE_SCHEME = 'file://'
const MAX_BUFFERED_DEST_LENGTH = 4096
const MAX_REF_LABEL_LENGTH = 256

/**
 * Normalize `#L10-20` or `#l10-l20` line fragments to DSH's `#L10-L20` format.
 *
 * @param {string} hash
 * @returns {string}
 */
function normalizeLineHash(hash) {
  if (!hash) return ''
  const range = /^#L(\d+)-(?:L)?(\d+)$/i.exec(hash)
  if (range) return `#L${range[1]}-L${range[2]}`
  const single = /^#L(\d+)$/i.exec(hash)
  if (single) return `#L${single[1]}`
  return hash
}

/**
 * Convert a `file://` URI into a DSH-compatible local path (POSIX, Windows drive, or UNC).
 * Returns `null` if the input is not a valid `file://` URI.
 *
 * @param {string} raw
 * @returns {string | null}
 */
export function rewriteFileUri(raw) {
  if (typeof raw !== 'string' || !raw.slice(0, FILE_SCHEME.length).toLowerCase().startsWith(FILE_SCHEME)) {
    return null
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null

  const host = url.hostname
  let path = url.pathname || '/'
  if (host && host.toLowerCase() !== 'localhost') {
    path = `//${host}${path}`
  } else if (/^\/[a-zA-Z]:(?:\/|$)/.test(path)) {
    path = path.slice(1)
  }
  return `${path}${normalizeLineHash(url.hash)}`
}

function isFileSchemePrefix(slice) {
  const lower = slice.toLowerCase()
  return lower.length < FILE_SCHEME.length && FILE_SCHEME.startsWith(lower)
}

function isLineWhitespace(ch) {
  return ch === ' ' || ch === '\t'
}

function isAnyWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function escapeLinkLabel(text) {
  return text.replace(/[\\[\]]/g, '\\$&')
}

/**
 * Incrementally rewrite `file://` Markdown links, images, autolinks, and reference
 * definitions into local filesystem paths across arbitrary text chunks, while leaving
 * fenced code blocks and inline code spans untouched.
 */
export class MarkdownFileLinkRewriter {
  constructor() {
    this.pending = ''
    this.fence = null
    this.inlineCodeTicks = 0
    this.atLineStart = true
  }

  get hasPending() {
    return this.pending.length > 0
  }

  /**
   * @param {string} chunk
   * @returns {string}
   */
  push(chunk) {
    return this.#process(chunk, false)
  }

  /**
   * @returns {string}
   */
  flush() {
    return this.#process('', true)
  }

  #process(chunk, flush) {
    const buf = this.pending + chunk
    this.pending = ''
    let out = ''
    let i = 0

    const emit = text => {
      if (!text) return
      out += text
      this.atLineStart = text.endsWith('\n')
    }

    const hold = index => {
      this.pending = buf.slice(index)
    }

    while (i < buf.length) {
      if (this.fence) {
        if (!this.atLineStart) {
          const nl = buf.indexOf('\n', i)
          if (nl < 0) {
            emit(buf.slice(i))
            i = buf.length
            break
          }
          emit(buf.slice(i, nl + 1))
          i = nl + 1
          continue
        }

        let j = i
        while (j < buf.length && j - i < 3 && buf[j] === ' ') j++
        if (j === buf.length && !flush) {
          hold(i)
          break
        }
        let k = j
        while (k < buf.length && buf[k] === this.fence.char) k++
        if (k === buf.length && !flush && (k - j > 0 || j > i)) {
          hold(i)
          break
        }
        if (k - j >= this.fence.length) {
          let m = k
          while (m < buf.length && isLineWhitespace(buf[m])) m++
          if (m === buf.length && !flush) {
            hold(i)
            break
          }
          if (m === buf.length || buf[m] === '\n' || (buf[m] === '\r' && buf[m + 1] === '\n')) {
            const end = buf[m] === '\r' ? m + 2 : m < buf.length ? m + 1 : m
            emit(buf.slice(i, end))
            this.fence = null
            i = end
            continue
          }
          if (buf[m] === '\r' && m + 1 === buf.length && !flush) {
            hold(i)
            break
          }
        }
        const nl = buf.indexOf('\n', i)
        if (nl < 0) {
          emit(buf.slice(i))
          i = buf.length
          break
        }
        emit(buf.slice(i, nl + 1))
        i = nl + 1
        continue
      }

      if (this.inlineCodeTicks > 0) {
        const tick = buf.indexOf('`', i)
        const blank = buf.indexOf('\n\n', i)
        const blankCrlf = buf.indexOf('\r\n\r\n', i)
        const nextBlank = blank >= 0 && blankCrlf >= 0 ? Math.min(blank, blankCrlf) : Math.max(blank, blankCrlf)

        if (nextBlank >= 0 && (tick < 0 || nextBlank < tick)) {
          const skip = nextBlank === blank ? nextBlank + 2 : nextBlank + 4
          emit(buf.slice(i, skip))
          this.inlineCodeTicks = 0
          i = skip
          continue
        }
        if (tick < 0) {
          if (!flush && (buf.endsWith('\n') || buf.endsWith('\r\n'))) {
            const holdFrom = buf.endsWith('\r\n') ? buf.length - 2 : buf.length - 1
            if (holdFrom > i) emit(buf.slice(i, holdFrom))
            hold(holdFrom)
            break
          }
          emit(buf.slice(i))
          i = buf.length
          break
        }
        let end = tick
        while (end < buf.length && buf[end] === '`') end++
        if (end === buf.length && !flush) {
          emit(buf.slice(i, tick))
          hold(tick)
          break
        }
        emit(buf.slice(i, end))
        if (end - tick === this.inlineCodeTicks) this.inlineCodeTicks = 0
        i = end
        continue
      }

      if (this.atLineStart) {
        const res = this.#tryLineStart(buf, i, flush)
        if (res.action === 'hold') {
          hold(i)
          break
        }
        if (res.action === 'consumed') {
          emit(res.text)
          i = res.nextIndex
          if (res.fence) this.fence = res.fence
          continue
        }
      }

      const ch = buf[i]
      if (ch === '\n') {
        emit(ch)
        i++
        continue
      }
      if (ch === '\\') {
        if (i + 1 === buf.length) {
          if (!flush) {
            hold(i)
            break
          }
          emit(ch)
          i++
          continue
        }
        emit(buf.slice(i, i + 2))
        i += 2
        continue
      }

      if (ch === '`') {
        let end = i
        while (end < buf.length && buf[end] === '`') end++
        if (end === buf.length && !flush) {
          hold(i)
          break
        }
        this.inlineCodeTicks = end - i
        emit(buf.slice(i, end))
        i = end
        continue
      }

      if (ch === ']') {
        const res = this.#tryInlineLinkDestination(buf, i, flush)
        if (res.action === 'hold') {
          hold(i)
          break
        }
        if (res.action === 'consumed') {
          emit(res.text)
          i = res.nextIndex
          continue
        }
        emit(']')
        i++
        continue
      }

      if (ch === '<') {
        const res = this.#tryAutolink(buf, i, flush)
        if (res.action === 'hold') {
          hold(i)
          break
        }
        if (res.action === 'consumed') {
          emit(res.text)
          i = res.nextIndex
          continue
        }
        emit('<')
        i++
        continue
      }

      const nextSpecial = this.#findNextSpecial(buf, i + 1)
      if (nextSpecial < 0) {
        emit(buf.slice(i))
        i = buf.length
      } else {
        emit(buf.slice(i, nextSpecial))
        i = nextSpecial
      }
    }

    return out
  }

  #findNextSpecial(buf, start) {
    for (let i = start; i < buf.length; i++) {
      const ch = buf[i]
      if (ch === '\n' || ch === '\\' || ch === '`' || ch === ']' || ch === '<') {
        return ch === '\n' ? i + 1 : i
      }
    }
    return -1
  }

  #tryLineStart(buf, i, flush) {
    let j = i
    while (j < buf.length && j - i < 3 && buf[j] === ' ') j++
    if (j === buf.length && !flush && j > i) return { action: 'hold' }
    if (j >= buf.length) return { action: 'none' }

    const first = buf[j]
    if (first === '`' || first === '~') {
      let k = j
      while (k < buf.length && buf[k] === first) k++
      if (k === buf.length && !flush) return { action: 'hold' }
      if (k - j >= 3) {
        const nl = buf.indexOf('\n', k)
        if (nl < 0) {
          if (first === '`' && buf.indexOf('`', k) >= 0) return { action: 'none' }
          if (!flush) return { action: 'hold' }
          return {
            action: 'consumed',
            text: buf.slice(i),
            nextIndex: buf.length,
            fence: { char: first, length: k - j },
          }
        }
        const info = buf.slice(k, nl)
        if (first === '`' && info.includes('`')) return { action: 'none' }
        return {
          action: 'consumed',
          text: buf.slice(i, nl + 1),
          nextIndex: nl + 1,
          fence: { char: first, length: k - j },
        }
      }
      return { action: 'none' }
    }

    if (first === '[') {
      return this.#tryRefDefinition(buf, i, j, flush)
    }

    return { action: 'none' }
  }

  #tryRefDefinition(buf, lineStart, openBracket, flush) {
    let p = openBracket + 1
    let closeBracket = -1
    while (p < buf.length && p - openBracket <= MAX_REF_LABEL_LENGTH) {
      const ch = buf[p]
      if (ch === '\\' && p + 1 < buf.length) {
        p += 2
        continue
      }
      if (ch === '[' || ch === '\n') return { action: 'none' }
      if (ch === ']') {
        closeBracket = p
        break
      }
      p++
    }
    if (closeBracket < 0) {
      if (!flush && buf.length - openBracket <= MAX_REF_LABEL_LENGTH) return { action: 'hold' }
      return { action: 'none' }
    }
    if (closeBracket + 1 === buf.length) return flush ? { action: 'none' } : { action: 'hold' }
    if (buf[closeBracket + 1] !== ':') return { action: 'none' }

    let q = closeBracket + 2
    while (q < buf.length && isLineWhitespace(buf[q])) q++
    if (q === buf.length) return flush ? { action: 'none' } : { action: 'hold' }

    const bracketed = buf[q] === '<'
    const destStart = bracketed ? q + 1 : q
    if (destStart === buf.length) return flush ? { action: 'none' } : { action: 'hold' }

    const rest = buf.slice(destStart)
    if (!rest.slice(0, FILE_SCHEME.length).toLowerCase().startsWith(FILE_SCHEME)) {
      if (!flush && isFileSchemePrefix(rest)) return { action: 'hold' }
      return { action: 'none' }
    }

    const endRes = this.#scanDestEnd(buf, destStart, bracketed, false, flush, lineStart)
    if (endRes.action !== 'found') return endRes

    const rawUri = buf.slice(destStart, endRes.uriEnd)
    const rewritten = rewriteFileUri(rawUri)
    if (!rewritten) return { action: 'none' }

    return {
      action: 'consumed',
      text: buf.slice(lineStart, q) + rewritten,
      nextIndex: endRes.afterEnd,
    }
  }

  #tryInlineLinkDestination(buf, bracketIndex, flush) {
    if (bracketIndex + 1 === buf.length) return flush ? { action: 'none' } : { action: 'hold' }
    if (buf[bracketIndex + 1] !== '(') return { action: 'none' }

    let p = bracketIndex + 2
    while (p < buf.length && isAnyWhitespace(buf[p])) {
      p++
      if (p - bracketIndex > MAX_BUFFERED_DEST_LENGTH) return { action: 'none' }
    }
    if (p === buf.length) return flush ? { action: 'none' } : { action: 'hold' }

    const bracketed = buf[p] === '<'
    const destStart = bracketed ? p + 1 : p
    if (destStart === buf.length) return flush ? { action: 'none' } : { action: 'hold' }

    const rest = buf.slice(destStart)
    if (!rest.slice(0, FILE_SCHEME.length).toLowerCase().startsWith(FILE_SCHEME)) {
      if (!flush && isFileSchemePrefix(rest)) return { action: 'hold' }
      return { action: 'none' }
    }

    const endRes = this.#scanDestEnd(buf, destStart, bracketed, true, flush, bracketIndex)
    if (endRes.action !== 'found') return endRes

    const rawUri = buf.slice(destStart, endRes.uriEnd)
    const rewritten = rewriteFileUri(rawUri)
    if (!rewritten) return { action: 'none' }

    return {
      action: 'consumed',
      text: buf.slice(bracketIndex, p) + rewritten,
      nextIndex: endRes.afterEnd,
    }
  }

  #tryAutolink(buf, ltIndex, flush) {
    const destStart = ltIndex + 1
    if (destStart === buf.length) return flush ? { action: 'none' } : { action: 'hold' }

    const rest = buf.slice(destStart)
    if (!rest.slice(0, FILE_SCHEME.length).toLowerCase().startsWith(FILE_SCHEME)) {
      if (!flush && isFileSchemePrefix(rest)) return { action: 'hold' }
      return { action: 'none' }
    }

    let q = destStart + FILE_SCHEME.length
    while (q < buf.length && q - ltIndex < MAX_BUFFERED_DEST_LENGTH) {
      const ch = buf[q]
      if (ch === '>') {
        const rawUri = buf.slice(destStart, q)
        const rewritten = rewriteFileUri(rawUri)
        if (!rewritten) return { action: 'none' }
        return {
          action: 'consumed',
          text: `[${escapeLinkLabel(rewritten)}](${rewritten})`,
          nextIndex: q + 1,
        }
      }
      if (ch === '<' || isAnyWhitespace(ch)) return { action: 'none' }
      q++
    }
    if (!flush && q - ltIndex < MAX_BUFFERED_DEST_LENGTH) return { action: 'hold' }
    return { action: 'none' }
  }

  #scanDestEnd(buf, destStart, bracketed, requireClosingParen, flush, holdStart) {
    let q = destStart + FILE_SCHEME.length
    let parenDepth = 0
    while (q < buf.length && q - holdStart < MAX_BUFFERED_DEST_LENGTH) {
      const ch = buf[q]
      if (bracketed) {
        if (ch === '>') return { action: 'found', uriEnd: q, afterEnd: q + 1 }
        if (ch === '<' || ch === '\n' || ch === '\r') return { action: 'none' }
        if (ch === '\\' && q + 1 < buf.length) {
          q += 2
          continue
        }
        q++
        continue
      }

      if (isAnyWhitespace(ch)) return { action: 'found', uriEnd: q, afterEnd: q }
      if (requireClosingParen) {
        if (ch === '(') {
          parenDepth++
        } else if (ch === ')') {
          if (parenDepth === 0) return { action: 'found', uriEnd: q, afterEnd: q }
          parenDepth--
        }
      }
      if (ch === '\\' && q + 1 < buf.length) {
        q += 2
        continue
      }
      q++
    }

    if (q === buf.length) {
      if (!flush && q - holdStart < MAX_BUFFERED_DEST_LENGTH) return { action: 'hold' }
      if (!bracketed && !requireClosingParen) {
        return { action: 'found', uriEnd: q, afterEnd: q }
      }
    }
    return { action: 'none' }
  }
}

/**
 * Rewrite all `file://` Markdown links in a complete Markdown string.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function rewriteMarkdownFileLinks(markdown) {
  const rewriter = new MarkdownFileLinkRewriter()
  return `${rewriter.push(markdown)}${rewriter.flush()}`
}
