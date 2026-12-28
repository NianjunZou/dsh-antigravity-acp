import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('client module registers expected slots/locale and cleans up completely on dispose', () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  let loadedModule
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) { loadedModule = entry },
      },
    },
    console,
    URL,
    Date,
    Math,
    Set,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  assert.equal(loadedModule.id, '@pianner/dsh-antigravity-acp')

  const plugin = loadedModule.factory(name => {
    if (name === 'react') return { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) }
    if (name === 'react-dom') return { createPortal: () => null }
    throw new Error(`Unexpected require: ${name}`)
  })
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms', 'uiConversation'])

  const activeSlots = new Map()
  const activeLocales = new Set()
  const activeDefinitions = new Map()
  const effects = []

  const ctx = {
    locale: {
      register: ns => {
        activeLocales.add(ns)
        return () => { activeLocales.delete(ns) }
      },
      bind: () => key => key,
    },
    configForms: {
      get: () => ({ mutate: async () => true }),
    },
    uiConversation: {
      events: {
        register: definition => {
          activeDefinitions.set(definition.kind, definition)
          return () => { activeDefinitions.delete(definition.kind) }
        },
      },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: desc => {
        const key = `${desc.name}:${desc.id ?? desc.key}`
        activeSlots.set(key, desc)
        return () => { activeSlots.delete(key) }
      },
    },
    effect: fn => {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    inject: () => {},
  }

  plugin.apply(ctx)
  assert.equal(activeLocales.has('antigravityAcp'), true)
  assert.equal(activeDefinitions.has('antigravity-tool-activity'), true)
  assert.equal(activeDefinitions.has('antigravity-plan'), true)
  assert.equal(activeDefinitions.has('antigravity-commands'), true)
  assert.equal(activeSlots.has('conversation.chat.node:antigravity-tool-activity'), true)
  assert.equal(activeSlots.has('conversation.chat.node:antigravity-plan'), true)
  assert.equal(activeSlots.has('conversation.chat.node:antigravity-commands'), true)
  assert.equal(activeSlots.has('shell.overlay:antigravity-acp-legacy-takeover-confirm'), true)
  assert.equal(activeSlots.has('conversation.chat.node:tool-call'), false)
  assert.equal(activeSlots.has('conversation.composer.dock:usage'), false)
  assert.equal(activeSlots.has('conversation.composer.dock:antigravity-acp-notice'), false)
  assert.equal(activeSlots.has('conversation.chat.node:antigravity-acp/failed-reasoning'), false)
  assert.equal(activeSlots.get('conversation.composer.dock:antigravity-acp-status')?.order, 20)
  assert.equal(activeSlots.get('conversation.input.right:antigravity-acp-quota')?.order, 3)
  assert.equal(activeSlots.get('conversation.chat.assistant-actions:antigravity-acp-turn-usage')?.order, 25)
  assert.equal(activeSlots.get('settings.section:antigravity-acp')?.order, 62)
  assert.equal(activeSlots.get('settings.section:antigravity-acp')?.module, '@pianner/dsh-antigravity-acp', 'DSH 0.4 plugin page associates sections by module')
  assert.equal(activeSlots.has('conversation.composer.dock:antigravity-acp-usage'), false)
  assert.equal(activeSlots.has('conversation.hero.options:antigravity-acp-hero-quota'), false)

  const definition = activeDefinitions.get('antigravity-tool-activity')
  const activityEvent = {
    type: 'plugin:antigravity-acp/tool-activity',
    seq: 4,
    time: 5,
    data: { v: 1, toolCallId: 'tc-1', title: 'Run tests', status: 'in_progress' },
  }
  const matched = definition.match(activityEvent)
  assert.equal(matched.id, 'tc-1')
  assert.equal(matched.role, 'start')
  assert.equal(definition.match({ type: 'tool/call' }), null)
  assert.equal(definition.start({}, { event: activityEvent }).toolCallId, 'tc-1')
  assert.equal(definition.update({}, { event: activityEvent }).title, 'Run tests')
  const viewNode = definition.buildViewNode({
    key: 'antigravity-tool-activity:tc-1',
    id: 'tc-1',
    state: activityEvent.data,
    start: { event: activityEvent, location: { kind: 'unresolved' } },
    matches: [{ event: activityEvent }],
  })
  assert.equal(viewNode.kind, 'antigravity-tool-activity')
  assert.equal(viewNode.anchorSeq, 4)
  assert.equal(viewNode.visibility, 'visible')

  const planDefinition = activeDefinitions.get('antigravity-plan')
  const planEvent = {
    type: 'plugin:antigravity-acp/plan', seq: 7, time: 8,
    data: { v: 1, kind: 'entries', entries: [{ content: 'Step', status: 'in_progress' }] },
  }
  assert.equal(planDefinition.match(planEvent).id, 'antigravity-plan')
  const scopedPlanEvent = {
    type: 'plugin:antigravity-acp/plan', seq: 21, time: 22,
    data: { v: 1, planId: 'plan-21', kind: 'entries', entries: [{ content: 'Turn 2', status: 'in_progress' }] },
  }
  assert.equal(planDefinition.match(scopedPlanEvent).id, 'plan-21')
  assert.equal(planDefinition.match({ type: 'plugin:antigravity-acp/tool-activity' }), null)
  assert.equal(source.includes('item.oldText'), true, 'client diff preview must render oldText as well as newText')
  const planView = planDefinition.buildViewNode({
    key: 'antigravity-plan:antigravity-plan', id: 'antigravity-plan', state: planEvent.data,
    start: { event: planEvent, location: { kind: 'unresolved' } }, matches: [{ event: planEvent }],
  })
  assert.equal(planView.kind, 'antigravity-plan')
  assert.equal(planView.anchorSeq, 7)

  const commandsDefinition = activeDefinitions.get('antigravity-commands')
  const commandsEvent = {
    type: 'plugin:antigravity-acp/commands', seq: 9, time: 10,
    data: { v: 1, count: 1, commands: [{ name: 'boost', description: 'Boost' }] },
  }
  assert.equal(commandsDefinition.match(commandsEvent).id, 'antigravity-commands')
  assert.equal(commandsDefinition.start({}, { event: commandsEvent }).commands[0].name, 'boost')

  for (const dispose of effects) dispose?.()
  assert.equal(activeLocales.size, 0)
  assert.equal(activeSlots.size, 0)
  assert.equal(activeDefinitions.size, 0)
})

test('client presentation helpers format native action labels, shorten home paths, and interleave timeline chronologically with clean fallback', () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  let loadedModule
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    console, URL, Date, Math, Set, Map, WeakSet, Promise, setTimeout, clearTimeout,
  }
  vm.runInNewContext(source, sandbox)

  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    createContext: value => ({ Provider: 'Provider', _defaultValue: value }),
    useContext: () => undefined,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useRef: init => ({ current: init }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return reactStub
    if (name === 'react-dom') return { createPortal: () => null }
    throw new Error(`Unexpected require: ${name}`)
  })
  const { shortenHomePaths, classifyToolPresentation, interleaveAntigravityNodes, installTimelineInterleaver } = plugin.__testHelpers

  // Home path shortening works for POSIX and Windows without hardcoding a machine user.
  const posixSample = ['/', 'Users', '/', 'alice', '/code/repo/a.js'].join('')
  assert.equal(shortenHomePaths(posixSample), '~/code/repo/a.js')
  const winSample = ['C:\\', 'Users', '\\', 'alice', '\\repo\\b.js'].join('')
  assert.equal(shortenHomePaths(winSample), '~\\repo\\b.js')

  const zhT = key => ({
    toolActionRead: '读取',
    toolActionEdit: '编辑',
    toolActionSearch: '搜索',
    toolActionExecute: '运行命令',
    toolActionFetch: '联网查询',
    toolActionTool: '工具调用',
  }[key] ?? key)

  const mcpRow = classifyToolPresentation({
    name: 'mcp_agy-fast_fast_batch_search',
    inputSummary: posixSample,
  }, zhT)
  assert.deepEqual({ ...mcpRow }, {
    category: 'tool',
    verb: '工具调用',
    toolName: 'mcp_agy-fast_fast_batch_search',
    target: '~/code/repo/a.js',
  })

  const readRow = classifyToolPresentation({
    kind: 'read',
    name: 'read_file',
    title: 'Read a.js',
    locations: [{ path: posixSample, line: 42 }],
  }, zhT)
  assert.deepEqual({ ...readRow }, {
    category: 'read',
    verb: '读取',
    toolName: '',
    target: '~/code/repo/a.js:42',
  })

  const execRow = classifyToolPresentation({
    kind: 'execute',
    name: 'run_command',
    inputSummary: 'npm run check',
  }, zhT)
  assert.deepEqual({ ...execRow }, {
    category: 'execute',
    verb: '运行命令',
    toolName: '',
    target: 'npm run check',
  })

  // Non-Antigravity sessions (no anchored tool nodes) pass through untouched.
  const plainNodes = [
    { key: 'u1', kind: 'user', anchorSeq: 1, location: { kind: 'turn', turn: { turn: 0 } } },
    { key: 'a1', kind: 'assistant-step', anchorSeq: 2, location: { kind: 'step', turn: { turn: 0 }, step: { step: 0 } }, data: { status: 'settled', blocks: [{ kind: 'text', text: 'hello' }] } },
  ]
  const plainResult = interleaveAntigravityNodes(plainNodes)
  assert.equal(plainResult.interleaved, false)
  assert.equal(plainResult.nodes, plainNodes)

  // Interleaves tool @ 0 -> reasoning 0 -> parallel tools @ 1 -> reasoning 1 -> tool @ 2 -> final text 2.
  const stepLoc = { kind: 'step', turn: { turn: 0 }, step: { step: 0 } }
  const mixedNodes = [
    { key: 'u1', kind: 'user', anchorSeq: 1, location: { kind: 'turn', turn: { turn: 0 } } },
    { key: 't0', kind: 'antigravity-tool-activity', anchorSeq: 2, location: stepLoc, data: { toolCallId: 't0', contentIndex: 0, startedAt: 10 } },
    { key: 't1a', kind: 'antigravity-tool-activity', anchorSeq: 3, location: stepLoc, data: { toolCallId: 't1a', contentIndex: 1, startedAt: 20 } },
    { key: 't1b', kind: 'antigravity-tool-activity', anchorSeq: 4, location: stepLoc, data: { toolCallId: 't1b', contentIndex: 1, startedAt: 30 } },
    { key: 't2', kind: 'antigravity-tool-activity', anchorSeq: 5, location: { kind: 'unresolved' }, data: { toolCallId: 't2', contentIndex: 2, startedAt: 40 } },
    {
      key: 'a1',
      id: 'a1',
      kind: 'assistant-step',
      anchorSeq: 10,
      location: stepLoc,
      data: {
        status: 'settled',
        finalNode: { messageId: 'm-final' },
        blocks: [
          { kind: 'reasoning', text: '\nFirst thought' },
          { kind: 'reasoning', text: 'Second thought' },
          { kind: 'text', text: 'Final answer' },
        ],
      },
    },
  ]
  const interleaved = interleaveAntigravityNodes(mixedNodes)
  assert.equal(interleaved.interleaved, true)
  const ordered = interleaved.nodes.slice(1) // after user node
  assert.deepEqual(
    [...ordered.map(n => (n.kind === 'antigravity-tool-activity' ? `tool:${n.key}` : `step:${n.data.blocks[0].kind}:${n.data.blocks[0].text}`))],
    [
      'tool:t0',
      'step:reasoning:First thought',
      'tool:t1a',
      'tool:t1b',
      'step:reasoning:Second thought',
      'tool:t2',
      'step:text:Final answer',
    ],
  )
  // Original key and finalNode stay attached to the final answer segment; anchorSeq is strictly monotonic.
  const finalSeg = ordered.at(-1)
  assert.equal(finalSeg.key, 'a1')
  assert.deepEqual({ ...finalSeg.data.finalNode }, { messageId: 'm-final' })
  assert.equal(ordered[1].key, 'a1:agy-seg:0')
  assert.equal(ordered[1].data.finalNode, undefined)
  for (let i = 1; i < ordered.length; i += 1) {
    assert.ok(ordered[i].anchorSeq > ordered[i - 1].anchorSeq, 'interleaved anchorSeq must be strictly increasing')
  }

  // Timeline interleaver composes conversation.view (chat) & conversation.chat.flow and tears down cleanly.
  const slotRegistry = new Map([
    ['conversation.view', [{ options: { id: 'chat', priority: 0 }, component: () => null }]],
    ['conversation.chat.flow', [{ options: { id: 'flow', priority: 0 }, component: () => null }]],
  ])
  const listeners = new Map()
  const richCtx = {
    uiConversation: { views: { entries: () => [{ target: 'chat', create: () => ({ empty: {} }) }] } },
    slots: {
      inject: (_name, fn) => fn(),
      entries: name => [...(slotRegistry.get(name) ?? [])],
      entriesOfSlot: name => [...(slotRegistry.get(name) ?? [])].sort((a, b) => (a.options?.priority ?? 0) - (b.options?.priority ?? 0)),
      subscribe: (name, fn) => {
        const set = listeners.get(name) ?? new Set()
        set.add(fn)
        listeners.set(name, set)
        return () => set.delete(fn)
      },
      register: (desc, component) => {
        const entry = { options: desc, registrant: desc.registrant, component }
        const list = slotRegistry.get(desc.name) ?? []
        list.push(entry)
        slotRegistry.set(desc.name, list)
        return () => {
          const cur = slotRegistry.get(desc.name) ?? []
          const idx = cur.indexOf(entry)
          if (idx >= 0) cur.splice(idx, 1)
        }
      },
    },
  }
  const disposeInterleaver = installTimelineInterleaver(richCtx)
  assert.equal(typeof disposeInterleaver, 'function')
  assert.equal(slotRegistry.get('conversation.view').length, 2)
  assert.equal(slotRegistry.get('conversation.chat.flow').length, 2)
  disposeInterleaver()
  assert.equal(slotRegistry.get('conversation.view').length, 1)
  assert.equal(slotRegistry.get('conversation.chat.flow').length, 1)

  // Missing views API degrades gracefully to Plan A (returns undefined, never throws).
  assert.equal(installTimelineInterleaver({ uiConversation: {}, slots: richCtx.slots }), undefined)
})
