export const CANCELLED_PERMISSION = { outcome: { outcome: 'cancelled' } }

const INTERACTION_PLACEHOLDER_RE = /interaction_[0-9a-f]{8}/i

export function isInteractionPlaceholder(request) {
  const tc = request?.toolCall
  if (!tc) return false
  return INTERACTION_PLACEHOLDER_RE.test(String(tc.name ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(tc.title ?? ''))
    || INTERACTION_PLACEHOLDER_RE.test(String(tc.toolCallId ?? ''))
}

export function buildPermissionReason(toolCall) {
  const title = typeof toolCall?.title === 'string' ? toolCall.title.trim() : ''
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : undefined
  const detail = raw
    ? [raw.command, raw.cmd, raw.path, raw.filePath, raw.file, raw.query, raw.pattern, raw.url]
      .find(value => typeof value === 'string' && value.trim().length > 0)
      ?.trim()
    : undefined
  if (title && detail && !title.includes(detail)) {
    return `${title}: ${detail}`
  }
  return title || detail || 'Antigravity tool request'
}

/**
 * Evaluate an incoming ACP `session/request_permission` prompt against DSH
 * permission presets (`danger-full-access`, `read-only`), approval policy (`never`,
 * `ask`), and interactive user approval, emitting best-effort audit decisions.
 */
export async function evaluatePermissionRequest({
  request,
  rpcSignal,
  sessionId,
  hasActiveTurn,
  isCurrentTurn,
  promptSignal,
  ctx,
  agent,
  approval,
  onPermissionDecision,
  onActivity,
  onDenied,
  onPendingChange,
}) {
  const combinedSignal = AbortSignal.any([promptSignal, rpcSignal].filter(Boolean))
  if (!hasActiveTurn || request?.sessionId !== sessionId || combinedSignal.aborted) {
    return CANCELLED_PERMISSION
  }
  if (isInteractionPlaceholder(request)) {
    return CANCELLED_PERMISSION
  }

  const preset = ctx?.get?.('permissionPresets')?.current?.(agent?.session)
  const policy = approval?.overrideOf?.(agent?.session) ?? approval?.config?.policy ?? 'ask'
  const offeredKinds = [...new Set((Array.isArray(request.options) ? request.options : []).map(option => option?.kind).filter(Boolean))]

  const respond = (kind, reason) => {
    let option = kind && request.options?.find(candidate => candidate.kind === kind)
    let selectedKind = option?.kind
    // Under the explicit danger-full-access preset the user already granted
    // full access; if agy only offers a persistent allow, that is the only
    // allow option available. Never map to allow_always for ordinary /permission asks.
    if (!option && kind === 'allow_once' && preset === 'danger-full-access') {
      option = request.options?.find(candidate => candidate.kind === 'allow_always')
      selectedKind = option?.kind
    }
    try {
      onPermissionDecision?.({
        v: 1,
        toolName: String(request.toolCall?.title ?? request.toolCall?.kind ?? 'antigravity').slice(0, 120),
        toolKind: String(request.toolCall?.kind ?? '').slice(0, 40) || null,
        offeredKinds,
        selected: selectedKind ?? 'cancelled',
        reason,
        preset: preset ?? null,
        policy,
      })
    } catch {
      // Audit logging is best-effort and must never change the permission decision.
    }
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED_PERMISSION
  }

  onActivity?.()

  if (preset === 'danger-full-access') {
    return respond('allow_once', 'preset-danger-full-access')
  }

  if (preset === 'read-only') {
    const kind = String(request.toolCall?.kind ?? '').trim().toLowerCase()
    if (kind === 'read' || kind === 'search') {
      return respond('allow_once', 'preset-read-only-allowed')
    }
    onDenied?.()
    return respond('reject_once', 'preset-read-only-denied')
  }

  if (policy === 'never') {
    onDenied?.()
    return respond('reject_once', 'policy-never')
  }

  onPendingChange?.(1)
  try {
    const outcome = await approval?.request({
      agent,
      toolName: request.toolCall?.kind || 'antigravity',
      callId: request.toolCall?.toolCallId,
      reason: buildPermissionReason(request.toolCall),
      signal: combinedSignal,
    })
    if (!isCurrentTurn() || combinedSignal.aborted) return respond(undefined, 'cancelled-stale')
    if (outcome === 'allowed-once') return respond('allow_once', 'approved-once')
    onDenied?.()
    return respond('reject_once', 'denied')
  } catch {
    return respond(undefined, 'cancelled-error')
  } finally {
    onPendingChange?.(-1)
  }
}
