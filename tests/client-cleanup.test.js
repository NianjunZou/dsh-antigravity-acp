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
