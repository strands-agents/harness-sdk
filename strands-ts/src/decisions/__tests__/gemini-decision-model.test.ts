import { afterEach, describe, expect, it, vi } from 'vitest'

import { ContextWindowOverflowError, ModelError, ModelThrottledError } from '../../errors.js'
import { ImageBlock } from '../../types/media.js'
import { Message, TextBlock } from '../../types/messages.js'
import { Uncertain } from '../types.js'
import type { Question } from '../types.js'
import type { GoogleGenAI } from '@google/genai'

const sdkLoads = vi.hoisted(() => ({ count: 0 }))

vi.mock('@google/genai', () => {
  sdkLoads.count++
  return {}
})

import { GeminiDecisionModel } from '../gemini-decision-model.js'

const BOOLEAN = { q: { question: 'ok?', choices: 'boolean' } } as const

function fakeClient(respond: () => unknown = () => ({ answers: {} })): {
  client: GoogleGenAI
  create: ReturnType<typeof vi.fn>
} {
  const create = vi.fn(async () => respond())
  return { client: { decisions: { create } } as unknown as GoogleGenAI, create }
}

function noul(probability: number): Record<string, unknown> {
  return { type: 'noul', noul: probability, confidence: Math.max(probability, 1 - probability) }
}

function geminiError(status: number | undefined, message: string): Error {
  return Object.assign(new Error(message), status === undefined ? {} : { status })
}

async function askError(
  decision: GeminiDecisionModel,
  questions: Record<string, Question> = BOOLEAN
): Promise<unknown> {
  return decision.ask('state', questions).then(
    () => undefined,
    (caught: unknown) => caught
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GeminiDecisionModel', () => {
  describe('ask', () => {
    it('sends the Gemini request through the client and maps the response', async () => {
      const { client, create } = fakeClient(() => ({
        answers: {
          urgent: { type: 'noul', noul: 0.9, confidence: 0.9 },
          department: {
            type: 'choice',
            choice: 'billing',
            probabilities: { billing: 0.8, support: 0.2 },
            confidence: 0.8,
          },
        },
        usage: { total_input_tokens: 12, total_output_tokens: 1, total_tokens: 13 },
      }))
      const decision = new GeminiDecisionModel({ client })

      const result = await decision.ask('Refund this today', {
        urgent: { question: 'Is this urgent?', choices: 'boolean' },
        department: { question: 'Which team should handle this?', choices: ['billing', 'support'] },
      })

      expect(create.mock.calls).toEqual([
        [
          {
            model: 'gemini-decision-1',
            input: 'Refund this today',
            questions: {
              urgent: { type: 'noul', instructions: 'Is this urgent?' },
              department: {
                type: 'choice',
                instructions: 'Which team should handle this?',
                criteria: { billing: '', support: '' },
              },
            },
          },
          {},
        ],
      ])
      expect(result).toEqual({
        answers: { urgent: true, department: 'billing' },
        usage: { inputTokens: 12, outputTokens: 1, totalTokens: 13 },
        metadata: {
          latencyMs: expect.any(Number),
          providerName: 'gemini',
          modelId: 'gemini-decision-1',
          probabilities: {
            urgent: { true: 0.9, false: 0.09999999999999998 },
            department: { billing: 0.8, support: 0.2 },
          },
          confidence: { urgent: 0.9, department: 0.8 },
        },
      })
    })

    it('sends and reports a configured model id', async () => {
      const { client, create } = fakeClient(() => ({ answers: { q: noul(0.9) } }))

      const result = await new GeminiDecisionModel({ client, modelId: 'gemini-decision-2' }).ask('state', BOOLEAN)

      expect(create.mock.calls[0]?.[0]).toMatchObject({ model: 'gemini-decision-2' })
      expect(result.metadata.modelId).toBe('gemini-decision-2')
    })

    it('reports missing usage counts as zero and omits absent usage', async () => {
      const counted = fakeClient(() => ({ answers: { q: noul(0.9) }, usage: { total_input_tokens: 7 } }))
      const uncounted = fakeClient(() => ({ answers: { q: noul(0.9) } }))

      const withUsage = await new GeminiDecisionModel({ client: counted.client }).ask('state', BOOLEAN)
      const withoutUsage = await new GeminiDecisionModel({ client: uncounted.client }).ask('state', BOOLEAN)

      expect(withUsage.usage).toEqual({ inputTokens: 7, outputTokens: 0, totalTokens: 7 })
      expect(withoutUsage).not.toHaveProperty('usage')
    })

    it('sends message and content block state as JSON text input', async () => {
      const { client, create } = fakeClient(() => ({ answers: { q: noul(0.9) } }))
      const decision = new GeminiDecisionModel({ client })

      await decision.ask([new Message({ role: 'user', content: [new TextBlock('hello')] })], BOOLEAN)
      await decision.ask([new TextBlock('hello')], BOOLEAN)

      expect(create.mock.calls.map(([request]) => (request as { input: unknown }).input)).toEqual([
        '[{"role":"user","content":[{"text":"hello"}]}]',
        '[{"text":"hello"}]',
      ])
    })

    it('sends more questions and choices than the System One limits without a client-side check', async () => {
      const questionIds = Array.from({ length: 401 }, (_, index) => `q${index}`)
      const choices = Array.from({ length: 256 }, (_, index) => `choice${index}`)
      const answers = Object.fromEntries(questionIds.map((id) => [id, noul(0.9)]))
      const { client, create } = fakeClient(() => ({
        answers: {
          ...answers,
          wide: { type: 'choice', choice: 'choice0', probabilities: { choice0: 1 }, confidence: 1 },
        },
      }))
      const questions: Record<string, Question> = {
        ...Object.fromEntries(questionIds.map((id) => [id, { question: `${id}?`, choices: 'boolean' as const }])),
        wide: { question: 'Which?', choices },
      }

      const result = await new GeminiDecisionModel({ client }).ask('state', questions)

      expect(create).toHaveBeenCalledTimes(1)
      const sent = create.mock.calls[0]?.[0] as { questions: Record<string, { criteria?: object }> }
      expect(Object.keys(sent.questions)).toHaveLength(402)
      expect(Object.keys(sent.questions['wide']?.criteria ?? {})).toHaveLength(256)
      expect(result.answers['wide']).toBe('choice0')
    })

    it('rejects binary content blocks before loading or sending', async () => {
      const { client, create } = fakeClient()
      const image = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } })

      await expect(new GeminiDecisionModel({ client }).ask([image], BOOLEAN)).rejects.toThrow(
        new Error('System One decision providers do not support binary ContentBlock state')
      )
      expect(create).not.toHaveBeenCalled()
    })

    it('passes cancelSignal to the client as signal only when defined', async () => {
      const { client, create } = fakeClient(() => ({ answers: { q: noul(0.9) } }))
      const decision = new GeminiDecisionModel({ client })
      const controller = new AbortController()

      await decision.ask('state', BOOLEAN, { cancelSignal: controller.signal })
      await decision.ask('state', BOOLEAN)

      expect(create.mock.calls.map(([, options]) => options)).toStrictEqual([{ signal: controller.signal }, {}])
    })

    it('uses an injected client without the browser guard, API key, or SDK import', async () => {
      vi.stubEnv('GEMINI_API_KEY', '')
      if (typeof window === 'undefined') vi.stubGlobal('window', {})
      const { client } = fakeClient(() => ({ answers: { q: noul(0.9) } }))

      const result = await new GeminiDecisionModel({ client }).ask('state', BOOLEAN)

      expect(result.answers).toEqual({ q: true })
      expect(sdkLoads.count).toBe(0)
    })
  })

  describe('confidence', () => {
    it('uses Gemini confidence with 0.75 for boolean and 0.5 for choice questions by default', async () => {
      const ask = (answer: Record<string, unknown>, question: Question): Promise<unknown> =>
        new GeminiDecisionModel({ client: fakeClient(() => ({ answers: { q: answer } })).client })
          .ask('state', { q: question })
          .then((result) => result.answers.q)
      const choice = (confidence: number): Record<string, unknown> => ({
        type: 'choice',
        choice: 'a',
        probabilities: { a: confidence, b: 1 - confidence },
        confidence,
      })
      const which = { question: 'Which?', choices: ['a', 'b'] } as const

      expect(await ask(noul(0.74), BOOLEAN.q)).toEqual(new Uncertain())
      expect(await ask(noul(0.76), BOOLEAN.q)).toBe(true)
      expect(await ask(noul(0.2), BOOLEAN.q)).toBe(false)
      expect(await ask(choice(0.49), which)).toEqual(new Uncertain())
      expect(await ask(choice(0.51), which)).toBe('a')
      expect(await ask(noul(0.9), { ...BOOLEAN.q, uncertainty: { minConfidence: 0.95 } })).toEqual(new Uncertain())
      expect(await ask(noul(0.6), { ...BOOLEAN.q, uncertainty: false })).toBe(true)
    })

    it('uses the confidence Gemini returns rather than deriving it', async () => {
      const { client } = fakeClient(() => ({ answers: { q: { type: 'noul', noul: 0.9, confidence: 0.6 } } }))

      const result = await new GeminiDecisionModel({ client }).ask('state', BOOLEAN)

      expect(result.answers.q).toEqual(new Uncertain())
      expect(result.metadata.confidence).toEqual({ q: 0.6 })
    })

    it('applies a set defaultMinConfidence to both question types', async () => {
      const { client } = fakeClient(() => ({
        answers: {
          flag: noul(0.65),
          pick: { type: 'choice', choice: 'a', probabilities: { a: 0.55, b: 0.45 }, confidence: 0.55 },
        },
      }))

      const result = await new GeminiDecisionModel({ client, defaultMinConfidence: 0.6 }).ask('state', {
        flag: { question: 'ok?', choices: 'boolean' },
        pick: { question: 'Which?', choices: ['a', 'b'] },
      })

      expect(result.answers).toEqual({ flag: true, pick: new Uncertain() })
    })
  })

  describe('response errors', () => {
    it('throws ModelError naming a question the response did not answer', async () => {
      const { client } = fakeClient(() => ({ answers: { q: noul(0.9) } }))

      expect(
        await askError(new GeminiDecisionModel({ client }), {
          ...BOOLEAN,
          other: { question: 'x?', choices: 'boolean' },
        })
      ).toEqual(new ModelError('decision provider omitted answer for question id=<other>'))
    })

    it('reports a prompt blocked through prompt_feedback with its reason', async () => {
      const withMessage = fakeClient(() => ({
        prompt_feedback: { block_reason: 'safety', block_reason_message: 'Harmful content' },
      }))
      const withoutMessage = fakeClient(() => ({ prompt_feedback: { block_reason: 'other' } }))

      expect(await askError(new GeminiDecisionModel({ client: withMessage.client }))).toEqual(
        new ModelError('gemini decision prompt was blocked (safety): Harmful content')
      )
      expect(await askError(new GeminiDecisionModel({ client: withoutMessage.client }))).toEqual(
        new ModelError('gemini decision prompt was blocked (other)')
      )
    })
  })

  describe('vendor errors', () => {
    it.each([
      { status: 429, type: ModelThrottledError },
      { status: 503, type: ModelThrottledError },
      { status: 529, type: ModelThrottledError },
      { status: 413, type: ContextWindowOverflowError },
      { status: 400, type: ModelError },
      { status: 500, type: ModelError },
      { status: undefined, type: ModelError },
    ])('maps status $status to $type.name with the vendor error as cause', async ({ status, type }) => {
      const vendorError = geminiError(status, 'vendor message')
      const { client } = fakeClient(() => {
        throw vendorError
      })

      const error = await askError(new GeminiDecisionModel({ client }))

      expect(error).toEqual(new type('gemini decision request failed: vendor message'))
      expect((error as Error).constructor).toBe(type)
      expect((error as Error).cause).toBe(vendorError)
    })

    it('maps an abort during the request to ModelError with the abort as cause', async () => {
      const abort = new DOMException('This operation was aborted', 'AbortError')
      const { client } = fakeClient(() => {
        throw abort
      })

      const error = await askError(new GeminiDecisionModel({ client }))

      expect(error).toEqual(new ModelError('gemini decision request failed: This operation was aborted'))
      expect((error as Error).cause).toBe(abort)
    })

    it('throws before calling the client when cancelSignal is already aborted', async () => {
      const { client, create } = fakeClient()
      const reason = new Error('stopped')

      const error = await new GeminiDecisionModel({ client })
        .ask('state', BOOLEAN, { cancelSignal: AbortSignal.abort(reason) })
        .catch((caught: unknown) => caught)

      expect(error).toEqual(new ModelError('gemini decision request failed: stopped'))
      expect((error as Error).cause).toBe(reason)
      expect(create).not.toHaveBeenCalled()
    })

    it('names the minimum @google/genai version when the client has no decisions API', async () => {
      const decision = new GeminiDecisionModel({ client: {} as GoogleGenAI })

      expect(await askError(decision)).toEqual(
        new Error(
          "GeminiDecisionModel requires '@google/genai' 3.2.0 or later | upgrade it with: npm install '@google/genai@^3.2.0'"
        )
      )
    })
  })

  describe('construction', () => {
    it.each([1.1, -0.1, Number.NaN])('rejects defaultMinConfidence %s', (defaultMinConfidence) => {
      expect(() => new GeminiDecisionModel({ client: fakeClient().client, defaultMinConfidence })).toThrow(
        new Error('GeminiDecisionModel defaultMinConfidence must be in [0.0, 1.0]')
      )
    })

    it.each([{ apiKey: 'test-key' }, { clientConfig: {} }])('rejects client combined with %o', (options) => {
      expect(() => new GeminiDecisionModel({ client: fakeClient().client, ...options })).toThrow(
        new Error(
          'Cannot specify both client and apiKey/clientConfig. Configure them on the GoogleGenAI client instead.'
        )
      )
    })
  })
})
