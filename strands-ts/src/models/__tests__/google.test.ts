import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ApiError, GoogleGenAI, FunctionCallingConfigMode, type GenerateContentResponse } from '@google/genai'
import { collectGenerator, collectIterator } from '../../__fixtures__/model-test-helpers.js'
import { GoogleModel } from '../google/model.js'
import { ContextWindowOverflowError, ModelThrottledError, ModelNetworkError } from '../../errors.js'
import {
  Message,
  CachePointBlock,
  GuardContentBlock,
  ReasoningBlock,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  OffloadedBlock,
  UnknownBlock,
} from '../../types/messages.js'
import type { ContentBlock } from '../../types/messages.js'
import { formatMessages, mapChunkToEvents } from '../google/adapters.js'
import type { GoogleStreamState } from '../google/types.js'
import { ImageBlock, DocumentBlock, VideoBlock } from '../../types/media.js'
import { SearchResultBlock } from '../../types/citations.js'
import { logger } from '../../logging/logger.js'
import { warnOnce } from '../../logging/warn-once.js'

vi.mock('../../logging/warn-once.js', () => ({
  warnOnce: vi.fn(),
}))

/**
 * Helper to create a mock Gemini client with streaming support
 */
function createMockClient(streamGenerator: () => AsyncGenerator<Record<string, unknown>>): GoogleGenAI {
  return {
    models: {
      generateContentStream: vi.fn(async () => streamGenerator()),
    },
  } as unknown as GoogleGenAI
}

/**
 * Helper to create a mock Gemini client that captures the request parameters.
 * Returns the client and a captured object with `config` and `contents` fields
 * populated after a stream call.
 */
function createMockClientWithCapture(): { client: GoogleGenAI; captured: Record<string, unknown> } {
  const captured: Record<string, unknown> = {}
  const client = {
    models: {
      generateContentStream: vi.fn(async (params: Record<string, unknown>) => {
        Object.assign(captured, params)
        return (async function* () {
          yield { candidates: [{ finishReason: 'STOP' }] }
        })()
      }),
    },
  } as unknown as GoogleGenAI
  return { client, captured }
}

/**
 * Helper to set up a capture-based test with provider, captured params, and a default user message.
 */
function setupCaptureTest(): {
  provider: GoogleModel
  captured: Record<string, unknown>
  messages: Message[]
} {
  const { client, captured } = createMockClientWithCapture()
  const provider = new GoogleModel({ client })
  const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
  return { provider, captured, messages }
}

/**
 * Helper to set up a stream-based test with a mock client, provider, and default user message.
 */
function setupStreamTest(streamGenerator: () => AsyncGenerator<Record<string, unknown>>): {
  provider: GoogleModel
  messages: Message[]
} {
  const client = createMockClient(streamGenerator)
  const provider = new GoogleModel({ client })
  const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
  return { provider, messages }
}

/**
 * Helper to format a single content block via formatMessages.
 */
function formatBlock(block: ContentBlock, role: 'user' | 'assistant' = 'user'): ReturnType<typeof formatMessages> {
  return formatMessages([new Message({ role, content: [block] })])
}

describe('offloaded blocks', () => {
  it('sends an offloaded block as the text the model receives, at top level and inside a tool result', () => {
    const placeholder = new OffloadedBlock({ text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1' })

    expect(formatBlock(placeholder)[0]!.parts).toEqual([{ text: '[Dropped] [ref: tu-1]' }])
    const toolResult = new ToolResultBlock({ toolUseId: 'tu-1', status: 'success', content: [placeholder] })
    expect(formatBlock(toolResult)[0]!.parts![0]!.functionResponse?.response).toEqual({
      output: [{ text: '[Dropped] [ref: tu-1]' }],
    })
  })
})

describe('GoogleModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key')
  })

  describe('constructor', () => {
    it('creates instance with API key', () => {
      const provider = new GoogleModel({ apiKey: 'test-key', modelId: 'gemini-2.0-flash' })
      expect(provider.getConfig().modelId).toBe('gemini-2.0-flash')
    })

    it('throws error when no API key provided and no env variable', () => {
      vi.stubEnv('GEMINI_API_KEY', '')

      expect(() => new GoogleModel()).toThrow('Gemini API key is required')
    })

    it('does not require API key when client is provided', () => {
      vi.stubEnv('GEMINI_API_KEY', '')

      const mockClient = createMockClient(async function* () {
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      expect(() => new GoogleModel({ client: mockClient })).not.toThrow()
    })

    it('warns when modelId is not explicitly set', () => {
      new GoogleModel({ apiKey: 'test-key' })
      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })

    it('does not warn when modelId is explicitly set', () => {
      new GoogleModel({ apiKey: 'test-key', modelId: 'gemini-2.5-flash' })
      expect(warnOnce).not.toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })
  })

  describe('updateConfig', () => {
    it('merges new config with existing config', () => {
      const provider = new GoogleModel({ apiKey: 'test-key', modelId: 'gemini-2.5-flash' })
      provider.updateConfig({ params: { temperature: 0.5 } })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gemini-2.5-flash',
        params: { temperature: 0.5 },
        contextWindowLimit: 1_048_576,
      })
    })

    it('re-resolves contextWindowLimit when modelId changes and it was auto-resolved', () => {
      const provider = new GoogleModel({ apiKey: 'test-key' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_048_576)

      provider.updateConfig({ modelId: 'gemini-2.0-flash' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_048_576)
    })

    it('clears contextWindowLimit when modelId changes to unknown model', () => {
      const provider = new GoogleModel({ apiKey: 'test-key' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_048_576)

      provider.updateConfig({ modelId: 'my-custom-finetuned-model' })
      expect(provider.getConfig().contextWindowLimit).toBeUndefined()
    })

    it('preserves explicit contextWindowLimit when modelId changes', () => {
      const provider = new GoogleModel({ apiKey: 'test-key', contextWindowLimit: 50_000 })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000)

      provider.updateConfig({ modelId: 'gemini-2.0-flash' })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000)
    })
  })

  describe('getConfig', () => {
    it('returns the current configuration', () => {
      const provider = new GoogleModel({
        apiKey: 'test-key',
        modelId: 'gemini-2.5-flash',
        params: { maxOutputTokens: 1024, temperature: 0.7 },
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gemini-2.5-flash',
        params: { maxOutputTokens: 1024, temperature: 0.7 },
        contextWindowLimit: 1_048_576,
      })
    })

    it('includes contextWindowLimit in config when provided', () => {
      const provider = new GoogleModel({
        apiKey: 'test-key',
        modelId: 'gemini-2.5-flash',
        contextWindowLimit: 1_048_576,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gemini-2.5-flash',
        contextWindowLimit: 1_048_576,
      })
    })

    it('auto-populates contextWindowLimit from model ID lookup', () => {
      const provider = new GoogleModel({ apiKey: 'test-key', modelId: 'gemini-2.5-pro' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gemini-2.5-pro',
        contextWindowLimit: 1_048_576,
      })
    })

    it('auto-populates contextWindowLimit for default model ID', () => {
      const provider = new GoogleModel({ apiKey: 'test-key' })
      expect(provider.getConfig()).toStrictEqual({
        contextWindowLimit: 1_048_576,
      })
    })

    it('does not override explicit contextWindowLimit', () => {
      const provider = new GoogleModel({
        apiKey: 'test-key',
        modelId: 'gemini-2.5-flash',
        contextWindowLimit: 500_000,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gemini-2.5-flash',
        contextWindowLimit: 500_000,
      })
    })

    it('leaves contextWindowLimit undefined for unknown model IDs', () => {
      const provider = new GoogleModel({ apiKey: 'test-key', modelId: 'unknown-model' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'unknown-model',
      })
    })
  })

  describe('stream', () => {
    it('throws error when messages array is empty', async () => {
      const provider = new GoogleModel({ apiKey: 'test-key' })

      await expect(collectIterator(provider.stream([]))).rejects.toThrow('At least one message is required')
    })

    it('passes the cancellation signal to the stream request', async () => {
      const { provider, captured, messages } = setupCaptureTest()
      const controller = new AbortController()

      await collectIterator(provider.stream(messages, { cancelSignal: controller.signal }))

      expect((captured.config as { abortSignal?: AbortSignal }).abortSignal).toBe(controller.signal)
    })

    it.each(['params', 'cancelSignal'] as const)(
      'combines a params abortSignal with the cancellation signal: %s aborts (#3992)',
      async (aborted) => {
        const { client, captured } = createMockClientWithCapture()
        const paramsController = new AbortController()
        const cancelController = new AbortController()
        const provider = new GoogleModel({ client, params: { abortSignal: paramsController.signal } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        await collectIterator(provider.stream(messages, { cancelSignal: cancelController.signal }))

        const signal = (captured.config as { abortSignal?: AbortSignal }).abortSignal!
        expect(signal.aborted).toBe(false)
        ;(aborted === 'params' ? paramsController : cancelController).abort()
        expect(signal.aborted).toBe(true)
      }
    )

    it('emits message start and stop events', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Hello' }] },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
      expect(events[events.length - 1]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
    })

    it('emits text content block events', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Hello' }] },
            },
          ],
        }
        yield {
          candidates: [
            {
              content: { parts: [{ text: ' world' }] },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      expect(events).toHaveLength(6)
      expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
      expect(events[1]).toEqual({ type: 'modelContentBlockStartEvent' })
      expect(events[2]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: 'Hello' },
      })
      expect(events[3]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: ' world' },
      })
      expect(events[4]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(events[5]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
    })

    it('emits usage metadata when available', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Hi' }] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            totalTokenCount: 15,
          },
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
        },
      })
    })

    // Regression for the token miscount catalogued in #3546: totalTokenCount sums four disjoint buckets
    // (prompt + candidates + toolUsePrompt + thoughts), so subtracting only prompt miscounts the
    // input-side toolUsePrompt tokens as output.
    it('counts tool-use tokens as input and thinking tokens as output', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            toolUsePromptTokenCount: 5,
            thoughtsTokenCount: 30,
            totalTokenCount: 155,
          },
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 105,
          outputTokens: 50,
          totalTokens: 155,
        },
      })
    })

    it('surfaces cache-read tokens when present', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            cachedContentTokenCount: 25,
            totalTokenCount: 120,
          },
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          cacheReadInputTokens: 25,
        },
      })
    })

    it('omits cache-read tokens when cachedContentTokenCount is 0', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            cachedContentTokenCount: 0,
            totalTokenCount: 120,
          },
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
        },
      })
    })

    it('clears cache-read tokens when a later usage chunk reports none', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            cachedContentTokenCount: 25,
            totalTokenCount: 120,
          },
        }
        yield {
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            totalTokenCount: 120,
          },
        }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
        },
      })
    })

    it('clamps output to zero when totalTokenCount is below promptTokenCount', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
          usageMetadata: {
            promptTokenCount: 10,
            totalTokenCount: 5,
          },
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 10,
          outputTokens: 0,
          totalTokens: 5,
        },
      })
    })

    it('handles MAX_TOKENS finish reason', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Truncated' }] },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'MAX_TOKENS' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const stopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
      expect(stopEvent).toBeDefined()
      expect(stopEvent!.stopReason).toBe('maxTokens')
    })

    it.each([
      { finishReason: 'STOP', stopReason: 'toolUse' },
      { finishReason: 'MAX_TOKENS', stopReason: 'maxTokens' },
    ])(
      'maps finish reason $finishReason to $stopReason when a tool call was emitted',
      async ({ finishReason, stopReason }) => {
        const { provider, messages } = setupStreamTest(async function* () {
          yield {
            candidates: [
              {
                content: { parts: [{ functionCall: { id: 'c1', name: 'calculator', args: { expression: '2+2' } } }] },
              },
            ],
          }
          yield { candidates: [{ finishReason }] }
        })

        const events = await collectIterator(provider.stream(messages))

        expect(events).toContainEqual({
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: 'calculator', toolUseId: 'c1' },
        })
        expect(events.find((e) => e.type === 'modelMessageStopEvent')).toEqual({
          type: 'modelMessageStopEvent',
          stopReason,
        })
      }
    )
  })

  describe('error handling', () => {
    it('throws ContextWindowOverflowError for context overflow errors', async () => {
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw new Error(
              JSON.stringify({
                error: {
                  status: 'INVALID_ARGUMENT',
                  message: 'Request exceeds the maximum number of tokens allowed',
                },
              })
            )
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(collectIterator(provider.stream(messages))).rejects.toThrow(ContextWindowOverflowError)
    })

    it('throws ModelThrottledError for RESOURCE_EXHAUSTED status', async () => {
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw new Error(
              JSON.stringify({
                error: {
                  status: 'RESOURCE_EXHAUSTED',
                  message: 'Quota exceeded for the model',
                },
              })
            )
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(collectIterator(provider.stream(messages))).rejects.toThrow(ModelThrottledError)
    })

    it('throws ModelThrottledError for UNAVAILABLE status', async () => {
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw new Error(
              JSON.stringify({
                error: {
                  status: 'UNAVAILABLE',
                  message: 'Service temporarily unavailable',
                },
              })
            )
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(collectIterator(provider.stream(messages))).rejects.toThrow(ModelThrottledError)
    })

    it('throws ModelNetworkError for a fetch network error', async () => {
      const networkError = new TypeError('Failed to fetch')
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw networkError
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const error = await collectIterator(provider.stream(messages)).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(ModelNetworkError)
      expect(error).toMatchObject({ message: 'Failed to fetch', cause: networkError })
    })

    it('throws ModelNetworkError when the connection drops while reading the stream', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield { candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }
        throw new TypeError('network error')
      })

      await expect(collectIterator(provider.stream(messages))).rejects.toThrow(ModelNetworkError)
    })

    // #5744
    const midStreamMessage =
      'got status: RESOURCE_EXHAUSTED. {"error":{"code":429,"message":"Resource exhausted","status":"RESOURCE_EXHAUSTED"}}'
    it.each([
      [
        'an ApiError with a non-JSON body wrapped by @google/genai',
        new ApiError({
          message: JSON.stringify({ error: { message: 'Rate limited', code: 429, status: 'Too Many Requests' } }),
          status: 429,
        }),
      ],
      ['a mid-stream ApiError', new ApiError({ message: midStreamMessage, status: 429 })],
      [
        'a mid-stream ApiError from another @google/genai module copy',
        Object.assign(new Error(midStreamMessage), { name: 'ApiError', status: 429 }),
      ],
      [
        'an error whose JSON message carries code 429',
        new Error(JSON.stringify({ error: { message: 'Rate limited', code: 429, status: 'Too Many Requests' } })),
      ],
    ])('throws ModelThrottledError for HTTP 429 from %s', async (_, error) => {
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw error
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(collectIterator(provider.stream(messages))).rejects.toMatchObject({
        name: 'ModelThrottledError',
        cause: error,
      })
    })

    // #5916
    const unavailableMessage =
      'got status: UNAVAILABLE. {"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}'
    const serviceUnavailableBody = JSON.stringify({
      error: { message: 'Service Unavailable', code: 503, status: 'Service Unavailable' },
    })
    const throwingProvider = (error: Error): GoogleModel =>
      new GoogleModel({
        client: {
          models: {
            generateContentStream: vi.fn(async () => {
              throw error
            }),
          },
        } as unknown as GoogleGenAI,
      })
    const hi = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

    it.each([
      [
        'an ApiError with a non-JSON body wrapped by @google/genai',
        new ApiError({ message: serviceUnavailableBody, status: 503 }),
      ],
      ['a mid-stream ApiError', new ApiError({ message: unavailableMessage, status: 503 })],
      [
        'a mid-stream ApiError from another @google/genai module copy',
        Object.assign(new Error(unavailableMessage), { name: 'ApiError', status: 503 }),
      ],
      ['an error whose JSON message carries code 503', new Error(serviceUnavailableBody)],
    ])('throws ModelThrottledError for HTTP 503 from %s', async (_, error) => {
      await expect(collectIterator(throwingProvider(error).stream(hi))).rejects.toMatchObject({
        name: 'ModelThrottledError',
        cause: error,
      })
    })

    it.each([
      [
        'an ApiError 500 with a non-JSON body',
        new ApiError({
          message: JSON.stringify({ error: { message: 'oops', code: 500, status: 'Internal Server Error' } }),
          status: 500,
        }),
      ],
      [
        'a mid-stream ApiError 500',
        new ApiError({
          message: 'got status: INTERNAL. {"error":{"code":500,"message":"Internal error","status":"INTERNAL"}}',
          status: 500,
        }),
      ],
      [
        'an ApiError 400 that mentions unavailable',
        new ApiError({
          message: JSON.stringify({
            error: { message: 'Model unavailable in this region', code: 400, status: 'INVALID_ARGUMENT' },
          }),
          status: 400,
        }),
      ],
      ['a plain error that says Service Unavailable', new Error('Service Unavailable')],
    ])('rethrows %s unchanged', async (_, error) => {
      await expect(collectIterator(throwingProvider(error).stream(hi))).rejects.toBe(error)
    })

    it('rethrows unrecognized errors', async () => {
      const mockClient = {
        models: {
          generateContentStream: vi.fn(async () => {
            throw new Error('Network error')
          }),
        },
      } as unknown as GoogleGenAI

      const provider = new GoogleModel({ client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(collectIterator(provider.stream(messages))).rejects.toThrow('Network error')
    })
  })

  describe('system prompt', () => {
    it('passes string system prompt to config', async () => {
      const { provider, captured, messages } = setupCaptureTest()

      await collectIterator(provider.stream(messages, { systemPrompt: 'You are a helpful assistant' }))

      const config = captured.config as { systemInstruction?: string }
      expect(config.systemInstruction).toBe('You are a helpful assistant')
    })

    it('ignores empty string system prompt', async () => {
      const { provider, captured, messages } = setupCaptureTest()

      await collectIterator(provider.stream(messages, { systemPrompt: '   ' }))

      const config = captured.config as { systemInstruction?: string }
      expect(config.systemInstruction).toBeUndefined()
    })
  })

  describe('message formatting', () => {
    it('formats user messages correctly', async () => {
      const { provider, captured } = setupCaptureTest()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(provider.stream(messages))

      const contents = captured.contents as Array<{ role: string; parts: Array<{ text: string }> }>
      expect(contents).toHaveLength(1)
      expect(contents[0]?.role).toBe('user')
      expect(contents[0]?.parts[0]?.text).toBe('Hello')
    })

    it('formats assistant messages correctly', async () => {
      const { provider, captured } = setupCaptureTest()
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('Hi')] }),
        new Message({ role: 'assistant', content: [new TextBlock('Hello!')] }),
        new Message({ role: 'user', content: [new TextBlock('How are you?')] }),
      ]

      await collectIterator(provider.stream(messages))

      const contents = captured.contents as Array<{ role: string; parts: Array<{ text: string }> }>
      expect(contents).toHaveLength(3)
      expect(contents[0]?.role).toBe('user')
      expect(contents[1]?.role).toBe('model')
      expect(contents[2]?.role).toBe('user')
    })
  })

  describe('content type formatting', () => {
    describe('image content', () => {
      it('formats image with bytes source as inlineData', () => {
        const imageBlock = new ImageBlock({
          format: 'png',
          source: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
        })

        const contents = formatBlock(imageBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ inlineData: { data: 'iVBORw==', mimeType: 'image/png' } }])
      })

      it('formats image with URL source as fileData', () => {
        const imageBlock = new ImageBlock({
          format: 'jpeg',
          source: { url: 'https://example.com/image.jpg' },
        })

        const contents = formatBlock(imageBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([
          { fileData: { fileUri: 'https://example.com/image.jpg', mimeType: 'image/jpeg' } },
        ])
      })

      it('skips image with S3 source and logs warning', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

        const imageBlock = new ImageBlock({
          format: 'png',
          source: { location: { type: 's3', uri: 's3://test/image.png' } },
        })

        const contents = formatBlock(imageBlock)

        // Message with no valid parts is not included
        expect(contents).toHaveLength(0)
        expect(warnSpy).toHaveBeenCalled()
        warnSpy.mockRestore()
      })
    })

    describe('document content', () => {
      it('formats document with bytes source as inlineData', () => {
        const docBlock = new DocumentBlock({
          name: 'test.pdf',
          format: 'pdf',
          source: { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
        })

        const contents = formatBlock(docBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ inlineData: { data: 'JVBERg==', mimeType: 'application/pdf' } }])
      })

      it('formats document with text source as inlineData bytes', () => {
        const docBlock = new DocumentBlock({
          name: 'test.txt',
          format: 'txt',
          source: { text: 'Document content here' },
        })

        const contents = formatBlock(docBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([
          { inlineData: { data: 'RG9jdW1lbnQgY29udGVudCBoZXJl', mimeType: 'text/plain' } },
        ])
      })

      it('formats document with content block source as separate text parts', () => {
        const docBlock = new DocumentBlock({
          name: 'test.txt',
          format: 'txt',
          source: { content: [{ text: 'Line 1' }, { text: 'Line 2' }] },
        })

        const contents = formatBlock(docBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ text: 'Line 1' }, { text: 'Line 2' }])
      })
    })

    describe('video content', () => {
      it('formats video with bytes source as inlineData', () => {
        const videoBlock = new VideoBlock({
          format: 'mp4',
          source: { bytes: new Uint8Array([0x00, 0x00, 0x00, 0x1c]) },
        })

        const contents = formatBlock(videoBlock)

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ inlineData: { data: 'AAAAHA==', mimeType: 'video/mp4' } }])
      })
    })

    describe('reasoning content', () => {
      it('formats reasoning block with thought flag', () => {
        const reasoningBlock = new ReasoningBlock({ text: 'Let me think about this...' })

        const contents = formatBlock(reasoningBlock, 'assistant')

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ text: 'Let me think about this...', thought: true }])
      })

      it('includes thought signature when present', () => {
        const reasoningBlock = new ReasoningBlock({ text: 'Thinking...', signature: 'sig123' })

        const contents = formatBlock(reasoningBlock, 'assistant')

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ text: 'Thinking...', thought: true, thoughtSignature: 'sig123' }])
      })

      it('formats a signature-only reasoning block as an empty thought part carrying the signature', () => {
        const reasoningBlock = new ReasoningBlock({ signature: 'sig123' })

        const contents = formatBlock(reasoningBlock, 'assistant')

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([{ text: '', thought: true, thoughtSignature: 'sig123' }])
      })

      it('skips reasoning block with empty text', () => {
        const reasoningBlock = new ReasoningBlock({ text: '' })

        const contents = formatBlock(reasoningBlock, 'assistant')

        expect(contents).toHaveLength(0)
      })
    })

    describe('unsupported content types', () => {
      it.each([
        { name: 'cache point', block: new CachePointBlock({ cacheType: 'default' }) },
        {
          name: 'guard content',
          block: new GuardContentBlock({ text: { qualifiers: ['guard_content'], text: 'test' } }),
        },
      ])('skips $name blocks with warning', ({ block }) => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

        const contents = formatBlock(block)

        expect(contents).toHaveLength(0)
        warnSpy.mockRestore()
      })

      it('skips unknown blocks', () => {
        const contents = formatBlock(new UnknownBlock({ futureBlock: { value: 1 } }))

        expect(contents).toHaveLength(0)
      })

      it('formats tool use blocks as function calls', () => {
        const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'testTool', input: { key: 'value' } })

        const contents = formatBlock(toolUseBlock, 'assistant')

        expect(contents).toHaveLength(1)
        expect(contents[0]!.parts).toEqual([
          { functionCall: { id: 'test-id', name: 'testTool', args: { key: 'value' } } },
        ])
      })
    })
  })

  describe('reasoning content streaming', () => {
    it('emits reasoning content delta events for thought parts', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Thinking...', thought: true }] },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      expect(events).toHaveLength(5)
      expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
      expect(events[1]).toEqual({ type: 'modelContentBlockStartEvent' })
      expect(events[2]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'reasoningContentDelta', text: 'Thinking...' },
      })
      expect(events[3]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(events[4]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
    })

    it('handles transition from reasoning to text content', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Let me think...', thought: true }] },
            },
          ],
        }
        yield {
          candidates: [
            {
              content: { parts: [{ text: 'Here is my answer' }] },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      // Should have: messageStart, blockStart (reasoning), delta (reasoning), blockStop,
      //              blockStart (text), delta (text), blockStop, messageStop
      expect(events).toHaveLength(8)

      // Reasoning block
      expect(events[1]).toEqual({ type: 'modelContentBlockStartEvent' })
      expect(events[2]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'reasoningContentDelta', text: 'Let me think...' },
      })
      expect(events[3]).toEqual({ type: 'modelContentBlockStopEvent' })

      // Text block
      expect(events[4]).toEqual({ type: 'modelContentBlockStartEvent' })
      expect(events[5]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: 'Here is my answer' },
      })
      expect(events[6]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(events[7]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
    })

    it('includes signature in reasoning delta when present', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: 'Thinking...',
                    thought: true,
                    thoughtSignature: 'sig456',
                  },
                ],
              },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      const deltaEvent = events.find(
        (e) => e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'reasoningContentDelta'
      )
      expect(deltaEvent).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'reasoningContentDelta',
          text: 'Thinking...',
          signature: 'sig456',
          providerData: { provider: 'google', modelId: expect.any(String), data: {} },
        },
      })
    })

    it('keeps a signature arriving on a separate empty thought part in the open reasoning block', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'test reason', thought: true },
                  { thought: true, thoughtSignature: 'YWJj' },
                ],
              },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { result } = await collectGenerator(provider.streamAggregated(messages))

      expect(result.message.content).toEqual([
        new ReasoningBlock({ text: 'test reason', signature: 'YWJj', providerData }),
      ])
      expect(formatMessages([result.message])[0]!.parts).toEqual([
        { text: 'test reason', thought: true, thoughtSignature: 'YWJj' },
      ])
    })

    it('emits a signature arriving after a text part as its own reasoning block', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'hello' }, { thought: true, thoughtSignature: 'YWJj' }] } }],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { result } = await collectGenerator(provider.streamAggregated(messages))

      expect(result.message.content).toEqual([
        new TextBlock('hello'),
        new ReasoningBlock({ signature: 'YWJj', providerData }),
      ])
      expect(formatMessages([result.message])[0]!.parts).toEqual([
        { text: 'hello' },
        { text: '', thought: true, thoughtSignature: 'YWJj' },
      ])
    })

    it('does not split answer text around a signature riding on a text part', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield { candidates: [{ content: { parts: [{ text: 'The time is 12:00', thoughtSignature: 'YWJj' }] } }] }
        yield { candidates: [{ content: { parts: [{ text: ' and it is sunny.' }] }, finishReason: 'STOP' }] }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { result } = await collectGenerator(provider.streamAggregated(messages))

      expect(result.message.content).toEqual([
        new TextBlock('The time is 12:00 and it is sunny.'),
        new ReasoningBlock({ signature: 'YWJj', providerData }),
      ])
      expect(formatMessages([result.message])[0]!.parts).toEqual([
        { text: 'The time is 12:00 and it is sunny.' },
        { text: '', thought: true, thoughtSignature: 'YWJj' },
      ])
    })

    it('keeps every signature that arrives inside one text block', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield { candidates: [{ content: { parts: [{ text: 'The time is 12:00', thoughtSignature: 'c2lnMQ==' }] } }] }
        yield {
          candidates: [
            {
              content: { parts: [{ text: ' and it is sunny.' }, { thought: true, thoughtSignature: 'c2lnMg==' }] },
              finishReason: 'STOP',
            },
          ],
        }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { result } = await collectGenerator(provider.streamAggregated(messages))

      expect(result.message.content).toEqual([
        new TextBlock('The time is 12:00 and it is sunny.'),
        new ReasoningBlock({ signature: 'c2lnMQ==', providerData }),
        new ReasoningBlock({ signature: 'c2lnMg==', providerData }),
      ])
      expect(formatMessages([result.message])[0]!.parts).toEqual([
        { text: 'The time is 12:00 and it is sunny.' },
        { text: '', thought: true, thoughtSignature: 'c2lnMQ==' },
        { text: '', thought: true, thoughtSignature: 'c2lnMg==' },
      ])
    })

    it('flushes a deferred text signature at message end, after an interleaved function call', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'hi', thoughtSignature: 'UzE=' },
                  { functionCall: { id: 'tool-1', name: 'testTool', args: {} } },
                ],
              },
            },
          ],
        }
        yield { candidates: [{ content: { parts: [{ text: 'after' }] }, finishReason: 'STOP' }] }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { result } = await collectGenerator(provider.streamAggregated(messages))

      expect(result.message.content).toEqual([
        new TextBlock('hi'),
        new ToolUseBlock({ toolUseId: 'tool-1', name: 'testTool', input: {} }),
        new TextBlock('after'),
        new ReasoningBlock({ signature: 'UzE=', providerData }),
      ])
      expect(result.stopReason).toBe('toolUse')
    })

    it('opens a reasoning block for a candidate whose only part carries a signature', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [{ content: { parts: [{ thought: true, thoughtSignature: 'YWJj' }] }, finishReason: 'STOP' }],
        }
      })
      const providerData = { provider: 'google', modelId: provider.modelId, data: {} }

      const { items, result } = await collectGenerator(provider.streamAggregated(messages))

      expect(items.filter((e) => e.type === 'modelContentBlockDeltaEvent')).toEqual([
        {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'reasoningContentDelta', signature: 'YWJj', providerData },
        },
      ])
      expect(result.message.content).toEqual([new ReasoningBlock({ signature: 'YWJj', providerData })])
      expect(formatMessages([result.message])[0]!.parts).toEqual([
        { text: '', thought: true, thoughtSignature: 'YWJj' },
      ])
    })
  })

  describe('tool configuration', () => {
    it('passes tool specs as functionDeclarations', async () => {
      const { provider, captured, messages } = setupCaptureTest()

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [
            {
              name: 'get_weather',
              description: 'Get the weather',
              inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
            },
          ],
        })
      )

      const config = captured.config as { tools?: unknown[] }
      expect(config.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: 'get_weather',
              description: 'Get the weather',
              parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } } },
            },
          ],
        },
      ])
    })

    it.each([
      {
        name: 'auto to AUTO',
        toolChoice: { auto: {} },
        expectedMode: FunctionCallingConfigMode.AUTO,
      },
      {
        name: 'any to ANY',
        toolChoice: { any: {} },
        expectedMode: FunctionCallingConfigMode.ANY,
      },
      {
        name: 'tool to ANY with allowedFunctionNames',
        toolChoice: { tool: { name: 'get_weather' } },
        expectedMode: FunctionCallingConfigMode.ANY,
        expectedAllowedFunctionNames: ['get_weather'],
      },
    ])('maps toolChoice $name', async ({ toolChoice, expectedMode, expectedAllowedFunctionNames }) => {
      const { provider, captured, messages } = setupCaptureTest()

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [{ name: 'get_weather', description: 'test' }],
          toolChoice,
        })
      )

      const config = captured.config as {
        toolConfig?: { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } }
      }
      expect(config.toolConfig?.functionCallingConfig?.mode).toBe(expectedMode)
      if (expectedAllowedFunctionNames) {
        expect(config.toolConfig?.functionCallingConfig?.allowedFunctionNames).toEqual(expectedAllowedFunctionNames)
      }
    })

    it('does not add tools config when no toolSpecs provided', async () => {
      const { provider, captured, messages } = setupCaptureTest()

      await collectIterator(provider.stream(messages))

      const config = captured.config as { tools?: unknown }
      expect(config.tools).toBeUndefined()
    })
  })

  describe('built-in tools', () => {
    it('appends builtInTools to config.tools alongside functionDeclarations', async () => {
      const { client, captured } = createMockClientWithCapture()
      const provider = new GoogleModel({ client, builtInTools: [{ googleSearch: {} }] })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [
            {
              name: 'get_weather',
              description: 'Get the weather',
              inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
            },
          ],
        })
      )

      const config = captured.config as { tools?: unknown[]; toolConfig?: Record<string, unknown> }
      expect(config.tools).toHaveLength(2)
      expect(config.tools![0]).toEqual({
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get the weather',
            parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      })
      expect(config.tools![1]).toEqual({ googleSearch: {} })
      expect(config.toolConfig?.includeServerSideToolInvocations).toBe(true)
    })

    it('sets includeServerSideToolInvocations and preserves functionCallingConfig when toolChoice is set', async () => {
      const { client, captured } = createMockClientWithCapture()
      const provider = new GoogleModel({ client, builtInTools: [{ googleSearch: {} }] })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [{ name: 'read', description: 'read' }],
          toolChoice: { auto: {} },
        })
      )

      const config = captured.config as { toolConfig?: unknown }
      expect(config.toolConfig).toEqual({
        functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO },
        includeServerSideToolInvocations: true,
      })
    })

    it('does not set includeServerSideToolInvocations on Vertex AI', async () => {
      const captured: Record<string, unknown> = {}
      const client = {
        vertexai: true,
        models: {
          generateContentStream: vi.fn(async (params: Record<string, unknown>) => {
            Object.assign(captured, params)
            return (async function* () {
              yield { candidates: [{ finishReason: 'STOP' }] }
            })()
          }),
        },
      } as unknown as GoogleGenAI
      const provider = new GoogleModel({ client, builtInTools: [{ googleSearch: {} }] })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [{ name: 'read', description: 'read' }],
        })
      )

      const config = captured.config as { toolConfig?: unknown }
      expect(config.toolConfig).toBeUndefined()
    })

    it.each([
      {
        name: 'merges flag into params-supplied toolConfig',
        paramsToolConfig: { functionCallingConfig: { mode: 'NONE' } },
        expectedToolConfig: { functionCallingConfig: { mode: 'NONE' }, includeServerSideToolInvocations: true },
      },
      {
        name: 'preserves explicit includeServerSideToolInvocations=false',
        paramsToolConfig: { includeServerSideToolInvocations: false },
        expectedToolConfig: { includeServerSideToolInvocations: false },
      },
    ])('$name', async ({ paramsToolConfig, expectedToolConfig }) => {
      const { client, captured } = createMockClientWithCapture()
      const provider = new GoogleModel({
        client,
        builtInTools: [{ googleSearch: {} }],
        params: { toolConfig: paramsToolConfig },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(
        provider.stream(messages, {
          toolSpecs: [{ name: 'read', description: 'read' }],
        })
      )

      const config = captured.config as { toolConfig?: unknown }
      expect(config.toolConfig).toEqual(expectedToolConfig)
    })

    it('passes builtInTools when no toolSpecs provided', async () => {
      const { client, captured } = createMockClientWithCapture()
      const provider = new GoogleModel({ client, builtInTools: [{ codeExecution: {} }] })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(provider.stream(messages))

      const config = captured.config as { tools?: unknown[] }
      expect(config.tools).toHaveLength(1)
      expect(config.tools![0]).toEqual({ codeExecution: {} })
    })

    it('does not add tools when neither builtInTools nor toolSpecs provided', async () => {
      const { client, captured } = createMockClientWithCapture()
      const provider = new GoogleModel({ client })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await collectIterator(provider.stream(messages))

      const config = captured.config as { tools?: unknown }
      expect(config.tools).toBeUndefined()
    })
  })

  describe('tool use formatting', () => {
    it('formats toolUseBlock with reasoningSignature as thoughtSignature', () => {
      const toolUseBlock = new ToolUseBlock({
        toolUseId: 'test-id',
        name: 'testTool',
        input: { key: 'value' },
        reasoningSignature: 'sig789',
      })

      const contents = formatBlock(toolUseBlock, 'assistant')

      expect(contents).toHaveLength(1)
      expect(contents[0]!.parts).toEqual([
        {
          functionCall: { id: 'test-id', name: 'testTool', args: { key: 'value' } },
          thoughtSignature: 'sig789',
        },
      ])
    })

    it('formats toolResultBlock as functionResponse', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'testTool', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new TextBlock('result text')],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      expect(contents).toHaveLength(2)
      expect(contents[1]!.parts![0]).toEqual({
        functionResponse: {
          id: 'test-id',
          name: 'testTool',
          response: { output: [{ text: 'result text' }] },
        },
      })
    })

    it('puts function responses in their own user turn when other parts follow', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'c1', name: 'read_file', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'c1',
        status: 'success',
        content: [new TextBlock('lines')],
      })
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('read it')] }),
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock, new TextBlock('Now summarize.')] }),
      ]

      const contents = formatMessages(messages)

      expect(contents.map((c) => [c.role, c.parts!.map((p) => Object.keys(p)[0])])).toEqual([
        ['user', ['text']],
        ['model', ['functionCall']],
        ['user', ['functionResponse']],
        ['user', ['text']],
      ])
    })

    it('keeps a user turn of only function responses whole', () => {
      const results = ['c1', 'c2'].map(
        (toolUseId) => new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock('ok')] })
      )

      const contents = formatMessages([new Message({ role: 'user', content: results })])

      expect(contents).toHaveLength(1)
      expect(contents[0]!.parts).toHaveLength(2)
    })

    it('resolves tool name from toolUseId in toolResultBlock', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'abc-123', name: 'my_tool', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'abc-123',
        status: 'success',
        content: [new TextBlock('ok')],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]!
      const fr = (resultPart as { functionResponse: { name: string } }).functionResponse
      expect(fr.name).toBe('my_tool')
    })

    it('falls back to toolUseId when tool name mapping is not found', () => {
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'unknown-id',
        status: 'success',
        content: [new TextBlock('ok')],
      })
      const messages = [new Message({ role: 'user', content: [toolResultBlock] })]

      const contents = formatMessages(messages)

      const resultPart = contents[0]!.parts![0]!
      const fr = (resultPart as { functionResponse: { name: string } }).functionResponse
      expect(fr.name).toBe('unknown-id')
    })

    it('formats image block in tool result as inlineData', () => {
      const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'screenshot', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes } })],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
      // Image goes to separate parts; response.output keeps a $ref to it
      expect(resultPart.functionResponse.response).toEqual({ output: [{ $ref: 'image.png' }] })
      expect(resultPart.functionResponse.parts).toEqual([
        { inlineData: { data: 'iVBORw==', mimeType: 'image/png', displayName: 'image.png' } },
      ])
    })

    it('disambiguates displayName for multiple same-format images in one tool result', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'two_images', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [
          new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } }),
          new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x48]) } }),
        ],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: unknown }
      // Gemini rejects duplicate part names within one function_response.parts.
      expect(resultPart.functionResponse).toEqual(
        expect.objectContaining({
          response: { output: [{ $ref: 'image.png' }, { $ref: 'image-1.png' }] },
          parts: [
            { inlineData: { data: 'iVBORw==', mimeType: 'image/png', displayName: 'image.png' } },
            { inlineData: { data: 'iVBOSA==', mimeType: 'image/png', displayName: 'image-1.png' } },
          ],
        })
      )
    })

    it('disambiguates displayName for documents sharing a name in one tool result', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'two_docs', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [
          new DocumentBlock({ name: 'report.pdf', format: 'pdf', source: { bytes: new Uint8Array([0x25, 0x50]) } }),
          new DocumentBlock({ name: 'report.pdf', format: 'pdf', source: { bytes: new Uint8Array([0x25, 0x51]) } }),
        ],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: unknown }
      expect(resultPart.functionResponse).toEqual(
        expect.objectContaining({
          response: { output: [{ $ref: 'report.pdf' }, { $ref: 'report-1.pdf' }] },
          parts: [
            { inlineData: { data: 'JVA=', mimeType: 'application/pdf', displayName: 'report.pdf' } },
            { inlineData: { data: 'JVE=', mimeType: 'application/pdf', displayName: 'report-1.pdf' } },
          ],
        })
      )
    })

    it.each([
      { source: { bytes: new Uint8Array([0x68]) }, kind: 'bytes' },
      { source: { text: 'h' }, kind: 'text' },
    ])('names an unnamed tool-result document after its format ($kind source)', ({ source }) => {
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new DocumentBlock({ name: '', format: 'txt', source })],
      })

      const contents = formatMessages([new Message({ role: 'user', content: [toolResultBlock] })])

      const resultPart = contents[0]!.parts![0]! as { functionResponse: unknown }
      expect(resultPart.functionResponse).toEqual(
        expect.objectContaining({
          response: { output: [{ $ref: 'document.txt' }] },
          parts: [{ inlineData: { data: 'aA==', mimeType: 'text/plain', displayName: 'document.txt' } }],
        })
      )
    })

    it('skips a location-source image in a tool result without a $ref', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [
          new TextBlock('clip'),
          new ImageBlock({ format: 'png', source: { location: { type: 's3', uri: 's3://bucket/key.png' } } }),
        ],
      })

      try {
        const contents = formatMessages([new Message({ role: 'user', content: [toolResultBlock] })])

        const resultPart = contents[0]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
        expect(resultPart.functionResponse.response).toEqual({ output: [{ text: 'clip' }] })
        expect(resultPart.functionResponse.parts).toBeUndefined()
        expect(warnSpy).toHaveBeenCalledWith(
          'source_type=<%s> | only bytes sources supported in gemini tool results',
          'imageSourceS3Location'
        )
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('formats document block with bytes source in tool result as inlineData', () => {
      const docBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'read_doc', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new DocumentBlock({ name: 'report.pdf', format: 'pdf', source: { bytes: docBytes } })],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
      expect(resultPart.functionResponse.response).toEqual({ output: [{ $ref: 'report.pdf' }] })
      expect(resultPart.functionResponse.parts).toEqual([
        { inlineData: { data: 'JVBERg==', mimeType: 'application/pdf', displayName: 'report.pdf' } },
      ])
    })

    it('formats document block with text source in tool result as inlineData', () => {
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'read_doc', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new DocumentBlock({ name: 'notes.txt', format: 'txt', source: { text: 'Hello' } })],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
      expect(resultPart.functionResponse.response).toEqual({ output: [{ $ref: 'notes.txt' }] })
      expect(resultPart.functionResponse.parts).toEqual([
        { inlineData: { data: 'SGVsbG8=', mimeType: 'text/plain', displayName: 'notes.txt' } },
      ])
    })

    it('skips a search result in a user message and a tool result with a warning', () => {
      using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const searchResult = new SearchResultBlock({
        source: 'https://example.com/kb/returns',
        title: 'Return policy',
        content: [{ text: 'Opened items can be returned within 14 days.' }],
      })
      const messages = [
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ toolUseId: 'test-id', name: 'search', input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'test-id',
              status: 'success',
              content: [new TextBlock('found'), searchResult],
            }),
            new TextBlock('hello'),
            searchResult,
          ],
        }),
      ]

      const contents = formatMessages(messages)

      expect(contents.slice(1).flatMap((content) => content.parts)).toEqual([
        { functionResponse: { id: 'test-id', name: 'search', response: { output: [{ text: 'found' }] } } },
        { text: 'hello' },
      ])
      expect(warnSpy.mock.calls).toEqual([
        ['block_type=<searchResultBlock> | search results not supported in gemini tool results, skipping'],
        ['block_type=<searchResultBlock> | search results not supported by gemini, skipping'],
      ])
    })

    it('skips video block in tool result with warning', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'capture', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [new TextBlock('captured'), new VideoBlock({ format: 'mp4', source: { bytes: new Uint8Array([1]) } })],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
      expect(resultPart.functionResponse.response).toEqual({ output: [{ text: 'captured' }] })
      // No parts for video - it's skipped
      expect(resultPart.functionResponse.parts).toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('formats mixed text and image content in tool result', () => {
      const imageBytes = new Uint8Array([1, 2])
      const toolUseBlock = new ToolUseBlock({ toolUseId: 'test-id', name: 'analyze', input: {} })
      const toolResultBlock = new ToolResultBlock({
        toolUseId: 'test-id',
        status: 'success',
        content: [
          new TextBlock('Analysis complete'),
          new ImageBlock({ format: 'jpeg', source: { bytes: imageBytes } }),
        ],
      })
      const messages = [
        new Message({ role: 'assistant', content: [toolUseBlock] }),
        new Message({ role: 'user', content: [toolResultBlock] }),
      ]

      const contents = formatMessages(messages)

      const resultPart = contents[1]!.parts![0]! as { functionResponse: { response: unknown; parts?: unknown[] } }
      expect(resultPart.functionResponse.response).toEqual({
        output: [{ text: 'Analysis complete' }, { $ref: 'image.jpeg' }],
      })
      expect(resultPart.functionResponse.parts).toEqual([
        { inlineData: { data: 'AQI=', mimeType: 'image/jpeg', displayName: 'image.jpeg' } },
      ])
    })
  })

  describe('tool use streaming', () => {
    function createStreamState(): GoogleStreamState {
      return {
        modelId: 'gemini-test',
        messageStarted: true,
        textContentBlockStarted: false,
        reasoningContentBlockStarted: false,
        deferredSignatures: [],
        hasToolCalls: false,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }
    }

    it('emits tool use events for function call in response', () => {
      const streamState = createStreamState()
      const chunk = {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { id: 'tool-1', name: 'get_weather', args: { city: 'NYC' } } }],
            },
          },
        ],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      expect(events).toEqual([
        {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: 'get_weather', toolUseId: 'tool-1' },
        },
        {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'toolUseInputDelta', input: '{"city":"NYC"}' },
        },
        { type: 'modelContentBlockStopEvent' },
      ])
      expect(streamState.hasToolCalls).toBe(true)
    })

    it('generates tool use ID when Gemini does not provide one', () => {
      const streamState = createStreamState()
      const chunk = {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: 'testTool', args: {} } }],
            },
          },
        ],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      const startEvent = events[0]!
      expect(startEvent.type).toBe('modelContentBlockStartEvent')
      const start = (startEvent as { start: { toolUseId: string } }).start
      expect(start.toolUseId).toMatch(/^tooluse_/)
    })

    it('includes reasoningSignature from thoughtSignature on function call', () => {
      const streamState = createStreamState()
      const chunk = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { id: 'tool-1', name: 'testTool', args: {} },
                  thoughtSignature: 'sig-abc',
                },
              ],
            },
          },
        ],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      const startEvent = events[0]!
      const start = (startEvent as { start: { reasoningSignature: string } }).start
      expect(start.reasoningSignature).toBe('sig-abc')
    })

    it('sets stop reason to toolUse when function calls are present', () => {
      const streamState = createStreamState()
      streamState.hasToolCalls = true

      const chunk = {
        candidates: [{ finishReason: 'STOP' }],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      expect(events).toEqual([{ type: 'modelMessageStopEvent', stopReason: 'toolUse' }])
    })

    it.each([
      { blockType: 'reasoning', stateField: 'reasoningContentBlockStarted' as const },
      { blockType: 'text', stateField: 'textContentBlockStarted' as const },
    ])('closes $blockType block before tool use block', ({ stateField }) => {
      const streamState = createStreamState()
      streamState[stateField] = true

      const chunk = {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { id: 'tool-1', name: 'testTool', args: {} } }],
            },
          },
        ],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      expect(events[0]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(events[1]).toEqual({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: 'testTool', toolUseId: 'tool-1' },
      })
      expect(streamState[stateField]).toBe(false)
    })

    it('handles multiple function calls in a single response', () => {
      const streamState = createStreamState()
      const chunk = {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { id: 'tool-1', name: 'get_weather', args: { city: 'NYC' } } },
                { functionCall: { id: 'tool-2', name: 'get_time', args: { tz: 'EST' } } },
              ],
            },
          },
        ],
      }

      const events = mapChunkToEvents(chunk as unknown as GenerateContentResponse, streamState)

      // Each function call: start + delta + stop = 3 events, x2 = 6
      expect(events).toHaveLength(6)
      expect(events[0]).toEqual({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: 'get_weather', toolUseId: 'tool-1' },
      })
      expect(events[3]).toEqual({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: 'get_time', toolUseId: 'tool-2' },
      })
    })

    it('handles full tool use flow via stream method', async () => {
      const { provider, messages } = setupStreamTest(async function* () {
        yield {
          candidates: [
            {
              content: {
                parts: [{ functionCall: { id: 'call-1', name: 'get_weather', args: { city: 'NYC' } } }],
              },
            },
          ],
        }
        yield { candidates: [{ finishReason: 'STOP' }] }
      })

      const events = await collectIterator(provider.stream(messages))

      // messageStart, blockStart (toolUse), delta (toolUseInput), blockStop, messageStop
      expect(events).toHaveLength(5)
      expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
      expect(events[1]).toEqual({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: 'get_weather', toolUseId: 'call-1' },
      })
      expect(events[2]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input: '{"city":"NYC"}' },
      })
      expect(events[3]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(events[4]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'toolUse' })
    })
  })

  describe('countTokens', () => {
    const messages: Message[] = [new Message({ role: 'user', content: [new TextBlock('hello')] })]
    const toolSpecs = [
      { name: 'test_tool', description: 'A test tool', inputSchema: { type: 'object' as const, properties: {} } },
    ]

    function createCountTokensClient(mockCountTokens: ReturnType<typeof vi.fn>): GoogleGenAI {
      return {
        models: {
          generateContentStream: vi.fn(),
          countTokens: mockCountTokens,
        },
      } as unknown as GoogleGenAI
    }

    it('should use heuristic by default when useNativeTokenCount is not set', async () => {
      const mockCountTokens = vi.fn()
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash' })

      const result = await model.countTokens(messages)

      expect(mockCountTokens).not.toHaveBeenCalled()
      expect(result).toBe(2) // heuristic: Math.ceil('hello'.length / 4)
    })

    it('should return native token count on success', async () => {
      const mockCountTokens = vi.fn(async () => ({ totalTokens: 42 }))
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(result).toBe(42)
      expect(mockCountTokens).toHaveBeenCalledOnce()
    })

    it('should add heuristic estimate for system prompt', async () => {
      const mockCountTokens = vi.fn(async () => ({ totalTokens: 55 }))
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages, { systemPrompt: 'Be helpful.' })

      expect(result).toBeGreaterThan(55) // native (55) + heuristic for system prompt
    })

    it('should add heuristic estimate for tool specs', async () => {
      const mockCountTokens = vi.fn(async () => ({ totalTokens: 100 }))
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages, { toolSpecs })

      expect(result).toBeGreaterThan(100) // native (100) + heuristic for tools
    })

    it('should fall back on null totalTokens', async () => {
      const mockCountTokens = vi.fn(async () => ({ totalTokens: null }))
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThanOrEqual(0)
    })

    it('should fall back to estimation on API error', async () => {
      const mockCountTokens = vi.fn(async () => {
        throw new Error('Unsupported')
      })
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThanOrEqual(0)
    })

    it('should fall back to estimation on generic exception', async () => {
      const mockCountTokens = vi.fn(async () => {
        throw new Error('Connection failed')
      })
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThanOrEqual(0)
    })

    it('should skip native API and use heuristic when useNativeTokenCount is false', async () => {
      const mockCountTokens = vi.fn()
      const client = createCountTokensClient(mockCountTokens)
      const model = new GoogleModel({ client, modelId: 'gemini-2.5-flash', useNativeTokenCount: false })

      const result = await model.countTokens(messages)

      expect(mockCountTokens).not.toHaveBeenCalled()
      expect(result).toBe(2) // heuristic: Math.ceil('hello'.length / 4)
    })
  })
})
