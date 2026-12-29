import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { EventMapper } from '../src/host/event-mapper.js'
import { NativeAcpSession } from '../src/host/native-session.js'
import {
  TOOL_ACTIVITY_EVENT,
  TOOL_ACTIVITY_VERSION,
  ToolActivityTracker,
} from '../src/host/tool-activity.js'

function toolCall(extra = {}) {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    name: 'bash',
    kind: 'execute',
    title: 'Run tests',
    status: 'in_progress',
    rawInput: { command: 'pnpm test' },
    content: [{ type: 'content', content: { type: 'text', text: 'starting' } }],
    locations: [{ path: '/repo/src/a.ts', line: 12 }],
    ...extra,
  }
}

test('tool activity snapshot: full snapshot, partial update merge, dedupe, timing', () => {
  let now = 1000
  const tracker = new ToolActivityTracker({ now: () => now })
  const first = tracker.observe(toolCall())
  assert.equal(first.v, TOOL_ACTIVITY_VERSION)
  assert.equal(first.toolCallId, 'tc-1')
  assert.equal(first.name, 'bash')
  assert.equal(first.kind, 'execute')
  assert.equal(first.title, 'Run tests')
  assert.equal(first.status, 'in_progress')
  assert.equal(first.inputSummary, 'pnpm test')
  assert.equal(first.startedAt, 1000)
  assert.equal(first.updatedAt, 1000)
  assert.equal(first.durationMs, undefined)
  assert.deepEqual(first.content, [{ type: 'text', text: 'starting' }])
  assert.deepEqual(first.locations, [{ path: '/repo/src/a.ts', line: 12 }])

  now = 1500
  const second = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
  assert.equal(second.name, 'bash', 'a partial update must not erase earlier fields')
  assert.equal(second.title, 'Run tests')
  assert.equal(second.inputSummary, 'pnpm test')
  assert.equal(second.status, 'completed')
  assert.equal(second.startedAt, 1000)
  assert.equal(second.updatedAt, 1500)
  assert.equal(second.durationMs, 500)

  now = 2000
  assert.equal(
    tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' }),
    undefined,
    'an identical snapshot is not appended twice',
  )
})

test('tool activity snapshot: content and locations are replaced, null clears', () => {
  const tracker = new ToolActivityTracker({ now: () => 10 })
  tracker.observe(toolCall())
  const replaced = tracker.observe({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    content: [{ type: 'diff', path: '/repo/src/a.ts' }, { type: 'terminal', terminalId: 'term-9' }],
    locations: [{ path: '/repo/src/b.ts' }],
  })
  assert.deepEqual(replaced.content, [{ type: 'diff', path: '/repo/src/a.ts' }, { type: 'terminal', terminalId: 'term-9' }])
  assert.deepEqual(replaced.locations, [{ path: '/repo/src/b.ts' }])

  const cleared = tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', content: null, locations: null })
  assert.equal(cleared.content, undefined)
  assert.equal(cleared.locations, undefined)
  assert.equal(cleared.title, 'Run tests')
})

test('tool activity snapshot: diff content keeps bounded old/new text preview', () => {
  const tracker = new ToolActivityTracker({ now: () => 10 })
  const snapshot = tracker.observe(toolCall({
    content: [{
      type: 'diff', path: '/repo/src/a.ts',
      oldText: 'old line\n' + 'x'.repeat(1000),
      newText: 'new line\n' + 'y'.repeat(1000),
    }],
  }))
  const diff = snapshot.content.find(item => item.type === 'diff')
  assert.equal(diff.path, '/repo/src/a.ts')
  assert.ok(diff.oldText.startsWith('old line'))
  assert.ok(diff.newText.startsWith('new line'))
  assert.ok(Buffer.byteLength(diff.oldText, 'utf8') <= 512)
  assert.ok(Buffer.byteLength(diff.newText, 'utf8') <= 512)
})

test('tool activity snapshot: placeholders and irrelevant updates are ignored', () => {
  const tracker = new ToolActivityTracker({ now: () => 10 })
  assert.equal(tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'interaction_deadbeef', name: 'x' }), undefined)
  assert.equal(tracker.observe({ sessionUpdate: 'tool_call', title: 'no id' }), undefined)
  assert.equal(tracker.observe({ sessionUpdate: 'usage_update', used: 1, size: 2 }), undefined)
  assert.equal(tracker.observe(null), undefined)
})

test('tool activity snapshot: bounds large content and remains JSON-serializable', () => {
  const tracker = new ToolActivityTracker({ now: () => 10 })
  const snapshot = tracker.observe(toolCall({
    title: '错误'.repeat(500),
    name: 'n'.repeat(5000),
    rawInput: { command: 'x'.repeat(5000) },
    content: [{ type: 'content', content: { type: 'text', text: '大'.repeat(20000) } }],
    locations: Array.from({ length: 50 }, (_, i) => ({ path: `/repo/${i}/`.repeat(100), line: i })),
    rawOutput: { error: 'e'.repeat(5000), exit_code: 1 },
  }))
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 4096)
  assert.ok(Array.isArray(snapshot.content) ? snapshot.content.length <= 8 : true)
  assert.ok(Array.isArray(snapshot.locations) ? snapshot.locations.length <= 5 : true)
  assert.ok(snapshot.title.length <= 200)
})

test('tool activity finishTurn: only unresolved calls get a derived ended marker', () => {
  let now = 100
  const tracker = new ToolActivityTracker({ now: () => now })
  tracker.observe(toolCall({ toolCallId: 'done-1' }))
  tracker.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'done-1', status: 'completed' })
  tracker.observe(toolCall({ toolCallId: 'open-1', title: 'Read file', rawInput: { path: '/repo/x.ts' } }))
  now = 250
  const finalSnapshots = tracker.finishTurn()
  assert.equal(finalSnapshots.length, 1)
  assert.equal(finalSnapshots[0].toolCallId, 'open-1')
  assert.equal(finalSnapshots[0].ended, true)
  assert.equal(finalSnapshots[0].status, 'in_progress', 'never fabricate a terminal ACP status')
  assert.equal(finalSnapshots[0].durationMs, 150)
  assert.equal(finalSnapshots[0].updatedAt, 250)
  assert.deepEqual(tracker.finishTurn(), [])
  // A new turn starts from a clean slate.
  assert.equal(tracker.observe(toolCall({ toolCallId: 'done-1' })).ended, undefined)
})

test('tool activity snapshot: update with no prior tool_call and unknown status is still reported', () => {
  const tracker = new ToolActivityTracker({ now: () => 77 })
  const snapshot = tracker.observe({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'orphan',
    status: 'some-future-status',
  })
  assert.equal(snapshot.toolCallId, 'orphan')
  assert.equal(snapshot.status, 'some-future-status')
  assert.equal(snapshot.startedAt, 77)

  const extraSnap = tracker.observe(toolCall({
    toolCallId: 'tc-extra-keys',
    rawInput: { CommandLine: 'git status --short', Path: '/repo/a.js' },
  }), { contentIndex: 2 })
  assert.equal(extraSnap.inputSummary, 'git status --short')
  assert.equal(extraSnap.contentIndex, 2)
  const updated = tracker.observe({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-extra-keys',
    status: 'completed',
  }, { contentIndex: 99 })
  assert.equal(updated.contentIndex, 2, 'initial contentIndex must stay pinned across tool_call_update')
})

test('EventMapper splits reasoning/text segments on new tool calls and tracks monotonic contentIndex', () => {
  const mapper = new EventMapper()
  const tracker = new ToolActivityTracker({ now: () => 100 })
  const emitted = []

  // Tool before any reasoning gets contentIndex 0.
  assert.deepEqual(mapper.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-0',
    name: 'mcp_agy-fast_fast_batch_search',
    rawInput: { cwd: '/repo/work' },
    status: 'in_progress',
  }), [])
  const snap0 = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-0',
    name: 'mcp_agy-fast_fast_batch_search',
    rawInput: { cwd: '/repo/work' },
    status: 'in_progress',
  }, { contentIndex: mapper.contentIndex })
  assert.equal(snap0.contentIndex, 0)
  assert.equal(snap0.inputSummary, '/repo/work')

  // First thought opens block 0; contentIndex becomes 1.
  emitted.push(...mapper.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First thought.' } }))
  assert.equal(mapper.contentIndex, 1)

  // Parallel tool calls after block 0 both get contentIndex 1; later update must NOT split block 1.
  mapper.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', kind: 'read', rawInput: { Path: '/repo/a.js' }, status: 'in_progress' })
  const snap1 = tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', kind: 'read', rawInput: { Path: '/repo/a.js' }, status: 'in_progress' }, { contentIndex: mapper.contentIndex })
  mapper.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'read_file', kind: 'read', rawInput: { Path: '/repo/b.js' }, status: 'in_progress' })
  const snap2 = tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'read_file', kind: 'read', rawInput: { Path: '/repo/b.js' }, status: 'in_progress' }, { contentIndex: mapper.contentIndex })
  assert.equal(snap1.contentIndex, 1)
  assert.equal(snap2.contentIndex, 1)

  // Second thought closes block 0 and opens block 1.
  emitted.push(...mapper.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Second thought.' } }))
  // Update for already-seen tc-1 must NOT split the active second thought.
  mapper.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
  emitted.push(...mapper.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' Still second.' } }))
  assert.equal(mapper.contentIndex, 2)

  // Final answer opens block 2.
  emitted.push(...mapper.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } }))
  emitted.push(...mapper.end())

  const blockEnds = emitted.filter(chunk => chunk.type === 'block-end')
  assert.deepEqual(
    blockEnds.map(chunk => ({ index: chunk.index, type: chunk.block.type, text: chunk.block.text })),
    [
      { index: 0, type: 'reasoning', text: 'First thought.' },
      { index: 1, type: 'reasoning', text: 'Second thought. Still second.' },
      { index: 2, type: 'text', text: 'Done!' },
    ],
  )
  assert.equal(mapper.hasText, true)
})

test('rc.4 Session accepts the plugin activity record as an ignorable, non-surface event', () => {
  const id = 'tool-activity-probe'
  const header = buildSessionHeader(id)
  const log = checkSessionLog(id, header, undefined, undefined, 'create')
  const session = Session.fromData(new ArraySessionData(log, undefined), { mode: 'create' })
  const snapshot = {
    v: 1,
    toolCallId: 'tc-1',
    name: 'bash',
    status: 'in_progress',
    startedAt: 1,
    updatedAt: 2,
  }
  const seq = appendPluginRecord(session, TOOL_ACTIVITY_EVENT, snapshot)
  assert.equal(seq, 0)
  const event = session.eventAt(seq)
  assert.equal(event.type, TOOL_ACTIVITY_EVENT)
  assert.equal(event.ignorable, true)
  assert.deepEqual(event.data, snapshot)
  assert.equal(session.deriveMessages().length, 0)
  assert.equal(session.surface.nodes.length, 0)

  assert.throws(
    () => appendPluginRecord(session, 'antigravity-acp/tool-activity', snapshot),
    /plugin:/,
    'a non-plugin: name is refused by appendPluginRecord',
  )
})

function activitySession({ onToolActivity, updates }) {
  let session
  const process = {
    promptCapabilities: { image: false },
    async prompt() {
      for (const update of updates) session.handleUpdate({ sessionId: 'agy-activity', update })
      session.handleUpdate({
        sessionId: 'agy-activity',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
    },
    async dispose() {},
  }
  session = new NativeAcpSession({
    runtime: {},
    config: {},
    ctx: undefined,
    agent: undefined,
    approval: undefined,
    cwd: '/tmp',
    process,
    session: { sessionId: 'agy-activity', configOptions: [] },
    onToolActivity,
    now: () => 1000,
  })
  return session
}

test('NativeAcpSession publishes tool activity and finalizes a still-open call on turn end', async () => {
  const snapshots = []
  const session = activitySession({
    onToolActivity: snapshot => snapshots.push(snapshot),
    updates: [
      toolCall({ toolCallId: 'tc-1' }),
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' },
      toolCall({ toolCallId: 'tc-2', title: 'Read a file', kind: 'read', rawInput: { path: '/tmp/x' } }),
    ],
  })

  const chunks = []
  for await (const chunk of session.prompt([{ type: 'text', text: 'hi' }])) chunks.push(chunk)

  assert.equal(snapshots.length, 4)
  assert.deepEqual(snapshots.map(snapshot => [snapshot.toolCallId, snapshot.status, snapshot.ended]), [
    ['tc-1', 'in_progress', undefined],
    ['tc-1', 'completed', undefined],
    ['tc-2', 'in_progress', undefined],
    ['tc-2', 'in_progress', true],
  ])
  assert.ok(snapshots.every(snapshot => snapshot.v === 1))
  assert.equal(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'), false)
  assert.equal(chunks.some(chunk => chunk.type === 'tool-call-delta'), false)
})

test('a throwing tool activity observer never breaks the prompt', async () => {
  const session = activitySession({
    onToolActivity: () => { throw new Error('observer exploded') },
    updates: [toolCall({ toolCallId: 'tc-1' })],
  })
  let sawText = false
  for await (const chunk of session.prompt([{ type: 'text', text: 'hi' }])) {
    if (chunk.type === 'text-delta' && chunk.text === 'done') sawText = true
  }
  assert.equal(sawText, true)
})

test('tool activity snapshot: extracts Orchestrator payloads cleanly within 4 KiB without polluting non-subagent tools', () => {
  const tracker = new ToolActivityTracker({ now: () => 500 })

  const subagentSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-sub-1',
    name: 'invoke_subagent',
    kind: 'other',
    title: 'Run invoke_subagent',
    status: 'completed',
    rawInput: {
      Role: 'Codebase Researcher',
      TypeName: 'research',
      Model: 'flash',
      Workspace: 'inherit',
      Prompt: 'Inspect the auth module\nand summarize callers.',
    },
    rawOutput: { conversationId: 'conv-agy-sub-42', status: 'launched' },
  })
  assert.ok(subagentSnap.inputSummary.includes('Codebase Researcher'))
  assert.ok(subagentSnap.inputSummary.includes('flash'))
  assert.equal(subagentSnap.inputDetail, undefined)
  assert.deepEqual(subagentSnap.content, [{ type: 'session', sessionId: 'conv-agy-sub-42' }])

  const stepsSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-steps-1',
    name: 'update_steps',
    kind: 'other',
    title: 'Run update_steps',
    status: 'completed',
    rawInput: {
      steps: [
        { title: 'Inspect contracts', status: 'done' },
        { title: 'Apply patch', status: 'in_progress' },
        { title: 'Run tests', status: 'pending' },
      ],
    },
  })
  assert.equal(stepsSnap.inputSummary, '1/3 done · Apply patch')

  const planSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-plan-1',
    name: 'exit_plan_mode',
    kind: 'other',
    title: 'Run exit_plan_mode',
    status: 'completed',
    rawInput: { plan: '### Step 1: Upgrade\n' + 'x'.repeat(5000) },
  })
  assert.equal(planSnap.inputSummary, 'Step 1: Upgrade')
  assert.ok(Buffer.byteLength(JSON.stringify(planSnap), 'utf8') <= 4096)

  const msgSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-msg-1',
    name: 'send_message',
    kind: 'other',
    title: 'Run send_message',
    status: 'completed',
    rawInput: { Recipient: 'conv-agy-sub-42', Message: 'Focus on token refresh' },
  })
  assert.equal(msgSnap.inputSummary, '→ conv-agy-sub-42: Focus on token refresh')

  const taskSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-task-1',
    name: 'manage_task',
    kind: 'other',
    title: 'Run manage_task',
    status: 'completed',
    rawInput: { Action: 'status', TaskId: 'task-9' },
  })
  assert.equal(taskSnap.inputSummary, 'status task-9')

  const readSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-read-1',
    name: 'read_file',
    kind: 'read',
    title: 'Read config',
    status: 'completed',
    rawInput: { Path: '/repo/config.json' },
    rawOutput: '{"sessionId":"not-a-subagent-ref"}',
  })
  assert.equal(readSnap.content, undefined, 'non-subagent tool output must not be turned into session refs')

  const mcpSnap = tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-mcp-1',
    name: 'mcp_agy-fast_fast_apply_edits',
    kind: 'other',
    status: 'failed',
    rawInput: {
      cwd: '/repo/work',
      toolSummary: 'Apply Orchestrator summary',
    },
    rawOutput: { error: 'Partial edit applied' },
  })
  assert.equal(mcpSnap.inputSummary, 'Apply Orchestrator summary', 'toolSummary must outrank cwd')
  assert.equal(mcpSnap.error, 'Partial edit applied')
})

test('tool detail tracker: retains redacted rawInput/rawOutput/diffs up to 32 KiB, tracks hasActiveTools, and drains once per terminal state', () => {
  let now = 1000
  const tracker = new ToolActivityTracker({ now: () => now })
  assert.equal(tracker.hasActiveTools(), false)

  tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-detail-1',
    name: 'run_command',
    kind: 'execute',
    title: 'Run check',
    status: 'in_progress',
    rawInput: {
      CommandLine: 'curl -H "Authorization: Bearer supersecret123" https://example.com?token=abc999',
      cwd: '/repo/project',
      apiKey: 'secret-key-value',
    },
    content: [{
      type: 'diff',
      path: '/repo/project/src/a.js',
      oldText: 'old_' + 'a'.repeat(1200),
      newText: 'new_' + 'b'.repeat(1200),
    }],
    locations: Array.from({ length: 12 }, (_, i) => ({ path: `/repo/project/f${i}.js`, line: i + 1 })),
  })
  assert.equal(tracker.hasActiveTools(), true)
  assert.deepEqual(tracker.drainDetails(), [], 'in_progress must not emit tool-detail prematurely')

  now = 2400
  tracker.observe({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-detail-1',
    status: 'completed',
    rawOutput: {
      exitCode: 0,
      stdout: 'ok line\nAuthorization: Bearer topsecret_out\n' + 'z'.repeat(2000),
      stderr: '',
    },
  })
  assert.equal(tracker.hasActiveTools(), false)

  const details = tracker.drainDetails()
  assert.equal(details.length, 1)
  const d = details[0]
  assert.equal(d.v, 1)
  assert.equal(d.toolCallId, 'tc-detail-1')
  assert.equal(d.durationMs, 1400)
  assert.equal(d.locations.length, 12)
  assert.equal(d.rawInput.cwd, '/repo/project')
  assert.equal(d.rawInput.apiKey, '[REDACTED]')
  assert.equal(d.rawInput.CommandLine.includes('supersecret123'), false)
  assert.equal(d.rawInput.CommandLine.includes('abc999'), false)
  assert.equal(d.rawOutput.stdout.includes('topsecret_out'), false)
  assert.ok(d.content[0].oldText.length > 512)
  assert.ok(Buffer.byteLength(JSON.stringify(d), 'utf8') <= 32 * 1024)
  assert.deepEqual(tracker.drainDetails(), [])

  tracker.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-open-detail',
    name: 'read_file',
    kind: 'read',
    status: 'in_progress',
    rawInput: { Path: '/repo/project/README.md' },
  })
  now = 2900
  const endedDetails = tracker.finishTurnDetails()
  assert.equal(endedDetails.length, 1)
  assert.equal(endedDetails[0].ended, true)
  assert.equal(endedDetails[0].rawInput.Path, '/repo/project/README.md')
})
