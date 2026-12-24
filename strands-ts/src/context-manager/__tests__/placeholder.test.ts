import { describe, expect, it } from 'vitest'
import {
  carriedRefs,
  formatDropped,
  formatDroppedMessages,
  formatElided,
  formatOffloaded,
  formatSummarized,
  formatTruncated,
  offloadPlaceholder,
} from '../placeholder.js'
import { Message, OffloadedBlock, TextBlock, ToolResultBlock } from '../../types/messages.js'

describe('offloadPlaceholder', () => {
  it('appends the archive ref and records what the placeholder stands for', () => {
    expect(offloadPlaceholder('drop', '[Dropped: earlier messages]', 'removed-abc')).toStrictEqual(
      new OffloadedBlock({ text: '[Dropped: earlier messages] [ref: removed-abc]', method: 'drop', ref: 'removed-abc' })
    )
  })

  it('leaves out the ref when the original was not archived', () => {
    expect(offloadPlaceholder('drop', '[Dropped]', undefined)).toStrictEqual(
      new OffloadedBlock({ text: '[Dropped]', method: 'drop' })
    )
  })

  it('carries the refs it replaced before its own, so its text still ends in its own ref', () => {
    expect(offloadPlaceholder('summarize', '[Summarized]', 'removed-c', 90, ['removed-a', 'removed-b'])).toStrictEqual(
      new OffloadedBlock({
        text: '[Summarized] [earlier refs: removed-a, removed-b] [ref: removed-c]',
        method: 'summarize',
        ref: 'removed-c',
        priorRefs: ['removed-a', 'removed-b'],
        tokens: 90,
      })
    )
  })

  it('keeps the oldest refs once a chain grows past the cap', () => {
    const refs = Array.from({ length: 25 }, (_unused, index) => `removed-${index}`)
    const placeholder = offloadPlaceholder('summarize', '[Summarized]', 'removed-new', 0, refs)
    expect(placeholder.priorRefs).toStrictEqual(refs.slice(0, 20))
  })

  it('carries no refs when the content it replaced had none', () => {
    expect(offloadPlaceholder('drop', '[Dropped]', 'removed-abc', 0, []).priorRefs).toBeUndefined()
  })
})

describe('carriedRefs', () => {
  it('collects refs from placeholders, including ones inside a tool result, oldest first', () => {
    const blocks = [
      new TextBlock('kept'),
      new OffloadedBlock({ text: '', method: 'summarize', ref: 'removed-b', priorRefs: ['removed-a'] }),
      new ToolResultBlock({
        toolUseId: 'tool_1',
        status: 'success',
        content: [new OffloadedBlock({ text: '', method: 'truncate', ref: 'tool_1' })],
      }),
    ]
    expect(carriedRefs(blocks)).toStrictEqual(['removed-a', 'removed-b', 'tool_1'])
  })

  it('leaves out a placeholder whose content was never archived', () => {
    const message = new Message({
      role: 'assistant',
      content: [new OffloadedBlock({ text: '[Dropped]', method: 'drop' })],
    })
    expect(carriedRefs(message.content)).toStrictEqual([])
  })
})

describe('markers', () => {
  it.each([
    ['a dropped block', formatDropped(2525), '[Dropped: ~2,525 tokens]'],
    ['an unmeasured dropped block', formatDropped(0), '[Dropped]'],
    [
      'dropped media',
      formatDropped(2525, 'image'),
      '[Dropped: image, ~2,525 tokens, removed from context after it was received]',
    ],
    [
      'unmeasured dropped media',
      formatDropped(0, 'image'),
      '[Dropped: image, removed from context after it was received]',
    ],
    ['dropped messages', formatDroppedMessages(1200), '[Dropped: earlier messages, ~1,200 tokens]'],
    ['unmeasured dropped messages', formatDroppedMessages(0), '[Dropped: earlier messages]'],
    ['an offloaded block', formatOffloaded(2525), '[Offloaded: ~2,525 tokens]'],
    ['an unmeasured block', formatOffloaded(0), '[Offloaded]'],
    [
      'offloaded media',
      formatOffloaded(2525, 'document'),
      '[Offloaded: document, ~2,525 tokens, removed from context after it was received]',
    ],
    ['unmeasured media', formatOffloaded(0, 'image'), '[Offloaded: image, removed from context after it was received]'],
    ['a summary', formatSummarized('tool result', 2525, 'short'), '[Summarized: tool result, ~2,525 tokens]\n\nshort'],
    [
      'an unmeasured summary',
      formatSummarized('media block', 0, 'a red square'),
      '[Summarized: media block]\n\na red square',
    ],
    ['a truncated block', formatTruncated(1, 7500, 'head'), '[Truncated: 1 block, ~7,500 tokens]\n\nhead'],
    ['truncated blocks', formatTruncated(2, 7500, 'head'), '[Truncated: 2 blocks, ~7,500 tokens]\n\nhead'],
    ['elided messages', formatElided(1200), '[... earlier messages elided, ~1,200 tokens ...]'],
    ['unmeasured elided messages', formatElided(0), '[... earlier messages elided ...]'],
  ])('formats %s', (_case, text, expected) => {
    expect(text).toBe(expected)
  })
})
