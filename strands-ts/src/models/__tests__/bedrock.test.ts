import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  CountTokensCommand,
  ValidationException,
  type ConverseStreamCommandInput,
} from '@aws-sdk/client-bedrock-runtime'
import { isNode } from '../../__fixtures__/environment.js'
import { Agent } from '../../agent/agent.js'
import { BedrockModel } from '../bedrock.js'
import type { BedrockClient, BedrockModelOptions } from '../bedrock.js'
import { ContextWindowOverflowError, ModelNetworkError, ModelThrottledError } from '../../errors.js'
import {
  Message,
  ReasoningBlock,
  ToolUseBlock,
  ToolResultBlock,
  JsonBlock,
  ToolReferenceBlock,
  UnknownBlock,
} from '../../types/messages.js'
import type { SystemContentBlock } from '../../types/messages.js'
import { TextBlock, GuardContentBlock, CachePointBlock, InjectedBlock } from '../../types/messages.js'
import { AudioBlock, ImageBlock, VideoBlock, DocumentBlock } from '../../types/media.js'
import { CitationsBlock } from '../../types/citations.js'
import type { StreamOptions } from '../model.js'
import { collectGenerator, collectIterator } from '../../__fixtures__/model-test-helpers.js'
import { anyTrackingId, thinkingHistory } from '../../__fixtures__/message-helpers.js'
import { NOOP_TOOL_SPEC } from '../../tools/noop-tool.js'
import { warnOnce } from '../../logging/warn-once.js'
import { logger } from '../../logging/logger.js'
import { z } from 'zod'
import { clearStructuredOutputSupport, toNativeOutputSchema } from '../native-output.js'
import { zodSchemaToJsonSchema } from '../../tools/zod-utils.js'
import { createRetrievalTool } from '../../context-manager/retrieval-tool.js'
import { Archive } from '../../context-manager/archive.js'
import {
  pinContextTool,
  summarizeContextTool,
  truncateContextTool,
} from '../../context-manager/modes/agentic/agentic-context.js'
import { ContextOffloader } from '../../vended-plugins/context-offloader/plugin.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'

/**
 * Helper function to mock BedrockRuntimeClient implementation with customizable config.
 * @param options - Optional configuration for mock region, useFipsEndpoint, and send functions
 */
function mockBedrockClientImplementation(options?: {
  region?: () => Promise<string>
  useFipsEndpoint?: () => Promise<boolean>
  send?: (...args: unknown[]) => Promise<unknown>
}): void {
  const mockSend = vi.fn(
    options?.send ??
      (async () => {
        throw new Error('send() not mocked - specify send option if needed')
      })
  )

  vi.mocked(BedrockRuntimeClient).mockImplementation(function (...args: unknown[]) {
    // Extract region from constructor args if provided
    const clientConfig = (args[0] as { region?: string } | undefined) ?? {}
    const configuredRegion = clientConfig.region

    const mockRegion = vi.fn(
      options?.region ??
        (async () => {
          // If region was explicitly configured in constructor, return it; otherwise return default
          if (configuredRegion) return configuredRegion
          return 'us-east-1'
        })
    )
    const mockUseFipsEndpoint = vi.fn(options?.useFipsEndpoint ?? (async () => false))

    return {
      send: mockSend,
      middlewareStack: { add: vi.fn() },
      config: {
        region: mockRegion,
        useFipsEndpoint: mockUseFipsEndpoint,
      },
    } as never
  } as never)
}

/**
 * Helper function to setup mock send with custom stream generator.
 */
function setupMockSend(streamGenerator: () => AsyncGenerator<unknown>): void {
  vi.clearAllMocks()
  const mockSend = vi.fn(async (): Promise<{ stream: AsyncIterable<unknown> }> => ({
    stream: streamGenerator(),
  }))
  mockBedrockClientImplementation({ send: mockSend })
}

// Mock the AWS SDK
vi.mock('@aws-sdk/client-bedrock-runtime', async (importOriginal) => {
  const originalModule = await importOriginal<typeof import('@aws-sdk/client-bedrock-runtime')>()

  // Mock command classes that the code under test will instantiate
  const ConverseStreamCommand = vi.fn()
  const ConverseCommand = vi.fn()

  const mockSend = vi.fn(async (command: unknown) => {
    // Check which constructor was used to create the command object
    if (command instanceof ConverseStreamCommand) {
      // Return a streaming response
      return {
        stream: (async function* (): AsyncGenerator<unknown> {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'end_turn' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              metrics: { latencyMs: 100 },
            },
          }
        })(),
      }
    }

    if (command instanceof ConverseCommand) {
      // Return a non-streaming (full) response for the non-streaming API
      return {
        output: {
          message: {
            role: 'assistant',
            content: [{ text: 'Hello' }],
          },
        },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        metrics: { latencyMs: 100 },
      }
    }

    throw new Error('Unhandled command type in mock')
  })

  // Create a mock CountTokensCommand class
  const CountTokensCommand = vi.fn()

  // Create a mock ValidationException class
  class MockValidationException extends Error {
    constructor(opts: { message: string; $metadata: Record<string, unknown> }) {
      super(opts.message)
      this.name = 'ValidationException'
    }
  }

  return {
    ...originalModule,
    BedrockRuntimeClient: vi.fn(function () {
      return {
        send: mockSend,
        middlewareStack: { add: vi.fn() },
        config: {
          region: vi.fn(async () => 'us-east-1'),
          useFipsEndpoint: vi.fn(async () => false),
        },
      }
    }),
    ConverseStreamCommand,
    ConverseCommand,
    CountTokensCommand,
    ValidationException: MockValidationException,
  }
})

vi.mock('../../logging/warn-once.js', () => ({
  warnOnce: vi.fn(),
}))

describe('BedrockModel', () => {
  const BEDROCK_NOOP_TOOL_CONFIG = {
    tools: [{ toolSpec: { ...NOOP_TOOL_SPEC, inputSchema: { json: NOOP_TOOL_SPEC.inputSchema } } }],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    // Reset mock to a working implementation to ensure test isolation
    setupMockSend(async function* () {
      yield { messageStart: { role: 'assistant' } }
      yield { contentBlockStart: {} }
      yield { contentBlockDelta: { delta: { text: 'Hello' } } }
      yield { contentBlockStop: {} }
      yield { messageStop: { stopReason: 'end_turn' } }
      yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
    })
    // Clean up AWS_REGION env var in Node.js only
    if (isNode && process.env) {
      delete process.env.AWS_REGION
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('constructor', () => {
    it('creates an instance with default configuration', () => {
      const provider = new BedrockModel()
      const config = provider.getConfig()
      expect(config.modelId).toBeDefined()
    })

    it('warns when modelId is not explicitly set', () => {
      new BedrockModel()
      expect(warnOnce).toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })

    it('does not warn when modelId is explicitly set', () => {
      new BedrockModel({ modelId: 'us.anthropic.claude-3-5-sonnet-20241022-v2:0' })
      expect(warnOnce).not.toHaveBeenCalledWith(
        expect.objectContaining({ warn: expect.any(Function) }),
        expect.stringContaining('using default modelId')
      )
    })

    it('uses provided model ID ', () => {
      const customModelId = 'us.anthropic.claude-3-5-sonnet-20241022-v2:0'
      const provider = new BedrockModel({ modelId: customModelId })
      expect(provider.getConfig()).toStrictEqual({
        modelId: customModelId,
        maxTokens: 8192,
        contextWindowLimit: 200_000,
      })
    })

    it('uses provided region', () => {
      const customRegion = 'eu-west-1'
      new BedrockModel({ region: customRegion })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith({
        region: customRegion,
        customUserAgent: 'strands-agents-ts-sdk',
        requestHandler: { requestTimeout: 120_000 },
      })
    })

    it('extends custom user agent if provided', () => {
      const customAgent = 'my-app/1.0'
      new BedrockModel({ region: 'us-west-2', clientConfig: { customUserAgent: customAgent } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith({
        region: 'us-west-2',
        customUserAgent: 'my-app/1.0 strands-agents-ts-sdk',
        requestHandler: { requestTimeout: 120_000 },
      })
    })

    it('passes custom endpoint to client', () => {
      const endpoint = 'https://vpce-abc.bedrock-runtime.us-west-2.vpce.amazonaws.com'
      const region = 'us-west-2'
      new BedrockModel({ region, clientConfig: { endpoint } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith({
        region,
        endpoint,
        customUserAgent: 'strands-agents-ts-sdk',
        requestHandler: { requestTimeout: 120_000 },
      })
    })

    it('passes custom credentials to client', () => {
      const credentials = {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      }
      const region = 'us-west-2'
      new BedrockModel({ region, clientConfig: { credentials } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith({
        region,
        credentials,
        customUserAgent: 'strands-agents-ts-sdk',
        requestHandler: { requestTimeout: 120_000 },
      })
    })

    it('applies a default 120s request timeout', () => {
      new BedrockModel({ region: 'us-west-2' })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 120_000 } })
      )
    })

    it('lets the caller override requestTimeout', () => {
      new BedrockModel({ region: 'us-west-2', clientConfig: { requestHandler: { requestTimeout: 5_000 } } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 5_000 } })
      )
    })

    it('merges the default timeout with other requestHandler options', () => {
      new BedrockModel({ region: 'us-west-2', clientConfig: { requestHandler: { connectionTimeout: 1_000 } } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 120_000, connectionTimeout: 1_000 } })
      )
    })

    it('passes a user-provided handler instance through untouched', () => {
      const handler = { handle: vi.fn(), updateHttpClientConfig: vi.fn(), httpHandlerConfigs: vi.fn() }
      new BedrockModel({ region: 'us-west-2', clientConfig: { requestHandler: handler } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(expect.objectContaining({ requestHandler: handler }))
    })

    it('applies the requestTimeout option to the default request handler', () => {
      new BedrockModel({ region: 'us-west-2', requestTimeout: 600_000 })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 600_000 } })
      )
    })

    it('lets the requestTimeout option take precedence over clientConfig.requestHandler', () => {
      new BedrockModel({
        region: 'us-west-2',
        requestTimeout: 600_000,
        clientConfig: { requestHandler: { requestTimeout: 5_000, connectionTimeout: 1_000 } },
      })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 600_000, connectionTimeout: 1_000 } })
      )
    })

    it('falls back to the default when requestTimeout is explicitly undefined', () => {
      const options = { region: 'us-west-2', requestTimeout: undefined } as unknown as BedrockModelOptions
      new BedrockModel(options)
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: { requestTimeout: 120_000 } })
      )
    })

    it('warns and keeps a handler instance untouched when requestTimeout is also given', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const handler = { handle: vi.fn(), updateHttpClientConfig: vi.fn(), httpHandlerConfigs: vi.fn() }
      new BedrockModel({ region: 'us-west-2', requestTimeout: 600_000, clientConfig: { requestHandler: handler } })
      expect(BedrockRuntimeClient).toHaveBeenCalledWith(expect.objectContaining({ requestHandler: handler }))
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'request_timeout=<600000> | requestTimeout is ignored when clientConfig.requestHandler is a handler instance'
        )
      )
      warnSpy.mockRestore()
    })

    it('adds api key middleware when apiKey is provided', () => {
      const provider = new BedrockModel({ region: 'us-east-1', apiKey: 'br-test-key' })
      const mockAdd = (provider['_client'] as BedrockRuntimeClient).middlewareStack.add as ReturnType<typeof vi.fn>
      expect(mockAdd).toHaveBeenCalledWith(expect.any(Function), {
        step: 'finalizeRequest',
        priority: 'low',
        name: 'bedrockApiKeyMiddleware',
      })
    })

    it('does not add api key middleware when apiKey is not provided', () => {
      const provider = new BedrockModel({ region: 'us-east-1' })
      const mockAdd = (provider['_client'] as BedrockRuntimeClient).middlewareStack.add as ReturnType<typeof vi.fn>
      expect(mockAdd).not.toHaveBeenCalled()
    })

    it('api key middleware sets authorization header', async () => {
      const provider = new BedrockModel({ region: 'us-east-1', apiKey: 'br-test-key' })
      const mockAdd = (provider['_client'] as BedrockRuntimeClient).middlewareStack.add as ReturnType<typeof vi.fn>
      const middlewareFn = mockAdd.mock.calls[0]![0] as (
        next: (args: unknown) => Promise<unknown>
      ) => (args: unknown) => Promise<unknown>

      const mockNext = vi.fn(async (args: unknown) => args)
      const handler = middlewareFn(mockNext)
      const args = { request: { headers: { authorization: 'AWS4-HMAC-SHA256 ...' } } }
      await handler(args)

      expect(args.request.headers['authorization']).toBe('Bearer br-test-key')
      expect(mockNext).toHaveBeenCalledWith(args)
    })

    it('does not include apiKey in model config', () => {
      const provider = new BedrockModel({ region: 'us-east-1', apiKey: 'br-test-key', temperature: 0.5 })
      const config = provider.getConfig()
      expect(config).toStrictEqual({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        temperature: 0.5,
        maxTokens: 128_000,
        contextWindowLimit: 1_000_000,
      })
    })

    it('uses a pre-built client without constructing BedrockRuntimeClient or exposing client in getConfig', () => {
      const customClient: BedrockClient = { send: vi.fn() }
      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        client: customClient,
        temperature: 0.4,
      })

      expect(BedrockRuntimeClient).not.toHaveBeenCalled()
      expect(provider['_client']).toBe(customClient)
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        temperature: 0.4,
        maxTokens: 128_000,
        contextWindowLimit: 1_000_000,
      })
    })

    it.each([
      { name: 'region', options: { region: 'us-west-2' } },
      {
        name: 'clientConfig',
        options: { clientConfig: { endpoint: 'https://bedrock-runtime.us-west-2.amazonaws.com' } },
      },
      { name: 'requestTimeout', options: { requestTimeout: 30_000 } },
      { name: 'zero requestTimeout', options: { requestTimeout: 0 } },
      { name: 'apiKey', options: { apiKey: 'br-test-key' } },
    ])('throws when a pre-built client is combined with $name', ({ options }) => {
      const customClient: BedrockClient = { send: vi.fn() }
      expect(() => new BedrockModel({ client: customClient, ...options })).toThrow(
        "'region', 'clientConfig', 'requestTimeout', and 'apiKey' cannot be combined with a pre-built 'client'."
      )
      expect(BedrockRuntimeClient).not.toHaveBeenCalled()
    })

    it('accepts a pre-built client with an empty clientConfig', () => {
      const customClient: BedrockClient = { send: vi.fn() }
      expect(() => new BedrockModel({ client: customClient, clientConfig: {} })).not.toThrow()
      expect(BedrockRuntimeClient).not.toHaveBeenCalled()
    })

    it('includes contextWindowLimit in config when provided', () => {
      const provider = new BedrockModel({
        modelId: 'anthropic.claude-sonnet-4-6',
        contextWindowLimit: 200_000,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'anthropic.claude-sonnet-4-6',
        maxTokens: 128_000,
        contextWindowLimit: 200_000,
      })
    })

    it('auto-populates contextWindowLimit from model ID lookup', () => {
      const provider = new BedrockModel({ modelId: 'anthropic.claude-sonnet-4-6' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'anthropic.claude-sonnet-4-6',
        maxTokens: 128_000,
        contextWindowLimit: 1_000_000,
      })
    })

    it('auto-populates contextWindowLimit for cross-region model IDs', () => {
      const provider = new BedrockModel({ modelId: 'us.anthropic.claude-sonnet-4-6' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'us.anthropic.claude-sonnet-4-6',
        maxTokens: 128_000,
        contextWindowLimit: 1_000_000,
      })
    })

    it('auto-populates contextWindowLimit for default model ID', () => {
      const provider = new BedrockModel()
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        maxTokens: 128_000,
        contextWindowLimit: 1_000_000,
      })
    })

    it('auto-populates contextWindowLimit from the modelInfo override over the shared value', () => {
      const provider = new BedrockModel({
        modelId: 'anthropic.claude-sonnet-4-6',
        modelInfo: { limits: { contextWindow: 500_000 } },
      })
      expect(provider.getConfig().contextWindowLimit).toBe(500_000)
      expect(provider.modelInfo.limits?.contextWindow).toBe(500_000)
    })

    it('does not override explicit contextWindowLimit', () => {
      const provider = new BedrockModel({
        modelId: 'anthropic.claude-sonnet-4-6',
        contextWindowLimit: 100_000,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'anthropic.claude-sonnet-4-6',
        maxTokens: 128_000,
        contextWindowLimit: 100_000,
      })
    })

    it('leaves contextWindowLimit undefined for unknown model IDs', () => {
      const provider = new BedrockModel({ modelId: 'unknown.model-v1:0' })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'unknown.model-v1:0',
      })
    })
  })

  describe('info', () => {
    it('honors an explicit override of the media list', () => {
      const provider = new BedrockModel({
        modelId: 'us.anthropic.claude-sonnet-4-6',
        modelInfo: { capabilities: { acceptedMimeTypes: ['text/plain'] } },
      })

      expect(provider.modelInfo.capabilities?.acceptedMimeTypes).toStrictEqual(['text/plain'])
    })

    it('reads cache points for Claude model ids from the shared model info', () => {
      const provider = new BedrockModel({ modelId: 'us.anthropic.claude-sonnet-4-6' })

      expect(provider.modelInfo.capabilities?.promptCaching).toBe('cachePoints')
    })

    it('leaves caching unknown for other model ids', () => {
      const provider = new BedrockModel({ modelId: 'meta.llama4-maverick-17b-instruct-v1:0' })

      expect(provider.modelInfo.capabilities?.promptCaching).toBeUndefined()
    })

    it.each([
      'anthropic.claude-future-9',
      'arn:aws:bedrock:us-east-1:123456789012:default-prompt-router/anthropic.claude:1',
      'US.ANTHROPIC.CLAUDE-SONNET-4-6',
    ])('auto-caches an unlisted Claude id by name: %s', async (modelId) => {
      const provider = new BedrockModel({ modelId, cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

      expect(provider.modelInfo.capabilities?.promptCaching).toBeUndefined()
      expect(provider.modelInfo.capabilities?.serverSideSummary).toBe(false)
      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([
        { text: 'Be helpful' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('does not auto-cache an unlisted id that is not Claude', async () => {
      const provider = new BedrockModel({
        modelId: 'arn:aws:bedrock:us-east-1:123456789012:custom-model/acme.foo/abc',
        cacheConfig: { strategy: 'auto' },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

      expect(provider.modelInfo.capabilities?.promptCaching).toBeUndefined()
      expect(provider.modelInfo.capabilities?.serverSideSummary).toBe(false)
      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([{ text: 'Be helpful' }])
    })

    it('skips an injected block it receives, with a warning', async () => {
      const provider = new BedrockModel({
        modelId: 'us.anthropic.claude-opus-5-5',
        modelInfo: { capabilities: { temporaryMessages: true } },
      })
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Hello'), new InjectedBlock({ text: 'cwd: /repo', source: 'env' })],
        }),
      ]
      collectIterator(provider.stream(messages))
      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].messages?.[0]?.content).toEqual([{ text: 'Hello' }])
      expect(warnOnce).toHaveBeenCalledWith(
        logger,
        'block_type=<injectedBlock> | bedrock does not send injected blocks | skipping it'
      )
    })

    it.each(['us.openai.gpt-5.5', 'openai.gpt-5.4', 'us.xai.grok-4.7'])(
      'reports an OpenAI GPT or xAI model as implicitly cached and sends no cache point: %s',
      async (modelId) => {
        const provider = new BedrockModel({ modelId, cacheConfig: { strategy: 'auto' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

        expect(provider.modelInfo.capabilities?.promptCaching).toBe('auto')
        expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([{ text: 'Be helpful' }])
        expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].messages?.[0]?.content).toEqual([{ text: 'Hello' }])
        expect(warnOnce).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('does not support automatic caching')
        )
      }
    )

    it.each(['openai.gpt-oss-120b-1:0', 'us.openai.gpt-oss-20b-1:0'])(
      'warns that gpt-oss has no automatic caching and sends no cache point: %s',
      async (modelId) => {
        const provider = new BedrockModel({ modelId, cacheConfig: { strategy: 'auto' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

        expect(provider.modelInfo.capabilities?.promptCaching).toBeUndefined()
        expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([{ text: 'Be helpful' }])
        expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].messages?.[0]?.content).toEqual([{ text: 'Hello' }])
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          `model_id=<${modelId}> | cache_config is enabled but this model does not support automatic caching`
        )
      }
    )

    it("places cache points on an implicitly cached OpenAI model when the strategy is 'anthropic'", async () => {
      const provider = new BedrockModel({ modelId: 'us.openai.gpt-6-luna', cacheConfig: { strategy: 'anthropic' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([
        { text: 'Be helpful' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('lets a modelInfo override win over implicit caching for an OpenAI model', () => {
      const provider = new BedrockModel({
        modelId: 'us.openai.gpt-6-luna',
        modelInfo: { capabilities: { promptCaching: 'cachePoints' } },
      })
      expect(provider.modelInfo.capabilities?.promptCaching).toBe('cachePoints')
    })

    it('injects auto cache points on a model the info override says takes them', async () => {
      const provider = new BedrockModel({
        modelId: 'amazon.nova-pro-v1:0',
        cacheConfig: { strategy: 'auto' },
        modelInfo: { capabilities: { promptCaching: 'cachePoints' } },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([
        { text: 'Be helpful' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('skips auto cache points on a Claude model the info override marks unsupported', async () => {
      const provider = new BedrockModel({
        modelId: 'us.anthropic.claude-sonnet-4-6',
        cacheConfig: { strategy: 'auto' },
        modelInfo: { capabilities: { promptCaching: 'unsupported' } },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

      expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].system).toEqual([{ text: 'Be helpful' }])
    })

    describe('maxTokens default', () => {
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const sentInferenceConfig = (): unknown => vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].inferenceConfig

      it.each([
        ['a listed model id', { modelId: 'anthropic.claude-sonnet-4-6' }, 128_000],
        ['a cross-region model id', { modelId: 'us.anthropic.claude-sonnet-4-6' }, 128_000],
        ['GPT-6.2 Astra on Bedrock', { modelId: 'us.openai.gpt-6.2-astra' }, 128_000],
        ['GPT-6.2 Sol on Bedrock', { modelId: 'global.openai.gpt-6.2-sol' }, 128_000],
        ['the SDK default model', {}, 128_000],
        ['an older Claude model', { modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }, 8192],
        [
          'an inference profile ARN',
          { modelId: 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6' },
          128_000,
        ],
      ])('defaults maxTokens to the model info output ceiling for %s', (_, config, maxTokens) => {
        const provider = new BedrockModel(config)

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens })
      })

      it('defaults maxTokens from the modelInfo override', () => {
        const provider = new BedrockModel({ modelId: 'm1', modelInfo: { limits: { maxOutputTokens: 2_000 } } })

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens: 2_000 })
      })

      it('leaves maxTokens unset for a model the shared model info does not list', () => {
        const provider = new BedrockModel({ modelId: 'unknown.model-v1:0' })

        collectIterator(provider.stream(messages))

        expect(provider.modelInfo.limits?.maxOutputTokens).toBeUndefined()
        expect(sentInferenceConfig()).toBeUndefined()
      })

      it('sends an explicit maxTokens over the model info output ceiling', () => {
        const provider = new BedrockModel({ modelId: 'anthropic.claude-sonnet-4-6', maxTokens: 1 })

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens: 1 })
      })

      // https://github.com/strands-agents/harness-sdk/issues/5753
      it('merges an additionalArgs inferenceConfig over the default maxTokens', () => {
        const provider = new BedrockModel({
          modelId: 'anthropic.claude-sonnet-4-6',
          additionalArgs: { inferenceConfig: { stopSequences: ['ZZQXJ'] } },
        })

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens: 128_000, stopSequences: ['ZZQXJ'] })
      })

      it('lets additionalArgs inferenceConfig keys win over the typed options', () => {
        const provider = new BedrockModel({
          modelId: 'anthropic.claude-sonnet-4-6',
          maxTokens: 1,
          temperature: 0.5,
          additionalArgs: { inferenceConfig: { maxTokens: 2 }, performanceConfig: { latency: 'optimized' } },
        })

        collectIterator(provider.stream(messages))

        const request = vi.mocked(ConverseStreamCommand).mock.lastCall?.[0]
        expect(request?.inferenceConfig).toStrictEqual({ maxTokens: 2, temperature: 0.5 })
        expect(request?.performanceConfig).toStrictEqual({ latency: 'optimized' })
      })

      it('re-resolves the default maxTokens when modelId changes', () => {
        const provider = new BedrockModel({ modelId: 'anthropic.claude-sonnet-4-6' })
        provider.updateConfig({ modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0' })

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens: 64_000 })
      })

      it.each([
        ['a 200k-window model', { modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' }],
        [
          'a user-set contextWindowLimit',
          { modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0', contextWindowLimit: 100_000 },
        ],
      ])('does not cap the default maxTokens by the context window for %s', (_, config) => {
        const provider = new BedrockModel(config)

        collectIterator(provider.stream(messages))

        expect(sentInferenceConfig()).toStrictEqual({ maxTokens: 64_000 })
      })

      it('surfaces the default maxTokens in getConfig', () => {
        expect(new BedrockModel({ modelId: 'anthropic.claude-sonnet-4-6' }).getConfig().maxTokens).toBe(128_000)
      })

      it('warns once when maxTokens is defaulted', () => {
        new BedrockModel({ modelId: 'anthropic.claude-sonnet-4-6' })
        expect(warnOnce).toHaveBeenCalledWith(
          expect.objectContaining({ warn: expect.any(Function) }),
          expect.stringContaining('max_tokens=<128000> | using default maxTokens')
        )
      })

      it.each([
        ['maxTokens is explicit', { modelId: 'anthropic.claude-sonnet-4-6', maxTokens: 1 }],
        [
          'it is pinned through modelInfo',
          { modelId: 'anthropic.claude-sonnet-4-6', modelInfo: { limits: { maxOutputTokens: 2_000 } } },
        ],
        ['the model is unknown', { modelId: 'unknown.model-v1:0' }],
      ])('does not warn about maxTokens when %s', (_, config) => {
        new BedrockModel(config)
        expect(warnOnce).not.toHaveBeenCalledWith(
          expect.objectContaining({ warn: expect.any(Function) }),
          expect.stringContaining('using default maxTokens')
        )
      })
    })
  })

  describe('updateConfig', () => {
    it('merges new config with existing config', () => {
      const provider = new BedrockModel({ region: 'us-west-2', temperature: 0.5 })
      provider.updateConfig({ temperature: 0.8, maxTokens: 2048 })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        temperature: 0.8,
        maxTokens: 2048,
        contextWindowLimit: 1_000_000,
      })
    })

    it('preserves fields not included in the update', () => {
      const provider = new BedrockModel({
        region: 'us-west-2',
        modelId: 'custom-model',
        temperature: 0.5,
        maxTokens: 1024,
      })
      provider.updateConfig({ temperature: 0.8 })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'custom-model',
        temperature: 0.8,
        maxTokens: 1024,
      })
    })

    it('re-resolves contextWindowLimit when modelId changes and it was auto-resolved', () => {
      const provider = new BedrockModel({ region: 'us-west-2' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_000_000)

      provider.updateConfig({ modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0' })
      expect(provider.getConfig().contextWindowLimit).toBe(200_000)
    })

    it('clears contextWindowLimit when modelId changes to unknown model', () => {
      const provider = new BedrockModel({ region: 'us-west-2' })
      expect(provider.getConfig().contextWindowLimit).toBe(1_000_000)

      provider.updateConfig({ modelId: 'my-custom-finetuned-model' })
      expect(provider.getConfig().contextWindowLimit).toBeUndefined()
    })

    it('preserves explicit contextWindowLimit when modelId changes', () => {
      const provider = new BedrockModel({ region: 'us-west-2', contextWindowLimit: 50_000 })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000)

      provider.updateConfig({ modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0' })
      expect(provider.getConfig().contextWindowLimit).toBe(50_000)
    })
  })

  describe('getConfig', () => {
    it('returns the current configuration', () => {
      const provider = new BedrockModel({
        region: 'us-west-2',
        modelId: 'test-model',
        maxTokens: 1024,
        temperature: 0.7,
      })
      expect(provider.getConfig()).toStrictEqual({
        modelId: 'test-model',
        maxTokens: 1024,
        temperature: 0.7,
      })
    })
  })

  describe('format_message', async () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)
    it('formats the request to bedrock properly', async () => {
      const provider = new BedrockModel({
        region: 'us-west-2',
        modelId: 'anthropic.claude-sonnet-4-6',
        maxTokens: 1024,
        temperature: 0.7,
        topP: 0.9,
        stopSequences: ['STOP'],
        cacheConfig: { strategy: 'auto' },
        additionalResponseFieldPaths: ['Hello!'],
        additionalRequestFields: ['World!'],
        additionalArgs: {
          MyExtraArg: 'ExtraArg',
        },
      })

      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const options: StreamOptions = {
        systemPrompt: 'You are a helpful assistant',
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Perform calculations',
            inputSchema: { type: 'object', properties: { expression: { type: 'string' } } },
          },
        ],
        toolChoice: { auto: {} },
      }

      // Trigger the stream to make the request, but ignore the events for now
      collectIterator(provider.stream(messages, options))

      // Verify ConverseStreamCommand was called with properly formatted request
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        MyExtraArg: 'ExtraArg',
        additionalModelRequestFields: ['World!'],
        additionalModelResponseFieldPaths: ['Hello!'],
        modelId: 'anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }, { cachePoint: { type: 'default' } }],
          },
        ],
        system: [{ text: 'You are a helpful assistant' }, { cachePoint: { type: 'default' } }],
        toolConfig: {
          toolChoice: { auto: {} },
          tools: [
            {
              toolSpec: {
                name: 'calculator',
                description: 'Perform calculations',
                inputSchema: { json: { type: 'object', properties: { expression: { type: 'string' } } } },
              },
            },
            { cachePoint: { type: 'default' } },
          ],
        },
        inferenceConfig: {
          maxTokens: 1024,
          temperature: 0.7,
          topP: 0.9,
          stopSequences: ['STOP'],
        },
      })
    })

    it('sends requestMetadata when configured', () => {
      const provider = new BedrockModel()
      provider.updateConfig({ requestMetadata: { team: 'orchestrator', environment: 'prod' } })

      collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })]))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({ requestMetadata: { team: 'orchestrator', environment: 'prod' } })
      )
    })

    it.each([
      ['unset', {}],
      ['empty', { requestMetadata: {} }],
    ])('omits requestMetadata when %s', (_, config) => {
      const provider = new BedrockModel(config)

      collectIterator(provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })]))

      expect(mockConverseStreamCommand).toHaveBeenCalledOnce()
      expect(mockConverseStreamCommand.mock.lastCall?.[0]).not.toHaveProperty('requestMetadata')
    })

    it('formats tool use messages', async () => {
      const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'assistant',
          content: [
            new ToolUseBlock({
              name: 'calculator',
              toolUseId: 'tool-123',
              input: { a: 5, b: 3 },
            }),
          ],
        }),
      ]

      // Run the stream but ignore the output
      collectIterator(provider.stream(messages))

      // Verify ConverseStreamCommand was called with properly formatted request
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'assistant',
              content: expect.arrayContaining([
                expect.objectContaining({
                  toolUse: expect.objectContaining({
                    name: 'calculator',
                    toolUseId: 'tool-123',
                    input: { a: 5, b: 3 },
                  }),
                }),
              ]),
            }),
          ]),
        })
      )
    })

    it('formats tool result messages', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-123',
              status: 'success',
              content: [new TextBlock('Result: 8'), new JsonBlock({ json: { hello: 'world' } })],
            }),
          ],
        }),
      ]

      // Start the stream
      collectIterator(provider.stream(messages))

      // Verify ConverseStreamCommand was called with properly formatted request
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            content: [
              {
                toolResult: {
                  content: [
                    {
                      text: 'Result: 8',
                    },
                    {
                      json: {
                        hello: 'world',
                      },
                    },
                  ],
                  status: 'success',
                  toolUseId: 'tool-123',
                },
              },
            ],
            role: 'user',
          },
        ],
        toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
        modelId: expect.any(String),
      })
    })

    it('skips unknown blocks', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Hello'), new UnknownBlock({ futureBlock: { value: 1 } })],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: expect.any(String),
        messages: [{ role: 'user', content: [{ text: 'Hello' }] }],
      })
    })

    it('skips unknown content in a tool result', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'id-1',
              status: 'success',
              content: [new TextBlock('loaded'), new UnknownBlock({ futureBlock: { name: 'shell' } })],
            }),
          ],
        }),
      ]
      await collectIterator(provider.stream(messages))
      expect(mockConverseStreamCommand.mock.lastCall?.[0]?.messages?.[0]?.content).toEqual([
        { toolResult: { toolUseId: 'id-1', content: [{ text: 'loaded' }], status: 'success' } },
      ])
    })

    it('names the tool for a tool reference a modelInfo override lets through', async () => {
      const provider = new BedrockModel({ modelInfo: { capabilities: { deferredToolLoading: 'native' } } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'id-1',
              status: 'success',
              content: [new ToolReferenceBlock({ name: 'shell' })],
            }),
          ],
        }),
      ]
      await collectIterator(provider.stream(messages))
      expect(mockConverseStreamCommand.mock.lastCall?.[0]?.messages?.[0]?.content).toEqual([
        { toolResult: { toolUseId: 'id-1', content: [{ text: 'Loaded shell.' }], status: 'success' } },
      ])
    })

    it('injects noop tool config when messages have tool blocks but no toolSpecs', async () => {
      const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'calc', toolUseId: 'id-1', input: { a: 1 } })],
        }),
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'id-1', status: 'success', content: [new TextBlock('42')] })],
        }),
        new Message({ role: 'user', content: [new TextBlock('Summarize')] }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
        })
      )
    })

    it('does not inject noop tool config when messages have no tool blocks', async () => {
      const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.calls[0]![0] as unknown as Record<string, unknown>
      expect(call.toolConfig).toBeUndefined()
    })

    it('does not inject noop tool config when toolSpecs are provided', async () => {
      const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'calc', toolUseId: 'id-1', input: {} })],
        }),
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'id-1', status: 'success', content: [new TextBlock('ok')] })],
        }),
      ]

      const options: StreamOptions = {
        toolSpecs: [{ name: 'calc', description: 'Calculator', inputSchema: { type: 'object', properties: {} } }],
      }
      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.calls[0]![0] as unknown as Record<string, unknown>
      const toolConfig = call.toolConfig as { tools: Array<{ toolSpec?: { name: string } }> }
      expect(toolConfig.tools[0]!.toolSpec!.name).toBe('calc')
      expect(toolConfig.tools.length).toBe(1)
    })

    describe('deferred tools', () => {
      it.each([
        ['Claude', { modelId: 'us.anthropic.claude-opus-5-5' }, 'stubs'],
        ['another model', { modelId: 'qwen.qwen3-235b-a22b-2507-v1:0' }, 'stubs'],
        ['a model with strictTools', { modelId: 'us.anthropic.claude-opus-5-5', strictTools: true }, 'unsupported'],
        ['a model that can not take stubs', { modelId: 'us.amazon.nova-pro-v1:0' }, 'unsupported'],
      ])('reports deferredToolLoading for %s', (_name, config, expected) => {
        expect(new BedrockModel(config).modelInfo.capabilities?.deferredToolLoading).toBe(expected)
      })

      it('sends a deferred tool as a full spec when called directly, since ModelProxy makes the stubs', async () => {
        const provider = new BedrockModel({ modelId: 'us.anthropic.claude-opus-5-5' })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const inputSchema = { type: 'object' as const, properties: { expression: { type: 'string' as const } } }
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [{ name: 'calculator', description: 'Calculate', inputSchema }],
            deferredTools: new Set(['calculator']),
          })
        )
        expect(mockConverseStreamCommand.mock.lastCall?.[0]?.toolConfig?.tools).toStrictEqual([
          { toolSpec: { name: 'calculator', description: 'Calculate', inputSchema: { json: inputSchema } } },
        ])
      })
    })

    it('formats tool specs without outputSchema in Bedrock requests', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
            outputSchema: {
              type: 'object',
              properties: { result: { type: 'number' } },
            },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.toolConfig?.tools).toStrictEqual([
        {
          toolSpec: {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { json: { type: 'object' } },
          },
        },
      ])
    })

    // Covers the strict_tools cases in strands-py test_bedrock.py, plus the TS-only
    // unsupported-keyword warning and bound moving.
    describe('strictTools', () => {
      const toolSpec = (inputSchema: object) => ({
        name: 'calc',
        description: 'Calculator',
        inputSchema,
      })
      const lastTools = () => {
        const call = vi.mocked(ConverseStreamCommand).mock.lastCall?.[0]
        return (call?.toolConfig?.tools ?? []) as Array<{
          toolSpec?: { name?: string; description?: string; strict?: boolean; inputSchema?: { json?: unknown } }
        }>
      }

      it('injects strict: true and closes the schema when strictTools is true', () => {
        const provider = new BedrockModel({ strictTools: true })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [toolSpec({ type: 'object', properties: { a: { type: 'string' } } })],
          })
        )

        expect(lastTools()[0]!.toolSpec).toStrictEqual({
          name: 'calc',
          description: 'Calculator',
          inputSchema: {
            json: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
          },
          strict: true,
        })
        expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('strict mode rejects'))
      })

      it('does not mutate the caller-provided input schema', () => {
        const provider = new BedrockModel({ strictTools: true })
        const inputSchema = { type: 'object', properties: { a: { type: 'string' } } }
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(provider.stream(messages, { toolSpecs: [toolSpec(inputSchema)] }))

        expect(lastTools()[0]!.toolSpec!.inputSchema!.json).toHaveProperty('additionalProperties', false)
        expect('additionalProperties' in inputSchema).toBe(false)
      })

      it('preserves an existing additionalProperties: true', () => {
        const provider = new BedrockModel({ strictTools: true })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [
              toolSpec({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true }),
            ],
          })
        )

        expect(lastTools()[0]!.toolSpec!.inputSchema!.json).toEqual({
          type: 'object',
          properties: { a: { type: 'string' } },
          additionalProperties: true,
        })
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('tool=<calc>, keywords=<additionalProperties> | tool schema uses keywords')
        )
      })

      it('moves bounds into the description without warning, and leaves them when strictTools is off', () => {
        const inputSchema = {
          type: 'object',
          properties: { n: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
        }
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(
          new BedrockModel({ strictTools: true }).stream(messages, { toolSpecs: [toolSpec(inputSchema)] })
        )
        expect(lastTools()[0]!.toolSpec!.inputSchema!.json).toEqual({
          type: 'object',
          properties: { n: { type: 'integer', description: '{minimum: 1}' } },
          additionalProperties: false,
        })
        expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('strict mode rejects'))

        collectIterator(new BedrockModel().stream(messages, { toolSpecs: [toolSpec(inputSchema)] }))
        expect(lastTools()[0]!.toolSpec!.inputSchema!.json).toEqual(inputSchema)
      })

      it('warns with the tool name and keyword when a schema keeps an open additionalProperties', () => {
        const provider = new BedrockModel({ strictTools: true })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [
              toolSpec({
                type: 'object',
                properties: { m: { type: 'object', additionalProperties: { type: 'string' } } },
              }),
            ],
          })
        )

        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('tool=<calc>, keywords=<additionalProperties> | tool schema uses keywords')
        )
      })

      // Guards https://github.com/strands-agents/harness-sdk/issues/6102: zod's .int() emits bounds on every field.
      it("sends the SDK's own zod integer tools without bounds or a warning", () => {
        const tools = [
          createRetrievalTool(new Archive(new InMemoryStorage(), 'session', 'agent')),
          summarizeContextTool,
          truncateContextTool,
          pinContextTool,
          ...new ContextOffloader({}).getTools(),
        ]
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          new BedrockModel({ strictTools: true }).stream(messages, { toolSpecs: tools.map((tool) => tool.toolSpec) })
        )

        const sent = JSON.stringify(lastTools().map((entry) => entry.toolSpec!.inputSchema!.json))
        expect(lastTools()).toHaveLength(5)
        expect(sent).not.toMatch(
          /"(minimum|maximum|exclusiveMinimum|exclusiveMaximum|multipleOf|minLength|maxLength)":/
        )
        expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('strict mode rejects'))
      })

      it('warns about prefixItems for a zod tuple tool', () => {
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const inputSchema = zodSchemaToJsonSchema(z.object({ range: z.tuple([z.number(), z.number()]) }))
        collectIterator(
          new BedrockModel({ strictTools: true }).stream(messages, { toolSpecs: [toolSpec(inputSchema)] })
        )

        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('tool=<calc>, keywords=<prefixItems> | tool schema uses keywords')
        )
      })

      it('patches nested object schemas', () => {
        const provider = new BedrockModel({ strictTools: true })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [
              toolSpec({
                type: 'object',
                properties: { outer: { type: 'object', properties: { inner: { type: 'string' } } } },
              }),
            ],
          })
        )

        expect(lastTools()[0]!.toolSpec!.inputSchema!.json).toEqual({
          type: 'object',
          properties: {
            outer: { type: 'object', properties: { inner: { type: 'string' } }, additionalProperties: false },
          },
          additionalProperties: false,
        })
      })

      it('omits strict and leaves the schema unchanged by default', () => {
        const provider = new BedrockModel()
        const inputSchema = { type: 'object', properties: { a: { type: 'string' } } }
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(provider.stream(messages, { toolSpecs: [toolSpec(inputSchema)] }))

        const spec = lastTools()[0]!.toolSpec!
        expect(spec.strict).toBeUndefined()
        expect(spec.inputSchema!.json).toEqual(inputSchema)
      })

      it('omits strict when strictTools is false', () => {
        const provider = new BedrockModel({ strictTools: false })
        const inputSchema = { type: 'object', properties: { a: { type: 'string' } } }
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(provider.stream(messages, { toolSpecs: [toolSpec(inputSchema)] }))

        const spec = lastTools()[0]!.toolSpec!
        expect(spec.strict).toBeUndefined()
        expect(spec.inputSchema!.json).toEqual(inputSchema)
      })

      it('applies strict to every tool when multiple tool specs are given', () => {
        const provider = new BedrockModel({ strictTools: true })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        collectIterator(
          provider.stream(messages, {
            toolSpecs: [
              toolSpec({ type: 'object', properties: { a: { type: 'string' } } }),
              { name: 'other', description: 'Other', inputSchema: { type: 'object', properties: {} } },
            ],
          })
        )

        expect(lastTools()).toStrictEqual([
          {
            toolSpec: {
              name: 'calc',
              description: 'Calculator',
              inputSchema: {
                json: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
              },
              strict: true,
            },
          },
          {
            toolSpec: {
              name: 'other',
              description: 'Other',
              inputSchema: { json: { type: 'object', properties: {}, additionalProperties: false } },
              strict: true,
            },
          },
        ])
      })
    })

    it('formats reasoning messages properly', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ReasoningBlock({
              text: 'Hello',
              signature: 'World',
            }),
            new ReasoningBlock({
              redactedContent: new Uint8Array(1),
            }),
          ],
        }),
      ]

      // Start the stream but don't await it
      collectIterator(provider.stream(messages))

      // Verify ConverseStreamCommand was called with properly formatted request
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            role: 'user',
            content: [
              {
                reasoningContent: {
                  reasoningText: {
                    signature: 'World',
                    text: 'Hello',
                  },
                },
              },
              {
                reasoningContent: {
                  redactedContent: new Uint8Array(1),
                },
              },
            ],
          },
        ],
        modelId: expect.any(String),
      })
    })

    it('formats a signature-only reasoning block', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'assistant',
          content: [new ReasoningBlock({ signature: 'sig-abc' }), new TextBlock('the answer')],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            role: 'assistant',
            content: [
              {
                reasoningContent: {
                  reasoningText: {
                    text: '',
                    signature: 'sig-abc',
                  },
                },
              },
              { text: 'the answer' },
            ],
          },
        ],
        modelId: expect.any(String),
      })
    })

    const signedBlock = new ReasoningBlock({ text: 'Claude thinking', signature: 'sig' })
    const unsignedBlock = new ReasoningBlock({ text: 'gpt-oss thinking' })
    const redactedBlock = new ReasoningBlock({ redactedContent: new Uint8Array([1, 2, 3]) })
    const SIGNED_REASONING = { reasoningContent: { reasoningText: { text: 'Claude thinking', signature: 'sig' } } }
    const UNSIGNED_REASONING = { reasoningContent: { reasoningText: { text: 'gpt-oss thinking' } } }
    const REDACTED_REASONING = { reasoningContent: { redactedContent: new Uint8Array([1, 2, 3]) } }

    // Guards against https://github.com/strands-agents/harness-sdk/issues/4779
    it.each([
      // Non-Anthropic models reject the Anthropic-only signature; models with their own reasoning keep it unsigned.
      { modelId: 'openai.gpt-oss-120b-1:0', expReasoning: [UNSIGNED_REASONING, REDACTED_REASONING] },
      { modelId: 'moonshot.kimi-k2-thinking', expReasoning: [UNSIGNED_REASONING, REDACTED_REASONING] },
      { modelId: 'minimax.minimax-m2.5', expReasoning: [UNSIGNED_REASONING, REDACTED_REASONING] },
      // Anthropic models require a signature on every reasoning text block.
      { modelId: 'global.anthropic.claude-opus-5', expReasoning: [SIGNED_REASONING, REDACTED_REASONING] },
      {
        modelId: 'arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-sonnet-4-5',
        expReasoning: [SIGNED_REASONING, REDACTED_REASONING],
      },
      // Models that reject reasoning text outright; redactedContent is opaque and kept.
      { modelId: 'us.amazon.nova-pro-v1:0', expReasoning: [REDACTED_REASONING] },
      { modelId: 'us.meta.llama3-3-70b-instruct-v1:0', expReasoning: [REDACTED_REASONING] },
      { modelId: 'openai.gpt-5.5', expReasoning: [REDACTED_REASONING] },
      { modelId: 'openai.gpt-daybreak-blue-5.6-sol', expReasoning: [REDACTED_REASONING] },
      { modelId: 'qwen.qwen3-coder-480b-a35b-v1:0', expReasoning: [REDACTED_REASONING] },
      // DeepSeek rejects reasoning content altogether.
      { modelId: 'us.deepseek.r1-v1:0', expReasoning: [] },
      // An ARN or bare inference profile ID can hide the vendor, so nothing is dropped.
      {
        modelId: 'arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123',
        expReasoning: [SIGNED_REASONING, UNSIGNED_REASONING, REDACTED_REASONING],
      },
      { modelId: 'abc123xyz', expReasoning: [SIGNED_REASONING, UNSIGNED_REASONING, REDACTED_REASONING] },
    ])('drops the replayed reasoning $modelId rejects', async ({ modelId, expReasoning }) => {
      const provider = new BedrockModel({ modelId })
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('Hello')] }),
        new Message({
          role: 'assistant',
          content: [signedBlock, unsignedBlock, redactedBlock, new TextBlock('Response')],
        }),
      ]

      await collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[1]?.content).toEqual([...expReasoning, { text: 'Response' }])
    })

    it('formats cache point blocks in messages', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Message with cache point'), new CachePointBlock({ cacheType: 'default' })],
        }),
      ]

      collectIterator(provider.stream(messages))

      // Verify ConverseStreamCommand was called with properly formatted request
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            role: 'user',
            content: [{ text: 'Message with cache point' }, { cachePoint: { type: 'default' } }],
          },
        ],
        modelId: expect.any(String),
      })
    })

    it('preserves ttl on user-supplied cache point blocks in messages', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Message with 1h cache point'),
            new CachePointBlock({ cacheType: 'default', ttl: '1h' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            role: 'user',
            content: [{ text: 'Message with 1h cache point' }, { cachePoint: { type: 'default', ttl: '1h' } }],
          },
        ],
        modelId: expect.any(String),
      })
    })

    // https://github.com/strands-agents/harness-sdk/issues/3759
    it.each([null, ''])('omits a falsy ttl on user-supplied cache point blocks in messages', async (ttl) => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Message with cache point'),
            new CachePointBlock({ cacheType: 'default', ttl: ttl as unknown as string }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        messages: [
          {
            role: 'user',
            content: [{ text: 'Message with cache point' }, { cachePoint: { type: 'default' } }],
          },
        ],
        modelId: expect.any(String),
      })
    })

    it('preserves ttl on cache point blocks in system prompt', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          new TextBlock('You are a helpful assistant'),
          new CachePointBlock({ cacheType: 'default', ttl: '5m' }),
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([
        { text: 'You are a helpful assistant' },
        { cachePoint: { type: 'default', ttl: '5m' } },
      ])
    })

    it('forwards arbitrary ttl strings without client-side validation (Bedrock validates server-side)', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('Hello'), new CachePointBlock({ cacheType: 'default', ttl: '2h' })],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default', ttl: '2h' } })
    })
  })

  describe.each([
    { mode: 'streaming', stream: true },
    { mode: 'non-streaming', stream: false },
  ])('BedrockModel in $mode mode', ({ stream }) => {
    it('yields and validates text events correctly', async () => {
      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield { contentBlockStart: {} }
              yield { contentBlockDelta: { delta: { text: 'Hello' } } }
              yield { contentBlockStop: {} }
              yield { messageStop: { stopReason: 'end_turn' } }
              yield {
                metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, metrics: { latencyMs: 100 } },
              }
            })(),
          }
        } else {
          return {
            output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metrics: { latencyMs: 100 },
          }
        }
      })

      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const events = await collectIterator(provider.stream(messages))

      expect(events).toContainEqual({ role: 'assistant', type: 'modelMessageStartEvent' })
      expect(events).toContainEqual({ type: 'modelContentBlockStartEvent' })
      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: 'Hello' },
      })
      expect(events).toContainEqual({ type: 'modelContentBlockStopEvent' })
      expect(events).toContainEqual({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
      expect(events).toContainEqual({
        type: 'modelMetadataEvent',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        metrics: { latencyMs: 100 },
      })
    })

    it('yields and validates toolUse events correctly', async () => {
      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield {
                contentBlockStart: {
                  start: { toolUse: { toolUseId: 'tool-use-123', name: 'get_weather' } },
                },
              }
              yield {
                contentBlockDelta: {
                  delta: { toolUse: { input: '{"location":"San Francisco"}' } },
                },
              }
              yield { contentBlockStop: {} }
              yield { messageStop: { stopReason: 'tool_use' } }
              yield {
                metadata: {
                  usage: { inputTokens: 10, outputTokens: 25, totalTokens: 35 },
                  metrics: { latencyMs: 120 },
                },
              }
            })(),
          }
        } else {
          return {
            output: {
              message: {
                role: 'assistant',
                content: [
                  { toolUse: { toolUseId: 'tool-use-123', name: 'get_weather', input: { location: 'San Francisco' } } },
                ],
              },
            },
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 25, totalTokens: 35 },
            metrics: { latencyMs: 120 },
          }
        }
      })
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Weather?')] })]
      const events = await collectIterator(provider.stream(messages))
      const startEvent = events.find((e) => e.type === 'modelContentBlockStartEvent')
      const inputDeltaEvent = events.find(
        (e) => e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'toolUseInputDelta'
      )

      expect(events).toContainEqual({ role: 'assistant', type: 'modelMessageStartEvent' })
      expect(startEvent).toStrictEqual({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: 'get_weather', toolUseId: 'tool-use-123' },
      })
      expect(inputDeltaEvent).toStrictEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input: '{"location":"San Francisco"}' },
      })
      expect(events).toContainEqual({ type: 'modelContentBlockStopEvent' })
      expect(events).toContainEqual({ stopReason: 'toolUse', type: 'modelMessageStopEvent' })
      expect(events).toContainEqual({
        type: 'modelMetadataEvent',
        usage: { inputTokens: 10, outputTokens: 25, totalTokens: 35 },
        metrics: { latencyMs: 120 },
      })
    })

    it('yields and validates reasoningText events correctly', async () => {
      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield { contentBlockStart: {} }
              yield {
                contentBlockDelta: { delta: { reasoningContent: { text: 'Thinking...' } } },
              }
              yield { contentBlockStop: {} }
              yield { messageStop: { stopReason: 'end_turn' } }
              yield {
                metadata: {
                  usage: { inputTokens: 15, outputTokens: 30, totalTokens: 45 },
                  metrics: { latencyMs: 150 },
                },
              }
            })(),
          }
        } else {
          return {
            output: {
              message: {
                role: 'assistant',
                content: [{ reasoningContent: { reasoningText: { text: 'Thinking...' } } }],
              },
            },
            stopReason: 'end_turn',
            usage: { inputTokens: 15, outputTokens: 30, totalTokens: 45 },
            metrics: { latencyMs: 150 },
          }
        }
      })
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('A question.')] })]
      const events = await collectIterator(provider.stream(messages))

      expect(events).toContainEqual({ role: 'assistant', type: 'modelMessageStartEvent' })
      expect(events).toContainEqual({ type: 'modelContentBlockStartEvent' })
      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'reasoningContentDelta', text: 'Thinking...' },
      })
      expect(events).toContainEqual({ type: 'modelContentBlockStopEvent' })
      expect(events).toContainEqual({ stopReason: 'endTurn', type: 'modelMessageStopEvent' })
      expect(events).toContainEqual({
        type: 'modelMetadataEvent',
        usage: { inputTokens: 15, outputTokens: 30, totalTokens: 45 },
        metrics: { latencyMs: 150 },
      })
    })

    it('yields and validates redactedContent events correctly', async () => {
      const redactedBytes = new Uint8Array([1, 2, 3])

      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield { contentBlockStart: {} }
              yield {
                contentBlockDelta: {
                  delta: { reasoningContent: { redactedContent: redactedBytes } },
                },
              }
              yield { contentBlockStop: {} }
              yield { messageStop: { stopReason: 'end_turn' } }
              yield {
                metadata: { usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 }, metrics: { latencyMs: 110 } },
              }
            })(),
          }
        } else {
          return {
            output: {
              message: {
                role: 'assistant',
                content: [{ reasoningContent: { redactedContent: redactedBytes } }],
              },
            },
            stopReason: 'end_turn',
            usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
            metrics: { latencyMs: 110 },
          }
        }
      })
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('A sensitive question.')] })]
      const events = await collectIterator(provider.stream(messages))

      expect(events).toContainEqual({ role: 'assistant', type: 'modelMessageStartEvent' })
      expect(events).toContainEqual({ type: 'modelContentBlockStartEvent' })
      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'reasoningContentDelta',
          redactedContent: redactedBytes,
          providerData: { provider: 'anthropic', modelId: expect.any(String), data: {} },
        },
      })
      expect(events).toContainEqual({ type: 'modelContentBlockStopEvent' })
      expect(events).toContainEqual({ stopReason: 'endTurn', type: 'modelMessageStopEvent' })
      expect(events).toContainEqual({
        type: 'modelMetadataEvent',
        usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
        metrics: { latencyMs: 110 },
      })
    })

    it('yields and validates citation events correctly', async () => {
      // Bedrock streaming sends individual citation deltas with key 'citation'
      const bedrockCitationDelta = {
        location: { documentChar: { documentIndex: 0, start: 10, end: 50 } },
        sourceContent: [{ text: 'source text' }],
        source: 'doc-0',
        title: 'Test Doc',
      }

      // Bedrock non-streaming wire format uses object-key discrimination
      const bedrockCitationsData = {
        citations: [bedrockCitationDelta],
        content: [{ text: 'generated text' }],
      }

      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield { contentBlockStart: {} }
              yield {
                contentBlockDelta: {
                  delta: { citation: bedrockCitationDelta },
                },
              }
              yield { contentBlockStop: {} }
              yield { messageStop: { stopReason: 'end_turn' } }
              yield {
                metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, metrics: { latencyMs: 100 } },
              }
            })(),
          }
        } else {
          return {
            output: {
              message: {
                role: 'assistant',
                content: [{ citationsContent: bedrockCitationsData }],
              },
            },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metrics: { latencyMs: 100 },
          }
        }
      })
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Cite this.')] })]
      const events = await collectIterator(provider.stream(messages))

      // SDK events should use type-field discrimination
      expect(events).toContainEqual({ role: 'assistant', type: 'modelMessageStartEvent' })
      expect(events).toContainEqual({ type: 'modelContentBlockStartEvent' })
      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'citationsDelta',
          citations: [
            {
              location: { type: 'documentChar', documentIndex: 0, start: 10, end: 50 },
              sourceContent: [{ text: 'source text' }],
              source: 'doc-0',
              title: 'Test Doc',
            },
          ],
          content: stream ? [] : [{ text: 'generated text' }],
        },
      })
      expect(events).toContainEqual({ type: 'modelContentBlockStopEvent' })
      expect(events).toContainEqual({ stopReason: 'endTurn', type: 'modelMessageStopEvent' })
    })

    describe('error handling', async () => {
      it.each([
        {
          name: 'ContextWindowOverflowError for context overflow',
          error: new Error('Input is too long for requested model'),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ContextWindowOverflowError for Nova input tokens exceeded (#5739)',
          error: new ValidationException({
            message:
              'The model returned the following errors: Input Tokens Exceeded: Number of input tokens exceeds maximum length. Please update the input to try again.',
            $metadata: {},
          }),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ContextWindowOverflowError for OpenAI-style maximum context length (#5739)',
          error: new ValidationException({
            message: "The model returned the following errors: This model's maximum context length is 32768 tokens.",
            $metadata: {},
          }),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ContextWindowOverflowError for Claude media limit (#6402)',
          error: new ValidationException({
            message: 'The model returned the following errors: Too much media: 0 document pages + 101 images > 100',
            $metadata: {},
          }),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ContextWindowOverflowError for Claude images and documents limit (#6402)',
          error: new ValidationException({
            message: 'The model returned the following errors: too many images and documents: 601 + 0 > 600',
            $metadata: {},
          }),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ContextWindowOverflowError for OpenAI image input limit (#6402)',
          error: new ValidationException({
            message:
              'The model returned the following errors: Request contains 101 image inputs but this model supports at most 100.',
            $metadata: {},
          }),
          expected: ContextWindowOverflowError,
        },
        {
          name: 'ValidationException for invalid input',
          error: new ValidationException({ message: 'ValidationException', $metadata: {} }),
          expected: ValidationException,
        },
      ])('throws $name', async ({ error, expected }) => {
        vi.clearAllMocks()
        const mockSendError = vi.fn().mockRejectedValue(error)
        mockBedrockClientImplementation({ send: mockSendError })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow(expected)
      })

      it('preserves the Bedrock error as the cause of ContextWindowOverflowError', async () => {
        const cause = new ValidationException({ message: 'Input is too long for requested model', $metadata: {} })
        mockBedrockClientImplementation({ send: vi.fn().mockRejectedValue(cause) })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const error = await collectIterator(provider.stream(messages)).catch((error: unknown) => error)

        expect(error).toBeInstanceOf(ContextWindowOverflowError)
        expect((error as Error).cause).toBe(cause)
      })

      it('throws for a reasoning block with no text, signature, or redacted content', async () => {
        const provider = new BedrockModel()
        const messages = [
          new Message({
            role: 'assistant',
            content: [new ReasoningBlock({})],
          }),
        ]

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow(
          "reasoning content requires one of 'text', 'signature', or 'redactedContent' to be set"
        )
      })
    })
  })

  describe('stream', () => {
    // Guards against https://github.com/strands-agents/harness-sdk/issues/5763: after a tool result, Bedrock
    // can end an empty turn with messageStop and metadata but no messageStart.
    describe('when Bedrock ends an empty turn without a messageStart', () => {
      it('aggregates an empty assistant message', async () => {
        setupMockSend(async function* () {
          yield { messageStop: { stopReason: 'end_turn' } }
          yield { metadata: { usage: { inputTokens: 100, outputTokens: 1, totalTokens: 101 } } }
        })
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result).toEqual({
          message: {
            type: 'message',
            role: 'assistant',
            content: [],
            trackingId: anyTrackingId,
            metadata: { usage: { inputTokens: 100, outputTokens: 1, totalTokens: 101 } },
          },
          stopReason: 'endTurn',
          metadata: { type: 'modelMetadataEvent', usage: { inputTokens: 100, outputTokens: 1, totalTokens: 101 } },
        })
      })
    })

    // Guards against https://github.com/strands-agents/harness-sdk/issues/5027: Bedrock can report end_turn for a
    // streamed response that contains tool use, and the tools must still run.
    describe('when Bedrock streams tool use but reports end_turn', () => {
      it('reports toolUse', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 'tooluse_a', name: 't1' } } } }
          yield { contentBlockDelta: { delta: { toolUse: { input: '{}' } } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'end_turn' } }
          yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
        })
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result.stopReason).toBe('toolUse')
        expect(result.message.content).toEqual([new ToolUseBlock({ toolUseId: 'tooluse_a', name: 't1', input: {} })])
      })

      it('reports toolUse when non-tool blocks precede and follow the tool use block', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Checking...' } } }
          yield { contentBlockStop: {} }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 'tooluse_a', name: 't1' } } } }
          yield { contentBlockDelta: { delta: { toolUse: { input: '{}' } } } }
          yield { contentBlockStop: {} }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Done.' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'end_turn' } }
        })
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect(result.stopReason).toBe('toolUse')
        expect(result.message.content).toEqual([
          new TextBlock('Checking...'),
          new ToolUseBlock({ toolUseId: 'tooluse_a', name: 't1', input: {} }),
          new TextBlock('Done.'),
        ])
      })

      it('keeps endTurn when the tool use block never stops', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 'tooluse_a', name: 't1' } } } }
          yield { contentBlockDelta: { delta: { toolUse: { input: '{}' } } } }
          yield { messageStop: { stopReason: 'end_turn' } }
        })
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const { result } = await collectGenerator(provider.streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'endTurn',
          content: [],
        })
      })

      it('keeps maxTokens when the response with tool use is cut off', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 'tooluse_a', name: 't1' } } } }
          yield { contentBlockDelta: { delta: { toolUse: { input: '{}' } } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'max_tokens' } }
        })
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

        const events = await collectIterator(provider.stream(messages))

        expect(events.at(-1)).toEqual({ type: 'modelMessageStopEvent', stopReason: 'maxTokens' })
      })
    })

    describe('when Bedrock blocks output with its content filter mid-stream', () => {
      const contentFilterMessage =
        'The model returned the following errors: Mantle streaming error for requestId ' +
        '00000000-0000-0000-0000-000000000000: Output blocked by content filtering policy'
      const contentFilterError = (): Error => new ValidationException({ message: contentFilterMessage, $metadata: {} })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hi')] })]

      it('ends the stream with contentFiltered', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'partial' } } }
          throw contentFilterError()
        })

        const events = await collectIterator(new BedrockModel().stream(messages))

        expect(events).toEqual([
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'partial' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelMessageStopEvent', stopReason: 'contentFiltered' },
        ])
      })

      it('ends the stream with contentFiltered when the error arrives as a stream event', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'partial' } } }
          yield { validationException: contentFilterError() }
        })

        const events = await collectIterator(new BedrockModel().stream(messages))

        expect(events).toEqual([
          { type: 'modelMessageStartEvent', role: 'assistant' },
          { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'partial' } },
          { type: 'modelContentBlockStopEvent' },
          { type: 'modelMessageStopEvent', stopReason: 'contentFiltered' },
        ])
      })

      it('keeps the partial text', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'first ' } } }
          yield { contentBlockDelta: { delta: { text: 'second' } } }
          throw contentFilterError()
        })

        const { result } = await collectGenerator(new BedrockModel().streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'contentFiltered',
          content: [new TextBlock('first second')],
        })
      })

      it('drops an unfinished tool use block', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'Let me check.' } } }
          yield { contentBlockStop: {} }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 't1', name: 'lookup' } } } }
          yield { contentBlockDelta: { delta: { toolUse: { input: '{"query": "par' } } } }
          throw contentFilterError()
        })

        const { result } = await collectGenerator(new BedrockModel().streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'contentFiltered',
          content: [new TextBlock('Let me check.')],
        })
      })

      it('keeps cited text', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'cited ' } } }
          yield {
            contentBlockDelta: {
              delta: { citation: { location: { documentChar: { documentIndex: 0, start: 0, end: 5 } }, title: 'Doc' } },
            },
          }
          throw contentFilterError()
        })

        const { result } = await collectGenerator(new BedrockModel().streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'contentFiltered',
          content: [
            new CitationsBlock({
              citations: [
                {
                  location: { type: 'documentChar', documentIndex: 0, start: 0, end: 5 },
                  sourceContent: [],
                  source: '',
                  title: 'Doc',
                },
              ],
              content: [{ text: 'cited ' }],
            }),
          ],
        })
      })

      it('drops a tool use block that was only started', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'Let me check.' } } }
          yield { contentBlockStop: {} }
          yield { contentBlockStart: { start: { toolUse: { toolUseId: 't1', name: 'lookup' } } } }
          throw contentFilterError()
        })

        const { result } = await collectGenerator(new BedrockModel().streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'contentFiltered',
          content: [new TextBlock('Let me check.')],
        })
      })

      it('drops an unfinished reasoning block', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { reasoningContent: { text: 'thinking...' } } } }
          throw contentFilterError()
        })

        const { result } = await collectGenerator(new BedrockModel().streamAggregated(messages))

        expect({ stopReason: result.stopReason, content: result.message.content }).toEqual({
          stopReason: 'contentFiltered',
          content: [],
        })
      })

      it('rethrows any other validationException', async () => {
        const error = new ValidationException({ message: 'Malformed input request', $metadata: {} })
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          throw error
        })

        await expect(collectIterator(new BedrockModel().stream(messages))).rejects.toBe(error)
      })
    })

    // Guards against https://github.com/strands-agents/harness-sdk/issues/5498.
    describe('when Bedrock streams two signed reasoning blocks under one content block index', () => {
      it('sends both blocks with their own signatures on the next request', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'first' } } } }
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'SIG1' } } } }
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'second' } } } }
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'SIG2' } } } }
          yield { contentBlockStop: { contentBlockIndex: 0 } }
          yield { contentBlockDelta: { contentBlockIndex: 1, delta: { text: 'Looking up.' } } }
          yield { contentBlockStop: { contentBlockIndex: 1 } }
          yield {
            contentBlockStart: { contentBlockIndex: 2, start: { toolUse: { toolUseId: 'tool-1', name: 'say' } } },
          }
          yield { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: '{"input":"world"}' } } } }
          yield { contentBlockStop: { contentBlockIndex: 2 } }
          yield { messageStop: { stopReason: 'tool_use' } }
        })
        const provider = new BedrockModel({ modelId: 'anthropic.claude-test' })
        const userMessage = new Message({ role: 'user', content: [new TextBlock('Look it up.')] })

        const { result } = await collectGenerator(provider.streamAggregated([userMessage]))
        const toolResult = new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'tool-1', status: 'success', content: [new TextBlock('world')] })],
        })
        await collectIterator(provider.stream([userMessage, result.message, toolResult]))

        expect(vi.mocked(ConverseStreamCommand).mock.lastCall?.[0].messages?.[1]).toEqual({
          role: 'assistant',
          content: [
            { reasoningContent: { reasoningText: { text: 'first', signature: 'SIG1' } } },
            { reasoningContent: { reasoningText: { text: 'second', signature: 'SIG2' } } },
            { text: 'Looking up.' },
            { toolUse: { toolUseId: 'tool-1', name: 'say', input: { input: 'world' } } },
          ],
        })
      })
    })

    describe('structured output enforcement', () => {
      const forcedRejection = new ValidationException({
        message:
          "This model doesn't support the toolConfig.toolChoice.tool field. Remove toolConfig.toolChoice.tool and try again.",
        $metadata: {},
      })
      const nativeRejection = new ValidationException({
        message: "This model doesn't support the outputConfig field. Remove outputConfig and try again.",
        $metadata: {},
      })
      const thinking = { type: 'adaptive' }
      const schema = z.object({ name: z.string(), age: z.number() })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Generate a person')] })]
      const structuredOutputOptions: StreamOptions = {
        toolSpecs: [
          { name: 'strands_structured_output', description: 'Output', inputSchema: zodSchemaToJsonSchema(schema) },
        ],
        toolChoice: { tool: { name: 'strands_structured_output' } },
        structuredOutputSchema: schema,
      }
      const emptyStream = (): { stream: AsyncIterable<unknown> } => ({
        stream: (async function* (): AsyncGenerator<unknown> {})(),
      })

      const sentRequests = (
        command: typeof ConverseStreamCommand | typeof ConverseCommand = ConverseStreamCommand
      ): ConverseStreamCommandInput[] => vi.mocked(command).mock.calls.map((call) => call[0])

      /** The structured output mechanism a sent Converse request uses. */
      const mechanismOf = (request: ConverseStreamCommandInput): string => {
        if (request.toolConfig?.toolChoice && 'tool' in request.toolConfig.toolChoice) return 'forced'
        return request.outputConfig?.textFormat ? 'native' : 'auto'
      }

      /** Mocks send to reject with each error in turn, then return an empty response. */
      const mockRejections = (...errors: Error[]): ReturnType<typeof vi.fn> => {
        const mockSend = vi.fn()
        for (const error of errors) mockSend.mockRejectedValueOnce(error)
        mockSend.mockImplementation(async () => emptyStream())
        mockBedrockClientImplementation({ send: mockSend })
        return mockSend
      }

      beforeEach(() => {
        clearStructuredOutputSupport()
      })

      it.each([
        { name: 'no rejection', rejections: [], expected: ['forced'] },
        { name: 'a forced tool choice rejection', rejections: [forcedRejection], expected: ['forced', 'native'] },
        {
          name: 'forced and native rejections',
          rejections: [forcedRejection, nativeRejection],
          expected: ['forced', 'native', 'auto'],
        },
      ])('falls back to the next mechanism after $name and remembers it', async ({ rejections, expected }) => {
        mockRejections(...rejections)
        const provider = new BedrockModel({ modelId: 'm1' })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(sentRequests().map(mechanismOf)).toStrictEqual(expected)

        vi.mocked(ConverseStreamCommand).mockClear()
        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(sentRequests().map(mechanismOf)).toStrictEqual([expected[expected.length - 1]])
      })

      it('falls back on a non-streaming request', async () => {
        const mockSend = vi
          .fn()
          .mockRejectedValueOnce(forcedRejection)
          .mockResolvedValue({
            output: { message: { role: 'assistant', content: [{ text: '{"name": "John", "age": 30}' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          })
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', stream: false })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(sentRequests(ConverseCommand).map(mechanismOf)).toStrictEqual(['forced', 'native'])
      })

      it('skips native output for a schema it cannot represent', async () => {
        mockRejections(forcedRejection)
        const provider = new BedrockModel({ modelId: 'm1' })
        const recordSchema = z.object({ scores: z.record(z.string(), z.number()) })

        await collectIterator(
          provider.stream(messages, { ...structuredOutputOptions, structuredOutputSchema: recordSchema })
        )

        expect(sentRequests().map(mechanismOf)).toStrictEqual(['forced', 'auto'])
      })

      it.each([
        'us.anthropic.claude-opus-5-5',
        'global.anthropic.claude-haiku-5-5', // accepts forcing; false on purpose so the retry keeps thinking (#6236)
      ])('starts at native output for %s, which the shared model info says cannot be forced', async (modelId) => {
        const mockSend = mockRejections()
        const provider = new BedrockModel({ modelId })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(mockSend).toHaveBeenCalledTimes(1)
        expect(sentRequests().map(mechanismOf)).toStrictEqual(['native'])
      })

      it('skips native output when the info override says the model lacks it', async () => {
        mockRejections(forcedRejection)
        const provider = new BedrockModel({
          modelId: 'm1',
          modelInfo: { capabilities: { nativeStructuredOutput: false } },
        })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(sentRequests().map(mechanismOf)).toStrictEqual(['forced', 'auto'])
      })

      it('surfaces an unrelated validation error without retrying', async () => {
        const mockSend = mockRejections(new ValidationException({ message: 'Malformed input request', $metadata: {} }))
        const provider = new BedrockModel({ modelId: 'm1' })

        await expect(collectIterator(provider.stream(messages, structuredOutputOptions))).rejects.toThrow(
          'Malformed input request'
        )
        expect(mockSend).toHaveBeenCalledOnce()
      })

      it('retries the next mechanism with drop_block when its replayed thinking is stale', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const bindingError = new ValidationException({
          message:
            'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
          $metadata: {},
        })
        mockRejections(forcedRejection, bindingError)
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })

        await collectIterator(provider.stream(thinkingHistory('sig'), structuredOutputOptions))

        expect(
          sentRequests().map((request) => [mechanismOf(request), request.additionalModelRequestFields])
        ).toStrictEqual([
          ['forced', undefined],
          ['native', { thinking }],
          [
            'native',
            {
              thinking: { ...thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } },
              anthropic_beta: ['thinking-binding-controls-2026-08-01'],
            },
          ],
        ])
        warnSpy.mockRestore()
      })

      it.each([
        { name: 'native', rejections: [forcedRejection] },
        { name: 'auto', rejections: [forcedRejection, nativeRejection] },
      ])('sends $name with auto tool choice, keeping the thinking config forcing strips', async ({ rejections }) => {
        mockRejections(...rejections)
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        const request = sentRequests().at(-1)
        expect(request?.toolConfig?.toolChoice).toStrictEqual({ auto: {} })
        expect(request?.additionalModelRequestFields).toStrictEqual({ thinking })
      })

      it('sends native output with the converted schema, keeping other outputConfig settings', async () => {
        mockRejections(forcedRejection)
        const provider = new BedrockModel({ modelId: 'm1', additionalArgs: { outputConfig: { effort: 'high' } } })

        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(sentRequests().at(-1)?.outputConfig).toStrictEqual({
          effort: 'high',
          textFormat: {
            type: 'json_schema',
            structure: {
              jsonSchema: {
                schema: JSON.stringify(toNativeOutputSchema(zodSchemaToJsonSchema(schema))),
                name: 'strands_structured_output',
              },
            },
          },
        })
      })
    })

    describe('stale thinking recovery', () => {
      const bindingError = new ValidationException({
        message:
          'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
        $metadata: {},
      })
      const thinking = { type: 'adaptive' }
      const dropBlockFields = {
        thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
        anthropic_beta: ['other-beta', 'thinking-binding-controls-2026-08-01'],
      }
      const messages = thinkingHistory('sig')
      const forced = {
        toolSpecs: [
          { name: 'calc', description: 'Calculator', inputSchema: { type: 'object' as const, properties: {} } },
        ],
        toolChoice: { any: {} },
      }
      const sentFields = (command: typeof ConverseStreamCommand | typeof ConverseCommand): unknown[] =>
        vi.mocked(command).mock.calls.map((call) => call[0].additionalModelRequestFields)

      it.each([
        { mode: 'streaming', stream: true, command: ConverseStreamCommand },
        { mode: 'non-streaming', stream: false, command: ConverseCommand },
      ])('retries a $mode request once with drop_block and keeps it on', async ({ stream, command }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const response = stream
          ? { stream: (async function* (): AsyncGenerator<unknown> {})() }
          : {
              output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
              stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              metrics: { latencyMs: 100 },
            }
        const mockSend = vi.fn().mockRejectedValueOnce(bindingError).mockResolvedValue(response)
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({
          modelId: 'm1',
          stream,
          additionalRequestFields: { thinking, anthropic_beta: ['other-beta'] },
        })

        await collectIterator(provider.stream(messages))

        expect(sentFields(command)).toStrictEqual([{ thinking, anthropic_beta: ['other-beta'] }, dropBlockFields])
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('retrying with drop_block'))

        await collectIterator(provider.stream(messages))

        expect(mockSend).toHaveBeenCalledTimes(3)
        expect(sentFields(command).at(-1)).toStrictEqual(dropBlockFields)

        // A history without the stale blocks, like another conversation's or a compacted one, goes out unchanged.
        await collectIterator(provider.stream(thinkingHistory('other-sig')))

        expect(sentFields(command).at(-1)).toStrictEqual({ thinking, anthropic_beta: ['other-beta'] })
        warnSpy.mockRestore()
      })

      it.each([
        {
          name: 'a caller-set block_binding',
          fields: { thinking: { ...thinking, block_binding: { prefix_mismatch_behavior: 'error' } } },
        },
        { name: 'a forced tool and no thinking config', fields: undefined, options: forced },
        {
          name: 'no replayed thinking block',
          fields: { thinking },
          history: [new Message({ role: 'user', content: [new TextBlock('Hello')] })],
        },
      ])('re-throws the binding error with $name', async ({ fields, options, history }) => {
        const mockSend = vi.fn().mockRejectedValue(bindingError)
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', ...(fields && { additionalRequestFields: fields }) })

        await expect(collectIterator(provider.stream(history ?? messages, options))).rejects.toThrow(
          'bound to a different conversation'
        )
        expect(mockSend).toHaveBeenCalledOnce()
      })

      it('retries with adaptive thinking when no thinking config is set', async () => {
        const mockSend = vi
          .fn()
          .mockRejectedValueOnce(bindingError)
          .mockResolvedValue({ stream: (async function* (): AsyncGenerator<unknown> {})() })
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1' })

        await collectIterator(provider.stream(messages))
        await collectIterator(provider.stream(messages))
        await collectIterator(provider.stream(messages, forced))

        const syntheticFields = {
          thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
          anthropic_beta: ['thinking-binding-controls-2026-08-01'],
        }
        expect(sentFields(ConverseStreamCommand)).toStrictEqual([
          undefined,
          syntheticFields,
          syntheticFields,
          undefined,
        ])
      })

      it('keeps drop_block on for thinking set in additionalArgs', async () => {
        const mockSend = vi
          .fn()
          .mockRejectedValueOnce(bindingError)
          .mockResolvedValue({ stream: (async function* (): AsyncGenerator<unknown> {})() })
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({
          modelId: 'm1',
          additionalArgs: { additionalModelRequestFields: { thinking, anthropic_beta: ['other-beta'] } },
        })

        await collectIterator(provider.stream(messages))
        await collectIterator(provider.stream(messages))

        expect(mockSend).toHaveBeenCalledTimes(3)
        expect(sentFields(ConverseStreamCommand).at(-1)).toStrictEqual(dropBlockFields)
      })

      it('does not keep drop_block on after a rejected retry', async () => {
        const temperatureError = new ValidationException({
          message: '`temperature` may only be set to 1',
          $metadata: {},
        })
        const mockSend = vi
          .fn()
          .mockRejectedValueOnce(bindingError)
          .mockRejectedValueOnce(temperatureError)
          .mockResolvedValue({ stream: (async function* (): AsyncGenerator<unknown> {})() })
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', temperature: 0.2 })

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow('temperature')
        await collectIterator(provider.stream(messages))

        expect(sentFields(ConverseStreamCommand).at(-1)).toBeUndefined()
      })

      it('re-throws the binding message on a non-validation error', async () => {
        const mockSend = vi.fn().mockRejectedValue(new Error(bindingError.message))
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow('bound to a different conversation')
        expect(mockSend).toHaveBeenCalledOnce()
      })

      it.each([
        {
          name: 'a throttle',
          retry: async () => ({
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { throttlingException: { message: 'Rate exceeded' } }
            })(),
          }),
          expected: ModelThrottledError,
        },
        {
          name: 'a context window overflow',
          retry: async () => {
            throw new Error('Input is too long for requested model')
          },
          expected: ContextWindowOverflowError,
        },
      ])('maps $name on the retry to its SDK error', async ({ retry, expected }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const mockSend = vi.fn().mockRejectedValueOnce(bindingError).mockImplementationOnce(retry)
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow(expected)
        expect(mockSend).toHaveBeenCalledTimes(2)
        warnSpy.mockRestore()
      })

      it('re-throws a second binding error without retrying again', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const mockSend = vi.fn().mockRejectedValue(bindingError)
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })

        await expect(collectIterator(provider.stream(messages))).rejects.toThrow('bound to a different conversation')
        expect(mockSend).toHaveBeenCalledTimes(2)
        warnSpy.mockRestore()
      })

      it('keeps thinking off when a forced tool choice follows the retry', async () => {
        const mockSend = vi
          .fn()
          .mockRejectedValueOnce(bindingError)
          .mockResolvedValue({ stream: (async function* (): AsyncGenerator<unknown> {})() })
        mockBedrockClientImplementation({ send: mockSend })
        const provider = new BedrockModel({ modelId: 'm1', additionalRequestFields: { thinking } })
        await collectIterator(provider.stream(messages))

        await collectIterator(provider.stream(messages, forced))

        expect(sentFields(ConverseStreamCommand).at(-1)).toBeUndefined()
      })
    })

    it.each([
      { mode: 'streaming', stream: true },
      { mode: 'non-streaming', stream: false },
    ])('passes the cancellation signal to the $mode Bedrock request', async ({ stream }) => {
      const mockSend = vi.fn(async () => {
        if (stream) {
          return {
            stream: (async function* (): AsyncGenerator<unknown> {
              yield { messageStart: { role: 'assistant' } }
              yield { messageStop: { stopReason: 'end_turn' } }
            })(),
          }
        }
        return {
          output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          metrics: { latencyMs: 100 },
        }
      })
      mockBedrockClientImplementation({ send: mockSend })
      const controller = new AbortController()
      const provider = new BedrockModel({ stream })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(provider.stream(messages, { cancelSignal: controller.signal }))

      expect(mockSend).toHaveBeenCalledWith(expect.anything(), { abortSignal: controller.signal })
    })

    it('stops a fake in-flight Bedrock producer when the signal aborts', async () => {
      let producedTokens = 0
      let producerStopped = false
      let resolveFirstToken!: () => void
      const firstTokenProduced = new Promise<void>((resolve) => {
        resolveFirstToken = resolve
      })
      const mockSend = vi.fn(async (_command: unknown, sendOptions?: unknown) => {
        const signal = (sendOptions as { abortSignal?: AbortSignal } | undefined)?.abortSignal
        return {
          stream: (async function* (): AsyncGenerator<unknown> {
            yield { messageStart: { role: 'assistant' } }
            yield { contentBlockStart: { start: {}, contentBlockIndex: 0 } }
            while (producedTokens < 20) {
              if (signal?.aborted) {
                producerStopped = true
                break
              }
              producedTokens += 1
              if (producedTokens === 1) {
                resolveFirstToken()
              }
              yield { contentBlockDelta: { delta: { text: 'token ' }, contentBlockIndex: 0 } }
              await new Promise<void>((resolve) => setTimeout(resolve, 1))
            }
            yield { contentBlockStop: { contentBlockIndex: 0 } }
            yield { messageStop: { stopReason: 'end_turn' } }
          })(),
        }
      })
      mockBedrockClientImplementation({ send: mockSend })
      const controller = new AbortController()
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const streamResult = collectIterator(provider.stream(messages, { cancelSignal: controller.signal }))
      await firstTokenProduced
      const tokensAtCancel = producedTokens
      controller.abort()
      await streamResult

      expect(producerStopped).toBe(true)
      expect(producedTokens).toBe(tokensAtCancel)
    })

    it('handles tool use input delta', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield {
          contentBlockStart: { start: { toolUse: { name: 'calc', toolUseId: 'id' } } },
        }
        yield { contentBlockDelta: { delta: { toolUse: { input: '{"a": 1}' } } } }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'tool_use' } }
        yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'toolUseInputDelta',
          input: '{"a": 1}',
        },
      })
    })

    it('handles reasoning content delta with both text and signature, as well as redactedContent', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield {
          contentBlockDelta: {
            delta: { reasoningContent: { text: 'thinking...', signature: 'sig123' } },
          },
        }
        yield {
          contentBlockDelta: {
            delta: { reasoningContent: { redactedContent: new Uint8Array(1) } },
          },
        }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn' } }
        yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'reasoningContentDelta',
          text: 'thinking...',
          signature: 'sig123',
          providerData: { provider: 'anthropic', modelId: expect.any(String), data: {} },
        },
      })
      expect(events).toContainEqual({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'reasoningContentDelta',
          redactedContent: new Uint8Array(1),
          providerData: { provider: 'anthropic', modelId: expect.any(String), data: {} },
        },
      })
    })

    it('handles reasoning content delta with only text, skips unsupported types', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield {
          contentBlockDelta: {
            delta: { reasoningContent: { text: 'thinking...' } },
          },
        }
        yield {
          contentBlockDelta: {
            delta: { unknown: 'type' },
          },
        }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn' } }
        yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
        yield { unknown: 'type' }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const reasoningDelta = events.find(
        (e) => e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'reasoningContentDelta'
      )
      expect(reasoningDelta).toBeDefined()
      if (
        reasoningDelta?.type === 'modelContentBlockDeltaEvent' &&
        reasoningDelta.delta.type === 'reasoningContentDelta'
      ) {
        expect(reasoningDelta.delta.text).toBe('thinking...')
        expect(reasoningDelta.delta.signature).toBeUndefined()
      }
    })

    it('handles reasoning content delta with only signature', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield {
          contentBlockDelta: {
            delta: { reasoningContent: { signature: 'sig123' } },
          },
        }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn' } }
        yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const reasoningDelta = events.find(
        (e) => e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'reasoningContentDelta'
      )
      expect(reasoningDelta).toBeDefined()
      if (
        reasoningDelta?.type === 'modelContentBlockDeltaEvent' &&
        reasoningDelta.delta.type === 'reasoningContentDelta'
      ) {
        expect(reasoningDelta.delta.text).toBeUndefined()
        expect(reasoningDelta.delta.signature).toBe('sig123')
      }
    })

    it('handles cache usage metrics', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield { contentBlockDelta: { delta: { text: 'Hello' } } }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn' } }
        yield {
          metadata: {
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              totalTokens: 150,
              cacheReadInputTokens: 80,
              cacheWriteInputTokens: 20,
            },
          },
        }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toBeDefined()
      if (metadataEvent?.type === 'modelMetadataEvent') {
        expect(metadataEvent.usage?.cacheReadInputTokens).toBe(80)
        expect(metadataEvent.usage?.cacheWriteInputTokens).toBe(20)
      }
    })

    it('handles cache usage metrics in non-streaming mode', async () => {
      const mockSend = vi.fn(async () => ({
        output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
        stopReason: 'end_turn',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          cacheReadInputTokens: 80,
          cacheWriteInputTokens: 20,
        },
        metrics: { latencyMs: 100 },
      }))
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream: false })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          cacheReadInputTokens: 80,
          cacheWriteInputTokens: 20,
        },
        metrics: { latencyMs: 100 },
      })
    })

    it('omits cache counters in non-streaming mode when usage does not report them', async () => {
      const mockSend = vi.fn(async () => ({
        output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        metrics: { latencyMs: 100 },
      }))
      mockBedrockClientImplementation({ send: mockSend })

      const provider = new BedrockModel({ stream: false })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toEqual({
        type: 'modelMetadataEvent',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        metrics: { latencyMs: 100 },
      })
    })

    it('handles trace in metadata', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield { contentBlockDelta: { delta: { text: 'Hello' } } }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn' } }
        yield {
          metadata: {
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            trace: { guardrail: { action: 'INTERVENED' } },
          },
        }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const metadataEvent = events.find((e) => e.type === 'modelMetadataEvent')
      expect(metadataEvent).toBeDefined()
      if (metadataEvent?.type === 'modelMetadataEvent') {
        expect(metadataEvent.trace).toBeDefined()
      }
    })

    it('handles additionalModelResponseFields', async () => {
      setupMockSend(async function* () {
        yield { messageStart: { role: 'assistant' } }
        yield { contentBlockStart: {} }
        yield { contentBlockDelta: { delta: { text: 'Hello' } } }
        yield { contentBlockStop: {} }
        yield { messageStop: { stopReason: 'end_turn', additionalModelResponseFields: { customField: 'value' } } }
        yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
      })

      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      const stopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
      expect(stopEvent).toBeDefined()
      if (stopEvent?.type === 'modelMessageStopEvent') {
        expect(stopEvent.additionalModelResponseFields).toStrictEqual({ customField: 'value' })
      }
    })

    describe('handles all stop reason types', () => {
      const stopReasons = [
        ['end_turn', 'endTurn'],
        ['tool_use', 'toolUse'],
        ['max_tokens', 'maxTokens'],
        ['stop_sequence', 'stopSequence'],
        ['content_filtered', 'contentFiltered'],
        ['guardrail_intervened', 'guardrailIntervened'],
        ['model_context_window_exceeded', 'modelContextWindowExceeded'],
        ['new_stop_reason', 'newStopReason'],
      ]
      for (const [bedrockReason, expectedReason] of stopReasons) {
        it(`handles ${bedrockReason} stop reason types`, async () => {
          setupMockSend(async function* () {
            yield { messageStart: { role: 'assistant' } }
            yield { messageStop: { stopReason: bedrockReason } }
            yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
          })

          const provider = new BedrockModel()
          const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

          const events = []
          for await (const event of provider.stream(messages)) {
            events.push(event)
          }

          const stopEvent = events.find((e) => e.type === 'modelMessageStopEvent')
          expect(stopEvent).toBeDefined()
          if (stopEvent?.type === 'modelMessageStopEvent') {
            expect(stopEvent.stopReason).toBe(expectedReason)
          }
        })
      }
    })

    describe('throttling', () => {
      it('throws ModelThrottledError when throttlingException is received', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { throttlingException: { message: 'Rate exceeded' } }
        })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // consume stream
          }
        }).rejects.toThrow(ModelThrottledError)
      })

      it('includes throttling message in ModelThrottledError', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { throttlingException: { message: 'Too many requests' } }
        })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // consume stream
          }
        }).rejects.toThrow('Too many requests')
      })

      it('uses default message when throttlingException has no message', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { throttlingException: {} }
        })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        await expect(async () => {
          for await (const _ of provider.stream(messages)) {
            // consume stream
          }
        }).rejects.toThrow('Request was throttled by the model provider')
      })

      it.each([
        {
          label: 'ThrottlingException with HTTP 429 metadata',
          error: Object.assign(new Error('Too many tokens, please wait before trying again.'), {
            name: 'ThrottlingException',
            $metadata: { httpStatusCode: 429 },
          }),
        },
        {
          label: 'HTTP 429 metadata without ThrottlingException name',
          error: Object.assign(new Error('Rate limit exceeded'), {
            name: 'BedrockRuntimeServiceException',
            $metadata: { httpStatusCode: 429 },
          }),
        },
        {
          label: 'TooManyRequestsException',
          error: Object.assign(new Error('Too many requests'), {
            name: 'TooManyRequestsException',
          }),
        },
        {
          label: 'throttling retryable trait',
          error: Object.assign(new Error('Slow down'), {
            name: 'ServiceException',
            $retryable: { throttling: true },
          }),
        },
      ])('maps request-level $label to ModelThrottledError on stream and streamAggregated', async ({ error }) => {
        const mockSend = vi.fn().mockRejectedValue(error)
        mockBedrockClientImplementation({ send: mockSend })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const streamError = await collectIterator(provider.stream(messages)).catch((caught: unknown) => caught)
        expect(streamError).toBeInstanceOf(ModelThrottledError)
        expect((streamError as ModelThrottledError).message).toBe(error.message)
        expect((streamError as ModelThrottledError).cause).toBe(error)

        const aggregatedError = await collectGenerator(provider.streamAggregated(messages)).catch(
          (caught: unknown) => caught
        )
        expect(aggregatedError).toBeInstanceOf(ModelThrottledError)
        expect((aggregatedError as ModelThrottledError).message).toBe(error.message)
        expect((aggregatedError as ModelThrottledError).cause).toBe(error)
      })

      it('maps request-level ThrottlingException in non-streaming mode to ModelThrottledError', async () => {
        const throttlingError = Object.assign(new Error('Too many tokens, please wait before trying again.'), {
          name: 'ThrottlingException',
          $metadata: { httpStatusCode: 429 },
        })
        mockBedrockClientImplementation({ send: vi.fn().mockRejectedValue(throttlingError) })

        const provider = new BedrockModel({ stream: false })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const caught = await collectIterator(provider.stream(messages)).catch((error: unknown) => error)
        expect(caught).toBeInstanceOf(ModelThrottledError)
        expect((caught as ModelThrottledError).cause).toBe(throttlingError)
      })
    })

    describe('network errors', () => {
      it.each([
        {
          label: 'TimeoutError with ECONNRESET',
          error: Object.assign(new Error('socket hang up'), { name: 'TimeoutError', code: 'ECONNRESET' }),
        },
        {
          label: 'ECONNRESET socket error',
          error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        },
        {
          label: 'nested cause with ECONNREFUSED',
          error: new Error('request failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          }),
        },
        {
          label: 'nested undici transport code',
          error: new Error('fetch failed', {
            cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
          }),
        },
        {
          label: 'HTTP/2 stream reset',
          error: Object.assign(new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'), {
            code: 'ERR_HTTP2_STREAM_ERROR',
          }),
        },
        {
          label: 'HTTP/2 session closed',
          error: Object.assign(new Error('Session closed with error code 2'), { code: 'ERR_HTTP2_SESSION_ERROR' }),
        },
        {
          label: 'HTTP/2 GOAWAY',
          error: Object.assign(new Error('New streams cannot be created after receiving a GOAWAY'), {
            code: 'ERR_HTTP2_GOAWAY_SESSION',
          }),
        },
        {
          label: 'HTTP/2 pending stream canceled by a connect failure',
          error: Object.assign(new Error('The pending stream has been canceled (caused by: connect ECONNREFUSED)'), {
            code: 'ERR_HTTP2_STREAM_CANCEL',
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          }),
        },
        {
          label: 'fetch TypeError',
          error: new TypeError('Failed to fetch'),
        },
        {
          label: 'NetworkingError',
          error: Object.assign(new Error('connect ETIMEDOUT'), { name: 'NetworkingError' }),
        },
      ])('maps $label to ModelNetworkError on stream and streamAggregated', async ({ error }) => {
        mockBedrockClientImplementation({ send: vi.fn().mockRejectedValue(error) })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const streamError = await collectIterator(provider.stream(messages)).catch((caught: unknown) => caught)
        expect(streamError).toBeInstanceOf(ModelNetworkError)
        expect((streamError as ModelNetworkError).message).toBe(error.message)
        expect((streamError as ModelNetworkError).cause).toBe(error)

        const aggregatedError = await collectGenerator(provider.streamAggregated(messages)).catch(
          (caught: unknown) => caught
        )
        expect(aggregatedError).toBeInstanceOf(ModelNetworkError)
        expect((aggregatedError as ModelNetworkError).message).toBe(error.message)
        expect((aggregatedError as ModelNetworkError).cause).toBe(error)
      })

      it('maps mid-stream connection failure to ModelNetworkError', async () => {
        const disconnectError = Object.assign(new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'), {
          code: 'ERR_HTTP2_STREAM_ERROR',
        })
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          throw disconnectError
        })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const caught = await collectIterator(provider.stream(messages)).catch((error: unknown) => error)
        expect(caught).toBeInstanceOf(ModelNetworkError)
        expect((caught as ModelNetworkError).cause).toBe(disconnectError)
      })

      it.each([
        {
          label: 'ValidationException',
          error: new ValidationException({ message: 'Invalid parameter', $metadata: { httpStatusCode: 400 } }),
        },
        {
          label: 'AccessDeniedException',
          error: Object.assign(new Error('Access denied'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          }),
        },
        {
          label: 'AbortError',
          error: Object.assign(new Error('Request aborted'), { name: 'AbortError' }),
        },
        {
          label: 'AbortError caused by AbortSignal.timeout',
          error: Object.assign(new Error('Request aborted'), {
            name: 'AbortError',
            cause: new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
          }),
        },
      ])('does not misclassify $label as ModelThrottledError or ModelNetworkError', async ({ error }) => {
        mockBedrockClientImplementation({ send: vi.fn().mockRejectedValue(error) })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        const caught = await collectIterator(provider.stream(messages)).catch((thrown: unknown) => thrown)
        expect(caught).toBe(error)
        expect(caught).not.toBeInstanceOf(ModelThrottledError)
        expect(caught).not.toBeInstanceOf(ModelNetworkError)
      })
    })
  })

  describe('system prompt formatting', async () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('appends a cache point to a string system prompt with cacheConfig', async () => {
      // Regression guard for https://github.com/strands-agents/harness-sdk/issues/3144.
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: 'You are a helpful assistant',
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }, { cachePoint: { type: 'default' } }],
          },
        ],
        system: [{ text: 'You are a helpful assistant' }, { cachePoint: { type: 'default' } }],
      })
    })

    it('formats array system prompt with text blocks only', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          { type: 'textBlock', text: 'You are a helpful assistant' },
          { type: 'textBlock', text: 'Additional context here' },
        ] as SystemContentBlock[],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [{ text: 'You are a helpful assistant' }, { text: 'Additional context here' }],
      })
    })

    it('formats array system prompt with cache points', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          { type: 'textBlock', text: 'You are a helpful assistant' },
          { type: 'textBlock', text: 'Large context document' },
          { type: 'cachePointBlock', cacheType: 'default' },
        ] as SystemContentBlock[],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [
          { text: 'You are a helpful assistant' },
          { text: 'Large context document' },
          { cachePoint: { type: 'default' } },
        ],
      })
    })

    it('does not warn when array system prompt is provided without cacheConfig', async () => {
      const provider = new BedrockModel()
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          { type: 'textBlock', text: 'You are a helpful assistant' },
          { type: 'cachePointBlock', cacheType: 'default' },
        ] as SystemContentBlock[],
      }

      collectIterator(provider.stream(messages, options))

      // Verify no warning was logged
      expect(warnSpy).not.toHaveBeenCalled()

      // Verify array is used as-is
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [{ text: 'You are a helpful assistant' }, { cachePoint: { type: 'default' } }],
      })

      warnSpy.mockRestore()
    })

    it('adds cache point after tools when cacheConfig enabled', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }, { cachePoint: { type: 'default' } }],
          },
        ],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: 'calculator',
                description: 'Calculate',
                inputSchema: { json: { type: 'object' } },
              },
            },
            { cachePoint: { type: 'default' } },
          ],
        },
      })
    })

    it('adds cache points to tools and messages when cacheConfig enabled', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('Hello')] }),
        new Message({ role: 'assistant', content: [new TextBlock('Hi')] }),
      ]
      const options: StreamOptions = {
        systemPrompt: 'You are a helpful assistant',
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'You are a helpful assistant' }, { cachePoint: { type: 'default' } }])
      expect(call?.toolConfig?.tools).toStrictEqual([
        {
          toolSpec: {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { json: { type: 'object' } },
          },
        },
        { cachePoint: { type: 'default' } },
      ])
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default' } })
      const assistantMsg = call?.messages?.[1]
      const assistantLastBlock = assistantMsg?.content?.[assistantMsg.content.length - 1]
      expect(assistantLastBlock).not.toStrictEqual({ cachePoint: { type: 'default' } })
    })

    it('propagates cacheConfig ttls independently to tools and last user message', async () => {
      const provider = new BedrockModel({
        cacheConfig: { strategy: 'auto', toolsTTL: '1h', messagesTTL: '5m' },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.toolConfig?.tools).toStrictEqual([
        {
          toolSpec: {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { json: { type: 'object' } },
          },
        },
        { cachePoint: { type: 'default', ttl: '1h' } },
      ])
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default', ttl: '5m' } })
    })

    it('propagates only toolsTTL when messagesTTL is not set', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', toolsTTL: '1h' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      const toolsLast = call?.toolConfig?.tools?.[call.toolConfig.tools.length - 1]
      expect(toolsLast).toStrictEqual({ cachePoint: { type: 'default', ttl: '1h' } })
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default' } })
    })

    it('raises the inherited tools TTL to a longer messagesTTL', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      const toolsLast = call?.toolConfig?.tools?.[call.toolConfig.tools.length - 1]
      expect(toolsLast).toStrictEqual({ cachePoint: { type: 'default', ttl: '1h' } })
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default', ttl: '1h' } })
    })

    it('omits ttl on auto-injected cache points when no ttl is set', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        toolSpecs: [
          {
            name: 'calculator',
            description: 'Calculate',
            inputSchema: { type: 'object' },
          },
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      const toolsLast = call?.toolConfig?.tools?.[call.toolConfig.tools.length - 1]
      expect(toolsLast).toStrictEqual({ cachePoint: { type: 'default' } })
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default' } })
    })

    it('applies the configured messagesTTL over a null ttl on the caller point', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
      const point = new CachePointBlock({ cacheType: 'default' })
      // Off the typed path, but reachable from untyped JSON: a null ttl is not a ttl.
      ;(point as unknown as { ttl: string | null }).ttl = null
      const messages = [new Message({ role: 'user', content: [new TextBlock('durable ask'), point] })]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default', ttl: '1h' } },
      ])
    })

    it('replaces a leading caller-placed cache point with automatic placement', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [new CachePointBlock({ cacheType: 'default' }), new TextBlock('durable ask')],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([{ text: 'durable ask' }, { cachePoint: { type: 'default' } }])
    })

    it('leaves a message that was only a cache point empty', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new CachePointBlock({ cacheType: 'default' })] })]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([])
    })

    it('honors a cache point the caller placed in the last user message', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('<context-status>rebuilt each call</context-status>'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default' } },
        { text: '<context-status>rebuilt each call</context-status>' },
      ])
    })

    it('keeps only the first of three cache points, and gives it the configured ttl', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('per-call'),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('more per-call'),
            new CachePointBlock({ cacheType: 'default' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default', ttl: '1h' } },
        { text: 'per-call' },
        { text: 'more per-call' },
      ])
    })

    it('relocates an honored cache point over the adjacent document run only', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const earlier = new DocumentBlock({ name: 'earlier', format: 'md', source: { bytes: new Uint8Array([1]) } })
      const adjacent = new DocumentBlock({ name: 'adjacent', format: 'md', source: { bytes: new Uint8Array([2]) } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('analyze these'),
            earlier,
            new TextBlock('notes'),
            adjacent,
            new CachePointBlock({ cacheType: 'default' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'analyze these' },
        { document: { name: 'earlier', format: 'md', source: { bytes: new Uint8Array([1]) } } },
        { text: 'notes' },
        { cachePoint: { type: 'default' } },
        { document: { name: 'adjacent', format: 'md', source: { bytes: new Uint8Array([2]) } } },
      ])
    })

    it('still strips cache points in earlier messages', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [new TextBlock('old ask'), new CachePointBlock({ cacheType: 'default' })],
        }),
        new Message({ role: 'assistant', content: [new TextBlock('reply')] }),
        new Message({
          role: 'user',
          content: [new TextBlock('new ask'), new CachePointBlock({ cacheType: 'default' })],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.map((msg) => msg.content)).toStrictEqual([
        [{ text: 'old ask' }],
        [{ text: 'reply' }],
        [{ text: 'new ask' }, { cachePoint: { type: 'default' } }],
      ])
    })

    it('applies the configured messagesTTL to an honored cache point without one', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default', ttl: '1h' } },
        { text: 'per-call' },
      ])
    })

    it('does not forward an empty configured messagesTTL', async () => {
      // "" is not a TTL - Bedrock rejects it against its enum - and Python drops it, so TS must too.
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '' as never } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default', ttl: '1h' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default' } },
        { text: 'per-call' },
      ])
    })

    it('normalizes the ttl of a relocated cache point', async () => {
      // The relocation path must normalize too: a caller ttl there is just as capable of a rejection.
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '5m' } })
      const doc = new DocumentBlock({ name: 'd', format: 'md', source: { bytes: new Uint8Array([1]) } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('analyze'),
            doc,
            new CachePointBlock({ cacheType: 'default', ttl: '1h' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'analyze' },
        { cachePoint: { type: 'default', ttl: '5m' } },
        { document: { name: 'd', format: 'md', source: { bytes: new Uint8Array([1]) } } },
        { text: 'per-call' },
      ])
    })

    it('normalizes a hand-placed ttl to the configured one', async () => {
      // A caller ttl can invalidate the request: Bedrock rejects a longer ttl after a shorter one.
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
      const messages = [
        new Message({
          role: 'user',
          // A trailing block makes the honored POSITION observable: a strip-and-re-append would move
          // the point to the end, so this also fails against the behaviour this change replaces.
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default', ttl: '5m' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default', ttl: '1h' } },
        { text: 'per-call' },
      ])
    })

    it('drops a hand-placed ttl when no messagesTTL is configured', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('durable ask'),
            new CachePointBlock({ cacheType: 'default', ttl: '1h' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'durable ask' },
        { cachePoint: { type: 'default' } },
        { text: 'per-call' },
      ])
    })

    it('relocates an honored cache point ahead of a directly preceding non-PDF document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('analyze this'),
            new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'analyze this' },
        { cachePoint: { type: 'default' } },
        { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
        { text: 'per-call' },
      ])
    })

    it('does not relocate an honored cache point a document does not directly precede', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('analyze this'),
            new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
            new TextBlock('notes'),
            new CachePointBlock({ cacheType: 'default' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'analyze this' },
        { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
        { text: 'notes' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('leaves an honored cache point after a PDF document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('analyze this'),
            new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } }),
            new CachePointBlock({ cacheType: 'default' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'analyze this' },
        { document: { name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } } },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('drops an honored cache point when a non-PDF document leads the message', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
            new CachePointBlock({ cacheType: 'default' }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
      ])
    })

    it('places no fallback cache point after one dropped behind a leading document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
            new CachePointBlock({ cacheType: 'default' }),
            new TextBlock('per-call'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      // The blocks after a caller-placed point are per-call content, so no fallback point lands after them.
      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
        { text: 'per-call' },
      ])
    })

    describe('cache sections', () => {
      const toolSpecs = [{ name: 'calculator', description: 'Calculate', inputSchema: { type: 'object' as const } }]
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      /** The auto-injected cache points, as [tools, lastUserMessage]. */
      const cachePoints = (): [unknown, unknown] => {
        const call = mockConverseStreamCommand.mock.lastCall?.[0]
        const tools = call?.toolConfig?.tools ?? []
        const userMsg = call?.messages?.[0]
        const content = userMsg?.content ?? []
        const toolsLast = tools[tools.length - 1]
        const messagesLast = content[content.length - 1]
        return [
          toolsLast && 'cachePoint' in toolsLast ? toolsLast.cachePoint : undefined,
          messagesLast && 'cachePoint' in messagesLast ? messagesLast.cachePoint : undefined,
        ]
      }

      /** The cache points in `system`, in order. */
      const systemCachePoints = (): unknown[] =>
        (mockConverseStreamCommand.mock.lastCall?.[0]?.system ?? [])
          .filter((block) => 'cachePoint' in block)
          .map((block) => ('cachePoint' in block ? block.cachePoint : undefined))

      const systemPromptWith = (ttl?: string): SystemContentBlock[] => [
        new TextBlock('durable system prompt'),
        new CachePointBlock({ cacheType: 'default', ...(ttl === undefined ? {} : { ttl }) }),
      ]

      it('drops the tools cache point when a request would carry more than four', async () => {
        // Three caller-placed system points plus the tools and message points make five; Bedrock accepts four.
        const provider = new BedrockModel({ cacheConfig: {} })
        const systemPrompt = [
          new TextBlock('a'),
          new CachePointBlock({ cacheType: 'default' }),
          new TextBlock('b'),
          new CachePointBlock({ cacheType: 'default' }),
          new TextBlock('c'),
          new CachePointBlock({ cacheType: 'default' }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt }))

        const [tools, conversation] = cachePoints()
        expect([tools, systemCachePoints().length, conversation]).toStrictEqual([undefined, 3, { type: 'default' }])
      })

      it('keeps the 1h tools cache point and drops the first system point instead', async () => {
        // Dropping the earliest point would drop the only 1h point, and with it the 1h TTL the caller set.
        const provider = new BedrockModel({ cacheConfig: { toolsTTL: '1h' } })
        const systemPrompt = [
          new TextBlock('a'),
          new CachePointBlock({ cacheType: 'default' }),
          new TextBlock('b'),
          new CachePointBlock({ cacheType: 'default' }),
          new TextBlock('c'),
          new CachePointBlock({ cacheType: 'default' }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt }))

        const system = mockConverseStreamCommand.mock.lastCall?.[0]?.system ?? []
        expect(cachePoints()).toStrictEqual([{ type: 'default', ttl: '1h' }, { type: 'default' }])
        expect(system.map((block) => ('text' in block ? block.text : 'P'))).toStrictEqual(['a', 'b', 'P', 'c', 'P'])
      })

      it('raises the system cache point to a longer messagesTTL when the request carries no tools', async () => {
        const provider = new BedrockModel({ cacheConfig: { messagesTTL: '1h' } })

        collectIterator(provider.stream(messages, { systemPrompt: 'durable system prompt' }))

        expect([systemCachePoints(), cachePoints()[1]]).toStrictEqual([
          [{ type: 'default', ttl: '1h' }],
          { type: 'default', ttl: '1h' },
        ])
      })

      it('caches every section when no strategy is given', async () => {
        // strategy defaults to 'auto', so a config that omits it still enables caching.
        const provider = new BedrockModel({ cacheConfig: {} })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
      })

      it('caches only the tool definitions when messagesTTL is false', async () => {
        const provider = new BedrockModel({ cacheConfig: { messagesTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([{ type: 'default' }, undefined])
      })

      it('caches only the conversation when toolsTTL is false', async () => {
        const provider = new BedrockModel({ cacheConfig: { toolsTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([undefined, { type: 'default' }])
      })

      it('emits nothing when every section is disabled', async () => {
        const provider = new BedrockModel({ cacheConfig: { toolsTTL: false, messagesTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([undefined, undefined])
      })

      it('warns through warnOnce when auto finds no caching support', async () => {
        const provider = new BedrockModel({ modelId: 'meta.llama3-70b-instruct-v1:0', cacheConfig: {} })

        await collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([undefined, undefined])
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('does not support automatic caching')
        )
      })

      it('applies the shared ttl to both sections', async () => {
        // Bedrock requires checkpoint TTLs to be non-increasing across toolConfig then messages, which
        // equal values satisfy.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([
          { type: 'default', ttl: '1h' },
          { type: 'default', ttl: '1h' },
        ])
      })

      it('lets a per-section ttl override the shared ttl', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', messagesTTL: '5m' } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([
          { type: 'default', ttl: '1h' },
          { type: 'default', ttl: '5m' },
        ])
      })

      it('treats an empty ttl as unset rather than shipping it', async () => {
        // Bedrock validates ttl against an enum and rejects ''.
        const provider = new BedrockModel({ cacheConfig: { ttl: '', messagesTTL: '' } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
      })

      it('falls through an empty per-section ttl to the shared ttl', async () => {
        // An empty section ttl is unconfigured rather than an override, so the shared one applies.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', messagesTTL: '' } })

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(cachePoints()).toStrictEqual([
          { type: 'default', ttl: '1h' },
          { type: 'default', ttl: '1h' },
        ])
      })

      it('applies the shared ttl to a caller-placed system cache point', async () => {
        // Bedrock rejects a TTL that exceeds an earlier checkpoint's, so a shared ttl that reached tools
        // and messages but not the system point between them would emit an invalid request.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        const [tools, messagePoint] = cachePoints()
        expect([tools, systemCachePoints(), messagePoint]).toStrictEqual([
          { type: 'default', ttl: '1h' },
          [{ type: 'default', ttl: '1h' }],
          { type: 'default', ttl: '1h' },
        ])
      })

      it('falls through an empty system cache point ttl to the shared ttl', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith('') }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '1h' }])
      })

      it('leaves a system cache point ttl the caller wrote as written', async () => {
        // Two conflicting TTLs are the caller's to reconcile; only an absent one is filled in.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith('5m') }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '5m' }])
      })

      it('leaves a system cache point alone when no ttl is configured', async () => {
        const provider = new BedrockModel({ cacheConfig: {} })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('leaves a system cache point alone when the model does not support caching', async () => {
        // A config that never reaches the wire must not reach the system point either.
        const provider = new BedrockModel({ modelId: 'meta.llama3-70b-instruct-v1:0', cacheConfig: { ttl: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('does not mutate the system prompt blocks the caller owns', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })
        const systemPrompt = systemPromptWith()

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '1h' }])
        expect((systemPrompt[1] as CachePointBlock).ttl).toBeUndefined()
      })

      it('applies the shared ttl to every system cache point', async () => {
        // Every checkpoint has to move together; a TTL on only the first would leave the rest behind it.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })
        const systemPrompt: SystemContentBlock[] = [
          new TextBlock('a'),
          new CachePointBlock({ cacheType: 'default' }),
          new TextBlock('b'),
          new CachePointBlock({ cacheType: 'default' }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt }))

        expect(systemCachePoints()).toStrictEqual([
          { type: 'default', ttl: '1h' },
          { type: 'default', ttl: '1h' },
        ])
      })

      it('treats an empty shared ttl as unconfigured', async () => {
        // An empty TTL is not a TTL, so it must not reach the wire for the Bedrock enum to reject. Asserted
        // without tools so the tools checkpoint cannot be what holds the fill-in back.
        const provider = new BedrockModel({ cacheConfig: { ttl: '' } })

        collectIterator(provider.stream(messages, { systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('drops an empty system cache point ttl when no ttl is configured', async () => {
        // A falsy TTL is not a TTL: Bedrock validates ttl against an enum and rejects ''. No fill-in applies
        // here, so normalizing is the only thing standing between the caller's '' and a rejected request.
        const provider = new BedrockModel({})

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith('') }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('fills an empty system cache point ttl with the shorter tools ttl', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', toolsTTL: '5m', messagesTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith('') }))

        const [tools] = cachePoints()
        expect([tools, systemCachePoints()]).toStrictEqual([
          { type: 'default', ttl: '5m' },
          [{ type: 'default', ttl: '5m' }],
        ])
      })

      it('does not mutate a system cache point whose empty ttl it drops', async () => {
        // The caller owns the block, so normalizing must not reach back into it.
        const provider = new BedrockModel({})
        const systemPrompt = systemPromptWith('')

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default' }])
        expect((systemPrompt[1] as CachePointBlock).ttl).toBe('')
      })

      it('fills a system cache point with the shared ttl lowered to a shorter toolsTTL', async () => {
        // Bedrock rejects a TTL longer than an earlier checkpoint's, so the inherited ttl drops to the tools one.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', toolsTTL: '5m', messagesTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        const [tools] = cachePoints()
        expect([tools, systemCachePoints()]).toStrictEqual([
          { type: 'default', ttl: '5m' },
          [{ type: 'default', ttl: '5m' }],
        ])
      })

      it('fills a system cache point with the shared ttl behind a longer toolsTTL', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '5m', toolsTTL: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        const [tools] = cachePoints()
        expect([tools, systemCachePoints()]).toStrictEqual([
          { type: 'default', ttl: '1h' },
          [{ type: 'default', ttl: '5m' }],
        ])
      })

      it('applies the shared ttl when the tools section carries it too', async () => {
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', toolsTTL: '1h' } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '1h' }])
      })

      it('applies the shared ttl when the tools section is disabled', async () => {
        // No tools checkpoint means nothing precedes the system point, so the shared ttl is safe.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', toolsTTL: false } })

        collectIterator(provider.stream(messages, { toolSpecs, systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '1h' }])
      })

      it('keeps the shared ttl within a shorter toolsTTL when the request carries no tools', async () => {
        // The order is settled from the config, so a section's TTL does not change with the tools of one call.
        const provider = new BedrockModel({ cacheConfig: { ttl: '1h', toolsTTL: '5m' } })

        collectIterator(provider.stream(messages, { systemPrompt: systemPromptWith() }))

        expect(systemCachePoints()).toStrictEqual([{ type: 'default', ttl: '5m' }])
      })

      it('resolves the ttl for a caller-placed cache point too', async () => {
        // The honored path takes its own route to the cache point, so it needs the same resolution:
        // `true` enables the section without being a duration, and the shared ttl still applies.
        const placed = [
          new Message({
            role: 'user',
            content: [new TextBlock('durable prefix'), new CachePointBlock({ cacheType: 'default' })],
          }),
        ]

        const enabledWithoutDuration = new BedrockModel({ cacheConfig: { messagesTTL: true } })
        collectIterator(enabledWithoutDuration.stream(placed))
        expect(mockConverseStreamCommand.mock.lastCall?.[0]?.messages?.[0]?.content).toStrictEqual([
          { text: 'durable prefix' },
          { cachePoint: { type: 'default' } },
        ])

        const sharedTTL = new BedrockModel({ cacheConfig: { ttl: '1h' } })
        collectIterator(sharedTTL.stream(placed))
        expect(mockConverseStreamCommand.mock.lastCall?.[0]?.messages?.[0]?.content).toStrictEqual([
          { text: 'durable prefix' },
          { cachePoint: { type: 'default', ttl: '1h' } },
        ])
      })

      it('ignores cacheKey: it does not change the request shape', () => {
        // Bedrock does not consume cacheKey, so it must not reach the request.
        const withoutKey = new BedrockModel({ modelId: 'anthropic.claude-test-model', cacheConfig: {} })
        const withKey = new BedrockModel({
          modelId: 'anthropic.claude-test-model',
          cacheConfig: { cacheKey: 'tenant-42' },
        })

        collectIterator(withoutKey.stream(messages, { toolSpecs }))
        const withoutKeyRequest = mockConverseStreamCommand.mock.lastCall?.[0]

        collectIterator(withKey.stream(messages, { toolSpecs }))
        const withKeyRequest = mockConverseStreamCommand.mock.lastCall?.[0]

        expect(withKeyRequest).toStrictEqual(withoutKeyRequest)
      })
    })

    describe('per-call trailing blocks', () => {
      const lastContent = (): unknown[] => mockConverseStreamCommand.mock.lastCall?.[0]?.messages?.[0]?.content ?? []

      it('places the cache point ahead of the per-call tail', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('durable ask'), new TextBlock('per-call')] }),
        ]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 1 }))

        expect(lastContent()).toStrictEqual([
          { text: 'durable ask' },
          { cachePoint: { type: 'default' } },
          { text: 'per-call' },
        ])
      })

      it('places the cache point ahead of every block of a multi-block tail', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
        const messages = [
          new Message({
            role: 'user',
            content: [new TextBlock('durable ask'), new TextBlock('injected'), new TextBlock('status')],
          }),
        ]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 2 }))

        expect(lastContent()).toStrictEqual([
          { text: 'durable ask' },
          { cachePoint: { type: 'default' } },
          { text: 'injected' },
          { text: 'status' },
        ])
      })

      it('appends the cache point at the end when no per-call tail is marked', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('a'), new TextBlock('b')] })]

        collectIterator(provider.stream(messages))

        expect(lastContent()).toStrictEqual([{ text: 'a' }, { text: 'b' }, { cachePoint: { type: 'default' } }])
      })

      it('skips the cache point when the whole message is per-call content', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('per-call only')] })]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 1 }))

        expect(lastContent()).toStrictEqual([{ text: 'per-call only' }])
      })

      it('steps a per-call boundary back over a directly preceding non-PDF document', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new TextBlock('analyze this'),
              new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
              new TextBlock('per-call'),
            ],
          }),
        ]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 1 }))

        // Bedrock rejects a cache point directly after a non-PDF document; the per-call path is routed
        // through the same honor logic, so the same step-back applies.
        expect(lastContent()).toStrictEqual([
          { text: 'analyze this' },
          { cachePoint: { type: 'default' } },
          { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
          { text: 'per-call' },
        ])
      })

      it('applies the configured messages TTL to a per-call boundary', () => {
        const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', messagesTTL: '1h' } })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('durable ask'), new TextBlock('per-call')] }),
        ]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 1 }))

        expect(lastContent()).toStrictEqual([
          { text: 'durable ask' },
          { cachePoint: { type: 'default', ttl: '1h' } },
          { text: 'per-call' },
        ])
      })

      it('emits no cache point for a per-call tail when caching is not configured', () => {
        const provider = new BedrockModel({})
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('durable ask'), new TextBlock('per-call')] }),
        ]

        collectIterator(provider.stream(messages, { dynamicTrailingBlocks: 1 }))

        expect(lastContent()).toStrictEqual([{ text: 'durable ask' }, { text: 'per-call' }])
      })
    })

    describe('Nova cache points', () => {
      const NOVA = 'us.amazon.nova-pro-v1:0'
      const toolSpecs = [{ name: 'calculator', description: 'Calculate', inputSchema: { type: 'object' as const } }]
      const toolTurn = [
        new Message({ role: 'user', content: [new TextBlock('What is 6 x 7?')] }),
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'calculator', toolUseId: 'id-1', input: {} })],
        }),
      ]
      const toolResult = new ToolResultBlock({ toolUseId: 'id-1', status: 'success', content: [new TextBlock('42')] })

      const request = (): ConverseStreamCommandInput | undefined => mockConverseStreamCommand.mock.lastCall?.[0]
      const lastContent = (): unknown[] => request()?.messages?.at(-1)?.content ?? []
      const allCachePoints = (): unknown[] => {
        const call = request()
        const blocks = [
          ...(call?.toolConfig?.tools ?? []),
          ...(call?.system ?? []),
          ...(call?.messages ?? []).flatMap((m) => m.content ?? []),
        ]
        return blocks.flatMap((block) => ('cachePoint' in block && block.cachePoint ? [block.cachePoint] : []))
      }
      const formattedToolResult = { toolResult: expect.objectContaining({ toolUseId: 'id-1' }) }
      const formattedTools = [{ toolSpec: expect.objectContaining({ name: 'calculator' }) }]
      const ttlWarning = `model_id=<${NOVA}> | ttl is not supported by this model, using the default cache duration`

      it('caches the system prompt and conversation but not the tool definitions, without a warning', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(request()?.system).toStrictEqual([{ text: 'Be helpful' }, { cachePoint: { type: 'default' } }])
        expect(request()?.toolConfig?.tools).toStrictEqual(formattedTools)
        expect(lastContent()).toStrictEqual([{ text: 'Hello' }, { cachePoint: { type: 'default' } }])
        expect(warnOnce).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('does not support automatic caching')
        )
      })

      it('drops a configured TTL from every cache point and warns', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto', ttl: '1h' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(allCachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
        expect(warnOnce).toHaveBeenCalledWith(expect.anything(), ttlWarning)
      })

      it('drops a systemPromptTTL and warns', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { systemPromptTTL: '1h' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

        expect(request()?.system).toStrictEqual([{ text: 'Be helpful' }, { cachePoint: { type: 'default' } }])
        expect(warnOnce).toHaveBeenCalledWith(expect.anything(), ttlWarning)
      })

      it('drops the TTL of a caller-placed system cache point and warns', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: {} })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const systemPrompt = [new TextBlock('Be helpful'), new CachePointBlock({ cacheType: 'default', ttl: '5m' })]

        collectIterator(provider.stream(messages, { systemPrompt }))

        expect(request()?.system).toStrictEqual([{ text: 'Be helpful' }, { cachePoint: { type: 'default' } }])
        expect(warnOnce).toHaveBeenCalledWith(expect.anything(), ttlWarning)
      })

      it('warns that an explicit toolsTTL has no effect', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { toolsTTL: '1h' } })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(request()?.toolConfig?.tools).toStrictEqual(formattedTools)
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          `model_id=<${NOVA}>, toolsTTL=<1h> | this model accepts no tool-level cache point, tool definitions are cached only as part of the system prompt prefix`
        )
      })

      it("applies the Nova rules under the 'anthropic' strategy", () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'anthropic', ttl: '1h' } })
        const messages = [...toolTurn, new Message({ role: 'user', content: [toolResult] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(request()?.toolConfig?.tools).toStrictEqual(formattedTools)
        expect(request()?.system).toStrictEqual([{ text: 'Be helpful' }, { cachePoint: { type: 'default' } }])
        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(lastContent()).toStrictEqual([formattedToolResult])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
        expect(warnOnce).toHaveBeenCalledWith(expect.anything(), ttlWarning)
      })

      it('keeps the conversation cache point on the prompt that started a tool loop', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [
          ...toolTurn,
          new Message({ role: 'user', content: [toolResult] }),
          new Message({
            role: 'assistant',
            content: [new ToolUseBlock({ name: 'calculator', toolUseId: 'id-2', input: {} })],
          }),
          new Message({
            role: 'user',
            content: [new ToolResultBlock({ toolUseId: 'id-2', status: 'success', content: [new TextBlock('84')] })],
          }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('keeps the conversation cache point on the prompt when a per-call tail follows a tool result', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [...toolTurn, new Message({ role: 'user', content: [toolResult, new TextBlock('per-call')] })]

        collectIterator(provider.stream(messages, { toolSpecs, dynamicTrailingBlocks: 1 }))

        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(lastContent()).toStrictEqual([formattedToolResult, { text: 'per-call' }])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('moves a caller-placed cache point with no text ahead of it to the prompt and warns', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: {} })
        const image = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } })
        const messages = [
          ...toolTurn,
          new Message({ role: 'user', content: [toolResult, image, new CachePointBlock({ cacheType: 'default' })] }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(lastContent()).toStrictEqual([formattedToolResult, { image: expect.anything() }])
        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          `model_id=<${NOVA}> | dropped a caller-placed cache point with no text ahead of it, this model takes one only directly after text, placing it automatically instead`
        )
      })

      describe('media at the end of the last user message', () => {
        const bytes = new Uint8Array([1])
        const image = new ImageBlock({ format: 'png', source: { bytes } })
        const pdf = new DocumentBlock({ name: 'order', format: 'pdf', source: { bytes } })
        const txt = new DocumentBlock({ name: 'notes', format: 'txt', source: { bytes } })
        const video = new VideoBlock({ format: 'mp4', source: { bytes } })
        const cachePoint = { cachePoint: { type: 'default' } }

        it.each([
          ['an image', [image]],
          ['a PDF', [pdf]],
          ['an image then a txt document', [image, txt]],
          ['a video', [video]],
        ])('places the cache point directly after the text, ahead of %s', (_name, media) => {
          const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
          const messages = [new Message({ role: 'user', content: [new TextBlock('Describe'), ...media] })]

          collectIterator(provider.stream(messages))

          expect(lastContent()).toStrictEqual([{ text: 'Describe' }, cachePoint, ...media.map(() => expect.anything())])
          expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
        })

        it('moves a caller-placed cache point after an image back to the text', () => {
          const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
          const messages = [
            new Message({
              role: 'user',
              content: [new TextBlock('Describe'), image, new CachePointBlock({ cacheType: 'default' })],
            }),
          ]

          collectIterator(provider.stream(messages))

          expect(lastContent()).toStrictEqual([
            { text: 'Describe' },
            cachePoint,
            expect.objectContaining({ image: expect.anything() }),
          ])
        })

        it('keeps the cache point after an image on Claude', () => {
          const provider = new BedrockModel({
            modelId: 'global.anthropic.claude-sonnet-4-6',
            cacheConfig: { strategy: 'auto' },
          })
          const messages = [new Message({ role: 'user', content: [new TextBlock('Describe'), image] })]

          collectIterator(provider.stream(messages))

          expect(lastContent().at(-1)).toStrictEqual(cachePoint)
        })
      })

      it('places no conversation cache point when the only user text is wrapped in guardContent', () => {
        const provider = new BedrockModel({
          modelId: NOVA,
          cacheConfig: { strategy: 'auto' },
          guardrailConfig: { guardrailIdentifier: 'g', guardrailVersion: '1', guardLatestUserMessage: true },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful' }))

        expect(lastContent()).toStrictEqual([{ guardContent: { text: { text: 'Hello' } } }])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      it('moves a caller-placed cache point off a tool result back to the prompt, never past the boundary', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [
          ...toolTurn,
          new Message({
            role: 'user',
            content: [toolResult, new CachePointBlock({ cacheType: 'default' }), new TextBlock('next')],
          }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(lastContent()).toStrictEqual([formattedToolResult, { text: 'next' }])
        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }])
      })

      const chat = (...prompts: string[]): Message[] =>
        prompts
          .flatMap((prompt) => [
            new Message({ role: 'assistant', content: [new TextBlock('Ok')] }),
            new Message({ role: 'user', content: [new TextBlock(prompt)] }),
          ])
          .slice(1)
      const userContent = (): unknown[] =>
        (request()?.messages ?? []).filter((message) => message.role === 'user').map((message) => message.content)
      const cachePoint = { cachePoint: { type: 'default' } }

      it("keeps the earlier prompt's cache point when a plain-text user message follows tool calls", () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [
          ...toolTurn,
          new Message({ role: 'user', content: [toolResult] }),
          new Message({ role: 'assistant', content: [new TextBlock('42')] }),
          new Message({ role: 'user', content: [new TextBlock('Thanks')] }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(request()?.messages?.[0]?.content).toStrictEqual([{ text: 'What is 6 x 7?' }, cachePoint])
        expect(lastContent()).toStrictEqual([{ text: 'Thanks' }, cachePoint])
        expect(allCachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
      })

      it('keeps cache points on the last three user messages with text', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })

        collectIterator(provider.stream(chat('One', 'Two', 'Three', 'Four')))

        expect(userContent()).toStrictEqual([
          [{ text: 'One' }],
          [{ text: 'Two' }, cachePoint],
          [{ text: 'Three' }, cachePoint],
          [{ text: 'Four' }, cachePoint],
        ])
      })

      it('keeps its cache points in place through a tool loop', () => {
        const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
        const messages = [
          ...chat('One', 'Two'),
          new Message({ role: 'assistant', content: [new TextBlock('Ok')] }),
          ...toolTurn,
          new Message({ role: 'user', content: [toolResult] }),
        ]

        collectIterator(provider.stream(messages, { toolSpecs }))

        expect(userContent()).toStrictEqual([
          [{ text: 'One' }, cachePoint],
          [{ text: 'Two' }, cachePoint],
          [{ text: 'What is 6 x 7?' }, cachePoint],
          [formattedToolResult],
        ])
      })

      it.each([
        { systemPoints: 1, marked: ['One', 'Two', 'Three'] },
        { systemPoints: 2, marked: ['Two', 'Three'] },
        { systemPoints: 3, marked: ['Three'] },
        { systemPoints: 4, marked: [] },
      ])(
        'fits its conversation cache points in the four Converse accepts ($systemPoints in the system prompt)',
        ({ systemPoints, marked }) => {
          const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
          const systemPrompt = Array.from({ length: systemPoints }, () => [
            new TextBlock('Be helpful'),
            new CachePointBlock({ cacheType: 'default' }),
          ]).flat()

          collectIterator(provider.stream(chat('One', 'Two', 'Three'), { systemPrompt }))

          expect(userContent()).toStrictEqual(
            ['One', 'Two', 'Three'].map((text) => (marked.includes(text) ? [{ text }, cachePoint] : [{ text }]))
          )
          expect(allCachePoints().length).toBeLessThanOrEqual(4)
        }
      )

      it.each([
        { systemPoints: 0, marked: ['Two', 'Three'], callerPoint: [cachePoint] },
        { systemPoints: 1, marked: ['Two', 'Three'], callerPoint: [cachePoint] },
        { systemPoints: 2, marked: ['Three'], callerPoint: [cachePoint] },
        { systemPoints: 3, marked: [], callerPoint: [cachePoint] },
        { systemPoints: 4, marked: [], callerPoint: [] },
      ])(
        'keeps cache points on earlier user messages behind a caller-placed one ($systemPoints in the system prompt)',
        ({ systemPoints, marked, callerPoint }) => {
          const provider = new BedrockModel({ modelId: NOVA, cacheConfig: { strategy: 'auto' } })
          const systemPrompt = Array.from({ length: systemPoints }, () => [
            new TextBlock('Be helpful'),
            new CachePointBlock({ cacheType: 'default' }),
          ]).flat()
          const messages = [
            ...chat('One', 'Two', 'Three'),
            new Message({ role: 'assistant', content: [new TextBlock('Ok')] }),
            new Message({
              role: 'user',
              content: [
                new TextBlock('Four'),
                new CachePointBlock({ cacheType: 'default' }),
                new TextBlock('per-call'),
              ],
            }),
          ]

          collectIterator(provider.stream(messages, { systemPrompt }))

          expect(userContent()).toStrictEqual([
            ...['One', 'Two', 'Three'].map((text) => (marked.includes(text) ? [{ text }, cachePoint] : [{ text }])),
            [{ text: 'Four' }, ...callerPoint, { text: 'per-call' }],
          ])
          expect(allCachePoints().length).toBeLessThanOrEqual(4)
        }
      )

      it('keeps the tools cache point and TTL on Claude', () => {
        const provider = new BedrockModel({
          modelId: 'global.anthropic.claude-sonnet-4-6',
          cacheConfig: { strategy: 'auto', ttl: '1h' },
        })
        const messages = [...toolTurn, new Message({ role: 'user', content: [toolResult] })]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(request()?.toolConfig?.tools).toStrictEqual([
          ...formattedTools,
          { cachePoint: { type: 'default', ttl: '1h' } },
        ])
        expect(request()?.system).toStrictEqual([
          { text: 'Be helpful' },
          { cachePoint: { type: 'default', ttl: '1h' } },
        ])
        expect(lastContent()).toStrictEqual([formattedToolResult, { cachePoint: { type: 'default', ttl: '1h' } }])
        expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('ttl is not supported'))
      })
    })

    describe('OpenAI GPT cache points', () => {
      const toolSpecs = [{ name: 'calculator', description: 'Calculate', inputSchema: { type: 'object' as const } }]
      const toolUse = (toolUseId: string): Message =>
        new Message({ role: 'assistant', content: [new ToolUseBlock({ name: 'calculator', toolUseId, input: {} })] })
      const toolResult = (toolUseId: string): ToolResultBlock =>
        new ToolResultBlock({ toolUseId, status: 'success', content: [new TextBlock('42')] })
      const toolLoop = [
        new Message({ role: 'user', content: [new TextBlock('What is 6 x 7?')] }),
        toolUse('id-1'),
        new Message({ role: 'user', content: [toolResult('id-1')] }),
        toolUse('id-2'),
        new Message({ role: 'user', content: [toolResult('id-2')] }),
      ]

      const request = (): ConverseStreamCommandInput | undefined => mockConverseStreamCommand.mock.lastCall?.[0]
      const allCachePoints = (): unknown[] => {
        const call = request()
        const blocks = [
          ...(call?.toolConfig?.tools ?? []),
          ...(call?.system ?? []),
          ...(call?.messages ?? []).flatMap((message) => message.content ?? []),
        ]
        return blocks.flatMap((block) => ('cachePoint' in block && block.cachePoint ? [block.cachePoint] : []))
      }
      const formattedToolUse = (toolUseId: string): unknown => ({
        role: 'assistant',
        content: [{ toolUse: expect.objectContaining({ toolUseId }) }],
      })
      const formattedToolResult = (toolUseId: string): unknown => ({
        role: 'user',
        content: [{ toolResult: expect.objectContaining({ toolUseId }) }],
      })

      it.each(['us.openai.gpt-6-luna', 'us.openai.gpt-5.6-sol', 'global.openai.gpt-6.2-astra'])(
        'caches the system prompt and the prompt that started a tool loop but not the tool definitions: %s',
        (modelId) => {
          const provider = new BedrockModel({ modelId, cacheConfig: {} })

          collectIterator(provider.stream(toolLoop, { systemPrompt: 'Be helpful', toolSpecs }))

          expect(provider.modelInfo.capabilities?.promptCaching).toBe('cachePoints')
          expect(request()?.system).toStrictEqual([{ text: 'Be helpful' }, { cachePoint: { type: 'default' } }])
          expect(request()?.toolConfig?.tools).toStrictEqual([
            { toolSpec: expect.objectContaining({ name: 'calculator' }) },
          ])
          expect(request()?.messages).toStrictEqual([
            { role: 'user', content: [{ text: 'What is 6 x 7?' }, { cachePoint: { type: 'default' } }] },
            formattedToolUse('id-1'),
            formattedToolResult('id-1'),
            formattedToolUse('id-2'),
            formattedToolResult('id-2'),
          ])
          expect(warnOnce).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('does not support automatic caching')
          )
        }
      )

      it('keeps per-call text after a tool result out of the cached prefix', () => {
        const provider = new BedrockModel({ modelId: 'us.openai.gpt-6-luna', cacheConfig: {} })
        const messages = [
          ...toolLoop.slice(0, 2),
          new Message({ role: 'user', content: [toolResult('id-1'), new TextBlock('<reminder>turn 2</reminder>')] }),
        ]

        collectIterator(provider.stream(messages, { systemPrompt: 'Be helpful', dynamicTrailingBlocks: 1 }))

        expect(request()?.messages?.[0]?.content).toStrictEqual([
          { text: 'What is 6 x 7?' },
          { cachePoint: { type: 'default' } },
        ])
        expect(request()?.messages?.at(-1)?.content).toStrictEqual([
          { toolResult: expect.objectContaining({ toolUseId: 'id-1' }) },
          { text: '<reminder>turn 2</reminder>' },
        ])
      })

      it('drops every configured TTL and warns', () => {
        const modelId = 'us.openai.gpt-6-luna'
        const provider = new BedrockModel({
          modelId,
          cacheConfig: { ttl: '1h', messagesTTL: '1h', systemPromptTTL: '1h' },
        })

        collectIterator(provider.stream(toolLoop, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(allCachePoints()).toStrictEqual([{ type: 'default' }, { type: 'default' }])
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          `model_id=<${modelId}> | ttl is not supported by this model, using the default cache duration`
        )
      })

      it('warns that an explicit toolsTTL has no effect', () => {
        const modelId = 'us.openai.gpt-6-luna'
        const provider = new BedrockModel({ modelId, cacheConfig: { toolsTTL: '1h' } })

        collectIterator(provider.stream(toolLoop, { toolSpecs }))

        expect(request()?.toolConfig?.tools).toStrictEqual([
          { toolSpec: expect.objectContaining({ name: 'calculator' }) },
        ])
        expect(warnOnce).toHaveBeenCalledWith(
          expect.anything(),
          `model_id=<${modelId}>, toolsTTL=<1h> | this model accepts no tool-level cache point, tool definitions are cached only as part of the system prompt prefix`
        )
      })

      it.each([
        'openai.gpt-5.4',
        'us.openai.gpt-5.5',
        'openai.gpt-oss-120b-1:0',
        'us.xai.grok-4.7',
        'openai.gpt-5.6-cyber',
      ])('sends no cache point for a model Converse does not take them for: %s', (modelId) => {
        const provider = new BedrockModel({ modelId, cacheConfig: {} })

        collectIterator(provider.stream(toolLoop, { systemPrompt: 'Be helpful', toolSpecs }))

        expect(allCachePoints()).toStrictEqual([])
      })
    })

    describe('cache point fallback', () => {
      const unsupportedModel = Object.assign(
        new Error(
          'You invoked an unsupported model or your request did not allow prompt caching. See the documentation for more information.'
        ),
        { name: 'AccessDeniedException' }
      )
      const unsupportedField = new ValidationException({
        message: "This model doesn't support the cachePoint field. Remove cachePoint and try again.",
        $metadata: {},
      })
      const unsupportedAssistantField = new ValidationException({
        message:
          "This model doesn't support the cachePoint field for assistant messages. Remove cachePoint and try again.",
        $metadata: {},
      })
      const toolSpecs = [{ name: 'calculator', description: 'Calculate', inputSchema: { type: 'object' as const } }]
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = { systemPrompt: 'Be helpful', toolSpecs }
      const streamResponse = (): { stream: AsyncIterable<unknown> } => ({
        stream: (async function* (): AsyncGenerator<unknown> {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockDelta: { delta: { text: 'Hi' } } }
          yield { messageStop: { stopReason: 'end_turn' } }
        })(),
      })
      const converseResponse = {
        output: { message: { role: 'assistant', content: [{ text: 'Hi' }] } },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }
      const fallbackWarning = (modelId: string, region = 'us-east-1'): string =>
        `model_id=<${modelId}>, region=<${region}> | converse rejected cache points for this model, sending none`
      const fallbackWarnings = (modelId: string): unknown[] =>
        vi
          .mocked(warnOnce)
          .mock.calls.map(([, message]) => message)
          .filter((message) => message.startsWith(`model_id=<${modelId}>, region=`))

      const sentRequests = (
        command: typeof ConverseStreamCommand | typeof ConverseCommand = ConverseStreamCommand
      ): ConverseStreamCommandInput[] => vi.mocked(command).mock.calls.map((call) => call[0])
      const cachePointCount = (sent: ConverseStreamCommandInput | undefined): number =>
        [
          ...(sent?.toolConfig?.tools ?? []),
          ...(sent?.system ?? []),
          ...(sent?.messages ?? []).flatMap((message) => message.content ?? []),
        ].filter((block) => 'cachePoint' in block).length

      /** Mocks send to reject with each error in turn, then return a successful response. */
      const mockRejections = (stream: boolean, ...errors: Error[]): ReturnType<typeof vi.fn> => {
        const mockSend = vi.fn()
        for (const error of errors) mockSend.mockRejectedValueOnce(error)
        mockSend.mockImplementation(async () => (stream ? streamResponse() : converseResponse))
        mockBedrockClientImplementation({ send: mockSend })
        return mockSend
      }

      beforeEach(() => {
        clearStructuredOutputSupport()
      })

      // Each case latches its own model id, since the fallback lasts for the process.
      it.each([
        { name: 'a GPT-5.6+ id', config: { modelId: 'us.openai.gpt-6-sol' }, stream: true },
        { name: 'a GPT-5.6+ id', config: { modelId: 'eu.openai.gpt-6-sol' }, stream: false },
        {
          name: 'a GPT id marked as taking cache points',
          config: {
            modelId: 'us.openai.gpt-5.2',
            modelInfo: { capabilities: { promptCaching: 'cachePoints' as const } },
          },
          stream: true,
        },
      ])(
        'resends without cache points after a prompt caching refusal and keeps them off for $name (stream: $stream)',
        async ({ config, stream }) => {
          const command = stream ? ConverseStreamCommand : ConverseCommand
          const mockSend = mockRejections(stream, unsupportedModel)
          const provider = new BedrockModel({ ...config, stream, cacheConfig: {} })

          const events = await collectIterator(provider.stream(messages, options))

          expect(events).toContainEqual(expect.objectContaining({ type: 'modelMessageStopEvent' }))
          const [rejected, resent] = sentRequests(command)
          expect(cachePointCount(rejected)).toBe(2)
          expect(resent).toStrictEqual({
            ...rejected,
            system: [{ text: 'Be helpful' }],
            messages: [{ role: 'user', content: [{ text: 'Hello' }] }],
          })

          const callerPlaced = [
            new Message({
              role: 'user',
              content: [new TextBlock('Hello'), new CachePointBlock({ cacheType: 'default' })],
            }),
          ]
          const systemPrompt = [new TextBlock('Be helpful'), new CachePointBlock({ cacheType: 'default' })]
          await collectIterator(new BedrockModel({ ...config, stream, cacheConfig: {} }).stream(messages, options))
          await collectIterator(new BedrockModel({ ...config, stream }).stream(callerPlaced, { systemPrompt }))

          expect(mockSend).toHaveBeenCalledTimes(4)
          expect(sentRequests(command).slice(2).map(cachePointCount)).toStrictEqual([0, 0])
          expect(fallbackWarnings(config.modelId)).toStrictEqual([fallbackWarning(config.modelId)])
        }
      )

      it('reports implicit caching for a GPT-5.6+ id once its cache points are refused', async () => {
        mockRejections(true, unsupportedModel)
        const provider = new BedrockModel({ modelId: 'apac.openai.gpt-6-sol', cacheConfig: {} })

        await collectIterator(provider.stream(messages, options))

        expect(provider.modelInfo.capabilities?.promptCaching).toBe('auto')
      })

      it.each([
        {
          name: 'a cachePoint field rejection',
          error: unsupportedField,
          modelId: 'us.openai.gpt-6.1-sol',
          stream: true,
        },
        {
          name: 'a cachePoint field rejection',
          error: unsupportedField,
          modelId: 'eu.openai.gpt-6.1-sol',
          stream: false,
        },
        {
          name: 'an assistant message cachePoint rejection',
          error: unsupportedAssistantField,
          modelId: 'us.openai.gpt-6.2-astra',
          stream: true,
        },
        {
          name: 'an assistant message cachePoint rejection',
          error: unsupportedAssistantField,
          modelId: 'eu.openai.gpt-6.2-astra',
          stream: false,
        },
      ])(
        'rethrows $name without resending or turning cache points off (stream: $stream)',
        async ({ error, modelId, stream }) => {
          const command = stream ? ConverseStreamCommand : ConverseCommand
          const mockSend = mockRejections(stream, error)
          const provider = new BedrockModel({ modelId, stream, cacheConfig: {} })

          await expect(collectIterator(provider.stream(messages, options))).rejects.toThrow(error.message)
          expect(mockSend).toHaveBeenCalledOnce()

          await collectIterator(new BedrockModel({ modelId, stream, cacheConfig: {} }).stream(messages, options))

          expect(sentRequests(command).map(cachePointCount)).toStrictEqual([2, 2])
          expect(fallbackWarnings(modelId)).toStrictEqual([])
        }
      )

      it.each([
        { modelId: 'us.anthropic.claude-sonnet-4-6', cacheConfig: {} },
        { modelId: 'us.meta.llama3-3-70b-instruct-v1:0', cacheConfig: { strategy: 'anthropic' as const } },
        { modelId: 'mistral.mistral-large-2407-v1:0', cacheConfig: { strategy: 'anthropic' as const } },
        { modelId: 'openai.gpt-oss-120b-1:0', cacheConfig: { strategy: 'anthropic' as const } },
      ])(
        'rethrows a prompt caching refusal without resending or turning cache points off: $modelId',
        async (config) => {
          const mockSend = mockRejections(true, unsupportedModel)
          const provider = new BedrockModel(config)

          await expect(collectIterator(provider.stream(messages, options))).rejects.toThrow(unsupportedModel.message)
          expect(mockSend).toHaveBeenCalledOnce()

          await collectIterator(new BedrockModel(config).stream(messages, options))

          const [rejected, later] = sentRequests().map(cachePointCount)
          expect(rejected).toBeGreaterThan(0)
          expect(later).toBe(rejected)
          expect(fallbackWarnings(config.modelId)).toStrictEqual([])
        }
      )

      it('keeps cache points off only in the region that refused them', async () => {
        const modelId = 'us.openai.gpt-5.6-luna'
        const mockSend = mockRejections(true, unsupportedModel)

        await collectIterator(
          new BedrockModel({ modelId, region: 'us-west-2', cacheConfig: {} }).stream(messages, options)
        )
        await collectIterator(
          new BedrockModel({ modelId, region: 'us-east-1', cacheConfig: {} }).stream(messages, options)
        )
        await collectIterator(
          new BedrockModel({ modelId, region: 'us-west-2', cacheConfig: {} }).stream(messages, options)
        )

        expect(mockSend).toHaveBeenCalledTimes(4)
        expect(sentRequests().map(cachePointCount)).toStrictEqual([2, 0, 2, 0])
        expect(fallbackWarnings(modelId)).toStrictEqual([fallbackWarning(modelId, 'us-west-2')])
      })

      it('resends and latches cache point refusal on a custom client without config.region', async () => {
        const modelId = 'us.openai.gpt-5.6-custom-gateway'
        const modelInfo = { capabilities: { promptCaching: 'cachePoints' as const } }
        const customSend = vi
          .fn()
          .mockRejectedValueOnce(unsupportedModel)
          .mockImplementation(async () => streamResponse())
        const customClient: BedrockClient = { send: customSend }

        await collectIterator(
          new BedrockModel({ modelId, modelInfo, client: customClient, cacheConfig: {} }).stream(messages, options)
        )
        await collectIterator(
          new BedrockModel({ modelId, modelInfo, client: customClient, cacheConfig: {} }).stream(messages, options)
        )

        expect(customSend).toHaveBeenCalledTimes(3)
        expect(sentRequests().map(cachePointCount)).toStrictEqual([2, 0, 0])
        expect(fallbackWarnings(modelId)).toStrictEqual([fallbackWarning(modelId, 'unknown')])
      })

      /** Spies on the requests a provider formats, before the fallback strips any cache point. */
      const spyOnFormatted = (provider: BedrockModel): ReturnType<typeof vi.fn> =>
        vi.spyOn(
          provider as unknown as { _formatRequest: (...args: unknown[]) => ConverseStreamCommandInput },
          '_formatRequest'
        ) as unknown as ReturnType<typeof vi.fn>

      it('formats the first request of a new instance in a refusing region without cache points', async () => {
        const modelId = 'apac.openai.gpt-6.2-sol'
        const mockSend = mockRejections(true, unsupportedModel)
        await collectIterator(new BedrockModel({ modelId, cacheConfig: {} }).stream(messages, options))
        const provider = new BedrockModel({ modelId, cacheConfig: {} })
        const formatted = spyOnFormatted(provider)

        await collectIterator(provider.stream(messages, options))

        expect(mockSend).toHaveBeenCalledTimes(3)
        expect(cachePointCount(formatted.mock.results[0]?.value)).toBe(0)
        expect(cachePointCount(sentRequests()[2])).toBe(0)
        expect(provider.modelInfo.capabilities?.promptCaching).toBe('auto')
      })

      it('strips a tools cache point and keeps the rest of the tool config', async () => {
        const modelId = 'global.openai.gpt-5.6-terra'
        const mockSend = mockRejections(true, unsupportedModel)
        const twoTools = [
          ...toolSpecs,
          { name: 'clock', description: 'Tell the time', inputSchema: { type: 'object' as const } },
        ]
        const toolOptions: StreamOptions = { ...options, toolSpecs: twoTools, toolChoice: { any: {} } }
        await collectIterator(new BedrockModel({ modelId, cacheConfig: {} }).stream(messages, toolOptions))
        // In a refusing region the GPT placement rules no longer apply, so an explicit strategy places a tools point.
        const provider = new BedrockModel({ modelId, cacheConfig: { strategy: 'anthropic' } })
        const formatted = spyOnFormatted(provider)

        await collectIterator(provider.stream(messages, toolOptions))

        expect(mockSend).toHaveBeenCalledTimes(3)
        const toolConfig = {
          tools: [
            { toolSpec: expect.objectContaining({ name: 'calculator' }) },
            { toolSpec: expect.objectContaining({ name: 'clock' }) },
          ],
          toolChoice: { any: {} },
        }
        const placed: ConverseStreamCommandInput = formatted.mock.results[0]?.value
        expect(placed.toolConfig).toStrictEqual({
          ...toolConfig,
          tools: [...toolConfig.tools, { cachePoint: { type: 'default' } }],
        })
        const sent = sentRequests()[2]
        expect(cachePointCount(sent)).toBe(0)
        expect(sent?.toolConfig).toStrictEqual(toolConfig)
      })

      it('keeps cache points on when the resend is rejected', async () => {
        const modelId = 'us.openai.gpt-5.6-terra'
        const throttle = Object.assign(new Error('Too many requests'), { name: 'ThrottlingException' })
        mockRejections(true, unsupportedModel, throttle)
        const provider = new BedrockModel({ modelId, cacheConfig: {} })

        await expect(collectIterator(provider.stream(messages, options))).rejects.toThrow('Too many requests')
        await collectIterator(provider.stream(messages, options))

        expect(sentRequests().map(cachePointCount)).toStrictEqual([2, 0, 2])
        expect(fallbackWarnings(modelId)).toStrictEqual([])
      })

      it.each([
        {
          name: 'a different validation error',
          error: new ValidationException({ message: 'Malformed input request', $metadata: {} }),
        },
        {
          name: 'a throttle',
          error: Object.assign(new Error('Too many requests'), { name: 'ThrottlingException' }),
        },
        {
          name: 'the prompt caching message under another error name',
          error: new Error(unsupportedModel.message),
        },
      ])('rethrows $name without resending or turning cache points off', async ({ error }) => {
        const modelId = 'us.openai.gpt-6-astra'
        const mockSend = mockRejections(true, error)
        const provider = new BedrockModel({ modelId, cacheConfig: {} })

        await expect(collectIterator(provider.stream(messages, options))).rejects.toThrow(error.message)
        expect(mockSend).toHaveBeenCalledOnce()

        await collectIterator(provider.stream(messages, options))

        expect(sentRequests().map(cachePointCount)).toStrictEqual([2, 2])
      })

      it('rethrows a cache point rejection for a request without cache points', async () => {
        const modelId = 'us.openai.gpt-6-astra'
        const mockSend = mockRejections(true, unsupportedModel)
        const provider = new BedrockModel({ modelId })

        await expect(collectIterator(provider.stream(messages, options))).rejects.toThrow(unsupportedModel.message)
        expect(mockSend).toHaveBeenCalledOnce()

        await collectIterator(new BedrockModel({ modelId, cacheConfig: {} }).stream(messages, options))

        expect(sentRequests().map(cachePointCount)).toStrictEqual([0, 2])
      })

      it('keeps the structured output mechanism when cache points are rejected', async () => {
        const schema = z.object({ answer: z.string() })
        const structuredOutputOptions: StreamOptions = {
          systemPrompt: 'Be helpful',
          toolSpecs: [
            { name: 'strands_structured_output', description: 'Output', inputSchema: zodSchemaToJsonSchema(schema) },
          ],
          toolChoice: { tool: { name: 'strands_structured_output' } },
          structuredOutputSchema: schema,
        }
        const mockSend = mockRejections(true, unsupportedModel)
        const provider = new BedrockModel({ modelId: 'us.openai.gpt-6.2-sol', cacheConfig: {} })

        await collectIterator(provider.stream(messages, structuredOutputOptions))
        await collectIterator(provider.stream(messages, structuredOutputOptions))

        expect(mockSend).toHaveBeenCalledTimes(3)
        const [rejected, ...resent] = sentRequests()
        const withoutCachePoints = {
          ...rejected,
          system: [{ text: 'Be helpful' }],
          messages: [{ role: 'user', content: [{ text: 'Hello' }] }],
        }
        expect(resent).toStrictEqual([withoutCachePoints, withoutCachePoints])
      })
    })

    it('inserts cache point before a trailing non-PDF document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Analyze this file'),
            new DocumentBlock({ name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'Analyze this file' },
        { cachePoint: { type: 'default' } },
        { document: { name: 'readme', format: 'md', source: { bytes: new Uint8Array([1]) } } },
      ])
    })

    it('appends cache point at the end when only PDF documents are present', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Analyze this PDF'),
            new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'Analyze this PDF' },
        { document: { name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } } },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('inserts cache point before the trailing non-PDF documents, after a PDF', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Analyze these files'),
            new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } }),
            new DocumentBlock({ name: 'data', format: 'csv', source: { bytes: new Uint8Array([2]) } }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'Analyze these files' },
        { document: { name: 'report', format: 'pdf', source: { bytes: new Uint8Array([1]) } } },
        { cachePoint: { type: 'default' } },
        { document: { name: 'data', format: 'csv', source: { bytes: new Uint8Array([2]) } } },
      ])
    })

    it('inserts cache point before a trailing run of non-PDF documents', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Analyze these files'),
            new DocumentBlock({ name: 'first', format: 'csv', source: { bytes: new Uint8Array([1]) } }),
            new DocumentBlock({ name: 'second', format: 'csv', source: { bytes: new Uint8Array([2]) } }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      // A cache point after either document would be directly preceded by one, which Bedrock rejects.
      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'Analyze these files' },
        { cachePoint: { type: 'default' } },
        { document: { name: 'first', format: 'csv', source: { bytes: new Uint8Array([1]) } } },
        { document: { name: 'second', format: 'csv', source: { bytes: new Uint8Array([2]) } } },
      ])
    })

    it('appends cache point after text that follows a leading non-PDF document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new DocumentBlock({ name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } }),
            new TextBlock('Analyze this file'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      // Bedrock rejects a cache point only directly after a non-PDF document, so the end of the message is legal.
      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { document: { name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } } },
        { text: 'Analyze this file' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('appends cache point after text that follows a non-PDF document', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Here is a file'),
            new DocumentBlock({ name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } }),
            new TextBlock('Analyze it'),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { text: 'Here is a file' },
        { document: { name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } } },
        { text: 'Analyze it' },
        { cachePoint: { type: 'default' } },
      ])
    })

    it('skips cache point when the message holds only non-PDF documents', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [
        new Message({
          role: 'user',
          content: [new DocumentBlock({ name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } })],
        }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.messages?.[0]?.content).toStrictEqual([
        { document: { name: 'data', format: 'csv', source: { bytes: new Uint8Array([1]) } } },
      ])
    })

    it('does not mutate the original messages array', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const originalMessages = [
        new Message({ role: 'user', content: [new TextBlock('Hello')] }),
        new Message({ role: 'assistant', content: [new TextBlock('Hi')] }),
      ]

      // Create a deep copy to compare against
      const messagesCopy = JSON.parse(JSON.stringify(originalMessages))

      collectIterator(provider.stream(originalMessages))

      // Verify original messages are unchanged
      expect(JSON.stringify(originalMessages)).toBe(JSON.stringify(messagesCopy))
    })

    it('logs warning and disables caching for non-caching models', async () => {
      const provider = new BedrockModel({
        modelId: 'amazon.titan-text-express-v1',
        cacheConfig: { strategy: 'auto' },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: 'You are a helpful assistant',
      }

      collectIterator(provider.stream(messages, options))

      // Verify warning was logged
      expect(warnOnce).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('does not support automatic caching')
      )

      // Verify no cache points were added
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        modelId: 'amazon.titan-text-express-v1',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [{ text: 'You are a helpful assistant' }],
      })
    })

    it('enables caching with anthropic strategy for application inference profiles', async () => {
      const provider = new BedrockModel({
        modelId: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
        cacheConfig: { strategy: 'anthropic' },
      })
      const messages = [
        new Message({ role: 'user', content: [new TextBlock('Hello')] }),
        new Message({ role: 'assistant', content: [new TextBlock('Hi')] }),
      ]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      // Cache point should be on the user message (index 0)
      const userMsg = call?.messages?.[0]
      const lastBlock = userMsg?.content?.[userMsg.content.length - 1]
      expect(lastBlock).toStrictEqual({ cachePoint: { type: 'default' } })
    })

    it('handles empty array system prompt', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [],
      }

      collectIterator(provider.stream(messages, options))

      // Empty array should not set system field
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
      })
    })

    it('formats array system prompt with guard content', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          new TextBlock('You are a helpful assistant'),
          new GuardContentBlock({
            text: {
              qualifiers: ['grounding_source'],
              text: 'This content should be evaluated for grounding.',
            },
          }),
        ],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [
          { text: 'You are a helpful assistant' },
          {
            guardContent: {
              text: {
                text: 'This content should be evaluated for grounding.',
                qualifiers: ['grounding_source'],
              },
            },
          },
        ],
      })
    })

    it('formats mixed system prompt with text, guard content, and cache points', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          new TextBlock('You are a helpful assistant'),
          new GuardContentBlock({
            text: {
              qualifiers: ['grounding_source', 'query'],
              text: 'Guard content',
            },
          }),
          new TextBlock('Additional context'),
          new CachePointBlock({ cacheType: 'default' }),
        ],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [
          { text: 'You are a helpful assistant' },
          {
            guardContent: {
              text: {
                text: 'Guard content',
                qualifiers: ['grounding_source', 'query'],
              },
            },
          },
          { text: 'Additional context' },
          { cachePoint: { type: 'default' } },
        ],
      })
    })

    it('formats guard content with all qualifier types', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          new GuardContentBlock({
            text: {
              qualifiers: ['grounding_source', 'query', 'guard_content'],
              text: 'Multi-qualifier guard content',
            },
          }),
        ],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [
          {
            guardContent: {
              text: {
                text: 'Multi-qualifier guard content',
                qualifiers: ['grounding_source', 'query', 'guard_content'],
              },
            },
          },
        ],
      })
    })

    it('formats guard content with image in system prompt', async () => {
      const provider = new BedrockModel()
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const imageBytes = new Uint8Array([1, 2, 3, 4])
      const options: StreamOptions = {
        systemPrompt: [
          new GuardContentBlock({
            image: {
              format: 'jpeg',
              source: { bytes: imageBytes },
            },
          }),
        ],
      }

      collectIterator(provider.stream(messages, options))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [{ text: 'Hello' }],
          },
        ],
        system: [
          {
            guardContent: {
              image: {
                format: 'jpeg',
                source: { bytes: imageBytes },
              },
            },
          },
        ],
      })
    })

    it('carries cacheConfig.ttl into the appended system cache point', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', ttl: '1h' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = { systemPrompt: 'static prompt' }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }, { cachePoint: { type: 'default', ttl: '1h' } }])
    })

    it('does not inject a system cache point when systemPromptTTL is false', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', systemPromptTTL: false } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = { systemPrompt: 'static prompt' }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }])
    })

    it('fills a caller-placed system point from ttl when systemPromptTTL is false', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', ttl: '1h', systemPromptTTL: false } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [new TextBlock('static prompt'), new CachePointBlock({ cacheType: 'default' })],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }, { cachePoint: { type: 'default', ttl: '1h' } }])
    })

    it('rejects an explicit systemPromptTTL longer than an explicit toolsTTL', () => {
      expect(() => new BedrockModel({ cacheConfig: { systemPromptTTL: '1h', toolsTTL: '5m' } })).toThrow(
        'cacheConfig.toolsTTL=<5m> is shorter than cacheConfig.systemPromptTTL=<1h>'
      )
    })

    it('rejects a conflicting cacheConfig passed to updateConfig', () => {
      const provider = new BedrockModel({ cacheConfig: { ttl: '1h' } })

      expect(() => provider.updateConfig({ cacheConfig: { toolsTTL: '5m', messagesTTL: '1h' } })).toThrow(
        'cacheConfig.toolsTTL=<5m> is shorter than cacheConfig.messagesTTL=<1h>'
      )
      expect(provider.getConfig().cacheConfig).toStrictEqual({ ttl: '1h' })
    })

    it('carries an explicit systemPromptTTL into the appended cache point without a shared ttl', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', systemPromptTTL: '1h' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = { systemPrompt: 'static prompt' }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }, { cachePoint: { type: 'default', ttl: '1h' } }])
    })

    it('honors a caller-placed system cache point anywhere in the prefix', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: [
          new TextBlock('static prompt'),
          new CachePointBlock({ cacheType: 'default', ttl: '1h' }),
          new TextBlock('trailing instructions'),
        ],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([
        { text: 'static prompt' },
        { cachePoint: { type: 'default', ttl: '1h' } },
        { text: 'trailing instructions' },
      ])
    })

    it('lowers the inherited system cache point TTL to a shorter toolsTTL', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto', ttl: '1h', toolsTTL: '5m' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = {
        systemPrompt: 'static prompt',
        toolSpecs: [{ name: 'calc', description: 'Calculator', inputSchema: { type: 'object', properties: {} } }],
      }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }, { cachePoint: { type: 'default', ttl: '5m' } }])
    })

    it('skips the system cache point when the system prompt is absent', async () => {
      const provider = new BedrockModel({ cacheConfig: { strategy: 'auto' } })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      collectIterator(provider.stream(messages))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toBeUndefined()
    })

    it('appends a system cache point under explicit anthropic strategy for ARN inference profiles', async () => {
      const provider = new BedrockModel({
        modelId: 'arn:aws:bedrock:us-east-1:123:application-inference-profile/abc',
        cacheConfig: { strategy: 'anthropic' },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
      const options: StreamOptions = { systemPrompt: 'static prompt' }

      collectIterator(provider.stream(messages, options))

      const call = mockConverseStreamCommand.mock.lastCall?.[0]
      expect(call?.system).toStrictEqual([{ text: 'static prompt' }, { cachePoint: { type: 'default' } }])
    })
  })

  describe('guard content in messages', async () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('formats guard content with text in message', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Verify this information:'),
            new GuardContentBlock({
              text: {
                qualifiers: ['grounding_source'],
                text: 'The capital of France is Paris.',
              },
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [
              { text: 'Verify this information:' },
              {
                guardContent: {
                  text: {
                    text: 'The capital of France is Paris.',
                    qualifiers: ['grounding_source'],
                  },
                },
              },
            ],
          },
        ],
      })
    })

    it('formats guard content with image in message', async () => {
      const provider = new BedrockModel()
      const imageBytes = new Uint8Array([1, 2, 3, 4])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new TextBlock('Is this image safe?'),
            new GuardContentBlock({
              image: {
                format: 'jpeg',
                source: { bytes: imageBytes },
              },
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
        inferenceConfig: { maxTokens: 128_000 },
        modelId: 'global.anthropic.claude-sonnet-4-6',
        messages: [
          {
            role: 'user',
            content: [
              { text: 'Is this image safe?' },
              {
                guardContent: {
                  image: {
                    format: 'jpeg',
                    source: { bytes: imageBytes },
                  },
                },
              },
            ],
          },
        ],
      })
    })
  })

  describe('media blocks in tool results', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    it('formats image block in tool result', async () => {
      const provider = new BedrockModel()
      const imageBytes = new Uint8Array([1, 2, 3])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes } })],
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                {
                  toolResult: {
                    toolUseId: 'tool-1',
                    content: [{ image: { format: 'png', source: { bytes: imageBytes } } }],
                    status: 'success',
                  },
                },
              ],
            },
          ],
        })
      )
    })

    it('formats video block in tool result with 3gp format mapping', async () => {
      const provider = new BedrockModel()
      const videoBytes = new Uint8Array([4, 5, 6])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new VideoBlock({ format: '3gp', source: { bytes: videoBytes } })],
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                {
                  toolResult: {
                    toolUseId: 'tool-1',
                    content: [{ video: { format: 'three_gp', source: { bytes: videoBytes } } }],
                    status: 'success',
                  },
                },
              ],
            },
          ],
        })
      )
    })

    it('keeps PDF and sends XML as txt in a tool result', async () => {
      const provider = new BedrockModel()
      const pdf = new Uint8Array([7, 8, 9])
      const xml = new TextEncoder().encode('<city>東京</city>')
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new DocumentBlock({ name: 'report', format: 'pdf', source: { bytes: pdf } }),
                new DocumentBlock({ name: 'city', format: 'xml', source: { bytes: xml } }),
              ],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                {
                  toolResult: {
                    toolUseId: 'tool-1',
                    content: [
                      { document: { name: 'report', format: 'pdf', source: { bytes: pdf } } },
                      { document: { name: 'city', format: 'txt', source: { bytes: xml } } },
                    ],
                    status: 'success',
                  },
                },
              ],
            },
          ],
        })
      )
    })

    it('sends a JSON document in a tool result as txt with its S3 location', async () => {
      const provider = new BedrockModel({ modelId: 'amazon.nova-pro-v1:0' })
      const location = { uri: 's3://example-bucket/data.json', bucketOwner: '123456789012' }
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new DocumentBlock({ name: 'data', format: 'json', source: { location: { type: 's3', ...location } } }),
              ],
            }),
          ],
        }),
      ]

      await collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand.mock.lastCall?.[0].messages?.[0]?.content?.[0]?.toolResult?.content).toEqual([
        { document: { name: 'data', format: 'txt', source: { s3Location: location } } },
      ])
    })

    it('formats mixed text and media content in tool result', async () => {
      const provider = new BedrockModel()
      const imageBytes = new Uint8Array([1, 2])
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [
                new TextBlock('Here is the image:'),
                new ImageBlock({ format: 'jpeg', source: { bytes: imageBytes } }),
              ],
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                {
                  toolResult: {
                    toolUseId: 'tool-1',
                    content: [
                      { text: 'Here is the image:' },
                      { image: { format: 'jpeg', source: { bytes: imageBytes } } },
                    ],
                    status: 'success',
                  },
                },
              ],
            },
          ],
        })
      )
    })
  })

  describe('media blocks in messages', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    it('formats top-level audio block', async () => {
      const provider = new BedrockModel()
      const audioBytes = new Uint8Array([1, 2, 3])
      const messages = [
        new Message({
          role: 'user',
          content: [new AudioBlock({ format: 'mp3', source: { bytes: audioBytes } })],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ audio: { format: 'mp3', source: { bytes: audioBytes } } }],
            },
          ],
        })
      )
    })

    it('formats top-level audio block with S3 source', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new AudioBlock({
              format: 'wav',
              source: { location: { type: 's3', uri: 's3://bucket/audio.wav' } },
            }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ audio: { format: 'wav', source: { s3Location: { uri: 's3://bucket/audio.wav' } } } }],
            },
          ],
        })
      )
    })

    it('formats top-level image block', async () => {
      const provider = new BedrockModel()
      const imageBytes = new Uint8Array([1, 2, 3])
      const messages = [
        new Message({
          role: 'user',
          content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes } })],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ image: { format: 'png', source: { bytes: imageBytes } } }],
            },
          ],
        })
      )
    })

    it('does not send image detail to Bedrock', async () => {
      const provider = new BedrockModel()
      const imageBytes = new Uint8Array([1, 2, 3])
      const messages = [
        new Message({
          role: 'user',
          content: [new ImageBlock({ format: 'png', source: { bytes: imageBytes }, detail: 'low' })],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ image: { format: 'png', source: { bytes: imageBytes } } }],
            },
          ],
        })
      )
    })

    it('formats top-level image block with S3 source', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [
            new ImageBlock({ format: 'png', source: { location: { type: 's3', uri: 's3://bucket/image.png' } } }),
          ],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ image: { format: 'png', source: { s3Location: { uri: 's3://bucket/image.png' } } } }],
            },
          ],
        })
      )
    })

    it('formats top-level video block with 3gp format mapping', async () => {
      const provider = new BedrockModel()
      const videoBytes = new Uint8Array([4, 5, 6])
      const messages = [
        new Message({
          role: 'user',
          content: [new VideoBlock({ format: '3gp', source: { bytes: videoBytes } })],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [{ video: { format: 'three_gp', source: { bytes: videoBytes } } }],
            },
          ],
        })
      )
    })

    it('formats top-level document block with text source converted to bytes', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'user',
          content: [new DocumentBlock({ name: 'notes.txt', format: 'txt', source: { text: 'Hello world' } })],
        }),
      ]

      collectIterator(provider.stream(messages))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: [
                {
                  document: {
                    name: 'notes.txt',
                    format: 'txt',
                    source: { bytes: new TextEncoder().encode('Hello world') },
                  },
                },
              ],
            },
          ],
        })
      )
    })

    it.each([
      { mode: 'streaming', stream: true, command: ConverseStreamCommand },
      { mode: 'non-streaming', stream: false, command: ConverseCommand },
    ])('sends JSON and XML attachments from an agent as txt in $mode requests', async ({ stream, command }) => {
      if (!stream) {
        mockBedrockClientImplementation({
          send: vi.fn().mockResolvedValue({
            output: { message: { role: 'assistant', content: [{ text: 'Hello' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metrics: { latencyMs: 100 },
          }),
        })
      }
      const model = new BedrockModel({ modelId: 'us.anthropic.claude-sonnet-4-6', stream })
      const agent = new Agent({ model, printer: false })
      const json = '{\n  "name": "東京"\n}'
      const xml = new TextEncoder().encode('<name>東京</name>')
      const citations = { enabled: true }
      const context = 'Customer data'

      await agent.invoke([
        new TextBlock('Read the attachments'),
        new DocumentBlock({ name: 'record', format: 'json', source: { text: json }, citations, context }),
        new DocumentBlock({ name: 'name', format: 'xml', source: { bytes: xml } }),
      ])

      expect(vi.mocked(command).mock.lastCall?.[0].messages?.[0]?.content).toEqual([
        { text: 'Read the attachments' },
        {
          document: {
            name: 'record',
            format: 'txt',
            source: { bytes: new TextEncoder().encode(json) },
            citations,
            context,
          },
        },
        { document: { name: 'name', format: 'txt', source: { bytes: xml } } },
      ])
    })

    it('omits JSON and XML attachments for a text-only model', async () => {
      const model = new BedrockModel({ modelId: 'amazon.nova-micro-v1:0' })
      const agent = new Agent({ model, printer: false })

      await agent.invoke([
        new TextBlock('Read the attachments'),
        new DocumentBlock({ name: 'record', format: 'json', source: { text: '{"city":"Tokyo"}' } }),
        new DocumentBlock({ name: 'city', format: 'xml', source: { text: '<city>Tokyo</city>' } }),
      ])

      expect(model.modelInfo.capabilities?.acceptedMimeTypes).toStrictEqual([])
      expect(mockConverseStreamCommand.mock.lastCall?.[0].messages?.[0]?.content).toStrictEqual([
        { text: 'Read the attachments' },
        { text: '[document "record" omitted: this model can\'t read application/json]' },
        { text: '[document "city" omitted: this model can\'t read application/xml]' },
      ])
    })
  })

  describe('citations content block formatting', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    it('maps SDK CitationLocation types to Bedrock object-key format through formatting pipeline', async () => {
      const provider = new BedrockModel()
      const sdkCitations = [
        {
          location: { type: 'documentChar' as const, documentIndex: 0, start: 150, end: 300 },
          source: 'doc-0',
          sourceContent: [{ text: 'char source' }],
          title: 'Text Document',
        },
        {
          location: { type: 'documentPage' as const, documentIndex: 0, start: 2, end: 3 },
          source: 'doc-0',
          sourceContent: [{ text: 'page source' }],
          title: 'PDF Document',
        },
        {
          location: { type: 'documentChunk' as const, documentIndex: 1, start: 5, end: 8 },
          source: 'doc-1',
          sourceContent: [{ text: 'chunk source' }],
          title: 'Chunked Document',
        },
        {
          location: { type: 'searchResult' as const, searchResultIndex: 0, start: 25, end: 150 },
          source: 'search-0',
          sourceContent: [{ text: 'search source' }],
          title: 'Search Result',
        },
        {
          location: { type: 'web' as const, url: 'https://example.com/doc', domain: 'example.com' },
          source: 'web-0',
          sourceContent: [{ text: 'web source' }],
          title: 'Web Page',
        },
      ]

      const messages = [
        new Message({
          role: 'assistant',
          content: [
            new CitationsBlock({
              citations: sdkCitations,
              content: [{ text: 'generated text with all citation types' }],
            }),
          ],
        }),
        new Message({
          role: 'user',
          content: [new TextBlock('Follow up')],
        }),
      ]

      collectIterator(provider.stream(messages))

      // Bedrock wire format uses object-key discrimination
      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'assistant',
              content: [
                {
                  citationsContent: {
                    citations: [
                      {
                        location: { documentChar: { documentIndex: 0, start: 150, end: 300 } },
                        source: 'doc-0',
                        sourceContent: [{ text: 'char source' }],
                        title: 'Text Document',
                      },
                      {
                        location: { documentPage: { documentIndex: 0, start: 2, end: 3 } },
                        source: 'doc-0',
                        sourceContent: [{ text: 'page source' }],
                        title: 'PDF Document',
                      },
                      {
                        location: { documentChunk: { documentIndex: 1, start: 5, end: 8 } },
                        source: 'doc-1',
                        sourceContent: [{ text: 'chunk source' }],
                        title: 'Chunked Document',
                      },
                      {
                        location: {
                          searchResultLocation: { searchResultIndex: 0, start: 25, end: 150 },
                        },
                        source: 'search-0',
                        sourceContent: [{ text: 'search source' }],
                        title: 'Search Result',
                      },
                      {
                        location: { web: { url: 'https://example.com/doc', domain: 'example.com' } },
                        source: 'web-0',
                        sourceContent: [{ text: 'web source' }],
                        title: 'Web Page',
                      },
                    ],
                    content: [{ text: 'generated text with all citation types' }],
                  },
                },
              ],
            },
            {
              role: 'user',
              content: [{ text: 'Follow up' }],
            },
          ],
        })
      )
    })

    it('omits an empty source when replaying a citation', async () => {
      const provider = new BedrockModel()
      const messages = [
        new Message({
          role: 'assistant',
          content: [
            new CitationsBlock({
              citations: [
                {
                  location: { type: 'documentPage' as const, documentIndex: 0, start: 1, end: 2 },
                  source: '',
                  sourceContent: [{ text: 'page source' }],
                  title: 'letter',
                },
              ],
              content: [{ text: 'summary' }],
            }),
          ],
        }),
        new Message({ role: 'user', content: [new TextBlock('Follow up')] }),
      ]

      collectIterator(provider.stream(messages))

      const request = mockConverseStreamCommand.mock.lastCall![0]
      const replayed = request.messages![0]!.content![0]!.citationsContent!.citations![0]!
      expect(replayed).toStrictEqual({
        location: { documentPage: { documentIndex: 0, start: 1, end: 2 } },
        sourceContent: [{ text: 'page source' }],
        title: 'letter',
      })
    })
  })

  describe('includeToolResultStatus configuration', async () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    describe('when includeToolResultStatus is true', () => {
      it('always includes status field in tool results', async () => {
        const provider = new BedrockModel({ includeToolResultStatus: true })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'success',
                content: [new TextBlock('Result')],
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
          inferenceConfig: { maxTokens: 128_000 },
          messages: [
            {
              content: [
                {
                  toolResult: {
                    content: [{ text: 'Result' }],
                    status: 'success',
                    toolUseId: 'tool-123',
                  },
                },
              ],
              role: 'user',
            },
          ],
          toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
          modelId: expect.any(String),
        })
      })
    })

    describe('when includeToolResultStatus is false', () => {
      it('never includes status field in tool results', async () => {
        const provider = new BedrockModel({ includeToolResultStatus: false })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'success',
                content: [new TextBlock('Result')],
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
          inferenceConfig: { maxTokens: 128_000 },
          messages: [
            {
              content: [
                {
                  toolResult: {
                    content: [{ text: 'Result' }],
                    toolUseId: 'tool-123',
                  },
                },
              ],
              role: 'user',
            },
          ],
          toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
          modelId: expect.any(String),
        })
      })
    })

    describe('when includeToolResultStatus is auto', () => {
      it('includes status field for Claude models', async () => {
        const provider = new BedrockModel({
          modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
          includeToolResultStatus: 'auto',
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'success',
                content: [new TextBlock('Result')],
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
          inferenceConfig: { maxTokens: 8192 },
          messages: [
            {
              content: [
                {
                  toolResult: {
                    content: [{ text: 'Result' }],
                    status: 'success',
                    toolUseId: 'tool-123',
                  },
                },
              ],
              role: 'user',
            },
          ],
          toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
          modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
        })
      })

      // https://github.com/strands-agents/harness-sdk/issues/5741
      it('includes status field for Amazon Nova models', async () => {
        const provider = new BedrockModel({
          modelId: 'us.amazon.nova-lite-v1:0',
          includeToolResultStatus: 'auto',
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'error',
                content: [new TextBlock('Result')],
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
          messages: [
            {
              content: [
                {
                  toolResult: {
                    content: [{ text: 'Result' }],
                    status: 'error',
                    toolUseId: 'tool-123',
                  },
                },
              ],
              role: 'user',
            },
          ],
          toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
          modelId: 'us.amazon.nova-lite-v1:0',
        })
      })
    })

    describe('when includeToolResultStatus is undefined (default)', () => {
      it.each(['us.writer.palmyra-x5-v1:0', 'us.meta.llama4-scout-17b-instruct-v1:0'])(
        'omits status field for models Bedrock does not document as supporting it (%s)',
        async (modelId) => {
          const provider = new BedrockModel({ modelId })
          const messages = [
            new Message({
              role: 'user',
              content: [
                new ToolResultBlock({
                  toolUseId: 'tool-123',
                  status: 'success',
                  content: [new TextBlock('Result')],
                }),
              ],
            }),
          ]

          collectIterator(provider.stream(messages))

          expect(mockConverseStreamCommand).toHaveBeenLastCalledWith({
            messages: [
              {
                content: [
                  {
                    toolResult: {
                      content: [{ text: 'Result' }],
                      toolUseId: 'tool-123',
                    },
                  },
                ],
                role: 'user',
              },
            ],
            toolConfig: BEDROCK_NOOP_TOOL_CONFIG,
            modelId,
          })
        }
      )
    })
  })

  // https://github.com/strands-agents/harness-sdk/issues/1095
  describe('json tool result conversion for Amazon Nova models', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    const toolResultContent = (modelId: string, content: ToolResultBlock['content']) => {
      const provider = new BedrockModel({ modelId })
      const messages = [
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'tool-123', status: 'success', content })],
        }),
      ]

      collectIterator(provider.stream(messages))

      return mockConverseStreamCommand.mock.lastCall?.[0].messages?.[0]?.content?.[0]?.toolResult?.content
    }

    it('converts json blocks while preserving text blocks', () => {
      const content = toolResultContent('amazon.nova-lite-v1:0', [
        new TextBlock('Some text output'),
        new JsonBlock({ json: { status: 'ok' } }),
      ])

      expect(content).toEqual([{ text: 'Some text output' }, { text: '{"status":"ok"}' }])
    })

    it('round-trips nested json through text', () => {
      const nested = {
        results: [
          { id: 1, data: { nested: true } },
          { id: 2, data: { nested: false } },
        ],
        metadata: { total: 2 },
      }
      const content = toolResultContent('us.amazon.nova-pro-v1:0', [new JsonBlock({ json: nested })])

      expect(JSON.parse((content?.[0] as { text: string }).text)).toEqual(nested)
    })

    it.each(['amazon.nova-pro-v1:0', 'us.amazon.nova-pro-v1:0', 'amazon.nova-lite-v1:0', 'amazon.nova-micro-v1:0'])(
      'converts for Nova variant %s',
      (modelId) => {
        expect(toolResultContent(modelId, [new JsonBlock({ json: { a: 1 } })])).toEqual([{ text: '{"a":1}' }])
      }
    )

    it.each(['global.anthropic.claude-sonnet-4-6', 'amazon.titan-text-v1', 'us.meta.llama3-1-70b-instruct-v1:0'])(
      'does not convert for non-Nova model %s',
      (modelId) => {
        expect(toolResultContent(modelId, [new JsonBlock({ json: { a: 1 } })])).toEqual([{ json: { a: 1 } }])
      }
    )
  })

  // guards against Bedrock ValidationException on blank object keys during replay (#5667)
  describe('blank json keys', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    const formattedContent = (message: Message) => {
      collectIterator(new BedrockModel().stream([message]))
      return mockConverseStreamCommand.mock.lastCall?.[0].messages?.[0]?.content?.[0]
    }

    it.each([
      [{ sql: 'SELECT 1', '': null }, { sql: 'SELECT 1' }],
      [{ email: { content: '<p>Hi</p>', '': null } }, { email: { content: '<p>Hi</p>' } }],
      [{ a: 1, ' ': 'x', '\t': 'y' }, { a: 1 }],
      [{ keep: { nested: { ok: true, '': false } } }, { keep: { nested: { ok: true } } }],
      [{ list: [{ '': 1, v: 2 }, { '  ': 3 }] }, { list: [{ v: 2 }, {}] }],
    ])('strips blank keys from toolUse input %j without mutating it', (input, expected) => {
      const original = JSON.parse(JSON.stringify(input))
      const block = formattedContent(
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ toolUseId: 'tool_001', name: 'send_message', input })],
        })
      )

      expect(block).toEqual({ toolUse: { toolUseId: 'tool_001', name: 'send_message', input: expected } })
      expect(input).toEqual(original)
    })

    it('strips blank keys from tool result json without mutating it', () => {
      const json = { name: 'widget', '': 'x', items: [{ ' ': 1, id: 2 }] }
      const block = formattedContent(
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({ toolUseId: 'tool_001', status: 'success', content: [new JsonBlock({ json })] }),
          ],
        })
      )

      expect(block?.toolResult?.content).toEqual([{ json: { name: 'widget', items: [{ id: 2 }] } }])
      expect(json).toHaveProperty([''], 'x')
    })
  })

  // guards against Bedrock ValidationException on non-object tool-result json (#4923)
  describe('non-object json tool results', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    it.each([
      [[{ id: 1 }, { id: 2 }], { $value: [{ id: 1 }, { id: 2 }] }],
      [[], { $value: [] }],
      [[{ id: 1, ' ': 'x' }], { $value: [{ id: 1 }] }],
      [5, { $value: 5 }],
      [3.14, { $value: 3.14 }],
      ['x', { $value: 'x' }],
      [null, { $value: null }],
      [true, { $value: true }],
      [{ key: 'value' }, { key: 'value' }],
    ])('sends %j as %j', (json, expected) => {
      const message = new Message({
        role: 'user',
        content: [
          new ToolResultBlock({ toolUseId: 'tool_001', status: 'success', content: [new JsonBlock({ json })] }),
        ],
      })

      collectIterator(new BedrockModel().stream([message]))

      expect(mockConverseStreamCommand.mock.lastCall?.[0].messages?.[0]?.content?.[0]?.toolResult?.content).toEqual([
        { json: expected },
      ])
    })
  })

  describe('region configuration', () => {
    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('uses explicit region when provided', async () => {
      mockBedrockClientImplementation()

      const provider = new BedrockModel({ region: 'eu-west-1' })
      const runtimeClient = provider['_client'] as BedrockRuntimeClient

      // After applyDefaultRegion wraps the config functions, verify they still return the correct value
      const regionResult = await runtimeClient.config.region()
      expect(regionResult).toBe('eu-west-1')
    })

    it('defaults to us-west-2 when region is missing', async () => {
      mockBedrockClientImplementation({
        region: async () => {
          throw new Error('Region is missing')
        },
        useFipsEndpoint: async () => {
          throw new Error('Region is missing')
        },
      })

      const provider = new BedrockModel()
      const runtimeClient = provider['_client'] as BedrockRuntimeClient

      // After applyDefaultRegion wraps the config functions
      const regionResult = await runtimeClient.config.region()
      expect(regionResult).toBe('us-west-2')

      const fipsResult = await runtimeClient.config.useFipsEndpoint()
      expect(fipsResult).toBe(false)
    })

    it('rethrows other region errors', async () => {
      mockBedrockClientImplementation({
        region: async () => {
          throw new Error('Network error')
        },
      })

      const provider = new BedrockModel()
      const runtimeClient = provider['_client'] as BedrockRuntimeClient

      // Should rethrow the error
      await expect(runtimeClient.config.region()).rejects.toThrow('Network error')
    })
  })

  describe('guardrail configuration', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    beforeEach(() => {
      vi.clearAllMocks()
    })

    describe('constructor', () => {
      it('accepts guardrailConfig in options', () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        expect(provider.getConfig().guardrailConfig).toStrictEqual({
          guardrailIdentifier: 'my-guardrail-id',
          guardrailVersion: '1',
        })
      })

      it('accepts guardrailConfig with all options', () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            trace: 'enabled_full',
            streamProcessingMode: 'sync',
            redaction: {
              input: true,
              inputMessage: '[Custom input redacted.]',
              output: true,
              outputMessage: '[Custom output redacted.]',
            },
          },
        })
        expect(provider.getConfig().guardrailConfig).toStrictEqual({
          guardrailIdentifier: 'my-guardrail-id',
          guardrailVersion: '1',
          trace: 'enabled_full',
          streamProcessingMode: 'sync',
          redaction: {
            input: true,
            inputMessage: '[Custom input redacted.]',
            output: true,
            outputMessage: '[Custom output redacted.]',
          },
        })
      })
    })

    describe('request formatting', () => {
      it('includes guardrailConfig in request with default trace', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            guardrailConfig: {
              guardrailIdentifier: 'my-guardrail-id',
              guardrailVersion: '1',
              trace: 'enabled',
            },
          })
        )
      })

      it('includes guardrailConfig in request with custom trace', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            trace: 'disabled',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            guardrailConfig: {
              guardrailIdentifier: 'my-guardrail-id',
              guardrailVersion: '1',
              trace: 'disabled',
            },
          })
        )
      })

      it('includes streamProcessingMode when specified', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            streamProcessingMode: 'sync',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            guardrailConfig: {
              guardrailIdentifier: 'my-guardrail-id',
              guardrailVersion: '1',
              trace: 'enabled',
              streamProcessingMode: 'sync',
            },
          })
        )
      })

      it('does not include guardrailConfig when not configured', async () => {
        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.not.objectContaining({
            guardrailConfig: expect.anything(),
          })
        )
      })
    })

    describe('blocked guardrail detection', () => {
      it('detects blocked guardrail in inputAssessment', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  inputAssessment: {
                    '1234': {
                      topicPolicy: {
                        topics: [{ name: 'Harmful', action: 'BLOCKED', detected: true }],
                      },
                    },
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvent = events.find((e) => e.type === 'modelRedactionEvent')
        expect(redactEvent).toBeDefined()
        expect(redactEvent).toStrictEqual({
          type: 'modelRedactionEvent',
          inputRedaction: { replaceContent: '[User input redacted.]' },
        })
      })

      it('detects blocked guardrail in outputAssessments', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  outputAssessments: {
                    '1234': {
                      contentPolicy: {
                        filters: [{ type: 'VIOLENCE', action: 'BLOCKED', detected: true }],
                      },
                    },
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvent = events.find((e) => e.type === 'modelRedactionEvent')
        expect(redactEvent).toBeDefined()
      })

      it('does not emit redaction events when guardrail not blocked', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'end_turn' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  inputAssessment: {
                    '1234': {
                      topicPolicy: {
                        topics: [{ name: 'Safe', action: 'NONE', detected: false }],
                      },
                    },
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvent = events.find((e) => e.type === 'modelRedactionEvent')
        expect(redactEvent).toBeUndefined()
      })

      it('does not emit redaction events without guardrailConfig', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  inputAssessment: {
                    '1234': {
                      topicPolicy: {
                        topics: [{ name: 'Harmful', action: 'BLOCKED', detected: true }],
                      },
                    },
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel()
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvent = events.find((e) => e.type === 'modelRedactionEvent')
        expect(redactEvent).toBeUndefined()
      })

      it('emits redaction events when guardrail_intervened is reported without a trace', async () => {
        // Guards against https://github.com/strands-agents/harness-sdk/issues/3612: with
        // guardrailConfig.trace='disabled' Bedrock still reports guardrail_intervened but carries no
        // assessment, and blocked content must still be redacted.
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvents = events.filter((e) => e.type === 'modelRedactionEvent')
        expect(redactEvents).toStrictEqual([
          {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          },
        ])
      })

      it('emits redaction events when guardrail_intervened but no metadata event arrives', async () => {
        // Guards against https://github.com/strands-agents/harness-sdk/issues/3612: the guardrail
        // trace normally arrives with metadata, but redaction keys off the stop reason and must still
        // occur when the stream ends without any metadata event.
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvents = events.filter((e) => e.type === 'modelRedactionEvent')
        expect(redactEvents).toStrictEqual([
          {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          },
        ])
      })

      it('emits redaction events exactly once across multiple metadata events', async () => {
        // Guards against https://github.com/strands-agents/harness-sdk/issues/3612: Bedrock may emit
        // more than one metadata event, and redaction must not be duplicated.
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'Hello' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
          yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        const redactEvents = events.filter((e) => e.type === 'modelRedactionEvent')
        expect(redactEvents).toStrictEqual([
          {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          },
        ])
      })

      it('does not emit redaction events when the trace only reports ANONYMIZED (masking)', async () => {
        // Bedrock reports stopReason=guardrail_intervened for masked content too, but the
        // masked spans have already been substituted in place and the surrounding message
        // must be preserved. The trace disambiguates: only BLOCKED actions warrant redaction.
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: '{BLOCKING_HELLO}! 👋' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 13, outputTokens: 17, totalTokens: 30 },
              trace: {
                guardrail: {
                  outputAssessments: {
                    '8oi5sp73w4ca': [
                      {
                        sensitiveInformationPolicy: {
                          regexes: [
                            {
                              action: 'ANONYMIZED',
                              detected: true,
                              match: 'Hello',
                              name: 'BLOCKING_HELLO',
                              regex: 'Hello',
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        expect(events.some((e) => e.type === 'modelRedactionEvent')).toBe(false)
      })

      it('does not emit redaction events for masking in non-streaming path', async () => {
        const mockSend = vi.fn(async () => ({
          output: { message: { role: 'assistant', content: [{ text: '{BLOCKING_HELLO}! 👋' }] } },
          stopReason: 'guardrail_intervened',
          usage: { inputTokens: 13, outputTokens: 17, totalTokens: 30 },
          trace: {
            guardrail: {
              outputAssessments: {
                '8oi5sp73w4ca': [
                  {
                    sensitiveInformationPolicy: {
                      regexes: [
                        {
                          action: 'ANONYMIZED',
                          detected: true,
                          match: 'Hello',
                          name: 'BLOCKING_HELLO',
                          regex: 'Hello',
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        }))
        mockBedrockClientImplementation({ send: mockSend })

        const provider = new BedrockModel({
          stream: false,
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
        const events = await collectIterator(provider.stream(messages))

        expect(events.some((e) => e.type === 'modelRedactionEvent')).toBe(false)
      })
    })

    describe('redaction event generation', () => {
      const defaultInputEvent = {
        type: 'modelRedactionEvent',
        inputRedaction: { replaceContent: '[User input redacted.]' },
      }
      const defaultOutputEvent = {
        type: 'modelRedactionEvent',
        outputRedaction: { replaceContent: '[Assistant output redacted.]' },
      }

      it.each([
        ['emits input redaction with default message', undefined, [defaultInputEvent]],
        [
          'emits input redaction with custom message',
          { inputMessage: '[Custom input message]' },
          [{ type: 'modelRedactionEvent', inputRedaction: { replaceContent: '[Custom input message]' } }],
        ],
        ['does not emit input redaction when redactInput is false', { input: false }, []],
        ['emits output redaction when redactOutput is true', { output: true }, [defaultInputEvent, defaultOutputEvent]],
        [
          'emits output redaction with custom message',
          { output: true, outputMessage: '[Custom output message]' },
          [
            defaultInputEvent,
            { type: 'modelRedactionEvent', outputRedaction: { replaceContent: '[Custom output message]' } },
          ],
        ],
        [
          'emits both input and output redaction when both are enabled',
          { input: true, output: true },
          [defaultInputEvent, defaultOutputEvent],
        ],
      ])('%s', async (_, redaction, expected) => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  inputAssessment: { '1': { topicPolicy: { topics: [{ action: 'BLOCKED', detected: true }] } } },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'id',
            guardrailVersion: '1',
            ...(redaction && { redaction }),
          },
        })
        const events = await collectIterator(
          provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })])
        )

        expect(events.filter((e) => e.type === 'modelRedactionEvent')).toEqual(expected)
      })

      it('includes redactedContent from modelOutput when available', async () => {
        setupMockSend(async function* () {
          yield { messageStart: { role: 'assistant' } }
          yield { contentBlockStart: {} }
          yield { contentBlockDelta: { delta: { text: 'This content was blocked' } } }
          yield { contentBlockStop: {} }
          yield { messageStop: { stopReason: 'guardrail_intervened' } }
          yield {
            metadata: {
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              trace: {
                guardrail: {
                  modelOutput: ['This content ', 'was blocked'],
                  outputAssessments: {
                    '0': [{ topicPolicy: { topics: [{ action: 'BLOCKED', detected: true }] } }],
                  },
                },
              },
            },
          }
        })

        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'id',
            guardrailVersion: '1',
            redaction: {
              output: true,
              outputMessage: '[Blocked]',
            },
          },
        })
        const events = await collectIterator(
          provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })])
        )

        expect(events).toContainEqual({
          type: 'modelRedactionEvent',
          outputRedaction: {
            replaceContent: '[Blocked]',
            redactedContent: 'This content was blocked',
          },
        })
      })
    })

    describe('non-streaming mode', () => {
      it('emits redaction events in non-streaming mode when guardrail blocks', async () => {
        const mockSend = vi.fn(async () => ({
          output: {
            message: {
              role: 'assistant',
              content: [{ text: 'Hello' }],
            },
          },
          stopReason: 'guardrail_intervened',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          trace: {
            guardrail: {
              inputAssessment: { '1': { topicPolicy: { topics: [{ action: 'BLOCKED', detected: true }] } } },
            },
          },
        }))
        mockBedrockClientImplementation({ send: mockSend })

        const provider = new BedrockModel({
          stream: false,
          guardrailConfig: {
            guardrailIdentifier: 'id',
            guardrailVersion: '1',
          },
        })
        const events = await collectIterator(
          provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })])
        )

        expect(events).toContainEqual({
          type: 'modelRedactionEvent',
          inputRedaction: { replaceContent: '[User input redacted.]' },
        })
      })

      it('emits redaction events when guardrail_intervened is reported without a trace', async () => {
        // Guards against https://github.com/strands-agents/harness-sdk/issues/3612: with
        // guardrailConfig.trace='disabled' Bedrock still reports guardrail_intervened but carries no
        // assessment, and blocked content must still be redacted.
        const mockSend = vi.fn(async () => ({
          output: {
            message: {
              role: 'assistant',
              content: [{ text: 'Hello' }],
            },
          },
          stopReason: 'guardrail_intervened',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }))
        mockBedrockClientImplementation({ send: mockSend })

        const provider = new BedrockModel({
          stream: false,
          guardrailConfig: {
            guardrailIdentifier: 'id',
            guardrailVersion: '1',
          },
        })
        const events = await collectIterator(
          provider.stream([new Message({ role: 'user', content: [new TextBlock('Hello')] })])
        )

        const redactEvents = events.filter((e) => e.type === 'modelRedactionEvent')
        expect(redactEvents).toStrictEqual([
          {
            type: 'modelRedactionEvent',
            inputRedaction: { replaceContent: '[User input redacted.]' },
          },
        ])
      })
    })

    describe('guardLatestUserMessage', () => {
      const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

      beforeEach(() => {
        vi.clearAllMocks()
      })

      it('accepts guardLatestUserMessage in guardrailConfig', () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        expect(provider.getConfig().guardrailConfig).toStrictEqual({
          guardrailIdentifier: 'my-guardrail-id',
          guardrailVersion: '1',
          guardLatestUserMessage: true,
        })
      })

      it('wraps latest user message text content in guardContent when enabled', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello world')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'Hello world',
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it('wraps latest user message image content in guardContent when enabled', async () => {
        const imageBytes = new Uint8Array([1, 2, 3, 4])
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ImageBlock({
                format: 'jpeg',
                source: { bytes: imageBytes },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      image: {
                        format: 'jpeg',
                        source: { bytes: imageBytes },
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it('does not wrap toolResult messages even though role is user', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('What is 2+2?')] }),
          new Message({
            role: 'assistant',
            content: [
              new ToolUseBlock({
                name: 'calculator',
                toolUseId: 'tool-123',
                input: { expression: '2+2' },
              }),
            ],
          }),
          new Message({
            role: 'user',
            content: [
              new ToolResultBlock({
                toolUseId: 'tool-123',
                status: 'success',
                content: [new TextBlock('4')],
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        // The latest message is a toolResult, but guardContent should wrap the FIRST user message
        // which contains text, not the toolResult
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'What is 2+2?',
                      },
                    },
                  },
                ],
              },
              {
                role: 'assistant',
                content: [
                  {
                    toolUse: {
                      name: 'calculator',
                      toolUseId: 'tool-123',
                      input: { expression: '2+2' },
                    },
                  },
                ],
              },
              {
                role: 'user',
                content: [
                  {
                    toolResult: expect.objectContaining({
                      toolUseId: 'tool-123',
                    }),
                  },
                ],
              },
            ],
          })
        )
      })

      it('does not wrap messages when guardLatestUserMessage is false', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: false,
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello world')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [{ text: 'Hello world' }],
              },
            ],
          })
        )
      })

      it('does not wrap messages when guardLatestUserMessage is undefined', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
          },
        })
        const messages = [new Message({ role: 'user', content: [new TextBlock('Hello world')] })]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [{ text: 'Hello world' }],
              },
            ],
          })
        )
      })

      it('does not wrap assistant messages', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('Hello')] }),
          new Message({ role: 'assistant', content: [new TextBlock('Hi there!')] }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'Hello',
                      },
                    },
                  },
                ],
              },
              {
                role: 'assistant',
                content: [{ text: 'Hi there!' }],
              },
            ],
          })
        )
      })

      it('wraps only the last user text/image message in multi-turn conversation', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({ role: 'user', content: [new TextBlock('First message')] }),
          new Message({ role: 'assistant', content: [new TextBlock('First response')] }),
          new Message({ role: 'user', content: [new TextBlock('Second message')] }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [{ text: 'First message' }],
              },
              {
                role: 'assistant',
                content: [{ text: 'First response' }],
              },
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'Second message',
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it('handles no user messages with text/image content gracefully', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        // Only assistant message, no user text/image content
        const messages = [new Message({ role: 'assistant', content: [new TextBlock('Hello!')] })]

        collectIterator(provider.stream(messages))

        // Should not throw and should not wrap anything
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'assistant',
                content: [{ text: 'Hello!' }],
              },
            ],
          })
        )
      })

      it('preserves explicit GuardContentBlock in messages without double-wrapping', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new GuardContentBlock({
                text: {
                  qualifiers: ['grounding_source'],
                  text: 'Already guarded content',
                },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        // Explicit GuardContentBlock should be preserved as-is (no text/image content to wrap)
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'Already guarded content',
                        qualifiers: ['grounding_source'],
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it('wraps all text and image blocks in the latest user message', async () => {
        const imageBytes = new Uint8Array([5, 6, 7, 8])
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new TextBlock('Check this text'),
              new ImageBlock({
                format: 'png',
                source: { bytes: imageBytes },
              }),
              new TextBlock('And this text too'),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'Check this text',
                      },
                    },
                  },
                  {
                    guardContent: {
                      image: {
                        format: 'png',
                        source: { bytes: imageBytes },
                      },
                    },
                  },
                  {
                    guardContent: {
                      text: {
                        text: 'And this text too',
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it.each(['gif', 'webp'] as const)('skips wrapping images with unsupported formats (%s)', async (format) => {
        const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const imageBytes = new Uint8Array([1, 2, 3, 4])
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ImageBlock({
                format,
                source: { bytes: imageBytes },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          `image_format=<${format}> | format not supported by bedrock guardrails | skipping guardContent wrap`
        )
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    image: {
                      format,
                      source: { bytes: imageBytes },
                    },
                  },
                ],
              },
            ],
          })
        )
        consoleWarnSpy.mockRestore()
      })

      it('skips wrapping images with S3 source', async () => {
        const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ImageBlock({
                format: 'png',
                source: {
                  location: {
                    type: 's3',
                    uri: 's3://bucket/image.png',
                  },
                },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          'source_type=<non-bytes> | image source must be bytes for bedrock guardrails | skipping guardContent wrap'
        )
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    image: {
                      format: 'png',
                      source: {
                        s3Location: {
                          uri: 's3://bucket/image.png',
                        },
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
        consoleWarnSpy.mockRestore()
      })

      it('skips wrapping images with URL source', async () => {
        const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ImageBlock({
                format: 'jpeg',
                source: { url: 'https://example.com/image.jpg' },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        // URL sources return undefined in _formatMediaSource, resulting in source: undefined
        expect(consoleWarnSpy).toHaveBeenCalledWith(
          'source_type=<imageSourceUrl> | not supported by bedrock | skipping'
        )
        // The image block still appears but with undefined source (Bedrock will reject this)
        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    image: {
                      format: 'jpeg',
                      source: undefined,
                    },
                  },
                ],
              },
            ],
          })
        )
        consoleWarnSpy.mockRestore()
      })

      it('wraps supported image formats (png and jpeg) with bytes source', async () => {
        const imageBytes = new Uint8Array([1, 2, 3, 4])
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new ImageBlock({
                format: 'png',
                source: { bytes: imageBytes },
              }),
              new ImageBlock({
                format: 'jpeg',
                source: { bytes: imageBytes },
              }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      image: {
                        format: 'png',
                        source: { bytes: imageBytes },
                      },
                    },
                  },
                  {
                    guardContent: {
                      image: {
                        format: 'jpeg',
                        source: { bytes: imageBytes },
                      },
                    },
                  },
                ],
              },
            ],
          })
        )
      })

      it('does not wrap reasoning or cachePoint blocks', async () => {
        const provider = new BedrockModel({
          guardrailConfig: {
            guardrailIdentifier: 'my-guardrail-id',
            guardrailVersion: '1',
            guardLatestUserMessage: true,
          },
        })
        const messages = [
          new Message({
            role: 'user',
            content: [
              new TextBlock('User message'),
              new ReasoningBlock({ text: 'thinking...', signature: 'sig' }),
              new CachePointBlock({ cacheType: 'default' }),
            ],
          }),
        ]

        collectIterator(provider.stream(messages))

        expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messages: [
              {
                role: 'user',
                content: [
                  {
                    guardContent: {
                      text: {
                        text: 'User message',
                      },
                    },
                  },
                  {
                    reasoningContent: {
                      reasoningText: {
                        text: 'thinking...',
                        signature: 'sig',
                      },
                    },
                  },
                  { cachePoint: { type: 'default' } },
                ],
              },
            ],
          })
        )
      })
    })
  })

  describe('thinking with forced tool choice', () => {
    const mockConverseStreamCommand = vi.mocked(ConverseStreamCommand)

    const provider = new BedrockModel({
      modelId: 'anthropic.claude-sonnet-4-6',
      additionalRequestFields: {
        thinking: { type: 'enabled', budget_tokens: 5000 },
        some_other_field: 'value',
      },
    })
    const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]
    const toolSpecs = [{ name: 'test_tool', description: 'test' }]

    it.each([
      { name: 'any', toolChoice: { any: {} } },
      { name: 'tool', toolChoice: { tool: { name: 'test_tool' } } },
    ])('strips thinking from additional request fields when tool choice is $name', ({ toolChoice }) => {
      collectIterator(provider.stream(messages, { toolSpecs, toolChoice }))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          additionalModelRequestFields: { some_other_field: 'value' },
        })
      )
    })

    it('preserves thinking when tool choice is auto', () => {
      collectIterator(provider.stream(messages, { toolSpecs, toolChoice: { auto: {} } }))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          additionalModelRequestFields: {
            thinking: { type: 'enabled', budget_tokens: 5000 },
            some_other_field: 'value',
          },
        })
      )
    })

    it('preserves thinking when no tool choice is provided', () => {
      collectIterator(provider.stream(messages, { toolSpecs }))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({
          additionalModelRequestFields: {
            thinking: { type: 'enabled', budget_tokens: 5000 },
            some_other_field: 'value',
          },
        })
      )
    })

    it('omits additionalModelRequestFields when thinking is the only field and tool choice forces tool use', () => {
      const thinkingOnlyProvider = new BedrockModel({
        modelId: 'anthropic.claude-sonnet-4-6',
        additionalRequestFields: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
      })

      collectIterator(thinkingOnlyProvider.stream(messages, { toolSpecs, toolChoice: { any: {} } }))

      expect(mockConverseStreamCommand).toHaveBeenLastCalledWith(
        expect.not.objectContaining({
          additionalModelRequestFields: expect.anything(),
        })
      )
    })
  })

  describe('countTokens', () => {
    const messages: Message[] = [new Message({ role: 'user', content: [new TextBlock('hello')] })]
    const toolSpecs = [
      { name: 'test_tool', description: 'A test tool', inputSchema: { type: 'object' as const, properties: {} } },
    ]

    beforeEach(() => {
      vi.clearAllMocks()
      BedrockModel.clearCountTokensCache()
    })

    it('should use heuristic by default when useNativeTokenCount is not set', async () => {
      const mockSend = vi.fn()
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel()

      const result = await model.countTokens(messages)

      expect(mockSend).not.toHaveBeenCalled()
      expect(result).toBe(2) // heuristic: Math.ceil('hello'.length / 4)
    })

    it('should return native token count on success', async () => {
      const mockSend = vi.fn(async () => ({ inputTokens: 42 }))
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(result).toBe(42)
      expect(mockSend).toHaveBeenCalledOnce()
    })

    it('should include system prompt in request', async () => {
      const mockSend = vi.fn(async () => ({ inputTokens: 55 }))
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      const result = await model.countTokens(messages, { systemPrompt: 'Be helpful.' })

      expect(result).toBe(55)
      const commandInput = vi.mocked(CountTokensCommand).mock.calls[0]![0]!
      expect(commandInput).toStrictEqual({
        modelId: expect.any(String),
        input: {
          converse: {
            messages: [{ role: 'user', content: [{ text: 'hello' }] }],
            system: [{ text: 'Be helpful.' }],
          },
        },
      })
    })

    it('should include tool specs in request', async () => {
      const mockSend = vi.fn(async () => ({ inputTokens: 100 }))
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      const result = await model.countTokens(messages, { toolSpecs })

      expect(result).toBe(100)
      const commandInput = vi.mocked(CountTokensCommand).mock.calls[0]![0]!
      expect(commandInput).toStrictEqual({
        modelId: expect.any(String),
        input: {
          converse: {
            messages: [{ role: 'user', content: [{ text: 'hello' }] }],
            toolConfig: {
              tools: [
                {
                  toolSpec: {
                    name: 'test_tool',
                    description: 'A test tool',
                    inputSchema: { json: { type: 'object', properties: {} } },
                  },
                },
              ],
            },
          },
        },
      })
    })

    it('should strip inferenceConfig from request', async () => {
      const mockSend = vi.fn(async () => ({ inputTokens: 10 }))
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ maxTokens: 100, useNativeTokenCount: true })

      await model.countTokens(messages)

      const commandInput = vi.mocked(CountTokensCommand).mock.calls[0]![0]!
      expect(commandInput).toStrictEqual({
        modelId: expect.any(String),
        input: {
          converse: {
            messages: [{ role: 'user', content: [{ text: 'hello' }] }],
          },
        },
      })
    })

    it('should fall back to estimation on API error', async () => {
      const mockSend = vi.fn(async () => {
        throw new Error('API error')
      })
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThanOrEqual(0)
    })

    it('should fall back to estimation on generic exception', async () => {
      const mockSend = vi.fn(async () => {
        throw new Error('Connection failed')
      })
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      const result = await model.countTokens(messages)

      expect(typeof result).toBe('number')
      expect(result).toBeGreaterThanOrEqual(0)
    })

    it('should cache model ID and skip API call when model does not support counting tokens', async () => {
      const unsupportedError = new Error("The provided model doesn't support counting tokens")
      unsupportedError.name = 'ValidationException'
      const mockSend = vi.fn(async () => {
        throw unsupportedError
      })
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      // First call: hits API, gets error, caches
      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledOnce()

      // Second call: skips API entirely
      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledOnce()
    })

    it('should cache model ID and skip API call on AccessDeniedException', async () => {
      const accessDeniedError = new Error(
        'User: arn:aws:sts::123456789012:assumed-role/role is not authorized to perform: bedrock:CountTokens'
      )
      accessDeniedError.name = 'AccessDeniedException'
      const mockSend = vi.fn(async () => {
        throw accessDeniedError
      })
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      // First call: hits API, gets AccessDeniedException, caches
      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledOnce()

      // Second call: skips API entirely due to caching
      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledOnce()
    })

    it('should not cache model ID for other errors', async () => {
      const mockSend = vi.fn(async () => {
        throw new Error('Transient network error')
      })
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: true })

      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledTimes(1)

      // Second call should still attempt the API
      await model.countTokens(messages)
      expect(mockSend).toHaveBeenCalledTimes(2)
    })

    it('should skip native API and use heuristic when useNativeTokenCount is false', async () => {
      const mockSend = vi.fn()
      mockBedrockClientImplementation({ send: mockSend })
      const model = new BedrockModel({ useNativeTokenCount: false })

      const result = await model.countTokens(messages)

      expect(mockSend).not.toHaveBeenCalled()
      expect(result).toBe(2) // heuristic: Math.ceil('hello'.length / 4)
    })
  })
})
