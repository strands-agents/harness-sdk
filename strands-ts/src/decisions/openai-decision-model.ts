import type OpenAI from 'openai'
import type { ClientOptions } from 'openai'

import { ContextWindowOverflowError, ModelError, ModelThrottledError, normalizeError } from '../errors.js'
import { Message } from '../types/messages.js'
import { DecisionModel } from './decision-model.js'
import { Uncertain } from './types.js'
import type { ContentBlock, ToolResultContent } from '../types/messages.js'
import type { DecisionCallOptions, DecisionInput, DecisionResult, Question } from './types.js'

const OPENAI_PROVIDER_NAME = 'openai'
const OPENAI_DEFAULT_MODEL_ID = 'gpt-6-luna'
const OPENAI_DEFAULT_MIN_CONFIDENCE = 0.5
const OPENAI_API_KEY_ENVIRONMENT_VARIABLE = 'OPENAI_API_KEY'
// The first `openai` release whose `client.decisions` accepts the request this provider sends.
const OPENAI_DECISIONS_MIN_VERSION = '7.30.0'

type OpenAIDecision = OpenAI.Decision
type OpenAIAnswer = OpenAIDecision['answers'][number]
type OpenAIQuestion = OpenAI.DecisionCreateParams['questions'][number]

/** Options for constructing an {@link OpenAIDecisionModel}. */
export interface OpenAIDecisionModelOptions {
  /** OpenAI API key. Defaults to `OPENAI_API_KEY`. Cannot be combined with `client`. */
  readonly apiKey?: string
  /**
   * Pre-built OpenAI client, for example one shared with other components or configured for a proxy.
   * Used as is: no API key is required and the browser check is skipped. Cannot be combined with
   * `apiKey` or `clientConfig`.
   */
  readonly client?: OpenAI
  /** Configuration for the OpenAI client built from `apiKey`. Cannot be combined with `client`. */
  readonly clientConfig?: Omit<ClientOptions, 'apiKey'>
  /** OpenAI decision model identifier. Defaults to `gpt-6-luna`. */
  readonly modelId?: string
  /** Default minimum confidence, in `[0.0, 1.0]`. Defaults to `0.5`. */
  readonly defaultMinConfidence?: number
}

/**
 * Decision model backed by the OpenAI Decisions API, called through the `openai` SDK.
 *
 * `openai` is an optional peer dependency, loaded on the first request; `client.decisions` needs
 * `openai` 7.30.0 or later. Install it with `npm install openai`. Retries and timeouts are the SDK's
 * defaults, configurable through `clientConfig` or `client`.
 *
 * String state is sent as the request input. Content block and message state is sent as JSON text.
 *
 * Boolean questions are sent as `predicate` questions. The API returns only a probability for them, so
 * their confidence is `|2p - 1|`, where an even split is `0` and certainty is `1`. Choice questions use
 * the API's own confidence.
 *
 * The API can refuse one question and answer the rest
 * ({@link https://developers.openai.com/api/docs/guides/decisions | Decisions guide}). A refused question is
 * reported as `Uncertain`, so the remaining answers stay usable; it throws only for a question that set
 * `uncertainty: false`.
 *
 * @example
 * ```typescript
 * import { OpenAIDecisionModel } from '@strands-agents/sdk/decisions/openai'
 *
 * const decisions = new OpenAIDecisionModel()
 * const result = await decisions.ask('A customer needs a refund today.', {
 *   department: { question: 'Which team should handle this?', choices: ['billing', 'support'] },
 * })
 * ```
 */
export class OpenAIDecisionModel extends DecisionModel {
  private readonly _modelId: string
  private readonly _defaultMinConfidence: number
  private readonly _providedClient: OpenAI | undefined
  private readonly _clientOptions: ClientOptions
  private _client: Promise<OpenAI> | undefined

  /**
   * @param options - Client, model, and confidence configuration.
   * @throws Error if `client` is combined with `apiKey` or `clientConfig`, if the confidence threshold is
   * invalid, or, when no `client` is given, if no API key is set or the code runs in a browser.
   */
  constructor(options: OpenAIDecisionModelOptions = {}) {
    super()
    if (options.client && (options.apiKey || options.clientConfig)) {
      throw new Error(
        'Cannot specify both client and apiKey/clientConfig. Configure them on the OpenAI client instead.'
      )
    }
    this._providedClient = options.client
    this._clientOptions = options.client ? {} : { ...options.clientConfig, apiKey: resolveApiKey(options.apiKey) }
    this._modelId = options.modelId?.trim() || OPENAI_DEFAULT_MODEL_ID
    this._defaultMinConfidence = resolveDefaultMinConfidence(
      options.defaultMinConfidence ?? OPENAI_DEFAULT_MIN_CONFIDENCE
    )
  }

  protected async _ask<const Q extends Record<string, Question>>(
    state: DecisionInput,
    questions: Q,
    options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    const { cancelSignal } = options
    if (cancelSignal?.aborted) throw translateOpenAIError(cancelSignal.reason)
    const request = { model: this._modelId, input: toInputText(state), questions: toOpenAIQuestions(questions) }
    // Load the SDK before starting the timer, so `metadata.latencyMs` measures the request alone.
    const client = await this._getClient()

    const startedAt = globalThis.performance.now()
    let response: OpenAIDecision
    try {
      response = await client.decisions.create(request, cancelSignal !== undefined ? { signal: cancelSignal } : {})
    } catch (error) {
      throw translateOpenAIError(error)
    }
    const latencyMs = Math.round(globalThis.performance.now() - startedAt)

    return toDecisionResult(response, questions, {
      latencyMs,
      modelId: this._modelId,
      defaultMinConfidence: this._defaultMinConfidence,
    })
  }

  /** Loads the SDK module and resolves the client once; concurrent first calls share the result. */
  private _getClient(): Promise<OpenAI> {
    this._client ??= (
      this._providedClient
        ? Promise.resolve(this._providedClient)
        : loadOpenAI().then(({ default: OpenAIClient }) => new OpenAIClient(this._clientOptions))
    ).then(requireDecisions)
    return this._client
  }
}

function resolveApiKey(apiKey: string | undefined): string {
  if (typeof window !== 'undefined') {
    throw new Error('OpenAIDecisionModel cannot run in a browser because that would expose its API key')
  }
  const resolved = apiKey?.trim() || globalThis.process?.env?.[OPENAI_API_KEY_ENVIRONMENT_VARIABLE]?.trim()
  if (!resolved) {
    throw new Error(
      `OpenAIDecisionModel requires an API key: pass apiKey or set ${OPENAI_API_KEY_ENVIRONMENT_VARIABLE}`
    )
  }
  return resolved
}

function resolveDefaultMinConfidence(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('OpenAIDecisionModel defaultMinConfidence must be in [0.0, 1.0]')
  }
  return value
}

async function loadOpenAI(): Promise<typeof import('openai')> {
  try {
    return await import('openai')
  } catch (cause) {
    throw new Error("OpenAIDecisionModel requires the 'openai' package | install it with: npm install 'openai'", {
      cause,
    })
  }
}

function requireDecisions(client: OpenAI): OpenAI {
  if (typeof (client as Partial<OpenAI>).decisions?.create !== 'function') {
    throw new Error(
      `OpenAIDecisionModel requires 'openai' ${OPENAI_DECISIONS_MIN_VERSION} or later for client.decisions | ` +
        `upgrade it with: npm install 'openai@^${OPENAI_DECISIONS_MIN_VERSION}'`
    )
  }
  return client
}

/**
 * Maps OpenAI SDK errors to SDK model errors. OpenAI reports input over the model's token limit as
 * HTTP 400, with no error code observed so far, so the message is the signal; `context_length_exceeded`
 * is also accepted in case the API starts sending it.
 */
function translateOpenAIError(error: unknown): Error {
  const normalized = normalizeError(error)
  const message = `${OPENAI_PROVIDER_NAME} decision request failed: ${normalized.message}`
  const { status, code } = normalized as { status?: unknown; code?: unknown }

  if (status === 429 || status === 503 || status === 529) return new ModelThrottledError(message, { cause: error })
  const isTokenLimit =
    status === 400 &&
    (code === 'context_length_exceeded' || normalized.message.toLowerCase().includes('exceeds the token limit'))
  if (status === 413 || isTokenLimit) return new ContextWindowOverflowError(message, { cause: error })
  return new ModelError(message, { cause: error })
}

function toInputText(state: DecisionInput): string {
  if (typeof state === 'string') return state
  if (state[0] instanceof Message) {
    return JSON.stringify(
      (state as Message[]).map((message) => ({ role: message.role, content: message.content.map(toWireContentBlock) }))
    )
  }
  return JSON.stringify((state as ContentBlock[]).map(toWireContentBlock))
}

function toWireContentBlock(block: ContentBlock): unknown {
  rejectBinaryContent(block)
  return block.toJSON()
}

function rejectBinaryContent(block: ContentBlock | ToolResultContent): void {
  if (block.type === 'toolResultBlock') {
    block.content.forEach(rejectBinaryContent)
    return
  }
  const hasBinarySource =
    (block.type === 'audioBlock' && block.source.type === 'audioSourceBytes') ||
    (block.type === 'imageBlock' && block.source.type === 'imageSourceBytes') ||
    (block.type === 'videoBlock' && block.source.type === 'videoSourceBytes') ||
    (block.type === 'documentBlock' && block.source.type === 'documentSourceBytes') ||
    (block.type === 'guardContentBlock' && block.image !== undefined)
  if (hasBinarySource) {
    throw new Error('System One decision providers do not support binary ContentBlock state')
  }
}

function toOpenAIQuestions(questions: Record<string, Question>): OpenAIQuestion[] {
  return Object.entries(questions).map(([name, question]) =>
    question.choices === 'boolean'
      ? { name, type: 'predicate', instructions: question.question }
      : { name, type: 'choice', instructions: question.question, choices: question.choices.map((value) => ({ value })) }
  )
}

interface MappedAnswer {
  answer: boolean | string | Uncertain
  probabilities: Readonly<Record<string, number>>
  confidence: number
}

function toDecisionResult<const Q extends Record<string, Question>>(
  response: OpenAIDecision,
  questions: Q,
  context: { latencyMs: number; modelId: string; defaultMinConfidence: number }
): DecisionResult<Q> {
  const answersByName = new Map(response.answers.map((answer) => [answer.name, answer]))
  const mapped = Object.entries(questions).map(([id, question]) => {
    const answer = answersByName.get(id)
    if (answer === undefined) throw new ModelError(`decision provider omitted answer for question id=<${id}>`)
    return [
      id,
      applyMinConfidence(toMappedAnswer(answer, question, id), question, context.defaultMinConfidence),
    ] as const
  })
  const pick = <K extends keyof MappedAnswer>(key: K): Record<string, MappedAnswer[K]> =>
    Object.fromEntries(mapped.map(([id, answer]) => [id, answer[key]]))

  return {
    answers: pick('answer') as DecisionResult<Q>['answers'],
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.total_tokens,
    },
    metadata: {
      latencyMs: context.latencyMs,
      providerName: OPENAI_PROVIDER_NAME,
      modelId: response.model || context.modelId,
      probabilities: pick('probabilities') as Record<keyof Q, Readonly<Record<string, number>>>,
      confidence: pick('confidence') as Record<keyof Q, number>,
    },
  }
}

function toMappedAnswer(answer: OpenAIAnswer, question: Question, id: string): MappedAnswer {
  switch (answer.type) {
    case 'refusal':
      if (question.uncertainty === false) {
        throw new ModelError(`question id=<${id}> | decision provider refused to answer and uncertainty is disabled`)
      }
      return { answer: new Uncertain('openai refused to answer'), probabilities: {}, confidence: 0 }
    case 'predicate':
      return {
        answer: answer.probability >= 0.5,
        probabilities: { true: answer.probability, false: 1 - answer.probability },
        confidence: Math.abs(2 * answer.probability - 1),
      }
    case 'choice':
      return {
        answer: String(answer.choice),
        probabilities: Object.fromEntries(
          answer.probabilities.map(({ value, probability }) => [String(value), probability])
        ),
        confidence: answer.confidence,
      }
    default:
      throw new ModelError(`decision provider returned an unsupported answer type for question id=<${id}>`)
  }
}

function applyMinConfidence(mapped: MappedAnswer, question: Question, defaultMinConfidence: number): MappedAnswer {
  if (mapped.answer instanceof Uncertain || question.uncertainty === false) return mapped
  const minConfidence =
    (typeof question.uncertainty === 'object' ? question.uncertainty.minConfidence : undefined) ?? defaultMinConfidence
  return mapped.confidence < minConfidence ? { ...mapped, answer: new Uncertain() } : mapped
}
