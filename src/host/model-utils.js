import { pathToFileURL } from 'node:url'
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

/**
 * Scale cumulative multi-step billed prompt usage down to the real instantaneous
 * ACP context occupancy (`contextUsed`) while keeping cache-hit proportions intact.
 * Returns `undefined` when scaling is unnecessary or inputs are invalid.
 */
export function scaleUsageToContextWindow(billedUsage, contextUsed) {
  if (!billedUsage || typeof billedUsage !== 'object') return undefined
  if (!isTokenCount(billedUsage.inputTokens) || !isTokenCount(billedUsage.outputTokens)) return undefined
  if (!isTokenCount(contextUsed)) return undefined
  const rawCacheRead = billedUsage.cacheReadTokens
  const rawCacheWrite = billedUsage.cacheWriteTokens
  const hasCacheRead = rawCacheRead !== undefined && isTokenCount(rawCacheRead)
  const hasCacheWrite = rawCacheWrite !== undefined && isTokenCount(rawCacheWrite)
  const billedPrompt = billedUsage.inputTokens
    + (hasCacheRead ? rawCacheRead : 0)
    + (hasCacheWrite ? rawCacheWrite : 0)
  if (billedPrompt <= contextUsed) return undefined
  const reasoningField = billedUsage.reasoningTokens !== undefined
    && isTokenCount(billedUsage.reasoningTokens)
    && billedUsage.reasoningTokens <= billedUsage.outputTokens
    ? { reasoningTokens: billedUsage.reasoningTokens }
    : {}
  if (contextUsed === 0) {
    return {
      inputTokens: 0,
      ...(hasCacheRead ? { cacheReadTokens: 0 } : {}),
      ...(hasCacheWrite ? { cacheWriteTokens: 0 } : {}),
      outputTokens: billedUsage.outputTokens,
      ...reasoningField,
      totalTokens: billedUsage.outputTokens,
    }
  }
  const scale = contextUsed / billedPrompt
  let cacheReadTokens = hasCacheRead ? Math.round(rawCacheRead * scale) : undefined
  let cacheWriteTokens = hasCacheWrite ? Math.round(rawCacheWrite * scale) : undefined
  const overflow = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) - contextUsed
  if (overflow > 0) {
    if ((cacheReadTokens ?? 0) >= (cacheWriteTokens ?? 0) && cacheReadTokens !== undefined) {
      const take = Math.min(cacheReadTokens, overflow)
      cacheReadTokens -= take
      if (overflow - take > 0 && cacheWriteTokens !== undefined) {
        cacheWriteTokens = Math.max(0, cacheWriteTokens - (overflow - take))
      }
    } else if (cacheWriteTokens !== undefined) {
      const take = Math.min(cacheWriteTokens, overflow)
      cacheWriteTokens -= take
      if (overflow - take > 0 && cacheReadTokens !== undefined) {
        cacheReadTokens = Math.max(0, cacheReadTokens - (overflow - take))
      }
    }
  }
  const inputTokens = contextUsed - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0)
  return {
    inputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    outputTokens: billedUsage.outputTokens,
    ...reasoningField,
    totalTokens: contextUsed + billedUsage.outputTokens,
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

/** A host-injected Timeline priority notice (e.g. P0 change via agent.inject). */
export function isTimelinePriorityNotice(message) {
  return message?.role === 'user' && message?.source?.kind === 'timeline-priority'
}

/** A rewind plugin marker: a DSH user/message with its own source kind. */
export function isDshRewindMarker(message) {
  return message?.role === 'user' && message?.source?.kind === 'dsh-rewind'
}

export function hasDshRewindMarker(messages) {
  return Array.isArray(messages) && messages.some(isDshRewindMarker)
}

/**
 * Antigravity ACP does not support in-place rewind: `dsh-rewind` only masks
 * the DSH transcript, while agy keeps its own context. Re-anchor the forwarded
 * cursor to the last prompt before the latest rewind marker so the next prompt
 * can continue on the same agy session; the UI shows a reminder.
 */
export function rebaseBindingAfterRewind(messages, binding, isPromptMessage = isHumanMessage) {
  if (!binding || !Array.isArray(messages)) return undefined
  let markerIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isDshRewindMarker(messages[i])) { markerIndex = i; break }
  }
  if (markerIndex < 0) return undefined

  let retainedCount = 0
  let lastRetainedId
  for (let i = 0; i < markerIndex; i += 1) {
    const message = messages[i]
    if (!isPromptMessage(message)) continue
    retainedCount += 1
    if (typeof message.id === 'string' && message.id) lastRetainedId = message.id
  }

  const next = { ...binding, forwardedUserCount: retainedCount }
  if (lastRetainedId) next.lastForwardedMessageId = lastRetainedId
  else delete next.lastForwardedMessageId
  return next
}

/**
 * First call after a legacy takeover: our binding starts with `legacyTakeover`
 * (old plugin's committed prompt ordinal). Turn that into our normal cursor so
 * the pending new prompt is the only thing sent to the adopted agy session.
 */
export function adoptLegacyTakeoverBinding(messages, binding, isPromptMessage = isHumanMessage) {
  if (!binding?.legacyTakeover) return undefined
  const prompts = Array.isArray(messages) ? messages.filter(isPromptMessage) : []
  const ordinal = binding.legacyTakeover.promptOrdinal
  let forwarded
  if (Number.isInteger(ordinal) && ordinal >= 0 && ordinal < prompts.length) forwarded = ordinal
  else forwarded = Math.max(0, prompts.length - 1)
  const next = { ...binding, forwardedUserCount: forwarded }
  const lastId = forwarded > 0 ? prompts[forwarded - 1]?.id : undefined
  if (typeof lastId === 'string' && lastId) next.lastForwardedMessageId = lastId
  else delete next.lastForwardedMessageId
  delete next.legacyTakeover
  return next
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
      // DSH emits `compact-checkpoint` (CompactionCheckpointSource). Accept the
      // older `compaction-checkpoint` spelling too for already-stored history.
      const kind = messages[i]?.source?.kind
      if (messages[i]?.role === 'user' && (kind === 'compact-checkpoint' || kind === 'compaction-checkpoint')) {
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
        matchedBy: 'compact-checkpoint',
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
        continue
      }
      if (block.type === 'file' && block.attachment) {
        const ref = block.attachment
        const name = typeof ref.name === 'string' && ref.name.trim()
          ? ref.name.trim()
          : String(ref.attachmentId ?? 'attachment')
        const bytes = typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0
          ? ref.bytes
          : undefined
        let hostPath
        try {
          hostPath = typeof attachments?.fileHostPath === 'function' ? attachments.fileHostPath(ref) : undefined
        } catch {
          hostPath = undefined
        }
        if (typeof hostPath === 'string' && hostPath.trim()) {
          flushText()
          blocks.push({
            type: 'resource_link',
            uri: pathToFileURL(hostPath.trim()).href,
            name,
            ...(bytes !== undefined ? { size: bytes } : {}),
          })
        } else {
          const sizeSuffix = bytes !== undefined ? ` (${bytes} bytes)` : ''
          pendingText.push(`[attached file: ${name}${sizeSuffix}; host path unavailable]`)
        }
      }
    }
  }
  flushText()
  return blocks
}
