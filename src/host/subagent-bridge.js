import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { z } from 'zod'
import manifest from '../../package.json' with { type: 'json' }
import { parseModelRoute } from './config.js'

const HOST = '127.0.0.1'
const PATH = '/mcp'
const MCP_NAME = 'dsh_subagents'
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_RESULT_CHARS = 12 * 1024
const MAX_CHILDREN = 64
const MAX_TOOL_CALLS = 16
const MAX_WAIT_MS = 10_000
const MAX_BRIDGE_DEPTH = 2
const NATIVE_BACKEND = 'spawn'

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
    description: 'Start a DSH child agent in the current workspace and register it in the DSH subagent list. Optionally specify any DSH provider, model, and reasoningEffort from list_dsh_models.',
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
  return { name, description, inputSchema }
})

class BridgeError extends Error {}

function json(response, status, data) {
  if (response.destroyed) return
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function rpcError(response, id, code, message, status = 200) {
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } })
}

async function readJson(request) {
  if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) {
    request.resume()
    throw new BridgeError('Request exceeds the byte limit.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw new BridgeError('Request exceeds the byte limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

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
export async function openSubagentBridge({ ctx, agent, store, sharedRecords, defaultRouteString, agentPreset }) {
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
  const authorization = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  const lifetime = new AbortController()
  let activePrompt
  let pendingStarts = 0
  let activeCalls = 0
  let baseUrl
  let closing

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

  async function callTool(params, signal) {
    const { name } = params ?? {}
    if (typeof name !== 'string' || !Object.hasOwn(tools, name)) return toolResult({ error: 'Unknown tool.' }, true)
    const input = tools[name].input.safeParse(params?.arguments ?? {})
    if (!input.success) return toolResult({ error: 'Tool arguments do not match its input schema.' }, true)
    const prompt = activePrompt
    if (!prompt || prompt.signal.aborted) return toolResult({ error: 'A live Antigravity prompt is required.' }, true)
    if (activeCalls >= MAX_TOOL_CALLS) return toolResult({ error: 'Too many concurrent DSH subagent bridge calls.' }, true)
    activeCalls += 1
    const toolSignal = AbortSignal.any([signal, prompt.signal, lifetime.signal])
    try {
      return toolResult(await invoke(name, input.data, toolSignal))
    } catch (error) {
      const message = toolSignal.aborted
        ? 'The DSH subagent bridge call was cancelled.'
        : error instanceof BridgeError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : 'DSH could not complete the subagent operation.'
      return toolResult({ error: message }, true)
    } finally {
      activeCalls -= 1
    }
  }

  async function handle(request, response) {
    if (request.headers.host !== new URL(baseUrl).host
      || (request.headers.origin !== undefined && request.headers.origin !== baseUrl)) {
      response.writeHead(403).end()
      return
    }
    if (request.url !== PATH) { response.writeHead(404).end(); return }
    const supplied = Buffer.from(request.headers.authorization ?? '')
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      response.writeHead(401).end()
      return
    }
    if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST' }).end(); return }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      response.writeHead(415).end()
      return
    }
    const controller = new AbortController()
    response.once('close', () => { if (!response.writableEnded) controller.abort() })
    let call
    try {
      call = await readJson(request)
    } catch (error) {
      if (error instanceof BridgeError) rpcError(response, null, -32600, error.message, 413)
      else rpcError(response, null, -32700, 'Invalid JSON.', 400)
      return
    }
    const id = call?.id
    if (call?.jsonrpc !== '2.0' || typeof call.method !== 'string'
      || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
      rpcError(response, null, -32600, 'Invalid JSON-RPC request.', 400)
      return
    }
    if (id === undefined) { response.writeHead(202).end(); return }
    let result
    switch (call.method) {
      case 'initialize': {
        const requested = call.params?.protocolVersion
        result = {
          protocolVersion: MCP_VERSIONS.includes(requested) ? requested : MCP_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: MCP_NAME, version: manifest.version },
          instructions: 'Use list_dsh_models and start_subagent here when delegating to a specific DSH model (including DeepSeek, Grok, GPT, Opus, or Antigravity) or when the child should appear in the DSH subagent list.',
        }
        break
      }
      case 'server/discover':
      case 'ping': result = {}; break
      case 'tools/list': result = { tools: toolList }; break
      case 'tools/call': result = await callTool(call.params, controller.signal); break
      default: rpcError(response, id, -32601, 'Unknown method.'); return
    }
    json(response, 200, { jsonrpc: '2.0', id, result })
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
      else if (!response.writableEnded) response.end()
    })
  })
  const close = () => {
    closing ??= (async () => {
      lifetime.abort()
      activePrompt?.abort()
      stopStart()
      stopEnd()
      if (server.listening) {
        await new Promise(resolve => {
          server.close(resolve)
          server.closeAllConnections()
        })
      }
    })()
    return closing
  }
  try {
    await once(server.listen(0, HOST), 'listening')
    baseUrl = `http://${HOST}:${server.address().port}`
    assertAgentLive()
  } catch (error) {
    await close()
    throw error
  }

  return {
    mcpServer: {
      type: 'http',
      name: MCP_NAME,
      url: `${baseUrl}${PATH}`,
      headers: [{ name: 'Authorization', value: authorization.toString() }],
    },
    ownsChild: id => records.has(id),
    get activeCallCount() { return activeCalls },
    beginPrompt(signal) {
      lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (activePrompt) throw new BridgeError('An Antigravity prompt is already active.')
      const prompt = new AbortController()
      activePrompt = prompt
      const abort = () => { prompt.abort(signal.reason) }
      signal?.addEventListener('abort', abort, { once: true })
      return () => {
        signal?.removeEventListener('abort', abort)
        prompt.abort()
        if (activePrompt === prompt) activePrompt = undefined
      }
    },
    close,
  }
}
