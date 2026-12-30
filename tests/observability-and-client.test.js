import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { isLocalDeployment } from '../src/host/deployment.js'
import { EventMapper } from '../src/host/event-mapper.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import { isInteractionPlaceholder, ProcessTracker } from '../src/host/process-updates.js'
import { RuntimeStatusService } from '../src/host/runtime-status.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('Case 1 & 2: ProcessTracker filters interaction_<hex8> and EventMapper separates reasoning from text without tool crumbs', () => {
  assert.equal(isInteractionPlaceholder({ name: 'interaction_a1b2c3d4' }), true)
  assert.equal(isInteractionPlaceholder({ toolCallId: 'interaction_00ff1122' }), true)
  assert.equal(isInteractionPlaceholder({ name: 'read_file', toolCallId: 'tc-1' }), false)

  const processEvents = []
  const mapper = new EventMapper({ onProcessUpdate: evt => processEvents.push(evt) })

  const ignored = mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'interaction_1234abcd',
    name: 'interaction_1234abcd',
    title: 'placeholder',
    status: 'in_progress',
  })
  assert.deepEqual(ignored, [])
  assert.equal(processEvents.length, 0)

  const thoughtChunks = mapper.update({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Analyzing the repository layout.' },
  })
  const toolChunks = mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-read-1',
    kind: 'read',
    name: 'read_file',
    title: 'Read package.json',
    rawInput: { path: 'package.json' },
    status: 'in_progress',
  })
  assert.deepEqual(toolChunks, [])
  assert.equal(processEvents.length, 1)
  assert.equal(processEvents[0].activeTool?.name, 'read_file')

  mapper.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-read-1',
    status: 'completed',
    rawOutput: { exit_code: 0 },
  })
  const textChunks = mapper.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Here is the summary.' },
  })
  const ended = mapper.end()
  const reasoningText = [...thoughtChunks, ...ended]
    .filter(c => c.type === 'reasoning-delta' || (c.type === 'block-end' && c.block?.type === 'reasoning'))
    .map(c => c.text ?? c.block?.text ?? '')
    .join('\n')
  assert.equal(reasoningText.includes('▸ ['), false)
  assert.equal(reasoningText.includes('✓ ['), false)
  assert.ok(textChunks.some(c => c.type === 'text-delta' && c.text.includes('Here is the summary.')))
})

test('Case 3: lastSummary is strictly <= 2048 bytes and chars even with large multi-byte inputs', () => {
  const tracker = new ProcessTracker()
  for (let i = 0; i < 40; i += 1) {
    tracker.consume({
      sessionUpdate: 'tool_call',
      toolCallId: `tc-${i}`,
      kind: 'execute',
      name: 'run_command',
      title: `执行第 ${i} 步超长中文命令检查_${'测试'.repeat(30)}`,
      rawInput: { command: `npm test -- --grep=${i}_${'x'.repeat(80)}` },
      status: 'completed',
      rawOutput: { exit_code: 0 },
    })
  }
  const summary = tracker.buildLastSummary()
  assert.ok(summary && summary.length > 0)
  assert.ok(summary.length <= 2048)
  assert.ok(Buffer.byteLength(summary, 'utf8') <= 2048)

  const orchTracker = new ProcessTracker()
  orchTracker.consume({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-sub',
    name: 'invoke_subagent',
    kind: 'other',
    title: 'Run invoke_subagent',
    rawInput: { Role: 'QA Auditor', Prompt: 'Check tests\n' + 'z'.repeat(1000) },
    status: 'completed',
  })
  orchTracker.consume({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-focus',
    name: 'update_focus',
    kind: 'other',
    title: 'Run update_focus',
    rawInput: { focus: 'Verifying orchestrator audit' },
    status: 'completed',
  })
  const orchSummary = orchTracker.buildLastSummary()
  assert.ok(orchSummary.includes('QA Auditor'))
  assert.ok(orchSummary.includes('Verifying orchestrator audit'))
  assert.ok(orchSummary.length <= 320)
})

test('Case 4: RuntimeStatusService serves JSON snapshots, NDJSON live stream, and cleans up on abort/dispose', async () => {
  let now = 10_000
  const service = new RuntimeStatusService({ get: () => undefined }, { now: () => now })

  service.update('s1', { phase: 'running', startedAt: 9_000, contextUsed: 1200, contextSize: 200000 })
  const snapRes = await service.handleRequest(new Request('http://localhost/api/antigravity-acp/status?sessionId=s1'))
  assert.equal(snapRes.status, 200)
  const snapBody = await snapRes.json()
  assert.equal(snapBody.ok, true)
  assert.equal(snapBody.status.phase, 'running')
  assert.equal(snapBody.status.elapsedMs, 1000)
  assert.equal(snapBody.status.contextUsed, 1200)

  const controller = new AbortController()
  const streamRes = await service.handleRequest(
    new Request('http://localhost/api/antigravity-acp/status?sessionId=s1&stream=1', { signal: controller.signal }),
  )
  assert.equal(streamRes.status, 200)
  assert.match(streamRes.headers.get('content-type') ?? '', /application\/x-ndjson/i)

  const reader = streamRes.body.getReader()
  const decoder = new TextDecoder()
  const first = await reader.read()
  const firstLine = JSON.parse(decoder.decode(first.value).trim())
  assert.equal(firstLine.phase, 'running')

  now += 500
  service.update('s1', { contextUsed: 450, contextSize: 200000, phase: 'idle', startedAt: null })
  const second = await reader.read()
  const secondLine = JSON.parse(decoder.decode(second.value).trim())
  assert.equal(secondLine.phase, 'idle')
  assert.equal(secondLine.contextUsed, 450)

  controller.abort()
  const afterAbort = await reader.read()
  assert.equal(afterAbort.done, true)
  assert.equal(service.subscribers.get('s1')?.size ?? 0, 0)

  service.dispose()
  const disposedRes = await service.handleRequest(new Request('http://localhost/api/antigravity-acp/status?sessionId=s1'))
  assert.equal(disposedRes.status, 503)
})

test('Case 5: NativeAcpSession.prompt emits only single real billedUsage chunk (no synthetic context chunk)', async () => {
  const statusEvents = []
  const summaries = []
  const fakeProcess = {
    promptCapabilities: { image: false },
    async prompt(_sid, _input, _sig) {
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 1000,
          cachedReadTokens: 8000,
          cachedWriteTokens: 200,
          outputTokens: 300,
          thoughtTokens: 100,
          totalTokens: 9500,
        },
      }
    },
    async dispose() {},
  }
  const session = new NativeAcpSession({
    runtime: {},
    config: {},
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    process: fakeProcess,
    session: { sessionId: 'agy-1', configOptions: [] },
    onStatusUpdate: patch => statusEvents.push(patch),
  })

  const chunks = []
  const gen = session.prompt([{ type: 'text', text: 'hi' }], undefined, {
    onTurnSummary: summary => summaries.push(summary),
  })
  const firstStep = gen.next()
  session.handleUpdate({
    sessionId: 'agy-1',
    update: { sessionUpdate: 'usage_update', used: 9500, size: 200000 },
  })
  session.handleUpdate({
    sessionId: 'agy-1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
  })
  chunks.push((await firstStep).value)
  for await (const c of gen) chunks.push(c)

  const usageChunks = chunks.filter(c => c?.type === 'usage')
  assert.equal(usageChunks.length, 1)
  assert.equal(usageChunks[0].usage.cacheReadTokens, 8000)
  assert.ok(statusEvents.some(e => e.contextUsed === 9500 && e.contextSize === 200000))
  assert.equal(summaries.length, 0)
})

test('Case 5b: NativeAcpSession.prompt emits [billedUsage, contextUsage] when multi-step billed prompt exceeds lastUsage.used', async () => {
  const session = new NativeAcpSession({
    runtime: {},
    config: {},
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    session: { sessionId: 'agy-multi', configOptions: [] },
    process: {
      promptCapabilities: { image: false },
      async prompt() {
        return {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 100_000,
            cachedReadTokens: 1_680_000,
            cachedWriteTokens: 20_000,
            outputTokens: 15_000,
            totalTokens: 1_815_000,
          },
        }
      },
      async dispose() {},
    },
  })

  const chunks = []
  const gen = session.prompt([{ type: 'text', text: 'inspect repo' }])
  const firstStep = gen.next()
  session.handleUpdate({
    sessionId: 'agy-multi',
    update: { sessionUpdate: 'usage_update', used: 467_000, size: 1_048_576 },
  })
  session.handleUpdate({
    sessionId: 'agy-multi',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
  })
  chunks.push((await firstStep).value)
  for await (const c of gen) chunks.push(c)

  const usageChunks = chunks.filter(c => c?.type === 'usage')
  assert.equal(usageChunks.length, 2)
  assert.equal(usageChunks[0].usage.totalTokens, 1_815_000)
  assert.equal(usageChunks[0].usage.cacheReadTokens, 1_680_000)
  const scaled = usageChunks[1].usage
  assert.equal(scaled.inputTokens + scaled.cacheReadTokens + scaled.cacheWriteTokens, 467_000)
  assert.ok(Math.abs(scaled.cacheReadTokens / 467_000 - 1_680_000 / 1_800_000) < 0.001)
})

test('Case 6: Client module only adds its own chat node key, never shadows native slots, and has a clean root inject', () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  assert.equal(source.includes('antigravity-tool-activity'), true)
  assert.equal(source.includes('antigravity-plan'), true)
  assert.equal(source.includes('antigravity-commands'), true)
  assert.equal(source.includes('antigravity-model-switch'), true)
  assert.equal((source.match(/name:\s*'conversation\.chat\.node'/g) ?? []).length, 4)
  assert.equal(source.includes("key: 'tool-call'"), false)
  assert.equal(source.includes("id: 'usage'"), false)
  assert.equal(source.includes('conversation.input.model.label'), false)
  assert.equal(/\bid\s*:\s*['"]usage['"]/.test(source), false)
  const allowedClientReqs = new Set([
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-store',
  ])
  const foundClientReqs = [...source.matchAll(/require\s*\(\s*['"](@deepseek-ai\/dsh-client-[^'"]+)['"]\s*\)/g)].map(m => m[1])
  assert.ok(foundClientReqs.every(req => allowedClientReqs.has(req)), `Forbidden internal dsh-client require: ${foundClientReqs.join(', ')}`)
  assert.equal(source.includes('autoApproveTools'), false)

  const styleMatch = source.match(/const toolStyles = `([\s\S]*?)`/)
  assert.ok(styleMatch, 'toolStyles block must exist')
  const css = styleMatch[1]
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'CSS must not contain literal hex colors')
  assert.equal(/rgba?\(/i.test(css), false, 'CSS must not contain literal rgb/rgba colors')
  assert.equal(css.includes('--ds-font-family-sans'), false, 'must not reference nonexistent --ds-font-family-sans')

  let loadedModule
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    console, URL, Date, Math, Set, Map, Promise, setTimeout, clearTimeout,
  })
  const uiStub = new Proxy({ writeClipboard: async () => true }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      return () => null
    },
  })
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return { createElement: () => null }
    if (name === 'react-dom') return { createPortal: () => null }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return uiStub
    if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore: init => ({ getSnapshot: () => init, subscribe: () => () => {}, setState: () => {} }) }
    throw new Error(`Unexpected require: ${name}`)
  })
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms', 'uiConversation'])
})

test('isLocalDeployment allows loopback webServer even when connection.allowsRemoteAuthorities is true (Tailscale trustedHosts)', () => {
  const makeCtx = (host, allowsRemoteAuthorities) => ({
    get(key) {
      if (key === 'webServer') return host === undefined ? undefined : { host }
      if (key === 'connection') return { allowsRemoteAuthorities }
      return undefined
    },
  })
  assert.equal(isLocalDeployment(makeCtx('127.0.0.1', true)), true)
  assert.equal(isLocalDeployment(makeCtx('::1', true)), true)
  assert.equal(isLocalDeployment(makeCtx('0.0.0.0', true)), false)
  assert.equal(isLocalDeployment(makeCtx('0.0.0.0', false)), false)
  assert.equal(isLocalDeployment(makeCtx(undefined, true)), true)
})

test('compact() clears stale pre-compact usage and sets compacted: true when agy reports summarization usage >= before', async () => {
  const service = new RuntimeStatusService({ get: () => undefined })
  const session = new NativeAcpSession({
    runtime: {},
    config: {},
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    onStatusUpdate: patch => service.update('s-compact', patch),
    session: { sessionId: 'agy-c1', configOptions: [] },
    process: {
      promptCapabilities: { image: false },
      async prompt(_sid, input) {
        if (input === '/compact') {
          session.handleUpdate({
            sessionId: 'agy-c1',
            update: { sessionUpdate: 'usage_update', used: 87000, size: 1048576 },
          })
        } else {
          session.handleUpdate({
            sessionId: 'agy-c1',
            update: { sessionUpdate: 'usage_update', used: 25300, size: 1048576 },
          })
          session.handleUpdate({
            sessionId: 'agy-c1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          })
        }
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } }
      },
      async dispose() {},
    },
  })

  session.lastUsage = { used: 81100, size: 1048576 }
  const compactRes = await session.compact()
  assert.equal(compactRes.after.used, undefined)
  let snap = service.getSnapshot('s-compact')
  assert.equal(snap.contextUsed, null)
  assert.equal(snap.compacted, true)

  for await (const _ of session.prompt([{ type: 'text', text: 'next' }])) {
    // drain
  }
  snap = service.getSnapshot('s-compact')
  assert.equal(snap.contextUsed, 25300)
  assert.equal(snap.compacted, false)
})
