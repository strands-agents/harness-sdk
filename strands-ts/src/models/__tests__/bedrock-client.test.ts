import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  ConverseCommand,
  ConverseStreamCommand,
  CountTokensCommand,
  type ConverseStreamOutput,
} from '@aws-sdk/client-bedrock-runtime'
import { Agent } from '../../agent/agent.js'
import { ContextWindowOverflowError, ModelError } from '../../errors.js'
import { Message, TextBlock } from '../../types/messages.js'
import { collectIterator } from '../../__fixtures__/model-test-helpers.js'
import { expectAgentResult } from '../../__fixtures__/agent-helpers.js'
import {
  BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES,
  BedrockModel,
  isBedrockContextWindowOverflow,
  type BedrockClient,
} from '../bedrock.js'

const EXPECTED_OVERFLOW_PHRASES = [
  'Input is too long for requested model',
  'input length and `max_tokens` exceed context limit',
  'too many total text bytes',
  'prompt is too long',
  "This model's maximum context length is",
  'Input Tokens Exceeded',
  'Too much media',
  'too many images and documents',
  'image inputs but this model supports at most',
]

function createNdjsonStream(lines: readonly string[]): AsyncGenerator<ConverseStreamOutput> {
  return (async function* (): AsyncGenerator<ConverseStreamOutput> {
    for (const line of lines) {
      yield JSON.parse(line) as ConverseStreamOutput
    }
  })()
}

describe('BedrockModel custom client', () => {
  beforeEach(() => {
    BedrockModel.clearCountTokensCache()
  })

  describe('stream', () => {
    it('formats ConverseStreamCommand and streams events from a custom NDJSON gateway client', async () => {
      const capturedInputs: unknown[] = []
      const gatewayClient: BedrockClient = {
        async send(command) {
          if (!(command instanceof ConverseStreamCommand)) {
            throw new Error('Expected ConverseStreamCommand')
          }
          capturedInputs.push(command.input)
          return {
            stream: createNdjsonStream([
              JSON.stringify({ messageStart: { role: 'assistant' } }),
              JSON.stringify({ contentBlockStart: { contentBlockIndex: 0 } }),
              JSON.stringify({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Gateway ' } } }),
              JSON.stringify({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'response' } } }),
              JSON.stringify({ contentBlockStop: { contentBlockIndex: 0 } }),
              JSON.stringify({ messageStop: { stopReason: 'end_turn' } }),
              JSON.stringify({
                metadata: {
                  usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
                  metrics: { latencyMs: 42 },
                },
              }),
            ]),
          }
        },
      }

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        maxTokens: 1024,
        temperature: 0.2,
        cacheConfig: { strategy: 'auto' },
        client: gatewayClient,
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Ping')] })]

      const events = await collectIterator(
        provider.stream(messages, {
          systemPrompt: 'Reply concisely.',
          toolSpecs: [{ name: 'lookup', description: 'Look up a record', inputSchema: { type: 'object' } }],
        })
      )

      expect(capturedInputs).toStrictEqual([
        {
          modelId: 'global.anthropic.claude-sonnet-4-6',
          system: [{ text: 'Reply concisely.' }, { cachePoint: { type: 'default' } }],
          messages: [{ role: 'user', content: [{ text: 'Ping' }, { cachePoint: { type: 'default' } }] }],
          toolConfig: {
            tools: [
              {
                toolSpec: {
                  name: 'lookup',
                  description: 'Look up a record',
                  inputSchema: { json: { type: 'object' } },
                },
              },
              { cachePoint: { type: 'default' } },
            ],
          },
          inferenceConfig: { maxTokens: 1024, temperature: 0.2 },
        },
      ])
      expect(events).toEqual([
        { type: 'modelMessageStartEvent', role: 'assistant' },
        { type: 'modelContentBlockStartEvent' },
        { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Gateway ' } },
        { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'response' } },
        { type: 'modelContentBlockStopEvent' },
        { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
        {
          type: 'modelMetadataEvent',
          usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
          metrics: { latencyMs: 42 },
        },
      ])
    })

    it('sends ConverseCommand when stream is false and maps responses without $metadata', async () => {
      const sendSpy = vi.fn<BedrockClient['send']>(async (command) => {
        if (!(command instanceof ConverseCommand)) {
          throw new Error('Expected ConverseCommand')
        }
        return {
          output: {
            message: {
              role: 'assistant',
              content: [{ text: `Echo: ${command.input.modelId}` }],
            },
          },
          stopReason: 'end_turn',
          usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
        }
      })

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        stream: false,
        client: { send: sendSpy },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      const events = await collectIterator(provider.stream(messages))

      expect(sendSpy).toHaveBeenCalledOnce()
      expect(events).toEqual([
        { type: 'modelMessageStartEvent', role: 'assistant' },
        { type: 'modelContentBlockStartEvent' },
        {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: 'Echo: global.anthropic.claude-sonnet-4-6' },
        },
        { type: 'modelContentBlockStopEvent' },
        { type: 'modelMessageStopEvent', stopReason: 'endTurn' },
        {
          type: 'modelMetadataEvent',
          usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 },
        },
      ])
    })

    it.each([true, false])('forwards cancelSignal as abortSignal when stream is %s', async (streamMode) => {
      const controller = new AbortController()
      const sendSpy = vi.fn<BedrockClient['send']>(async (command) => {
        if (command instanceof ConverseStreamCommand) {
          return {
            stream: createNdjsonStream([
              JSON.stringify({ messageStart: { role: 'assistant' } }),
              JSON.stringify({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'ok' } } }),
              JSON.stringify({ messageStop: { stopReason: 'end_turn' } }),
            ]),
          }
        }
        return {
          output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }
      })

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        stream: streamMode,
        client: { send: sendSpy },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Hello')] })]

      await collectIterator(provider.stream(messages, { cancelSignal: controller.signal }))
      await collectIterator(provider.stream(messages))

      expect(sendSpy).toHaveBeenCalledTimes(2)
      expect(sendSpy.mock.calls[0]).toEqual([
        expect.any(streamMode ? ConverseStreamCommand : ConverseCommand),
        { abortSignal: controller.signal },
      ])
      expect(sendSpy.mock.calls[1]).toEqual([expect.any(streamMode ? ConverseStreamCommand : ConverseCommand)])
    })

    it('translates a plain NDJSON validationException overflow chunk into ContextWindowOverflowError', async () => {
      const gatewayClient: BedrockClient = {
        async send() {
          return {
            stream: createNdjsonStream([
              JSON.stringify({
                validationException: { message: 'Gateway failure: Input is too long for requested model' },
              }),
            ]),
          }
        },
      }

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        client: gatewayClient,
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Too large')] })]

      const caught = await collectIterator(provider.stream(messages)).catch((error: unknown) => error)
      expect(caught).toBeInstanceOf(ContextWindowOverflowError)
      expect((caught as Error).message).toBe('Gateway failure: Input is too long for requested model')
    })

    it('recovers through the default conversation manager when a custom client classifies overflow errors', async () => {
      let attempt = 0
      const gatewayClient: BedrockClient = {
        async send(command) {
          if (!(command instanceof ConverseStreamCommand)) {
            throw new Error('Expected ConverseStreamCommand')
          }
          attempt++
          if (attempt === 1) {
            const gatewayErrorDetail = 'HTTP 400 from internal gateway: prompt is too long (210000 > 200000)'
            if (isBedrockContextWindowOverflow(gatewayErrorDetail)) {
              throw new ContextWindowOverflowError(gatewayErrorDetail)
            }
            throw new ModelError(gatewayErrorDetail)
          }
          return {
            stream: createNdjsonStream([
              JSON.stringify({ messageStart: { role: 'assistant' } }),
              JSON.stringify({ contentBlockStart: { contentBlockIndex: 0 } }),
              JSON.stringify({
                contentBlockDelta: {
                  contentBlockIndex: 0,
                  delta: { text: `Recovered with ${command.input.messages?.length ?? 0} message` },
                },
              }),
              JSON.stringify({ contentBlockStop: { contentBlockIndex: 0 } }),
              JSON.stringify({ messageStop: { stopReason: 'end_turn' } }),
              JSON.stringify({
                metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
              }),
            ]),
          }
        },
      }

      const agent = new Agent({
        model: new BedrockModel({ modelId: 'global.anthropic.claude-sonnet-4-6', client: gatewayClient }),
        messages: [
          new Message({ role: 'user', content: [new TextBlock('Turn 1 user')] }),
          new Message({ role: 'assistant', content: [new TextBlock('Turn 1 assistant')] }),
        ],
      })

      const result = await agent.invoke('Latest question')

      expect(attempt).toBe(2)
      expect(result).toEqual(
        expectAgentResult({
          stopReason: 'endTurn',
          messageText: 'Recovered with 1 message',
          cycleCount: 1,
        })
      )
    })
  })

  describe('countTokens', () => {
    it('sends CountTokensCommand through the custom client when useNativeTokenCount is true', async () => {
      const sendSpy = vi.fn<BedrockClient['send']>(async (command) => {
        if (!(command instanceof CountTokensCommand)) {
          throw new Error('Expected CountTokensCommand')
        }
        expect(command.input).toStrictEqual({
          modelId: 'global.anthropic.claude-sonnet-4-6',
          input: {
            converse: {
              messages: [{ role: 'user', content: [{ text: 'Count me' }] }],
              system: [{ text: 'System text' }],
            },
          },
        })
        return { inputTokens: 73 }
      })

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        useNativeTokenCount: true,
        client: { send: sendSpy },
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('Count me')] })]

      const tokens = await provider.countTokens(messages, { systemPrompt: 'System text' })

      expect(tokens).toBe(73)
      expect(sendSpy).toHaveBeenCalledOnce()
    })

    it('falls back to heuristic estimation when a custom client rejects CountTokensCommand', async () => {
      const gatewayClient: BedrockClient = {
        async send() {
          throw new Error('Gateway does not expose CountTokens')
        },
      }

      const provider = new BedrockModel({
        modelId: 'global.anthropic.claude-sonnet-4-6',
        useNativeTokenCount: true,
        client: gatewayClient,
      })
      const messages = [new Message({ role: 'user', content: [new TextBlock('hello world!')] })]

      const tokens = await provider.countTokens(messages)

      expect(tokens).toBe(3)
    })
  })
})

describe('BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES and isBedrockContextWindowOverflow', () => {
  it('exports the frozen list of all Bedrock context-window overflow phrases', () => {
    expect(Object.isFrozen(BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES)).toBe(true)
    expect(BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES).toStrictEqual(EXPECTED_OVERFLOW_PHRASES)
  })

  it.each(EXPECTED_OVERFLOW_PHRASES)(
    'returns true when phrase "%s" appears in strings, Errors, and message objects',
    (phrase) => {
      const wrapped = `Gateway upstream ValidationException: ${phrase} (status=400)`
      expect(isBedrockContextWindowOverflow(phrase)).toBe(true)
      expect(isBedrockContextWindowOverflow(wrapped)).toBe(true)
      expect(isBedrockContextWindowOverflow(new Error(wrapped))).toBe(true)
      expect(isBedrockContextWindowOverflow({ message: wrapped })).toBe(true)
    }
  )

  it.each([
    { label: 'empty string', input: '' },
    { label: 'throttling message', input: 'Too many requests, please wait before trying again.' },
    { label: 'generic validation error', input: new Error('ValidationException: Malformed input request') },
    { label: 'lowercased case-sensitive phrase', input: 'input tokens exceeded' },
    { label: 'object with non-matching message', input: { message: 'AccessDeniedException' } },
    { label: 'object with non-string message', input: { message: 400 } },
    { label: 'empty object', input: {} },
    { label: 'null', input: null },
    { label: 'undefined', input: undefined },
    { label: 'number', input: 500 },
    { label: 'boolean', input: false },
  ])('returns false for $label', ({ input }) => {
    expect(isBedrockContextWindowOverflow(input)).toBe(false)
  })
})
