import { DocumentBlock, ImageBlock, Message, TextBlock } from '@strands-agents/sdk'
import { describe, expect, it } from 'vitest'

import { attachedText } from '../../src/session/desktop-profile.js'
import { TurnProjector, projectMessages } from '../../src/ui/chat/projector.js'
import { peerMessageMetadata } from '../../src/agent/messaging.js'
import { storeTurnUsage } from '../../src/session/context.js'
import { SHELL_OUTPUT_LIMIT_BYTES, SHELL_OUTPUT_LIMIT_NOTICE } from '../../src/terminal/shell-output.js'

describe('TurnProjector', () => {
  it.each(['complete', 'cancelled', 'error'] as const)('clears a delayed response when the turn is %s', (status) => {
    const projector = new TurnProjector('turn-1', 'hello')
    projector.setResponseDelayed(true)
    if (status === 'complete') {
      projector.finish({ stopReason: 'endTurn' })
    } else if (status === 'cancelled') {
      projector.markCancelled()
    } else {
      projector.fail(new Error('Request failed.'))
    }
    projector.setResponseDelayed(true)

    expect(projector.snapshot().status).toBe(status)
    expect(projector.snapshot()).not.toHaveProperty('responseDelayed')
  })

  it('restores attachment-only user turns from saved SDK messages', () => {
    const turns = projectMessages([
      new Message({
        role: 'user',
        content: [
          new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } }),
          new DocumentBlock({ name: 'notes md', format: 'md', source: { text: '# Notes' } }),
        ],
      }),
      new Message({ role: 'assistant', content: [new TextBlock('Reviewed.')] }),
    ])

    expect(turns).toMatchObject([
      {
        prompt: '',
        attachments: [
          { name: 'image.png', size: 3, kind: 'image' },
          { name: 'notes.md', size: 7, kind: 'document' },
        ],
        entries: [{ type: 'assistant', text: 'Reviewed.' }],
      },
    ])
  })

  it('restores the sentence of a message without the content of its files', () => {
    const [turn] = projectMessages([
      new Message({
        role: 'user',
        content: [
          new TextBlock('look at [Image #1]'),
          new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } }),
          new TextBlock(', then fix [a.js]'),
          new TextBlock(attachedText('a.js', 'secret()')),
          new TextBlock(' please'),
        ],
      }),
    ])
    expect(turn).toMatchObject({ prompt: 'look at [Image #1], then fix [a.js] please' })
    expect(turn).not.toHaveProperty('attachments')
  })

  it('restores the tokens of the whole turn', () => {
    const says = (text: string, tokens: number): Message => {
      const usage = { inputTokens: tokens - 1, outputTokens: 1, totalTokens: tokens }
      return new Message({ role: 'assistant', content: [new TextBlock(text)], metadata: { usage } })
    }
    const asks = (text: string): Message => new Message({ role: 'user', content: [new TextBlock(text)] })
    const withSubagents = says('d', 40)
    storeTurnUsage(withSubagents, { totalTokens: 900, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 })
    const turns = projectMessages([
      asks('one'),
      says('a', 10),
      says('b', 20),
      asks('two'),
      says('c', 30),
      withSubagents,
    ])
    expect(turns.map(({ usage }) => usage?.totalTokens)).toEqual([30, 900])
  })

  it('upserts retried tools and sanitizes terminal control characters', () => {
    const projector = new TurnProjector('turn-1', 'retry')
    projector.handle({ type: 'toolStart', toolUseId: 'tool-1', name: 'bash', input: { command: 'first' } })
    projector.handle({ type: 'toolStart', toolUseId: 'tool-1', name: 'bash', input: { command: 'second' } })
    projector.handle({
      type: 'toolResult',
      toolUseId: 'tool-1',
      status: 'error',
      content: [{ type: 'text', text: 'failed\u001b[2J' }],
      error: 'bad\u0007 input',
    })

    expect(projector.snapshot().entries).toEqual([
      {
        id: 'turn-1:1',
        type: 'tool',
        toolUseId: 'tool-1',
        name: 'bash',
        input: { command: 'second' },
        status: 'error',
        result: [{ type: 'text', text: 'failed' }],
        error: 'bad input',
      },
    ])
  })

  it('bounds streamed tool output retained by the turn projector', () => {
    const retained = 'x'.repeat(SHELL_OUTPUT_LIMIT_BYTES - 1)
    const projector = new TurnProjector('turn-1', '!yes')
    projector.handle({
      type: 'toolStart',
      toolUseId: 'shell-1',
      name: 'shell',
      input: { command: 'yes' },
    })
    projector.handle({
      type: 'toolOutputDelta',
      toolUseId: 'shell-1',
      stream: 'stdout',
      text: retained,
    })
    projector.handle({
      type: 'toolOutputDelta',
      toolUseId: 'shell-1',
      stream: 'stdout',
      text: SHELL_OUTPUT_LIMIT_NOTICE,
    })
    projector.handle({
      type: 'toolOutputDelta',
      toolUseId: 'shell-1',
      stream: 'stdout',
      text: 'ignored',
    })

    expect(projector.snapshot().entries).toEqual([
      {
        id: 'turn-1:1',
        type: 'tool',
        toolUseId: 'shell-1',
        name: 'shell',
        input: { command: 'yes' },
        status: 'running',
        result: [{ type: 'text', text: `${retained}${SHELL_OUTPUT_LIMIT_NOTICE}` }],
      },
    ])
  })

  it('sanitizes structured tool and document strings before snapshotting', () => {
    const projector = new TurnProjector('turn-1', 'inspect')
    projector.handle({
      type: 'toolStart',
      toolUseId: 'tool-1',
      name: 'read',
      input: {
        command: '\u001b]52;c;clipboard\u0007safe',
        ['__proto__']: { '\u001b[31mkey': ['safe\u0007'] },
      },
    })
    projector.handle({
      type: 'media',
      content: {
        type: 'document',
        name: 'report\u001b[2J',
        format: 'txt',
        source: { type: 'text', text: 'before\u001b]52;c;clipboard\u0007after' },
        context: 'context\u0007',
      },
    })

    expect(projector.snapshot().entries).toMatchObject([
      { type: 'tool', input: { command: 'safe', ['__proto__']: { key: ['safe'] } } },
      {
        type: 'media',
        content: {
          name: 'report',
          source: { type: 'text', text: 'beforeafter' },
          context: 'context',
        },
      },
    ])
  })

  it('restores every message of a batch with its own sender', () => {
    const [first, second] = [
      { from: { id: 'agent-2', name: 'Reviewer' }, body: 'Parser is ready.' },
      { from: { id: 'agent-3', name: 'Tester' }, body: 'Tests pass.' },
    ] as const
    const metadata = { custom: peerMessageMetadata(first, second) }
    const restored = projectMessages([
      new Message({ role: 'user', content: [new TextBlock('raw batch text')], metadata }),
    ])
    expect(restored).toMatchObject([
      { prompt: first.body, peer: first.from, entries: [{ type: 'user', text: second.body, peer: second.from }] },
    ])
  })

  it('restores the visible skill command instead of its activation instructions', () => {
    const turns = projectMessages([
      new Message({
        role: 'user',
        content: [
          new TextBlock(
            [
              '<strands_skill_activation>',
              'Internal activation instructions.',
              '</strands_skill_activation>',
              '',
              '/review this change',
            ].join('\n')
          ),
        ],
      }),
      new Message({ role: 'assistant', content: [new TextBlock('Done.')] }),
    ])

    expect(turns).toMatchObject([
      {
        prompt: '/review this change',
        entries: [{ type: 'assistant', text: 'Done.' }],
      },
    ])
  })
})
