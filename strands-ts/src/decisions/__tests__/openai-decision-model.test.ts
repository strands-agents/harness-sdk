import { APIConnectionError, APIError, APIUserAbortError } from 'openai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ContextWindowOverflowError, ModelError, ModelThrottledError } from '../../errors.js'
import { ImageBlock } from '../../types/media.js'
import { Message, TextBlock } from '../../types/messages.js'
import { OpenAIDecisionModel } from '../openai-decision-model.js'
import { Uncertain } from '../types.js'
import type OpenAI from 'openai'
import type { Question } from '../types.js'

const create = vi.fn()
const client = { decisions: { create } } as unknown as OpenAI

const USAGE = {
  input_tokens: 12,
  input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
  output_tokens: 3,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 15,
}

function respond(answers: unknown[]): void {
  create.mockResolvedValue({ model: 'gpt-6-luna-2026-11', answers, usage: USAGE })
}

function predicate(name: string, probability: number): Record<string, unknown> {
  return { type: 'predicate', name, probability }
}

function choice(name: string, selected: string | boolean, confidence: number): Record<string, unknown> {
  return { type: 'choice', name, choice: selected, confidence, probabilities: [{ value: selected, probability: 1 }] }
}

function vendorError(status: number, error: Record<string, unknown>): APIError {
  return APIError.generate(status, { error }, undefined, new Headers())
}

async function askError(decision: OpenAIDecisionModel, questions: Record<string, Question>): Promise<unknown> {
  return decision.ask('state', questions).then(
    () => undefined,
    (caught: unknown) => caught
  )
}

const BOOLEAN = { q: { question: 'ok?', choices: 'boolean' } } as const

describe('OpenAIDecisionModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('ask', () => {
    it('sends predicate and choice questions and maps the answer array', async () => {
      create.mockResolvedValue({
        model: 'gpt-6-luna-2026-11',
        answers: [
          predicate('urgent', 0.9),
          {
            type: 'choice',
            name: 'department',
            choice: 'billing',
            probabilities: [
              { value: 'billing', probability: 0.7 },
              { value: 'support', probability: 0.3 },
            ],
            confidence: 0.6,
          },
        ],
        usage: USAGE,
      })
      const decision = new OpenAIDecisionModel({ client })

      const result = await decision.ask('Refund this today', {
        urgent: { question: 'Is this urgent?', choices: 'boolean' },
        department: { question: 'Which team should handle this?', choices: ['billing', 'support'] },
      })

      expect(create.mock.calls).toEqual([
        [
          {
            model: 'gpt-6-luna',
            input: 'Refund this today',
            questions: [
              { name: 'urgent', type: 'predicate', instructions: 'Is this urgent?' },
              {
                name: 'department',
                type: 'choice',
                instructions: 'Which team should handle this?',
                choices: [{ value: 'billing' }, { value: 'support' }],
              },
            ],
          },
          {},
        ],
      ])
      expect(result).toEqual({
        answers: { urgent: true, department: 'billing' },
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        metadata: {
          latencyMs: expect.any(Number),
          providerName: 'openai',
          modelId: 'gpt-6-luna-2026-11',
          probabilities: {
            urgent: { true: 0.9, false: expect.closeTo(0.1) },
            department: { billing: 0.7, support: 0.3 },
          },
          confidence: { urgent: expect.closeTo(0.8), department: 0.6 },
        },
      })
    })

    it('reports the configured model id when the response omits one', async () => {
      create.mockResolvedValue({ answers: [predicate('q', 0.99)], usage: USAGE })
      const decision = new OpenAIDecisionModel({ client, modelId: 'gpt-6-luna-preview' })

      const result = await decision.ask('state', BOOLEAN)

      expect(create.mock.calls[0]?.[0]).toMatchObject({ model: 'gpt-6-luna-preview' })
      expect(result.metadata.modelId).toBe('gpt-6-luna-preview')
    })

    it('maps typed choice values back to the requested labels', async () => {
      create.mockResolvedValue({
        model: 'gpt-6-luna',
        answers: [
          {
            type: 'choice',
            name: 'q',
            choice: true,
            probabilities: [
              { value: true, probability: 0.8 },
              { value: false, probability: 0.2 },
            ],
            confidence: 0.8,
          },
        ],
        usage: USAGE,
      })
      const decision = new OpenAIDecisionModel({ client })

      const result = await decision.ask('state', { q: { question: 'Which?', choices: ['true', 'false'] } })

      expect(result.answers.q).toBe('true')
      expect(result.metadata.probabilities).toEqual({ q: { true: 0.8, false: 0.2 } })
    })

    it('reports Uncertain below the resolved minimum confidence', async () => {
      respond([
        predicate('lowPredicate', 0.6),
        choice('lowChoice', 'a', 0.4),
        predicate('custom', 0.9),
        predicate('disabled', 0.55),
        choice('confident', 'b', 0.5),
      ])
      const decision = new OpenAIDecisionModel({ client })

      const result = await decision.ask('state', {
        lowPredicate: { question: 'ok?', choices: 'boolean' },
        lowChoice: { question: 'Which?', choices: ['a', 'b'] },
        custom: { question: 'ok?', choices: 'boolean', uncertainty: { minConfidence: 0.9 } },
        disabled: { question: 'ok?', choices: 'boolean', uncertainty: false },
        confident: { question: 'Which?', choices: ['a', 'b'] },
      })

      expect(result.answers).toEqual({
        lowPredicate: new Uncertain(),
        lowChoice: new Uncertain(),
        custom: new Uncertain(),
        disabled: true,
        confident: 'b',
      })
    })

    it('applies defaultMinConfidence to both question types', async () => {
      respond([predicate('yes', 0.9), choice('pick', 'a', 0.85)])
      const decision = new OpenAIDecisionModel({ client, defaultMinConfidence: 0.9 })

      const result = await decision.ask('state', {
        yes: { question: 'ok?', choices: 'boolean' },
        pick: { question: 'Which?', choices: ['a', 'b'] },
      })

      expect(result.answers).toEqual({ yes: new Uncertain(), pick: new Uncertain() })
    })

    it('sends content block and message state as JSON text', async () => {
      respond([predicate('q', 0.99)])
      const decision = new OpenAIDecisionModel({ client })

      await decision.ask([new TextBlock('hello')], BOOLEAN)
      await decision.ask([new Message({ role: 'user', content: [new TextBlock('hello')] })], BOOLEAN)

      expect(create.mock.calls.map(([request]) => (request as { input: unknown }).input)).toEqual([
        '[{"text":"hello"}]',
        '[{"role":"user","content":[{"text":"hello"}]}]',
      ])
    })

    it('rejects binary content blocks before sending', async () => {
      const decision = new OpenAIDecisionModel({ client })
      const image = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } })

      await expect(decision.ask([image], BOOLEAN)).rejects.toThrow(
        'System One decision providers do not support binary ContentBlock state'
      )
      expect(create).not.toHaveBeenCalled()
    })

    it('sends more questions and choices than the System One limits without a client-side check', async () => {
      const ids = Array.from({ length: 401 }, (_, index) => `q${index}`)
      const labels = Array.from({ length: 256 }, (_, index) => `label${index}`)
      respond(ids.map((id) => choice(id, 'label0', 0.9)))
      const decision = new OpenAIDecisionModel({ client })

      const result = await decision.ask(
        'state',
        Object.fromEntries(ids.map((id) => [id, { question: 'Which?', choices: labels }]))
      )

      const [request] = create.mock.calls[0] as [{ questions: { choices: unknown[] }[] }]
      expect(request.questions).toHaveLength(401)
      expect(request.questions[0]?.choices).toHaveLength(256)
      expect(Object.keys(result.answers)).toHaveLength(401)
    })

    it('reports a refused question as Uncertain and keeps the other answers', async () => {
      respond([{ type: 'refusal', name: 'refused' }, predicate('answered', 0.99)])
      const decision = new OpenAIDecisionModel({ client })

      const result = await decision.ask('state', {
        refused: { question: 'ok?', choices: 'boolean' },
        answered: { question: 'also ok?', choices: 'boolean' },
      })

      expect(result.answers).toEqual({ refused: new Uncertain('openai refused to answer'), answered: true })
      expect(result.metadata.probabilities?.refused).toEqual({})
      expect(result.metadata.confidence?.refused).toBe(0)
    })

    it('throws ModelError when a refused question disabled uncertainty', async () => {
      respond([{ type: 'refusal', name: 'q' }])
      const decision = new OpenAIDecisionModel({ client })

      const error = await askError(decision, { q: { question: 'ok?', choices: 'boolean', uncertainty: false } })

      expect(error).toEqual(
        new ModelError('question id=<q> | decision provider refused to answer and uncertainty is disabled')
      )
    })

    it('throws ModelError naming a question the response did not answer', async () => {
      respond([predicate('other', 0.9)])
      const decision = new OpenAIDecisionModel({ client })

      const error = await askError(decision, BOOLEAN)

      expect(error).toBeInstanceOf(ModelError)
      expect((error as Error).message).toBe('decision provider omitted answer for question id=<q>')
    })

    it('passes cancelSignal to the client as signal only when defined', async () => {
      respond([predicate('q', 0.99)])
      const decision = new OpenAIDecisionModel({ client })
      const controller = new AbortController()

      await decision.ask('state', BOOLEAN, { cancelSignal: controller.signal })
      await decision.ask('state', BOOLEAN)

      expect(create.mock.calls.map(([, options]) => options)).toStrictEqual([{ signal: controller.signal }, {}])
    })

    it.each([
      { name: '429', error: vendorError(429, { message: 'Rate limited.' }), expected: ModelThrottledError },
      { name: '503', error: vendorError(503, { message: 'Unavailable.' }), expected: ModelThrottledError },
      { name: '529', error: vendorError(529, { message: 'Overloaded.' }), expected: ModelThrottledError },
      { name: '413', error: vendorError(413, { message: 'Too large.' }), expected: ContextWindowOverflowError },
      {
        name: '400 token limit',
        error: vendorError(400, { message: 'Decision input exceeds the token limit.', code: null }),
        expected: ContextWindowOverflowError,
      },
      {
        name: '400 context_length_exceeded',
        error: vendorError(400, { message: 'Too long.', code: 'context_length_exceeded' }),
        expected: ContextWindowOverflowError,
      },
      {
        name: '400 other',
        error: vendorError(400, { message: 'Invalid question type.' }),
        expected: ModelError,
      },
      {
        name: '500 token limit',
        error: vendorError(500, { message: 'Decision input exceeds the token limit.' }),
        expected: ModelError,
      },
      { name: '401', error: vendorError(401, { message: 'Bad key.' }), expected: ModelError },
      {
        name: 'connection error',
        error: new APIConnectionError({ message: 'Connection error.' }),
        expected: ModelError,
      },
      { name: 'abort mid-request', error: new APIUserAbortError(), expected: ModelError },
    ])('maps a $name vendor error with the vendor error as cause', async ({ error, expected }) => {
      create.mockRejectedValue(error)
      const decision = new OpenAIDecisionModel({ client })

      const caught = await askError(decision, BOOLEAN)

      expect((caught as Error).constructor).toBe(expected)
      expect((caught as Error).message).toBe(`openai decision request failed: ${error.message}`)
      expect((caught as Error).cause).toBe(error)
    })

    it('throws naming the minimum openai version when the client has no decisions resource', async () => {
      const decision = new OpenAIDecisionModel({ client: {} as OpenAI })

      await expect(decision.ask('state', BOOLEAN)).rejects.toThrow(
        "OpenAIDecisionModel requires 'openai' 7.30.0 or later for client.decisions"
      )
    })
  })

  describe('constructor', () => {
    it('uses an injected client without an API key or the browser check', () => {
      vi.stubEnv('OPENAI_API_KEY', '')

      expect(new OpenAIDecisionModel({ client })).toBeInstanceOf(OpenAIDecisionModel)
    })

    it.each([{ apiKey: 'test-key' }, { clientConfig: { maxRetries: 0 } }])(
      'rejects a provided client combined with %o',
      (options) => {
        expect(() => new OpenAIDecisionModel({ client, ...options })).toThrow(
          'Cannot specify both client and apiKey/clientConfig. Configure them on the OpenAI client instead.'
        )
      }
    )

    it.each([-0.1, 1.1, Number.NaN])('rejects defaultMinConfidence %s', (defaultMinConfidence) => {
      expect(() => new OpenAIDecisionModel({ client, defaultMinConfidence })).toThrow(
        'OpenAIDecisionModel defaultMinConfidence must be in [0.0, 1.0]'
      )
    })
  })
})
