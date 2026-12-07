import { describe, expect, it } from 'vitest'
import { encodeBase64 } from '../../types/media.js'
import { recordStaleThinking, replayedThinkingKeys } from '../thinking-binding.js'

describe('replayedThinkingKeys', () => {
  it('reads Anthropic and Bedrock thinking blocks', () => {
    const redacted = new Uint8Array([1, 2, 3])
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }, { text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 't', signature: 'anthropic-sig' },
          { type: 'redacted_thinking', data: 'anthropic-data' },
          { type: 'thinking', thinking: 'unsigned' },
          { reasoningContent: { reasoningText: { text: 't', signature: 'bedrock-sig' } } },
          { reasoningContent: { redactedContent: redacted } },
          { reasoningContent: { reasoningText: { text: 'unsigned' } } },
        ],
      },
    ]

    expect(replayedThinkingKeys('m1', messages)).toStrictEqual([
      'm1 anthropic-sig',
      'm1 anthropic-data',
      'm1 bedrock-sig',
      `m1 ${encodeBase64(redacted)}`,
    ])
    expect(replayedThinkingKeys('m1', undefined)).toStrictEqual([])
  })
})

describe('recordStaleThinking', () => {
  it('evicts the oldest keys past the cap', () => {
    const stale = new Set<string>()

    recordStaleThinking(stale, ['a', 'b'], 2)
    recordStaleThinking(stale, ['c'], 2)

    expect([...stale]).toStrictEqual(['b', 'c'])
  })
})
