import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createReactStub() {
  const hookStates = []
  let hookIndex = 0
  const effects = []
  let stateChanged = false
  const react = {
    createElement: (type, props, ...children) => {
      const node = { type, props: props ?? {}, children: children.flat(Infinity) }
      if (typeof type === 'function') {
        return type({ ...node.props, children: node.children })
      }
      return node
    },
    useState: init => {
      const index = hookIndex += 1
      if (!(index in hookStates)) hookStates[index] = typeof init === 'function' ? init() : init
      return [hookStates[index], value => {
        const next = typeof value === 'function' ? value(hookStates[index]) : value
        if (!Object.is(next, hookStates[index])) stateChanged = true
        hookStates[index] = next
      }]
    },
    useEffect: fn => { effects.push(fn) },
    useMemo: fn => fn(),
    useRef: init => ({ current: init ?? null }),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  return {
    react,
    render(Component, props) {
      let tree
      for (let pass = 0; pass < 3; pass += 1) {
        hookIndex = 0
        effects.length = 0
        stateChanged = false
        tree = Component(props)
        for (const effect of effects) effect()
        if (!stateChanged) break
      }
      return tree
    },
  }
}

function loadClient() {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  let loadedModule
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    console, URL, Date, Math, Set, Map, WeakSet, Promise, setTimeout, clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  const ui = createReactStub()
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return ui.react
    if (name === 'react-dom') return { createPortal: () => null }
    throw new Error(`Unexpected require: ${name}`)
  })
  return { source, plugin, helpers: plugin.__testHelpers, ui }
}

function treeNodes(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) treeNodes(child, out)
  }
  return out
}

function findNodes(node, predicate) {
  return treeNodes(node).filter(predicate)
}

const agyProjection = key => key === 'modelSelection'
  ? { next: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }
  : undefined

const tFactory = dict => (key, vars = {}) => {
  let value = dict[key] ?? key
  for (const [name, replacement] of Object.entries(vars)) {
    value = value.replaceAll(`{${name}}`, String(replacement))
  }
  return value
}

test('plugin config UI keeps only stripHostProxyEnv and registers the input-left sandbox chip (order 5)', () => {
  const { source, plugin, helpers } = loadClient()
  assert.equal(source.includes('function QuotaRing'), false, 'context-shaped quota ring must be removed')
  assert.equal(source.includes('id: \'dsh-agy-acp-dangerouslySkipPermissions\''), false, 'dangerous permission toggle must be removed from settings')
  assert.equal(source.includes('id: \'dsh-agy-acp-sandbox\''), false, 'global sandbox toggle must be removed from settings')
  assert.equal(source.includes('ACP 上下文'), false, 'status pill must not duplicate native ContextMeter')
  assert.equal(source.includes('ringPercent'), false, 'quota pill must not render a ring')
  assert.equal(source.includes('statusActionFormat'), true, 'active action timer format must exist')

  const slots = new Map()
  const effects = []
  const ctx = {
    locale: { register: () => () => {}, bind: () => tFactory(helpers.dictionaries.zh) },
    configForms: { get: () => ({ mutate: async () => true }) },
    uiConversation: { events: { register: () => () => {} } },
    slots: {
      inject: (_name, fn) => fn(),
      register: desc => {
        slots.set(`${desc.name}:${desc.id ?? desc.key}`, desc)
        return () => slots.delete(`${desc.name}:${desc.id ?? desc.key}`)
      },
    },
    effect: fn => { effects.push(fn()); return effects.at(-1) },
    inject: () => {},
  }
  plugin.apply(ctx)
  const chip = slots.get('conversation.input.left:antigravity-acp-sandbox')
  assert.equal(chip?.order, 5)
  assert.equal(source.includes('}, ComposerSandboxChip))'), true)
  assert.equal(slots.get('conversation.input.right:antigravity-acp-quota')?.order, 3)
  assert.equal(slots.get('conversation.composer.dock:antigravity-acp-status')?.order, 20)
  for (const dispose of effects) dispose?.()

  const t = tFactory(helpers.dictionaries.zh)
  const editor = helpers.Editor({
    value: { sandbox: false, stripHostProxyEnv: false, dangerouslySkipPermissions: true },
    revision: 1,
    writable: true,
    save: async () => true,
    t,
  })
  const switches = findNodes(editor, n => n.props?.className === 'dsh-agy-acp-switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props.id, 'dsh-agy-acp-stripHostProxyEnv')
  assert.equal(findNodes(editor, n => n.props?.id === 'dsh-agy-acp-dangerouslySkipPermissions').length, 0)
})

test('ComposerSandboxChip implements the 5-state matrix with shared status synchronization', () => {
  const { helpers, ui } = loadClient()
  const t = tFactory(helpers.dictionaries.zh)
  const store = helpers.statusStoreFor('sbx-session')
  const props = { useProjection: agyProjection, t, getModelDirectories: () => undefined, sessionId: 'sbx-session' }

  // Idle off
  store.publish({ phase: 'idle', sandbox: false })
  let tree = ui.render(helpers.ComposerSandboxChip, props)
  let btn = findNodes(tree, n => n.type === 'button')[0]
  assert.equal(btn.props['aria-pressed'], false)
  assert.equal(btn.props.disabled, false)
  assert.equal(btn.props.title, '开启 agy 终端沙箱（仅当前会话）')

  // Idle on
  store.publish({ phase: 'idle', sandbox: true })
  tree = ui.render(helpers.ComposerSandboxChip, props)
  btn = findNodes(tree, n => n.type === 'button')[0]
  assert.equal(btn.props['aria-pressed'], true)
  assert.equal(btn.props.title, '已开启 agy 终端沙箱，点击关闭（下轮生效，保留上下文）')

  // Active turn lock
  store.publish({ phase: 'running', sandbox: true })
  tree = ui.render(helpers.ComposerSandboxChip, props)
  btn = findNodes(tree, n => n.type === 'button')[0]
  assert.equal(btn.props.disabled, true)
  assert.equal(btn.props.title, '回合运行中暂不可切换 agy 沙箱')
  assert.equal(btn.props.style.opacity, 0.5)

  // Non-Antigravity session renders nothing
  tree = ui.render(helpers.ComposerSandboxChip, { ...props, useProjection: () => ({ next: { provider: 'deepseek', model: 'x' } }) })
  assert.equal(tree, null)

  // Shared status store returns the same instance per session
  assert.equal(helpers.statusStoreFor('sbx-session'), store)
})

test('ComposerStatusPill deduplicates idle context, shows active action timer and Bento metrics', () => {
  const { helpers, ui } = loadClient()
  const t = tFactory(helpers.dictionaries.zh)
  const store = helpers.statusStoreFor('status-session')
  const props = {
    useProjection: agyProjection,
    useDocumentPortal: () => null,
    t,
    getModelDirectories: () => undefined,
    sessionId: 'status-session',
  }

  store.publish({ phase: 'idle', sandbox: false, contextUsed: 183000, contextSize: 1000000 })
  let tree = ui.render(helpers.ComposerStatusPill, props)
  let trigger = findNodes(tree, n => n.props?.['data-composer-stat'] === 'antigravity-acp-status')[0]
  assert.ok(trigger)
  assert.equal(findNodes(trigger, n => typeof n.children?.[0] === 'string' && n.children[0].includes('ACP 上下文')).length, 0)
  assert.equal(findNodes(trigger, n => typeof n.children?.[0] === 'string' && n.children[0].includes('免审批')).length, 0)
  assert.equal(findNodes(trigger, n => typeof n.children?.[0] === 'string' && n.children[0] === 'ACP').length, 1)

  store.publish({ phase: 'running', activeTool: { name: 'read_file' }, elapsedMs: 8200, sandbox: true })
  tree = ui.render(helpers.ComposerStatusPill, props)
  trigger = findNodes(tree, n => n.props?.['data-composer-stat'] === 'antigravity-acp-status')[0]
  assert.ok(findNodes(trigger, n => typeof n.children?.[0] === 'string' && n.children[0].includes('读取') && n.children[0].includes('8s')).length > 0)
  assert.equal(findNodes(trigger, n => n.props?.className === 'dsh-agy-acp-status-dot is-pulsing').length, 1)

  store.publish({ phase: 'idle', lastErrorCode: 'ACP_STALL_TIMEOUT' })
  tree = ui.render(helpers.ComposerStatusPill, props)
  trigger = findNodes(tree, n => n.props?.['data-composer-stat'] === 'antigravity-acp-status')[0]
  assert.ok(findNodes(trigger, n => typeof n.children?.[0] === 'string' && n.children[0] === 'ACP · ACP_STALL_TIMEOUT').length > 0)

  assert.equal(helpers.dictionaries.zh.turnUsageExplain, '多步工具调用累计计费，非当前上下文窗口。')
  assert.equal(helpers.dictionaries.en.turnUsageExplain, 'Cumulative multi-step billing, not current context window.')
})
