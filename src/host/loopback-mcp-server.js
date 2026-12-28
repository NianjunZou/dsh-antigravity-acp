import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import manifest from '../../package.json' with { type: 'json' }

const HOST = '127.0.0.1'
const PATH = '/mcp'
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const MAX_REQUEST_BYTES = 128 * 1024
const MAX_CONCURRENT_CALLS = 8

class PayloadTooLargeError extends Error {}

function json(response, status, data) {
  if (response.destroyed) return
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function rpcError(response, id, code, message, status = 200) {
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } })
}

async function readJson(request, maxRequestBytes) {
  if (Number(request.headers['content-length']) > maxRequestBytes) {
    request.resume()
    throw new PayloadTooLargeError('Request exceeds the byte limit.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxRequestBytes) throw new PayloadTooLargeError('Request exceeds the byte limit.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function defaultPromptError() {
  return { isError: true, content: [{ type: 'text', text: 'A live Antigravity prompt is required.' }] }
}

function defaultConcurrencyError() {
  return { isError: true, content: [{ type: 'text', text: 'Too many concurrent MCP bridge calls.' }] }
}

/**
 * Shared loopback Streamable HTTP JSON-RPC MCP server transport with per-session
 * Bearer authentication, request/JSON-RPC validation, concurrency capping, and
 * prompt/lifetime abort lifecycle management.
 */
export async function openLoopbackMcpServer({
  name,
  version = manifest.version,
  instructions,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxConcurrentCalls = MAX_CONCURRENT_CALLS,
  requestTimeout = 0,
  headersTimeout = 10_000,
  listTools,
  validateCall,
  callTool,
  promptRequiredError = defaultPromptError,
  concurrencyError = defaultConcurrencyError,
  onListening,
  onClose,
}) {
  const authorization = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  const lifetime = new AbortController()
  let activePrompt
  let activeCalls = 0
  let baseUrl
  let expectedHost
  let closing

  async function executeToolCall(params, requestSignal) {
    if (validateCall) {
      const invalid = validateCall(params)
      if (invalid) return invalid
    }
    const prompt = activePrompt
    if (!prompt || prompt.signal.aborted) {
      return promptRequiredError()
    }
    if (activeCalls >= maxConcurrentCalls) {
      return concurrencyError()
    }
    activeCalls += 1
    const signal = AbortSignal.any([requestSignal, prompt.signal, lifetime.signal])
    try {
      return await callTool(params, signal)
    } finally {
      activeCalls -= 1
    }
  }

  async function handle(request, response) {
    if (request.headers.host !== expectedHost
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
      call = await readJson(request, maxRequestBytes)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) rpcError(response, null, -32600, error.message, 413)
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
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        }
        break
      }
      case 'server/discover':
      case 'ping':
        result = {}
        break
      case 'tools/list':
        result = { tools: listTools() }
        break
      case 'tools/call':
        result = await executeToolCall(call.params, controller.signal)
        break
      default:
        rpcError(response, id, -32601, 'Unknown method.')
        return
    }
    json(response, 200, { jsonrpc: '2.0', id, result })
  }

  const server = createServer({ requestTimeout, headersTimeout }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
      else if (!response.writableEnded) response.end()
    })
  })

  const close = () => {
    closing ??= (async () => {
      lifetime.abort()
      activePrompt?.abort()
      try {
        onClose?.()
      } finally {
        if (server.listening) {
          await new Promise(resolve => {
            server.close(resolve)
            server.closeAllConnections()
          })
        }
      }
    })()
    return closing
  }

  try {
    await once(server.listen(0, HOST), 'listening')
    baseUrl = `http://${HOST}:${server.address().port}`
    expectedHost = new URL(baseUrl).host
    await onListening?.()
  } catch (error) {
    await close()
    throw error
  }

  return {
    mcpServer: {
      type: 'http',
      name,
      url: `${baseUrl}${PATH}`,
      headers: [{ name: 'Authorization', value: authorization.toString() }],
    },
    get activeCallCount() { return activeCalls },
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
