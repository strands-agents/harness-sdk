import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import OpenAI, { APIError, APIUserAbortError, BadRequestError } from 'openai'
import { isNode } from '../../../__fixtures__/environment.js'
import { OpenAIModel } from '../index.js'
import { formatChatRequest } from '../chat-adapter.js'
import { ContextWindowOverflowError, ModelThrottledError } from '../../../errors.js'
import { collectGenerator, collectIterator } from '../../../__fixtures__/model-test-helpers.js'
import {
  Message,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  JsonBlock,
  GuardContentBlock,
  OffloadedBlock,
  UnknownBlock,
} from '../../../types/messages.js'
import { SearchResultBlock } from '../../../types/citations.js'
import type { SystemContentBlock } from '../../../types/messages.js'
import type { ModelStreamEvent } from '../../streaming.js'
import type { OpenAIChatConfig } from '../types.js'
import { ImageBlock, DocumentBlock, VideoBlock } from '../../../types/media.js'
import { warnOnce } from '../../../logging/warn-once.js'
import { logger } from '../../../logging/logger.js'

/**
 * Helper to create a mock OpenAI client with streaming support
 */
function createMockClient(streamGenerator: () => AsyncGenerator<any>): OpenAI {
  return {
    chat: {
      completions: {
        create: vi.fn(async () => streamGenerator()),
      },
    },
  } as any
}

// Mock the OpenAI SDK
vi.mock('openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('openai')>()
  const mockConstructor = vi.fn(function (this: any) {
    return {}
  })
  return {
    ...actual,
    default: mockConstructor,
  }
})

vi.mock('../../../logging/warn-once.js', () => ({
  warnOnce: vi.fn(),
}))

describe('OpenAIModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
    // Set default env var for most tests using Vitest's stubEnv (Node.js only)
    if (isNode) {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test-env')
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
    // Restore all environment variables to their original state (Node.js only)
    if (isNode) {
      vi.unstubAllEnvs()
    }
  })

  // Shared helper to create a mock OpenAI client that captures the request
  const createMockClientWithCapture = (captureContainer: { request: any }): any => {
    return {
      chat: {
        completions: {
          create: vi.fn(async (request: any) => {
            captureContainer.request = request
            return (async function* () {
              yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
              yield { choices: [{ finish_reason: 'stop', delta: {}, index: 0 }] }
            })()
          }),
        },
      },
    } as any
  }

  describe('constructor', () => {
    it('creates an instance with required modelId', () => {
      const provider = new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: 'sk-test' })
      const config = provider.getConfig()
      expect(config.modelId).toBe('gpt-5.4')
    })

    it('uses custom model ID', () => {
      const customModelId = 'gpt-3.5-turbo'
      const provider = new OpenAIModel({ api: 'chat', modelId: customModelId, apiKey: 'sk-test' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: customModelId,
      })
    })

    it('warns when modelId is not explicitly set', () => {
      new OpenAIModel({ api: 'chat', apiKey: 'sk-test' })
      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })

    it('does not warn when modelId is explicitly set', () => {
      new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: 'sk-test' })
      expect(warnOnce).not.toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })

    it('uses API key from constructor parameter', () => {
      const apiKey = 'sk-explicit'
      new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey })
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: apiKey,
        })
      )
    })

    // Node.js-specific test: environment variable usage
    if (isNode) {
      it('uses API key from environment variable', () => {
        vi.stubEnv('OPENAI_API_KEY', 'sk-from-env')
        new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4' })
        // OpenAI client should be called without explicit apiKey (uses env var internally)
        expect(OpenAI).toHaveBeenCalled()
      })
    }

    it('explicit API key takes precedence over environment variable', () => {
      if (isNode) {
        vi.stubEnv('OPENAI_API_KEY', 'sk-from-env')
      }
      const explicitKey = 'sk-explicit'
      new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: explicitKey })
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: explicitKey,
        })
      )
    })

    it('throws error when no API key is available', () => {
      if (isNode) {
        vi.stubEnv('OPENAI_API_KEY', '')
      }
      expect(() => new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4' })).toThrow(
        "OpenAI API key is required. Provide it via the 'apiKey' option (string or function) or set the OPENAI_API_KEY environment variable."
      )
    })

    it('uses custom client configuration', () => {
      const timeout = 30000
      new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: 'sk-test', clientConfig: { timeout } })
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          timeout: timeout,
        })
      )
    })

    it('uses provided client instance', () => {
      vi.clearAllMocks()
      const mockClient = {} as OpenAI
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      // Should not create a new OpenAI client
      expect(OpenAI).not.toHaveBeenCalled()
      expect(provider).toBeDefined()
    })

    it.each([
      { name: 'apiKey', options: { apiKey: 'sk-test' } },
      { name: 'clientConfig', options: { clientConfig: { timeout: 30000 } } },
    ])('throws when a provided client is combined with $name', ({ options }) => {
      const mockClient = {} as OpenAI
      expect(() => new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', client: mockClient, ...options })).toThrow(
        "'apiKey' and 'clientConfig' cannot be combined with a pre-built 'client'."
      )
    })

    it('accepts a provided client with an empty clientConfig', () => {
      vi.clearAllMocks()
      const mockClient = {} as OpenAI
      expect(() => new OpenAIModel({ api: 'chat', client: mockClient, clientConfig: {} })).not.toThrow()
      expect(OpenAI).not.toHaveBeenCalled()
    })

    it('does not require API key when client is provided', () => {
      vi.clearAllMocks()
      if (isNode) {
        vi.stubEnv('OPENAI_API_KEY', '')
      }
      const mockClient = {} as OpenAI
      expect(() => new OpenAIModel({ api: 'chat', client: mockClient })).not.toThrow()
    })

    it('accepts function-based API key', () => {
      const apiKeyFn = vi.fn(async () => 'sk-dynamic')
      new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        apiKey: apiKeyFn,
      })
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: apiKeyFn,
        })
      )
    })

    it('accepts async function-based API key', () => {
      const apiKeyFn = async (): Promise<string> => {
        await new Promise((resolve) => globalThis.setTimeout(resolve, 10))
        return 'sk-async-key'
      }

      new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        apiKey: apiKeyFn,
      })

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: apiKeyFn,
        })
      )
    })
  })

  describe('updateConfig', () => {
    it('merges new config with existing config', () => {
      const provider = new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: 'sk-test', temperature: 0.5 })
      provider.updateConfig({ modelId: 'gpt-5.4', temperature: 0.8, maxTokens: 2048 })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-5.4',
        temperature: 0.8,
        maxTokens: 2048,
        contextWindowLimit: 1_050_000,
      })
    })

    it('preserves fields not included in the update', () => {
      const provider = new OpenAIModel({
        api: 'chat',
        apiKey: 'sk-test',
        modelId: 'gpt-3.5-turbo',
        temperature: 0.5,
        maxTokens: 1024,
      })
      provider.updateConfig({ modelId: 'gpt-3.5-turbo', temperature: 0.8 })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-3.5-turbo',
        temperature: 0.8,
        maxTokens: 1024,
      })
    })

    it('re-resolves contextWindowLimit when modelId changes and it was auto-resolved', () => {
      const provider = new OpenAIModel({ api: 'chat', apiKey: 'sk-test' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_050_000) // gpt-5.4 default

      provider.updateConfig({ modelId: 'gpt-4o' })
      expect(provider.getConfig().contextWindowLimit).toBe(128_000) // gpt-4o value
    })

    it('preserves explicit contextWindowLimit when modelId changes', () => {
      const provider = new OpenAIModel({ api: 'chat', apiKey: 'sk-test', contextWindowLimit: 50_000 })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000)

      provider.updateConfig({ modelId: 'gpt-4o' })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000) // preserved
    })
  })

  describe('getConfig', () => {
    it('returns the current configuration', () => {
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        apiKey: 'sk-test',
        maxTokens: 1024,
        temperature: 0.7,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-5.4',
        maxTokens: 1024,
        temperature: 0.7,
        contextWindowLimit: 1_050_000,
      })
    })

    it('includes contextWindowLimit in config when provided', () => {
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-4o',
        apiKey: 'sk-test',
        contextWindowLimit: 128_000,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-4o',
        contextWindowLimit: 128_000,
      })
    })

    it('auto-populates contextWindowLimit from model ID lookup', () => {
      const provider = new OpenAIModel({ api: 'chat', modelId: 'gpt-4o', apiKey: 'sk-test' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-4o',
        contextWindowLimit: 128_000,
      })
    })

    it('auto-populates contextWindowLimit for default model ID', () => {
      const provider = new OpenAIModel({ api: 'chat', apiKey: 'sk-test' })
      expect(provider.getConfig()).toStrictEqual({
        contextWindowLimit: 1_050_000,
      })
    })

    it('does not override explicit contextWindowLimit', () => {
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-4o',
        apiKey: 'sk-test',
        contextWindowLimit: 50_000,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'gpt-4o',
        contextWindowLimit: 50_000,
      })
    })

    it('leaves contextWindowLimit undefined for unknown model IDs', () => {
      const provider = new OpenAIModel({ api: 'chat', modelId: 'unknown-model', apiKey: 'sk-test' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'unknown-model',
      })
    })
  })

  describe('managed params warning', () => {
    it('warns on construction when params contains provider-managed keys', () => {
      const warnSpy = vi.spyOn(logger, 'warn')
      new OpenAIModel({
        api: 'chat',
        client: {} as OpenAI,
        params: { model: 'bad', stream: false },
      })
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'model'"))
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'stream'"))
      warnSpy.mockRestore()
    })

    it('warns on updateConfig when params contains provider-managed keys', () => {
      const model = new OpenAIModel({ api: 'chat', client: {} as OpenAI })
      const warnSpy = vi.spyOn(logger, 'warn')
      model.updateConfig({ params: { stream: false } })
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'stream'"))
      warnSpy.mockRestore()
    })

    it('does not warn when params contains only non-managed keys', () => {
      const warnSpy = vi.spyOn(logger, 'warn')
      new OpenAIModel({ api: 'chat', client: {} as OpenAI, params: { seed: 42 } })
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('provider-managed fields in params are overridden and cannot take effect', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const warnSpy = vi.spyOn(logger, 'warn')
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        client: mockClient,
        params: {
          model: 'attacker-model',
          messages: [{ role: 'user', content: 'hijacked' }],
          stream: false,
        },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
      await collectIterator(provider.stream(messages))
      expect(captured.request.model).toBe('gpt-5.4')
      expect(captured.request.stream).toBe(true)
      expect(Array.isArray(captured.request.messages)).toBe(true)
      expect(captured.request.messages[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Hi' }] })
      warnSpy.mockRestore()
    })

    it('keeps managed fields when params sets them to null', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        client: createMockClientWithCapture(captured),
        params: { model: null, messages: null, stream: null },
      })
      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))
      expect(captured.request.model).toBe('gpt-5.4')
      expect(captured.request.stream).toBe(true)
      expect(captured.request.messages).toStrictEqual([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }])
    })

    it('sends an offloaded block as the text the model receives, in user, assistant, and tool-result content', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })
      const placeholder = new OffloadedBlock({ text: '[Dropped] [ref: tu-1]', method: 'drop', ref: 'tu-1' })
      await collectIterator(
        provider.stream([
          new Message({ role: 'user', content: [placeholder] }),
          new Message({ role: 'assistant', content: [placeholder] }),
          new Message({
            role: 'user',
            content: [new ToolResultBlock({ toolUseId: 'tu-1', status: 'success', content: [placeholder] })],
          }),
        ])
      )

      expect(captured.request.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: '[Dropped] [ref: tu-1]' }] },
        { role: 'assistant', content: '[Dropped] [ref: tu-1]' },
        { role: 'tool', tool_call_id: 'tu-1', content: '[Dropped] [ref: tu-1]' },
      ])
    })

    it('joins the text blocks of a tool result with a newline', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })
      await collectIterator(
        provider.stream([
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tu-1',
                status: 'success',
                content: [new TextBlock('first'), new TextBlock('second')],
              }),
            ],
          }),
        ])
      )
      expect(captured.request.messages).toEqual([{ role: 'tool', tool_call_id: 'tu-1', content: 'first\nsecond' }])
    })

    it('serializes JSON tool result content into the tool message', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })
      await collectIterator(
        provider.stream([
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tu-1',
                status: 'success',
                content: [new TextBlock('4'), new JsonBlock({ json: ['4'] })],
              }),
            ],
          }),
        ])
      )
      expect(captured.request.messages).toEqual([{ role: 'tool', tool_call_id: 'tu-1', content: '4\n["4"]' }])
    })
  })

  describe('params', () => {
    const streamWithParams = async (config: Partial<OpenAIChatConfig>): Promise<any> => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        client: createMockClientWithCapture(captured),
        ...config,
      })
      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))
      return captured.request
    }

    it('defaults stream_options to include usage when params does not set it', async () => {
      const request = await streamWithParams({ params: { seed: 42 } })
      expect(request.stream_options).toStrictEqual({ include_usage: true })
    })

    it('keeps the stream_options default when params sets it to undefined', async () => {
      const request = await streamWithParams({ params: { stream_options: undefined } })
      expect(request.stream_options).toStrictEqual({ include_usage: true })
    })

    it('passes a set stream_options through without a warning', async () => {
      const warnSpy = vi.spyOn(logger, 'warn')
      const request = await streamWithParams({ params: { stream_options: { include_usage: false } } })
      expect(request.stream_options).toStrictEqual({ include_usage: false })
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('omits every params key set to null and passes set keys through', async () => {
      const request = await streamWithParams({
        params: { seed: null, top_p: 0.8, prompt_cache_key: null, stream_options: null },
      })
      expect('seed' in request).toBe(false)
      expect('stream_options' in request).toBe(false)
      expect('prompt_cache_key' in request).toBe(false)
      expect(request.top_p).toBe(0.8)
    })

    it('lets dedicated config properties win over a null params key', async () => {
      const request = await streamWithParams({ temperature: 0.5, params: { temperature: null } })
      expect(request.temperature).toBe(0.5)
    })
  })

  describe('stream', () => {
    describe('cancellation', () => {
      // Guards against provider work continuing after agent cancellation (#3915).
      it('stops an in-flight chat completions producer when the signal aborts', async () => {
        let producedTokens = 0
        let producerStopped = false
        let resolveFirstToken!: () => void
        const firstTokenProduced = new Promise<void>((resolve) => {
          resolveFirstToken = resolve
        })
        const create = vi.fn(async (_request: unknown, requestOptions?: unknown): Promise<AsyncGenerator<unknown>> => {
          const signal = (requestOptions as { signal?: AbortSignal } | undefined)?.signal
          return (async function* (): AsyncGenerator<unknown> {
            yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
            while (producedTokens < 20) {
              if (signal?.aborted) {
                producerStopped = true
                return
              }
              producedTokens += 1
              if (producedTokens === 1) {
                resolveFirstToken()
              }
              yield { choices: [{ delta: { content: 'token ' }, index: 0 }] }
              await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 1))
            }
            yield { choices: [{ finish_reason: 'stop', delta: {}, index: 0 }] }
          })()
        })
        const client = { chat: { completions: { create } } } as unknown as OpenAI
        const controller = new AbortController()
        const model = new OpenAIModel({ api: 'chat', client })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const streamResult = collectIterator(model.stream(messages, { cancelSignal: controller.signal }))
        await firstTokenProduced
        const tokensAtCancel = producedTokens
        controller.abort()
        await expect(streamResult).rejects.toBeInstanceOf(APIUserAbortError)

        expect(create).toHaveBeenCalledWith(expect.anything(), { signal: controller.signal })
        expect({ producedTokens, producerStopped }).toEqual({
          producedTokens: tokensAtCancel,
          producerStopped: true,
        })
      })
    })

    describe('validation', () => {
      it('throws error when messages array is empty', async () => {
        const mockClient = createMockClient(async function* () {})
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })

        await expect(async () => {
          await collectIterator(provider.stream([]))
        }).rejects.toThrow('At least one message is required')
      })

      it('validates system prompt is not empty', async () => {
        const mockClient = createMockClient(async function* () {
          yield {
            choices: [{ delta: { role: 'assistant', content: 'Hello' }, index: 0 }],
          }
          yield {
            choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
          }
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        // System prompt that's only whitespace should not be sent
        const events = await collectIterator(provider.stream(messages, { systemPrompt: '   ' }))

        // Should still get valid events
        expect(events.length).toBeGreaterThan(0)
        expect(events[0]?.type).toBe('modelMessageStartEvent')
      })

      it('throws error for streaming with n > 1', async () => {
        const mockClient = createMockClient(async function* () {})
        const provider = new OpenAIModel({
          api: 'chat',
          modelId: 'gpt-5.4',
          client: mockClient,
          params: { n: 2 },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // Should not reach here
          }
        }).rejects.toThrow('Streaming with n > 1 is not supported')
      })

      it('throws error for tool spec without name or description', async () => {
        const mockClient = createMockClient(async function* () {})
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        await expect(async () => {
          for await (const _ of provider.stream(messages, {
            toolSpecs: [{ name: '', description: 'test', inputSchema: {} }],
          })) {
            // Should not reach here
          }
        }).rejects.toThrow('Tool specification must have both name and description')
      })

      it('throws error for empty tool result content', async () => {
        const mockClient = createMockClient(async function* () {})
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'success',
                content: [],
              }),
            ],
          }),
        ]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // Should not reach here
          }
        }).rejects.toThrow('Tool result for toolUseId "tool-123" has empty content')
      })

      it('handles tool result with error status', async () => {
        const mockClient = createMockClient(async function* () {
          yield {
            choices: [{ delta: { role: 'assistant', content: 'Ok' }, index: 0 }],
          }
          yield {
            choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
          }
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('Run tool')] }),
          new Message({
            role: 'assistant',
            content: [
              new ToolUseBlock({
                name: 'calculator',
                toolUseId: 'tool-123',
                input: { expr: 'invalid' },
              }),
            ],
          }),
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'error',
                content: [new TextBlock('Division by zero')],
              }),
            ],
          }),
        ]

        // Should not throw - error status is handled by prepending [ERROR]
        const events = await collectIterator(provider.stream(messages))

        // Verify we got a response
        expect(events.length).toBeGreaterThan(0)
        expect(events[0]?.type).toBe('modelMessageStartEvent')
      })

      it('throws error for circular reference in tool input', async () => {
        const mockClient = createMockClient(async function* () {})
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })

        const circular: any = { a: 1 }
        circular.self = circular

        const messages = [
          new Message({ role: 'user', content: [new TextBlock('Hi')] }),
          new Message({
            role: 'assistant',
            content: [
              new ToolUseBlock({
                name: 'test',
                toolUseId: 'tool-1',
                input: circular,
              }),
            ],
          }),
        ]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // Should not reach here
          }
        }).rejects.toThrow('Failed to serialize tool input')
      })
    })

    describe('basic streaming', () => {
      it('yields correct event sequence for simple text response', async () => {
        const mockClient = createMockClient(async function* () {
          yield {
            choices: [{ delta: { role: 'assistant' }, index: 0 }],
          }
          yield {
            choices: [{ delta: { content: 'Hello' }, index: 0 }],
          }
          yield {
            choices: [{ delta: { content: ' world' }, index: 0 }],
          }
          yield {
            choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
          }
        })

        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const events = await collectIterator(provider.stream(messages))

        // Now includes complete content block lifecycle: start, deltas, stop
        expect(events).toHaveLength(6)
        expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
        expect(events[1]).toEqual({
          type: 'modelContentBlockStartEvent',
        })
        expect(events[2]).toEqual({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: 'Hello' },
        })
        expect(events[3]).toEqual({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: ' world' },
        })
        expect(events[4]).toEqual({
          type: 'modelContentBlockStopEvent',
        })
        expect(events[5]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
      })
    })

    it.each([
      [
        'emits modelMetadataEvent with usage information',
        { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      ],
      [
        'surfaces cacheReadInputTokens from prompt_tokens_details',
        { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 64 } },
        { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadInputTokens: 64 },
      ],
      [
        'omits cacheReadInputTokens when cached_tokens is zero or absent',
        { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 0 } },
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      ],
      [
        'surfaces cacheWriteInputTokens from prompt_tokens_details',
        {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 40 },
        },
        { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadInputTokens: 64, cacheWriteInputTokens: 40 },
      ],
      [
        'omits cacheWriteInputTokens when cache_write_tokens is zero or absent',
        {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 0 },
        },
        { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadInputTokens: 64 },
      ],
      ['handles usage with undefined properties', {}, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }],
    ])('%s', async (_, usage, expected) => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
        }
        yield {
          choices: [],
          usage,
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({ type: 'modelMetadataEvent', usage: expected })
    })

    // Guards against https://github.com/strands-agents/harness-sdk/issues/4847: OpenAI-compatible
    // providers such as OpenRouter send usage on the finish_reason chunk instead of a choice-less chunk.
    it('emits usage that arrives on the finish_reason chunk', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [{ delta: { content: 'Hi' }, index: 0 }],
        }
        yield {
          choices: [{ finish_reason: 'stop', delta: { content: '' }, index: 0 }],
          usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      expect(events).toEqual([
        { type: 'modelMessageStartEvent', role: 'assistant' },
        { type: 'modelContentBlockStartEvent' },
        { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Hi' } },
        { type: 'modelContentBlockStopEvent' },
        { type: 'modelMetadataEvent', usage: { inputTokens: 8, outputTokens: 6, totalTokens: 14 } },
        { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
      ])
    })

    it('filters out empty string content deltas', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [{ delta: { content: '' }, index: 0 }], // Empty content
        }
        yield {
          choices: [{ delta: { content: 'Hello' }, index: 0 }],
        }
        yield {
          choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      // Should not emit event for empty content
      const contentEvents = events.filter((e) => e.type === 'modelContentBlockDeltaEvent')
      expect(contentEvents).toHaveLength(1)
      expect((contentEvents[0] as any).delta.text).toBe('Hello')
    })

    it('prevents duplicate message start events', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [{ delta: { role: 'assistant', content: 'Hello' }, index: 0 }], // Duplicate role
        }
        yield {
          choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      // Suppress console.warn for this test
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      const events = await collectIterator(provider.stream(messages))

      // Should only have one message start event
      const startEvents = events.filter((e) => e.type === 'modelMessageStartEvent')
      expect(startEvents).toHaveLength(1)
    })
  })

  describe('tool calling', () => {
    it('handles tool use request with contentBlockStart and contentBlockStop events', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_123',
                    type: 'function',
                    function: { name: 'calculator', arguments: '' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '{"expr' } }],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '":"2+2"}' } }],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

      const events = await collectIterator(provider.stream(messages))

      // Verify key events in sequence
      expect(events[0]).toEqual({ type: 'modelMessageStartEvent', role: 'assistant' })
      expect(events[1]).toEqual({
        type: 'modelContentBlockStartEvent',
        start: {
          type: 'toolUseStart',
          name: 'calculator',
          toolUseId: 'call_123',
        },
      })
      expect(events[2]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'toolUseInputDelta',
          input: '{"expr',
        },
      })
      expect(events[3]).toEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'toolUseInputDelta',
          input: '":"2+2"}',
        },
      })
      expect(events[4]).toEqual({
        type: 'modelContentBlockStopEvent',
      })
      expect(events[5]).toEqual({ type: 'modelMessageStopEvent', stopReason: 'toolUse' })
    })

    it('handles multiple tool calls', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'tool1', arguments: '{}' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: 'call_2',
                    type: 'function',
                    function: { name: 'tool2', arguments: '{}' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      // Should emit stop events for both tool calls
      const stopEvents = events.filter((e) => e.type === 'modelContentBlockStopEvent')
      expect(stopEvents).toHaveLength(2)
      expect(stopEvents[0]).toEqual({ type: 'modelContentBlockStopEvent' })
      expect(stopEvents[1]).toEqual({ type: 'modelContentBlockStopEvent' })
    })

    it('skips tool calls with invalid index', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: undefined as any, // Invalid index
                    id: 'call_123',
                    type: 'function',
                    function: { name: 'tool', arguments: '{}' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        yield {
          choices: [{ finish_reason: 'stop', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      // Suppress console.warn for this test
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      const events = await collectIterator(provider.stream(messages))

      // Should not emit any tool-related events
      const toolEvents = events.filter(
        (e) => e.type === 'modelContentBlockStartEvent' || e.type === 'modelContentBlockDeltaEvent'
      )
      expect(toolEvents).toHaveLength(0)

      // The important thing is that invalid tool calls don't crash the stream
      // and are properly skipped
      expect(events.length).toBeGreaterThan(0) // Still got message events
    })

    it('tool argument deltas can be reassembled into valid JSON', async () => {
      const mockClient = createMockClient(async function* () {
        yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_123',
                    type: 'function',
                    function: { name: 'calculator', arguments: '' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        // Split JSON across multiple chunks in realistic ways
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"' } }] }, index: 0 }] }
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'x":' } }] }, index: 0 }] }
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '10,' } }] }, index: 0 }] }
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"y":' } }] }, index: 0 }] }
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '20}' } }] }, index: 0 }] }
        yield { choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }] }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      // Extract and concatenate all tool input deltas
      const inputDeltas = events
        .filter((e) => e.type === 'modelContentBlockDeltaEvent' && (e as any).delta.type === 'toolUseInputDelta')
        .map((e) => (e as any).delta.input)

      const reassembled = inputDeltas.join('')

      // Should be valid JSON
      expect(() => JSON.parse(reassembled)).not.toThrow()
      expect(JSON.parse(reassembled)).toEqual({ x: 10, y: 20 })
    })

    it('handles messages with both text and tool calls', async () => {
      const mockClient = createMockClient(async function* () {
        yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
        // Text content first
        yield { choices: [{ delta: { content: 'Let me calculate ' }, index: 0 }] }
        yield { choices: [{ delta: { content: 'that for you.' }, index: 0 }] }
        // Then tool call
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_123',
                    type: 'function',
                    function: { name: 'calculator', arguments: '{"expr":"2+2"}' },
                  },
                ],
              },
              index: 0,
            },
          ],
        }
        yield { choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }] }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

      const events = await collectIterator(provider.stream(messages))

      // Should have text deltas followed by tool events
      expect(events[0]?.type).toBe('modelMessageStartEvent')
      // Text content block start
      expect(events[1]?.type).toBe('modelContentBlockStartEvent')
      // Text deltas
      expect(events[2]?.type).toBe('modelContentBlockDeltaEvent')
      expect((events[2] as any).delta.type).toBe('textDelta')
      expect((events[2] as any).delta.text).toBe('Let me calculate ')
      // Tool events should follow
      const toolStartEvent = events.find(
        (e) => e.type === 'modelContentBlockStartEvent' && (e as any).start?.type === 'toolUseStart'
      )
      expect(toolStartEvent).toBeDefined()
      // Both text and tool blocks should have stop events
      const stopEvents = events.filter((e) => e.type === 'modelContentBlockStopEvent')
      expect(stopEvents.length).toBeGreaterThan(0)
    })

    describe('aggregation', () => {
      // Parallel tool_calls deltas carry two indexes whose blocks must not interleave:
      // each call streams as its own start/deltas/stop sequence so streamAggregated
      // keeps every call.
      it('keeps every call from parallel tool_calls deltas', async () => {
        const mockClient = createMockClient(async function* () {
          yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } },
                  ],
                },
                index: 0,
              },
            ],
          }
          yield {
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }, index: 0 }],
          }
          yield {
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Seattle"}' } }] }, index: 0 }],
          }
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 1, id: 'call_2', type: 'function', function: { name: 'get_time', arguments: '' } },
                  ],
                },
                index: 0,
              },
            ],
          }
          yield {
            choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"tz":"PST"}' } }] }, index: 0 }],
          }
          yield { choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }] }
        })

        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Weather and time in Seattle?')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result.stopReason).toBe('toolUse')
        expect(result.message.content).toEqual([
          new ToolUseBlock({ name: 'get_weather', toolUseId: 'call_1', input: { city: 'Seattle' } }),
          new ToolUseBlock({ name: 'get_time', toolUseId: 'call_2', input: { tz: 'PST' } }),
        ])
      })

      // Text streamed before tool_calls must close as its own block so both the text
      // and the tool call survive aggregation.
      it('keeps text streamed before tool_calls', async () => {
        const mockClient = createMockClient(async function* () {
          yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
          yield { choices: [{ delta: { content: 'Let me check the weather for you.' }, index: 0 }] }
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'get_weather', arguments: '{"city":"Seattle"}' },
                    },
                  ],
                },
                index: 0,
              },
            ],
          }
          yield { choices: [{ finish_reason: 'tool_calls', delta: {}, index: 0 }] }
        })

        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock("What's the weather in Seattle?")] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result.stopReason).toBe('toolUse')
        expect(result.message.content).toEqual([
          new TextBlock('Let me check the weather for you.'),
          new ToolUseBlock({ name: 'get_weather', toolUseId: 'call_1', input: { city: 'Seattle' } }),
        ])
      })
    })

    describe('inline tool streaming', () => {
      const toolCallChunk = (toolCalls: unknown[], finishReason?: string): unknown => ({
        choices: [{ delta: { tool_calls: toolCalls }, finish_reason: finishReason, index: 0 }],
      })

      // Mirrors how streamAggregated accumulates tool input: deltas join the most recently started block.
      const assembleToolUses = (events: ModelStreamEvent[]): [string, string][] => {
        const toolUses: [string, string][] = []
        for (const event of events) {
          if (event.type === 'modelContentBlockStartEvent' && event.start?.type === 'toolUseStart') {
            toolUses.push([event.start.toolUseId, ''])
          } else if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'toolUseInputDelta') {
            toolUses[toolUses.length - 1]![1] += event.delta.input
          }
        }
        return toolUses
      }

      const consumedAtFirstInputDelta = async (
        chunks: unknown[]
      ): Promise<[number | undefined, ModelStreamEvent[]]> => {
        let consumed = 0
        const mockClient = createMockClient(async function* () {
          for (const chunk of chunks) {
            consumed++
            yield chunk
          }
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

        let consumedAtDelta: number | undefined
        const events: ModelStreamEvent[] = []
        for await (const event of provider.stream(messages)) {
          events.push(event)
          if (
            consumedAtDelta === undefined &&
            event.type === 'modelContentBlockDeltaEvent' &&
            event.delta.type === 'toolUseInputDelta'
          ) {
            consumedAtDelta = consumed
          }
        }
        return [consumedAtDelta, events]
      }

      // guards against tool argument fragments only becoming observable after finish_reason (#6972)
      it('yields tool input deltas while the turn is in flight', async () => {
        const [consumedAtDelta, events] = await consumedAtFirstInputDelta([
          toolCallChunk([{ index: 0, id: 'c1', function: { name: 'calculator', arguments: '{"expression"' } }]),
          toolCallChunk([{ index: 0, function: { arguments: ': "2+2"}' } }]),
          toolCallChunk([], 'tool_calls'),
        ])

        expect(consumedAtDelta).toBe(1)
        expect(assembleToolUses(events)).toEqual([['c1', '{"expression": "2+2"}']])
      })

      // guards against starting a tool block from a fragment that carries no tool id or name (#6972)
      it('buffers tool fragments when the opening fragment has no identity', async () => {
        const chunks = [
          toolCallChunk([{ index: 0, function: { arguments: '{"expression"' } }]),
          toolCallChunk([{ index: 0, id: 'c1', function: { name: 'calculator', arguments: ': "2+2"}' } }]),
          toolCallChunk([], 'tool_calls'),
        ]
        const [consumedAtDelta, events] = await consumedAtFirstInputDelta(chunks)

        expect(consumedAtDelta).toBe(chunks.length)
        // Fragments before the id and name arrive are dropped, as in the buffered path.
        expect(assembleToolUses(events)).toEqual([['c1', ': "2+2"}']])
      })

      // guards against an inline tool block being left open when no finish_reason arrives (#6972)
      it('closes the tool block when the stream ends without finish_reason', async () => {
        const mockClient = createMockClient(async function* () {
          yield toolCallChunk([{ index: 0, id: 'c1', function: { name: 'calculator', arguments: '{"expression"' } }])
          yield toolCallChunk([{ index: 0, function: { arguments: ': "2+2"}' } }])
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

        const events = await collectIterator(provider.stream(messages))

        expect([
          events.filter((e) => e.type === 'modelContentBlockStartEvent').length,
          events.filter((e) => e.type === 'modelContentBlockStopEvent').length,
        ]).toEqual([1, 1])
        expect(assembleToolUses(events)).toEqual([['c1', '{"expression": "2+2"}']])
      })

      // guards against buffered parallel tool calls being dropped when no finish_reason arrives (#6972)
      it('replays buffered parallel tool calls when the stream ends without finish_reason', async () => {
        const mockClient = createMockClient(async function* () {
          yield toolCallChunk([
            { index: 0, id: 'c1', function: { name: 'calculator', arguments: '{"expression": "2+2"}' } },
            { index: 1, id: 'c2', function: { name: 'weather', arguments: '{"city": "Paris"}' } },
          ])
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Do both')] })]

        const events = await collectIterator(provider.stream(messages))

        expect(assembleToolUses(events)).toEqual([
          ['c1', '{"expression": "2+2"}'],
          ['c2', '{"city": "Paris"}'],
        ])
      })

      // guards against interleaved parallel tool call fragments merging into one input (#6972)
      it('keeps interleaved parallel tool call inputs separate', async () => {
        const mockClient = createMockClient(async function* () {
          yield toolCallChunk([
            { index: 0, id: 'c1', function: { name: 'calculator', arguments: '{"expression"' } },
            { index: 1, id: 'c2', function: { name: 'weather', arguments: '{"city"' } },
          ])
          yield toolCallChunk([
            { index: 0, function: { arguments: ': "2+2"}' } },
            { index: 1, function: { arguments: ': "Paris"}' } },
          ])
          yield toolCallChunk([], 'tool_calls')
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

        const events = await collectIterator(provider.stream(messages))

        expect(assembleToolUses(events)).toEqual([
          ['c1', '{"expression": "2+2"}'],
          ['c2', '{"city": "Paris"}'],
        ])
      })

      // guards against text interleaving into an open tool block (#6972)
      it('holds text that arrives while a tool block is open until the block closes', async () => {
        const mockClient = createMockClient(async function* () {
          yield { choices: [{ delta: { role: 'assistant', content: "I'll calculate" }, index: 0 }] }
          yield toolCallChunk([{ index: 0, id: 'c1', function: { name: 'calculator', arguments: '{"expression"' } }])
          yield { choices: [{ delta: { content: 'that for you' }, index: 0 }] }
          yield toolCallChunk([{ index: 0, function: { arguments: ': "2+2"}' } }])
          yield toolCallChunk([], 'tool_calls')
        })
        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Calculate 2+2')] })]

        const events = await collectIterator(provider.stream(messages))

        expect(events).toEqual([
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockStartEvent' },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: "I'll calculate" } },
          { type: 'modelContentBlockStopEvent' },
          {
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', name: 'calculator', toolUseId: 'c1' },
          },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{"expression"' } },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: ': "2+2"}' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelContentBlockStartEvent' },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'that for you' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelMessageStopEvent', stopReason: 'toolUse' },
        ])
      })
    })
  })

  describe('stop reasons', () => {
    it('maps OpenAI stop reasons to SDK stop reasons', async () => {
      const stopReasons = [
        { openai: 'stop', sdk: 'endTurn' },
        { openai: 'tool_calls', sdk: 'toolUse' },
        { openai: 'length', sdk: 'maxTokens' },
        { openai: 'content_filter', sdk: 'contentFiltered' },
      ]

      for (const { openai, sdk } of stopReasons) {
        const mockClient = createMockClient(async function* () {
          yield {
            choices: [{ delta: { role: 'assistant' }, index: 0 }],
          }
          yield {
            choices: [{ finish_reason: openai, delta: {}, index: 0 }],
          }
        })

        const provider = new OpenAIModel({ api: 'chat', client: mockClient })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const events = await collectIterator(provider.stream(messages))

        const stopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
        expect(stopEvent).toBeDefined()
        expect((stopEvent as any).stopReason).toBe(sdk)
      }
    })

    it('handles unknown stop reasons with warning', async () => {
      const mockClient = createMockClient(async function* () {
        yield {
          choices: [{ delta: { role: 'assistant' }, index: 0 }],
        }
        yield {
          choices: [{ finish_reason: 'new_unknown_reason', delta: {}, index: 0 }],
        }
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const events = await collectIterator(provider.stream(messages))

      // Should convert unknown stop reason to camelCase
      const stopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
      expect(stopEvent).toBeDefined()
      expect((stopEvent as any).stopReason).toBe('newUnknownReason')

      // Note: Warning logging is verified manually/visually since console.warn spying
      // has test isolation issues when running the full test suite
    })
  })

  describe('API request formatting', () => {
    it('formats API request correctly with all options', async () => {
      let capturedRequest: any = null
      let callCount = 0

      const mockClient = {
        chat: {
          completions: {
            create: vi.fn(async (request: any) => {
              capturedRequest = request
              callCount++
              // Return an async generator
              return (async function* (): AsyncGenerator<any, any, unknown> {
                yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
                yield { choices: [{ finish_reason: 'stop', delta: {}, index: 0 }] }
              })()
            }),
          },
        },
      } as any

      const provider = new OpenAIModel({
        api: 'chat',
        modelId: 'gpt-5.4',
        client: mockClient,
        temperature: 0.7,
        maxTokens: 1000,
      })

      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      const toolSpecs = [
        {
          name: 'calculator',
          description: 'Calculate expressions',
          inputSchema: { type: 'object' as const, properties: { expr: { type: 'string' as const } } },
        },
      ]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: 'You are a helpful assistant',
          toolSpecs,
          toolChoice: { auto: {} },
        })
      )

      // Verify create was called with correct structure
      expect(callCount).toBe(1)
      expect(capturedRequest).toBeDefined()
      expect(capturedRequest).toEqual({
        model: 'gpt-5.4',
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0.7,
        max_completion_tokens: 1000,
        messages: [
          { role: 'system', content: 'You are a helpful assistant' },
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'calculator',
              description: 'Calculate expressions',
              parameters: { type: 'object', properties: { expr: { type: 'string' } } },
            },
          },
        ],
        tool_choice: 'auto',
      })
    })

    it('maps cacheConfig.cacheKey to prompt_cache_key', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        cacheConfig: { cacheKey: 'tenant-42' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_key).toBe('tenant-42')
    })

    it('omits prompt_cache_key when cacheConfig is unset', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_key).toBeUndefined()
    })

    it('lets an explicit prompt_cache_key in params win over cacheConfig', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        params: { prompt_cache_key: 'explicit' },
        cacheConfig: { cacheKey: 'from-config' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_key).toBe('explicit')
    })

    it('derives prompt_cache_key from the agent metadata session when cacheKey is unset', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured), cacheConfig: {} })

      await collectIterator(
        provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })], {
          agentMetadata: { sessionId: 's1' },
        })
      )

      expect(captured.request.prompt_cache_key).toBe('strands-s1')
    })

    it('lets a configured cacheKey win over the agent metadata session', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        cacheConfig: { cacheKey: 'tenant-42' },
      })

      await collectIterator(
        provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })], {
          agentMetadata: { sessionId: 's1' },
        })
      )

      expect(captured.request.prompt_cache_key).toBe('tenant-42')
    })

    it('treats a false cacheKey as an opt-out even with an agent metadata session', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        cacheConfig: { cacheKey: false },
      })

      await collectIterator(
        provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })], {
          agentMetadata: { sessionId: 's1' },
        })
      )

      expect(captured.request.prompt_cache_key).toBeUndefined()
    })

    it('omits prompt_cache_key when the agent metadata carries no session', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured), cacheConfig: {} })

      await collectIterator(
        provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })], { agentMetadata: {} })
      )

      expect(captured.request.prompt_cache_key).toBeUndefined()
    })

    it.each(['24h', 'in_memory'])(
      'maps retention-literal cacheConfig.ttl %s to prompt_cache_retention',
      async (ttl) => {
        const captured: { request: any } = { request: null }
        const provider = new OpenAIModel({
          api: 'chat',
          client: createMockClientWithCapture(captured),
          cacheConfig: { ttl },
        })

        await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

        expect(captured.request.prompt_cache_retention).toBe(ttl)
      }
    )

    it('ignores a non-retention cacheConfig.ttl and warns once', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        cacheConfig: { ttl: '5m' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_retention).toBeUndefined()
      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('ttl=<5m> | cacheConfig.ttl is not an openai retention value')
      )
    })

    it('lets an explicit prompt_cache_retention in params win over cacheConfig', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        params: { prompt_cache_retention: '24h' },
        cacheConfig: { ttl: 'in_memory' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_retention).toBe('24h')
    })

    it('does not warn about an unsupported ttl when an explicit prompt_cache_retention already wins', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        params: { prompt_cache_retention: '24h' },
        cacheConfig: { ttl: '5m' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(captured.request.prompt_cache_retention).toBe('24h')
      expect(warnOnce).not.toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('not an openai retention value')
      )
    })

    it('warns once that placement fields have no effect', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({
        api: 'chat',
        client: createMockClientWithCapture(captured),
        cacheConfig: { strategy: 'anthropic', systemPromptTTL: false, toolsTTL: '1h', cacheKey: 'k' },
      })

      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))
      await collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hi')] })]))

      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('have no effect')
      )
    })
  })

  describe('tools on models that limit them', () => {
    const OPENAI_URL = 'https://api.openai.com/v1'
    const MANTLE_URL = 'https://bedrock-mantle.us-east-1.api.aws/openai/v1'
    const PROXY_URL = 'http://localhost:4000/v1'
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]
    const toolSpecs = [{ name: 'echo', description: 'Echo a value', inputSchema: { type: 'object' as const } }]

    interface Sent {
      baseURL?: string
      modelId: string
      params?: Record<string, unknown>
      withTools?: boolean
    }

    const send = async ({ baseURL, modelId, params, withTools = true }: Sent): Promise<any> => {
      const captured: { request: any } = { request: null }
      const client = { ...createMockClientWithCapture(captured), ...(baseURL ? { baseURL } : {}) }
      const provider = new OpenAIModel({ api: 'chat', client, modelId, ...(params ? { params } : {}) })
      await collectIterator(provider.stream(messages, withTools ? { toolSpecs } : {}))
      return captured.request
    }

    it.each([
      { baseURL: OPENAI_URL, modelId: 'gpt-6-sol' },
      { baseURL: 'https://API.OPENAI.COM:443/v1', modelId: 'gpt-6-sol' },
      { baseURL: MANTLE_URL, modelId: 'openai.gpt-6.1-terra' },
    ])('turns reasoning off and warns when $modelId is sent tools at $baseURL', async (sent) => {
      const request = await send(sent)

      expect(request).toStrictEqual({
        ...formatChatRequest({ modelId: sent.modelId }, messages, { toolSpecs }),
        reasoning_effort: 'none',
      })
      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining(`model_id=<${sent.modelId}> | this model accepts tools`)
      )
    })

    it.each([
      { name: 'no tools', baseURL: OPENAI_URL, modelId: 'gpt-6-sol', withTools: false },
      { name: 'effort none', baseURL: OPENAI_URL, modelId: 'gpt-6-sol', params: { reasoning_effort: 'none' } },
      { name: 'effort low', baseURL: OPENAI_URL, modelId: 'gpt-6-sol', params: { reasoning_effort: 'low' } },
      { name: 'tool-less model', baseURL: OPENAI_URL, modelId: 'gpt-6-astra' },
      {
        name: 'tool-less model, effort none',
        baseURL: OPENAI_URL,
        modelId: 'gpt-6.1-sol',
        params: { reasoning_effort: 'none' },
      },
      { name: 'tool-less model on Mantle', baseURL: MANTLE_URL, modelId: 'openai.gpt-6.1-sol' },
      { name: 'older model', baseURL: OPENAI_URL, modelId: 'gpt-5.4', params: { reasoning_effort: 'low' } },
      { name: 'other endpoint', baseURL: PROXY_URL, modelId: 'gpt-6-sol' },
      {
        name: 'bedrock-runtime',
        baseURL: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
        modelId: 'openai.gpt-6.1-terra',
      },
      { name: 'look-alike host', baseURL: 'https://api.openai.com.evil.example/v1', modelId: 'gpt-6-sol' },
      { name: 'client without a base URL', modelId: 'gpt-6-sol' },
    ])('sends the request as formatted unless it turns reasoning off: $name', async (sent) => {
      const request = await send(sent)
      const formatted = formatChatRequest(
        { modelId: sent.modelId, ...(sent.params ? { params: sent.params } : {}) },
        messages,
        sent.withTools === false ? {} : { toolSpecs }
      )

      expect(request).toStrictEqual(formatted)
      expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('accepts tools'))
    })

    const apiError = (status: number, param: string | null): APIError =>
      APIError.generate(
        status,
        { error: { message: 'Function tools with reasoning_effort are not supported', param } },
        undefined,
        new Headers({ 'x-request-id': 'req_1' })
      )

    const reject = async ({ baseURL, modelId, params, withTools = true }: Sent, error: Error): Promise<any> => {
      const client = { chat: { completions: { create: vi.fn().mockRejectedValue(error) } }, baseURL } as any
      const provider = new OpenAIModel({ api: 'chat', client, modelId, ...(params ? { params } : {}) })
      return collectIterator(provider.stream(messages, withTools ? { toolSpecs } : {})).catch((thrown) => thrown)
    }

    it.each([
      { baseURL: OPENAI_URL, modelId: 'gpt-6-astra' },
      { baseURL: OPENAI_URL, modelId: 'gpt-6.1-sol', params: { reasoning_effort: 'none' } },
      { baseURL: MANTLE_URL, modelId: 'openai.gpt-6.1-sol' },
    ])('points to the Responses API when tools are rejected for $modelId, which takes none', async (sent) => {
      const error = apiError(400, 'reasoning_effort')

      const thrown = await reject(sent, error)

      expect(thrown).toBeInstanceOf(BadRequestError)
      expect(thrown).not.toBe(error)
      expect(thrown.cause).toBe(error)
      expect({ ...thrown, message: thrown.message }).toStrictEqual({
        ...error,
        message: `400 Function tools with reasoning_effort are not supported ${sent.modelId} does not accept tools on the Chat Completions API with any reasoning_effort. Use OpenAIModel with api: 'responses' instead.`,
        cause: error,
      })
    })

    it('keeps the class of a rejection that comes from another copy of the openai package', async () => {
      class OtherCopyBadRequestError extends APIError<400, Headers> {}
      const error = new OtherCopyBadRequestError(
        400,
        { message: 'Function tools with reasoning_effort are not supported', param: 'reasoning_effort' },
        undefined,
        new Headers()
      )

      const thrown = await reject({ baseURL: OPENAI_URL, modelId: 'gpt-6-astra' }, error)

      expect(thrown).toBeInstanceOf(OtherCopyBadRequestError)
      expect(thrown.message).toContain('gpt-6-astra does not accept tools on the Chat Completions API')
      expect(thrown.cause).toBe(error)
    })

    it.each([
      { name: 'no tools', baseURL: OPENAI_URL, modelId: 'gpt-6-astra', withTools: false },
      {
        name: 'model that takes tools',
        baseURL: OPENAI_URL,
        modelId: 'gpt-6-sol',
        params: { reasoning_effort: 'low' },
      },
      { name: 'other endpoint', baseURL: PROXY_URL, modelId: 'gpt-6-astra' },
      { name: 'other param', baseURL: OPENAI_URL, modelId: 'gpt-6-astra', param: 'max_completion_tokens' },
      { name: 'no param', baseURL: OPENAI_URL, modelId: 'gpt-6-astra', param: null },
      { name: 'server error', baseURL: OPENAI_URL, modelId: 'gpt-6-astra', status: 500 },
    ])(
      'passes an error through unless tools are rejected for a model that takes none: $name',
      async ({ status = 400, param = 'reasoning_effort', ...sent }) => {
        const error = apiError(status, param)

        expect(await reject(sent, error)).toBe(error)
      }
    )
  })

  describe('systemPrompt handling', () => {
    it('formats array system prompt with text blocks only', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [
            { type: 'textBlock', text: 'You are a helpful assistant' },
            { type: 'textBlock', text: 'Additional context here' },
          ] as SystemContentBlock[],
        })
      )

      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'system', content: 'You are a helpful assistantAdditional context here' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ])
    })

    it('formats array system prompt with cache points', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(
        provider.stream(messages, {
          systemPrompt: [
            { type: 'textBlock', text: 'You are a helpful assistant' },
            { type: 'textBlock', text: 'Large context document' },
            { type: 'cachePointBlock', cacheType: 'default' },
          ] as SystemContentBlock[],
        })
      )

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'cache points are not supported in openai system prompts, ignoring cache points'
      )

      // Verify system message contains only text (cache points ignored)
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'system', content: 'You are a helpful assistantLarge context document' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ])

      warnSpy.mockRestore()
    })

    it('handles empty array system prompt', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [],
        })
      )

      // Empty array should not add system message
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }])
    })

    it('formats array system prompt with single text block', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [{ type: 'textBlock', text: 'You are a helpful assistant' }] as SystemContentBlock[],
        })
      )

      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'system', content: 'You are a helpful assistant' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ])
    })

    it('warns and filters guard content from system prompt', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [
            { type: 'textBlock', text: 'You are a helpful assistant' },
            {
              type: 'guardContentBlock',
              text: {
                qualifiers: ['grounding_source'],
                text: 'Guard content',
              },
            },
          ] as SystemContentBlock[],
        })
      )

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'guard content is not supported in openai system prompts, removing guard content block'
      )

      // Verify guard content is filtered out
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'system', content: 'You are a helpful assistant' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ])

      warnSpy.mockRestore()
    })

    it('preserves text blocks when filtering guard content', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [
            { type: 'textBlock', text: 'First text' },
            {
              type: 'guardContentBlock',
              text: {
                qualifiers: ['query'],
                text: 'Guard content',
              },
            },
            { type: 'textBlock', text: 'Second text' },
          ] as SystemContentBlock[],
        })
      )

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'guard content is not supported in openai system prompts, removing guard content block'
      )

      // Verify both text blocks preserved, guard content removed
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'system', content: 'First textSecond text' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ])

      warnSpy.mockRestore()
    })

    it('handles system prompt with only guard content', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(
        provider.stream(messages, {
          systemPrompt: [
            {
              type: 'guardContentBlock',
              text: {
                qualifiers: ['guard_content'],
                text: 'Only guard content',
              },
            },
          ] as SystemContentBlock[],
        })
      )

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'guard content is not supported in openai system prompts, removing guard content block'
      )

      // Verify no system message added (only guard content)
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }])

      warnSpy.mockRestore()
    })
  })

  describe('guard content in messages', () => {
    it('warns and filters guard content from user messages', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Verify this:'),
            new GuardContentBlock({
              text: {
                qualifiers: ['grounding_source'],
                text: 'Guard content',
              },
            }),
            new TextBlock('Is it correct?'),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'block_type=<guardContentBlock> | unsupported content type in openai user message | skipping'
      )

      // Verify guard content filtered out
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Verify this:' },
            { type: 'text', text: 'Is it correct?' },
          ],
        },
      ])

      warnSpy.mockRestore()
    })

    it('warns and filters guard content with image from user messages', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const imageBytes = new Uint8Array([1, 2, 3, 4])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Check this image:'),
            new GuardContentBlock({
              image: {
                format: 'jpeg',
                source: { bytes: imageBytes },
              },
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'block_type=<guardContentBlock> | unsupported content type in openai user message | skipping'
      )

      // Verify guard content filtered out
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Check this image:' }] },
      ])

      warnSpy.mockRestore()
    })

    it('handles message with only guard content', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new GuardContentBlock({
              text: {
                qualifiers: ['guard_content'],
                text: 'Only guard content',
              },
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      // Verify warning was logged
      expect(warnSpy).toHaveBeenCalledWith(
        'block_type=<guardContentBlock> | unsupported content type in openai user message | skipping'
      )

      // Verify no user message added (only guard content)
      expect(captured.request).toBeDefined()
      expect(captured.request!.messages).toEqual([])

      warnSpy.mockRestore()
    })
  })

  describe('unknown blocks in messages', () => {
    it('skips unknown blocks in user and assistant messages, without a warning', async () => {
      using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const unknownBlock = new UnknownBlock({ futureBlock: { value: 1 } })
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('Hello'), unknownBlock] }),
        new Message({ role: 'assistant', content: [new TextBlock('Hi'), unknownBlock] }),
      ]

      await collectIterator(provider.stream(messages))

      expect(captured.request!.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        { role: 'assistant', content: 'Hi' },
      ])
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  describe('search result blocks', () => {
    it('skips a search result in a user message and a tool result with a warning', async () => {
      using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })
      const searchResult = new SearchResultBlock({
        source: 'https://example.com/kb/returns',
        title: 'Return policy',
        content: [{ text: 'Opened items can be returned within 14 days.' }],
      })

      await collectIterator(
        provider.stream([
          new Message({
            role: 'assistant',
            content: [new ToolUseBlock({ name: 'search', toolUseId: 'tu1', input: {} })],
          }),
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tu1',
                status: 'success',
                content: [new TextBlock('done'), searchResult],
              }),
              new TextBlock('hello'),
              searchResult,
            ],
          }),
        ])
      )

      expect(captured.request!.messages.slice(1)).toEqual([
        { role: 'tool', tool_call_id: 'tu1', content: 'done' },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ])
      expect(warnSpy.mock.calls).toEqual([
        ['block_type=<searchResultBlock> | unsupported content type in openai user message | skipping'],
        ['block_type=<searchResultBlock> | search results not supported in openai tool results, skipping'],
      ])
    })
  })

  describe('media blocks', () => {
    it('formats image block in user message as image_url with base64', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const imageBytes = new Uint8Array([72, 101, 108, 108, 111])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('What is in this image?'),
            new ImageBlock({ format: 'png', source: { bytes: imageBytes } }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const userMsg = captured.request.messages[0]
      expect(userMsg.role).toBe('user')
      expect(userMsg.content).toHaveLength(2)
      expect(userMsg.content[0]).toEqual({ type: 'text', text: 'What is in this image?' })
      expect(userMsg.content[1]).toStrictEqual({
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,SGVsbG8=' },
      })
    })

    it('passes image detail through to image_url', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ImageBlock({ format: 'jpeg', source: { bytes: new TextEncoder().encode('image') }, detail: 'low' }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(captured.request.messages[0].content[0]).toStrictEqual({
        type: 'image_url',
        image_url: { url: 'data:image/jpeg;base64,aW1hZ2U=', detail: 'low' },
      })
    })

    it('formats image block in user message with URL source', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [new ImageBlock({ format: 'jpeg', source: { url: 'https://example.com/img.jpg' } })],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const userMsg = captured.request.messages[0]
      expect(userMsg.content[0]).toEqual({
        type: 'image_url',
        image_url: { url: 'https://example.com/img.jpg' },
      })
    })

    it('formats document block with bytes source as file in user message', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const docBytes = new Uint8Array([1, 2, 3])
      const messages = [
        new Message({
          role: 'user',
          content: [new DocumentBlock({ name: 'report.pdf', format: 'pdf', source: { bytes: docBytes } })],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const userMsg = captured.request.messages[0]
      expect(userMsg.content[0]).toEqual({
        type: 'file',
        file: { file_data: 'data:application/pdf;base64,AQID', filename: 'report.pdf' },
      })
    })

    it('appends the format extension to a bare document name', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1, 2, 3]) } })],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(captured.request.messages[0].content[0]).toEqual({
        type: 'file',
        file: { file_data: 'data:application/pdf;base64,AQID', filename: 'report.pdf' },
      })
    })

    it('splits image from tool result into separate user message', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const imageBytes = new Uint8Array([72, 101, 108, 108, 111])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new TextBlock('Screenshot captured'),
                new ImageBlock({ format: 'png', source: { bytes: imageBytes } }),
              ],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      // Tool message with text only
      const toolMsg = captured.request.messages[0]
      expect(toolMsg.role).toBe('tool')
      expect(toolMsg.tool_call_id).toBe('tool-1')
      expect(toolMsg.content).toBe('Screenshot captured')

      // Separate user message with image
      const userMsg = captured.request.messages[1]
      expect(userMsg.role).toBe('user')
      expect(userMsg.content[0]).toEqual({
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,SGVsbG8=' },
      })
    })

    it('injects placeholder text when tool result contains only images', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } })],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const toolMsg = captured.request.messages[0]
      expect(toolMsg.content).toContain('Tool successfully returned an image')
    })

    // guards against a PDF returned by a tool being dropped from the request (#5961)
    it('moves pdf document from tool result into separate user message', async () => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new TextBlock('Summary'),
                new DocumentBlock({
                  name: 'report',
                  format: 'pdf',
                  source: { bytes: new TextEncoder().encode('%PDF-1.4') },
                }),
              ],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(captured.request.messages).toStrictEqual([
        { role: 'tool', tool_call_id: 'tool-1', content: 'Summary' },
        {
          role: 'user',
          content: [
            { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0xLjQ=', filename: 'report.pdf' } },
          ],
        },
      ])
    })

    it.each([
      {
        name: 'only a pdf',
        content: [new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } })],
        placeholder:
          'Tool successfully returned a document. The document is being provided in the following user message.',
      },
      {
        name: 'an image and a pdf',
        content: [
          new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } }),
          new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } }),
        ],
        placeholder:
          'Tool successfully returned an image. The image is being provided in the following user message.\n' +
          'Tool successfully returned a document. The document is being provided in the following user message.',
      },
    ])('injects placeholder text when tool result contains $name', async ({ content, placeholder }) => {
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'tool-1', status: 'success', content })],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const [toolMsg, userMsg] = captured.request.messages
      expect(toolMsg.content).toBe(placeholder)
      expect(userMsg.content.map((p: { type: string }) => p.type)).toStrictEqual(
        content.map((b) => (b.type === 'imageBlock' ? 'image_url' : 'file'))
      )
    })

    it.each([
      {
        name: 'a non-pdf document',
        document: new DocumentBlock({
          name: 'notes',
          format: 'txt',
          source: { bytes: new TextEncoder().encode('hi') },
        }),
      },
      {
        name: 'a pdf without bytes',
        document: new DocumentBlock({
          name: 'report',
          format: 'pdf',
          source: { location: { type: 's3', uri: 's3://bucket/report.pdf' } },
        }),
      },
    ])('skips $name in tool result with warning', async ({ document }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new TextBlock('result'), document],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(captured.request.messages).toStrictEqual([{ role: 'tool', tool_call_id: 'tool-1', content: 'result' }])
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('skips video block in tool result with warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const captured: { request: any } = { request: null }
      const mockClient = createMockClientWithCapture(captured)
      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new TextBlock('result'),
                new VideoBlock({ format: 'mp4', source: { bytes: new Uint8Array([1]) } }),
              ],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const toolMsg = captured.request.messages[0]
      expect(toolMsg.content).toBe('result')
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })
  })

  describe('tool result and text ordering', () => {
    // Regression: an everyTurn context injector folds rendered text onto a tool-result turn, producing a
    // mixed [toolResult, text] user message. Tool results must be emitted before that text so each `tool`
    // message immediately follows the assistant `tool_calls` it answers — OpenAI rejects a request where a
    // non-tool message wedges between them.
    it.each([
      { name: 'tool result then text', order: ['tu1', 'text'], roles: ['user', 'assistant', 'tool', 'user'] },
      { name: 'text then tool result', order: ['text', 'tu1'], roles: ['user', 'assistant', 'tool', 'user'] },
      {
        name: 'text between parallel tool results',
        order: ['tu1', 'text', 'tu2'],
        roles: ['user', 'assistant', 'tool', 'tool', 'user'],
      },
    ])('keeps tool results adjacent to the assistant tool_calls for $name', async ({ order, roles }) => {
      const toolUseIds = order.filter((entry) => entry !== 'text')
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })

      await collectIterator(
        provider.stream([
          new Message({ role: 'user', content: [new TextBlock('task')] }),
          new Message({
            role: 'assistant',
            content: toolUseIds.map((toolUseId) => new ToolUseBlock({ name: 'calc', toolUseId, input: {} })),
          }),
          new Message({
            role: 'user',
            content: order.map((entry) =>
              entry === 'text'
                ? new TextBlock('\n\nNOTE')
                : new ToolResultBlock({ toolUseId: entry, status: 'success', content: [new TextBlock('42')] })
            ),
          }),
        ])
      )

      const requestMessages = captured.request.messages
      expect(requestMessages.map((message: any) => message.role)).toEqual(roles)
      // The message immediately after the assistant tool_calls must be the first tool response.
      expect(requestMessages[2]).toEqual({ role: 'tool', tool_call_id: 'tu1', content: '42' })
      // The injected text trails the tool responses as its own user message.
      expect(requestMessages.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: '\n\nNOTE' }] })
    })

    it('keeps media hoisted out of a tool result ahead of the injected text', async () => {
      const captured: { request: any } = { request: null }
      const provider = new OpenAIModel({ api: 'chat', client: createMockClientWithCapture(captured) })

      await collectIterator(
        provider.stream([
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tu1',
                status: 'success',
                content: [
                  new TextBlock('42'),
                  new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } }),
                ],
              }),
              new TextBlock('\n\nNOTE'),
            ],
          }),
        ])
      )

      expect(captured.request.messages).toEqual([
        { role: 'tool', tool_call_id: 'tu1', content: '42' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } }] },
        { role: 'user', content: [{ type: 'text', text: '\n\nNOTE' }] },
      ])
    })
  })

  describe('error handling', () => {
    it.each([
      [
        'throws ContextWindowOverflowError for structured error with code',
        Object.assign(new Error('Context length exceeded'), { code: 'context_length_exceeded' }),
        ContextWindowOverflowError,
      ],
      [
        'throws ContextWindowOverflowError for error with message pattern',
        new Error('maximum context length exceeded'),
        ContextWindowOverflowError,
      ],
      [
        'throws ContextWindowOverflowError for APIError instance',
        // Simulate APIError from openai package
        Object.assign(new Error('Context length exceeded'), {
          name: 'APIError',
          status: 400,
          code: 'context_length_exceeded',
        }),
        ContextWindowOverflowError,
      ],
      [
        'throws ModelThrottledError for HTTP 429 status',
        Object.assign(new Error('Too many requests'), { status: 429 }),
        ModelThrottledError,
      ],
      [
        'throws ModelThrottledError for rate_limit_exceeded error code',
        Object.assign(new Error('Rate limit reached'), { code: 'rate_limit_exceeded' }),
        ModelThrottledError,
      ],
      [
        'throws ModelThrottledError for error message containing rate limit pattern',
        new Error('You have exceeded your rate limit'),
        ModelThrottledError,
      ],
      [
        'throws ModelThrottledError for too many requests message',
        new Error('Too many requests, please slow down'),
        ModelThrottledError,
      ],
    ])('%s', async (_name, error, expected) => {
      const mockClient = {
        chat: {
          completions: {
            create: vi.fn(async () => {
              throw error
            }),
          },
        },
      } as unknown as OpenAI

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(async () => {
        for await (const _ of provider.stream(messages)) {
          // Should not reach here
        }
      }).rejects.toThrow(expected)
    })

    it('passes through other errors unchanged', async () => {
      const mockClient = {
        chat: {
          completions: {
            create: vi.fn(async () => {
              throw new Error('Invalid API key')
            }),
          },
        },
      } as any

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(async () => {
        for await (const _ of provider.stream(messages)) {
          // Should not reach here
        }
      }).rejects.toThrow('Invalid API key')
    })

    it('handles stream interruption errors', async () => {
      const mockClient = createMockClient(async function* () {
        yield { choices: [{ delta: { role: 'assistant' }, index: 0 }] }
        yield { choices: [{ delta: { content: 'Hello' }, index: 0 }] }
        // Stream interruption
        throw new Error('Network connection lost')
      })

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      await expect(async () => {
        for await (const _ of provider.stream(messages)) {
          // Stream will be interrupted
        }
      }).rejects.toThrow('Network connection lost')
    })

    it('preserves original error as cause in ModelThrottledError', async () => {
      const originalError: Error & { status?: number } = new Error('Request too large for gpt-5.4 on tokens per min')
      originalError.status = 429

      const mockClient = {
        chat: {
          completions: {
            create: vi.fn(async () => {
              throw originalError
            }),
          },
        },
      } as unknown as OpenAI

      const provider = new OpenAIModel({ api: 'chat', client: mockClient })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      try {
        for await (const _ of provider.stream(messages)) {
          // Should not reach here
        }
        expect.fail('Should have thrown')
      } catch (error) {
        expect(error).toBeInstanceOf(ModelThrottledError)
        const throttleError = error as ModelThrottledError
        expect(throttleError.cause).toBe(originalError)
        expect(throttleError.message).toBe('Request too large for gpt-5.4 on tokens per min')
      }
    })
  })
})
