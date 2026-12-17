import { MarkdownFileLinkRewriter } from './file-links.js'
import { ProcessTracker } from './process-updates.js'

export class EventMapper {
  constructor({ onProcessUpdate } = {}) {
    this.blocks = new Map()
    this.onProcessUpdate = onProcessUpdate
    this.process = new ProcessTracker()
  }

  get hasText() {
    const block = this.blocks.get('text')
    return Boolean(block && (block.text || block.rewriter.hasPending))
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
      const result = this.process.consume(update)
      if (result) this.onProcessUpdate?.(result)
      return []
    }
    return []
  }

  buildLastSummary(maxBytes = 2048) {
    return this.process.buildLastSummary(maxBytes)
  }

  #appendChunk(type, rawText) {
    const chunks = []
    let block = this.blocks.get(type)
    if (!block) {
      block = { index: this.blocks.size, text: '', rewriter: new MarkdownFileLinkRewriter() }
      this.blocks.set(type, block)
      chunks.push({ type: 'block-start', index: block.index, blockType: type })
    }
    const text = block.rewriter.push(rawText)
    if (text) {
      block.text += text
      chunks.push(type === 'text'
        ? { type: 'text-delta', index: block.index, text }
        : { type: 'reasoning-delta', index: block.index, text })
    }
    return chunks
  }

  end() {
    const chunks = []
    for (const [type, block] of this.blocks) {
      const tail = block.rewriter.flush()
      if (tail) {
        block.text += tail
        chunks.push(type === 'text'
          ? { type: 'text-delta', index: block.index, text: tail }
          : { type: 'reasoning-delta', index: block.index, text: tail })
      }
      chunks.push({
        type: 'block-end',
        index: block.index,
        block: { type, text: block.text },
      })
    }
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
