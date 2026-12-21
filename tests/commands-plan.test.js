import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { NativeAcpSession } from '../src/host/native-session.js'
import { resolveConfig } from '../src/host/config.js'
import {
  COMMANDS_EVENT,
  commandsSnapshot,
  NATIVE_SNAPSHOT_VERSION,
  PLAN_EVENT,
  planSnapshot,
} from '../src/host/acp-snapshots.js'

test('commandsSnapshot normalizes agy availableCommands, dedupes names, and stays bounded', () => {
  const snapshot = commandsSnapshot([
    { name: 'boost', description: 'Invoke the Boost multi-agent orchestrator', input: false },
    { name: 'goal', description: 'Run until the specified goal is complete', input: true },
    { name: 'boost', description: 'duplicate' },
    { name: '', description: 'no name' },
    { name: 'long', description: 'x'.repeat(600), input: { hint: 'hint text' } },
  ])
  assert.equal(snapshot.v, NATIVE_SNAPSHOT_VERSION)
  assert.equal(snapshot.count, 3)
  assert.deepEqual(snapshot.commands.map(c => c.name), ['boost', 'goal', 'long'])
  assert.equal(snapshot.commands[1].acceptsInput, true)
  assert.equal(snapshot.commands[2].inputHint, 'hint text')
  assert.ok(snapshot.commands[2].description.length <= 280)
  assert.equal(commandsSnapshot(undefined), undefined)
  assert.equal(commandsSnapshot([]), undefined)
})

test('planSnapshot handles ACP plan entries and plan_update items/markdown', () => {
  const entries = planSnapshot({
    sessionUpdate: 'plan',
    entries: [
      { content: 'Read code', status: 'completed', priority: 'high' },
      { content: 'Write fix', status: 'in_progress' },
      { content: '', status: 'pending' },
    ],
  })
  assert.equal(entries.kind, 'entries')
  assert.deepEqual(entries.entries, [
    { content: 'Read code', status: 'completed' },
    { content: 'Write fix', status: 'in_progress' },
  ])

  const items = planSnapshot({ sessionUpdate: 'plan_update', plan: { type: 'items', items: [{ title: 'Step', status: 'pending' }] } })
  assert.deepEqual(items.entries, [{ content: 'Step', status: 'pending' }])

  const markdown = planSnapshot({ sessionUpdate: 'plan_update', plan: { type: 'markdown', markdown: '# Plan\n1. Do it' } })
  assert.deepEqual(markdown, { v: NATIVE_SNAPSHOT_VERSION, kind: 'markdown', text: '# Plan\n1. Do it' })

  assert.equal(planSnapshot({ sessionUpdate: 'plan_update', plan: { type: 'markdown', markdown: '   ' } }), undefined)
  assert.deepEqual(planSnapshot({ sessionUpdate: 'plan_removed' }), { v: NATIVE_SNAPSHOT_VERSION, kind: 'removed' })
  assert.equal(planSnapshot({ sessionUpdate: 'tool_call' }), undefined)
})

test('NativeAcpSession records deduped command/plan snapshots as plugin-record callbacks', () => {
  const seen = []
  const session = new NativeAcpSession({
    runtime: {},
    config: resolveConfig({}),
    agent: { id: 'snap-1' },
    approval: undefined,
    cwd: '/tmp',
    process: { promptCapabilities: { image: true } },
    session: { sessionId: 'snap-1', configOptions: [] },
    onCommandsSnapshot: snapshot => seen.push(['commands', snapshot]),
    onPlanSnapshot: snapshot => seen.push(['plan', snapshot]),
  })

  const commandsUpdate = {
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: 'boost', description: 'Boost', input: false }],
  }
  session.handleUpdate({ sessionId: 'snap-1', update: commandsUpdate })
  session.handleUpdate({ sessionId: 'snap-1', update: commandsUpdate })
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], 'commands')
  assert.equal(seen[0][1].commands[0].name, 'boost')

  const planUpdate = { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] }
  session.handleUpdate({ sessionId: 'snap-1', update: planUpdate })
  session.handleUpdate({ sessionId: 'snap-1', update: planUpdate })
  assert.equal(seen.length, 2)
  assert.equal(seen[1][0], 'plan')
  assert.equal(seen[1][1].entries[0].content, 'Step 1')

  // Updates for another session never leak into this session's snapshots.
  session.handleUpdate({ sessionId: 'other', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'other' }] } })
  assert.equal(seen.length, 2)
})

test('rc.4 Session accepts commands/plan snapshots as ignorable plugin records (not surface events)', () => {
  const id = 'commands-plan-probe'
  const header = buildSessionHeader(id)
  const log = checkSessionLog(id, header, undefined, undefined, 'create')
  const session = Session.fromData(new ArraySessionData(log, undefined), { mode: 'create' })
  const commandsSeq = appendPluginRecord(session, COMMANDS_EVENT, commandsSnapshot([{ name: 'boost', description: 'Boost' }]))
  const planSeq = appendPluginRecord(session, PLAN_EVENT, planSnapshot({ sessionUpdate: 'plan', entries: [{ content: 'Step', status: 'pending' }] }))
  assert.equal(commandsSeq, 0)
  assert.equal(planSeq, 1)
  const events = session.snapshotEvents()
  assert.equal(events[0].type, COMMANDS_EVENT)
  assert.equal(events[0].ignorable, true)
  assert.equal(events[0].surface, undefined)
  assert.equal(events[1].type, PLAN_EVENT)
  assert.equal(events[1].ignorable, true)
  assert.equal(events[1].surface, undefined)
  assert.equal(session.snapshotEvents().length, 2)
})


test('NativeAcpSession.start captures an available_commands_update that races ahead of session construction', async () => {
  const { PassThrough, Readable } = await import('node:stream')
  const { agent: acpAgent, methods, ndJsonStream } = await import('@agentclientprotocol/sdk')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let exited = false
  const app = acpAgent({ name: 'fake-agy-early-commands' })
  app
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
    .onRequest(methods.agent.session.new, async ({ client }) => {
      await client.notify(methods.client.session.update, {
        sessionId: 'agy-early-commands',
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'boost', description: 'Boost', input: false }] },
      })
      return { sessionId: 'agy-early-commands', configOptions: [] }
    })
  const connection = app.connect(ndJsonStream(new WritableStream({
    write(chunk) { return new Promise((resolve, reject) => stdout.write(chunk, err => err ? reject(err) : resolve())) },
    close() { stdout.end() },
    abort() { stdout.destroy() },
  }), Readable.toWeb(stdin)))
  stdin.on('end', () => { if (exited) return; exited = true; connection.close(); stdout.end(); stderr.end(); resolveDone({ exitCode: 0, signal: null }) })
  const child = {
    stdin, stdout, stderr, done,
    terminate() { if (exited) return; exited = true; connection.close(); stdout.end(); stderr.end(); resolveDone({ exitCode: null, signal: 'SIGTERM' }) },
    waitForExit() { return Promise.resolve(true) },
  }
  const seen = []
  const session = await NativeAcpSession.start({
    runtime: { resolveExecutable: async bin => bin, spawn: () => child },
    config: resolveConfig({}),
    agent: { id: 'early-commands' },
    approval: undefined,
    cwd: '/tmp',
    onCommandsSnapshot: snapshot => seen.push(snapshot),
  })
  try {
    assert.equal(session.sessionId, 'agy-early-commands')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].commands[0].name, 'boost')
  } finally {
    await session.close()
  }
})
