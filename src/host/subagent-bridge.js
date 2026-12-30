import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { bridgeCallSnapshot } from './acp-snapshots.js'
import { parseModelRoute } from './config.js'
import { openLoopbackMcpServer } from './loopback-mcp-server.js'

const MCP_NAME = 'dsh_subagents'
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_RESULT_CHARS = 12 * 1024
const MAX_CHILDREN = 64
const MAX_TOOL_CALLS = 16
const MAX_WAIT_MS = 10_000
const MAX_BRIDGE_DEPTH = 2
const NATIVE_BACKEND = 'spawn'

export const DSH_SUBAGENT_SYSTEM_PROMPT_APPEND = [
  'DSH One-Context Subagent Policy:',
  '- When delegating work to a subagent, ALWAYS use the DSH MCP tools (`mcp_dsh_subagents_list_dsh_models`, `mcp_dsh_subagents_start_subagent`, `mcp_dsh_subagents_send_subagent_message`, `mcp_dsh_subagents_subagent_status`) so every child runs as a visible DSH Session in the unified context tree — whether targeting another provider (e.g. DeepSeek Flash / dsf-1214) or another Antigravity model (e.g. antigravity-acp/gemini-4-hydrogen).',
  '- Do NOT call Antigravity built-in `invoke_subagent`, `define_subagent`, `manage_subagents`, `run_workflow`, or `swarm` unless the user explicitly asks for an internal Antigravity-only subagent; internal subagents are hidden from DSH and consume extra Antigravity quota.',
  '- For small direct reads, searches, or edits that fit cleanly in this turn, execute them directly instead of spawning a subagent.',
].join('\n')

const text = max => z.string().min(1).max(max).refine(value => value.trim().length > 0)
const childId = z.uuid()

const tools = {
  list_dsh_models: {
    description: 'List all currently registered DSH model providers, model IDs, and supported reasoning efforts so start_subagent can target any DSH model.',
    input: z.strictObject({
      provider: z.string().min(1).max(120).optional(),
    }),
  },
  start_subagent: {
    description: 'Preferred subagent delegation tool in DSH. Start a visible DSH child Session in the current workspace (registered in the DSH subagent tree so the user can inspect the full session transcript) targeting any model from list_dsh_models — including DeepSeek/other DSH models or Antigravity models (e.g. antigravity-acp/gemini-4-hydrogen).',
    input: z.strictObject({
      description: text(120),
      prompt: text(24_000),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine(value => value !== 'lead').optional(),
      provider: z.string().min(1).max(120).optional(),
      model: z.string().min(1).max(160).optional(),
      reasoningEffort: z.string().min(1).max(40).optional(),
    }),
  },
  send_subagent_message: {
    description: 'Continue an idle child previously started by this session. Returns a delivery receipt. Call subagent_status to collect the result.',
    input: z.strictObject({ childId, message: text(24_000) }),
  },
  subagent_status: {
    description: 'Read a child’s current status and bounded final reply for its latest activation. Optionally wait up to 10 seconds for a pending reply.',
    input: z.strictObject({ childId, waitMs: z.number().int().min(0).max(MAX_WAIT_MS).optional() }),
  },
}

const toolList = Object.entries(tools).map(([name, { description, input }]) => {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: 'input' })
  return {
    name,
    description,
    inputSchema,
    _meta: { 'antigravity/alwaysLoad': true },
  }
})

class BridgeError extends Error {}

function toolResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  }
}

function finalText(blocks) {
  let out = ''
  for (const block of blocks ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue
    const available = MAX_RESULT_CHARS - out.length
    const prefix = out ? '\n\n' : ''
    if (prefix.length + block.text.length > available) {
      const remaining = (prefix + block.text.slice(0, available)).slice(0, available)
      return { text: out + remaining, truncated: true }
    }
    out += prefix + block.text
  }
  return { text: out }
}

function settle(record, stopReason, output, store) {
  record.status = 'settled'
  const summary = store?.snapshotBinding?.(record.childId)?.lastSummary
  record.result = {
    stopReason,
    ...finalText(output),
    ...(summary ? { executionSummary: summary } : {}),
  }
  for (const ready of record.waiters) ready()
}

function waitForResult(record, ms, signal) {
  if (record.status === 'settled' || !ms) return
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      record.waiters.delete(ready)
      signal.removeEventListener('abort', abort)
    }
    const ready = () => { finish(); resolve() }
    const abort = () => { finish(); reject(signal.reason) }
    const timer = setTimeout(ready, ms)
    record.waiters.add(ready)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function statusOf(record) {
  return {
    childId: record.childId,
    name: record.name,
    route: record.route,
    status: record.status === 'settled' ? record.status : 'running',
    ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
    ...(record.result ?? {}),
  }
}

async function listAllDshModels(llm, filterProvider) {
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  const targetProviders = filterProvider
    ? providers.filter(item => item.id === filterProvider)
    : providers
  const results = []
  for (const providerInfo of targetProviders) {
    try {
      const models = await llm.listModels(providerInfo.id)
      results.push({
        provider: providerInfo.id,
        name: providerInfo.name || providerInfo.id,
        models: (models ?? []).map(model => ({
          id: model.id,
          name: model.name || model.id,
          reasoningEfforts: (model.reasoning?.efforts ?? []).map(effort => effort.id),
          ...(model.reasoning?.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
        })),
      })
    } catch {
      // Skip failing provider without breaking the remaining catalog.
    }
  }
  return results
}

function resolveRequestedRoute(input, defaultRoute, agent) {
  if (input.provider || input.model) {
    if (!input.provider || !input.model) {
      throw new BridgeError('Both provider and model are required when specifying an explicit subagent model.')
    }
    return {
      provider: input.provider.trim(),
      model: input.model.trim(),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
    }
  }
  if (defaultRoute) {
    return {
      provider: defaultRoute.provider,
      model: defaultRoute.model,
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
    }
  }
  const current = agent.model?.current?.()
  if (current?.provider && current?.model) {
    return {
      provider: current.provider,
      model: current.model,
      ...(input.reasoningEffort
        ? { reasoningEffort: input.reasoningEffort.trim() }
        : current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    }
  }
  throw new BridgeError('No subagent model specified and no default model is active. Pass provider and model from list_dsh_models.')
}

/**
 * Host-owned loopback HTTP MCP bridge enabling Antigravity sessions to list and
 * delegate tasks to ANY registered DSH model provider/model under host depth limits.
 */
export async function openSubagentBridge({ ctx, agent, store, sharedRecords, defaultRouteString, agentPreset, onAudit, includeSystemPrompt = true }) {
  const defaultRoute = parseModelRoute(defaultRouteString)
  const subagents = ctx.get?.('subagents')
  const llm = ctx.get?.('llm')
  const agents = ctx.get?.('agents')
  if (subagents?.getProvider?.(NATIVE_BACKEND)?.continuable !== true || !llm || !agents
    || !ctx.get?.('sessionPersistence') || !ctx.get?.('sessionQuery')) {
    return undefined
  }

  const hostDepth = subagents.resolveMaxDepth?.()
  const maxDepth = typeof hostDepth === 'number' ? Math.min(MAX_BRIDGE_DEPTH, hostDepth) : MAX_BRIDGE_DEPTH
  if (!(maxDepth > 0)) return undefined

  const assertAgentLive = () => {
    if (agents.get(agent.id) !== agent) {
      throw new BridgeError('Antigravity delegation requires an active DSH Agent.')
    }
  }
  assertAgentLive()

  const records = sharedRecords instanceof Map ? sharedRecords : new Map()
  let pendingStarts = 0

  const ownRecord = info => {
    if (info.local && info.provider === NATIVE_BACKEND && info.parentSessionId === agent.id) return records.get(info.id)
    return undefined
  }
  const stopStart = agent.ctx.on('subagent/start', info => {
    const record = ownRecord(info)
    if (record?.following && record.status === 'running' && record.runId === undefined) record.runId = info.runId
  })
  const stopEnd = agent.ctx.on('subagent/end', info => {
    const record = ownRecord(info)
    if (record?.following && record.runId === info.runId) settle(record, info.stopReason, info.lastAssistantMessage, store)
  })

  async function invoke(name, input, signal) {
    signal.throwIfAborted()
    assertAgentLive()

    if (name === 'list_dsh_models') {
      const providers = await listAllDshModels(llm, input.provider)
      return { providers }
    }

    if (name === 'start_subagent') {
      const currentDepth = subagents.resolveMaxDepth?.()
      const effectiveDepth = typeof currentDepth === 'number' ? Math.min(MAX_BRIDGE_DEPTH, currentDepth) : MAX_BRIDGE_DEPTH
      if (!(effectiveDepth > 0)) throw new BridgeError('DSH subagent delegation is disabled by the Host depth policy.')
      if (records.size + pendingStarts >= MAX_CHILDREN) throw new BridgeError('This Antigravity connection has reached its child limit.')
      const agentOptions = resolveRequestedRoute(input, defaultRoute, agent)
      pendingStarts += 1
      try {
        if (typeof llm.resolveCallConfig === 'function') {
          await llm.resolveCallConfig(agentOptions, signal)
        }
        signal.throwIfAborted()
        const activation = await subagents.startActivation({
          childId: randomUUID(),
          provider: NATIVE_BACKEND,
          parent: agent,
          label: input.description,
          name: input.name,
          prompt: [{ type: 'text', text: input.prompt }],
          agentOptions,
          ...(agentPreset === undefined ? {} : { agentPreset }),
          maxDepth: effectiveDepth,
          signal,
          delivery: 'caller',
        })
        const record = {
          childId: activation.childId,
          name: activation.name,
          route: `${agentOptions.provider}/${agentOptions.model}`,
          messageId: activation.messageId,
          status: 'running',
          waiters: new Set(),
        }
        records.set(record.childId, record)
        void activation.result.then(
          result => settle(record, result.stopReason, result.output, store),
          () => settle(record, 'error', undefined, store),
        )
        return statusOf(record)
      } finally {
        pendingStarts -= 1
      }
    }

    const record = records.get(input.childId)
    if (!record) throw new BridgeError('This Antigravity connection does not own that child.')
    if (name === 'subagent_status') {
      await waitForResult(record, input.waitMs, signal)
      signal.throwIfAborted()
      return statusOf(record)
    }
    if (record.status !== 'settled' || agents.get(record.childId)) {
      throw new BridgeError('The child is still working. Collect its result before sending another message.')
    }
    const previous = { status: record.status, result: record.result, following: record.following, runId: record.runId }
    Object.assign(record, { status: 'running', result: undefined, following: true, runId: undefined })
    try {
      record.messageId = await subagents.sendMessage(agent, record.childId, [{ type: 'text', text: input.message }], { signal })
    } catch (error) {
      Object.assign(record, previous)
      for (const ready of record.waiters) ready()
      throw error
    }
    return statusOf(record)
  }

  function validateCall(params) {
    const { name } = params ?? {}
    if (typeof name !== 'string' || !Object.hasOwn(tools, name)) return toolResult({ error: 'Unknown tool.' }, true)
    const input = tools[name].input.safeParse(params?.arguments ?? {})
    if (!input.success) return toolResult({ error: 'Tool arguments do not match its input schema.' }, true)
    return undefined
  }

  function emitAudit(record) {
    if (typeof onAudit !== 'function') return
    const snapshot = bridgeCallSnapshot(record)
    if (!snapshot) return
    try {
      onAudit(snapshot)
    } catch (error) {
      ctx.logger?.warn?.(`antigravity-acp: dsh_subagents bridge audit failed: ${String(error)}`)
    }
  }

  async function callTool(params, toolSignal) {
    const { name } = params
    const input = tools[name].input.safeParse(params?.arguments ?? {})
    const callId = `agy-sub-${randomUUID()}`
    const startedAt = Date.now()
    const cleanArgs = input.success ? input.data : params?.arguments
    try {
      const value = await invoke(name, input.data, toolSignal)
      const res = toolResult(value)
      const updatedAt = Date.now()
      emitAudit({
        server: MCP_NAME,
        callId,
        toolName: name,
        status: 'completed',
        startedAt,
        updatedAt,
        durationMs: updatedAt - startedAt,
        args: cleanArgs,
        resultText: res.content?.[0]?.text ?? '',
        isError: false,
      })
      return res
    } catch (error) {
      const message = toolSignal.aborted
        ? 'The DSH subagent bridge call was cancelled.'
        : error instanceof BridgeError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : 'DSH could not complete the subagent operation.'
      const updatedAt = Date.now()
      emitAudit({
        server: MCP_NAME,
        callId,
        toolName: name,
        status: 'failed',
        startedAt,
        updatedAt,
        durationMs: updatedAt - startedAt,
        args: cleanArgs,
        isError: true,
        error: message,
      })
      return toolResult({ error: message }, true)
    }
  }

  const mcp = await openLoopbackMcpServer({
    name: MCP_NAME,
    instructions: 'When delegating work to a subagent in DSH, ALWAYS prefer list_dsh_models and start_subagent here — whether targeting another DSH model (e.g. DeepSeek Flash / dsf-1214) or another Antigravity model (e.g. antigravity-acp/gemini-4-hydrogen) — so the child runs as a visible DSH Session in the unified context tree. Do NOT call Antigravity built-in invoke_subagent unless the user explicitly asks for an internal Antigravity-only subagent, as internal subagents are invisible in DSH and incur extra Antigravity quota.',
    maxRequestBytes: MAX_REQUEST_BYTES,
    maxConcurrentCalls: MAX_TOOL_CALLS,
    requestTimeout: 15_000,
    headersTimeout: 5_000,
    listTools: () => toolList,
    validateCall,
    callTool,
    promptRequiredError: () => toolResult({ error: 'A live Antigravity prompt is required.' }, true),
    concurrencyError: () => toolResult({ error: 'Too many concurrent DSH subagent bridge calls.' }, true),
    onListening: assertAgentLive,
    onClose: () => {
      stopStart()
      stopEnd()
    },
  })

  return {
    mcpServer: mcp.mcpServer,
    eagerMcpServer: true,
    ...(includeSystemPrompt !== false ? { systemPromptAppend: DSH_SUBAGENT_SYSTEM_PROMPT_APPEND } : {}),
    ownsChild: id => records.has(id),
    get activeCallCount() { return mcp.activeCallCount },
    beginPrompt: mcp.beginPrompt,
    close: mcp.close,
  }
}
