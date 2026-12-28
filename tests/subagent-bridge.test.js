import assert from 'node:assert/strict'
import test from 'node:test'
import { DSH_SUBAGENT_SYSTEM_PROMPT_APPEND, openSubagentBridge } from '../src/host/subagent-bridge.js'

test('openSubagentBridge lists all DSH models including Antigravity, tracks activeCallCount, and attaches executionSummary', async () => {
  const activations = []
  let bridge
  let observedActiveCallsDuringStart = 0
  const agent = {
    id: 'root-1',
    ctx: { on: () => () => {} },
    model: { current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon' }) },
  }
  const store = {
    snapshotBinding: childId => ({
      agySessionId: `agy-${childId}`,
      cwd: '/repo',
      forwardedUserCount: 1,
      lastSummary: 'Reviewed auth patch and verified 4 unit tests.',
    }),
  }
  const ctx = {
    get(key) {
      if (key === 'agents') return { get: id => (id === 'root-1' ? agent : undefined) }
      if (key === 'sessionPersistence' || key === 'sessionQuery') return {}
      if (key === 'llm') {
        return {
          listProviders: () => [
            { id: 'other-anthropic', name: 'Other Anthropic' },
            { id: 'antigravity-acp', name: 'Antigravity ACP' },
            { id: 'broken-provider', name: 'Broken' },
          ],
          listModels: async provider => {
            if (provider === 'broken-provider') throw new Error('offline')
            if (provider === 'other-anthropic') return [{ id: 'DeepSeek-V4.1', name: 'DeepSeek V4.1', reasoning: { efforts: [{ id: 'high' }] } }]
            return [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }]
          },
          resolveCallConfig: async () => ({}),
        }
      }
      if (key === 'subagents') {
        return {
          getProvider: name => (name === 'spawn' ? { continuable: true } : undefined),
          resolveMaxDepth: () => 2,
          startActivation: async spec => {
            observedActiveCallsDuringStart = bridge.activeCallCount
            activations.push(spec)
            return {
              childId: spec.childId,
              name: spec.name ?? 'worker-1',
              messageId: 'msg-1',
              result: Promise.resolve({ stopReason: 'stop', output: [{ type: 'text', text: 'DONE_FROM_SUBAGENT' }] }),
            }
          },
        }
      }
      return undefined
    },
  }

  bridge = await openSubagentBridge({ ctx, agent, store, defaultRouteString: undefined })
  assert.ok(bridge)
  assert.equal(bridge.activeCallCount, 0)
  assert.equal(bridge.systemPromptAppend, DSH_SUBAGENT_SYSTEM_PROMPT_APPEND)
  assert.match(bridge.systemPromptAppend, /mcp_dsh_subagents_start_subagent/)
  assert.match(bridge.systemPromptAppend, /Do NOT call Antigravity built-in `invoke_subagent`/)
  const authHeader = bridge.mcpServer.headers[0].value
  const endPrompt = bridge.beginPrompt(new AbortController().signal)
  try {
    const initRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    })
    const initBody = await initRes.json()
    assert.match(initBody.result.instructions, /start_subagent/)
    assert.match(initBody.result.instructions, /Do NOT call Antigravity built-in invoke_subagent/)

    const listRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    })
    const listBody = await listRes.json()
    assert.equal(listBody.result.tools.length, 4)
    for (const tool of listBody.result.tools) {
      assert.deepEqual(tool._meta, { 'antigravity/alwaysLoad': true }, `expected eager alwaysLoad hint on ${tool.name}`)
    }

    const modelsRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_dsh_models', arguments: {} } }),
    })
    const modelsPayload = JSON.parse((await modelsRes.json()).result.content[0].text)
    assert.deepEqual(modelsPayload.providers.map(p => p.provider), ['other-anthropic', 'antigravity-acp'])

    const startRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'start_subagent',
          arguments: {
            description: 'Review diff',
            prompt: 'Inspect the patch',
            provider: 'antigravity-acp',
            model: 'claude-opus-5-5',
            reasoningEffort: 'high',
          },
        },
      }),
    })
    const startPayload = JSON.parse((await startRes.json()).result.content[0].text)
    assert.equal(startPayload.route, 'antigravity-acp/claude-opus-5-5')
    assert.equal(activations.length, 1)
    assert.deepEqual(activations[0].agentOptions, {
      provider: 'antigravity-acp',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
    })

    const statusRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'subagent_status', arguments: { childId: startPayload.childId, waitMs: 1000 } },
      }),
    })
    const statusPayload = JSON.parse((await statusRes.json()).result.content[0].text)
    assert.equal(statusPayload.status, 'settled')
    assert.equal(statusPayload.text, 'DONE_FROM_SUBAGENT')
    assert.equal(statusPayload.executionSummary, 'Reviewed auth patch and verified 4 unit tests.')
    assert.equal(observedActiveCallsDuringStart, 1)
    assert.equal(bridge.activeCallCount, 0)
  } finally {
    endPrompt()
    await bridge.close()
  }
})
