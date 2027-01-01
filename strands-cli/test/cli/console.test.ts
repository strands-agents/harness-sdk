import { ToolReferenceBlock, type Agent, type AgentStreamEvent } from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import { TurnRenderer } from '../../src/cli/console.js'

function textDelta(text: string): AgentStreamEvent {
  return {
    type: 'modelStreamUpdateEvent',
    event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } },
  } as AgentStreamEvent
}

function toolCall(name: string, input: unknown): AgentStreamEvent {
  return { type: 'beforeToolCallEvent', toolUse: { name, input } } as AgentStreamEvent
}

function toolResult(
  status: 'success' | 'error',
  content: Array<{ type: 'textBlock'; text: string } | ToolReferenceBlock> = []
): AgentStreamEvent {
  return { type: 'toolResultEvent', result: { status, content } } as AgentStreamEvent
}

function render(
  events: AgentStreamEvent[],
  result?: Parameters<TurnRenderer['finish']>[0],
  model?: Agent['model']
): string {
  const written: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
    return true
  })
  try {
    const renderer = new TurnRenderer(model)
    for (const event of events) {
      renderer.handle(event)
    }
    renderer.finish(result)
  } finally {
    spy.mockRestore()
  }
  return written.join('')
}

describe('TurnRenderer', () => {
  it('renders loaded tool names without terminal controls', () => {
    const out = render([toolResult('success', [new ToolReferenceBlock({ name: 'we\u001b[2Jather' })])])
    expect(out).toContain('↳ [tool: weather]')
    expect(out).not.toContain('\u001b')
  })

  it.each(['😀', 'e\u0301', '👨‍👩‍👧‍👦'])('truncates tool inputs without splitting %s', (character) => {
    const prefix = 'a'.repeat(78)
    const out = render([toolCall('echo', prefix + character + 'xx')])
    expect(out).toContain(`⚙ echo(${prefix}…)`)
    expect(out).not.toContain(character)
  })

  it('strips terminal controls from plain text and tool metadata while preserving layout whitespace', () => {
    const out = render([
      {
        type: 'modelStreamUpdateEvent',
        event: {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'reasoningContentDelta', text: 'reason\tone\nreason\u001b[2Jtwo' },
        },
      } as AgentStreamEvent,
      textDelta('answer\u0007 text\u009b31m\tsafe'),
      toolCall('ba\u001b]52;c;clipboard\u0007sh', 'printf\u0090hidden\u009c done'),
      toolResult('success', [{ type: 'textBlock', text: 'item\tvalue\nalpha\tbeta' }]),
    ])

    expect(out).toContain('thinking >')
    expect(out).toContain('agent >')
    expect(out).toContain('reason\tone\nreasontwo')
    expect(out).toContain('answer text\tsafe')
    expect(out).toContain('⚙ bash(printf done)')
    expect(out).toContain('item\tvalue\nalpha\tbeta')
    for (const control of ['\u0007', '\u001b', '\u0090', '\u009b', '\u009c']) {
      expect(out).not.toContain(control)
    }
  })

  it('includes the cache breakdown when cache tokens are present', () => {
    const result = {
      metrics: {
        accumulatedUsage: {
          inputTokens: 4,
          outputTokens: 63,
          totalTokens: 6714,
          cacheReadInputTokens: 3288,
          cacheWriteInputTokens: 3359,
        },
      },
    }
    const out = render([textDelta('hi')], result)
    expect(out).toContain('6714 tokens')
    expect(out).toContain('6651 in')
    expect(out).toContain('63 out')
    expect(out).toContain('6647 cached: 3359w 3288r')
  })
})
