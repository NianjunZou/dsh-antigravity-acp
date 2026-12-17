import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeAcpUsage } from '../src/host/model-utils.js'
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
      message: { id: 'msg-2', source: { provider: 'facet-anthropic', model: 'Opus 5.5' } },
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
