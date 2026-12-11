import { describe, it, expect, vi } from 'vitest'
import { ModelProxy } from '../model-proxy.js'
import type { StreamAggregatedResult, StreamOptions } from '../model.js'
import type { DeferredToolLoading } from '../model-info.js'
import type { ToolSpec } from '../../tools/types.js'
import { type ModelStreamEvent } from '../streaming.js'
import { createAuxiliaryInvocationContext, InvocationContextImpl } from '../../agent/invocation-context.js'
import { Agent } from '../../agent/agent.js'
import { AfterAuxiliaryModelCallEvent, BeforeAuxiliaryModelCallEvent, type HookableEvent } from '../../hooks/events.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { CancelledError } from '../../errors.js'
import { TestModelProvider } from '../../__fixtures__/model-test-helpers.js'
import {
  InjectedBlock,
  Message,
  ReasoningBlock,
  SummaryBlock,
  TextBlock,
  ToolReferenceBlock,
  ToolResultBlock,
  UnknownBlock,
  type ContentBlock,
} from '../../types/messages.js'

import { AudioBlock, DocumentBlock, ImageBlock, VideoBlock } from '../../types/media.js'
import type { ImageFormat } from '../../mime.js'

function userMessage(text: string): Message {
  return new Message({ role: 'user', content: [new TextBlock(text)] })
}

/** Drains a streamAggregated generator, collecting every yielded event and its final result. */
async function drain(
  stream: AsyncGenerator<ModelStreamEvent | ContentBlock, StreamAggregatedResult, undefined>
): Promise<{ events: Array<ModelStreamEvent | ContentBlock>; result: StreamAggregatedResult }> {
  const events: Array<ModelStreamEvent | ContentBlock> = []
  let next = await stream.next()
  while (!next.done) {
    events.push(next.value)
    next = await stream.next()
  }
  return { events, result: next.value }
}

describe('ModelProxy', () => {
  describe('usage recording', () => {
    it('accumulates a clean call usage into the invocation context total', async () => {
      const model = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'hi' },
        { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      )
      const invocationContext = new InvocationContextImpl()

      await drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, invocationContext))

      expect(invocationContext.usage).toEqual({ turnsTaken: 0, inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    })

    it('accumulates across calls that share one invocation context', async () => {
      const invocationContext = new InvocationContextImpl()
      const first = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'one' },
        { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      )
      const second = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'two' },
        { usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }
      )

      await drain(new ModelProxy(first).streamAggregated([userMessage('go')], undefined, invocationContext))
      await drain(new ModelProxy(second).streamAggregated([userMessage('again')], undefined, invocationContext))

      expect(invocationContext.usage).toEqual({ turnsTaken: 0, inputTokens: 30, outputTokens: 15, totalTokens: 45 })
    })

    it('records nothing when the model call throws', async () => {
      const model = new MockMessageModel().addTurn(new Error('boom'))
      const invocationContext = new InvocationContextImpl()

      await expect(
        drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, invocationContext))
      ).rejects.toThrow('boom')

      expect(invocationContext.usage).toEqual(new InvocationContextImpl().usage)
    })

    it('records nothing when the model reports no usage', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const invocationContext = new InvocationContextImpl()

      await drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, invocationContext))

      expect(invocationContext.usage).toEqual(new InvocationContextImpl().usage)
    })

    it('is a no-op when called without an invocation context', async () => {
      const model = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'hi' },
        { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      )

      const { result } = await drain(new ModelProxy(model).streamAggregated([userMessage('go')]))

      expect(result.metadata?.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    })
  })

  describe('pass-through', () => {
    it('closes the model stream when the consumer stops early', async () => {
      let closed = false
      const model = new TestModelProvider(async function* () {
        try {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        } finally {
          closed = true
        }
      })

      for await (const _event of new ModelProxy(model).streamAggregated([userMessage('go')])) {
        break
      }

      expect(closed).toBe(true)
    })

    it('yields the same events as the underlying model', async () => {
      const build = (): MockMessageModel =>
        new MockMessageModel().addTurn(
          { type: 'textBlock', text: 'hello' },
          { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } }
        )

      const direct = await drain(build().streamAggregated([userMessage('go')]))
      const proxied = await drain(
        new ModelProxy(build()).streamAggregated([userMessage('go')], undefined, new InvocationContextImpl())
      )

      expect(proxied.events).toEqual(direct.events)
      expect(proxied.result).toEqual({
        ...direct.result,
        message: { ...direct.result.message, trackingId: anyTrackingId },
      })
    })
  })

  describe('unknown blocks', () => {
    it('gives a tool result whose content is all unknown a placeholder text', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const streamSpy = vi.spyOn(model, 'stream')
      const unknown = new UnknownBlock({ futureBlock: { name: 'shell' } })
      const kept = new ToolResultBlock({
        toolUseId: 't-2',
        status: 'success',
        content: [new TextBlock('done'), unknown],
      })
      const messages = [
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 't-1', status: 'success', content: [unknown, unknown] }), kept],
          trackingId: 'msg-1',
        }),
      ]

      await drain(new ModelProxy(model).streamAggregated(messages))

      expect(streamSpy.mock.calls[0]![0]).toEqual([
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 't-1',
              status: 'success',
              content: [new TextBlock('[unsupported content omitted]')],
            }),
            kept,
          ],
          trackingId: 'msg-1',
        }),
      ])
      expect(messages[0]!.content[0]).toEqual(
        new ToolResultBlock({ toolUseId: 't-1', status: 'success', content: [unknown, unknown] })
      )
    })
  })

  describe('media the model does not accept', () => {
    const bytes = new Uint8Array([1])
    const png = new ImageBlock({ format: 'png', source: { bytes } })
    const gif = new ImageBlock({ format: 'gif', source: { bytes } })
    const docx = new DocumentBlock({ name: 'report', format: 'docx', source: { bytes } })
    const mp4 = new VideoBlock({ format: 'mp4', source: { bytes } })

    async function sent(messages: Message[], acceptedMimeTypes?: string[]): Promise<Message[]> {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      if (acceptedMimeTypes) model.updateConfig({ modelInfo: { capabilities: { acceptedMimeTypes } } })
      const streamSpy = vi.spyOn(model, 'stream')
      await drain(new ModelProxy(model).streamAggregated(messages))
      return streamSpy.mock.calls[0]![0]
    }

    it('sends a text in place of each media block the model does not accept, in messages and tool results', async () => {
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('look'), png, gif, docx], trackingId: 'msg-1' }),
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 't-1', status: 'success', content: [mp4, png] })],
          trackingId: 'msg-2',
        }),
      ]

      expect(await sent(messages, ['image/png', 'application/pdf'])).toEqual([
        new Message({
          role: 'user',
          content: [
            new TextBlock('look'),
            png,
            new TextBlock("[image omitted: this model can't read image/gif]"),
            new TextBlock(
              `[document "report" omitted: this model can't read ${'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}]`
            ),
          ],
          trackingId: 'msg-1',
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 't-1',
              status: 'success',
              content: [new TextBlock("[video omitted: this model can't read video/mp4]"), png],
            }),
          ],
          trackingId: 'msg-2',
        }),
      ])
      expect(messages[0]!.content[2]).toBe(gif)
    })

    it('passes a message through unchanged when the model accepts all of its media', async () => {
      const message = new Message({ role: 'user', content: [png, mp4] })

      expect((await sent([message], ['image/*', 'video/*']))[0]).toBe(message)
    })

    it('sends every block to a model without an accepted list', async () => {
      const message = new Message({ role: 'user', content: [gif, docx, mp4] })

      expect((await sent([message]))[0]).toBe(message)
    })

    it('counts the placeholder it would send', async () => {
      const model = new MockMessageModel()
      model.updateConfig({ modelInfo: { capabilities: { acceptedMimeTypes: ['image/png'] } } })
      const countSpy = vi.spyOn(model, 'countTokens').mockResolvedValue(1)

      await new ModelProxy(model).countTokens([new Message({ role: 'user', content: [gif] })])

      expect(countSpy.mock.calls[0]![0][0]!.content).toEqual([
        new TextBlock("[image omitted: this model can't read image/gif]"),
      ])
    })

    it('keeps a tool result error and status, and a block whose format has no MIME type', async () => {
      const heic = new ImageBlock({ format: 'heic' as ImageFormat, source: { bytes } })
      const failed = new ToolResultBlock({
        toolUseId: 't-1',
        status: 'error',
        content: [gif],
        error: new Error('boom'),
      })
      const [message] = await sent([new Message({ role: 'user', content: [heic, failed] })], [])

      expect(message!.content[0]).toBe(heic)
      expect(message!.content[1]).toEqual(
        new ToolResultBlock({
          toolUseId: 't-1',
          status: 'error',
          content: [new TextBlock("[image omitted: this model can't read image/gif]")],
          error: failed.error!,
        })
      )
    })

    it('replaces audio by its audio/* type', async () => {
      const audio = new AudioBlock({ format: 'mp3', source: { bytes } })
      const [message] = await sent([new Message({ role: 'user', content: [audio] })], ['image/*'])

      expect(message!.content).toEqual([new TextBlock("[audio omitted: this model can't read audio/mp3]")])
    })

    it('sends only text to a text-only model', async () => {
      const [message] = await sent([new Message({ role: 'user', content: [png] })], [])

      expect(message!.content).toEqual([new TextBlock("[image omitted: this model can't read image/png]")])
    })
  })

  describe('injected blocks', () => {
    /** Sends the messages through the proxy and returns the messages the model received. */
    async function sent(messages: Message[]): Promise<Message[]> {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const streamSpy = vi.spyOn(model, 'stream')
      await drain(new ModelProxy(model).streamAggregated(messages))
      return streamSpy.mock.calls[0]![0]
    }

    it.each([
      ['a prompt', [new TextBlock('Refactor the tokenizer.')], 'reminder', '\n\nreminder'],
      [
        'a tool result turn',
        [new ToolResultBlock({ toolUseId: 'tool-1', status: 'success', content: [new TextBlock('done')] })],
        'reminder',
        '\n\nreminder',
      ],
      ['an empty user message', [], 'reminder', 'reminder'],
      ['text that starts with a newline', [new TextBlock('Refactor the tokenizer.')], '\nreminder', '\nreminder'],
    ])(
      'sends the text apart from the content before it, for %s',
      async (_name, content: ContentBlock[], text, sentText) => {
        const messages = [
          new Message({
            role: 'user',
            content: [...content, new InjectedBlock({ text, source: 'test' })],
            trackingId: 'msg-1',
          }),
        ]
        expect(await sent(messages)).toEqual([
          new Message({ role: 'user', content: [...content, new TextBlock(sentText)], trackingId: 'msg-1' }),
        ])
      }
    )

    it('sends each of several injected blocks as its own text block, in place', async () => {
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Refactor the tokenizer.'),
            new InjectedBlock({ text: 'one', source: 'test' }),
            new InjectedBlock({ text: 'two', source: 'test' }),
          ],
          trackingId: 'msg-1',
          metadata: { custom: { source: 'test' } },
        }),
      ]

      expect(await sent(messages)).toEqual([
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor the tokenizer.'), new TextBlock('\n\none'), new TextBlock('\n\ntwo')],
          trackingId: 'msg-1',
          metadata: { custom: { source: 'test' } },
        }),
      ])
    })

    it('leaves out the injected blocks of earlier user messages', async () => {
      const answer = new Message({ role: 'assistant', content: [new TextBlock('Done.')], trackingId: 'msg-2' })
      const latest = userMessage('Now the docs.')
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
          trackingId: 'msg-1',
        }),
        answer,
        latest,
      ]

      expect(await sent(messages)).toEqual([
        new Message({ role: 'user', content: [new TextBlock('Refactor.')], trackingId: 'msg-1' }),
        answer,
        latest,
      ])
    })

    it('keeps the cache point ahead of the latest injected text, also when an assistant message follows', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const streamSpy = vi.spyOn(model, 'stream')
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Refactor.'),
            new InjectedBlock({ text: 'reminder', source: 'test' }),
            new TextBlock('\n\nper-call text'),
          ],
        }),
      ]
      const proxy = new ModelProxy(model)

      await drain(proxy.streamAggregated(messages, { dynamicTrailingBlocks: 1 }))
      await drain(
        proxy.streamAggregated([...messages, new Message({ role: 'assistant', content: [new TextBlock('Sure')] })])
      )

      expect(streamSpy.mock.calls.map((call) => call[1])).toStrictEqual([
        { dynamicTrailingBlocks: 2 },
        { dynamicTrailingBlocks: 2 },
      ])
    })

    it('sends text to a custom provider serving a model that takes temporary messages', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      model.updateConfig({ modelId: 'claude-opus-5-5' })
      const streamSpy = vi.spyOn(model, 'stream')
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
          trackingId: 'msg-1',
        }),
      ]

      await drain(new ModelProxy(model).streamAggregated(messages))

      expect(streamSpy.mock.calls[0]![0]).toEqual([
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor.'), new TextBlock('\n\nreminder')],
          trackingId: 'msg-1',
        }),
      ])
    })

    it('passes injected blocks through to a model that takes temporary messages', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      model.updateConfig({ modelInfo: { capabilities: { temporaryMessages: true } } })
      const streamSpy = vi.spyOn(model, 'stream')
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
        }),
        new Message({ role: 'assistant', content: [new TextBlock('Done.')] }),
        userMessage('Now the docs.'),
      ]

      await drain(new ModelProxy(model).streamAggregated(messages))

      expect(streamSpy.mock.calls[0]![0]).toBe(messages)
    })

    it('counts the messages it would send', async () => {
      const model = new MockMessageModel()
      const countSpy = vi.spyOn(model, 'countTokens')
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
          trackingId: 'msg-1',
        }),
      ]

      await new ModelProxy(model).countTokens(messages, { systemPrompt: 'Be brief.' })

      expect(countSpy.mock.calls[0]).toEqual([
        [
          new Message({
            role: 'user',
            content: [new TextBlock('Refactor.'), new TextBlock('\n\nreminder')],
            trackingId: 'msg-1',
          }),
        ],
        { systemPrompt: 'Be brief.' },
      ])
    })

    it('leaves out an injected block outside a user message', async () => {
      const prompt = userMessage('go')
      const messages = [
        prompt,
        new Message({
          role: 'assistant',
          content: [new TextBlock('Hi'), new InjectedBlock({ text: 'reminder', source: 'test' }), new TextBlock('Bye')],
          trackingId: 'msg-2',
        }),
      ]

      expect(await sent(messages)).toEqual([
        prompt,
        new Message({ role: 'assistant', content: [new TextBlock('Hi'), new TextBlock('Bye')], trackingId: 'msg-2' }),
      ])
    })

    it('does not change the messages it was given', async () => {
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Refactor the tokenizer.'), new InjectedBlock({ text: 'reminder', source: 'test' })],
        }),
      ]

      await sent(messages)

      expect(messages[0]!.content).toEqual([
        new TextBlock('Refactor the tokenizer.'),
        new InjectedBlock({ text: 'reminder', source: 'test' }),
      ])
    })

    it('passes messages without an injected block through as they are', async () => {
      const messages = [userMessage('go')]

      expect(await sent(messages)).toBe(messages)
    })
  })

  describe('deferred tools', () => {
    const definition = {
      name: 'shell',
      description: 'Run a command',
      inputSchema: { type: 'object' as const, properties: { command: { type: 'string' as const } } },
    }
    const history = (): Message[] => [
      new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId: 't-1',
            status: 'success',
            content: [new ToolReferenceBlock({ name: 'shell' })],
          }),
        ],
        trackingId: 'msg-1',
      }),
    ]

    /** Sends the history through the proxy and returns the tool result content the model received. */
    async function sentContent(
      deferredToolLoading?: DeferredToolLoading,
      toolSpecs: ToolSpec[] = [definition]
    ): Promise<ToolResultBlock['content']> {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      model.updateConfig({ modelInfo: { capabilities: { deferredToolLoading } } })
      const streamSpy = vi.spyOn(model, 'stream')
      await drain(new ModelProxy(model).streamAggregated(history(), { toolSpecs }))
      return (streamSpy.mock.calls[0]![0][0]!.content[0] as ToolResultBlock).content
    }

    /** Sends a call that defers `shell` and pins `load_tools`, and returns the options the model received. */
    async function sentOptions(deferredToolLoading: DeferredToolLoading): Promise<StreamOptions | undefined> {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      model.updateConfig({ modelInfo: { capabilities: { deferredToolLoading } } })
      const streamSpy = vi.spyOn(model, 'stream')
      await drain(
        new ModelProxy(model).streamAggregated([userMessage('go')], {
          toolSpecs: [definition, pinned],
          deferredTools: new Set(['shell']),
        })
      )
      return streamSpy.mock.calls[0]![1]
    }
    const pinned = { name: 'load_tools', description: 'Load tools.', inputSchema: { type: 'object' as const } }

    it('sends a deferred spec as a stub with an open schema to a model that takes stubs', async () => {
      expect((await sentOptions('stubs'))?.toolSpecs).toEqual([
        {
          name: 'shell',
          description: 'Run a command\nCall load_tools with this name for its parameters first.',
          inputSchema: { type: 'object' },
        },
        pinned,
      ])
    })

    it.each([
      ['a model that defers natively', 'native' as const],
      ['a model without deferred tools', 'unsupported' as const],
    ])('sends the deferred spec as it is to %s', async (_name, deferredToolLoading) => {
      expect(await sentOptions(deferredToolLoading)).toMatchObject({
        toolSpecs: [definition, pinned],
        deferredTools: new Set(['shell']),
      })
    })

    it('passes the reference to a model that defers tools natively, whose provider sends it', async () => {
      expect(await sentContent('native')).toEqual([new ToolReferenceBlock({ name: 'shell' })])
    })

    it.each([
      ['a model that takes stubs', 'stubs' as const],
      ['a model without deferred tools', 'unsupported' as const],
    ])("sends the call's parameters for the tool as text to %s", async (_name, deferredToolLoading) => {
      const changed = { ...definition, inputSchema: { type: 'object' as const, properties: {} } }

      expect(await sentContent(deferredToolLoading, [changed])).toEqual([
        new TextBlock(`shell parameters: ${JSON.stringify(changed.inputSchema)}`),
      ])
    })

    it('names the tool when the call does not include it', async () => {
      expect(await sentContent(undefined, [])).toEqual([
        new TextBlock("Loaded tool shell, which this request doesn't include."),
      ])
    })
  })

  describe('summary blocks', () => {
    const summaryHistory = (): Message[] => [
      new Message({
        role: 'assistant',
        content: [
          new SummaryBlock({ provider: 'anthropic', signature: 'SIG', text: 'SUMMARY' }),
          new TextBlock('next'),
        ],
      }),
      userMessage('go'),
    ]

    it.each([undefined, false])(
      'sends the summary text to a model with serverSideSummary %s',
      async (serverSideSummary) => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
        model.updateConfig({ modelInfo: { capabilities: { serverSideSummary } } })
        const streamSpy = vi.spyOn(model, 'stream')
        const messages = summaryHistory()

        await drain(new ModelProxy(model).streamAggregated(messages))

        const sent = streamSpy.mock.calls[0]![0]
        expect(sent[0]!.content).toEqual([new TextBlock('SUMMARY'), new TextBlock('next')])
        expect(messages[0]!.content[0]).toEqual(summaryHistory()[0]!.content[0])
        expect(messages[0]!.content[0]).toBeInstanceOf(SummaryBlock)
      }
    )

    it('keeps the summary block for a model with server-side summary', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      model.updateConfig({ modelInfo: { capabilities: { serverSideSummary: true } } })
      const streamSpy = vi.spyOn(model, 'stream')
      const messages = summaryHistory()

      await drain(new ModelProxy(model).streamAggregated(messages))

      expect(streamSpy.mock.calls[0]![0]).toBe(messages)
    })
  })

  // https://github.com/strands-agents/harness-sdk/issues/5937: a lone surrogate must never reach a provider
  describe('lone surrogates', () => {
    it('sends and counts well-formed text and leaves the messages it was given unchanged', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const streamSpy = vi.spyOn(model, 'stream')
      const countSpy = vi.spyOn(model, 'countTokens')
      const messages = [new Message({ role: 'user', content: [new TextBlock('a\ud83d')], trackingId: 'msg-1' })]
      const proxy = new ModelProxy(model)

      await drain(proxy.streamAggregated(messages, { systemPrompt: 's\ud83d' }))
      await proxy.countTokens(messages, { systemPrompt: 's\ud83d' })

      const wellFormed = [
        [new Message({ role: 'user', content: [new TextBlock('a\ufffd')], trackingId: 'msg-1' })],
        { systemPrompt: 's\ufffd' },
      ]
      expect(streamSpy.mock.calls[0]).toEqual(wellFormed)
      expect(countSpy.mock.calls[0]).toEqual(wellFormed)
      expect(messages[0]!.content).toEqual([new TextBlock('a\ud83d')])
    })
  })
  describe('reasoning provider data', () => {
    const tagged = new ReasoningBlock({ providerData: { provider: 'openai_responses', modelId: 'm', data: {} } })
    const plain = new ReasoningBlock({ text: 'plain' })
    const history = (): Message[] => [
      userMessage('go'),
      new Message({ role: 'assistant', content: [tagged, plain, new TextBlock('done')] }),
      userMessage('next'),
    ]

    async function sent(accepts: boolean): Promise<ContentBlock[]> {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      if (accepts)
        vi.spyOn(model, 'modelInfo', 'get').mockReturnValue({ capabilities: { reasoningProvider: 'openai_responses' } })
      const spy = vi.spyOn(model, 'streamAggregated')
      await drain(new ModelProxy(model).streamAggregated(history()))
      return spy.mock.calls[0]![0][1]!.content
    }

    it('leaves reasoning with provider data out for a model that does not take it back', async () => {
      expect(await sent(false)).toEqual([plain, new TextBlock('done')])
    })

    it('keeps a turn that held only dropped reasoning as blank text', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const spy = vi.spyOn(model, 'streamAggregated')
      const messages = [userMessage('go'), new Message({ role: 'assistant', content: [tagged] }), userMessage('next')]
      await drain(new ModelProxy(model).streamAggregated(messages))
      expect(spy.mock.calls[0]![0][1]!.content).toEqual([new TextBlock('[blank text]')])
    })

    it('sends reasoning with provider data to a model that takes it back', async () => {
      expect(await sent(true)).toEqual([tagged, plain, new TextBlock('done')])
    })
  })

  describe('auxiliary model call events', () => {
    function hostRecordingAuxiliaryEvents(): { host: Agent; events: HookableEvent[] } {
      const host = new Agent({ model: new MockMessageModel(), printer: false })
      const events: HookableEvent[] = []
      host.addHook(BeforeAuxiliaryModelCallEvent, (event) => void events.push(event))
      host.addHook(AfterAuxiliaryModelCallEvent, (event) => void events.push(event))
      return { host, events }
    }

    it.each([
      { name: 'auxiliary context', withOwnLimits: false },
      { name: 'child of auxiliary context', withOwnLimits: true },
    ])('fires the events on the host agent for an $name', async ({ withOwnLimits }) => {
      const usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7 }
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' }, { usage })
      const { host, events } = hostRecordingAuxiliaryEvents()
      const request = new InvocationContextImpl()
      const auxiliary = createAuxiliaryInvocationContext(request, 'summarization', host)
      const context = withOwnLimits
        ? new InvocationContextImpl({ turns: 5 }, auxiliary as InvocationContextImpl)
        : auxiliary
      const messages = [userMessage('go')]

      const { result } = await drain(
        new ModelProxy(model).streamAggregated(messages, { systemPrompt: 'Summarize.' }, context)
      )

      expect(events).toEqual([
        new BeforeAuxiliaryModelCallEvent({
          agent: host,
          source: 'summarization',
          model,
          messages,
          systemPrompt: 'Summarize.',
        }),
        new AfterAuxiliaryModelCallEvent({
          agent: host,
          source: 'summarization',
          model,
          stopData: { message: result.message, stopReason: 'endTurn' },
          usage,
        }),
      ])
      expect(events.every((event) => event.invocationContext === request)).toBe(true)
    })

    it('hands auxiliary hooks a copy of the messages', async () => {
      const { host } = hostRecordingAuxiliaryEvents()
      host.addHook(BeforeAuxiliaryModelCallEvent, (event) => {
        ;(event.messages as Message[]).push(userMessage('x'))
        event.messages[0]!.content.push(new TextBlock('y'))
      })
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })
      const streamAggregated = vi.spyOn(model, 'streamAggregated')
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'summarization', host)

      await drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, context))

      const sent = streamAggregated.mock.calls[0]![0]
      expect(sent).toHaveLength(1)
      expect(sent[0]!.content).toHaveLength(1)
    })

    it('fires no events for a request call or an auxiliary call without a host', async () => {
      const { host, events } = hostRecordingAuxiliaryEvents()
      const request = new InvocationContextImpl()
      const reply = (): MockMessageModel => new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })

      await drain(new ModelProxy(reply(), host).streamAggregated([userMessage('go')], undefined, request))
      await drain(
        new ModelProxy(reply()).streamAggregated(
          [userMessage('go')],
          undefined,
          createAuxiliaryInvocationContext(request, 'routing')
        )
      )

      expect(events).toEqual([])
    })

    it('reports the error that ended an auxiliary call', async () => {
      const { host, events } = hostRecordingAuxiliaryEvents()
      const model = new MockMessageModel().addTurn(new Error('throttled'))
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'goal', host)

      const error = await drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, context)).catch(
        (caught: unknown) => caught
      )
      expect(error).toMatchObject({ message: 'throttled' })

      const after = events.at(-1) as AfterAuxiliaryModelCallEvent
      expect(after).toBeInstanceOf(AfterAuxiliaryModelCallEvent)
      expect([after.error, after.cancelled, after.stopData, after.usage]).toEqual([error, false, undefined, undefined])
    })

    it.each([
      { name: 'mid-stream', readToTheEnd: false },
      { name: 'after reading to the end', readToTheEnd: true },
    ])('reports an auxiliary call its consumer stopped reading $name', async ({ readToTheEnd }) => {
      const { host, events } = hostRecordingAuxiliaryEvents()
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'steering', host)
      const stream = new ModelProxy(model).streamAggregated([userMessage('go')], undefined, context)

      if (readToTheEnd) {
        // for-await discards the generator's return value, but the call still finished.
        for await (const _ of stream) void _
      } else {
        await stream.next()
        await stream.return(undefined as never)
      }

      const after = events.at(-1) as AfterAuxiliaryModelCallEvent
      expect(after).toBeInstanceOf(AfterAuxiliaryModelCallEvent)
      expect([after.cancelled, after.error, after.stopData !== undefined]).toEqual([
        !readToTheEnd,
        undefined,
        readToTheEnd,
      ])
    })

    it('reports an auxiliary call that failed after its cancel signal fired as cancelled', async () => {
      const { host, events } = hostRecordingAuxiliaryEvents()
      const model = new MockMessageModel().addTurn(new Error('socket closed'))
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'steering', host)
      const controller = new AbortController()
      controller.abort()

      await expect(
        drain(new ModelProxy(model).streamAggregated([userMessage('go')], { cancelSignal: controller.signal }, context))
      ).rejects.toThrow('socket closed')

      const after = events.at(-1) as AfterAuxiliaryModelCallEvent
      expect([after.cancelled, after.error]).toEqual([true, undefined])
    })

    it.each([
      { name: "the agent's cancellation", error: new CancelledError() },
      { name: 'an aborted transport', error: new DOMException('aborted', 'AbortError') },
    ])('reports an auxiliary call ended by $name as cancelled', async ({ error }) => {
      const { host, events } = hostRecordingAuxiliaryEvents()
      const model = new MockMessageModel().addTurn(error)
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'steering', host)

      await expect(
        drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, context))
      ).rejects.toMatchObject({ cause: error })

      const after = events.at(-1) as AfterAuxiliaryModelCallEvent
      expect([after.cancelled, after.error]).toEqual([true, undefined])
    })

    it('hands After hooks a copy of the reply', async () => {
      const { host } = hostRecordingAuxiliaryEvents()
      host.addHook(AfterAuxiliaryModelCallEvent, (event) => {
        event.stopData!.message.content.push(new TextBlock('x'))
        event.usage!.inputTokens = 99
      })
      const usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7 }
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' }, { usage })
      const context = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'summarization', host)

      const { result } = await drain(new ModelProxy(model).streamAggregated([userMessage('go')], undefined, context))

      expect(result.message.content).toEqual([new TextBlock('done')])
      expect(result.metadata?.usage).toEqual(usage)
    })
  })
})
