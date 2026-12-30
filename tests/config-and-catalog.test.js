import assert from 'node:assert/strict'
import test from 'node:test'
import { acpArguments, buildSubprocessEnv, parseAgyVersion } from '../src/host/acp-process.js'
import { buildCatalogFromSession, resolveTargetEffort } from '../src/host/catalog.js'
import { CONFIG_KEYS, parseModelRoute, resolveBinaryPath, resolveConfig } from '../src/host/config.js'

test('resolveConfig exposes the switches and policy enum, ignores legacy autoApproveTools, and resolves AGY_PATH', () => {
  assert.deepEqual(CONFIG_KEYS, ['sandbox', 'stripHostProxyEnv', 'dangerouslySkipPermissions', 'orchestratorSubagentPolicy'])
  const cfg = resolveConfig({ autoApproveTools: true, stripHostProxyEnv: true })
  assert.equal('autoApproveTools' in cfg, false)
  assert.equal(cfg.autoApproveTools, undefined)
  assert.equal(cfg.sandbox, false)
  assert.equal(cfg.stripHostProxyEnv, true)
  assert.equal(cfg.dangerouslySkipPermissions, true, 'dangerous mode is on by default')
  assert.equal(cfg.orchestratorSubagentPolicy, 'restrict')
  assert.equal(resolveConfig({ orchestratorSubagentPolicy: 'dsh-bridge' }).orchestratorSubagentPolicy, 'dsh-bridge')
  assert.throws(() => resolveConfig({ orchestratorSubagentPolicy: 'invalid' }))
  assert.equal(resolveConfig({ dangerouslySkipPermissions: false }).dangerouslySkipPermissions, false)
  assert.equal(resolveBinaryPath({}), 'agy')
  assert.equal(resolveBinaryPath({ AGY_PATH: '/opt/bin/agy' }), '/opt/bin/agy')
  assert.deepEqual(parseModelRoute('other-anthropic/Opus'), { provider: 'other-anthropic', model: 'Opus' })
  assert.throws(() => resolveConfig({ sandbox: 'yes' }))
})

test('acpArguments passes --dangerously-skip-permissions only when explicitly configured and buildSubprocessEnv strips or safeguards loopback proxy vars', () => {
  const noProxyBaseEnv = { PATH: '/usr/bin', HOME: '/tmp' }
  const noProxyEnv = buildSubprocessEnv({ stripHostProxyEnv: false }, noProxyBaseEnv)
  assert.ok(noProxyEnv)
  assert.equal(noProxyEnv.NO_PROXY, 'localhost,127.0.0.1,::1')
  assert.equal(noProxyEnv.no_proxy, 'localhost,127.0.0.1,::1')

  const alreadySafeEnv = {
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1,::1,.example.com',
    no_proxy: '127.0.0.1, LOCALHOST, ::1, .example.com',
  }
  assert.equal(buildSubprocessEnv({ stripHostProxyEnv: false }, alreadySafeEnv), undefined)

  const baseEnv = { PATH: '/usr/bin', HTTP_PROXY: 'http://127.0.0.1:7890', https_proxy: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7890', NO_PROXY: '.example.com', HOME: '/tmp' }
  const loopbackSafe = buildSubprocessEnv({ stripHostProxyEnv: false }, baseEnv)
  assert.ok(loopbackSafe)
  assert.equal(loopbackSafe.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(loopbackSafe.NO_PROXY, '.example.com,localhost,127.0.0.1,::1')
  assert.equal(loopbackSafe.no_proxy, '.example.com,localhost,127.0.0.1,::1')

  const unsetNoProxy = buildSubprocessEnv({ stripHostProxyEnv: false }, { PATH: '/usr/bin', HTTP_PROXY: 'http://127.0.0.1:7890' })
  assert.equal(unsetNoProxy.NO_PROXY, 'localhost,127.0.0.1,::1')
  assert.equal(unsetNoProxy.no_proxy, 'localhost,127.0.0.1,::1')

  const stripped = buildSubprocessEnv({ stripHostProxyEnv: true }, baseEnv)
  assert.equal(stripped.HTTP_PROXY, undefined)
  assert.equal(stripped.https_proxy, undefined)
  assert.equal(stripped.ALL_PROXY, undefined)
  assert.equal(stripped.NO_PROXY, '.example.com,localhost,127.0.0.1,::1')
  assert.equal(stripped.no_proxy, '.example.com,localhost,127.0.0.1,::1')
  assert.equal(stripped.PATH, '/usr/bin')
  assert.equal(baseEnv.HTTP_PROXY, 'http://127.0.0.1:7890')

  assert.deepEqual(parseAgyVersion('1.6.5'), [1, 6, 5])
  assert.deepEqual(parseAgyVersion('v1.5.26'), [1, 5, 26])
  assert.deepEqual(parseAgyVersion('agy_acp_server_1.5.26-rc.1'), [1, 5, 26])
  assert.equal(parseAgyVersion('dev-build'), undefined)

  assert.deepEqual(acpArguments({ sandbox: true, autoApproveTools: true }), ['acp', '--sandbox'])
  assert.deepEqual(acpArguments({ sandbox: false, autoApproveTools: true }), ['acp'])
  assert.equal(acpArguments({ sandbox: true, autoApproveTools: true }).includes('--dangerously-skip-permissions'), false)
  assert.deepEqual(acpArguments({ sandbox: true, dangerouslySkipPermissions: true }), ['acp', '--sandbox', '--dangerously-skip-permissions'])
  assert.deepEqual(acpArguments({ dangerouslySkipPermissions: true }), ['acp', '--dangerously-skip-permissions'])
  assert.deepEqual(acpArguments(resolveConfig({})), ['acp', '--dangerously-skip-permissions'])
  assert.deepEqual(acpArguments(resolveConfig({ dangerouslySkipPermissions: false })), ['acp'])
})

test('buildCatalogFromSession maps exact per-model reasoning levels for agy 1.5.32', () => {
  const session = {
    promptCapabilities: { image: true },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'custom-alpha', name: 'Custom Alpha' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
    availableModels: [
      { modelId: 'gemini-4-neon-low' },
      { modelId: 'gemini-4-neon-medium' },
      { modelId: 'gemini-4-neon-high' },
      { modelId: 'gemini-4-neon-xhigh' },
      { modelId: 'gemini-4-carbon-low' },
      { modelId: 'gemini-4-carbon-medium' },
      { modelId: 'gemini-4-carbon-high' },
      { modelId: 'gemini-pro-orchestrator-neon' },
      { modelId: 'claude-opus-5-5-low' },
      { modelId: 'claude-opus-5-5-medium' },
      { modelId: 'claude-opus-5-5-high' },
    ],
  }
  const catalog = buildCatalogFromSession(session)
  assert.deepEqual(
    catalog.models.map(m => m.id),
    ['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5', 'gemini-pro-orchestrator-neon', 'custom-alpha'],
  )
  assert.ok(catalog.models.every(m => m.description === (/orchestrator/i.test(m.id) ? 'ACP · Planner + Executor' : 'ACP · Native tools')))
  const byId = Object.fromEntries(catalog.models.map(m => [m.id, m]))
  assert.deepEqual(byId['gemini-4-neon'].reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(byId['gemini-4-carbon'].reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['claude-opus-5-5'].reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
  // DSH 0.3.0-rc.3 rejects any LlmResolvedModelInfo whose reasoning.efforts is empty.
  assert.equal('reasoning' in byId['gemini-pro-orchestrator-neon'], false)
})

test('every catalog model passes the installed DSH llm normalizeModelInfo contract', async () => {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const session = {
    promptCapabilities: { image: true },
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [
        { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' },
      ] },
    ],
    availableModels: [
      { modelId: 'gemini-4-neon-low' }, { modelId: 'gemini-4-neon-medium' },
      { modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-neon-xhigh' },
      { modelId: 'gemini-pro-orchestrator-neon' },
    ],
  }
  const catalog = buildCatalogFromSession(session)
  const runtime = Object.create(LlmRuntime.prototype)
  for (const model of catalog.models) {
    const resolved = {
      provider: 'antigravity-acp',
      ...model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 1000000 },
    }
    assert.doesNotThrow(
      () => runtime.normalizeModelInfo({ provider: { id: 'antigravity-acp' } }, model.id, resolved),
      `model ${model.id} must be accepted by DSH`,
    )
  }
})

test('resolveTargetEffort degrades xhigh -> high for Claude and skips Orchestrator', () => {
  const claudeThinking = {
    id: 'thought_level',
    category: 'thought_level',
    currentValue: 'medium',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  }
  assert.equal(resolveTargetEffort(claudeThinking, 'xhigh'), 'high')
  assert.equal(resolveTargetEffort(claudeThinking, 'low'), 'low')
  assert.equal(resolveTargetEffort(undefined, 'high'), undefined)
})
