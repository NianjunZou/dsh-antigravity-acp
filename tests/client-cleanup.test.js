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
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms'])

  const activeSlots = new Map()
  const activeLocales = new Set()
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
  assert.equal(activeSlots.has('conversation.composer.dock:usage'), false)
  assert.equal(activeSlots.has('conversation.composer.dock:antigravity-acp-notice'), false)
  assert.equal(activeSlots.has('conversation.chat.node:antigravity-acp/failed-reasoning'), false)
  assert.equal(activeSlots.get('conversation.composer.dock:antigravity-acp-status')?.order, 20)
  assert.equal(activeSlots.get('conversation.input.right:antigravity-acp-quota')?.order, 3)
  assert.equal(activeSlots.get('conversation.chat.assistant-actions:antigravity-acp-turn-usage')?.order, 25)
  assert.equal(activeSlots.get('settings.section:antigravity-acp')?.order, 62)
  assert.equal(activeSlots.has('conversation.composer.dock:antigravity-acp-usage'), false)
  assert.equal(activeSlots.has('conversation.hero.options:antigravity-acp-hero-quota'), false)

  for (const dispose of effects) dispose?.()
  assert.equal(activeLocales.size, 0)
  assert.equal(activeSlots.size, 0)
})
