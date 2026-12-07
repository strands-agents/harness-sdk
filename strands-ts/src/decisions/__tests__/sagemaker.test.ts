import type { SageMakerRuntimeClient } from '@aws-sdk/client-sagemaker-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isNode } from '../../__fixtures__/environment.js'
import { ContextWindowOverflowError, ModelError, ModelThrottledError } from '../../errors.js'
import { ImageBlock } from '../../types/media.js'
import { Message, TextBlock, ToolResultBlock } from '../../types/messages.js'
import { Uncertain } from '../types.js'

const mockSend = vi.fn()
const mockSageMakerRuntimeClient = vi.fn(function (this: { send: typeof mockSend }) {
  this.send = mockSend
} as unknown as () => void)
const mockInvokeEndpointCommand = vi.fn(function (this: { input: unknown }, input: unknown) {
  this.input = input
} as unknown as () => void)

vi.mock('@aws-sdk/client-sagemaker-runtime', () => ({
  SageMakerRuntimeClient: mockSageMakerRuntimeClient,
  InvokeEndpointCommand: mockInvokeEndpointCommand,
}))

import { SageMakerDecisionModel } from '../sagemaker.js'

const ENDPOINT_NAME = 'strands-decider-2b-qwen3-5-v1-2610'

function respond(payload: unknown): void {
  mockSend.mockResolvedValue({ Body: new TextEncoder().encode(JSON.stringify(payload)) })
}

function sageMakerError(name: string, fields: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`${name} message`), { name, ...fields })
}

function sentInput(): Record<string, unknown> {
  const [input] = mockInvokeEndpointCommand.mock.calls[0] as unknown as [{ Body: Uint8Array }]
  return { ...input, Body: JSON.parse(new TextDecoder().decode(input.Body)) as unknown }
}

async function askError(decision: SageMakerDecisionModel): Promise<unknown> {
  return decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } }).then(
    () => undefined,
    (caught: unknown) => caught
  )
}

describe('SageMakerDecisionModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('ask', () => {
    it('invokes the endpoint with the System One body and maps the response', async () => {
      respond({
        model: 'strands-decider-2B-qwen3.5-v1-2610',
        answers: { urgent: { type: 'noul', noul: 0.9 } },
        usage: { input_tokens: 86, output_tokens: 1 },
        latency_ms: 1013.13,
      })
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })

      const result = await decision.ask('Payouts failing', {
        urgent: { question: 'Is this urgent?', choices: 'boolean' },
      })

      expect(sentInput()).toEqual({
        EndpointName: ENDPOINT_NAME,
        ContentType: 'application/json',
        Accept: 'application/json',
        Body: { state: 'Payouts failing', questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } } },
      })
      expect(result).toEqual({
        answers: { urgent: true },
        usage: { inputTokens: 86, outputTokens: 1, totalTokens: 87 },
        metadata: {
          latencyMs: expect.any(Number),
          providerName: 'sagemaker',
          modelId: 'strands-decider-2B-qwen3.5-v1-2610',
          probabilities: { urgent: { true: 0.9, false: 0.09999999999999998 } },
          confidence: { urgent: 0.8 },
        },
      })
    })

    it('creates one client, with region taking precedence over clientConfig', async () => {
      respond({ model: 'm', answers: { q: { type: 'noul', noul: 1 } } })
      const decision = new SageMakerDecisionModel({
        endpointName: ENDPOINT_NAME,
        region: 'us-east-1',
        clientConfig: { region: 'us-west-2', maxAttempts: 5 },
      })

      await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })
      await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })

      expect(mockSageMakerRuntimeClient).toHaveBeenCalledTimes(1)
      expect(mockSageMakerRuntimeClient).toHaveBeenCalledWith({
        region: 'us-east-1',
        maxAttempts: 5,
        customUserAgent: [['strands-agents-ts-sdk']],
      })
    })

    it.each([
      ['my-app', [['my-app'], ['strands-agents-ts-sdk']]],
      [[['my-app', '1.0']], [['my-app', '1.0'], ['strands-agents-ts-sdk']]],
    ])('appends the SDK user agent to customUserAgent %o', async (customUserAgent, expected) => {
      respond({ model: 'm', answers: { q: { type: 'noul', noul: 1 } } })
      const decision = new SageMakerDecisionModel({
        endpointName: ENDPOINT_NAME,
        clientConfig: { customUserAgent: customUserAgent as string | [string, string][] },
      })

      await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })

      expect(mockSageMakerRuntimeClient).toHaveBeenCalledWith({ customUserAgent: expected })
    })

    it('uses a provided client as is instead of creating one', async () => {
      const send = vi.fn().mockResolvedValue({
        Body: new TextEncoder().encode(JSON.stringify({ model: 'm', answers: { q: { type: 'noul', noul: 1 } } })),
      })
      const client = { send } as unknown as SageMakerRuntimeClient
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME, client })

      const result = await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })

      expect(result.answers).toEqual({ q: true })
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0]![0].input).toMatchObject({ EndpointName: ENDPOINT_NAME })
      expect(mockSageMakerRuntimeClient).not.toHaveBeenCalled()
    })

    it('passes the cancel signal to the client', async () => {
      respond({ model: 'm', answers: { q: { type: 'noul', noul: 1 } } })
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })
      const controller = new AbortController()

      await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } }, { cancelSignal: controller.signal })

      expect(mockSend.mock.calls[0]![1]).toEqual({ abortSignal: controller.signal })
    })

    it.each([
      ['ThrottlingException', {}],
      ['ModelNotReadyException', {}],
      ['ServiceUnavailable', {}],
      ['ModelError', { OriginalStatusCode: 429 }],
      ['ModelError', { OriginalStatusCode: 503 }],
      ['ModelError', { OriginalStatusCode: '429' }],
      // A proxy or load balancer throttle has no SageMaker error type, only the HTTP status.
      ['Unknown', { $metadata: { httpStatusCode: 429 } }],
      ['SyntaxError', { $metadata: { httpStatusCode: 503 } }],
    ])('maps %s %o to ModelThrottledError', async (name, fields) => {
      const cause = sageMakerError(name, fields)
      mockSend.mockRejectedValue(cause)

      const error = await askError(new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }))

      expect(error).toBeInstanceOf(ModelThrottledError)
      expect((error as Error).cause).toBe(cause)
    })

    it.each([
      { OriginalStatusCode: 413 },
      {
        OriginalStatusCode: 422,
        OriginalMessage: '{"detail":"prompt of 9000 tokens exceeds the context window of 8192 tokens"}',
      },
      { OriginalStatusCode: '413' },
      { $metadata: { httpStatusCode: 413 } },
    ])('maps a container error %o to ContextWindowOverflowError', async (fields) => {
      mockSend.mockRejectedValue(sageMakerError('ModelError', fields))

      await expect(askError(new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }))).resolves.toBeInstanceOf(
        ContextWindowOverflowError
      )
    })

    it.each([
      [
        'ModelError',
        { OriginalStatusCode: 422, OriginalMessage: '{"detail":[{"msg":"choice requires at least 2 options"}]}' },
      ],
      // A validation error echoes the request, which may itself mention the context window.
      [
        'ModelError',
        {
          OriginalStatusCode: 422,
          OriginalMessage: '{"detail":[{"msg":"choice requires at least 2 options","input":{"context window":null}}]}',
        },
      ],
      ['ModelError', { $metadata: { httpStatusCode: 424 } }],
      ['ValidationError', {}],
      ['InternalFailure', {}],
    ])('maps %s %o to ModelError with the original cause', async (name, fields) => {
      const cause = sageMakerError(name, fields)
      mockSend.mockRejectedValue(cause)

      const error = await askError(new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }))

      expect(error).toBeInstanceOf(ModelError)
      expect(error).not.toBeInstanceOf(ModelThrottledError)
      expect(error).not.toBeInstanceOf(ContextWindowOverflowError)
      expect((error as Error).cause).toBe(cause)
    })

    it('rejects a non-JSON response body', async () => {
      mockSend.mockResolvedValue({ Body: new TextEncoder().encode('not json') })

      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })

      await expect(decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })).rejects.toThrow(
        /non-JSON response/
      )
    })

    it('rejects an empty response body as a non-object response', async () => {
      mockSend.mockResolvedValue({ Body: new Uint8Array() })

      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })

      await expect(decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })).rejects.toThrow(
        /decision provider response must be an object/
      )
    })

    it('sends message state and choice questions, and maps choice answers, thresholds and usage', async () => {
      respond({
        model: 'm',
        answers: {
          tone: {
            type: 'choice',
            choice: 'calm',
            probabilities: { calm: 0.3333, angry: 0.3333, sad: 0.3333 },
            confidence: 0.9,
          },
          low: { type: 'noul', noul: 0.6 },
          override: { type: 'noul', noul: 0.6 },
          off: { type: 'noul', noul: 0.6 },
        },
        usage: { input_tokens: 1.5, output_tokens: 1 },
      })
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })
      const message = new Message({ role: 'user', content: [new TextBlock('hello')], trackingId: 'internal-id' })

      const result = await decision.ask([message], {
        tone: { question: 'Tone?', choices: ['calm', 'angry', 'sad'] },
        low: { question: 'Low?', choices: 'boolean' },
        override: { question: 'Override?', choices: 'boolean', uncertainty: { minConfidence: 0.1 } },
        off: { question: 'Off?', choices: 'boolean', uncertainty: false },
      })

      expect(sentInput().Body).toEqual({
        state: [{ role: 'user', content: [{ text: 'hello' }] }],
        questions: {
          tone: { type: 'choice', instructions: 'Tone?', criteria: { calm: null, angry: null, sad: null } },
          low: { type: 'noul', instructions: 'Low?' },
          override: { type: 'noul', instructions: 'Override?' },
          off: { type: 'noul', instructions: 'Off?' },
        },
      })
      expect(result).toEqual({
        answers: { tone: 'calm', low: new Uncertain(), override: true, off: true },
        metadata: {
          latencyMs: expect.any(Number),
          providerName: 'sagemaker',
          modelId: 'm',
          probabilities: {
            tone: { calm: 0.3333, angry: 0.3333, sad: 0.3333 },
            low: { true: 0.6, false: 0.4 },
            override: { true: 0.6, false: 0.4 },
            off: { true: 0.6, false: 0.4 },
          },
          confidence: {
            tone: 0.9,
            low: expect.closeTo(0.2),
            override: expect.closeTo(0.2),
            off: expect.closeTo(0.2),
          },
        },
      })
    })

    it('applies defaultMinConfidence', async () => {
      respond({ model: 'm', answers: { q: { type: 'noul', noul: 0.6 } } })
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME, defaultMinConfidence: 0.1 })

      const result = await decision.ask('state', { q: { question: 'ok?', choices: 'boolean' } })

      expect(result.answers).toEqual({ q: true })
    })

    it.each([
      ['ThrottlingException', {}, ModelThrottledError, true],
      ['ModelError', { OriginalStatusCode: 529 }, ModelThrottledError, true],
      ['ModelError', { OriginalStatusCode: 413 }, ContextWindowOverflowError, false],
      [
        'ModelError',
        { OriginalStatusCode: 422, OriginalMessage: '{"detail":"exceeds the Context Window"}' },
        ContextWindowOverflowError,
        false,
      ],
      ['ModelError', { OriginalStatusCode: 422, OriginalMessage: 'not json' }, ModelError, true],
      ['InternalFailure', {}, ModelError, true],
    ])('maps %s %o to %O with the provider message', async (name, fields, errorType, keepsCause) => {
      const cause = sageMakerError(name, fields)
      mockSend.mockRejectedValue(cause)

      const error = await askError(new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }))

      expect(error).toBeInstanceOf(errorType)
      expect((error as Error).message).toBe(`sagemaker decision request failed: ${name} message`)
      expect((error as Error).cause).toBe(keepsCause ? cause : undefined)
    })

    it('maps a non-JSON response body to ModelError with the parse error as cause', async () => {
      mockSend.mockResolvedValue({ Body: new TextEncoder().encode('not json') })

      const error = await askError(new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }))

      expect(error).toBeInstanceOf(ModelError)
      expect((error as Error).message).toBe('decision provider returned a non-JSON response')
      expect((error as Error).cause).toBeInstanceOf(SyntaxError)
    })

    it('ignores usage with invalid token counts', async () => {
      respond({ model: 'm', answers: { q: { type: 'noul', noul: 1 } }, usage: { input_tokens: -1, output_tokens: 1 } })

      const result = await new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }).ask('state', {
        q: { question: 'ok?', choices: 'boolean' },
      })

      expect(result.usage).toBeUndefined()
    })

    const choiceAnswer = (fields: Record<string, unknown>): Record<string, unknown> => ({
      type: 'choice',
      choice: 'a',
      probabilities: { a: 0.7, b: 0.3 },
      confidence: 0.7,
      ...fields,
    })
    const withAnswers = (q: unknown, c: unknown): Record<string, unknown> => ({ model: 'm', answers: { q, c } })
    const NOUL = { type: 'noul', noul: 1 }

    it.each<[string, unknown, string]>([
      ['a non-object response', [], 'decision provider response must be an object'],
      ['a missing model', { answers: {} }, 'decision provider model must be a non-empty string'],
      ['a blank model', { model: ' ', answers: {} }, 'decision provider model must be a non-empty string'],
      ['missing answers', { model: 'm' }, 'decision provider answers must be an object'],
      [
        'an omitted answer',
        { model: 'm', answers: { c: choiceAnswer({}) } },
        'decision provider omitted answer for question id=<q>',
      ],
      ['a non-object answer', withAnswers('yes', choiceAnswer({})), 'answer for question id=<q> must be an object'],
      [
        'a boolean answer of the wrong type',
        withAnswers({ type: 'choice' }, choiceAnswer({})),
        "answer for boolean question id=<q> must have type 'noul'",
      ],
      [
        'a noul above 1',
        withAnswers({ type: 'noul', noul: 1.5 }, choiceAnswer({})),
        'noul for question id=<q> must be in [0.0, 1.0]',
      ],
      [
        'a negative noul',
        withAnswers({ type: 'noul', noul: -0.1 }, choiceAnswer({})),
        'noul for question id=<q> must be a non-negative finite number',
      ],
      [
        'a non-numeric noul',
        withAnswers({ type: 'noul', noul: '0.5' }, choiceAnswer({})),
        'noul for question id=<q> must be a non-negative finite number',
      ],
      [
        'a choice answer of the wrong type',
        withAnswers(NOUL, choiceAnswer({ type: 'noul' })),
        "answer for choice question id=<c> must have type 'choice'",
      ],
      [
        'an unknown choice',
        withAnswers(NOUL, choiceAnswer({ choice: 'z' })),
        'answer for choice question id=<c> selected an unknown choice',
      ],
      [
        'missing probabilities',
        withAnswers(NOUL, choiceAnswer({ probabilities: undefined })),
        'probabilities for question id=<c> must be an object',
      ],
      [
        'a missing choice probability',
        withAnswers(NOUL, choiceAnswer({ probabilities: { a: 1 } })),
        'probabilities for question id=<c> must contain exactly the requested choices',
      ],
      [
        'an extra choice probability',
        withAnswers(NOUL, choiceAnswer({ probabilities: { a: 0.7, b: 0.3, z: 0 } })),
        'probabilities for question id=<c> must contain exactly the requested choices',
      ],
      [
        'a non-numeric choice probability',
        withAnswers(NOUL, choiceAnswer({ probabilities: { a: 'x', b: 0.3 } })),
        "probability 'a' for id=<c> must be a non-negative finite number",
      ],
      [
        'probabilities that do not sum to 1',
        withAnswers(NOUL, choiceAnswer({ probabilities: { a: 0.7, b: 0.7 } })),
        'probabilities for question id=<c> must sum to 1',
      ],
      [
        'unrounded probabilities outside the strict tolerance',
        withAnswers(NOUL, choiceAnswer({ probabilities: { a: 0.70001, b: 0.30001 } })),
        'probabilities for question id=<c> must sum to 1',
      ],
      [
        'a choice without the highest probability',
        withAnswers(NOUL, choiceAnswer({ choice: 'b' })),
        'choice for question id=<c> must have the highest probability',
      ],
      [
        'a missing choice confidence',
        withAnswers(NOUL, choiceAnswer({ confidence: undefined })),
        'confidence for question id=<c> must be a non-negative finite number',
      ],
      [
        'a non-object usage',
        { ...withAnswers(NOUL, choiceAnswer({})), usage: 'none' },
        'decision provider usage must be an object',
      ],
    ])('rejects %s with ModelError', async (_case, payload, message) => {
      respond(payload)

      const error = await new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })
        .ask('state', { q: { question: 'ok?', choices: 'boolean' }, c: { question: 'Pick?', choices: ['a', 'b'] } })
        .then(
          () => undefined,
          (caught: unknown) => caught
        )

      expect(error).toBeInstanceOf(ModelError)
      expect((error as Error).message).toBe(message)
    })

    it('rejects more than 255 choices before sending', async () => {
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })
      const choices = Array.from({ length: 256 }, (_, index) => `choice-${index}`)

      await expect(decision.ask('state', { many: { question: 'Pick one', choices } })).rejects.toThrow(
        'question id=<many> | System One APIs allow at most 255 choices'
      )
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('sends 255 choices', async () => {
      const choices = Array.from({ length: 255 }, (_, index) => `choice-${index}`)
      const probabilities = Object.fromEntries(choices.map((choice, index) => [choice, index === 0 ? 1 : 0]))
      respond({ model: 'm', answers: { many: { type: 'choice', choice: 'choice-0', probabilities, confidence: 1 } } })

      const result = await new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME }).ask('state', {
        many: { question: 'Pick one', choices },
      })

      expect(result.answers).toEqual({ many: 'choice-0' })
    })

    it.each([
      new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } }),
      new ToolResultBlock({
        toolUseId: 't',
        status: 'success',
        content: [new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } })],
      }),
    ])('rejects a binary $type before sending', async (block) => {
      const decision = new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME })

      for (const state of [[block], [new Message({ role: 'user', content: [block] })]]) {
        await expect(decision.ask(state, { q: { question: 'ok?', choices: 'boolean' } })).rejects.toThrow(
          'System One decision providers do not support binary ContentBlock state'
        )
      }
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('construction', () => {
    it('requires an endpoint name', () => {
      expect(() => new SageMakerDecisionModel({ endpointName: ' ' })).toThrow(/requires an endpointName/)
    })

    it('rejects an invalid default threshold', () => {
      expect(() => new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME, defaultMinConfidence: 1.1 })).toThrow(
        /defaultMinConfidence must be in \[0.0, 1.0\]/
      )
    })

    it.each([{ region: 'us-east-1' }, { clientConfig: { maxAttempts: 5 } }])(
      'rejects a provided client combined with %o',
      (options) => {
        const client = { send: vi.fn() } as unknown as SageMakerRuntimeClient

        expect(() => new SageMakerDecisionModel({ endpointName: ENDPOINT_NAME, client, ...options })).toThrow(
          /Cannot specify both client and region\/clientConfig/
        )
      }
    )
  })

  // Node-only: in Vitest browser mode a mock factory that throws fails inside the mocker instead
  // of failing the import, so a missing package can't be simulated there.
  describe.skipIf(!isNode)('without @aws-sdk/client-sagemaker-runtime', () => {
    afterEach(() => {
      vi.doMock('@aws-sdk/client-sagemaker-runtime', () => ({
        SageMakerRuntimeClient: mockSageMakerRuntimeClient,
        InvokeEndpointCommand: mockInvokeEndpointCommand,
      }))
      vi.resetModules()
    })

    it('rejects with install guidance and the import failure as cause', async () => {
      vi.resetModules()
      vi.doMock('@aws-sdk/client-sagemaker-runtime', () => {
        throw new Error("Cannot find package '@aws-sdk/client-sagemaker-runtime'")
      })
      const { SageMakerDecisionModel: Uninstalled } = await import('../sagemaker.js')

      const error = await askError(new Uninstalled({ endpointName: ENDPOINT_NAME }))

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(/npm install '@aws-sdk\/client-sagemaker-runtime'/)
      expect((error as Error).cause).toBeInstanceOf(Error)
    })
  })
})
