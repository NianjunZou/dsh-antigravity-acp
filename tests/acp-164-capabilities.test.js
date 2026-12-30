import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { agent, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import { AntigravityAcpAdapter } from '../src/host/adapter.js'
import { AcpProcess } from '../src/host/acp-process.js'
import { buildCatalogFromSession, resolveTargetEffort } from '../src/host/catalog.js'
import { resolveConfig } from '../src/host/config.js'
import { DiagnosticsService } from '../src/host/diagnostics.js'
import { isLegacyAntigravityProvider } from '../src/host/model-family-guard.js'
import { buildPromptBlocks } from '../src/host/model-utils.js'
import { NativeAcpSession } from '../src/host/native-session.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createFakeRuntime({
  supportsAdditionalDirectories = true,
  supportsSessionClose = true,
  supportsSystemPromptAppend = true,
  agentVersion = '1.6.4',
  useSnakeCaseCaps = false,
  hangClose = false,
  onNew,
  onResume,
  onLoad,
  onFork,
  onClose,
} = {}) {
  const spawns = []
  return {
    spawns,
    async resolveExecutable(bin) { return bin },
    spawn() {
      const clientToAgent = new PassThrough()
      const agentToClient = new PassThrough()
      const stderr = new EventEmitter()
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      let exited = false
      const finish = () => {
        if (exited) return
        exited = true
        clientToAgent.end()
        agentToClient.end()
        resolveDone({ code: 0, signal: null })
      }
      const sessionCaps = {
        resume: {},
        load: {},
        fork: {},
        ...(supportsAdditionalDirectories ? { additionalDirectories: {} } : {}),
        ...(supportsSessionClose ? { close: {} } : {}),
      }
      const antigravityMeta = supportsSystemPromptAppend
        ? { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true } }
        : undefined
      const app = agent({ name: 'fake-agy-164' })
        .onRequest(methods.agent.initialize, async () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: agentVersion },
          agentCapabilities: useSnakeCaseCaps
            ? {
                load_session: true,
                session_capabilities: sessionCaps,
                promptCapabilities: { image: true, embeddedContext: true },
                ...(antigravityMeta ? { _meta: antigravityMeta } : {}),
              }
            : {
                loadSession: true,
                sessionCapabilities: sessionCaps,
                promptCapabilities: { image: true, embeddedContext: true },
                ...(antigravityMeta ? { _meta: antigravityMeta } : {}),
              },
        }))
        .onRequest(methods.agent.session.new, async ({ params }) => {
          onNew?.(params)
          return {
            sessionId: 'agy-s1',
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini Neon' },
                  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                ],
              },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
            ],
            models: { availableModels: [{ modelId: 'gemini-4-neon-low' }, { modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-neon-xhigh' }, { modelId: 'gemini-pro-orchestrator-neon' }] },
          }
        })
        .onRequest(methods.agent.session.resume, async ({ params }) => {
          onResume?.(params)
          return {
            sessionId: params.sessionId,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini Neon' },
                  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                ],
              },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
            ],
          }
        })
        .onRequest(methods.agent.session.load, async ({ params }) => {
          onLoad?.(params)
          return {
            sessionId: params.sessionId,
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] },
            ],
          }
        })
        .onRequest(methods.agent.session.setConfigOption, async ({ params }) => ({
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: params.configId === 'model' ? params.value : 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
              ],
            },
            { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
          ],
        }))
        .onRequest('session/close', async ({ params }) => {
          onClose?.(params)
          if (hangClose) {
            await new Promise(() => {})
          }
          return {}
        })
        .onRequest(methods.agent.session.prompt, async ({ params }) => {
          await conn.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          })
          return { stopReason: 'end_turn' }
        })
      app.request({ method: 'session/fork' }, async ({ params }) => {
        onFork?.(params)
        return {
          sessionId: 'agy-fork-1',
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }] },
          ],
        }
      })
      const conn = app.connect(ndJsonStream(Writable.toWeb(agentToClient), Readable.toWeb(clientToAgent)))
      clientToAgent.once('end', () => {
        try { conn.close() } catch {}
        finish()
      })
      const child = {
        stdin: clientToAgent,
        stdout: agentToClient,
        stderr,
        done,
        terminate() {
          try { conn.close() } catch {}
          finish()
        },
        async waitForExit() {
          await done
          return true
        },
      }
      spawns.push(child)
      return child
    },
  }
}

test('AcpProcess passes additionalDirectories only when advertised and non-empty (camelCase & snake_case)', async () => {
  const newCalls = []
  const runtimeCamel = createFakeRuntime({
    supportsAdditionalDirectories: true,
    onNew: params => newCalls.push(params),
  })
  const proc1 = await AcpProcess.start({
    runtime: runtimeCamel,
    config: resolveConfig(),
    cwd: '/repo/main',
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  assert.equal(proc1.supportsAdditionalDirectories, true)
  await proc1.newSession('/repo/main', [], undefined, ['/repo/extra-a', '/repo/extra-b'])
  assert.deepEqual(newCalls[0].additionalDirectories, ['/repo/extra-a', '/repo/extra-b'])
  await proc1.newSession('/repo/main', [], undefined, [])
  assert.equal('additionalDirectories' in newCalls[1], false)
  await proc1.dispose()

  const snakeCalls = []
  const runtimeSnake = createFakeRuntime({
    supportsAdditionalDirectories: true,
    useSnakeCaseCaps: true,
    onNew: params => snakeCalls.push(params),
  })
  const proc2 = await AcpProcess.start({
    runtime: runtimeSnake,
    config: resolveConfig(),
    cwd: '/repo/main',
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  assert.equal(proc2.supportsAdditionalDirectories, true)
  assert.equal(proc2.supportsLoadSession, true)
  await proc2.newSession('/repo/main', [], undefined, ['/repo/extra-c'])
  assert.deepEqual(snakeCalls[0].additionalDirectories, ['/repo/extra-c'])
  await proc2.dispose()

  const unsupportedCalls = []
  const runtimeOld = createFakeRuntime({
    supportsAdditionalDirectories: false,
    onNew: params => unsupportedCalls.push(params),
  })
  const proc3 = await AcpProcess.start({
    runtime: runtimeOld,
    config: resolveConfig(),
    cwd: '/repo/main',
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  assert.equal(proc3.supportsAdditionalDirectories, false)
  await proc3.newSession('/repo/main', [], undefined, ['/repo/extra-a'])
  assert.equal('additionalDirectories' in unsupportedCalls[0], false)
  await proc3.dispose()
})

test('Adapter resolves DSH workspaceRegistry extra dirs, reconnects on change keeping agySessionId, and reports count in diagnostics', async () => {
  const newParams = []
  const resumeParams = []
  const closeCalls = []
  const runtime = createFakeRuntime({
    supportsAdditionalDirectories: true,
    supportsSessionClose: true,
    onNew: params => newParams.push(params),
    onResume: params => resumeParams.push(params),
    onClose: params => closeCalls.push(params),
  })

  let workspaceResources = [
    { kind: 'dir', path: '/repo/main' },
    { kind: 'dir', path: '/repo/shared' },
    { kind: 'dir', path: '/repo/shared' },
    { kind: 'dir', path: '/repo/docs' },
  ]
  const workspaceRegistry = {
    resolveBySession: id => (id === 's-multi' ? { id: 'ws-1', defaultEnvironmentId: 'env-1' } : undefined),
    environments: {
      get: envId => (envId === 'env-1' ? { id: 'env-1', resources: workspaceResources } : undefined),
    },
  }
  const bindings = new Map()
  const store = {
    get: id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    getCatalogCache: () => undefined,
    getContextWindow: () => undefined,
  }
  const fakeAgent = {
    id: 's-multi',
    session: { id: 's-multi', header: { origin: 'root' } },
  }
  const ctx = {
    subprocess: runtime,
    workingDirectory: { get: () => '/repo/main' },
    agents: { get: id => (id === 's-multi' ? fakeAgent : undefined) },
    get: key => {
      if (key === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig(), ctx, store, { sleepCheckIntervalMs: 0 })
  const diagnostics = new DiagnosticsService(ctx, { store, adapter })

  try {
    const firstTurn = adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 's-multi',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })
    for await (const _chunk of firstTurn) {}
    assert.equal(newParams.length, 1)
    assert.deepEqual(newParams[0].additionalDirectories, ['/repo/shared', '/repo/docs'])

    const diag1 = await diagnostics.list()
    assert.equal(diag1[0].additionalDirectoriesCount, 2)

    workspaceResources = [
      { kind: 'dir', path: '/repo/main' },
      { kind: 'dir', path: '/repo/shared' },
      { kind: 'dir', path: '/repo/infra' },
      { kind: 'dir', path: '/repo/tools' },
    ]
    const secondTurn = adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 's-multi',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    })
    for await (const _chunk of secondTurn) {}

    assert.equal(closeCalls.length, 1)
    assert.equal(closeCalls[0].sessionId, 'agy-s1')
    assert.equal(resumeParams.length, 1)
    assert.equal(resumeParams[0].sessionId, 'agy-s1')
    assert.deepEqual(resumeParams[0].additionalDirectories, ['/repo/shared', '/repo/infra', '/repo/tools'])

    const diag2 = await diagnostics.list()
    assert.equal(diag2[0].additionalDirectoriesCount, 3)
  } finally {
    await adapter.dispose()
  }
})

test('NativeAcpSession.close() sends bounded session/close and never hangs; forceClose() skips session/close', async () => {
  const closedIds = []
  const runtimeHangingClose = createFakeRuntime({
    supportsSessionClose: true,
    hangClose: true,
    onClose: params => closedIds.push(params.sessionId),
  })
  const session = await NativeAcpSession.start({
    runtime: runtimeHangingClose,
    config: resolveConfig(),
    cwd: '/repo/main',
    closeSessionTimeoutMs: 50,
  })
  const start = Date.now()
  await session.close()
  const elapsed = Date.now() - start
  assert.deepEqual(closedIds, ['agy-s1'])
  assert.ok(elapsed < 1500, `expected bounded session/close timeout, got ${elapsed}ms`)

  const forceClosedIds = []
  const runtimeForce = createFakeRuntime({
    supportsSessionClose: true,
    onClose: params => forceClosedIds.push(params.sessionId),
  })
  const session2 = await NativeAcpSession.start({
    runtime: runtimeForce,
    config: resolveConfig(),
    cwd: '/repo/main',
  })
  await session2.forceClose()
  assert.deepEqual(forceClosedIds, [])
})

test('buildPromptBlocks converts DSH FileBlock to ACP resource_link and degrades gracefully without host path', async () => {
  const blocksWithPath = await buildPromptBlocks([
    {
      id: 'm1',
      role: 'user',
      content: [
        { type: 'text', text: 'Please inspect this PDF' },
        { type: 'file', attachment: { attachmentId: 'att-1', name: 'Q4 Report.pdf', bytes: 4200 } },
      ],
    },
  ], {
    attachments: {
      fileHostPath: ref => `/var/data/attachments/${ref.attachmentId}/Q4 Report.pdf`,
    },
  })
  assert.deepEqual(blocksWithPath, [
    { type: 'text', text: 'Please inspect this PDF' },
    {
      type: 'resource_link',
      uri: 'file:///var/data/attachments/att-1/Q4%20Report.pdf',
      name: 'Q4 Report.pdf',
      size: 4200,
    },
  ])

  const blocksFallback = await buildPromptBlocks([
    {
      id: 'm2',
      role: 'user',
      content: [
        { type: 'file', attachment: { attachmentId: 'att-2', name: 'spec.md', bytes: 128 } },
      ],
    },
  ], {
    attachments: {
      fileHostPath: () => undefined,
    },
  })
  assert.deepEqual(blocksFallback, [
    { type: 'text', text: '[attached file: spec.md (128 bytes); host path unavailable]' },
  ])
})

test('catalog recognizes none/max thought levels and degrades cleanly without polluting models that lack them', () => {
  const catalog = buildCatalogFromSession({
    configOptions: [
      {
        id: 'model',
        options: [
          { value: 'gemini-5-pro', name: 'Gemini 5 Pro' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'none', name: 'None' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ],
    availableModels: [
      { modelId: 'gemini-5-pro-none' },
      { modelId: 'gemini-5-pro-low' },
      { modelId: 'gemini-5-pro-high' },
      { modelId: 'gemini-5-pro-max' },
      { modelId: 'claude-opus-5-5-low' },
      { modelId: 'claude-opus-5-5-high' },
    ],
    promptCapabilities: { image: true },
  })

  const gemini = catalog.models.find(m => m.id === 'gemini-5-pro')
  const claude = catalog.models.find(m => m.id === 'claude-opus-5-5')
  assert.deepEqual(gemini.reasoning.efforts.map(e => e.id), ['none', 'low', 'high', 'max'])
  assert.deepEqual(claude.reasoning.efforts.map(e => e.id), ['low', 'high'])

  const withNoneAndMax = { options: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] }
  assert.equal(resolveTargetEffort(withNoneAndMax, 'max'), 'max')
  assert.equal(resolveTargetEffort(withNoneAndMax, 'off'), 'none')
  assert.equal(resolveTargetEffort(withNoneAndMax, 'none'), 'none')
  assert.equal(resolveTargetEffort(withNoneAndMax, 'xhigh'), 'max')

  const legacyOnly = { options: [{ value: 'low' }, { value: 'high' }] }
  assert.equal(resolveTargetEffort(legacyOnly, 'max'), 'high')
  assert.equal(resolveTargetEffort(legacyOnly, 'none'), 'low')
})

test('manifest keeps 0.4.x SemVer tolerance, externalizes dsh-storage-domain peer, and guards experimental session-store import', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.dependencies['@deepseek-ai/dsh-storage-domain'], undefined)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-storage-domain'], '^0.4.0-rc.1')
  for (const [dep, range] of Object.entries(pkg.peerDependencies)) {
    if (dep.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(range, '^0.4.0-rc.1', `expected ^0.4.0-rc.1 peer range for ${dep}`)
    }
  }

  const adapterSource = readFileSync(join(root, 'src/host/adapter.js'), 'utf8')
  assert.equal(
    /import\s*\{[^}]*\bappendPluginRecord\b[^}]*\}\s*from\s*['"]@deepseek-ai\/dsh-session-store['"]/.test(adapterSource),
    false,
    'adapter.js must not statically named-import experimental appendPluginRecord',
  )
  assert.equal(
    /import\s+\*\s+as\s+sessionStore\s+from\s+['"]@deepseek-ai\/dsh-session-store['"]/.test(adapterSource),
    true,
  )

  assert.equal(isLegacyAntigravityProvider('acp-antigravity'), true)
  assert.equal(isLegacyAntigravityProvider('acp-antigravity-acp'), true)
  assert.equal(isLegacyAntigravityProvider('acp-custom-antigravity-work'), true)
  assert.equal(isLegacyAntigravityProvider('antigravity-native'), true)
  assert.equal(isLegacyAntigravityProvider('antigravity-acp'), false)
  assert.equal(isLegacyAntigravityProvider('deepseek'), false)
})

test('AcpProcess forwards _meta.antigravity.systemPrompt.append and eagerMcpServers according to agy capabilities/version', async () => {
  const calls = { new: [], resume: [], load: [], fork: [] }
  const runtimeSupported = createFakeRuntime({
    supportsSystemPromptAppend: true,
    agentVersion: '1.6.5',
    onNew: p => calls.new.push(p),
    onResume: p => calls.resume.push(p),
    onLoad: p => calls.load.push(p),
    onFork: p => calls.fork.push(p),
  })
  const proc = await AcpProcess.start({
    runtime: runtimeSupported,
    config: resolveConfig(),
    cwd: '/repo/main',
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  assert.equal(proc.supportsSystemPromptAppend, true)
  assert.equal(proc.supportsEagerMcpServers, true)
  const directive = 'Use dsh_subagents instead of invoke_subagent.'
  await proc.newSession('/repo/main', [], undefined, undefined, { systemPromptAppend: directive, eagerMcpServers: ['dsh_subagents'] })
  await proc.resumeSession('agy-s1', '/repo/main', [], undefined, undefined, { systemPromptAppend: directive, eagerMcpServers: ['dsh_subagents'] })
  await proc.loadSession('agy-s1', '/repo/main', [], undefined, undefined, { systemPromptAppend: directive, eagerMcpServers: ['dsh_subagents'] })
  await proc.forkSession('agy-s1', '/repo/main', [], undefined, undefined, { systemPromptAppend: directive, eagerMcpServers: ['dsh_subagents'] })
  await proc.newSession('/repo/main', [], undefined, undefined, { systemPromptAppend: '   ' })

  assert.equal(calls.new[0]._meta?.antigravity?.systemPrompt?.append, directive)
  assert.deepEqual(calls.new[0]._meta?.antigravity?.eagerMcpServers, ['dsh_subagents'])
  assert.equal(calls.resume[0]._meta?.antigravity?.systemPrompt?.append, directive)
  assert.deepEqual(calls.resume[0]._meta?.antigravity?.eagerMcpServers, ['dsh_subagents'])
  assert.equal(calls.load[0]._meta?.antigravity?.systemPrompt?.append, directive)
  assert.deepEqual(calls.load[0]._meta?.antigravity?.eagerMcpServers, ['dsh_subagents'])
  assert.equal(calls.fork[0]._meta?.antigravity?.systemPrompt?.append, directive)
  assert.deepEqual(calls.fork[0]._meta?.antigravity?.eagerMcpServers, ['dsh_subagents'])
  assert.equal('_meta' in calls.new[1], false)
  await proc.dispose()

  const unsupportedCalls = []
  const runtimeOld = createFakeRuntime({
    supportsSystemPromptAppend: false,
    agentVersion: '1.5.20',
    onNew: p => unsupportedCalls.push(p),
  })
  const procOld = await AcpProcess.start({
    runtime: runtimeOld,
    config: resolveConfig(),
    cwd: '/repo/main',
    onUpdate: () => {},
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  })
  assert.equal(procOld.supportsSystemPromptAppend, false)
  assert.equal(procOld.supportsEagerMcpServers, false)
  await procOld.newSession('/repo/main', [], undefined, undefined, { systemPromptAppend: directive, eagerMcpServers: ['dsh_subagents'] })
  assert.equal('_meta' in unsupportedCalls[0], false)
  await procOld.dispose()
})

test('Adapter injects _meta.antigravity.systemPrompt.append for non-Orchestrator with dsh_subagents, omits it for Orchestrator, and re-applies on switch back', async () => {
  const newParams = []
  const resumeParams = []
  const runtime = createFakeRuntime({
    supportsSystemPromptAppend: true,
    onNew: p => newParams.push(p),
    onResume: p => resumeParams.push(p),
  })
  const bindings = new Map()
  const store = {
    get: id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    getCatalogCache: () => undefined,
    getContextWindow: () => undefined,
  }
  const fakeAgent = {
    id: 's-one-context',
    ctx: { on: () => () => {} },
    session: { id: 's-one-context', header: { origin: 'root', delegationDepth: 0 } },
    model: { current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon' }) },
  }
  const ctx = {
    subprocess: runtime,
    workingDirectory: { get: () => '/repo/main' },
    agents: { get: id => (id === 's-one-context' ? fakeAgent : undefined) },
    get: key => {
      if (key === 'agents') return { get: id => (id === 's-one-context' ? fakeAgent : undefined) }
      if (key === 'sessionPersistence' || key === 'sessionQuery') return {}
      if (key === 'llm') return { listProviders: () => [], listModels: async () => [] }
      if (key === 'subagents') {
        return {
          getProvider: name => (name === 'spawn' ? { continuable: true } : undefined),
          resolveMaxDepth: () => 2,
        }
      }
      return undefined
    },
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig(), ctx, store, { sleepCheckIntervalMs: 0 })

  try {
    // Turn 1: non-Orchestrator mounts dsh_subagents and injects systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 's-one-context',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {}
    assert.equal(newParams.length, 1)
    assert.ok(newParams[0].mcpServers.some(s => s.name === 'dsh_subagents'))
    assert.match(newParams[0]._meta?.antigravity?.systemPrompt?.append ?? '', /mcp_dsh_subagents_start_subagent/)
    assert.match(newParams[0]._meta?.antigravity?.systemPrompt?.append ?? '', /invoke_subagent/)

    // Turn 2: switching to Orchestrator drops dsh_subagents and injects restrict systemPrompt.append by default
    const history1 = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-pro-orchestrator-neon',
      sessionId: 's-one-context',
      messages: [...history1, { id: 'u2', role: 'user', content: [{ type: 'text', text: 'orchestrate' }] }],
    })) {}
    assert.equal(resumeParams.length, 1)
    assert.equal(resumeParams[0].mcpServers.some(s => s.name === 'dsh_subagents'), false)
    assert.match(resumeParams[0]._meta?.antigravity?.systemPrompt?.append ?? '', /DSH Orchestrator Execution Policy/)

    // Turn 3: switching back to non-Orchestrator re-mounts dsh_subagents and re-injects systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 's-one-context',
      messages: [
        ...history1,
        { id: 'u2', role: 'user', content: [{ type: 'text', text: 'orchestrate' }] },
        { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { id: 'u3', role: 'user', content: [{ type: 'text', text: 'back to neon' }] },
      ],
    })) {}
    assert.equal(resumeParams.length, 2)
    assert.ok(resumeParams[1].mcpServers.some(s => s.name === 'dsh_subagents'))
    assert.match(resumeParams[1]._meta?.antigravity?.systemPrompt?.append ?? '', /mcp_dsh_subagents_start_subagent/)
  } finally {
    await adapter.dispose()
  }
})

test('NativeAcpSession forwards bridge systemPromptAppend on fork and resume->load fallback, and omits it when subagent bridge is unavailable', async () => {
  const forkParams = []
  const loadParams = []
  let failResume = false
  const runtime = createFakeRuntime({
    supportsSystemPromptAppend: true,
    onFork: p => forkParams.push(p),
    onLoad: p => loadParams.push(p),
    onResume: () => {
      if (failResume) throw new Error('resume unavailable')
    },
  })
  const fakeBridge = {
    mcpServer: { name: 'dsh_subagents', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] },
    systemPromptAppend: 'DSH One-Context directive',
    close: async () => {},
  }

  const forked = await NativeAcpSession.start({
    runtime,
    config: resolveConfig(),
    cwd: '/repo/main',
    forkFromSessionId: 'agy-parent',
    bridges: [fakeBridge],
  })
  assert.equal(forkParams.length, 1)
  assert.equal(forkParams[0]._meta?.antigravity?.systemPrompt?.append, 'DSH One-Context directive')
  await forked.close()

  failResume = true
  const loaded = await NativeAcpSession.start({
    runtime,
    config: resolveConfig(),
    cwd: '/repo/main',
    sessionId: 'agy-parent',
    bridges: [fakeBridge],
  })
  assert.equal(loadParams.length, 1)
  assert.equal(loadParams[0]._meta?.antigravity?.systemPrompt?.append, 'DSH One-Context directive')
  await loaded.close()

  // When host disables subagents (maxDepth = 0), Adapter mounts no subagent bridge and omits systemPrompt.append.
  const newParams = []
  const runtimeNoSub = createFakeRuntime({
    supportsSystemPromptAppend: true,
    onNew: p => newParams.push(p),
  })
  const bindings = new Map()
  const store = {
    get: id => bindings.get(id),
    put: async (id, value) => { bindings.set(id, value) },
    listBindings: () => [...bindings.entries()],
    getCatalogCache: () => undefined,
    getContextWindow: () => undefined,
  }
  const fakeAgent = {
    id: 's-depth-zero',
    ctx: { on: () => () => {} },
    session: { id: 's-depth-zero', header: { origin: 'subagent', delegationDepth: 2 } },
    model: { current: () => ({ provider: 'antigravity-acp', model: 'gemini-4-neon' }) },
  }
  const ctx = {
    subprocess: runtimeNoSub,
    workingDirectory: { get: () => '/repo/main' },
    agents: { get: id => (id === 's-depth-zero' ? fakeAgent : undefined) },
    get: key => {
      if (key === 'agents') return { get: id => (id === 's-depth-zero' ? fakeAgent : undefined) }
      if (key === 'sessionPersistence' || key === 'sessionQuery') return {}
      if (key === 'llm') return { listProviders: () => [], listModels: async () => [] }
      if (key === 'subagents') {
        return {
          getProvider: name => (name === 'spawn' ? { continuable: true } : undefined),
          resolveMaxDepth: () => 0,
        }
      }
      return undefined
    },
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig(), ctx, store, { sleepCheckIntervalMs: 0 })
  try {
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 's-depth-zero',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'leaf work' }] }],
    })) {}
    assert.equal(newParams.length, 1)
    assert.equal(newParams[0].mcpServers.some(s => s.name === 'dsh_subagents'), false)
    assert.equal(newParams[0]._meta?.antigravity?.systemPrompt, undefined)
  } finally {
    await adapter.dispose()
  }
})
