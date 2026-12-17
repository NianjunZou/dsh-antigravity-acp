import assert from 'node:assert/strict'
import test from 'node:test'
import { buildContextPressureUsage, normalizeAcpUsage } from '../src/host/model-utils.js'
import {
  antigravityTurnUsageProjectionDefinition,
  antigravityUsageProjectionDefinition,
  PROVIDER,
} from '../src/host/usage-projection.js'

test('dual usage projections fold billed usage, ignore external providers, and align context meter', () => {
  const billed = normalizeAcpUsage({
    inputTokens: 2000,
    cachedReadTokens: 18000,
    cachedWriteTokens: 500,
    outputTokens: 600,
    thoughtTokens: 250,
    totalTokens: 21100,
  })
  const pressure = buildContextPressureUsage(20500, 300, billed.outputTokens)
  assert.deepEqual(pressure, { inputTokens: 20200, outputTokens: 600 })

  const event = {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { id: 'msg-1', source: { provider: PROVIDER, model: 'gemini-4-neon' } },
      stream: [
        { type: 'chunk', chunk: { type: 'usage', usage: billed } },
        { type: 'chunk', chunk: { type: 'usage', usage: pressure } },
      ],
    },
  }
  const externalEvent = {
    type: 'assistant/message',
    data: {
      turn: 2,
      step: 1,
      message: { id: 'msg-2', source: { provider: 'facet-anthropic', model: 'Opus 5.5' } },
      usage: { inputTokens: 999, outputTokens: 999 },
    },
  }

  let state = antigravityUsageProjectionDefinition.init()
  state = antigravityUsageProjectionDefinition.apply(state, event)
  state = antigravityUsageProjectionDefinition.apply(state, externalEvent)
  const view = antigravityUsageProjectionDefinition.wire.view(state)
  assert.deepEqual(view, {
    uncachedInputTokens: 2000,
    outputTokens: 600,
    cacheReadTokens: 18000,
    cacheWriteTokens: 500,
  })

  let turnState = antigravityTurnUsageProjectionDefinition.init()
  turnState = antigravityTurnUsageProjectionDefinition.apply(turnState, event)
  turnState = antigravityTurnUsageProjectionDefinition.apply(turnState, externalEvent)
  const turnView = antigravityTurnUsageProjectionDefinition.wire.view(turnState)
  assert.equal(Object.keys(turnView).length, 1)
  assert.equal(turnView['msg-1'].totalTokens, 21100)
  assert.equal(turnView['msg-1'].reasoningTokens, 250)
})
