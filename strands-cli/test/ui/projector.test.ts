import { DocumentBlock, ImageBlock, Message, TextBlock } from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import { attachedText } from '../../src/session/desktop-profile.js'
import { TurnProjector, projectMessages } from '../../src/ui/chat/projector.js'
import { peerMessageMetadata } from '../../src/agent/messaging.js'
import { storeTurnUsage } from '../../src/session/context.js'
import { upgradeDesktopAgentProfileMessages } from '../../src/session/desktop-profile.js'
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

  it('preserves the provider error separately from a sanitized recovery hint', () => {
    const projector = new TurnProjector('turn-1', 'hello')
    projector.fail(new Error('The security token included in the request is expired.'), 'Refresh credentials.\u001b[2J')

    expect(projector.snapshot()).toMatchObject({
      status: 'error',
      error: 'The security token included in the request is expired.',
      recoveryHint: 'Refresh credentials.',
    })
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

  it('preserves reasoning, assistant text, media, and tool activity in order', () => {
    const bytes = new Uint8Array([1, 2, 3])
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValue(13_400)
    const projector = new TurnProjector('turn-1', 'inspect')
    projector.handle({ type: 'reasoningDelta', text: 'checking' })
    projector.handle({ type: 'reasoningDelta', text: ' files' })
    projector.handle({ type: 'toolStart', toolUseId: 'tool-1', name: 'read', input: { path: 'image.png' } })
    projector.handle({
      type: 'toolResult',
      toolUseId: 'tool-1',
      status: 'success',
      content: [{ type: 'image', format: 'png', source: { type: 'bytes', bytes } }],
    })
    projector.handle({ type: 'media', content: { type: 'image', format: 'png', source: { type: 'bytes', bytes } } })
    projector.handle({ type: 'textDelta', text: 'Done.' })
    projector.finish({
      stopReason: 'endTurn',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 2,
      },
    })
    clock.mockRestore()

    bytes[0] = 9
    const firstSnapshot = projector.snapshot()
    expect(firstSnapshot).toMatchObject({
      prompt: 'inspect',
      status: 'complete',
      durationMs: 12_400,
      entries: [
        { type: 'reasoning', text: 'checking files' },
        {
          type: 'tool',
          name: 'read',
          status: 'success',
          result: [{ type: 'image', source: { type: 'bytes', bytes: new Uint8Array([1, 2, 3]) } }],
        },
        { type: 'media', content: { source: { type: 'bytes', bytes: new Uint8Array([1, 2, 3]) } } },
        { type: 'assistant', text: 'Done.' },
      ],
      usage: { totalTokens: 15 },
    })
  })

  it('reconciles streamed text with the authoritative completed message', () => {
    const projector = new TurnProjector('turn-1', 'hello')
    projector.handle({ type: 'textDelta', text: 'Hello! Ow can I help you today?' })
    projector.finish({
      stopReason: 'endTurn',
      finalText: 'Hello! How can I help you today?',
    })

    expect(projector.snapshot().entries).toEqual([
      {
        id: 'turn-1:1',
        type: 'assistant',
        text: 'Hello! How can I help you today?',
      },
    ])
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

  it('preserves background state across duplicate tool start events', () => {
    const projector = new TurnProjector('turn-1', 'delegate')
    projector.handle({
      type: 'toolStart',
      toolUseId: 'tool-1',
      name: 'generalist',
      input: { task: 'Review authentication.' },
      background: true,
    })
    projector.handle({
      type: 'toolStart',
      toolUseId: 'tool-1',
      name: 'generalist',
      input: { task: 'Review authentication.' },
    })

    expect(projector.snapshot().entries).toEqual([
      {
        id: 'turn-1:1',
        type: 'tool',
        toolUseId: 'tool-1',
        name: 'generalist',
        input: { task: 'Review authentication.' },
        status: 'running',
        background: true,
      },
    ])
  })

  it('appends streamed tool output while the tool is still running', () => {
    const projector = new TurnProjector('turn-1', '!printf hello')
    projector.handle({
      type: 'toolStart',
      toolUseId: 'shell-1',
      name: 'shell',
      input: { command: 'printf hello' },
    })
    projector.handle({
      type: 'toolOutputDelta',
      toolUseId: 'shell-1',
      stream: 'stdout',
      text: 'hel',
    })
    projector.handle({
      type: 'toolOutputDelta',
      toolUseId: 'shell-1',
      stream: 'stderr',
      text: 'lo\u001b[2J',
    })

    expect(projector.snapshot().entries).toEqual([
      {
        id: 'turn-1:1',
        type: 'tool',
        toolUseId: 'shell-1',
        name: 'shell',
        input: { command: 'printf hello' },
        status: 'running',
        result: [{ type: 'text', text: 'hello' }],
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

  it('sanitizes restored structured content while preserving image bytes', () => {
    const bytes = new Uint8Array([0x1b, 0x07, 0x9b])
    const turns = projectMessages(
      [
        {
          role: 'user',
          content: [{ type: 'textBlock', text: 'inspect' }],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'toolUseBlock',
              toolUseId: 'tool\u0007-1',
              name: 're\u001b[31mad',
              input: { '\u009b31mkey': 'safe\u0007' },
            },
            {
              type: 'documentBlock',
              name: 'report\u001b[2J',
              format: 'txt',
              source: { type: 'documentSourceText', text: 'line\tone\nline\u009b31mtwo' },
              context: 'context\u0007',
            },
            {
              type: 'imageBlock',
              format: 'png',
              source: { type: 'imageSourceBytes', bytes },
            },
          ],
        },
      ] as never,
      'Agent\u001b[2J'
    )

    expect(turns).toMatchObject([
      {
        agentName: 'Agent',
        entries: [
          { type: 'tool', toolUseId: 'tool-1', name: 'read', input: { key: 'safe' } },
          {
            type: 'media',
            content: {
              type: 'document',
              name: 'report',
              source: { type: 'text', text: 'line\tone\nlinetwo' },
              context: 'context',
            },
          },
          {
            type: 'media',
            content: { type: 'image', source: { type: 'bytes', bytes } },
          },
        ],
      },
    ])
  })

  it('restores peer-message attribution from persisted SDK metadata', () => {
    const message = {
      from: { id: 'agent-2', name: 'Reviewer' },
      body: 'Please check the parser.',
    }

    expect(
      projectMessages([
        {
          role: 'user',
          content: [{ type: 'textBlock', text: 'A peer agent sent you a message.' }],
          metadata: { custom: peerMessageMetadata(message) },
        },
        {
          role: 'assistant',
          content: [{ type: 'textBlock', text: 'I will review it.' }],
        },
      ] as never)
    ).toMatchObject([
      {
        prompt: 'Please check the parser.',
        source: 'peer',
        peer: { id: 'agent-2', name: 'Reviewer' },
        entries: [{ type: 'assistant', text: 'I will review it.' }],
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

  it('keeps Desktop agent identity out of the user transcript and disambiguates old sessions', () => {
    const original = new Message({
      role: 'user',
      content: [
        new TextBlock(
          [
            '<strands_agent_profile>',
            'Name: John',
            'Job: Another tester',
            'Operating brief: Helpful agent who speaks like Tony Stark',
            'Keep this role for the entire durable session. Do not repeat this profile unless the user asks.',
            '</strands_agent_profile>',
            '',
            '<strands_session_recovery>',
            'User: Earlier request.',
            'Agent: Earlier response.',
            '</strands_session_recovery>',
            '',
            '<strands_reply_context>',
            'Replying to message: earlier',
            '</strands_reply_context>',
            '',
            'What changed?',
          ].join('\n')
        ),
      ],
    })

    const messages = upgradeDesktopAgentProfileMessages([original])
    const upgraded = messages[0]!.content[0]

    if (!upgraded) {
      throw new Error('Expected the restored user message to contain text.')
    }
    expect(upgraded).toBeInstanceOf(TextBlock)
    const text = upgraded.type === 'textBlock' ? upgraded.text : ''
    expect(text).toContain('The following fields describe you, the assistant. They do not describe the user.')
    expect(text).toContain('Assistant name: John')
    expect(text).toContain("Never infer or address the user by the assistant's name.")
    expect(projectMessages(messages)[0]?.prompt).toBe('What changed?')
    expect(original.content[0]?.type === 'textBlock' ? original.content[0].text : '').toContain('Name: John')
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

  it('restores the message that was typed beside an open panel without what the panel showed', () => {
    const turns = projectMessages([
      new Message({
        role: 'user',
        content: [
          new TextBlock(
            [
              '<strands_dev_screen>',
              "On the developer's screen as they sent this message: a diff from the finished optimization run r1.",
              '</strands_dev_screen>',
              '',
              'approve this',
            ].join('\n')
          ),
        ],
      }),
      new Message({ role: 'assistant', content: [new TextBlock('Applied.')] }),
    ])

    expect(turns).toMatchObject([{ prompt: 'approve this', entries: [{ type: 'assistant', text: 'Applied.' }] }])
  })
})
