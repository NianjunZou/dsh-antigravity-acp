import { LlmError, offloadedImageText, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

export const MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TURN_IMAGE_BASE64_BYTES = 20 * 1024 * 1024

export function optionEntries(option) {
  return (option?.options ?? []).flatMap(entry =>
    'value' in entry ? [entry] : (entry.options ?? []),
  )
}

export function optionValues(option) {
  return optionEntries(option).map(entry => entry.value)
}

export function reasoningMetadata(option) {
  const efforts = optionEntries(option).map(entry => ({
    id: ReasoningEffortId(entry.value),
    name: entry.name || entry.value,
  }))
  // DSH 0.3.0-rc.3 rejects LlmResolvedModelInfo.reasoning with an empty efforts list;
  // "no selectable efforts" is expressed by leaving reasoning undefined.
  if (efforts.length === 0) return undefined
  return {
    efforts,
    ...(option?.currentValue && efforts.some(item => item.id === option.currentValue)
      ? { defaultEffort: ReasoningEffortId(option.currentValue) }
      : {}),
  }
}

function isTokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

const ESTIMATE_CHARS_PER_TOKEN = 4
const ESTIMATE_BLOCK_OVERHEAD = 4
const ESTIMATE_ROLE_OVERHEAD = 4

export function estimateAssistantBlocksTokens(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return 0
  let tokens = 0
  for (const block of blocks) {
    if (block?.type === 'text' || block?.type === 'reasoning') {
      tokens += Math.ceil((block.text?.length ?? 0) / ESTIMATE_CHARS_PER_TOKEN) + ESTIMATE_BLOCK_OVERHEAD
    } else if (block?.type === 'tool-call') {
      tokens += Math.ceil((block.name?.length ?? 0) / ESTIMATE_CHARS_PER_TOKEN)
        + Math.ceil((block.arguments?.length ?? 0) / ESTIMATE_CHARS_PER_TOKEN)
        + ESTIMATE_BLOCK_OVERHEAD
    } else {
      tokens += Math.ceil(JSON.stringify(block).length / ESTIMATE_CHARS_PER_TOKEN) + ESTIMATE_BLOCK_OVERHEAD
    }
  }
  return tokens + ESTIMATE_ROLE_OVERHEAD
}

export function normalizeAcpUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  if (!isTokenCount(raw.inputTokens) || !isTokenCount(raw.outputTokens)) return undefined
  const cacheReadTokens = isTokenCount(raw.cachedReadTokens) ? raw.cachedReadTokens : undefined
  const cacheWriteTokens = isTokenCount(raw.cachedWriteTokens) ? raw.cachedWriteTokens : undefined
  const reasoningTokens = isTokenCount(raw.thoughtTokens) && raw.thoughtTokens <= raw.outputTokens
    ? raw.thoughtTokens
    : undefined
  const totalTokens = isTokenCount(raw.totalTokens) ? raw.totalTokens : undefined

  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

export function buildContextPressureUsage(contextUsed, replyEstimate = 0, outputTokens = 0) {
  if (!isTokenCount(contextUsed)) return undefined
  const offset = isTokenCount(replyEstimate) ? replyEstimate : 0
  const output = isTokenCount(outputTokens) ? outputTokens : 0
  return {
    inputTokens: Math.max(0, contextUsed - offset),
    outputTokens: output,
  }
}

export function isHumanMessage(message) {
  if (message.role !== 'user') return false
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * A message relayed from a delegating agent (DSH subagent delegation prompt).
 * Subagent sessions receive their task as an `agent-message` user message.
 */
export function isAgentMessage(message) {
  if (message?.role !== 'user') return false
  return message.source?.kind === 'agent-message'
}

export function isSubagentSession(agent, ctx) {
  try {
    const header = agent?.session?.header
    if (header?.origin === 'subagent') return true
    if (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0) return true
  } catch {
    // Fall through to the subagent service lookup.
  }
  try {
    const subagents = ctx?.get?.('subagents')
    if (!subagents || typeof subagents.rootOf !== 'function' || !agent) return false
    return subagents.rootOf(agent) !== agent
  } catch {
    return false
  }
}

export function pendingUserMessages(messages, forwardedHumanCount, isPromptMessage = isHumanMessage) {
  const pending = []
  let humansRemaining = messages.filter(isPromptMessage).length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'assistant' && humansRemaining <= forwardedHumanCount) break
    if (message.role !== 'user') continue
    if (isPromptMessage(message)) {
      if (humansRemaining <= forwardedHumanCount) break
      humansRemaining -= 1
    }
    pending.unshift(message)
  }
  return pending
}

function slicePendingAfter(messages, anchorIdx, isPromptMessage) {
  let firstPromptIdx = -1
  for (let i = anchorIdx + 1; i < messages.length; i += 1) {
    if (isPromptMessage(messages[i])) {
      firstPromptIdx = i
      break
    }
  }
  if (firstPromptIdx < 0) return []
  let lastAssistantIdx = -1
  for (let i = firstPromptIdx - 1; i > anchorIdx; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }
  const start = lastAssistantIdx >= 0 ? lastAssistantIdx + 1 : firstPromptIdx
  return messages.slice(start).filter(m => m?.role === 'user')
}

export function resolvePendingMessages(messages, binding, isPromptMessage = isHumanMessage) {
  if (!binding || (binding.forwardedUserCount === 0 && !binding.lastForwardedMessageId)) {
    const pending = pendingUserMessages(messages, 0, isPromptMessage)
    return {
      pending,
      pendingPrompts: pending.filter(isPromptMessage),
      diverged: false,
      matchedBy: 'initial',
    }
  }

  if (binding.lastForwardedMessageId) {
    const idx = messages.findIndex(m => m?.id === binding.lastForwardedMessageId)
    if (idx >= 0) {
      const pending = slicePendingAfter(messages, idx, isPromptMessage)
      return {
        pending,
        pendingPrompts: pending.filter(isPromptMessage),
        diverged: false,
        matchedBy: 'message-id',
      }
    }
    let cpIdx = -1
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user' && messages[i]?.source?.kind === 'compaction-checkpoint') {
        cpIdx = i
        break
      }
    }
    if (cpIdx >= 0) {
      const pending = slicePendingAfter(messages, cpIdx, isPromptMessage)
      return {
        pending,
        pendingPrompts: pending.filter(isPromptMessage),
        diverged: false,
        matchedBy: 'compaction-checkpoint',
      }
    }
    return {
      pending: [],
      pendingPrompts: [],
      diverged: true,
      matchedBy: 'diverged',
    }
  }

  const userMessages = messages.filter(isPromptMessage)
  if (userMessages.length < binding.forwardedUserCount) {
    return {
      pending: [],
      pendingPrompts: [],
      diverged: true,
      matchedBy: 'diverged',
    }
  }
  const pending = pendingUserMessages(messages, binding.forwardedUserCount, isPromptMessage)
  return {
    pending,
    pendingPrompts: pending.filter(isPromptMessage),
    diverged: false,
    matchedBy: 'count-fallback',
  }
}

export function hasActiveImages(messages) {
  return messages.some(message =>
    message.content.some(block => block.type === 'image' && block.offloaded !== true),
  )
}

function utilityImageSummary(attachment) {
  const label = attachment?.name || attachment?.attachmentId || 'image'
  const details = [
    attachment?.width && attachment?.height ? `${attachment.width}x${attachment.height}` : undefined,
    attachment?.mediaType,
  ].filter(Boolean).join(', ')
  return details ? `[image: ${label} (${details})]` : `[image: ${label}]`
}

function utilityMessageText(message) {
  return message.content.flatMap(block => {
    if (block.type === 'text' && block.text.trim()) return [block.text]
    if (block.type === 'image') return [utilityImageSummary(block.attachment)]
    return []
  }).join('\n\n')
}

export function utilityPrompt(options) {
  const system = options.system ?? options.messages.find(message => message.role === 'system')?.content
    ?.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
  const messages = options.messages.flatMap(message => {
    if (message.role === 'system') return []
    const text = utilityMessageText(message)
    return text ? `${message.role.toUpperCase()}:\n${text}` : []
  })
  return [system && `SYSTEM:\n${system}`, ...messages].filter(Boolean).join('\n\n')
}

async function readImagePayload(attachments, ref, imageTarget, signal) {
  if (!attachments) {
    throw new LlmError('Antigravity image attachments require the DSH attachment service.', 'ACP_ATTACHMENTS_UNAVAILABLE')
  }
  let raw
  let mimeType
  if (typeof attachments.readImageRequest === 'function') {
    const version = await attachments.readImageRequest(ref, imageTarget(ref), signal)
    raw = version?.data
    mimeType = version?.mediaType ?? ref?.mediaType
  } else if (typeof attachments.readImage === 'function') {
    const stored = await attachments.readImage(ref, signal)
    raw = stored?.data
    mimeType = stored?.ref?.mediaType ?? ref?.mediaType
  } else {
    throw new LlmError('The DSH attachment service does not expose an image reader.', 'ACP_ATTACHMENTS_UNAVAILABLE')
  }
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0 || typeof mimeType !== 'string' || !mimeType.trim()) {
    throw new LlmError('The attached image payload from DSH storage is invalid or empty.', 'ACP_ATTACHMENT_READ_FAILED')
  }
  return {
    mimeType,
    data: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64'),
  }
}

export async function buildPromptBlocks(messages, {
  attachments,
  imageTarget,
  maxBase64Bytes = MAX_TURN_IMAGE_BASE64_BYTES,
  signal,
}) {
  const blocks = []
  let pendingText = []
  let totalImageBase64Bytes = 0
  const flushText = () => {
    if (!pendingText.length) return
    blocks.push({ type: 'text', text: pendingText.join('\n\n') })
    pendingText = []
  }
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text.trim()) pendingText.push(block.text)
        continue
      }
      if (block.type === 'image') {
        if (block.offloaded === true) {
          pendingText.push(offloadedImageText(block.attachment))
          continue
        }
        flushText()
        const image = await readImagePayload(attachments, block.attachment, imageTarget, signal)
        totalImageBase64Bytes += image.data.length
        if (totalImageBase64Bytes > maxBase64Bytes) {
          throw new LlmError(
            'The attached images exceed Antigravity’s per-turn size limit. Send fewer or smaller images.',
            'ACP_IMAGE_TOO_LARGE',
          )
        }
        blocks.push({ type: 'image', mimeType: image.mimeType, data: image.data })
      }
    }
  }
  flushText()
  return blocks
}
