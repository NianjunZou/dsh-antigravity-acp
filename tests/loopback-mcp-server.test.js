import assert from 'node:assert/strict'
import test from 'node:test'
import { openLoopbackMcpServer } from '../src/host/loopback-mcp-server.js'

test('openLoopbackMcpServer enforces HTTP guards, auth (401), oversized payload (413), and JSON-RPC dispatch (-32601)', async () => {
  const server = await openLoopbackMcpServer({
    name: 'test_mcp',
    instructions: 'Test instructions',
    maxRequestBytes: 256,
    listTools: () => [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }],
    callTool: async params => ({ content: [{ type: 'text', text: String(params?.arguments?.msg ?? '') }] }),
  })

  try {
    const authHeader = server.mcpServer.headers[0].value
    const baseUrl = server.mcpServer.url

    // Wrong path -> 404
    const wrongPath = await fetch(baseUrl.replace(/\/mcp$/, '/other'), {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(wrongPath.status, 404)

    // Foreign Origin -> 403
    const badOrigin = await fetch(baseUrl, {
      method: 'POST',
      headers: { origin: 'http://evil.example', authorization: authHeader, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(badOrigin.status, 403)

    // Auth failure -> 401
    const unauth = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer invalid', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(unauth.status, 401)

    // Method guard -> 405
    const wrongMethod = await fetch(baseUrl, {
      method: 'GET',
      headers: { authorization: authHeader },
    })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'POST')

    // Content-Type guard -> 415
    const wrongType = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)

    // Oversized payload -> 413
    const oversized = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(300) } }),
    })
    assert.equal(oversized.status, 413)
    const oversizedBody = await oversized.json()
    assert.equal(oversizedBody.error.code, -32600)

    // Notification (no id) -> 202
    const notif = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notif.status, 202)

    // initialize + ping + unknown method (-32601)
    const initRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    assert.equal(initRes.status, 200)
    const initBody = await initRes.json()
    assert.equal(initBody.result.protocolVersion, '2025-06-18')
    assert.equal(initBody.result.serverInfo.name, 'test_mcp')
    assert.equal(initBody.result.instructions, 'Test instructions')

    const unknownRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'nonexistent/method' }),
    })
    assert.equal(unknownRes.status, 200)
    const unknownBody = await unknownRes.json()
    assert.equal(unknownBody.error.code, -32601)
  } finally {
    await server.close()
  }
})

test('openLoopbackMcpServer tracks activeCallCount, enforces concurrency cap, and propagates beginPrompt/close aborts', async () => {
  let releaseFirst
  let capturedSignal
  const firstStarted = new Promise(resolve => {
    releaseFirst = resolve
  })
  let resolveGate
  const gate = new Promise(resolve => { resolveGate = resolve })

  const server = await openLoopbackMcpServer({
    name: 'test_lifecycle',
    maxConcurrentCalls: 1,
    listTools: () => [],
    callTool: async (_params, signal) => {
      capturedSignal = signal
      releaseFirst()
      await gate
      return { content: [{ type: 'text', text: signal.aborted ? 'aborted' : 'ok' }] }
    },
  })

  const authHeader = server.mcpServer.headers[0].value
  const url = server.mcpServer.url

  try {
    const promptController = new AbortController()
    const endPrompt = server.beginPrompt(promptController.signal)
    assert.throws(() => server.beginPrompt(new AbortController().signal), /already active/)

    const inFlight = fetch(url, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait', arguments: {} } }),
    })

    await firstStarted
    assert.equal(server.activeCallCount, 1)

    // Second concurrent call hits maxConcurrentCalls = 1
    const busyRes = await fetch(url, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: {} } }),
    })
    const busyBody = await busyRes.json()
    assert.equal(busyBody.result.isError, true)

    // Aborting prompt signal aborts in-flight call signal
    promptController.abort(new Error('user-cancel'))
    assert.equal(capturedSignal.aborted, true)
    resolveGate()
    const firstBody = await (await inFlight).json()
    assert.equal(firstBody.result.content[0].text, 'aborted')
    assert.equal(server.activeCallCount, 0)

    endPrompt()
    await server.close()
    await server.close() // idempotent
    assert.throws(() => server.beginPrompt(new AbortController().signal))
  } finally {
    resolveGate?.()
    await server.close()
  }
})
