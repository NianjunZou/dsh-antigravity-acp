import assert from 'node:assert/strict'
import test from 'node:test'
import { DSH_TIMELINE_SYSTEM_PROMPT_APPEND, openDshToolBridge, selectBridgedTools } from '../src/host/dsh-tool-bridge.js'

const SAMPLE_DEFS = [
  { name: 'read', description: 'read file', parameters: { type: 'object' } },
  { name: 'bash', description: 'run bash', parameters: { type: 'object' } },
  { name: 'skill', description: 'load skill', parameters: { type: 'object' } },
  { name: 'render_ui', description: 'render ui', parameters: { type: 'object', properties: { spec: { type: 'string' } } } },
  { name: 'timeline_tree', description: 'timeline tree', parameters: { type: 'object' } },
  { name: 'list_subagent_routes', description: 'list routes', parameters: { type: 'object' } },
  { name: 'delegate_with_choice', description: 'delegate subagent', parameters: { type: 'object' } },
  { name: 'interrupt_agent', description: 'interrupt subagent', parameters: { type: 'object' } },
  { name: 'cua_run_code', description: 'computer use', parameters: { type: 'object' } },
]

test('selectBridgedTools enforces permanent blocklist (including overlapping delegation tools), curated defaults, and PTC detection', () => {
  const curated = selectBridgedTools(SAMPLE_DEFS)
  assert.equal(curated.ptcRootDetected, false)
  assert.deepEqual(curated.tools.map(t => t.name), ['render_ui', 'timeline_tree'])

  const ptc = selectBridgedTools([{ name: 'run_code', description: 'ptc' }])
  assert.equal(ptc.ptcRootDetected, true)
  assert.deepEqual(ptc.tools, [])
})

test('openDshToolBridge authenticates Bearer token, exposes activeCallCount, and routes tools/call through ctx.tools.execute', async () => {
  const executed = []
  let observedActiveCallsDuringExecute = 0
  let bridge
  const agent = { id: 'sess-1' }
  const ctx = {
    get(key) {
      if (key === 'agents') return { get: id => (id === 'sess-1' ? agent : undefined) }
      if (key === 'tools') {
        return {
          getAll: () => SAMPLE_DEFS,
          execute: async input => {
            observedActiveCallsDuringExecute = bridge.activeCallCount
            executed.push(input)
            return {
              results: [{ isError: false, content: [{ type: 'text', text: 'UI_RENDERED_OK' }] }],
              additionalContexts: [],
              concluded: false,
            }
          },
        }
      }
      return undefined
    },
  }
  bridge = await openDshToolBridge({ ctx, agent })
  assert.ok(bridge)
  assert.equal(bridge.activeCallCount, 0)
  assert.equal(bridge.hasTool('delegate_with_choice'), false)
  assert.equal(bridge.hasTool('list_subagent_routes'), false)
  assert.equal(bridge.hasTool('interrupt_agent'), false)
  assert.equal(bridge.hasTool('bash'), false)

  try {
    const unauth = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(unauth.status, 401)

    const authHeader = bridge.mcpServer.headers[0].value
    const listRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const listBody = await listRes.json()
    assert.deepEqual(listBody.result.tools.map(t => t.name), ['render_ui', 'timeline_tree'])

    const inactiveRes = await fetch(bridge.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'render_ui', arguments: { spec: '{}' } } }),
    })
    const inactiveBody = await inactiveRes.json()
    assert.equal(inactiveBody.result.isError, true)

    const endPrompt = bridge.beginPrompt(new AbortController().signal)
    try {
      const callRes = await fetch(bridge.mcpServer.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'render_ui', arguments: { spec: '{}' } } }),
      })
      const callBody = await callRes.json()
      assert.equal(callBody.result.isError, undefined)
      assert.equal(callBody.result.content[0].text, 'UI_RENDERED_OK')
      assert.equal(executed.length, 1)
      assert.equal(executed[0].calls[0].name, 'render_ui')
      assert.equal(observedActiveCallsDuringExecute, 1)
      assert.equal(bridge.activeCallCount, 0)
    } finally {
      endPrompt()
    }
  } finally {
    await bridge.close()
  }
})

test('selectBridgedTools marks only core Timeline tools as alwaysLoad', () => {
  const defs = [
    { name: 'render_ui', description: 'ui', parameters: { type: 'object' } },
    { name: 'timeline_tree', description: 'tree', parameters: { type: 'object' } },
    { name: 'timeline_tasks', description: 'tasks', parameters: { type: 'object' } },
    { name: 'timeline_pull', description: 'pull', parameters: { type: 'object' } },
    { name: 'timeline_read', description: 'read', parameters: { type: 'object' } },
    { name: 'timeline_reply', description: 'reply', parameters: { type: 'object' } },
  ]
  const byName = new Map(selectBridgedTools(defs).tools.map(tool => [tool.name, tool]))
  for (const name of ['timeline_tree', 'timeline_tasks', 'timeline_pull']) {
    assert.deepEqual(byName.get(name)._meta, { 'antigravity/alwaysLoad': true })
  }
  for (const name of ['render_ui', 'timeline_read', 'timeline_reply']) {
    assert.equal(byName.get(name)._meta, undefined)
  }
})

test('openDshToolBridge attaches Timeline systemPromptAppend and instructions only for non-subagent sessions with Timeline planning tools', async () => {
  const makeCtx = (defs, agent) => ({
    get(key) {
      if (key === 'agents') return { get: id => (id === agent.id ? agent : undefined) }
      if (key === 'tools') return { getAll: () => defs, execute: async () => ({ results: [] }) }
      return undefined
    },
  })
  const timelineDefs = [
    { name: 'timeline_tree', description: 'tree', parameters: { type: 'object' } },
    { name: 'timeline_tasks', description: 'tasks', parameters: { type: 'object' } },
    { name: 'render_ui', description: 'ui', parameters: { type: 'object' } },
  ]
  const rootAgent = { id: 'root-tl', session: { header: { origin: 'root', delegationDepth: 0 } } }
  const workerAgent = { id: 'worker-tl', session: { header: { origin: 'subagent', delegationDepth: 1 } } }

  const withTimeline = await openDshToolBridge({ ctx: makeCtx(timelineDefs, rootAgent), agent: rootAgent })
  const withoutTimeline = await openDshToolBridge({ ctx: makeCtx([timelineDefs[2]], rootAgent), agent: rootAgent })
  const workerBridge = await openDshToolBridge({ ctx: makeCtx(timelineDefs, workerAgent), agent: workerAgent })
  try {
    assert.equal(withTimeline.systemPromptAppend, DSH_TIMELINE_SYSTEM_PROMPT_APPEND)
    const initRes = await fetch(withTimeline.mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: withTimeline.mcpServer.headers[0].value },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    })
    const initBody = await initRes.json()
    assert.match(initBody.result.instructions, /timeline_tree/)
    assert.match(initBody.result.instructions, /timeline_tasks/)
    assert.equal(withoutTimeline.systemPromptAppend, undefined)
    assert.equal(workerBridge.systemPromptAppend, undefined)
  } finally {
    await Promise.all([withTimeline.close(), withoutTimeline.close(), workerBridge.close()])
  }
})
