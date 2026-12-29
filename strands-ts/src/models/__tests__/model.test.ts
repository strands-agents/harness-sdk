import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  Message,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  ReasoningBlock,
  GuardContentBlock,
  InjectedBlock,
  SummaryBlock,
  ServerToolBlock,
  CachePointBlock,
  type ContentBlock,
  type StopReason,
} from '../../types/messages.js'
import { CitationsBlock } from '../../types/citations.js'
import { TestModelProvider, collectGenerator } from '../../__fixtures__/model-test-helpers.js'
import { MaxTokensError, ModelError } from '../../errors.js'
import { limitCachePoints, Model, resolveCacheSections } from '../model.js'
import { ModelInfo } from '../model-info.js'
import type { BaseModelConfig, CacheConfig, StreamOptions } from '../model.js'
import { createEmptyUsage, isModelStreamEvent, type ModelStreamEvent, type Usage } from '../streaming.js'
import { DEFAULT_SUMMARIZE_INSTRUCTIONS, SUMMARIZE_GUARD } from '../summarize.js'
import { logger } from '../../logging/logger.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'

/**
 * Test model provider that throws an error from stream().
 */
class ErrorThrowingModelProvider extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { modelId: 'test-model' }
  private errorToThrow: Error

  constructor(errorToThrow: Error) {
    super()
    this.errorToThrow = errorToThrow
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig }
  }

  getConfig(): BaseModelConfig {
    return this.config
  }

  // eslint-disable-next-line require-yield
  async *stream(_messages: Message[], _options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
    throw this.errorToThrow
  }
}

describe('Model', () => {
  describe('streamAggregated', () => {
    describe('when streaming a simple text message', () => {
      it('yields original events plus aggregated content block and returns final message', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        // Verify all yielded items (events + aggregated content block + metadata)
        expect(items).toEqual([
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockStartEvent' },
          {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          },
          { type: 'modelContentBlockStopEvent' },
          { type: 'textBlock', text: 'Hello' },
          { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
          {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ])

        // Verify the returned result includes metadata
        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'textBlock', text: 'Hello' }],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        })
      })

      it('throws MaxTokenError when stopReason is MaxTokenError', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'maxTokens' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        await expect(async () => await collectGenerator(provider.streamAggregated(messages))).rejects.toThrow(
          /^Model reached maximum token limit\./
        )
      })
    })

    // Guards against https://github.com/strands-agents/harness-sdk/issues/5763 and
    // https://github.com/strands-agents/harness-sdk/issues/3189: a stream without a message start
    // still completes as an assistant message.
    describe('when the stream has no message start event', () => {
      it('completes a message with streamed text and tool use as the assistant', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Checking' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"location": "Paris"}' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'textBlock', text: 'Checking' },
              {
                type: 'toolUseBlock',
                toolUseId: 'tool1',
                name: 'get_weather',
                input: { location: 'Paris' },
              },
            ],
            trackingId: anyTrackingId,
          },
          stopReason: 'toolUse',
        })
      })

      it('returns an empty assistant message when the turn is empty', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          },
        })
      })
    })

    describe('when streaming multiple text blocks', () => {
      it('yields all blocks in order', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'First' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Second' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({ type: 'textBlock', text: 'First' })
        expect(items).toContainEqual({ type: 'textBlock', text: 'Second' })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'textBlock', text: 'First' },
              { type: 'textBlock', text: 'Second' },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          },
        })
      })
    })

    describe('when streaming tool use', () => {
      it('yields complete tool use block', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"location"' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: ': "Paris"}' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({
          type: 'toolUseBlock',
          toolUseId: 'tool1',
          name: 'get_weather',
          input: { location: 'Paris' },
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'toolUseBlock',
                toolUseId: 'tool1',
                name: 'get_weather',
                input: { location: 'Paris' },
              },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
            },
          },
          stopReason: 'toolUse',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          },
        })
      })

      it('yields complete tool use block with empty input', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_time' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({
          type: 'toolUseBlock',
          toolUseId: 'tool1',
          name: 'get_time',
          input: {},
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'toolUseBlock',
                toolUseId: 'tool1',
                name: 'get_time',
                input: {},
              },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
            },
          },
          stopReason: 'toolUse',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          },
        })
      })

      it('throws MaxTokenError when stopReason is MaxTokenError and toolUse is partial', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"location"' },
          }
          yield { type: 'modelMessageStopEvent', stopReason: 'maxTokens' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const error = await collectGenerator(provider.streamAggregated(messages)).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MaxTokensError)
        expect((error as MaxTokensError).partialMessage.content).toStrictEqual([])
      })

      it('throws MaxTokensError when contentBlockStop arrives with truncated tool input JSON and stopReason is maxTokens', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 't', name: 'tool', reasoningSignature: 'sig' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"field": "value"' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockStartEvent' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'after' } }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'maxTokens' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const error = await collectGenerator(provider.streamAggregated(messages)).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MaxTokensError)
        expect((error as MaxTokensError).partialMessage.content).toStrictEqual([
          new ToolUseBlock({ name: 'tool', toolUseId: 't', input: {}, reasoningSignature: 'sig' }),
          new TextBlock('after'),
        ])
      })

      it('surfaces SyntaxError as cause when tool input JSON is malformed and stopReason is not maxTokens', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 't', name: 'tool' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{invalid json' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        try {
          await collectGenerator(provider.streamAggregated(messages))
          expect.fail('Expected error to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(ModelError)
          expect(error).not.toBeInstanceOf(MaxTokensError)
          expect((error as ModelError).message).toBe('unable to parse tool input JSON')
          expect((error as ModelError).cause).toBeInstanceOf(SyntaxError)
        }
      })

      it('attaches SyntaxError as cause when stream ends without a stop event after malformed tool input', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 't', name: 'tool' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{invalid json' },
          }
          yield { type: 'modelContentBlockStopEvent' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        try {
          await collectGenerator(provider.streamAggregated(messages))
          expect.fail('Expected error to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(ModelError)
          expect(error).not.toBeInstanceOf(MaxTokensError)
          expect((error as ModelError).message).toBe('Stream ended without completing a message')
          expect((error as ModelError).cause).toBeInstanceOf(SyntaxError)
        }
      })

      it('resets tool-use state after malformed tool input so a following text block is preserved on maxTokens', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool-1', name: 'calculator' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"expr": ' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          // No block start, like Bedrock text blocks, so only the reset at block stop clears the tool state
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'after' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'maxTokens' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
        const yieldedBlocks: ContentBlock[] = []

        try {
          for await (const item of provider.streamAggregated(messages)) {
            if (!isModelStreamEvent(item)) {
              yieldedBlocks.push(item)
            }
          }
          expect.fail('Expected MaxTokensError to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(MaxTokensError)
          expect(yieldedBlocks).toEqual([new TextBlock('after')])
          expect((error as MaxTokensError).partialMessage.content).toEqual([
            new ToolUseBlock({ name: 'calculator', toolUseId: 'tool-1', input: {} }),
            new TextBlock('after'),
          ])
        }
      })

      it('resets tool-use state after malformed tool input and still surfaces parse error on endTurn', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool-1', name: 'calculator' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{invalid json' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'after' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
        const yieldedBlocks: ContentBlock[] = []

        try {
          for await (const item of provider.streamAggregated(messages)) {
            if (!isModelStreamEvent(item)) {
              yieldedBlocks.push(item)
            }
          }
          expect.fail('Expected ModelError to be thrown')
        } catch (error) {
          expect(yieldedBlocks).toEqual([new TextBlock('after')])
          expect(error).toBeInstanceOf(ModelError)
          expect(error).not.toBeInstanceOf(MaxTokensError)
          expect((error as ModelError).message).toBe('unable to parse tool input JSON')
          expect((error as ModelError).cause).toBeInstanceOf(SyntaxError)
        }
      })

      it('resets tool-use state after malformed tool input before a subsequent valid tool-use block', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: {
              type: 'toolUseStart',
              toolUseId: 'tool-1',
              name: 'calculator',
              reasoningSignature: 'sig-1',
            },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{invalid json' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool-2', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"city": "Paris"}' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'maxTokens' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
        const yieldedBlocks: ContentBlock[] = []
        const expectedToolUse = new ToolUseBlock({
          toolUseId: 'tool-2',
          name: 'get_weather',
          input: { city: 'Paris' },
        })

        try {
          for await (const item of provider.streamAggregated(messages)) {
            if (!isModelStreamEvent(item)) {
              yieldedBlocks.push(item)
            }
          }
          expect.fail('Expected MaxTokensError to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(MaxTokensError)
          expect(yieldedBlocks).toEqual([expectedToolUse])
          expect((error as MaxTokensError).partialMessage.content).toEqual([
            new ToolUseBlock({ name: 'calculator', toolUseId: 'tool-1', input: {}, reasoningSignature: 'sig-1' }),
            expectedToolUse,
          ])
          expect((yieldedBlocks[0] as ToolUseBlock).reasoningSignature).toBeUndefined()
        }
      })
    })

    describe('when tool input is missing only its closing brackets', () => {
      afterEach(() => {
        vi.restoreAllMocks()
      })

      const streamToolInput = (deltas: string[], stopReason: StopReason): TestModelProvider =>
        new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 't', name: 'lookup', reasoningSignature: 'sig' },
          }
          for (const input of deltas) {
            yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input } }
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason }
        })

      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      it.each([
        { name: 'a missing final brace', deltas: ['{', '"reference": "a-1.4"'], input: { reference: 'a-1.4' } },
        { name: 'a missing ]}', deltas: ['{"ids": [1, 2'], input: { ids: [1, 2] } },
        { name: 'two missing nested closers', deltas: ['{"a": {"b": 1'], input: { a: { b: 1 } } },
        {
          name: 'brackets and escaped quotes inside strings',
          deltas: ['{"text": "}]\\" {[", "n": 1'],
          input: { text: '}]" {[', n: 1 },
        },
      ])('repairs $name', async ({ deltas, input }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const provider = streamToolInput(deltas, 'toolUse')

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        const expected = new ToolUseBlock({ name: 'lookup', toolUseId: 't', input, reasoningSignature: 'sig' })
        expect(items.filter((item) => item instanceof ToolUseBlock)).toStrictEqual([expected])
        expect(result.message.content).toStrictEqual([expected])
        expect(result.stopReason).toBe('toolUse')
        expect(warnSpy).toHaveBeenCalledOnce()
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/^tool_name=<lookup>, tool_use_id=<t> \| /))
      })

      it.each([
        { name: 'invalid json', input: '{invalid json' },
        { name: 'a trailing comma', input: '{"a": 1,' },
        { name: 'a dangling key', input: '{"a":' },
        { name: 'an unterminated string', input: '{"a": "val' },
        { name: 'a stray closer', input: '{"a": 1}}' },
      ])('still throws for $name', async ({ input }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const provider = streamToolInput([input], 'toolUse')

        const error = await collectGenerator(provider.streamAggregated(messages)).catch((e: unknown) => e)

        expect(error).toBeInstanceOf(ModelError)
        expect((error as ModelError).message).toBe('unable to parse tool input JSON')
        expect((error as ModelError).cause).toBeInstanceOf(SyntaxError)
        expect(warnSpy).not.toHaveBeenCalled()
      })

      it('does not repair when the stop reason is maxTokens', async () => {
        const provider = streamToolInput(['{"field": "value"'], 'maxTokens')
        const yieldedBlocks: ContentBlock[] = []

        try {
          for await (const item of provider.streamAggregated(messages)) {
            if (!isModelStreamEvent(item)) yieldedBlocks.push(item)
          }
          expect.fail('Expected MaxTokensError to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(MaxTokensError)
          expect(yieldedBlocks).toStrictEqual([])
          expect((error as MaxTokensError).partialMessage.content).toStrictEqual([
            new ToolUseBlock({ name: 'lookup', toolUseId: 't', input: {}, reasoningSignature: 'sig' }),
          ])
        }
      })

      it('throws when a repaired tool use is accompanied by an unrepairable one', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          for (const [id, input] of [
            ['t1', '{"a": 1'],
            ['t2', '{invalid json'],
          ] as const) {
            yield {
              type: 'modelContentBlockStartEvent',
              start: { type: 'toolUseStart', toolUseId: id, name: 'lookup' },
            }
            yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input } }
            yield { type: 'modelContentBlockStopEvent' }
          }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
        })

        const error = await collectGenerator(provider.streamAggregated(messages)).catch((e: unknown) => e)

        expect(error).toBeInstanceOf(ModelError)
        expect((error as ModelError).message).toBe('unable to parse tool input JSON')
        expect((error as ModelError).cause).toBeInstanceOf(SyntaxError)
      })

      it('yields the repaired block before the message stop event', async () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const provider = streamToolInput(['{"a": 1'], 'toolUse')

        const { items } = await collectGenerator(provider.streamAggregated(messages))

        const order = items.map((item) => (item instanceof ToolUseBlock ? 'toolUse' : item.type))
        expect(order).toStrictEqual([
          'modelMessageStartEvent',
          'modelContentBlockStartEvent',
          'modelContentBlockDeltaEvent',
          'modelContentBlockStopEvent',
          'toolUse',
          'modelMessageStopEvent',
        ])
      })
    })

    describe('when streaming reasoning content', () => {
      it('yields complete reasoning block', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', text: 'Thinking about' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', text: ' the problem', signature: 'sig1' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({
          type: 'reasoningBlock',
          text: 'Thinking about the problem',
          signature: 'sig1',
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'reasoningBlock',
                text: 'Thinking about the problem',
                signature: 'sig1',
              },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          },
        })
      })

      it('yields redacted content reasoning block', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', redactedContent: new Uint8Array(0) },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({
          type: 'reasoningBlock',
          redactedContent: new Uint8Array(0),
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'reasoningBlock',
                redactedContent: new Uint8Array(0),
              },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        })
      })

      it('omits signature if not present', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', text: 'Thinking' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({
          type: 'reasoningBlock',
          text: 'Thinking',
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'reasoningBlock',
                text: 'Thinking',
              },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        })
      })
    })

    // Guards against https://github.com/strands-agents/harness-sdk/issues/5498: Bedrock can stream two signed
    // reasoning blocks under one content block index without a stop between them.
    describe('when signed reasoning blocks share a content block index', () => {
      type ReasoningDelta = {
        type: 'reasoningContentDelta'
        text?: string
        signature?: string
        redactedContent?: Uint8Array
      }
      const userMessages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      it.each([
        { name: 'with a stop between them', separateStops: true },
        { name: 'under one index', separateStops: false },
      ])('keeps each block and its signature distinct $name', async ({ separateStops }) => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'first' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', signature: 'SIG1' } }
          if (separateStops) yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'second' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', signature: 'SIG2' } }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { result } = await collectGenerator(provider.streamAggregated(userMessages))

        expect(result.message.content).toEqual([
          new ReasoningBlock({ text: 'first', signature: 'SIG1' }),
          new ReasoningBlock({ text: 'second', signature: 'SIG2' }),
        ])
      })

      it.each<{ name: string; deltas: ReasoningDelta[]; expected: ReasoningBlock[] }>([
        {
          name: 'redacted content after a signature',
          deltas: [
            { type: 'reasoningContentDelta', text: 'first' },
            { type: 'reasoningContentDelta', signature: 'SIG1' },
            { type: 'reasoningContentDelta', redactedContent: new Uint8Array([1, 2]) },
          ],
          expected: [
            new ReasoningBlock({ text: 'first', signature: 'SIG1' }),
            new ReasoningBlock({ redactedContent: new Uint8Array([1, 2]) }),
          ],
        },
        {
          name: 'text after a signature-only block',
          deltas: [
            { type: 'reasoningContentDelta', signature: 'SIG1' },
            { type: 'reasoningContentDelta', text: 'second' },
          ],
          expected: [new ReasoningBlock({ signature: 'SIG1' }), new ReasoningBlock({ text: 'second' })],
        },
        {
          name: 'more text after a delta that carries text and signature',
          deltas: [
            { type: 'reasoningContentDelta', text: 'Thinking about', signature: 'sig1' },
            { type: 'reasoningContentDelta', text: ' the problem' },
          ],
          expected: [
            new ReasoningBlock({ text: 'Thinking about', signature: 'sig1' }),
            new ReasoningBlock({ text: ' the problem' }),
          ],
        },
        {
          name: 'deltas that carry text and signature together',
          deltas: [
            { type: 'reasoningContentDelta', text: 'first', signature: 'SIG1' },
            { type: 'reasoningContentDelta', text: 'second', signature: 'SIG2' },
          ],
          expected: [
            new ReasoningBlock({ text: 'first', signature: 'SIG1' }),
            new ReasoningBlock({ text: 'second', signature: 'SIG2' }),
          ],
        },
      ])('starts a new block on $name and passes every delta through', async ({ deltas, expected }) => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          for (const delta of deltas) yield { type: 'modelContentBlockDeltaEvent', delta }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { items, result } = await collectGenerator(provider.streamAggregated(userMessages))

        expect(result.message.content).toEqual(expected)
        const streamedDeltas = items.flatMap((item) =>
          item.type === 'modelContentBlockDeltaEvent' ? [item.delta] : []
        )
        expect(streamedDeltas).toEqual(deltas)
      })

      it('yields the finished block before the delta that starts the next one', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'first' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', signature: 'SIG1' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'second' } }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { items } = await collectGenerator(provider.streamAggregated(userMessages))

        const firstBlockIndex = items.findIndex((item) => item.type === 'reasoningBlock')
        const secondDeltaIndex = items.findIndex(
          (item) =>
            item.type === 'modelContentBlockDeltaEvent' &&
            item.delta.type === 'reasoningContentDelta' &&
            item.delta.text === 'second'
        )
        expect(items[firstBlockIndex]).toEqual(new ReasoningBlock({ text: 'first', signature: 'SIG1' }))
        expect(firstBlockIndex).toBe(secondDeltaIndex - 1)
      })

      it('leaves a pending tool use intact', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', name: 'test', toolUseId: 'tool-1' },
          }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{"value":' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'first' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', signature: 'SIG1' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: 'second' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '1}' } }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
        })

        const { result } = await collectGenerator(provider.streamAggregated(userMessages))

        // Trailing reasoning under a pending tool use is dropped; see #6856
        expect(result.message.content).toEqual([
          new ReasoningBlock({ text: 'first', signature: 'SIG1' }),
          new ToolUseBlock({ name: 'test', toolUseId: 'tool-1', input: { value: 1 } }),
        ])
      })
    })

    describe('when streaming mixed content blocks', () => {
      it('yields all blocks in correct order', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"city": "Paris"}' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', text: 'Reasoning', signature: 'sig1' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({ type: 'textBlock', text: 'Hello' })
        expect(items).toContainEqual({
          type: 'toolUseBlock',
          toolUseId: 'tool1',
          name: 'get_weather',
          input: { city: 'Paris' },
        })
        expect(items).toContainEqual({ type: 'reasoningBlock', text: 'Reasoning', signature: 'sig1' })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
        })

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'textBlock', text: 'Hello' },
              { type: 'toolUseBlock', toolUseId: 'tool1', name: 'get_weather', input: { city: 'Paris' } },
              { type: 'reasoningBlock', text: 'Reasoning', signature: 'sig1' },
            ],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
          },
        })
      })
    })

    describe('when a citations delta grounds already-streamed text', () => {
      const citation = {
        location: { type: 'web' as const, url: 'https://a.com' },
        source: 'https://a.com',
        sourceContent: [],
        title: 'A',
      }

      it('falls back to the accumulated text when the delta carries no content', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Hello' } }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'citationsDelta', citations: [citation], content: [] },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { result } = await collectGenerator(
          provider.streamAggregated([new Message({ role: 'user', content: [new TextBlock('Hi')] })])
        )

        expect(result.message.content).toEqual([
          new CitationsBlock({ citations: [citation], content: [{ text: 'Hello' }] }),
        ])
      })

      it('keeps the delta content when it carries some', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Hello' } }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'citationsDelta', citations: [citation], content: [{ text: 'cited' }] },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { result } = await collectGenerator(
          provider.streamAggregated([new Message({ role: 'user', content: [new TextBlock('Hi')] })])
        )

        expect(result.message.content).toEqual([
          new CitationsBlock({ citations: [citation], content: [{ text: 'cited' }] }),
        ])
      })
    })

    it('aggregates a server tool delta into a ServerToolBlock, and keeps the provider data of a tool use', async () => {
      const providerData = {
        provider: 'openai_responses',
        modelId: 'gpt-5.4',
        data: { type: 'tool_search_output', tools: [] },
      }
      const callData = { provider: 'openai_responses', modelId: 'gpt-5.4', data: { namespace: 'get_weather' } }
      const provider = new TestModelProvider(async function* () {
        yield { type: 'modelMessageStartEvent', role: 'assistant' }
        yield { type: 'modelContentBlockStartEvent' }
        yield {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'serverToolDelta', loadedTools: ['get_weather'], providerData },
        }
        yield { type: 'modelContentBlockStopEvent' }
        yield {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: 'get_weather', toolUseId: 'call_1', providerData: callData },
        }
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{}' } }
        yield { type: 'modelContentBlockStopEvent' }
        yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
      })

      const { result } = await collectGenerator(
        provider.streamAggregated([new Message({ role: 'user', content: [new TextBlock('Hi')] })])
      )

      expect(result.message.content).toEqual([
        new ServerToolBlock({ loadedTools: ['get_weather'], providerData }),
        new ToolUseBlock({ name: 'get_weather', toolUseId: 'call_1', input: {}, providerData: callData }),
      ])
    })

    describe('when content blocks have no start events', () => {
      it('keeps text and citations scoped to each completed block', async () => {
        const citation = {
          location: { type: 'documentChunk' as const, documentIndex: 0, start: 0, end: 1 },
          source: '',
          sourceContent: [{ text: 'Project Atlas automates invoice processing.' }],
          title: 'doc1',
        }
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }

          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'From the document: ' } }
          yield { type: 'modelContentBlockStopEvent' }

          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'citationsDelta', citations: [citation], content: [] },
          }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Atlas ' } }
          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'automates invoices.' } }
          yield { type: 'modelContentBlockStopEvent' }

          yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: ' That is the summary.' } }
          yield { type: 'modelContentBlockStopEvent' }

          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const { items, result } = await collectGenerator(
          provider.streamAggregated([new Message({ role: 'user', content: [new TextBlock('What is Atlas?')] })])
        )

        const expectedContent = [
          new TextBlock('From the document: '),
          new CitationsBlock({ citations: [citation], content: [{ text: 'Atlas automates invoices.' }] }),
          new TextBlock(' That is the summary.'),
        ]
        expect(items.filter((item) => !isModelStreamEvent(item))).toEqual(expectedContent)
        expect(result.message.content).toEqual(expectedContent)
      })
    })

    describe('when a content block emits no text deltas alongside reasoning and tool use', () => {
      it('drops the resulting empty TextBlock from the aggregated message but still yields it', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'reasoningContentDelta', text: 'Thinking', signature: 'sig1' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelContentBlockStartEvent' }
          yield { type: 'modelContentBlockStopEvent' }
          yield {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', toolUseId: 'tool1', name: 'get_weather' },
          }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: '{"city": "Paris"}' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        expect(items).toContainEqual({ type: 'textBlock', text: '' })
        expect(result.message.content).toEqual([
          { type: 'reasoningBlock', text: 'Thinking', signature: 'sig1' },
          { type: 'toolUseBlock', toolUseId: 'tool1', name: 'get_weather', input: { city: 'Paris' } },
        ])
      })
    })

    describe('when multiple metadata events are emitted', () => {
      it('yields all metadata events but keeps only the last one in return value', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            metrics: { latencyMs: 100 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        // Both metadata events should be yielded
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        })
        expect(items).toContainEqual({
          type: 'modelMetadataEvent',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          metrics: { latencyMs: 100 },
        })

        // Only the last metadata should be in return value
        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'textBlock', text: 'Hello' }],
            trackingId: anyTrackingId,
            metadata: {
              usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
              metrics: { latencyMs: 100 },
            },
          },
          stopReason: 'endTurn',
          metadata: {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            metrics: { latencyMs: 100 },
          },
        })
      })
    })

    describe('when no metadata events are emitted', () => {
      it('returns result with undefined metadata', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { items, result } = await collectGenerator(provider.streamAggregated(messages))

        // No metadata event should be in yielded items
        expect(items.filter((item) => item.type === 'modelMetadataEvent')).toHaveLength(0)

        // Metadata should be undefined in return value
        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'textBlock', text: 'Hello' }],
            trackingId: anyTrackingId,
          },
          stopReason: 'endTurn',
          metadata: undefined,
        })
      })
    })

    describe('when stream() throws an error', () => {
      it('wraps non-ModelError errors in ModelError with original as cause', async () => {
        const originalError = new Error('API connection failed')
        const provider = new ErrorThrowingModelProvider(originalError)

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        try {
          await collectGenerator(provider.streamAggregated(messages))
          expect.fail('Expected error to be thrown')
        } catch (error) {
          expect(error).toBeInstanceOf(ModelError)
          expect((error as ModelError).message).toBe('API connection failed')
          expect((error as ModelError).cause).toBe(originalError)
        }
      })
    })

    describe('when receiving redact content events', () => {
      it('returns redaction.userMessage when inputRedaction is present', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'guardrailIntervened' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
          yield {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Sensitive content')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        // Verify redaction.userMessage is returned for agent to handle
        expect(result.redaction?.userMessage).toBe('[User input redacted.]')

        // Messages array should NOT be modified (agent handles this)
        expect(messages[0]!.content).toEqual([{ type: 'textBlock', text: 'Sensitive content' }])
      })

      it('redacts assistant message directly when outputRedaction is present', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Harmful content' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'guardrailIntervened' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
          yield {
            type: 'modelRedactionEvent',
            outputRedaction: { replaceContent: '[Assistant output redacted.]' },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Tell me something')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        // Assistant message is redacted directly by the model
        expect(result.message.role).toBe('assistant')
        expect(result.message.content).toEqual([{ type: 'textBlock', text: '[Assistant output redacted.]' }])

        // No redaction.userMessage since assistant redaction is handled directly
        expect(result.redaction?.userMessage).toBeUndefined()
      })

      it('returns redactionMessage and redacts assistant when both are present', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Response' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'guardrailIntervened' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
          yield {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          }
          yield {
            type: 'modelRedactionEvent',
            outputRedaction: { replaceContent: '[Assistant output redacted.]' },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Input')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        // Verify redaction.userMessage is returned for agent to handle user redaction
        expect(result.redaction?.userMessage).toBe('[User input redacted.]')

        // Assistant message is redacted directly
        expect(result.message.role).toBe('assistant')
        expect(result.message.content).toEqual([{ type: 'textBlock', text: '[Assistant output redacted.]' }])
      })

      it('does not include redaction when no redact events are received', async () => {
        const provider = new TestModelProvider(async function* () {
          yield { type: 'modelMessageStartEvent', role: 'assistant' }
          yield { type: 'modelContentBlockStartEvent' }
          yield {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: 'Hello' },
          }
          yield { type: 'modelContentBlockStopEvent' }
          yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
          yield {
            type: 'modelMetadataEvent',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }
        })

        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        // Verify redaction.userMessage is undefined
        expect(result.redaction?.userMessage).toBeUndefined()
      })
    })
  })
})

describe('Model.modelId', () => {
  it('returns modelId from model config', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ modelId: 'my-model' })

    expect(provider.modelId).toBe('my-model')
  })
})

/** Replies with `reply` texts and `stopReason`, recording each stream call. */
class RecordingModel extends TestModelProvider {
  readonly calls: { messages: Message[]; options: StreamOptions | undefined }[] = []

  constructor(
    private readonly _reply: string[] = ['the summary'],
    private readonly _stopReason: StopReason = 'endTurn',
    private readonly _error?: Error,
    private readonly _usage?: Usage
  ) {
    super()
  }

  override async *stream(messages: Message[], options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
    this.calls.push({ messages, options })
    if (this._error) throw this._error
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    for (const text of this._reply) {
      yield { type: 'modelContentBlockStartEvent' }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } }
      yield { type: 'modelContentBlockStopEvent' }
    }
    if (this._usage) yield { type: 'modelMetadataEvent', usage: this._usage }
    yield { type: 'modelMessageStopEvent', stopReason: this._stopReason }
  }
}

/** Answers with a tool call for the first `_toolCallingAttempts` streams and with text after that. */
class ToolCallingModel extends RecordingModel {
  private _attempt = 0

  constructor(
    private readonly _toolCallingAttempts = 1,
    private readonly _retryError?: Error
  ) {
    super()
  }

  override async *stream(messages: Message[], options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
    this.calls.push({ messages, options })
    this._attempt += 1
    if (this._attempt > 1 && this._retryError) throw this._retryError
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    if (this._attempt <= this._toolCallingAttempts) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', toolUseId: 't1', name: 'lookup' } }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{"q": "x"}' } }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
      yield { type: 'modelMetadataEvent', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }
    } else {
      yield { type: 'modelContentBlockStartEvent' }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'the summary' } }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
      yield { type: 'modelMetadataEvent', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } }
    }
  }
}

describe('summarize', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const history = (): Message[] => [
    new Message({ role: 'user', content: [new TextBlock('task')] }),
    new Message({
      role: 'assistant',
      content: [new ToolUseBlock({ toolUseId: 't1', name: 'lookup', input: { q: 'x' } })],
    }),
    new Message({
      role: 'user',
      content: [new ToolResultBlock({ toolUseId: 't1', status: 'success', content: [new TextBlock('42')] })],
    }),
  ]
  const hi = (): Message[] => [new Message({ role: 'user', content: [new TextBlock('hi')] })]
  const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const turns = (messages: Message[]): { role: string; content: unknown[] }[] =>
    messages.map(({ role, content }) => ({ role, content }))

  it('replays the request with the instructions closing it', async () => {
    const model = new RecordingModel(['first', 'second'])
    const messages = history()
    const toolSpecs = [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object' as const } }]
    const systemPrompt = [new TextBlock('live prompt'), new CachePointBlock({ cacheType: 'default' })]

    const result = await model.summarize(messages, { toolSpecs, systemPrompt, instructions: 'Summarize briefly.' })

    expect(result).toEqual({ content: [new SummaryBlock({ text: 'first\nsecond' })], usage: zeroUsage })
    expect(model.calls).toHaveLength(1)
    const call = model.calls[0]!
    expect(turns(call.messages)).toEqual(
      turns([
        ...history().slice(0, 2),
        new Message({
          role: 'user',
          content: [...history()[2]!.content, new TextBlock(`${SUMMARIZE_GUARD}\n\nSummarize briefly.`)],
        }),
      ])
    )
    expect(call.options).toEqual({ toolSpecs, systemPrompt })
    expect(turns(messages)).toEqual(turns(history()))
  })

  it('sends the agent metadata', async () => {
    const model = new RecordingModel()
    const agentMetadata = { sessionId: 'session' }

    await model.summarize(history().slice(0, 2), { agentMetadata })

    expect(model.calls).toHaveLength(1)
    expect(turns(model.calls[0]!.messages)).toEqual(
      turns([
        ...history().slice(0, 2),
        new Message({
          role: 'user',
          content: [new TextBlock(`${SUMMARIZE_GUARD}\n\n${DEFAULT_SUMMARIZE_INSTRUCTIONS}`)],
        }),
      ])
    )
    expect(model.calls[0]!.options).toEqual({ agentMetadata })
  })

  it('adds a user turn after an assistant turn', async () => {
    const model = new RecordingModel()

    await model.summarize(history().slice(0, 2), { instructions: 'Summarize briefly.' })

    expect(turns(model.calls[0]!.messages)).toEqual(
      turns([
        ...history().slice(0, 2),
        new Message({ role: 'user', content: [new TextBlock(`${SUMMARIZE_GUARD}\n\nSummarize briefly.`)] }),
      ])
    )
  })

  it.each([{ instructions: undefined }, { instructions: '' }])(
    'sends no system prompt and the default instructions for instructions=$instructions',
    async ({ instructions }) => {
      const model = new RecordingModel()

      await model.summarize(hi(), { ...(instructions !== undefined && { instructions }) })

      expect(model.calls[0]!.options?.systemPrompt).toBeUndefined()
      expect(model.calls[0]!.messages.at(-1)!.content.at(-1)).toEqual(
        new TextBlock(`${SUMMARIZE_GUARD}\n\n${DEFAULT_SUMMARIZE_INSTRUCTIONS}`)
      )
    }
  )

  it.each<StopReason>(['toolUse', 'guardrailIntervened', 'contentFiltered'])(
    'returns an empty summary for an unfinished reply: %s',
    async (stopReason) => {
      const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 }
      const model = new RecordingModel(['canned'], stopReason, undefined, usage)
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const result = await model.summarize(hi())

      expect(result).toEqual({ content: [], usage })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`stop_reason=<${stopReason}> | summary reply did not finish`)
      )
    }
  )

  describe('when the reply calls a tool', () => {
    const toolSpecs = [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object' as const } }]

    it('asks again without the tool specs and never runs the tool', async () => {
      const model = new ToolCallingModel()
      vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const result = await model.summarize(history(), { toolSpecs })

      expect(result).toEqual({
        content: [new SummaryBlock({ text: 'the summary' })],
        usage: { inputTokens: 22, outputTokens: 5, totalTokens: 27 },
      })
      expect(model.calls).toHaveLength(2)
      expect(model.calls[0]!.options?.toolSpecs).toEqual(toolSpecs)
      expect(model.calls[1]!.options?.toolSpecs).toBeUndefined()
    })

    it('drops the deferred tools from the retry', async () => {
      const model = new ToolCallingModel()
      const deferredTools = new Set(['lookup'])
      vi.spyOn(logger, 'warn').mockImplementation(() => {})

      await model.summarize(history(), { toolSpecs, deferredTools })

      expect(model.calls[0]!.options?.deferredTools).toBe(deferredTools)
      expect(model.calls[1]!.options?.deferredTools).toBeUndefined()
    })

    it('keeps the first reply when the retry fails', async () => {
      const model = new ToolCallingModel(1, new Error('provider is down'))
      vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const result = await model.summarize(history(), { toolSpecs })

      expect(result).toEqual({ content: [], usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } })
      expect(model.calls).toHaveLength(2)
      expect(model.calls[0]!.options?.toolSpecs).toEqual(toolSpecs)
      expect(model.calls[1]!.options?.toolSpecs).toBeUndefined()
    })

    it('returns an empty summary when the retry calls a tool too', async () => {
      const model = new ToolCallingModel(2)
      vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const result = await model.summarize(history(), { toolSpecs })

      expect(result).toEqual({ content: [], usage: { inputTokens: 20, outputTokens: 2, totalTokens: 22 } })
      expect(model.calls).toHaveLength(2)
      expect(model.calls[1]!.options?.toolSpecs).toBeUndefined()
    })
  })

  it('returns an empty summary when cancelled mid-stream', async () => {
    const controller = new AbortController()
    const model = new TestModelProvider(async function* () {
      yield { type: 'modelMessageStartEvent', role: 'assistant' }
      yield { type: 'modelContentBlockStartEvent' }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'partial' } }
      controller.abort()
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
    })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    const result = await model.summarize(hi(), { cancelSignal: controller.signal })

    expect(result).toEqual({ content: [], usage: zeroUsage })
  })

  it('sends no request when cancelled before the call', async () => {
    const controller = new AbortController()
    controller.abort()
    const model = new TestModelProvider()
    const stream = vi.spyOn(model, 'stream')

    const result = await model.summarize(hi(), { cancelSignal: controller.signal })

    expect(result).toEqual({ content: [], usage: createEmptyUsage() })
    expect(stream).not.toHaveBeenCalled()
  })

  it('returns an empty summary when the stream throws after a cancel', async () => {
    const controller = new AbortController()
    const model = new TestModelProvider(async function* () {
      yield { type: 'modelMessageStartEvent', role: 'assistant' }
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    const result = await model.summarize(hi(), { cancelSignal: controller.signal })

    expect(result).toEqual({ content: [], usage: zeroUsage })
  })

  it.each<StopReason>(['maxTokens', 'stopSequence'])(
    'keeps a reply that stopped at a limit: %s',
    async (stopReason) => {
      const model = new RecordingModel(['partial'], stopReason)

      const result = await model.summarize(hi())

      expect(result).toEqual({ content: [new SummaryBlock({ text: 'partial' })], usage: zeroUsage })
    }
  )

  it('returns an empty summary when the reply holds no text', async () => {
    const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 }
    const model = new RecordingModel(['  '], 'endTurn', undefined, usage)

    const result = await model.summarize(hi())

    expect(result).toEqual({ content: [], usage })
  })

  it('returns its usage', async () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
    const model = new RecordingModel(['the summary'], 'endTurn', undefined, usage)

    const result = await model.summarize(hi())

    expect(result).toEqual({ content: [new SummaryBlock({ text: 'the summary' })], usage })
  })

  it('forwards the cancel signal', async () => {
    const model = new RecordingModel()
    const cancelSignal = new AbortController().signal

    await model.summarize(hi(), { cancelSignal })

    expect(model.calls[0]!.options?.cancelSignal).toBe(cancelSignal)
  })

  it('propagates stream errors', async () => {
    const model = new RecordingModel(['the summary'], 'endTurn', new Error('images unsupported'))

    await expect(model.summarize(hi())).rejects.toThrow('images unsupported')
    expect(model.calls).toHaveLength(1)
  })
})

describe('countTokens', () => {
  it('counts summary text like a text block', async () => {
    const provider = new TestModelProvider()
    const text = 'x'.repeat(400)

    const summary = await provider.countTokens([
      new Message({ role: 'assistant', content: [new SummaryBlock({ text })] }),
    ])

    expect(summary).toBe(
      await provider.countTokens([new Message({ role: 'assistant', content: [new TextBlock(text)] })])
    )
  })

  it('estimates text block tokens using chars/4 heuristic', async () => {
    const provider = new TestModelProvider()
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hello world')] })]

    const result = await provider.countTokens(messages)

    expect(result).toBe(3)
  })

  it('estimates toolUse block tokens (name + JSON input)', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'assistant',
        content: [new ToolUseBlock({ name: 'get_weather', toolUseId: 'id1', input: { city: 'Seattle' } })],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(3 + 9)
  })

  it('estimates toolResult block tokens (text items only)', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId: 'id1',
            status: 'success',
            content: [new TextBlock('72°F and sunny')],
          }),
        ],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(Math.ceil('72°F and sunny'.length / 4))
  })

  it('estimates reasoning block tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'assistant',
        content: [new ReasoningBlock({ text: 'Let me think about this step by step' })],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(Math.ceil('Let me think about this step by step'.length / 4))
  })

  it('estimates guardContent block tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'user',
        content: [
          new GuardContentBlock({
            text: { qualifiers: ['query'], text: 'Is this safe?' },
          }),
        ],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(Math.ceil('Is this safe?'.length / 4))
  })

  it('estimates citations block tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'assistant',
        content: [
          new CitationsBlock({
            citations: [],
            content: [{ text: 'cited text here' }],
          }),
        ],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(Math.ceil('cited text here'.length / 4))
  })

  it('estimates injected block tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({ role: 'user', content: [new InjectedBlock({ text: 'cwd: /repo, date: today', source: 'test' })] }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(Math.ceil('cwd: /repo, date: today'.length / 4))
  })

  it('counts only the injected blocks of the latest user message', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({ role: 'user', content: [new InjectedBlock({ text: 'x'.repeat(400), source: 'test' })] }),
      new Message({ role: 'assistant', content: [new TextBlock('ok')] }),
      new Message({ role: 'user', content: [new InjectedBlock({ text: 'cwd: /repo', source: 'test' })] }),
    ]
    const result = await provider.countTokens(messages)
    expect(result).toBe(Math.ceil('ok'.length / 4) + Math.ceil('cwd: /repo'.length / 4))
  })

  it('estimates string system prompt tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

    const result = await provider.countTokens(messages, {
      systemPrompt: 'You are a helpful assistant',
    })

    expect(result).toBe(Math.ceil('You are a helpful assistant'.length / 4) + Math.ceil('Hi'.length / 4))
  })

  it('estimates array system prompt tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

    const result = await provider.countTokens(messages, {
      systemPrompt: [new TextBlock('System instructions')],
    })

    expect(result).toBe(Math.ceil('System instructions'.length / 4) + Math.ceil('Hi'.length / 4))
  })

  it('estimates tool spec tokens', async () => {
    const provider = new TestModelProvider()
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
    const toolSpecs = [{ name: 'get_weather', description: 'Get weather for a city' }]

    const result = await provider.countTokens(messages, { toolSpecs })

    const specJson = JSON.stringify(toolSpecs[0])
    expect(result).toBe(Math.ceil('Hi'.length / 4) + Math.ceil(specJson.length / 2))
  })

  it('returns 0 for empty messages', async () => {
    const provider = new TestModelProvider()

    const result = await provider.countTokens([])

    expect(result).toBe(0)
  })

  it('skips reasoning blocks without text', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({
        role: 'assistant',
        content: [new ReasoningBlock({ signature: 'sig123' })],
      }),
    ]

    const result = await provider.countTokens(messages)

    expect(result).toBe(0)
  })

  it('estimates guardContent in array system prompt', async () => {
    const provider = new TestModelProvider()
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

    const result = await provider.countTokens(messages, {
      systemPrompt: [new GuardContentBlock({ text: { qualifiers: ['query'], text: 'Guard text here' } })],
    })

    expect(result).toBe(Math.ceil('Guard text here'.length / 4) + Math.ceil('Hi'.length / 4))
  })

  it('accumulates tokens across multiple messages with mixed content', async () => {
    const provider = new TestModelProvider()
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('What is the weather?')] }),
      new Message({
        role: 'assistant',
        content: [new ToolUseBlock({ name: 'get_weather', toolUseId: 'id1', input: { city: 'Seattle' } })],
      }),
      new Message({
        role: 'user',
        content: [new ToolResultBlock({ toolUseId: 'id1', status: 'success', content: [new TextBlock('72F')] })],
      }),
    ]

    const result = await provider.countTokens(messages, { systemPrompt: 'You are helpful' })

    const expected =
      Math.ceil('You are helpful'.length / 4) +
      Math.ceil('What is the weather?'.length / 4) +
      Math.ceil('get_weather'.length / 4) +
      Math.ceil(JSON.stringify({ city: 'Seattle' }).length / 2) +
      Math.ceil('72F'.length / 4)
    expect(result).toBe(expected)
  })
})

describe('info', () => {
  it('knows only that temporary messages are off and deferred tools go as stubs for a provider with no model id, and unknown stateful reads as false', () => {
    const provider = new TestModelProvider()
    expect(provider.modelInfo).toEqual({
      capabilities: { temporaryMessages: false, deferredToolLoading: 'stubs' },
    })
    expect(provider.stateful).toBe(false)
  })

  it.each([
    ['a model whose own API defers natively', 'us.anthropic.claude-sonnet-4-6', 'stubs'],
    ['a model the shared data does not list', 'some-gateway-model', 'stubs'],
    ['a model the shared data says can not take stubs', 'us.amazon.nova-pro-v1:0', 'unsupported'],
  ])('reports deferred tool loading for %s', (_name, modelId, expected) => {
    const provider = new TestModelProvider()
    provider.updateConfig({ modelId })
    expect(provider.modelInfo.capabilities?.deferredToolLoading).toBe(expected)
  })

  it('resolves facts from the shared model info for any provider by modelId', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ modelId: 'us.anthropic.claude-sonnet-4-6' })

    expect(provider.modelInfo.limits?.contextWindow).toBe(1_000_000)
    expect(provider.modelInfo.capabilities?.promptCaching).toBe('cachePoints')
  })

  it('leaves temporary messages off for a model the shared data says takes them', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ modelId: 'vertex.claude-opus-5-5' })
    expect(provider.modelInfo.capabilities?.temporaryMessages).toBe(false)
  })

  it('lets a provider put its facts over the shared model info, with the user override over both', () => {
    class GatewayProvider extends TestModelProvider {
      override get modelInfo(): ModelInfo {
        return ModelInfo.merge(
          super.modelInfo,
          { capabilities: { promptCaching: 'unsupported' } },
          this.getConfig().modelInfo
        )
      }
    }
    const provider = new GatewayProvider()
    provider.updateConfig({ modelId: 'claude-sonnet-4-6', contextWindowLimit: 8_000 })
    expect(provider.modelInfo.capabilities?.promptCaching).toBe('unsupported') // shared file says cachePoints
    expect(provider.modelInfo.limits?.contextWindow).toBe(8_000)
    expect(Object.isFrozen(provider.modelInfo)).toBe(true)

    provider.updateConfig({ modelInfo: { capabilities: { promptCaching: 'cachePoints' } } })
    expect(provider.modelInfo.capabilities?.promptCaching).toBe('cachePoints')
  })

  it('lets the info override set stateful, and the stateful getter reads it', () => {
    const provider = new TestModelProvider()
    expect(provider.stateful).toBe(false)

    provider.updateConfig({ modelInfo: { capabilities: { stateful: true } } })

    expect(provider.modelInfo.capabilities?.stateful).toBe(true)
    expect(provider.stateful).toBe(true)
  })

  it('lets the info override win over contextWindowLimit', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ contextWindowLimit: 50_000, modelInfo: { limits: { contextWindow: 10_000 } } })

    expect(provider.modelInfo.limits?.contextWindow).toBe(10_000)
  })

  it('takes the context window from the config', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ contextWindowLimit: 50_000 })

    expect(provider.modelInfo.limits?.contextWindow).toBe(50_000)
  })

  it('reads stateful from what a provider puts in the record', () => {
    class StatefulProvider extends TestModelProvider {
      override get modelInfo(): ModelInfo {
        return ModelInfo.merge(super.modelInfo, { capabilities: { stateful: true } }, this.getConfig().modelInfo)
      }
    }
    const provider = new StatefulProvider()
    expect(provider.stateful).toBe(true)

    provider.updateConfig({ modelInfo: { capabilities: { stateful: false } } })
    expect(provider.stateful).toBe(false)
  })

  it('reflects config changes on the next read', () => {
    const provider = new TestModelProvider()
    expect(provider.modelInfo.limits?.contextWindow).toBeUndefined()

    provider.updateConfig({ contextWindowLimit: 4_096 })

    expect(provider.modelInfo.limits?.contextWindow).toBe(4_096)
  })
})

describe('estimateUtilization', () => {
  it('uses the context window from info, including an info override', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ modelInfo: { limits: { contextWindow: 10_000 } } })

    expect(provider.estimateUtilization(5_000)).toBe(0.5)
  })

  it('returns ratio of inputTokens to contextWindowLimit', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ contextWindowLimit: 100_000 })

    expect(provider.estimateUtilization(50_000)).toBe(0.5)
  })

  it('uses DEFAULT_CONTEXT_WINDOW_LIMIT when contextWindowLimit is not set', () => {
    const provider = new TestModelProvider()

    expect(provider.estimateUtilization(100_000)).toBe(100_000 / 200_000)
  })

  it('returns value above 1.0 when tokens exceed limit', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ contextWindowLimit: 1000 })

    expect(provider.estimateUtilization(1500)).toBeGreaterThan(1.0)
  })

  it('returns 0 for zero tokens', () => {
    const provider = new TestModelProvider()
    provider.updateConfig({ contextWindowLimit: 100_000 })

    expect(provider.estimateUtilization(0)).toBe(0)
  })
})

describe('resolveCacheSections', () => {
  /** Each enabled section's TTL in checkpoint order, `null` for the provider default and `false` when disabled. */
  const ttls = (cacheConfig: CacheConfig): (string | null | false)[] => {
    const sections = resolveCacheSections(cacheConfig)
    return [sections.toolsTTL, sections.systemPromptTTL, sections.messagesTTL].map((section) =>
      section.enabled ? (section.ttl ?? null) : false
    )
  }

  it.each<[string, CacheConfig, (string | null | false)[]]>([
    ['the provider default everywhere', {}, [null, null, null]],
    ['one shared ttl', { ttl: '1h' }, ['1h', '1h', '1h']],
    ['a shorter later section', { ttl: '1h', messagesTTL: '5m' }, ['1h', '1h', '5m']],
    ['an earlier default raised to a longer messagesTTL', { messagesTTL: '1h' }, ['1h', '1h', '1h']],
    [
      'an earlier shared ttl raised to a longer systemPromptTTL',
      { ttl: '5m', systemPromptTTL: '1h' },
      ['1h', '1h', '5m'],
    ],
    ['a later shared ttl lowered to a shorter toolsTTL', { ttl: '1h', toolsTTL: '5m' }, ['5m', '5m', '5m']],
    ['a section between two set ttls', { toolsTTL: '1h', messagesTTL: '5m' }, ['1h', null, '5m']],
    ['a disabled section left out of the order', { toolsTTL: false, messagesTTL: '1h' }, [false, '1h', '1h']],
    ['an empty section ttl treated as unset', { ttl: '1h', toolsTTL: '' }, ['1h', '1h', '1h']],
    ['an unknown ttl left as written', { ttl: '2h', messagesTTL: '1h' }, ['2h', '2h', '1h']],
  ])('resolves %s', (_label, cacheConfig, expected) => {
    expect(ttls(cacheConfig)).toStrictEqual(expected)
  })

  it.each<[CacheConfig, string]>([
    [{ toolsTTL: '5m', messagesTTL: '1h' }, 'cacheConfig.toolsTTL=<5m> is shorter than cacheConfig.messagesTTL=<1h>'],
    [
      { ttl: '1h', systemPromptTTL: '5m', messagesTTL: '1h' },
      'cacheConfig.systemPromptTTL=<5m> is shorter than cacheConfig.messagesTTL=<1h>',
    ],
  ])('rejects %j', (cacheConfig, error) => {
    expect(() => resolveCacheSections(cacheConfig)).toThrow(error)
  })

  it.each<[CacheConfig, string]>([
    [
      { toolsTTL: true, systemPromptTTL: '1h', messagesTTL: false },
      'section=<toolsTTL>, ttl=<default>, systemPromptTTL=<1h> | raised the inherited cache ttl',
    ],
    [
      { ttl: '1h', systemPromptTTL: '5m', toolsTTL: false },
      'section=<messagesTTL>, ttl=<1h>, systemPromptTTL=<5m> | lowered the inherited cache ttl',
    ],
  ])('warns when it changes an inherited ttl for %j', (cacheConfig, warning) => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    resolveCacheSections(cacheConfig)

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(warning))
    warnSpy.mockRestore()
  })

  it('raises an unset toolsTTL with a debug log, not a warning', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})

    expect(resolveCacheSections({ systemPromptTTL: '1h', messagesTTL: false }).toolsTTL).toStrictEqual({
      enabled: true,
      ttl: '1h',
    })

    expect(warnSpy).not.toHaveBeenCalled()
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'section=<toolsTTL>, ttl=<default>, systemPromptTTL=<1h> | raised the inherited cache ttl'
      )
    )
    warnSpy.mockRestore()
    debugSpy.mockRestore()
  })

  it('does not warn when every inherited ttl already fits', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    resolveCacheSections({ ttl: '1h', toolsTTL: '1h', messagesTTL: '5m' })

    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})

describe('limitCachePoints', () => {
  const isPoint = (part: string): boolean => part.startsWith('P')
  const pointTTL = (part: string): string | undefined => (part.endsWith('h') ? '1h' : undefined)
  const points = (sections: string[][] | undefined): string[][] | undefined =>
    sections?.map((parts) => parts.filter(isPoint))

  it.each<[string, string[][], string[][]]>([
    [
      'the tools point, which the last system point covers',
      [
        ['t', 'P1'],
        ['s', 'P2', 's', 'P3', 's', 'P4'],
        ['m', 'P5'],
      ],
      [[], ['P2', 'P3', 'P4'], ['P5']],
    ],
    [
      'the earliest points, keeping the last ahead of the conversation and the last in it',
      [['P1'], ['P2'], ['P3'], ['P4'], ['P5'], ['P6']],
      [[], ['P2'], [], ['P4'], ['P5'], ['P6']],
    ],
  ])('drops %s', (_label, sections, expected) => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const original = sections.map((parts) => [...parts])

    expect(points(limitCachePoints(sections, 2, isPoint, pointTTL, () => undefined))).toStrictEqual(expected)
    expect(sections).toStrictEqual(original)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dropped the earliest cache points over the limit'))
    warnSpy.mockRestore()
  })

  it('drops the default tools point with a debug log, not a warning', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const sections = [
      ['t', 'P1'],
      ['s', 'P2', 's', 'P3', 's', 'P4'],
      ['m', 'P5'],
    ]

    expect(points(limitCachePoints(sections, 2, isPoint, pointTTL, () => undefined, true))).toStrictEqual([
      [],
      ['P2', 'P3', 'P4'],
      ['P5'],
    ])
    expect(warnSpy).not.toHaveBeenCalled()
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('dropped the default tools cache point'))
    warnSpy.mockRestore()
    debugSpy.mockRestore()
  })

  it('warns when it drops points the caller put on earlier tools, counting only those', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    // Each warning text is logged once per process, so this count is one no other test here produces.
    const sections = [
      ['P1', 'P2', 'P3', 'P4'],
      ['s', 'P5'],
      ['m', 'P6'],
      ['m', 'P7'],
      ['m', 'P8'],
    ]

    expect(points(limitCachePoints(sections, 2, isPoint, pointTTL, () => undefined, true))).toStrictEqual([
      [],
      ['P5'],
      ['P6'],
      ['P7'],
      ['P8'],
    ])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('count=<3>, limit=<4> | dropped the earliest'))
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('dropped the default tools cache point'))
    warnSpy.mockRestore()
    debugSpy.mockRestore()
  })

  it('keeps the last 1h point, so a 1h TTL is not lost to the 5m points after it', () => {
    const sections = [
      ['t', 'P1h'],
      ['s', 'P2', 's', 'P3', 's', 'P4'],
      ['m', 'P5'],
    ]

    expect(points(limitCachePoints(sections, 2, isPoint, pointTTL, () => undefined))).toStrictEqual([
      ['P1h'],
      ['P3', 'P4'],
      ['P5'],
    ])
  })

  it('leaves a request within the limit alone', () => {
    expect(limitCachePoints([['P1'], ['P2', 'P3'], ['P4']], 2, isPoint, pointTTL, () => undefined)).toBeUndefined()
  })

  it('keeps a part without its point', () => {
    const sections = [[{ p: 1 }], [{ p: 2 }, { p: 3 }, { p: 4 }], [{ p: 5 }]]

    const limited = limitCachePoints<{ p?: number; stripped?: number }>(
      sections,
      2,
      (part) => part.p !== undefined,
      () => undefined,
      (part) => ({ stripped: part.p! })
    )

    expect(limited).toStrictEqual([[{ stripped: 1 }], [{ p: 2 }, { p: 3 }, { p: 4 }], [{ p: 5 }]])
  })
})
