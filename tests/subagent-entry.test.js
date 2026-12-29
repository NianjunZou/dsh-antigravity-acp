import assert from 'node:assert/strict'
import test from 'node:test'
import { AntigravityAcpAdapter, canStartAntigravitySession, PROVIDER } from '../src/host/adapter.js'
import { resolveConfig } from '../src/host/config.js'
import { AntigravityError } from '../src/host/errors.js'
import { isAgentMessage, isHumanMessage, pendingUserMessages } from '../src/host/model-utils.js'
import { NativeAcpSession } from '../src/host/native-session.js'

const agentMessage = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' } })
const reminder = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'runtime-context', form: 'snapshot' } })
const human = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] })

const subagentMessages = [
  { role: 'system', content: [{ type: 'text', text: 'sys' }] },
  agentMessage('Agent lead sent a message: review this patch'),
  reminder('workspace instructions'),
  reminder('skill catalog'),
  reminder('time context'),
]
const promptOf = subagent => message => isHumanMessage(message) || (subagent && isAgentMessage(message))

test('subagent delegation prompt (agent-message) counts as its prompt, unlike reminders', () => {
  const prompt = promptOf(true)
  const users = subagentMessages.filter(prompt)
  assert.equal(users.length, 1)
  assert.equal(isAgentMessage(users[0]), true)
  assert.equal(isHumanMessage(users[0]), false)
  assert.equal(subagentMessages.filter(isHumanMessage).length, 0)
})

test('a fresh subagent session may enter Antigravity ACP (regression: ACP_MODEL_FAMILY_LOCKED)', () => {
  const prompt = promptOf(true)
  const users = subagentMessages.filter(prompt)
  assert.equal(canStartAntigravitySession({ subagentSession: true, messages: subagentMessages, userMessages: users }), true)
  // a root session with no human prompt still cannot switch an existing session
  assert.equal(canStartAntigravitySession({ subagentSession: false, messages: [reminder('x')], userMessages: [] }), false)
  assert.equal(canStartAntigravitySession({ subagentSession: false, messages: [human('hi')], userMessages: [human('hi')] }), true)
  // a root session retrying after an initial pre-binding failure (multiple user prompts, zero assistant replies) may start
  assert.equal(canStartAntigravitySession({
    subagentSession: false,
    messages: [human('first'), reminder('ctx'), human('retry')],
    userMessages: [human('first'), human('retry')],
    headerProvider: PROVIDER,
  }), true)
  // a root session that already has assistant history or belongs to another provider cannot switch
  assert.equal(canStartAntigravitySession({
    subagentSession: false,
    messages: [human('first'), assistant('reply'), human('second')],
    userMessages: [human('first'), human('second')],
    headerProvider: PROVIDER,
  }), false)
  assert.equal(canStartAntigravitySession({
    subagentSession: false,
    messages: [human('first'), human('second')],
    userMessages: [human('first'), human('second')],
    headerProvider: 'deepseek',
  }), false)
  // a subagent that already had assistant history cannot switch mid-way
  assert.equal(canStartAntigravitySession({
    subagentSession: true,
    messages: [...subagentMessages, assistant('done'), agentMessage('more')],
    userMessages: [agentMessage('a'), agentMessage('b')],
  }), false)
})

test('root session recovers after first-turn ACP_TIMEOUT before binding instead of hitting ACP_MODEL_FAMILY_LOCKED', async () => {
  const sessionId = 'session-timeout-retry-1'
  const bindings = new Map()
  const store = {
    get: async id => bindings.get(id),
    put: async (id, v) => { bindings.set(id, v) },
    listBindings: () => [...bindings.entries()],
    snapshotBinding: id => bindings.get(id),
    close: async () => {},
  }
  const agent = {
    id: sessionId,
    session: {
      id: sessionId,
      header: {},
      requestHeader: () => ({ config: { provider: PROVIDER, model: 'gemini-4-neon' } }),
      readEvents: async () => [],
      append() {},
    },
    model: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon' }), select() {} },
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: { get: id => (id === sessionId ? agent : undefined), list: () => [agent] },
    workingDirectory: { get: () => '/repo' },
    subprocess: {},
    get: () => undefined,
  }
  const originalStart = NativeAcpSession.start
  let attempts = 0
  const promptedTexts = []
  NativeAcpSession.start = async params => {
    attempts += 1
    if (attempts === 1) {
      throw new AntigravityError('ACP_TIMEOUT', 'The Antigravity operation timed out.')
    }
    const createdSession = new NativeAcpSession({
      runtime: {},
      config: params.config,
      ctx,
      agent,
      cwd: params.cwd,
      session: {
        sessionId: 'agy-recovered-1',
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] }],
      },
      process: {
        promptCapabilities: { image: false },
        async prompt(_sessionId, blocks) {
          promptedTexts.push((Array.isArray(blocks) ? blocks : []).map(b => b.text).join('\n'))
          createdSession.handleUpdate({ sessionId: 'agy-recovered-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } })
          return { stopReason: 'end_turn' }
        },
        async dispose() {},
      },
    })
    return createdSession
  }
  const adapter = new AntigravityAcpAdapter(resolveConfig({}), ctx, store, { sessionIdleTtlMs: 0 })
  try {
    const firstMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first prompt' }] }
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          provider: PROVIDER, model: 'gemini-4-neon', sessionId,
          messages: [firstMsg],
        })) { /* drain */ }
      },
      error => error?.code === 'ACP_TIMEOUT',
    )
    assert.equal(bindings.has(sessionId), false)

    // Turn 2 retry after agy recovers: must succeed instead of ACP_MODEL_FAMILY_LOCKED.
    const retryMsg = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'retry prompt' }] }
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: PROVIDER, model: 'gemini-4-neon', sessionId,
      messages: [firstMsg, retryMsg],
    })) {
      chunks.push(chunk)
    }
    assert.equal(attempts, 2)
    assert.equal(bindings.get(sessionId)?.agySessionId, 'agy-recovered-1')
    assert.equal(bindings.get(sessionId)?.forwardedUserCount, 2)
    assert.equal(bindings.get(sessionId)?.lastForwardedMessageId, 'u2')
    assert.equal(promptedTexts.length, 1)
    assert.match(promptedTexts[0], /first prompt/)
    assert.match(promptedTexts[0], /retry prompt/)
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'recovered'))
  } finally {
    NativeAcpSession.start = originalStart
    await adapter.dispose()
  }
})

test('pendingUserMessages accepts the subagent prompt predicate and keeps the reminder messages', () => {
  const pending = pendingUserMessages(subagentMessages, 0, promptOf(true))
  assert.equal(pending.length, subagentMessages.length - 1) // all user messages after the system prompt
  assert.equal(pending.filter(promptOf(true)).length, 1)
  assert.equal(pending.at(-1), subagentMessages.at(-1))
  // second turn: first prompt already forwarded, only the new agent message is pending
  const second = [...subagentMessages, assistant('ok'), agentMessage('next task'), reminder('reminder')]
  const pending2 = pendingUserMessages(second, 1, promptOf(true))
  assert.deepEqual(pending2.filter(promptOf(true)), [second[6]])
})
