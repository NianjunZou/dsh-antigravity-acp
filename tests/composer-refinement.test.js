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

function createUiPrimitivesStub(h) {
  const mk = name => (props = {}, ...children) => {
    const { children: pChildren, ...rest } = props ?? {}
    return h(name, rest, ...(pChildren !== undefined ? (Array.isArray(pChildren) ? pChildren : [pChildren]) : children))
  }
  return new Proxy({
    writeClipboard: async () => true,
    Button: ({ children, icon, ...rest } = {}) => h('button', { type: 'button', ...rest }, icon, children),
    Switch: ({ checked, label, disabled, title, onChange } = {}) => h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      'aria-label': label,
      disabled,
      title,
      onClick: () => onChange?.(!checked),
    }, label),
    SegmentedControl: ({ options = [], value, onChange, label, id, disabled } = {}) => h('div', {
      role: 'radiogroup',
      id,
      'aria-label': label,
    }, options.map(opt => h('button', {
      key: opt.value,
      type: 'button',
      role: 'radio',
      'aria-checked': value === opt.value,
      disabled: disabled || opt.disabled,
      onClick: () => onChange?.(opt.value),
    }, opt.label))),
    SettingsForm: ({ children } = {}) => h('div', { 'data-primitive': 'SettingsForm' }, children),
    MenuSurface: mk('div'),
    Modal: ({ open, title, description, footer, children } = {}) => (open ? h('div', { role: 'dialog' }, title, description, children, footer) : null),
    DisclosureRow: ({ title, open, onToggle, headerAccessory, children } = {}) => h('div', { 'data-primitive': 'DisclosureRow' },
      h('button', { type: 'button', 'aria-expanded': open, onClick: onToggle }, title, headerAccessory),
      open ? children : null),
    FailureNotice: ({ message, children } = {}) => h('div', { role: 'alert' }, message, children),
    Tag: mk('span'),
    StateDot: mk('span'),
    DiffBlock: mk('div'),
  }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      return mk(String(prop))
    },
  })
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
  const uiStub = createUiPrimitivesStub(ui.react.createElement)
  const clientStoreStub = { createSnapshotStore: init => ({ getSnapshot: () => init, subscribe: () => () => {}, setState: () => {} }) }
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return ui.react
    if (name === 'react-dom') return { createPortal: () => null }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return uiStub
    if (name === '@deepseek-ai/dsh-client-store') return clientStoreStub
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
  const switches = findNodes(editor, n => n.props?.role === 'switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props['aria-label'], '清理代理环境变量')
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

  // Status dock button aligns with native DSH StatsPills/ContextMeter line height & responsive wrap
  const statusBtn = findNodes(trigger, n => n.type === 'button')[0]
  assert.equal(statusBtn.props.style.lineHeight, 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))')
  assert.equal(statusBtn.props.style.maxWidth, 'min(340px, 100%)')
})

test('ComposerQuotaPill aligns to input-right 28px toolbar height and end-aligned popover', () => {
  const { source, helpers, ui } = loadClient()
  const t = tFactory(helpers.dictionaries.zh)
  assert.equal(source.includes('.dsh-agy-acp-quota-pill {'), true)
  assert.equal(source.includes('height: 28px; padding: 0 8px;'), true)
  assert.equal(source.includes('@container (max-width: 460px)'), true)
  const tree = ui.render(helpers.ComposerQuotaPill, {
    useProjection: agyProjection,
    useDocumentPortal: () => null,
    quota: {
      getSnapshot: () => ({ status: 'ready', refreshing: false, stale: false, data: { groups: [] }, error: null }),
      subscribe: () => () => {},
      ensureLoaded: () => {},
      maybeRefreshAfterTurn: () => {},
      refresh: () => {},
    },
    t,
    getModelDirectories: () => undefined,
    sessionId: 'quota-session',
  })
  const root = findNodes(tree, n => n.props?.['data-composer-stat'] === 'antigravity-acp-quota')[0]
  assert.equal(root.props.style.alignItems, 'center')
  const btn = findNodes(tree, n => n.type === 'button')[0]
  assert.equal(btn.props.className, 'dsh-agy-acp-quota-pill')
})

test('AssistantTurnUsageAction renders one unified true-billing pill and suppresses the duplicate native TurnUsagePanel', () => {
  const { source, helpers, ui } = loadClient()
  const t = tFactory(helpers.dictionaries.zh)
  assert.equal(source.includes('[data-clock="end"]:has([data-antigravity-turn-usage="true"])'), true)
  const propsFor = entry => ({
    messageId: 'm1',
    useProjection: (_key, select) => select({ m1: entry }),
    useDocumentPortal: () => null,
    useChatSettings: select => select({ value: { performanceUsage: 'detailed' } }),
    t,
  })
  const unscaled = ui.render(helpers.AssistantTurnUsageAction, propsFor({
    uncachedInputTokens: 1000, outputTokens: 500, totalTokens: 652_000,
  }))
  assert.ok(unscaled)
  assert.equal(unscaled.props['data-antigravity-turn-usage'], 'true')
  assert.ok(findNodes(unscaled, n => typeof n.children?.[0] === 'string' && n.children[0].includes('用量')).length > 0)

  const scaled = ui.render(helpers.AssistantTurnUsageAction, propsFor({
    uncachedInputTokens: 10_000, outputTokens: 15_000, cacheReadTokens: 1_790_000, totalTokens: 1_815_000, scaled: true,
  }))
  assert.ok(scaled)
  assert.equal(scaled.props['data-antigravity-turn-usage'], 'true')
  assert.ok(findNodes(scaled, n => typeof n.children?.[0] === 'string' && n.children[0].includes('用量')).length > 0)
})

test('ModelFamilyLockDock blocks cross-family switches pre-send and restores anchored model on click', async () => {
  const { helpers, ui } = loadClient()
  const t = tFactory(helpers.dictionaries.zh)

  // Blank sessions allow switching freely before any turn commits.
  assert.equal(helpers.detectCrossFamilySwitch({
    lastUsed: null,
    next: { provider: 'deepseek', model: 'deepseek-chat' },
  }, null), null)

  // Switching within Antigravity (including -vision or legacy provider names) stays unlocked.
  assert.equal(helpers.detectCrossFamilySwitch({
    lastUsed: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon' },
    next: { provider: 'antigravity-acp-vision', model: 'gemini-4-hydrogen' },
  }, null), null)

  const blockUpdates = []
  const selectedCalls = []
  const sessionId = 'family-lock-session'
  let selection = {
    lastUsed: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen', reasoningEffort: 'high' },
    next: { provider: 'deepseek', model: 'deepseek-chat' },
  }
  const props = {
    sessionId,
    useProjection: key => (key === 'modelSelection' ? selection : undefined),
    getConversation: () => ({
      blocks: {
        set: (id, block) => blockUpdates.push({ id, block }),
      },
    }),
    getModelDirectories: () => ({
      directoryFor: () => ({
        store: {
          subscribe: () => () => {},
          getSnapshot: () => ({ current: selection.next, groups: [] }),
        },
        select: async target => {
          selectedCalls.push(target)
          selection = { ...selection, next: target }
          return { ok: true }
        },
      }),
    }),
    t,
  }

  let tree = ui.render(helpers.ModelFamilyLockDock, props)
  assert.ok(tree)
  assert.equal(tree.props['data-composer-block'], 'antigravity-acp-family-lock')
  assert.equal(blockUpdates.at(-1).id, sessionId)
  assert.match(blockUpdates.at(-1).block.reason, /Antigravity ACP/)

  const restoreBtn = findNodes(tree, n => n.type === 'button')[0]
  assert.ok(restoreBtn)
  await restoreBtn.props.onClick()
  assert.deepEqual(selectedCalls, [selection.lastUsed])

  tree = ui.render(helpers.ModelFamilyLockDock, props)
  assert.equal(tree, null)
  assert.equal(blockUpdates.at(-1).block, undefined)
})

test('ModelFamilyLockDock disables dsh-rewind buttons/commands on Antigravity ACP sessions and releases on non-ACP', async () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  const appendedStyles = []
  const origDocument = globalThis.document
  let cleanups = []
  const states = []
  let idx = 0
  const effects = []
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: init => {
      const i = idx += 1
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
    },
    useEffect: fn => { effects.push(fn) },
    useMemo: fn => fn(),
    useRef: init => ({ current: init ?? null }),
    useCallback: fn => fn,
    useSyncExternalStore: (_s, get) => get(),
  }
  let loadedModule
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    document: {
      getElementById: () => null,
      head: {
        appendChild: el => appendedStyles.push(el),
      },
      createElement: tag => {
        const attrs = new Map()
        return {
          tagName: tag.toUpperCase(),
          textContent: '',
          removed: false,
          setAttribute: (k, v) => attrs.set(k, v),
          getAttribute: k => attrs.get(k),
          remove() { this.removed = true },
        }
      },
    },
    console, URL, Date, Math, Set, Map, WeakSet, Promise, setTimeout, clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  const uiStub2 = createUiPrimitivesStub(reactStub.createElement)
  const clientStoreStub2 = { createSnapshotStore: init => ({ getSnapshot: () => init, subscribe: () => () => {}, setState: () => {} }) }
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return reactStub
    if (name === 'react-dom') return { createPortal: () => null }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return uiStub2
    if (name === '@deepseek-ai/dsh-client-store') return clientStoreStub2
    throw new Error(`Unexpected require: ${name}`)
  })
  const registeredDocks = []
  let rewindWatcherCb
  let btnDisposed = 0
  let cmdDisposed = 0
  const rewindFace = {
    buttons: { takeover: () => ({ dispose: () => { btnDisposed += 1 } }) },
    commands: { takeover: async () => ({ dispose: () => { cmdDisposed += 1 } }) },
  }
  const fakeCtx = {
    locale: { register: () => () => {}, bind: () => k => k },
    configForms: { get: () => ({}) },
    uiConversation: { events: { register: () => () => {} } },
    slots: {
      inject: (slot, fn) => { if (slot === 'conversation.input.dock') registeredDocks.push(fn()); return () => {} },
      register: (_meta, comp) => comp,
    },
    effect: fn => fn(),
    get: key => (key === 'dshRewind' ? rewindFace : undefined),
    inject: (names, cb) => {
      if (names.includes('dshRewind')) {
        rewindWatcherCb = () => cb({ effect: fn => fn() })
      }
    },
  }
  plugin.apply(fakeCtx)
  const Dock = registeredDocks[0]
  assert.ok(Dock)
  const injectedProps = {
    t: k => k,
    getConversation: () => undefined,
    getModelDirectories: () => undefined,
    getRewindFace: () => rewindFace,
    subscribeRewindFace: () => () => {},
  }

  const runRender = selection => {
    for (const c of cleanups) c?.()
    cleanups = []
    idx = 0
    effects.length = 0
    Dock({
      ...injectedProps,
      sessionId: 'acp-sess-1',
      useProjection: key => (key === 'modelSelection' ? selection : undefined),
    })
    for (const eff of effects) {
      const c = eff()
      if (typeof c === 'function') cleanups.push(c)
    }
  }

  runRender({ lastUsed: { provider: 'antigravity-acp', model: 'gemini-4-neon' }, next: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
  await Promise.resolve()
  const rewindStyle = appendedStyles.find(el => el.getAttribute('data-antigravity-no-rewind') === 'acp-sess-1')
  assert.ok(rewindStyle)
  assert.match(rewindStyle.textContent, /data-conversation-session="acp-sess-1".*dsh-rewind-action/)
  assert.equal(btnDisposed, 0)
  assert.equal(cmdDisposed, 0)

  // Switching to a native non-ACP session cleans up takeover handles and scoped CSS.
  runRender({ lastUsed: { provider: 'deepseek', model: 'deepseek-chat' }, next: { provider: 'deepseek', model: 'deepseek-chat' } })
  await Promise.resolve()
  assert.equal(btnDisposed, 1)
  assert.equal(cmdDisposed, 1)
  assert.equal(rewindStyle.removed, true)
  void rewindWatcherCb
  void origDocument
})

test('plugins.bundle.config supports summary view and ErrorBoundary recovery', () => {
  const source = readFileSync(join(root, 'src/client/index.js'), 'utf8')
  let loadedModule
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loadedModule = entry } } },
    console, URL, Date, Math, Set, Map, WeakSet, Promise, setTimeout, clearTimeout,
  }
  vm.runInNewContext(source, sandbox)
  const ui = createReactStub()
  class FakeComponent {
    constructor(props) { this.props = props; this.state = {} }
    setState(partial) {
      const next = typeof partial === 'function' ? partial(this.state, this.props) : partial
      this.state = { ...this.state, ...next }
    }
  }
  ui.react.Component = FakeComponent
  ui.react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const uiStub = createUiPrimitivesStub(ui.react.createElement)
  const clientStoreStub = { createSnapshotStore: init => ({ getSnapshot: () => init, subscribe: () => () => {}, setState: () => {} }) }
  const plugin = loadedModule.factory(name => {
    if (name === 'react') return ui.react
    if (name === 'react-dom') return { createPortal: () => null }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return uiStub
    if (name === '@deepseek-ai/dsh-client-store') return clientStoreStub
    throw new Error(`Unexpected require: ${name}`)
  })

  let configEntry
  plugin.apply({
    locale: { register: () => () => {}, bind: () => k => k },
    configForms: { get: () => ({ mutate: async () => true }) },
    uiConversation: { events: { register: () => () => {} } },
    slots: {
      inject: (_name, fn) => fn(),
      register: (desc, component) => {
        if (desc.name === 'plugins.bundle.config') configEntry = { desc, component }
        return () => {}
      },
    },
    effect: fn => fn(),
    inject: () => {},
  })
  assert.ok(configEntry)
  const injected = configEntry.desc.inject()
  assert.equal(configEntry.component({ ...injected, view: 'summary', useSettings: () => { throw new Error('summary should not subscribe') } }), 'summary')

  const wrapperEl = configEntry.component({ ...injected, view: 'page', useSettings: () => ({ status: 'loading' }) })
  const Boundary = wrapperEl.type
  assert.equal(Boundary.prototype instanceof FakeComponent, true)
  const errState = Boundary.getDerivedStateFromError(new Error('boom'))
  const inst = new Boundary(wrapperEl.props)
  inst.state = errState
  const fallback = inst.render()
  assert.equal(fallback.type, uiStub.FailureNotice)
  assert.match(fallback.props.message, /renderFailed.*boom/)
  assert.equal(fallback.props.retryLabel, 'retry')
  fallback.props.onRetry()
  assert.equal(inst.state.error, null)
})
