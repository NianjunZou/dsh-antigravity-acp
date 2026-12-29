function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function formatQuestionText(prop, key, topMessage) {
  if (typeof prop?.description === 'string' && prop.description.trim()) return prop.description.trim()
  if (typeof prop?.title === 'string' && prop.title.trim()) return prop.title.trim()
  return topMessage || key
}

function formatHeaderText(prop, key) {
  if (typeof prop?.title === 'string' && prop.title.trim()) return prop.title.trim()
  return key
}

function mapEnumOptions(entries) {
  const options = []
  const labelToConst = new Map()
  for (const entry of entries) {
    if (isPlainObject(entry) && typeof entry.const === 'string') {
      const label = (typeof entry.title === 'string' && entry.title.trim()) ? entry.title.trim() : entry.const
      options.push({
        label,
        ...(typeof entry.description === 'string' && entry.description.trim()
          ? { description: entry.description.trim() }
          : {}),
      })
      labelToConst.set(label, entry.const)
    } else if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      const label = String(entry)
      options.push({ label })
      labelToConst.set(label, entry)
    }
  }
  return { options, labelToConst }
}

/**
 * Translate an ACP `elicitation/create` (`mode: 'form'`) request into DSH
 * `userQuestions.ask()` items plus reverse-mapping metadata.
 */
export function elicitationToUserQuestions(request) {
  if (!request || request.mode !== 'form') return null
  const schema = isPlainObject(request.requestedSchema) ? request.requestedSchema : undefined
  const properties = isPlainObject(schema?.properties) ? schema.properties : undefined
  const entries = properties ? Object.entries(properties) : []
  const topMessage = typeof request.message === 'string' ? request.message.trim() : ''
  const schemaDesc = typeof schema?.description === 'string' ? schema.description.trim() : ''

  if (entries.length === 0) {
    return {
      isConfirmOnly: true,
      metas: [],
      questions: [{
        id: '__confirm__',
        header: 'Confirm',
        question: topMessage || schemaDesc || 'Confirm action?',
        options: [{ label: 'Confirm' }, { label: 'Decline' }],
      }],
    }
  }

  const questions = []
  const metas = []
  entries.forEach(([key, rawProp], idx) => {
    const prop = isPlainObject(rawProp) ? rawProp : {}
    const header = formatHeaderText(prop, key)
    const question = formatQuestionText(prop, key, topMessage)
    const detail = idx === 0
      ? [topMessage, schemaDesc].find(candidate => candidate && candidate !== question)
      : undefined
    const item = {
      id: key,
      header,
      question,
      ...(detail ? { detail } : {}),
    }
    const meta = { id: key, kind: 'string', labelToConst: new Map() }

    if (prop.type === 'string' && Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
      const mapped = mapEnumOptions(prop.oneOf)
      item.options = mapped.options
      meta.labelToConst = mapped.labelToConst
    } else if (prop.type === 'string' && Array.isArray(prop.enum) && prop.enum.length > 0) {
      const mapped = mapEnumOptions(prop.enum)
      item.options = mapped.options
      meta.labelToConst = mapped.labelToConst
    } else if (prop.type === 'array') {
      meta.kind = 'array'
      item.multiSelect = true
      const rawItems = isPlainObject(prop.items) ? prop.items : undefined
      if (Array.isArray(rawItems?.anyOf) && rawItems.anyOf.length > 0) {
        const mapped = mapEnumOptions(rawItems.anyOf)
        item.options = mapped.options
        meta.labelToConst = mapped.labelToConst
      } else if (Array.isArray(rawItems?.enum) && rawItems.enum.length > 0) {
        const mapped = mapEnumOptions(rawItems.enum)
        item.options = mapped.options
        meta.labelToConst = mapped.labelToConst
      }
    } else if (prop.type === 'boolean') {
      meta.kind = 'boolean'
      item.options = [{ label: 'Yes' }, { label: 'No' }]
    } else if (prop.type === 'integer') {
      meta.kind = 'integer'
    } else if (prop.type === 'number') {
      meta.kind = 'number'
    } else {
      meta.kind = 'string'
    }

    questions.push(item)
    metas.push(meta)
  })

  return { isConfirmOnly: false, questions, metas }
}

/**
 * Translate a DSH `AskUserQuestionAnswer` back into an ACP
 * `CreateElicitationResponse`.
 */
export function userQuestionsAnswerToElicitation(answer, mapping) {
  const answers = Array.isArray(answer?.answers) ? answer.answers : []
  if (mapping?.isConfirmOnly) {
    const item = answers.find(entry => entry?.id === '__confirm__')
    const picked = item?.selected?.[0]
    if (picked === 'Confirm') return { action: 'accept', content: {} }
    if (picked === 'Decline') return { action: 'decline' }
    return { action: 'cancel' }
  }

  const content = {}
  for (const meta of mapping?.metas ?? []) {
    const item = answers.find(entry => entry?.id === meta.id)
    if (!item) continue
    const selected = Array.isArray(item.selected) ? item.selected : []
    const custom = typeof item.custom === 'string' ? item.custom : undefined

    if (meta.kind === 'boolean') {
      const raw = (custom !== undefined && custom.trim() ? custom.trim() : selected[0] ?? '').toLowerCase()
      if (raw === 'yes' || raw === 'true' || raw === '1') content[meta.id] = true
      else if (raw === 'no' || raw === 'false' || raw === '0') content[meta.id] = false
      continue
    }

    if (meta.kind === 'array') {
      const values = selected.map(label => (meta.labelToConst.has(label) ? meta.labelToConst.get(label) : label))
      if (custom !== undefined && custom.trim()) {
        for (const piece of custom.split(',').map(part => part.trim()).filter(Boolean)) {
          values.push(piece)
        }
      }
      if (values.length > 0 || selected.length === 0) content[meta.id] = values
      continue
    }

    if (meta.kind === 'number' || meta.kind === 'integer') {
      const raw = (custom !== undefined && custom.trim() !== '') ? custom.trim() : selected[0]
      const parsed = Number(raw)
      if (raw !== undefined && raw !== '' && Number.isFinite(parsed)) {
        content[meta.id] = meta.kind === 'integer' ? Math.trunc(parsed) : parsed
      }
      continue
    }

    if (custom !== undefined && custom !== '') {
      content[meta.id] = custom
    } else if (selected.length > 0) {
      const label = selected[0]
      content[meta.id] = meta.labelToConst.has(label) ? meta.labelToConst.get(label) : label
    }
  }
  return { action: 'accept', content }
}

/**
 * Evaluate an incoming ACP `elicitation/create` request via DSH's native
 * `ctx.userQuestions.ask()` service. Never blocks subagents or missing UIs.
 */
export async function evaluateElicitationRequest({
  request,
  rpcSignal,
  sessionId,
  hasActiveTurn,
  isCurrentTurn,
  promptSignal,
  ctx,
  agent,
  onActivity,
  onPendingChange,
}) {
  const signals = [promptSignal, rpcSignal].filter(Boolean)
  const combinedSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined
  if (!hasActiveTurn || (request?.sessionId && request.sessionId !== sessionId) || combinedSignal?.aborted) {
    return { action: 'cancel' }
  }
  if (request?.mode !== 'form') {
    return { action: 'decline' }
  }
  const userQuestions = ctx?.get?.('userQuestions')
  if (typeof userQuestions?.ask !== 'function' || !agent || agent?.session?.header?.origin === 'subagent') {
    return { action: 'decline' }
  }
  const mapping = elicitationToUserQuestions(request)
  if (!mapping) return { action: 'decline' }

  onActivity?.()
  onPendingChange?.(1)
  try {
    const answer = await userQuestions.ask({
      questions: mapping.questions,
      agent,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
    })
    if (!isCurrentTurn() || combinedSignal?.aborted) return { action: 'cancel' }
    return userQuestionsAnswerToElicitation(answer, mapping)
  } catch (error) {
    if (error?.code === 'NO_PROVIDER' || error?.code === 'DELEGATED_CALLER') {
      return { action: 'decline' }
    }
    return { action: 'cancel' }
  } finally {
    onPendingChange?.(-1)
  }
}
