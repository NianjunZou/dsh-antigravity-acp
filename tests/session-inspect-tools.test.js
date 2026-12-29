import assert from 'node:assert/strict'
import test from 'node:test'
import { BRIDGE_CALL_EVENT, PERMISSION_EVENT, PLAN_EVENT, bridgeCallSnapshot } from '../src/host/acp-snapshots.js'
import { DiagnosticsService } from '../src/host/diagnostics.js'
import { openDshToolBridge, selectBridgedTools } from '../src/host/dsh-tool-bridge.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { createAntigravityInspectToolDefinitions } from '../src/host/session-inspect-tools.js'
import { openSubagentBridge } from '../src/host/subagent-bridge.js'
import { TOOL_ACTIVITY_EVENT, TOOL_DETAIL_EVENT } from '../src/host/tool-activity.js'

test('bridgeCallSnapshot redacts sensitive arguments/results and openDshToolBridge emits audits', async () => {
  const snap = bridgeCallSnapshot({
    server: 'dsh_tools',
    callId: 'c-1',
    toolName: 'timeline_tasks',
    status: 'completed',
    startedAt: 100,
    updatedAt: 145,
    durationMs: 45,
    args: { tree: 't1', token: 'secret-tok', query: 'https://x.test?key=abc123' },
    resultText: 'Authorization: Bearer leaked_bearer_tok\nOK',
    isError: false,
  })
  assert.equal(snap.arguments.token, '[REDACTED]')
  assert.equal(snap.arguments.query.includes('abc123'), false)
  assert.equal(snap.resultText.includes('leaked_bearer_tok'), false)

  const audits = []
  const agent = { id: 'sess-1' }
  const defs = [
    { name: 'timeline_tree', description: 'tree', parameters: { type: 'object' } },
    { name: 'antigravity_session_list', description: 'list', parameters: { type: 'object' } },
    { name: 'antigravity_session_trace', description: 'trace', parameters: { type: 'object' } },
  ]
  const selected = selectBridgedTools(defs)
  assert.ok(selected.tools.some(t => t.name === 'antigravity_session_list'))
  assert.ok(selected.tools.some(t => t.name === 'antigravity_session_trace'))

  const ctx = {
    get(key) {
      if (key === 'agents') return { get: id => (id === 'sess-1' ? agent : undefined) }
      if (key === 'tools') {
        return {
          getAll: () => defs,
          execute: async () => ({
            results: [{ isError: false, content: [{ type: 'text', text: 'BRIDGE_OK' }] }],
            additionalContexts: [],
          }),
        }
      }
      return undefined
    },
  }
  const bridge = await openDshToolBridge({ ctx, agent, onAudit: rec => audits.push(rec) })
  const stopPrompt = bridge.beginPrompt(new AbortController().signal)
  try {
    const res = await fetch(`${bridge.mcpServer.url}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: bridge.mcpServer.headers[0].value,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'timeline_tree', arguments: { title: 'Demo', apiKey: 'my-secret' } },
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].server, 'dsh_tools')
    assert.equal(audits[0].toolName, 'timeline_tree')
    assert.equal(audits[0].arguments.apiKey, '[REDACTED]')
    assert.equal(audits[0].resultText, 'BRIDGE_OK')
  } finally {
    stopPrompt()
    await bridge.close()
  }
})

test('openSubagentBridge emits bridge-call audits for subagent invocations', async () => {
  const audits = []
  const agent = {
    id: 'root-1',
    ctx: { on: () => () => {} },
    model: { current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon' }) },
  }
  const ctx = {
    get(key) {
      if (key === 'agents') return { get: id => (id === 'root-1' ? agent : undefined) }
      if (key === 'subagents') {
        return {
          getProvider: () => ({ continuable: true }),
          resolveMaxDepth: () => 2,
        }
      }
      if (key === 'llm') return { providers: () => [] }
      if (key === 'sessionPersistence' || key === 'sessionQuery') return {}
      return undefined
    },
  }
  const bridge = await openSubagentBridge({ ctx, agent, onAudit: rec => audits.push(rec) })
  const stopPrompt = bridge.beginPrompt(new AbortController().signal)
  try {
    const res = await fetch(`${bridge.mcpServer.url}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: bridge.mcpServer.headers[0].value,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_dsh_models', arguments: {} },
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].server, 'dsh_subagents')
    assert.equal(audits[0].toolName, 'list_dsh_models')
    assert.equal(audits[0].status, 'completed')
  } finally {
    stopPrompt()
    await bridge.close()
  }
})

test('antigravity_session_list, antigravity_session_trace, and antigravity_tool_call_read enforce workspace scope and return full details', async () => {
  const eventsBySession = {
    'sess-acp-1': [
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      {
        type: TOOL_ACTIVITY_EVENT,
        seq: 1,
        time: 1100,
        ignorable: true,
        data: { v: 1, toolCallId: 'tc-1', name: 'edit_file', kind: 'edit', status: 'in_progress', inputSummary: '/repo/a/x.js', startedAt: 1100, updatedAt: 1100 },
      },
      {
        type: TOOL_DETAIL_EVENT,
        seq: 2,
        time: 1200,
        ignorable: true,
        data: {
          v: 1,
          toolCallId: 'tc-1',
          name: 'edit_file',
          kind: 'edit',
          status: 'completed',
          inputSummary: '/repo/a/x.js',
          rawInput: { Path: '/repo/a/x.js', Target: 'foo()', Replacement: 'bar()' },
          rawOutput: { ok: true, linesChanged: 1 },
          content: [{ type: 'diff', path: '/repo/a/x.js', oldText: 'foo()', newText: 'bar()' }],
          locations: [{ path: '/repo/a/x.js', line: 42 }],
          startedAt: 1100,
          updatedAt: 1200,
          durationMs: 100,
        },
      },
      {
        type: BRIDGE_CALL_EVENT,
        seq: 3,
        time: 1250,
        ignorable: true,
        data: {
          v: 1,
          server: 'dsh_tools',
          callId: 'agy-dsh-1',
          toolName: 'timeline_tasks',
          status: 'completed',
          durationMs: 18,
          arguments: { tasks: [{ id: 't1', status: 'done' }] },
          resultText: 'UPDATED',
        },
      },
      { type: PLAN_EVENT, seq: 4, time: 1260, ignorable: true, data: { v: 1, kind: 'entries', entries: [{ content: 'Fix bug', status: 'completed' }] } },
      { type: PERMISSION_EVENT, seq: 5, time: 1270, ignorable: true, data: { v: 1, decision: 'allow_once', toolName: 'edit_file' } },
      { type: 'turn/end', seq: 6, time: 1300, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
    'sess-legacy': [
      {
        type: TOOL_ACTIVITY_EVENT,
        seq: 0,
        time: 900,
        ignorable: true,
        data: { v: 1, toolCallId: 'tc-old', name: 'run_command', kind: 'execute', status: 'failed', inputSummary: 'npm test', exitCode: 1, error: 'Test failed' },
      },
    ],
    'sess-other-ws': [
      { type: TOOL_DETAIL_EVENT, seq: 0, time: 500, ignorable: true, data: { v: 1, toolCallId: 'tc-secret', name: 'read_file', status: 'completed', rawInput: { Path: '/other/secret.txt' } } },
    ],
  }

  const bindings = new Map([
    ['sess-acp-1', { agySessionId: 'agy-1', cwd: '/repo/a', lastAgyModel: 'gemini-4-neon', sandbox: false, forwardedUserCount: 3, updatedAt: 1300, lastSummary: 'Edited x.js' }],
    ['sess-legacy', { agySessionId: 'agy-old', cwd: '/repo/a', lastAgyModel: 'gemini-4-hydrogen', sandbox: true, forwardedUserCount: 1, updatedAt: 900 }],
    ['sess-other-ws', { agySessionId: 'agy-other', cwd: '/repo/b', lastAgyModel: 'gemini-4-neon', updatedAt: 500 }],
  ])

  const store = {
    listBindings: () => [...bindings.entries()],
    get: id => bindings.get(id),
    snapshotBinding: id => bindings.get(id),
  }
  const ctx = {
    get(key) {
      if (key === 'sessionQuery') {
        return {
          readSession: async id => {
            const events = eventsBySession[id]
            if (!events) throw new Error('missing')
            return { session: { id, cwd: bindings.get(id)?.cwd }, inheritedEventCount: 0, events }
          },
          getTitles: async ids => new Map(ids.map(id => [id, `Title ${id}`])),
        }
      }
      return undefined
    },
  }
  const statusService = { getSnapshot: id => ({ phase: 'idle', lastErrorCode: id === 'sess-legacy' ? 'ACP_RPC_ERROR' : null }) }
  const defs = createAntigravityInspectToolDefinitions({ ctx, store, adapter: {}, statusService })
  const byName = Object.fromEntries(defs.map(d => [d.name, d]))
  const callerExec = { agent: { session: { id: 'caller-ds', header: { cwd: '/repo/a' } } } }

  const listJson = JSON.parse(await byName.antigravity_session_list.execute({}, callerExec))
  assert.equal(listJson.total, 2)
  assert.deepEqual(listJson.sessions.map(s => s.sessionId), ['sess-acp-1', 'sess-legacy'])
  assert.equal(listJson.sessions[0].title, 'Title sess-acp-1')

  const traceJson = JSON.parse(await byName.antigravity_session_trace.execute({ session_id: 'sess-acp-1' }, callerExec))
  assert.equal(traceJson.toolCalls.length, 1)
  assert.equal(traceJson.toolCalls[0].hasDetail, true)
  assert.equal(traceJson.bridgeCalls.length, 1)
  assert.equal(traceJson.bridgeCalls[0].toolName, 'timeline_tasks')
  assert.equal(traceJson.plans.length, 1)
  assert.equal(traceJson.permissions.length, 1)

  const legacyTrace = JSON.parse(await byName.antigravity_session_trace.execute({ session_id: 'sess-legacy', status: 'failed' }, callerExec))
  assert.equal(legacyTrace.toolCalls.length, 1)
  assert.equal(legacyTrace.toolCalls[0].hasDetail, false)
  assert.equal(legacyTrace.toolCalls[0].exitCode, 1)

  const detailJson = JSON.parse(await byName.antigravity_tool_call_read.execute({
    session_id: 'sess-acp-1',
    call_ids: ['tc-1', 'agy-dsh-1'],
  }, callerExec))
  assert.equal(detailJson.matchedTools.length, 1)
  assert.equal(detailJson.matchedTools[0].rawInput.Replacement, 'bar()')
  assert.equal(detailJson.matchedTools[0].content[0].newText, 'bar()')
  assert.equal(detailJson.matchedBridgeCalls.length, 1)
  assert.equal(detailJson.matchedBridgeCalls[0].resultText, 'UPDATED')

  await assert.rejects(
    () => byName.antigravity_session_trace.execute({ session_id: 'sess-other-ws' }, callerExec),
    err => err.code === 'ACP_INSPECT_UNAUTHORIZED',
  )

  const diag = new DiagnosticsService(ctx, { store, adapter: {}, statusService })
  const diagRes = await diag.handleRequest(new Request('http://127.0.0.1/api/antigravity-acp/diagnostics?sessionId=sess-acp-1&includeTrace=1'))
  const diagBody = await diagRes.json()
  assert.equal(diagBody.ok, true)
  assert.equal(diagBody.value.trace.toolCalls.length, 1)
  assert.equal(diagBody.value.trace.bridgeCalls.length, 1)
})

test('NativeAcpSession watchdog scales stall timeout while an internal ACP tool is active', async () => {
  let fakeNow = 0
  let onUpdateCb
  const proc = {
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    stderrTail: '',
    prompt: async () => {
      onUpdateCb({ sessionId: 'agy-s1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long', name: 'run_command', kind: 'execute', status: 'in_progress' } })
      fakeNow = 80
      await new Promise(r => setTimeout(r, 35))
      onUpdateCb({ sessionId: 'agy-s1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-long', status: 'completed', rawOutput: { exitCode: 0 } } })
      onUpdateCb({ sessionId: 'agy-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } })
      return { stopReason: 'end_turn' }
    },
    cancel: async () => {},
    dispose: async () => {},
    forceTerminate: async () => {},
  }
  const details = []
  const session = new NativeAcpSession({
    runtime: {},
    config: {},
    ctx: {},
    agent: { session: { id: 's1' } },
    session: { sessionId: 'agy-s1', configOptions: [] },
    process: proc,
    cwd: '/repo',
    firstActivityTimeoutMs: 40,
    stallTimeoutMs: 50,
    onToolDetail: snap => details.push(snap),
    now: () => fakeNow,
  })
  // Wire activeUpdate hook through proc via monkeypatched #openTurnContext update path:
  const origSetTimeout = globalThis.setTimeout
  void origSetTimeout
  onUpdateCb = params => session.activeUpdate?.(params)

  const chunks = []
  for await (const chunk of session.prompt([{ type: 'text', text: 'run long tool' }], new AbortController().signal)) {
    chunks.push(chunk)
  }
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'Done!'))
  assert.equal(details.length, 1)
  assert.equal(details[0].toolCallId, 'tc-long')
})
