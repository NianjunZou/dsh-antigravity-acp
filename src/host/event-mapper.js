import { MarkdownFileLinkRewriter } from './file-links.js'
import { isInteractionPlaceholder, ProcessTracker } from './process-updates.js'

export class EventMapper {
  constructor({ onProcessUpdate } = {}) {
    this.activeSegment = null
    this.nextIndex = 0
    this.segmentBroken = false
    this.hasEmittedText = false
    this.seenToolCallIds = new Set()
    this.onProcessUpdate = onProcessUpdate
    this.process = new ProcessTracker()
  }

  get contentIndex() {
    return this.nextIndex
  }

  get hasText() {
    if (this.hasEmittedText) return true
    return Boolean(this.activeSegment?.type === 'text' && (this.activeSegment.text || this.activeSegment.rewriter.hasPending))
  }

  update(update) {
    if (!update || typeof update !== 'object') return []
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content?.type !== 'text' || !update.content.text) return []
      const type = update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'text'
      return this.#appendChunk(type, update.content.text)
    }
    if (
      update.sessionUpdate === 'tool_call'
      || update.sessionUpdate === 'tool_call_update'
      || update.sessionUpdate === 'plan'
      || update.sessionUpdate === 'plan_update'
    ) {
      if (
        (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
        && typeof update.toolCallId === 'string'
        && update.toolCallId
        && !isInteractionPlaceholder(update)
        && !this.seenToolCallIds.has(update.toolCallId)
      ) {
        this.seenToolCallIds.add(update.toolCallId)
        if (this.activeSegment) this.segmentBroken = true
      }
      const result = this.process.consume(update)
      if (result) this.onProcessUpdate?.(result)
      return []
    }
    return []
  }

  buildLastSummary(maxBytes = 2048) {
    return this.process.buildLastSummary(maxBytes)
  }

  #closeActiveSegment(chunks) {
    const segment = this.activeSegment
    if (!segment) return
    this.activeSegment = null
    this.segmentBroken = false
    const tail = segment.rewriter.flush()
    if (tail) {
      segment.text += tail
      if (segment.type === 'text') this.hasEmittedText = true
      chunks.push(segment.type === 'text'
        ? { type: 'text-delta', index: segment.index, text: tail }
        : { type: 'reasoning-delta', index: segment.index, text: tail })
    }
    chunks.push({
      type: 'block-end',
      index: segment.index,
      block: { type: segment.type, text: segment.text },
    })
  }

  #appendChunk(type, rawText) {
    const chunks = []
    if (this.activeSegment && (this.segmentBroken || this.activeSegment.type !== type)) {
      this.#closeActiveSegment(chunks)
    }
    let segment = this.activeSegment
    if (!segment) {
      segment = { type, index: this.nextIndex++, text: '', rewriter: new MarkdownFileLinkRewriter() }
      this.activeSegment = segment
      this.segmentBroken = false
      chunks.push({ type: 'block-start', index: segment.index, blockType: type })
    }
    const text = segment.rewriter.push(rawText)
    if (text) {
      segment.text += text
      if (type === 'text') this.hasEmittedText = true
      chunks.push(type === 'text'
        ? { type: 'text-delta', index: segment.index, text }
        : { type: 'reasoning-delta', index: segment.index, text })
    }
    return chunks
  }

  end() {
    const chunks = []
    this.#closeActiveSegment(chunks)
    return chunks
  }
}

export function finishReason(reason) {
  switch (reason) {
    case 'end_turn': return { kind: 'stop' }
    case 'max_tokens': return { kind: 'max-tokens' }
    case 'cancelled': return { kind: 'aborted', failure: { code: 'ABORTED', message: 'Antigravity generation was cancelled.' } }
    case 'refusal': return { kind: 'error', failure: { code: 'ACP_REFUSAL', message: 'Antigravity refused the prompt.' } }
    default: return { kind: 'error', failure: { code: 'ACP_STOP', message: 'Antigravity ended the turn without a clean stop.' } }
  }
}
