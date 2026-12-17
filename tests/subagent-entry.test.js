import assert from 'node:assert/strict'
import test from 'node:test'
import { canStartAntigravitySession } from '../src/host/adapter.js'
import { isAgentMessage, isHumanMessage, pendingUserMessages } from '../src/host/model-utils.js'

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
  // a subagent that already had assistant history cannot switch mid-way
  assert.equal(canStartAntigravitySession({
    subagentSession: true,
    messages: [...subagentMessages, assistant('done'), agentMessage('more')],
    userMessages: [agentMessage('a'), agentMessage('b')],
  }), false)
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
