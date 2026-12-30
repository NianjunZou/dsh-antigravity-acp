import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agent as acpAgent, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { BindingStore } from '../src/host/binding-store.js'
import { resolveConfig } from '../src/host/config.js'
import { inject as hostInject } from '../src/host/index.js'
import { isSubagentSession } from '../src/host/model-utils.js'
import { buildPermissionReason, isInteractionPlaceholder, NativeAcpSession } from '../src/host/native-session.js'
import { DSH_TIMELINE_SYSTEM_PROMPT_APPEND } from '../src/host/dsh-tool-bridge.js'
import { DSH_SUBAGENT_SYSTEM_PROMPT_APPEND, openSubagentBridge } from '../src/host/subagent-bridge.js'

function writableFromPassThrough(passThrough) {
  return new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        passThrough.write(chunk, err => (err ? reject(err) : resolve()))
      })
    },
    close() { passThrough.end() },
    abort() { passThrough.destroy() },
  })
}

function createFakeAcpChild(setupAgent) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false

  const app = acpAgent({ name: 'fake-agy-perm' })
  setupAgent(app)
  const serverConn = app.connect(ndJsonStream(writableFromPassThrough(stdout), Readable.toWeb(stdin)))

  stdin.on('end', () => {
    if (exited) return
    exited = true
    serverConn.close()
    stdout.end()
    stderr.end()
    resolveDone({ exitCode: 0, signal: null })
  })

  return {
    stdin,
    stdout,
    stderr,
    done,
    terminate() {
      if (exited) return
      exited = true
      serverConn.close()
      stdout.end()
      stderr.end()
      resolveDone({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit() { return Promise.resolve(true) },
  }
}

function createMemoryStorageDomain() {
  const backing = new Map()
  return {
    async open(spec) {
      const domainTables = backing.get(spec.name) ?? new Map()
      backing.set(spec.name, domainTables)
      const parsedTables = new Map()
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const rawRows = domainTables.get(tableName) ?? new Map()
        domainTables.set(tableName, rawRows)
        const validated = new Map()
        for (const [k, v] of rawRows.entries()) validated.set(k, tableSpec.valueSchema.parse(v))
        parsedTables.set(tableName, {
          get: key => validated.get(key),
          keys: () => validated.keys(),
          async put(key, value) {
            const parsed = tableSpec.valueSchema.parse(value)
            validated.set(key, parsed)
            rawRows.set(key, parsed)
          },
          async delete(key) { validated.delete(key); return rawRows.delete(key) },
          async deleteMany(keys) {
            let count = 0
            for (const key of keys) { validated.delete(key); if (rawRows.delete(key)) count += 1 }
            return count
          },
        })
      }
      return { table: name => parsedTables.get(name), async close() {} }
    },
  }
}

function createPermSession({ preset, policy, overridePolicy, approvalRequest }) {
  let currentPreset = preset
  let currentOverride = overridePolicy
  const approvalCalls = []
  const agent = {
    id: 'sess-perm',
    session: { id: 'sess-perm', header: { origin: 'root', delegationDepth: 0 } },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }) },
  }
  const ctx = {
    get(key) {
      if (key === 'permissionPresets') {
        return { current: () => currentPreset }
      }
      return undefined
    },
  }
  const approval = {
    config: { policy },
    overrideOf: () => currentOverride,
    effectivePolicy() {
      throw new Error('FORBIDDEN: must not call private effectivePolicy()')
    },
    async request(req) {
      approvalCalls.push(req)
      if (approvalRequest) return approvalRequest(req)
      return 'allowed-once'
    },
  }
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    ctx,
    agent,
    approval,
    session: { sessionId: 'agy-perm-1', configOptions: [] },
    process: { promptCapabilities: { image: false }, async cancel() {}, async dispose() {}, async forceTerminate() {} },
    cwd: '/repo',
  })
  // Activate turn gate so onPermission runs in-turn.
  session.activeUpdate = () => {}
  session.promptSignal = new AbortController().signal

  return {
    session,
    approvalCalls,
    setPreset(next) { currentPreset = next },
    setOverride(next) { currentOverride = next },
  }
}

const PERM_OPTIONS = [
  { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
  { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
]

function permReq(kind, title = 'Tool action', extra = {}) {
  return {
    sessionId: 'agy-perm-1',
    toolCall: { toolCallId: extra.toolCallId ?? 'tc-1', kind, title, ...extra },
    options: PERM_OPTIONS,
  }
}

test('Host root inject never includes permissionPresets', () => {
  assert.equal(hostInject.includes('permissionPresets'), false)
})

test('Cases 1-5: 4-tier DSH permission matrix, live /permission switching, rpcSignal cancellation, and interaction_<hex8> filtering', async () => {
  let nextApprovalOutcome = 'rejected'
  const env = createPermSession({
    preset: 'danger-full-access',
    policy: 'never',
    approvalRequest: async () => nextApprovalOutcome,
  })
  const { session, approvalCalls } = env

  // Case 1: danger-full-access -> allow_once without approval.request (even when policy === 'never').
  const rDanger = await session.onPermission(permReq('execute', 'Run tests', { rawInput: { command: 'npm test' } }))
  assert.deepEqual(rDanger, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.equal(approvalCalls.length, 0)

  // Case 2: live switch to read-only (0 restarts) -> allows read/search, rejects write/execute/empty kind.
  env.setPreset('read-only')
  const rRead = await session.onPermission(permReq('read', 'Read file'))
  const rSearch = await session.onPermission(permReq('SEARCH', 'Grep repo'))
  assert.deepEqual(rRead, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.deepEqual(rSearch, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.equal(session.permissionDenied, undefined)

  for (const deniedKind of ['write', 'edit', 'execute', '', undefined]) {
    session.permissionDenied = false
    const rDenied = await session.onPermission(permReq(deniedKind, 'Mutate'))
    assert.deepEqual(rDenied, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
    assert.equal(session.permissionDenied, true)
  }
  assert.equal(approvalCalls.length, 0)

  // Case 3: workspace-write & auto with policy === 'never' -> deterministic reject_once (never calls approval.request).
  for (const preset of ['workspace-write', 'auto', 'custom', undefined]) {
    env.setPreset(preset)
    env.setOverride('never')
    session.permissionDenied = false
    const res = await session.onPermission(permReq('execute', 'Run shell'))
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
    assert.equal(session.permissionDenied, true)
  }
  assert.equal(approvalCalls.length, 0)

  // Case 4a: policy === 'ask' calls approval.request with combined reason and honors allowed-once / rejected.
  env.setPreset('workspace-write')
  env.setOverride(undefined)
  // approval.config.policy is 'never', so test override 'ask' as well:
  env.setOverride('ask')
  nextApprovalOutcome = 'allowed-once'
  const rAskAllow = await session.onPermission(permReq('execute', 'Run command', { rawInput: { command: 'ls -la' } }))
  assert.deepEqual(rAskAllow, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.equal(approvalCalls.length, 1)
  assert.equal(approvalCalls[0].reason, 'Run command: ls -la')

  nextApprovalOutcome = 'rejected'
  session.permissionDenied = false
  const rAskDeny = await session.onPermission(permReq('write', 'Write file', { rawInput: { path: '/tmp/a.txt' } }))
  assert.deepEqual(rAskDeny, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
  assert.equal(session.permissionDenied, true)
  assert.equal(approvalCalls[1].reason, 'Write file: /tmp/a.txt')
  assert.equal(buildPermissionReason({ title: 'Run ls -la', rawInput: { command: 'ls -la' } }), 'Run ls -la')

  // Case 5: interaction_<hex8> placeholders return silent cancelled without touching approval or permissionDenied.
  session.receivedAnyActivity = false
  session.hasSideEffects = false
  session.permissionDenied = false
  for (const placeholder of [
    { name: 'interaction_0a1b2c3d', title: 'Other', toolCallId: 'tc-9' },
    { name: 'normal', title: 'interaction_deadbeef', toolCallId: 'tc-10' },
    { name: 'normal', title: 'Other', toolCallId: 'interaction_ABCDEF12' },
  ]) {
    assert.equal(isInteractionPlaceholder({ toolCall: placeholder }), true)
    const rPlaceholder = await session.onPermission({
      sessionId: 'agy-perm-1',
      toolCall: placeholder,
      options: PERM_OPTIONS,
    })
    assert.deepEqual(rPlaceholder, { outcome: { outcome: 'cancelled' } })
  }
  assert.equal(approvalCalls.length, 2)
  assert.equal(session.receivedAnyActivity, false)
  assert.equal(session.hasSideEffects, false)
  assert.equal(session.permissionDenied, false)

  // Case 4b: ACP rpcSignal ($/cancel_request) aborts approval.request and returns cancelled.
  let observedAbortSignal
  const cancelSession = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    ctx: { get: () => undefined },
    agent: { id: 'a-rpc', session: { id: 'a-rpc' } },
    approval: {
      config: { policy: 'ask' },
      overrideOf: () => undefined,
      request({ signal }) {
        observedAbortSignal = signal
        return new Promise(resolve => {
          signal.addEventListener('abort', () => resolve('allowed-once'), { once: true })
        })
      },
    },
    session: { sessionId: 'agy-perm-1', configOptions: [] },
    process: { promptCapabilities: { image: false }, async cancel() {}, async dispose() {}, async forceTerminate() {} },
    cwd: '/repo',
  })
  cancelSession.activeUpdate = () => {}
  cancelSession.promptSignal = new AbortController().signal
  const rpcController = new AbortController()
  const pendingPerm = cancelSession.onPermission(permReq('execute', 'Slow'), rpcController.signal)
  rpcController.abort()
  const cancelledRes = await pendingPerm
  assert.equal(observedAbortSignal.aborted, true)
  assert.deepEqual(cancelledRes, { outcome: { outcome: 'cancelled' } })
  assert.equal(cancelSession.pendingPermissions, 0)
})

test('ACP_PERMISSION_DENIED message references DSH /permission presets and never mentions autoApproveTools', async () => {
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    ctx: { get: () => ({ current: () => 'read-only' }) },
    agent: { id: 'a-deny', session: { id: 'a-deny' } },
    approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
    session: { sessionId: 'agy-deny', configOptions: [] },
    process: {
      promptCapabilities: { image: false },
      async cancel() {},
      async dispose() {},
      async forceTerminate() {},
      prompt() {
        return (async () => {
          await session.onPermission({
            sessionId: 'agy-deny',
            toolCall: { toolCallId: 'tc-w', kind: 'write', title: 'Edit file' },
            options: PERM_OPTIONS,
          })
          return { stopReason: 'end_turn' }
        })()
      },
    },
    cwd: '/repo',
  })
  const chunks = []
  for await (const chunk of session.prompt('edit a file')) chunks.push(chunk)
  const finish = chunks.find(c => c.type === 'finish')
  assert.equal(finish?.reason?.kind, 'error')
  assert.equal(finish?.reason?.failure?.code, 'ACP_PERMISSION_DENIED')
  assert.match(finish?.reason?.failure?.message, /\/permission/)
  assert.doesNotMatch(finish?.reason?.failure?.message, /autoApproveTools/i)
})

test('Case 6: dsh_subagents is mounted for ordinary models, omitted for Orchestrator, and dsh_tools excludes overlapping delegation tools', async () => {
  let receivedMcpServers = []
  let currentModel = 'gemini-4-neon'
  const modelOptions = () => [
    { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'gemini-4-neon' }, { value: 'gemini-pro-orchestrator-neon' }] },
  ]
  const agent = {
    id: 'root-bridge-test',
    session: { id: 'root-bridge-test', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    ctx: { on: () => () => {} },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })

  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === 'root-bridge-test' ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/bridges' },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.new, ({ params }) => {
            receivedMcpServers = params.mcpServers
            return { sessionId: 'agy-bridges-1', configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.resume, ({ params }) => {
            receivedMcpServers = params.mcpServers
            return { configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
            if (params.configId === 'model') currentModel = params.value
            return { configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bridges ok' } },
            })
            return { stopReason: 'end_turn' }
          })
      }),
    },
    get(key) {
      if (key === 'agents') return ctx.agents
      if (key === 'tools') {
        return {
          getAll: () => [
            { name: 'render_ui', description: 'ui', parameters: { type: 'object' } },
            { name: 'list_subagent_routes', description: 'routes', parameters: { type: 'object' } },
            { name: 'delegate_with_choice', description: 'delegate', parameters: { type: 'object' } },
          ],
          execute: async () => ({ results: [] }),
        }
      }
      if (key === 'subagents') {
        return {
          getProvider: name => (name === 'spawn' ? { continuable: true } : undefined),
          resolveMaxDepth: () => 2,
          rootOf: a => a,
        }
      }
      if (key === 'sessionPersistence' || key === 'sessionQuery' || key === 'llm') return {}
      return undefined
    },
  }

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: 'gemini-4-neon',
      sessionId: 'root-bridge-test',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) {
      chunks.push(chunk)
    }
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'bridges ok'))
    assert.deepEqual(receivedMcpServers.map(s => s.name).sort(), ['dsh_subagents', 'dsh_tools'])

    const cachedSession = adapter.sessions.get('root-bridge-test')
    const toolBridge = cachedSession.bridges.find(b => b.mcpServer.name === 'dsh_tools')
    assert.equal(toolBridge.hasTool('render_ui'), true)
    assert.equal(toolBridge.hasTool('delegate_with_choice'), false)
    assert.equal(toolBridge.hasTool('list_subagent_routes'), false)

    // Verify openSubagentBridge omits executionSummary when child has no lastSummary.
    const noSummaryBridge = await openSubagentBridge({ ctx, agent, store: { snapshotBinding: () => undefined } })
    assert.ok(noSummaryBridge)
    assert.equal(noSummaryBridge.activeCallCount, 0)
    await noSummaryBridge.close()

    // Verify unified isSubagentSession check.
    assert.equal(isSubagentSession(agent, ctx), false)
    assert.equal(isSubagentSession({ session: { header: { origin: 'subagent' } } }, ctx), true)
    assert.equal(isSubagentSession({ session: { header: { delegationDepth: 1 } } }, ctx), true)
    assert.equal(isSubagentSession({ id: 'child' }, { get: () => ({ rootOf: () => agent }) }), true)

    // Switching to Orchestrator drops the dsh_subagents MCP bridge: it must not
    // delegate through DSH Agent Teams, it uses agy's native invoke_subagent.
    const history = [
      { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'bridges ok' }] },
    ]
    for await (const _chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-pro-orchestrator-neon', sessionId: 'root-bridge-test',
      messages: [...history, { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'delegate please' }] }],
    })) { /* drain */ }
    assert.deepEqual(receivedMcpServers.map(s => s.name), ['dsh_tools'])
    assert.equal(adapter.sessionMeta.get('root-bridge-test')?.subagentBridgeRequested, false)
    assert.equal(adapter.sessions.get('root-bridge-test').sessionId, 'agy-bridges-1', 'same agy session resumes after bridge-mode restart')

    // Switching back to an ordinary model mounts dsh_subagents again.
    currentModel = 'gemini-4-neon'
    for await (const _chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId: 'root-bridge-test',
      messages: [...history,
        { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'delegate please' }] },
        { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'bridges ok' }] },
        { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'normal again' }] },
      ],
    })) { /* drain */ }
    assert.deepEqual(receivedMcpServers.map(s => s.name).sort(), ['dsh_subagents', 'dsh_tools'])
    assert.equal(adapter.sessionMeta.get('root-bridge-test')?.subagentBridgeRequested, true)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('Case 7: utility() is rejected with ACP_UTILITY_DISABLED and /compact [focus] forwards optional focus text', async () => {
  const sentPrompts = []
  const agent = {
    id: 'sess-compact-1',
    session: { id: 'sess-compact-1', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  await store.put('sess-compact-1', {
    agySessionId: 'agy-cmp-1',
    cwd: '/repo/compact',
    forwardedUserCount: 1,
    lastForwardedMessageId: 'u1',
  })

  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === 'sess-compact-1' ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/compact' },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
          .onRequest(methods.agent.session.resume, () => ({
            configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
          }))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            sentPrompts.push(params.prompt.map(b => b.text).join(''))
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'usage_update', used: 1200, size: 200000 },
            })
            return { stopReason: 'end_turn' }
          })
      }),
    },
    get: () => undefined,
  }

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          provider: PROVIDER,
          model: 'gemini-4-neon',
          purpose: 'session-title',
          messages: [{ id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
        })) {
          // drain
        }
      },
      error => error.code === 'ACP_UTILITY_DISABLED',
    )

    const resEmpty = await adapter.compactSession(agent, '   ')
    assert.equal(resEmpty.kind, 'success')
    const resFocus = await adapter.compactSession(agent, '  focus on auth decisions  ')
    assert.equal(resFocus.kind, 'success')
    assert.deepEqual(sentPrompts, ['/compact', '/compact focus on auth decisions'])
  } finally {
    await adapter.dispose()
    await store.close()
  }
})

test('permission decisions are reported for audit (offered kinds, selected kind, preset/policy) without changing outcome', async () => {
  const env = createPermSession({ preset: 'danger-full-access', policy: 'never' })
  const seen = []
  env.session.onPermissionDecision = decision => seen.push(decision)
  const result = await env.session.onPermission(permReq('execute', 'Run tests'))
  assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].selected, 'allow_once')
  assert.deepEqual(seen[0].offeredKinds, ['allow_once', 'reject_once'])
  assert.equal(seen[0].reason, 'preset-danger-full-access')
  assert.equal(seen[0].preset, 'danger-full-access')
  assert.equal(seen[0].policy, 'never')
  assert.equal(seen[0].toolName, 'Run tests')
})

test('danger-full-access falls back to allow_always only when no allow_once is offered; ordinary asks never do', async () => {
  const allowAlwaysOnly = [{
    sessionId: 'agy-perm-1',
    toolCall: { toolCallId: 'tc-always', kind: 'execute', title: 'Run command' },
    options: [
      { optionId: 'always-1', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' },
    ],
  }]
  const danger = createPermSession({ preset: 'danger-full-access', policy: 'never' })
  const dangerDecision = await danger.session.onPermission(allowAlwaysOnly[0])
  assert.deepEqual(dangerDecision, { outcome: { outcome: 'selected', optionId: 'always-1' } })

  const ask = createPermSession({ preset: 'default', policy: 'ask', approvalRequest: async () => 'allowed-once' })
  const askDecision = await ask.session.onPermission(allowAlwaysOnly[0])
  assert.deepEqual(askDecision, { outcome: { outcome: 'cancelled' } })
})

test('Timeline systemPromptAppend merges with subagent policy, persists on Orchestrator, and reconnects on toggle', async () => {
  let receivedAppend
  let currentModel = 'gemini-4-neon'
  let timelineEnabled = true
  const modelOptions = () => [
    { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'gemini-4-neon' }, { value: 'gemini-pro-orchestrator-neon' }] },
  ]
  const agent = {
    id: 'root-tl-bridge',
    session: { id: 'root-tl-bridge', header: { origin: 'root', delegationDepth: 0 }, requestHeader: () => undefined },
    ctx: { on: () => () => {} },
    model: { current: () => ({ provider: PROVIDER, model: currentModel }), select() {} },
  }
  const storageDomain = createMemoryStorageDomain()
  const store = await BindingStore.open({ storageDomain })
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === 'root-tl-bridge' ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo/tl-bridges' },
    subprocess: {
      resolveExecutable: async bin => bin,
      spawn: () => createFakeAcpChild(app => {
        app
          .onRequest(methods.agent.initialize, () => ({
            protocolVersion: 1,
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          }))
          .onRequest(methods.agent.session.new, ({ params }) => {
            receivedAppend = params._meta?.antigravity?.systemPrompt?.append
            return { sessionId: 'agy-tl-1', configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.resume, ({ params }) => {
            receivedAppend = params._meta?.antigravity?.systemPrompt?.append
            return { configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
            if (params.configId === 'model') currentModel = params.value
            return { configOptions: modelOptions() }
          })
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            })
            return { stopReason: 'end_turn' }
          })
      }),
    },
    get(key) {
      if (key === 'agents') return ctx.agents
      if (key === 'tools') {
        return {
          getAll: () => (timelineEnabled
            ? [
                { name: 'timeline_tree', description: 'tree', parameters: { type: 'object' } },
                { name: 'timeline_tasks', description: 'tasks', parameters: { type: 'object' } },
                { name: 'render_ui', description: 'ui', parameters: { type: 'object' } },
              ]
            : [{ name: 'render_ui', description: 'ui', parameters: { type: 'object' } }]),
          execute: async () => ({ results: [] }),
        }
      }
      if (key === 'subagents') {
        return {
          getProvider: name => (name === 'spawn' ? { continuable: true } : undefined),
          resolveMaxDepth: () => 2,
          rootOf: a => a,
        }
      }
      if (key === 'sessionPersistence' || key === 'sessionQuery' || key === 'llm') return {}
      return undefined
    },
  }

  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    const history = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }]
    for await (const _ of adapter.stream({ provider: PROVIDER, model: 'gemini-4-neon', sessionId: 'root-tl-bridge', messages: history })) { /* drain */ }
    assert.equal(receivedAppend, `${DSH_TIMELINE_SYSTEM_PROMPT_APPEND}\n\n${DSH_SUBAGENT_SYSTEM_PROMPT_APPEND}`)
    assert.equal(adapter.sessionMeta.get('root-tl-bridge')?.timelineBridgeRequested, true)

    history.push({ id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
    history.push({ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'plan it' }] })
    for await (const _ of adapter.stream({ provider: PROVIDER, model: 'gemini-pro-orchestrator-neon', sessionId: 'root-tl-bridge', messages: history })) { /* drain */ }
    assert.ok(receivedAppend.includes(DSH_TIMELINE_SYSTEM_PROMPT_APPEND))
    assert.match(receivedAppend, /DSH Orchestrator Execution Policy/)
    assert.equal(adapter.sessions.get('root-tl-bridge').sessionId, 'agy-tl-1')
    assert.equal(adapter.sessionMeta.get('root-tl-bridge')?.timelineBridgeRequested, true)

    timelineEnabled = false
    history.push({ id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
    history.push({ id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'without timeline' }] })
    for await (const _ of adapter.stream({ provider: PROVIDER, model: 'gemini-pro-orchestrator-neon', sessionId: 'root-tl-bridge', messages: history })) { /* drain */ }
    assert.match(receivedAppend, /DSH Orchestrator Execution Policy/)
    assert.equal(receivedAppend.includes(DSH_TIMELINE_SYSTEM_PROMPT_APPEND), false)
    assert.equal(adapter.sessions.get('root-tl-bridge').sessionId, 'agy-tl-1')
    assert.equal(adapter.sessionMeta.get('root-tl-bridge')?.timelineBridgeRequested, false)
  } finally {
    await adapter.dispose()
    await store.close()
  }
})
