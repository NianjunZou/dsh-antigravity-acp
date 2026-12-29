import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeAcpUsage, scaleUsageToContextWindow } from '../src/host/model-utils.js'
import {
  antigravityTurnUsageProjectionDefinition,
  PROVIDER,
} from '../src/host/usage-projection.js'

test('turn usage projection folds single billed usage, ignores external providers, and preserves state reference on no-op', () => {
  const billed = normalizeAcpUsage({
    inputTokens: 2000,
    cachedReadTokens: 18000,
    cachedWriteTokens: 500,
    outputTokens: 600,
    thoughtTokens: 250,
    totalTokens: 21100,
  })

  const event = {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { id: 'msg-1', source: { provider: PROVIDER, model: 'gemini-4-neon' } },
      stream: [
        { type: 'chunk', chunk: { type: 'usage', usage: billed } },
      ],
    },
  }
  const externalEvent = {
    type: 'assistant/message',
    data: {
      turn: 2,
      step: 1,
      message: { id: 'msg-2', source: { provider: 'other-anthropic', model: 'Opus 5.5' } },
      usage: { inputTokens: 999, outputTokens: 999 },
    },
  }

  let turnState = antigravityTurnUsageProjectionDefinition.init()
  turnState = antigravityTurnUsageProjectionDefinition.apply(turnState, event)
  const afterExternal = antigravityTurnUsageProjectionDefinition.apply(turnState, externalEvent)
  assert.equal(afterExternal, turnState)
  const turnView = antigravityTurnUsageProjectionDefinition.wire.view(afterExternal)
  assert.equal(Object.keys(turnView).length, 1)
  assert.equal(turnView['msg-1'].totalTokens, 21100)
  assert.equal(turnView['msg-1'].reasoningTokens, 250)
})

test('scaleUsageToContextWindow preserves cache hit proportions and feeds dual-chunk turn usage projection', () => {
  const billed = normalizeAcpUsage({
    inputTokens: 100_000,
    cachedReadTokens: 1_680_000,
    cachedWriteTokens: 20_000,
    outputTokens: 15_000,
    thoughtTokens: 4_000,
    totalTokens: 1_815_000,
  })
  assert.equal(scaleUsageToContextWindow(billed, 1_800_000), undefined)
  assert.equal(scaleUsageToContextWindow(billed, undefined), undefined)
  assert.equal(scaleUsageToContextWindow(billed, -1), undefined)

  const scaled = scaleUsageToContextWindow(billed, 467_000)
  assert.ok(scaled)
  assert.equal(scaled.inputTokens + scaled.cacheReadTokens + scaled.cacheWriteTokens, 467_000)
  assert.equal(scaled.outputTokens, 15_000)
  assert.equal(scaled.reasoningTokens, 4_000)
  assert.equal(scaled.totalTokens, 482_000)
  const originalRatio = billed.cacheReadTokens / 1_800_000
  const scaledRatio = scaled.cacheReadTokens / 467_000
  assert.ok(Math.abs(scaledRatio - originalRatio) < 0.001)

  const zeroCtx = scaleUsageToContextWindow(billed, 0)
  assert.equal(zeroCtx.inputTokens, 0)
  assert.equal(zeroCtx.cacheReadTokens, 0)
  assert.equal(zeroCtx.cacheWriteTokens, 0)
  assert.equal(zeroCtx.outputTokens, 15_000)
  assert.equal(zeroCtx.totalTokens, 15_000)

  // Rounding edge case: both cache buckets round up cleanly without negative inputTokens.
  const rounded = scaleUsageToContextWindow({
    inputTokens: 0,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    outputTokens: 1,
  }, 1)
  assert.equal(rounded.inputTokens >= 0, true)
  assert.equal(rounded.inputTokens + rounded.cacheReadTokens + rounded.cacheWriteTokens, 1)

  const dualEvent = {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { id: 'msg-dual', source: { provider: PROVIDER, model: 'gemini-4-neon' } },
      stream: [
        { type: 'chunk', chunk: { type: 'usage', usage: billed } },
        { type: 'chunk', chunk: { type: 'usage', usage: scaled } },
      ],
    },
  }
  const view = antigravityTurnUsageProjectionDefinition.wire.view(
    antigravityTurnUsageProjectionDefinition.apply(antigravityTurnUsageProjectionDefinition.init(), dualEvent),
  )
  assert.equal(view['msg-dual'].totalTokens, 1_815_000, 'projection keeps true cumulative billed usage from first chunk')
  assert.equal(view['msg-dual'].cacheReadTokens, 1_680_000)
  assert.equal(view['msg-dual'].scaled, true)
})

test('turn usage projection aggregates multi-step DSH turns including -vision routes without double counting', () => {
  let state = antigravityTurnUsageProjectionDefinition.init()
  const step1 = {
    type: 'assistant/message',
    data: {
      turn: 7,
      step: 1,
      message: { id: 'msg-7-1', source: { provider: `${PROVIDER}-vision`, model: 'gemini-4-hydrogen' } },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 320_000, outputTokens: 4000, totalTokens: 325_000 } } }],
    },
  }
  const step2 = {
    type: 'assistant/message',
    data: {
      turn: 7,
      step: 2,
      message: { id: 'msg-7-2', source: { provider: PROVIDER, model: 'gemini-4-hydrogen' } },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1500, cacheReadTokens: 321_000, outputTokens: 4500, totalTokens: 327_000 } } }],
    },
  }
  state = antigravityTurnUsageProjectionDefinition.apply(state, step1)
  state = antigravityTurnUsageProjectionDefinition.apply(state, step2)
  const view = antigravityTurnUsageProjectionDefinition.wire.view(state)
  assert.equal(Object.keys(view).length, 1, 'replaces earlier step key with merged turn entry so session totals never double count')
  assert.equal(view['msg-7-1'], undefined)
  assert.equal(view['msg-7-2'].totalTokens, 652_000)
  assert.equal(view['msg-7-2'].cacheReadTokens, 641_000)
  assert.equal(view['msg-7-2'].scaled, undefined)
})
