import { ContextWindowOverflowError, ModelError, ModelThrottledError, normalizeError } from '../errors.js'
import { Message, type ContentBlock, type ToolResultContent } from '../types/messages.js'
import { DecisionModel } from './decision-model.js'
import { Uncertain } from './types.js'
import type { AnswerOf, DecisionCallOptions, DecisionInput, DecisionResult, Question } from './types.js'

const TYPE_SAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone'
const TYPE_SAFE_DEFAULT_MODEL_ID = 'jev-latest'
const TYPE_SAFE_DEFAULT_MIN_CONFIDENCE = 0.5
const TYPE_SAFE_CLASS_NAME = 'TypeSafeDecisionModel'
const TYPE_SAFE_PROVIDER_NAME = 'typesafe'
const TYPE_SAFE_API_KEY_ENVIRONMENT_VARIABLE = 'TYPESAFE_API_KEY'

const MAX_CHOICE_COUNT = 255
const PROBABILITY_TOLERANCE = 1e-6
// System One servers such as strands-decider round each probability to 4 decimals,
// so a distribution over N choices may sum to 1 within N * 5e-5.
const PROBABILITY_ROUNDING_TOLERANCE = 5e-5

/** Options for constructing a {@link TypeSafeDecisionModel}. */
export interface TypeSafeDecisionModelOptions {
  /** TypeSafe API key. Defaults to `TYPESAFE_API_KEY`. */
  readonly apiKey?: string
  /** Jev model identifier. Defaults to `jev-latest`. */
  readonly modelId?: string
  /** Default minimum confidence. Defaults to `0.5`. */
  readonly defaultMinConfidence?: number
  /** Custom fetch implementation, primarily for transport configuration and tests. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * Decision model backed by TypeSafe's hosted Jev API.
 * HTTP 413 and TypeSafe's HTTP 400 `max_tokens_exceeded` responses raise
 * {@link ContextWindowOverflowError}, preserving the HTTP failure as the cause.
 *
 * @example
 * ```typescript
 * const decisions = new TypeSafeDecisionModel()
 * const result = await decisions.ask('A customer needs a refund today.', {
 *   urgent: { question: 'Is this urgent?', choices: 'boolean' },
 * })
 * ```
 */
export class TypeSafeDecisionModel extends DecisionModel {
  private readonly _apiKey: string
  private readonly _modelId: string
  private readonly _defaultMinConfidence: number
  private readonly _fetch: typeof globalThis.fetch

  /**
   * @param options - Provider, model, and confidence configuration.
   * @throws Error if the API key, confidence threshold, or fetch implementation is invalid.
   */
  constructor(options: TypeSafeDecisionModelOptions = {}) {
    super()
    if (typeof window !== 'undefined') {
      throw new Error(`${TYPE_SAFE_CLASS_NAME} cannot run in a browser because that would expose its API key`)
    }

    const apiKey = options.apiKey?.trim() || globalThis.process?.env?.[TYPE_SAFE_API_KEY_ENVIRONMENT_VARIABLE]?.trim()
    if (!apiKey) {
      throw new Error(
        `${TYPE_SAFE_CLASS_NAME} requires an API key: pass apiKey or set ${TYPE_SAFE_API_KEY_ENVIRONMENT_VARIABLE}`
      )
    }
    this._apiKey = apiKey
    this._modelId = options.modelId?.trim() || TYPE_SAFE_DEFAULT_MODEL_ID

    const defaultMinConfidence = options.defaultMinConfidence ?? TYPE_SAFE_DEFAULT_MIN_CONFIDENCE
    if (!Number.isFinite(defaultMinConfidence) || defaultMinConfidence < 0 || defaultMinConfidence > 1) {
      throw new Error(`${TYPE_SAFE_CLASS_NAME} defaultMinConfidence must be in [0.0, 1.0]`)
    }
    this._defaultMinConfidence = defaultMinConfidence

    const fetchImplementation = options.fetch ?? globalThis.fetch
    if (typeof fetchImplementation !== 'function') {
      throw new Error(`${TYPE_SAFE_CLASS_NAME} requires a fetch implementation`)
    }
    this._fetch = (input, init): Promise<Response> => fetchImplementation(input, init)
  }

  protected async _ask<const Q extends Record<string, Question>>(
    state: DecisionInput,
    questions: Q,
    options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    const body = JSON.stringify({
      state: toWireState(state),
      model: this._modelId,
      questions: toWireQuestions(questions),
    })

    const startedAt = globalThis.performance.now()
    const payload = await this._send(body, options.cancelSignal)

    const result = parseResult(payload, questions, this._defaultMinConfidence)
    return {
      answers: result.answers,
      ...(result.usage !== undefined && { usage: result.usage }),
      metadata: {
        latencyMs: Math.round(globalThis.performance.now() - startedAt),
        providerName: TYPE_SAFE_PROVIDER_NAME,
        modelId: result.modelId,
        probabilities: result.probabilities,
        confidence: result.confidence,
      },
    }
  }

  private async _send(body: string, cancelSignal?: AbortSignal): Promise<unknown> {
    let response: Response
    try {
      response = await this._fetch(TYPE_SAFE_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this._apiKey}`,
          'Content-Type': 'application/json',
        },
        body,
        ...(cancelSignal !== undefined && { signal: cancelSignal }),
      })
    } catch (error) {
      throw new ModelError(`${TYPE_SAFE_PROVIDER_NAME} decision request failed: ${normalizeError(error).message}`, {
        cause: error,
      })
    }

    const payload = await readPayload(response)
    if (!response.ok) throw translateHttpError(response.status, payload)
    return payload
  }
}

/** Cause attached to errors for non-2xx TypeSafe responses, carrying the status and parsed body. */
class SystemOneHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string
  ) {
    super(message)
    this.name = 'SystemOneHttpError'
  }
}

interface WireNoulQuestion {
  type: 'noul'
  instructions: string
}

interface WireChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, null>
}

type WireQuestion = WireNoulQuestion | WireChoiceQuestion

interface ParsedAnswer {
  answer: boolean | string
  probabilities: Readonly<Record<string, number>>
  confidence: number
}

function toWireState(state: DecisionInput): unknown {
  if (typeof state === 'string' || state.length === 0) return state
  if (state[0] instanceof Message) {
    return (state as Message[]).map((message) => ({
      role: message.role,
      content: message.content.map(toWireContentBlock),
    }))
  }
  return (state as ContentBlock[]).map(toWireContentBlock)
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

function toWireQuestions(questions: Record<string, Question>): Record<string, WireQuestion> {
  return Object.fromEntries(
    Object.entries(questions).map(([id, question]) => {
      if (question.choices === 'boolean') {
        return [id, { type: 'noul', instructions: question.question } satisfies WireNoulQuestion]
      }
      if (question.choices.length > MAX_CHOICE_COUNT) {
        throw new Error(`question id=<${id}> | System One APIs allow at most ${MAX_CHOICE_COUNT} choices`)
      }
      const criteria = Object.fromEntries(question.choices.map((choice) => [choice, null]))
      return [id, { type: 'choice', instructions: question.question, criteria } satisfies WireChoiceQuestion]
    })
  )
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    if (response.ok) {
      throw new ModelError('decision provider returned a non-JSON response', { cause: error })
    }
    return text
  }
}

function translateHttpError(status: number, body: unknown): Error {
  const detail = errorDetail(body)
  const message = `${TYPE_SAFE_PROVIDER_NAME} decision request failed with HTTP ${status}${detail ? `: ${detail}` : ''}`
  const cause = new SystemOneHttpError(status, body, message)
  if (status === 429 || status === 503 || status === 529) return new ModelThrottledError(message, { cause })
  if (status === 413 || isContextOverflow(status, body)) return new ContextWindowOverflowError(message, { cause })
  return new ModelError(message, { cause })
}

/** TypeSafe reports a request longer than the model's context as HTTP 400 `max_tokens_exceeded`. */
function isContextOverflow(status: number, body: unknown): boolean {
  const detail = isRecord(body) ? body['detail'] : undefined
  return status === 400 && isRecord(detail) && detail['error_type'] === 'max_tokens_exceeded'
}

function errorDetail(body: unknown): string | undefined {
  if (typeof body === 'string') return body
  if (!isRecord(body)) return undefined
  for (const field of ['error', 'message', 'Message', 'detail']) {
    const value = body[field]
    if (typeof value === 'string') return value
    if (isRecord(value)) {
      const nested = value['message'] || value['error_type']
      if (typeof nested === 'string') return nested
    }
  }
  return undefined
}

function parseResult<const Q extends Record<string, Question>>(
  payload: unknown,
  questions: Q,
  defaultMinConfidence: number
): {
  modelId: string
  answers: { [K in keyof Q]: AnswerOf<Q[K]> }
  probabilities: { [K in keyof Q]: Readonly<Record<string, number>> }
  confidence: { [K in keyof Q]: number }
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
} {
  const response = requireRecord(payload, 'decision provider response')
  const modelId = requireNonEmptyString(response['model'], 'decision provider model')
  const rawAnswers = requireRecord(response['answers'], 'decision provider answers')
  const parsedAnswers = Object.keys(questions).map((id) => {
    const question = questions[id]!
    if (!Object.hasOwn(rawAnswers, id)) throw new ModelError(`decision provider omitted answer for question id=<${id}>`)
    const parsed = parseAnswer(rawAnswers[id], question, id)
    const minConfidence = resolveMinConfidence(question, defaultMinConfidence)
    const answer = minConfidence !== undefined && parsed.confidence < minConfidence ? new Uncertain() : parsed.answer
    return { id, answer, probabilities: parsed.probabilities, confidence: parsed.confidence }
  })

  const usage = parseUsage(response['usage'])
  return {
    modelId,
    answers: Object.fromEntries(parsedAnswers.map(({ id, answer }) => [id, answer])) as {
      [K in keyof Q]: AnswerOf<Q[K]>
    },
    probabilities: Object.fromEntries(parsedAnswers.map(({ id, probabilities }) => [id, probabilities])) as {
      [K in keyof Q]: Readonly<Record<string, number>>
    },
    confidence: Object.fromEntries(parsedAnswers.map(({ id, confidence }) => [id, confidence])) as {
      [K in keyof Q]: number
    },
    ...(usage !== undefined && { usage }),
  }
}

function parseAnswer(rawAnswer: unknown, question: Question, id: string): ParsedAnswer {
  const answer = requireRecord(rawAnswer, `answer for question id=<${id}>`)
  if (question.choices === 'boolean') return parseNoulAnswer(answer, id)
  return parseChoiceAnswer(answer, question.choices, id)
}

function parseNoulAnswer(answer: Record<string, unknown>, id: string): ParsedAnswer {
  if (answer['type'] !== 'noul') {
    throw new ModelError(`answer for boolean question id=<${id}> must have type 'noul'`)
  }
  const probability = requireProbability(answer['noul'], `noul for question id=<${id}>`)
  return {
    answer: probability >= 0.5,
    probabilities: { true: probability, false: 1 - probability },
    confidence: Math.abs(2 * probability - 1),
  }
}

function parseChoiceAnswer(answer: Record<string, unknown>, choices: readonly string[], id: string): ParsedAnswer {
  if (answer['type'] !== 'choice') {
    throw new ModelError(`answer for choice question id=<${id}> must have type 'choice'`)
  }
  const selected = answer['choice']
  if (typeof selected !== 'string' || !choices.includes(selected)) {
    throw new ModelError(`answer for choice question id=<${id}> selected an unknown choice`)
  }

  const rawProbabilities = requireRecord(answer['probabilities'], `probabilities for question id=<${id}>`)
  const probabilityKeys = Object.keys(rawProbabilities)
  if (probabilityKeys.length !== choices.length || choices.some((choice) => !Object.hasOwn(rawProbabilities, choice))) {
    throw new ModelError(`probabilities for question id=<${id}> must contain exactly the requested choices`)
  }

  const probabilities = Object.fromEntries(
    choices.map((choice) => [
      choice,
      requireProbability(rawProbabilities[choice], `probability '${choice}' for id=<${id}>`),
    ])
  )
  const probabilityValues = Object.values(probabilities)
  const sum = probabilityValues.reduce((total, probability) => total + probability, 0)
  const isRounded = probabilityValues.every((p) => Math.abs(p * 1e4 - Math.round(p * 1e4)) < 1e-6)
  const tolerance = isRounded
    ? choices.length * PROBABILITY_ROUNDING_TOLERANCE + PROBABILITY_TOLERANCE
    : PROBABILITY_TOLERANCE
  if (Math.abs(sum - 1) > tolerance) {
    throw new ModelError(`probabilities for question id=<${id}> must sum to 1`)
  }
  const selectedProbability = probabilities[selected]!
  const maxProbability = Math.max(...probabilityValues)
  if (selectedProbability + PROBABILITY_TOLERANCE < maxProbability) {
    throw new ModelError(`choice for question id=<${id}> must have the highest probability`)
  }

  const providerConfidence = requireProbability(answer['confidence'], `confidence for question id=<${id}>`)
  return {
    answer: selected,
    probabilities,
    confidence: providerConfidence,
  }
}

function resolveMinConfidence(question: Question, providerDefault: number): number | undefined {
  if (question.uncertainty === false) return undefined
  if (typeof question.uncertainty === 'object' && question.uncertainty.minConfidence !== undefined) {
    return question.uncertainty.minConfidence
  }
  return providerDefault
}

function parseUsage(value: unknown): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined {
  if (value === undefined || value === null) return undefined
  const usage = requireRecord(value, 'decision provider usage')
  const inputTokens = usage['input_tokens']
  const outputTokens = usage['output_tokens']
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) return undefined
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

function isTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ModelError(`${name} must be an object`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ModelError(`${name} must be a non-empty string`)
  }
  return value
}

function requireProbability(value: unknown, name: string): number {
  const probability = requireNonNegativeNumber(value, name)
  if (probability > 1) throw new ModelError(`${name} must be in [0.0, 1.0]`)
  return probability
}

function requireNonNegativeNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ModelError(`${name} must be a non-negative finite number`)
  }
  return value
}
