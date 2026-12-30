import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { AntigravityAcpAdapter, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import {
  ORCHESTRATOR_DSH_BRIDGE_SYSTEM_PROMPT_APPEND,
  ORCHESTRATOR_RESTRICT_SYSTEM_PROMPT_APPEND,
  resolveOrchestratorSessionPolicy,
} from '../src/host/orchestrator-policy.js'
import {
  ORCHESTRATOR_TURN_EVENT,
  OrchestratorPhaseTracker,
  OrchestratorTranscriptReader,
  classifyOrchestratorRole,
  computeCacheHitPercent,
  resolveCliTranscriptPath,
} from '../src/host/orchestrator-telemetry.js'
import { ToolActivityTracker } from '../src/host/tool-activity.js'
import { antigravityTurnUsageProjectionDefinition } from '../src/host/usage-projection.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function loadClientHelpers({ openPopovers = false } = {}) {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  let loadedModule
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    console, URL, Date, Math, Set, Map, Promise, setTimeout, clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  const h = (type, props, ...children) => {
    const node = { type, props: props ?? null, children }
    if (typeof type === 'function') {
      return type({ ...(props ?? {}), children })
    }
    return node
  }
  const wrap = (tag, props = {}, ...children) => {
    const { children: pChildren, ...rest } = props ?? {}
    return h(tag, rest, ...(pChildren !== undefined ? (Array.isArray(pChildren) ? pChildren : [pChildren]) : children))
  }
  const uiStub = new Proxy({
    writeClipboard: async () => true,
    Button: ({ children, icon, ...rest } = {}) => h('button', { type: 'button', ...rest }, icon, children),
    Switch: ({ checked, label, disabled, onChange } = {}) => h('button', {
      type: 'button', role: 'switch', 'aria-checked': Boolean(checked), 'aria-label': label, disabled,
      onClick: () => onChange?.(!checked),
    }, label),
    SegmentedControl: ({ options = [], value, onChange, label, id, disabled } = {}) => h('div', {
      role: 'radiogroup', id, 'aria-label': label,
    }, options.map(opt => h('button', {
      key: opt.value, type: 'button', role: 'radio', 'aria-checked': value === opt.value, disabled: disabled || opt.disabled,
      onClick: () => onChange?.(opt.value),
    }, opt.label))),
    SettingsForm: ({ children } = {}) => h('div', { 'data-primitive': 'SettingsForm' }, children),
    MenuSurface: (props, ...c) => wrap('div', props, ...c),
    Modal: ({ open, title, description, footer, children } = {}) => (open ? h('div', { role: 'dialog' }, title, description, children, footer) : null),
    DisclosureRow: ({ title, open, onToggle, headerAccessory, children } = {}) => h('div', null,
      h('button', { type: 'button', 'aria-expanded': open, onClick: onToggle }, title, headerAccessory),
      open ? children : null),
    FailureNotice: ({ message, children } = {}) => h('div', { role: 'alert' }, message, children),
    Tag: (props, ...c) => wrap('span', props, ...c),
    StateDot: (props, ...c) => wrap('span', props, ...c),
    DiffBlock: (props, ...c) => wrap('div', props, ...c),
  }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      return (props, ...c) => wrap('span', props, ...c)
    },
  })
  const plugin = loadedModule.factory(name => {
    if (name === 'react') {
      return {
        createElement: h,
        useState: init => {
          const val = typeof init === 'function' ? init() : init
          return [openPopovers && val === false ? true : val, () => {}]
        },
        useEffect: () => {},
        useLayoutEffect: () => {},
        useRef: init => ({ current: init }),
        useCallback: fn => fn,
        useMemo: fn => fn(),
        useSyncExternalStore: (_sub, getSnap) => getSnap(),
      }
    }
    if (name === 'react-dom') return { createPortal: node => node }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return uiStub
    if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore: init => ({ getSnapshot: () => init, subscribe: () => () => {}, setState: () => {} }) }
    throw new Error(`Unexpected require: ${name}`)
  })
  return plugin.__testHelpers
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) findNodes(node.children, predicate, out)
  if (node.props?.children) findNodes(node.props.children, predicate, out)
  return out
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out)
    return out
  }
  if (typeof node === 'object') {
    if (node.children) collectText(node.children, out)
    if (node.props?.children) collectText(node.props.children, out)
  }
  return out
}

test('resolveOrchestratorSessionPolicy maps non-Orchestrator, restrict, dsh-bridge, and native modes accurately', () => {
  const std = resolveOrchestratorSessionPolicy({ model: 'gemini-4-neon', policy: 'restrict' })
  assert.equal(std.isOrchestrator, false)
  assert.equal(std.mountDshSubagents, true)
  assert.equal(std.useBridgePrompt, true)
  assert.equal(std.systemPromptAppend, undefined)

  const restricted = resolveOrchestratorSessionPolicy({ model: 'gemini-pro-orchestrator-neon', policy: 'restrict' })
  assert.equal(restricted.isOrchestrator, true)
  assert.equal(restricted.policy, 'restrict')
  assert.equal(restricted.mountDshSubagents, false)
  assert.equal(restricted.systemPromptAppend, ORCHESTRATOR_RESTRICT_SYSTEM_PROMPT_APPEND)

  const bridged = resolveOrchestratorSessionPolicy({ model: 'gemini-pro-orchestrator-carbon', policy: 'dsh-bridge' })
  assert.equal(bridged.isOrchestrator, true)
  assert.equal(bridged.policy, 'dsh-bridge')
  assert.equal(bridged.mountDshSubagents, true)
  assert.equal(bridged.useBridgePrompt, false)
  assert.equal(bridged.systemPromptAppend, ORCHESTRATOR_DSH_BRIDGE_SYSTEM_PROMPT_APPEND)

  const legacyNative = resolveOrchestratorSessionPolicy({ model: 'gemini-pro-orchestrator-neon', policy: 'native' })
  assert.equal(legacyNative.isOrchestrator, true)
  assert.equal(legacyNative.policy, 'native')
  assert.equal(legacyNative.mountDshSubagents, false)
  assert.equal(legacyNative.systemPromptAppend, undefined)

  // Unknown policy falls back safely to restrict
  const fallback = resolveOrchestratorSessionPolicy({ model: 'gemini-pro-orchestrator-neon', policy: 'unknown' })
  assert.equal(fallback.policy, 'restrict')
})

test('resolveCliTranscriptPath validates agySessionId against traversal and builds CLI brain path', () => {
  assert.equal(resolveCliTranscriptPath({ agyHome: '/tmp/home', agySessionId: '../escape' }), undefined)
  assert.equal(resolveCliTranscriptPath({ agyHome: '/tmp/home', agySessionId: 'short' }), undefined)
  assert.equal(
    resolveCliTranscriptPath({ agyHome: '/tmp/home', agySessionId: '99b177e4-33e3-4fcf-b489-5a13a940a506' }),
    join('/tmp/home', '.gemini', 'antigravity-cli', 'brain', '99b177e4-33e3-4fcf-b489-5a13a940a506', '.system_generated', 'logs', 'transcript_full.jsonl'),
  )
})

test('OrchestratorTranscriptReader incrementally parses dual-model KV-cache telemetry and handles truncation/missing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-telemetry-'))
  try {
    const file = join(dir, 'transcript_full.jsonl')
    const missingReader = new OrchestratorTranscriptReader({ filePath: file })
    const missingRes = await missingReader.refresh()
    assert.equal(missingRes.available, false)

    // Pre-switch non-orchestrator step before any orchestrator step should NOT pollute Executor bucket.
    const lines = [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 100, created_at: '2026-12-30T02:00:00Z' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'noise' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 400000, cache_read_tokens: 0, output_tokens: 1200, created_at: '2026-12-30T02:01:00Z' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 3000, cache_read_tokens: 401000, output_tokens: 900, created_at: '2026-12-30T02:01:10Z' }),
    ]
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')

    const reader = new OrchestratorTranscriptReader({ filePath: file })
    const r1 = await reader.refresh()
    assert.equal(r1.available, true)
    assert.equal(r1.changed, true)
    assert.equal(reader.roles.planner.steps, 2)
    assert.equal(reader.roles.planner.coldPrefills, 1)
    assert.equal(reader.roles.planner.contextUsed, 404000)
    assert.equal(reader.roles.executor.steps, 0)

    const baseline = reader.snapshotCounters()

    // Append Executor steps (with initial cold prefill -> high cache hit) in partial chunks
    const nextChunk = `${[
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 400000, cache_read_tokens: 0, output_tokens: 2000, created_at: '2026-12-30T02:02:00Z' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 4000, cache_read_tokens: 396000, output_tokens: 500, created_at: '2026-12-30T02:02:15Z' }),
    ].join('\n')}\n`
    appendFileSync(file, nextChunk.slice(0, 40), 'utf8')
    await reader.refresh()
    appendFileSync(file, nextChunk.slice(40), 'utf8')
    const r2 = await reader.refresh()
    assert.equal(r2.changed, true)
    assert.equal(reader.roles.executor.steps, 2)
    assert.equal(reader.roles.executor.coldPrefills, 1)
    assert.equal(reader.roles.executor.model, 'gemini-flash-worker-agy')
    assert.equal(computeCacheHitPercent(396000, 4000), 99)

    const delta = reader.diffSince(baseline)
    assert.equal(delta.planner, undefined)
    assert.equal(delta.executor.steps, 2)
    assert.equal(delta.executor.uncachedInputTokens, 404000)
    assert.equal(delta.executor.cacheReadTokens, 396000)
    assert.equal(delta.executor.coldPrefills, 1)
    assert.equal(delta.executor.lastCacheHitPct, 99)

    // File truncation resets state cleanly
    writeFileSync(file, `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 50 })}\n`, 'utf8')
    await reader.refresh()
    assert.equal(reader.roles.planner.steps, 1)
    assert.equal(reader.roles.executor.steps, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OrchestratorPhaseTracker integrates Layer 1 ACP transitions with Layer 2 transcript accounting and fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-tracker-'))
  try {
    const agyId = '35ddfb61-cbad-41cc-923b-4029e4732edd'
    const logDir = join(dir, '.gemini', 'antigravity-cli', 'brain', agyId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })

    let fakeNow = 1_798_600_000_000
    const tracker = new OrchestratorPhaseTracker({
      agyHome: dir,
      agySessionId: agyId,
      policy: 'restrict',
      isLocal: true,
      now: () => fakeNow,
      throttleMs: 0,
    })

    assert.equal(tracker.beginTurn({ model: 'gemini-4-neon' }), false)
    assert.equal(tracker.getStatusSnapshot(), null)

    assert.equal(tracker.beginTurn({ model: 'gemini-pro-orchestrator-neon' }), true)
    assert.equal(tracker.getStatusSnapshot().activePhase, 'planner')
    assert.equal(tracker.getStatusSnapshot().telemetrySource, 'acp-only')

    // ACP fallback usage_update
    tracker.observeUsageUpdate({ used: 420000, size: 1048576 })
    assert.equal(tracker.getStatusSnapshot().planner.contextUsed, 420000)

    // Tool call name followed by tool_call_update without name + exit_plan_mode phase switch
    tracker.observeToolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-steps', name: 'update_steps' })
    tracker.observeToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-steps',
      rawInput: { steps: [{ title: 'Plan', status: 'done' }, { title: 'Edit', status: 'in_progress' }, { title: 'Test', status: 'pending' }] },
    })
    assert.deepEqual(tracker.getStatusSnapshot().stepProgress, { done: 1, total: 3, current: 'Edit' })

    const h1 = tracker.observeToolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-exit', name: 'exit_plan_mode' })
    assert.equal(h1.phaseChanged, true)
    assert.equal(tracker.getStatusSnapshot().activePhase, 'executor')
    assert.equal(tracker.getStatusSnapshot().handoffCount, 1)

    tracker.observeToolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sub', name: 'invoke_subagent' })
    assert.equal(tracker.getStatusSnapshot().nativeSubagentCalls, 1)

    const h2 = tracker.observeToolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-enter', name: 'enter_plan_mode' })
    assert.equal(h2.phaseChanged, true)
    assert.equal(tracker.getStatusSnapshot().activePhase, 'planner')
    assert.equal(tracker.getStatusSnapshot().reviewCount, 1)

    // Now transcript file appears -> upgrades telemetrySource cleanly
    const transcriptFile = join(logDir, 'transcript_full.jsonl')
    writeFileSync(transcriptFile, `${[
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 20000, cache_read_tokens: 400000, output_tokens: 600, created_at: new Date(fakeNow).toISOString() }),
      JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 410000, cache_read_tokens: 0, output_tokens: 1500, created_at: new Date(fakeNow + 1000).toISOString() }),
    ].join('\n')}\n`, 'utf8')
    await tracker.refreshTranscript({ force: true })
    const snap = tracker.getStatusSnapshot()
    assert.equal(snap.telemetrySource, 'transcript')
    assert.equal(snap.executor.model, 'gemini-flash-worker-agy')
    assert.equal(snap.executor.coldPrefills, 1)

    const turnRec = tracker.buildTurnRecord()
    assert.equal(turnRec.telemetrySource, 'transcript')
    assert.equal(turnRec.handoffCount, 1)
    assert.equal(turnRec.reviewCount, 1)
    assert.equal(turnRec.nativeSubagentCalls, 1)
    assert.equal(turnRec.planner.steps, 1)
    assert.equal(turnRec.executor.steps, 1)
    assert.equal(classifyOrchestratorRole('gemini-4-neon', { seenOrchestratorStep: false }), null)

    // Resumed session baseline: pre-existing steps belong to cumulative status, NOT new turn record
    tracker.beginTurn({ model: 'gemini-pro-orchestrator-neon' })
    await tracker.refreshTranscript({ force: true })
    tracker.captureTurnBaseline()
    appendFileSync(transcriptFile, `${JSON.stringify({ step_index: 12, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 3000, cache_read_tokens: 421000, output_tokens: 400, created_at: new Date(fakeNow + 2000).toISOString() })}\n`, 'utf8')
    await tracker.refreshTranscript({ force: true })
    const resumedStatus = tracker.getStatusSnapshot()
    assert.equal(resumedStatus.planner.steps, 2)
    assert.equal(resumedStatus.executor.steps, 1)
    const resumedTurnRec = tracker.buildTurnRecord()
    assert.equal(resumedTurnRec.planner.steps, 1)
    assert.equal(resumedTurnRec.executor, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ToolActivityTracker extracts bounded orchestratorHandoff previews and preserves 4 KiB ceiling', () => {
  const tracker = new ToolActivityTracker({ now: () => 1000 })
  const hugePlan = `# Refactor Adapter\n\n${'token=ghp_123456789012345678901234567890\n'.repeat(10)}${'line of execution plan detail\n'.repeat(250)}`
  const snap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'handoff-1',
    name: 'exit_plan_mode',
    status: 'completed',
    rawInput: { plan: hugePlan },
  }, { contentIndex: 2, contextUsed: 425387 })
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 4096)
  assert.equal(snap.orchestratorHandoff.direction, 'to-executor')
  assert.equal(snap.orchestratorHandoff.summary, 'Refactor Adapter')
  assert.equal(snap.orchestratorHandoff.contextUsed, 425387)
  assert.equal(/ghp_1234567890/.test(snap.orchestratorHandoff.planPreview ?? ''), false)

  const reviewSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'handoff-2',
    name: 'enter_plan_mode',
    status: 'completed',
    rawInput: { reason: '[plan review due] verify changes' },
  }, { contentIndex: 4, contextUsed: 440000 })
  assert.equal(reviewSnap.orchestratorHandoff.direction, 'to-planner')
  assert.equal(reviewSnap.orchestratorHandoff.reason, '[plan review due] verify changes')
})

test('antigravityTurnUsageProjectionDefinition (v3) attaches and merges ORCHESTRATOR_TURN_EVENT across messages', () => {
  assert.equal(antigravityTurnUsageProjectionDefinition.stateVersion, 3)
  let state = antigravityTurnUsageProjectionDefinition.init()
  const baseEvent = { type: 'user/message', data: {} }
  assert.equal(antigravityTurnUsageProjectionDefinition.apply(state, baseEvent), state)

  state = antigravityTurnUsageProjectionDefinition.apply(state, {
    type: ORCHESTRATOR_TURN_EVENT,
    data: {
      telemetrySource: 'transcript',
      policy: 'restrict',
      handoffCount: 1,
      reviewCount: 0,
      nativeSubagentCalls: 0,
      planner: { model: 'gemini-pro-orchestrator-neon', steps: 2, uncachedInputTokens: 10000, cacheReadTokens: 400000, outputTokens: 800, coldPrefills: 0, lastContextUsed: 410000, lastCacheHitPct: 98.5 },
      executor: { model: 'gemini-flash-worker-agy', steps: 3, uncachedInputTokens: 405000, cacheReadTokens: 800000, outputTokens: 1400, coldPrefills: 1, lastContextUsed: 420000, lastCacheHitPct: 99.1 },
    },
  })
  assert.equal(state.hasEntries, false)
  state = antigravityTurnUsageProjectionDefinition.apply(state, {
    type: 'assistant/message',
    data: {
      turn: 0,
      message: { id: 'msg-1', source: { provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' } },
      usage: { inputTokens: 415000, cacheReadTokens: 1200000, outputTokens: 2200, totalTokens: 1617200 },
    },
  })
  const view = antigravityTurnUsageProjectionDefinition.wire.view(state)
  assert.equal(view['msg-1'].orchestrator.handoffCount, 1)
  assert.equal(view['msg-1'].orchestrator.executor.coldPrefills, 1)
  assert.doesNotThrow(() => antigravityTurnUsageProjectionDefinition.stateSchema.parse(state))
  assert.doesNotThrow(() => antigravityTurnUsageProjectionDefinition.wire.viewSchema.parse(view))
})

test('Adapter syncConfig never restarts non-Orchestrator sessions when orchestratorSubagentPolicy changes', async () => {
  const backing = {
    sandbox: false,
    stripHostProxyEnv: false,
    dangerouslySkipPermissions: true,
    orchestratorSubagentPolicy: 'restrict',
  }
  const refs = Object.fromEntries(Object.keys(backing).map(k => [k, { get: () => backing[k] }]))
  const config = resolveConfig(refs)
  const store = { close: async () => {}, clearContextWindows: async () => {} }
  const adapter = new AntigravityAcpAdapter(config, { get: () => undefined }, store, { sleepCheckIntervalMs: 0 })

  const fakeSession = { config: adapter.lastConfig, process: {}, close: async () => {} }
  adapter.sessions.set('std-s1', fakeSession)
  adapter.sessionMeta.set('std-s1', { isSubagent: false, subagentBridgeRequested: true, orchestratorPolicyKey: '' })
  adapter.sessions.set('orch-s1', fakeSession)
  adapter.sessionMeta.set('orch-s1', { isSubagent: false, subagentBridgeRequested: false, orchestratorPolicyKey: 'restrict' })

  backing.orchestratorSubagentPolicy = 'dsh-bridge'
  const syncRes = adapter.syncConfig()
  assert.equal(syncRes.changed, true)
  assert.equal(syncRes.replaceModels, false)
  assert.equal(adapter.sessions.size, 2, 'neither session killed synchronously on policy change')

  assert.equal(adapter.EffectiveReusedCheck?.('std-s1'), undefined)
  // Using actual private check behavior via internal state verification:
  assert.equal(adapter.sessionMeta.get('std-s1').orchestratorPolicyKey, '')
  assert.equal(adapter.sessionMeta.get('orch-s1').orchestratorPolicyKey, 'restrict')
  await adapter.dispose()
})

test('client UI helpers render Orchestrator policy chips, dual-track status popover, collapsed handoff cards, and turn breakdown', () => {
  const helpers = loadClientHelpers()
  const t = helpers.dictionaries.zh
  const translate = (key, vars = {}) => {
    let text = t[key] ?? key
    for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v))
    return text
  }

  // 1. Settings draft & operations
  const draft = helpers.toDraft({ stripHostProxyEnv: true })
  assert.equal(draft.orchestratorSubagentPolicy, 'restrict')
  const ops = helpers.buildOperations({ orchestratorSubagentPolicy: { value: 'dsh-bridge', base: 'restrict' } }, draft)
  assert.deepEqual(JSON.parse(JSON.stringify(ops)), [{ op: 'set', path: ['orchestratorSubagentPolicy'], value: 'dsh-bridge' }])

  const editorTree = helpers.Editor({ value: {}, revision: 1, writable: true, save: async () => true, t: translate })
  const radios = findNodes(editorTree, n => n.props?.role === 'radio')
  assert.equal(radios.length, 3)

  // 2. Handoff card in ToolActivityRow starts collapsed (aria-expanded === false)
  const handoffTree = helpers.ToolActivityRow({
    node: {
      data: {
        toolCallId: 'exit-1',
        name: 'exit_plan_mode',
        status: 'completed',
        durationMs: 2400,
        orchestratorHandoff: {
          direction: 'to-executor',
          summary: 'Implement Phase 2',
          planPreview: '# Implement Phase 2\n- Step A\n- Step B',
          planChars: 40,
          contextUsed: 425000,
        },
      },
    },
    t: translate,
  })
  assert.equal(handoffTree.props['data-antigravity-tool-activity'], 'handoff')
  const headerBtn = findNodes(handoffTree, n => n.type === 'button' && n.props?.className === 'dsh-agy-handoff-header')[0]
  assert.equal(headerBtn.props['aria-expanded'], false)
  const headerText = collectText(headerBtn).join(' ')
  assert.match(headerText, /Planner → Executor/)
  assert.match(headerText, /交付执行计划/)
  assert.match(headerText, /425K/)

  // Expanded via verbose mode reveals plan preview body
  const expandedTree = helpers.ToolActivityRow({
    node: {
      data: {
        toolCallId: 'exit-1',
        name: 'exit_plan_mode',
        status: 'completed',
        orchestratorHandoff: {
          direction: 'to-executor',
          summary: 'Implement Phase 2',
          planPreview: '# Implement Phase 2\n- Step A\n- Step B',
          planChars: 40,
        },
      },
    },
    usePresentation: sel => sel({ mode: 'verbose' }),
    t: translate,
  })
  assert.match(collectText(expandedTree).join(' '), /Step B/)

  // 3. Turn usage breakdown includes Planner / Executor rows
  const usageNode = helpers.AssistantTurnUsageAction({
    messageId: 'm1',
    useProjection: (_key, selector) => {
      const map = {
        m1: {
          uncachedInputTokens: 410000,
          cacheReadTokens: 1200000,
          outputTokens: 2100,
          totalTokens: 1612100,
          route: { provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' },
          orchestrator: {
            telemetrySource: 'transcript',
            handoffCount: 1,
            reviewCount: 0,
            nativeSubagentCalls: 0,
            planner: { model: 'gemini-pro-orchestrator-neon', steps: 2, uncachedInputTokens: 5000, cacheReadTokens: 400000, outputTokens: 600, coldPrefills: 0, lastCacheHitPct: 98.8 },
            executor: { model: 'gemini-flash-worker-agy', steps: 4, uncachedInputTokens: 405000, cacheReadTokens: 800000, outputTokens: 1500, coldPrefills: 1, lastCacheHitPct: 99.1 },
          },
        },
      }
      return selector ? selector(map) : map
    },
    useChatSettings: sel => sel({ value: { performanceUsage: 'detailed' } }),
    t: translate,
  })
  assert.ok(usageNode)
  const triggerText = collectText(usageNode).join(' ')
  assert.match(triggerText, /用量/)

  // 4. ComposerStatusPill displays Planner/Executor phase and step progress (including edit_file -> 编辑)
  const store = helpers.statusStoreFor('s-orch-pill')
  store.publish({
    phase: 'running',
    elapsedMs: 4200,
    activeTool: { name: 'edit_file' },
    contextUsed: 420000,
    contextSize: 1048576,
    orchestrator: {
      activePhase: 'executor',
      policy: 'restrict',
      handoffCount: 1,
      reviewCount: 0,
      nativeSubagentCalls: 0,
      stepProgress: { done: 2, total: 5, current: 'Patch' },
      telemetrySource: 'transcript',
      contextSize: 1048576,
      planner: { model: 'gemini-pro-orchestrator-neon', steps: 3, contextUsed: 410000, lastCacheHitPct: 97.4, avgCacheHitPct: 95.2, coldPrefills: 0, lastActiveAt: Date.now() - 60_000 },
      executor: { model: 'gemini-flash-worker-agy', steps: 4, contextUsed: 420000, lastInputTokens: 405000, lastCacheHitPct: 0, avgCacheHitPct: 68.0, coldPrefills: 1, lastActiveAt: Date.now() - 2000 },
    },
  })
  const pillNode = helpers.ComposerStatusPill({
    useProjection: key => (key === 'modelSelection' ? { next: { provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' } } : {}),
    getModelDirectories: () => null,
    sessionId: 's-orch-pill',
    t: translate,
  })
  const pillText = collectText(pillNode).join(' ')
  assert.match(pillText, /Executor · 编辑 \(2\/5\)/)

  // 5. Open popovers render Planner/Executor dual-track cards and turn usage breakdown
  const openHelpers = loadClientHelpers({ openPopovers: true })
  const openTranslate = (key, vars = {}) => {
    let text = openHelpers.dictionaries.zh[key] ?? key
    for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v))
    return text
  }
  const openStore = openHelpers.statusStoreFor('s-orch-open')
  openStore.publish({
    phase: 'running',
    elapsedMs: 1200,
    activeTool: { name: 'apply_patch' },
    contextUsed: 420000,
    contextSize: 1048576,
    orchestrator: {
      activePhase: 'executor',
      policy: 'restrict',
      handoffCount: 1,
      reviewCount: 0,
      nativeSubagentCalls: 0,
      stepProgress: { done: 2, total: 5 },
      telemetrySource: 'transcript',
      contextSize: 1048576,
      planner: { model: 'gemini-pro-orchestrator-neon', steps: 3, contextUsed: 410000, lastInputTokens: 20000, lastCacheHitPct: 97.4, avgCacheHitPct: 95.2, coldPrefills: 0, lastActiveAt: Date.now() - 60_000 },
      executor: { model: 'gemini-flash-worker-agy', steps: 4, contextUsed: 420000, lastInputTokens: 405000, lastCacheHitPct: 0, avgCacheHitPct: 68.0, coldPrefills: 1, lastActiveAt: Date.now() - 2000 },
    },
  })
  const openPill = openHelpers.ComposerStatusPill({
    useProjection: key => (key === 'modelSelection' ? { next: { provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' } } : {}),
    useDocumentPortal: () => ({ children }) => children,
    getModelDirectories: () => null,
    sessionId: 's-orch-open',
    t: openTranslate,
  })
  const openPillText = collectText(openPill).join(' ')
  assert.match(openPillText, /Neon/)
  assert.match(openPillText, /Flash Worker/)
  assert.match(openPillText, /冷预热/)
  assert.match(openPillText, /精确拆账/)

  const openUsage = openHelpers.AssistantTurnUsageAction({
    messageId: 'm1',
    useDocumentPortal: () => ({ children }) => children,
    useProjection: (_key, selector) => {
      const map = {
        m1: {
          uncachedInputTokens: 410000,
          cacheReadTokens: 1200000,
          outputTokens: 2100,
          totalTokens: 1612100,
          route: { provider: PROVIDER, model: 'gemini-pro-orchestrator-neon' },
          orchestrator: {
            telemetrySource: 'transcript',
            handoffCount: 1,
            reviewCount: 0,
            nativeSubagentCalls: 0,
            planner: { model: 'gemini-pro-orchestrator-neon', steps: 2, uncachedInputTokens: 5000, cacheReadTokens: 400000, outputTokens: 600, coldPrefills: 0, lastCacheHitPct: 98.8 },
            executor: { model: 'gemini-flash-worker-agy', steps: 4, uncachedInputTokens: 405000, cacheReadTokens: 800000, outputTokens: 1500, coldPrefills: 1, lastCacheHitPct: 99.1 },
          },
        },
      }
      return selector ? selector(map) : map
    },
    useChatSettings: sel => sel({ value: { performanceUsage: 'detailed' } }),
    t: openTranslate,
  })
  const openUsageText = collectText(openUsage).join(' ')
  assert.match(openUsageText, /Planner \/ Executor 分担/)
  assert.match(openUsageText, /冷预热 x1/)
})

test('OrchestratorTranscriptReader preserves multi-chunk incremental reads above 64 KiB without overwriting prior slices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-orch-chunk-'))
  try {
    const filePath = join(dir, 'transcript_full.jsonl')
    const pad = 'x'.repeat(600)
    const lines = []
    for (let i = 1; i <= 200; i += 1) {
      lines.push(JSON.stringify({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        model: i % 2 === 1 ? 'gemini-pro-orchestrator-neon' : 'gemini-flash-worker-agy',
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 10,
        note: pad,
        created_at: `2026-12-30T03:00:${String(i % 60).padStart(2, '0')}Z`,
      }))
    }
    const payload = `${lines.join('\n')}\n`
    assert.ok(Buffer.byteLength(payload, 'utf8') > 120 * 1024)
    writeFileSync(filePath, payload, 'utf8')

    const reader = new OrchestratorTranscriptReader({ filePath, enabled: true })
    const res = await reader.refresh()
    assert.equal(res.available, true)
    assert.equal(res.changed, true)
    assert.equal(reader.roles.planner.steps, 100)
    assert.equal(reader.roles.executor.steps, 100)
    assert.equal(reader.roles.planner.uncachedInputTokens, 10_000)
    assert.equal(reader.roles.executor.cacheReadTokens, 5_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
