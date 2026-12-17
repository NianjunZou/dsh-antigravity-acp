import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import manifest from '../../package.json' with { type: 'json' }

const HOST = '127.0.0.1'
const PATH = '/mcp'
const MCP_NAME = 'dsh_tools'
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const MAX_REQUEST_BYTES = 128 * 1024
const MAX_RESULT_CHARS = 32 * 1024
const MAX_CATALOG_BYTES = 16 * 1024
const MAX_CONCURRENT_CALLS = 8
const SOFT_CALL_TIMEOUT_MS = 165_000

/**
 * Tools that overlap Antigravity native tools or bypass DSH/Antigravity boundaries
 * and are permanently excluded from the curated DSH bridge.
 */
export const PERMANENT_BLOCKLIST = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'read_image',
  'glob',
  'grep',
  'bash',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_close',
  'terminal_signal',
  'web_search',
  'web_fetch',
  'skill',
  'subagent',
  'subagent_fork',
  'run_code',
])

export const TOOL_GROUP_MATCHERS = [
  name => name === 'render_ui' || name === 'validate_dsh_ui' || name === 'present',
  name => name.startsWith('timeline_') || name === 'create_goal' || name === 'update_goal' || name === 'get_goal',
  name => name.startsWith('session_'),
  name => name === 'openidea' || name === 'cordis_inspect',
  name => name === 'list_subagent_routes' || name === 'delegate_with_choice' || name === 'list_agents' || name === 'send_message' || name === 'wait_agent',
  name => name === 'enter_worktree' || name === 'exit_worktree' || name === 'plugin_manager' || name.startsWith('schedule_'),
  name => name === 'mcp__playwright__load_tools',
]

const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'default', 'oneOf', 'anyOf', 'allOf',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
])

function sanitizeSchemaNode(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return { type: 'object' }
  if (Array.isArray(node)) return node.slice(0, 32).map(item => sanitizeSchemaNode(item, depth + 1))
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key) || value === undefined) continue
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = sanitizeSchemaNode(propSchema, depth + 1)
      }
      out.properties = props
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = sanitizeSchemaNode(value, depth + 1)
    } else if ((key === 'oneOf' || key === 'anyOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.slice(0, 16).map(item => sanitizeSchemaNode(item, depth + 1))
    } else if (key === 'description' && typeof value === 'string') {
      out.description = value.length > 320 ? `${value.slice(0, 319)}…` : value
    } else {
      out[key] = value
    }
  }
  if (depth === 0 && out.type !== 'object') out.type = 'object'
  return out
}

export function selectBridgedTools(allDefinitions) {
  const defs = Array.isArray(allDefinitions) ? allDefinitions : []
  const ptcRootDetected = defs.length === 1 && defs[0]?.name === 'run_code'
  if (ptcRootDetected) return { tools: [], ptcRootDetected: true }

  const matched = []
  for (const def of defs) {
    const name = def?.name
    if (typeof name !== 'string' || !name) continue
    if (PERMANENT_BLOCKLIST.has(name)) continue
    if (TOOL_GROUP_MATCHERS.some(matcher => matcher(name))) matched.push(def)
  }

  matched.sort((a, b) => a.name.localeCompare(b.name))

  const selected = []
  let totalBytes = 0
  for (const def of matched) {
    const rawDesc = typeof def.description === 'string' ? def.description.trim() : ''
    const entry = {
      name: def.name,
      description: rawDesc.length > 420 ? `${rawDesc.slice(0, 419)}…` : rawDesc,
      inputSchema: sanitizeSchemaNode(def.parameters ?? { type: 'object' }),
    }
    const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
    if (selected.length > 0 && totalBytes + bytes > MAX_CATALOG_BYTES) break
    totalBytes += bytes
    selected.push(entry)
  }

  return { tools: selected, ptcRootDetected: false }
}

function formatContentBlocks(blocks, additionalContexts) {
  const parts = []
  let remaining = MAX_RESULT_CHARS
  const pushText = text => {
    if (!text || remaining <= 0) return
    if (text.length > remaining) {
      parts.push(`${text.slice(0, Math.max(0, remaining - 16))}\n...[truncated]`)
      remaining = 0
      return
    }
    parts.push(text)
    remaining -= text.length
  }
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      pushText(block.text)
    } else if (block?.type === 'image' && block.attachment) {
      pushText(`[image attachment: ${block.attachment.name || block.attachment.attachmentId}]`)
    } else if (block?.type === 'file' && block.attachment) {
      pushText(`[file attachment: ${block.attachment.name || block.attachment.attachmentId}]`)
    } else if (block) {
      pushText(JSON.stringify(block))
    }
  }
  for (const ctxMsg of additionalContexts ?? []) {
    for (const block of ctxMsg?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        pushText(`\n[dsh-context]\n${block.text}`)
      }
    }
  }
  const text = parts.join('\n') || '(empty tool result)'
  return [{ type: 'text', text }]
}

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
    throw new Error('Request exceeds the byte limit.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw new Error('Request exceeds the byte limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function buildBridgeInstructions(toolNames) {
  const lines = [
    'Curated DSH host tools. DSH approval, guard, and sandbox rules apply to every call on this server.',
  ]
  if (toolNames.has('delegate_with_choice')) {
    lines.push('When the user asks to delegate a subagent using a specific DSH model (e.g. DeepSeek, Grok, GPT, Opus, or another Antigravity model) or wants the child visible in the DSH subagent list, use list_subagent_routes and delegate_with_choice on this server instead of Antigravity native subagents.')
  }
  return lines.join(' ')
}

/**
 * Host-owned loopback HTTP MCP bridge exposing curated, non-overlapping DSH tools
 * through DSH's own `ctx.tools.execute()` pipeline (preserving DSH approval & sandbox).
 */
export async function openDshToolBridge({ ctx, agent }) {
  const toolsService = ctx.get?.('tools')
  const agentsService = ctx.get?.('agents')
  if (!toolsService || typeof toolsService.getAll !== 'function' || typeof toolsService.execute !== 'function') {
    return undefined
  }

  const readCurrentCatalog = () => {
    try {
      const all = toolsService.getAll(agent)
      return selectBridgedTools(all)
    } catch (error) {
      ctx.logger?.warn?.(`antigravity-acp: failed to inspect DSH tools for bridge: ${String(error)}`)
      return { tools: [], ptcRootDetected: false }
    }
  }

  const initial = readCurrentCatalog()
  if (initial.ptcRootDetected) {
    ctx.logger?.warn?.('antigravity-acp: DSH agent uses a PTC tool root (run_code only); curated DSH tool bridge skipped.')
    return undefined
  }
  if (initial.tools.length === 0) return undefined

  const initialNames = new Set(initial.tools.map(t => t.name))
  const authorization = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  const lifetime = new AbortController()
  let activePrompt
  let activeCalls = 0
  let baseUrl
  let closing

  async function callTool(params, requestSignal) {
    const name = params?.name
    if (typeof name !== 'string' || !name) {
      return { isError: true, content: [{ type: 'text', text: 'Tool name is required.' }] }
    }
    const { tools: currentTools } = readCurrentCatalog()
    if (!currentTools.some(item => item.name === name)) {
      return { isError: true, content: [{ type: 'text', text: `Tool "${name}" is not exposed by the curated DSH bridge.` }] }
    }
    const prompt = activePrompt
    if (!prompt || prompt.signal.aborted) {
      return { isError: true, content: [{ type: 'text', text: 'A live Antigravity prompt is required to call DSH tools.' }] }
    }
    if (agentsService && agentsService.get(agent.id) !== agent) {
      return { isError: true, content: [{ type: 'text', text: 'Target DSH agent is no longer active.' }] }
    }
    if (activeCalls >= MAX_CONCURRENT_CALLS) {
      return { isError: true, content: [{ type: 'text', text: 'Too many concurrent DSH bridge tool calls.' }] }
    }

    activeCalls += 1
    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`DSH tool "${name}" exceeded ${Math.round(SOFT_CALL_TIMEOUT_MS / 1000)}s bridge soft timeout.`))
    }, SOFT_CALL_TIMEOUT_MS)
    timer.unref?.()
    const combinedSignal = AbortSignal.any([requestSignal, prompt.signal, lifetime.signal, timeoutController.signal])

    try {
      const argsObj = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      const hostCallId = `agy-dsh-${randomUUID()}`
      const batch = await toolsService.execute({
        calls: [{
          type: 'tool-call',
          id: hostCallId,
          name,
          arguments: JSON.stringify(argsObj),
        }],
        agent,
        signal: combinedSignal,
      })
      const outcome = batch?.results?.[0]
      if (!outcome) {
        return { isError: true, content: [{ type: 'text', text: `DSH tool "${name}" returned no outcome.` }] }
      }
      const isError = outcome.isError === true
      const content = formatContentBlocks(outcome.content, batch.additionalContexts)
      return isError ? { isError: true, content } : { content }
    } catch (error) {
      const message = timeoutController.signal.aborted
        ? String(timeoutController.signal.reason?.message ?? `DSH tool "${name}" timed out.`)
        : combinedSignal.aborted
          ? `DSH tool "${name}" was cancelled.`
          : error instanceof Error && error.message
            ? error.message
            : `DSH tool "${name}" failed.`
      return { isError: true, content: [{ type: 'text', text: message }] }
    } finally {
      clearTimeout(timer)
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
      rpcError(response, null, -32700, error?.message || 'Invalid JSON.', 400)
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
        const { tools: liveTools } = readCurrentCatalog()
        result = {
          protocolVersion: MCP_VERSIONS.includes(requested) ? requested : MCP_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: MCP_NAME, version: manifest.version },
          instructions: buildBridgeInstructions(new Set(liveTools.map(item => item.name))),
        }
        break
      }
      case 'server/discover':
      case 'ping':
        result = {}
        break
      case 'tools/list': {
        const { tools: liveTools } = readCurrentCatalog()
        result = { tools: liveTools }
        break
      }
      case 'tools/call':
        result = await callTool(call.params, controller.signal)
        break
      default:
        rpcError(response, id, -32601, 'Unknown method.')
        return
    }
    json(response, 200, { jsonrpc: '2.0', id, result })
  }

  const server = createServer({ requestTimeout: 0, headersTimeout: 10_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
      else if (!response.writableEnded) response.end()
    })
  })

  const close = () => {
    closing ??= (async () => {
      lifetime.abort()
      activePrompt?.abort()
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
    hasTool: name => initialNames.has(name),
    toolNames: () => [...initialNames],
    beginPrompt(signal) {
      lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (activePrompt) throw new Error('An Antigravity prompt is already active.')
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
