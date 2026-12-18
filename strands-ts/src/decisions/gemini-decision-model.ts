import { ContextWindowOverflowError, ModelError, ModelThrottledError, normalizeError } from '../errors.js'
import { Message, type ContentBlock, type ToolResultContent } from '../types/messages.js'
import { DecisionModel } from './decision-model.js'
import { Uncertain } from './types.js'
import type { AnswerOf, DecisionCallOptions, DecisionInput, DecisionResult, Question } from './types.js'
import type { Decisions, GoogleGenAI, GoogleGenAIOptions } from '@google/genai'

const CLASS_NAME = 'GeminiDecisionModel'
const PROVIDER_NAME = 'gemini'
const API_KEY_ENVIRONMENT_VARIABLE = 'GEMINI_API_KEY'
const DEFAULT_MODEL_ID = 'gemini-decision-1'
// Gemini's confidence is the top answer's probability: 0.5-1 for Noul, 1/N-1 for Choice. 0.75 keeps Noul answers
// Uncertain between p = 0.25 and 0.75; Choice keeps 0.5 so a clear favorite (e.g. 0.7 of 4 options) still commits.
const DEFAULT_BOOLEAN_MIN_CONFIDENCE = 0.75
const DEFAULT_CHOICE_MIN_CONFIDENCE = 0.5
/** First `@google/genai` release with `client.decisions`. */
const MINIMUM_SDK_VERSION = '3.2.0'

/** Options for constructing a {@link GeminiDecisionModel}. */
export interface GeminiDecisionModelOptions {
  /** Gemini API key. Defaults to `GEMINI_API_KEY`. Cannot be combined with `client`. */
  readonly apiKey?: string
  /**
   * Pre-built Google GenAI client, for example one configured for Vertex AI or shared with other components.
   * Used as is. Cannot be combined with `apiKey` or `clientConfig`.
   */
  readonly client?: GoogleGenAI
  /** Configuration for the Google GenAI client the model builds. Cannot be combined with `client`. */
  readonly clientConfig?: Omit<GoogleGenAIOptions, 'apiKey'>
  /** Gemini decision model identifier. Defaults to `gemini-decision-1`. */
  readonly modelId?: string
  /**
   * Default minimum confidence, in `[0.0, 1.0]`, on Gemini's confidence scale. Defaults to `0.75` for boolean
   * questions and `0.5` for choice questions. A set value applies to both types, so a value such as `0.75` makes
   * most answers over many choices Uncertain.
   */
  readonly defaultMinConfidence?: number
}

/**
 * Decision model backed by the Gemini Decisions API, called through `@google/genai`.
 *
 * `@google/genai` 3.2.0 or later is an optional peer dependency, loaded on the first request. Install it with
 * `npm install @google/genai`. A failed load is not retried: install the package and construct a new model.
 *
 * String state is sent as the request input. Content block and message state is sent as JSON text,
 * because the API does not accept conversation history.
 *
 * Confidence is Gemini's own: the probability of the top answer, `max(p, 1 - p)` for boolean questions
 * (range `0.5`-`1`) and the top option's probability for choice questions. `metadata.confidence` reports it
 * and `minConfidence` is compared against it, so thresholds tuned for another provider need retuning.
 *
 * @example
 * ```typescript
 * import { GeminiDecisionModel } from '@strands-agents/sdk/decisions/gemini'
 *
 * const decisions = new GeminiDecisionModel()
 * const result = await decisions.ask('A customer needs a refund today.', {
 *   department: { question: 'Which team should handle this?', choices: ['billing', 'support'] },
 * })
 * ```
 */
export class GeminiDecisionModel extends DecisionModel {
  private readonly _modelId: string
  private readonly _booleanMinConfidence: number
  private readonly _choiceMinConfidence: number
  private readonly _providedClient: GoogleGenAI | undefined
  private readonly _clientOptions: GoogleGenAIOptions
  private _client: Promise<GoogleGenAI> | undefined

  /**
   * @param options - Client, model, and confidence configuration.
   * @throws Error if `client` is combined with `apiKey` or `clientConfig`, if the model builds its client in a
   * browser or without an API key, or if the confidence threshold is invalid.
   */
  constructor(options: GeminiDecisionModelOptions = {}) {
    super()
    if (options.client && (options.apiKey || options.clientConfig)) {
      throw new Error(
        'Cannot specify both client and apiKey/clientConfig. Configure them on the GoogleGenAI client instead.'
      )
    }
    this._providedClient = options.client
    this._clientOptions = options.client ? {} : { ...options.clientConfig, apiKey: resolveApiKey(options.apiKey) }
    this._modelId = options.modelId?.trim() || DEFAULT_MODEL_ID
    const defaultMinConfidence = resolveDefaultMinConfidence(options.defaultMinConfidence)
    this._booleanMinConfidence = defaultMinConfidence ?? DEFAULT_BOOLEAN_MIN_CONFIDENCE
    this._choiceMinConfidence = defaultMinConfidence ?? DEFAULT_CHOICE_MIN_CONFIDENCE
  }

  protected async _ask<const Q extends Record<string, Question>>(
    state: DecisionInput,
    questions: Q,
    options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    const { cancelSignal } = options
    const request = toGeminiRequest(state, questions, this._modelId)
    if (cancelSignal?.aborted) throw translateGeminiError(cancelSignal.reason)
    // Load the SDK and build the client before the timer starts, so `latencyMs` measures the request alone.
    const client = await this._getClient()

    const startedAt = globalThis.performance.now()
    let response: Decisions.CreateDecisionResponse
    try {
      response = await client.decisions.create(request, cancelSignal !== undefined ? { signal: cancelSignal } : {})
    } catch (error) {
      throw translateGeminiError(error)
    }
    const latencyMs = Math.round(globalThis.performance.now() - startedAt)

    const answers = parseAnswers(response, questions, (question) =>
      question.choices === 'boolean' ? this._booleanMinConfidence : this._choiceMinConfidence
    )
    const usage = parseUsage(response.usage)
    return {
      answers: mapValues(answers, ({ answer }) => answer) as { [K in keyof Q]: AnswerOf<Q[K]> },
      ...(usage !== undefined && { usage }),
      metadata: {
        latencyMs,
        providerName: PROVIDER_NAME,
        modelId: this._modelId,
        probabilities: mapValues(answers, ({ probabilities }) => probabilities),
        confidence: mapValues(answers, ({ confidence }) => confidence),
      },
    }
  }

  /** Loads the SDK and builds the client once; concurrent first calls share the result. */
  private _getClient(): Promise<GoogleGenAI> {
    this._client ??= this._loadClient()
    return this._client
  }

  private async _loadClient(): Promise<GoogleGenAI> {
    const client = this._providedClient ?? new (await loadGoogleGenAI()).GoogleGenAI(this._clientOptions)
    if ((client as Partial<Pick<GoogleGenAI, 'decisions'>>).decisions === undefined) {
      throw new Error(
        `${CLASS_NAME} requires '@google/genai' ${MINIMUM_SDK_VERSION} or later | ` +
          `upgrade it with: npm install '@google/genai@^${MINIMUM_SDK_VERSION}'`
      )
    }
    return client
  }
}

interface ParsedAnswer {
  answer: boolean | string | Uncertain
  probabilities: Readonly<Record<string, number>>
  confidence: number
}

function resolveApiKey(apiKey: string | undefined): string {
  if (typeof window !== 'undefined') {
    throw new Error(`${CLASS_NAME} cannot run in a browser because that would expose its API key`)
  }
  const resolved = apiKey?.trim() || globalThis.process?.env?.[API_KEY_ENVIRONMENT_VARIABLE]?.trim()
  if (!resolved) {
    throw new Error(`${CLASS_NAME} requires an API key: pass apiKey or set ${API_KEY_ENVIRONMENT_VARIABLE}`)
  }
  return resolved
}

function resolveDefaultMinConfidence(value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error(`${CLASS_NAME} defaultMinConfidence must be in [0.0, 1.0]`)
  }
  return value
}

async function loadGoogleGenAI(): Promise<typeof import('@google/genai')> {
  try {
    return await import('@google/genai')
  } catch (cause) {
    throw new Error(
      `${CLASS_NAME} requires the '@google/genai' package | install it with: npm install '@google/genai'`,
      { cause }
    )
  }
}

function toGeminiRequest(
  state: DecisionInput,
  questions: Record<string, Question>,
  modelId: string
): Decisions.CreateDecisionRequest {
  return {
    model: modelId,
    input: typeof state === 'string' ? state : JSON.stringify(toWireState(state)),
    questions: mapValues(questions, toGeminiQuestion),
  }
}

function toGeminiQuestion(question: Question): Decisions.Question {
  if (question.choices === 'boolean') return { type: 'noul', instructions: question.question }
  const criteria = Object.fromEntries(question.choices.map((choice) => [choice, '']))
  return { type: 'choice', instructions: question.question, criteria }
}

function toWireState(state: ContentBlock[] | Message[]): unknown {
  if (state.length === 0) return state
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

function parseAnswers<const Q extends Record<string, Question>>(
  response: Decisions.CreateDecisionResponse,
  questions: Q,
  defaultMinConfidence: (question: Question) => number
): Record<keyof Q, ParsedAnswer> {
  // A prompt blocked by Gemini's input policy comes back as a success with no answers.
  const feedback = response.prompt_feedback
  if (feedback?.block_reason !== undefined) {
    const detail = feedback.block_reason_message !== undefined ? `: ${feedback.block_reason_message}` : ''
    throw new ModelError(`gemini decision prompt was blocked (${feedback.block_reason})${detail}`)
  }
  return mapValues(questions, (question, id) => {
    const answer = response.answers?.[id]
    if (answer === undefined) throw new ModelError(`decision provider omitted answer for question id=<${id}>`)
    const parsed = parseAnswer(answer, question)
    const minConfidence = resolveMinConfidence(question, defaultMinConfidence(question))
    if (minConfidence !== undefined && parsed.confidence < minConfidence) return { ...parsed, answer: new Uncertain() }
    return parsed
  })
}

function parseAnswer(answer: Decisions.Answer, question: Question): ParsedAnswer {
  if (question.choices === 'boolean') {
    const { noul, confidence } = answer as Decisions.NoulAnswer
    return { answer: noul >= 0.5, probabilities: { true: noul, false: 1 - noul }, confidence }
  }
  // Gemini keys options by the labels the request sent, so the chosen option is the requested label.
  const { choice, probabilities, confidence } = answer as Decisions.ChoiceAnswer
  return { answer: choice, probabilities, confidence }
}

function resolveMinConfidence(question: Question, providerDefault: number): number | undefined {
  if (question.uncertainty === false) return undefined
  if (typeof question.uncertainty === 'object' && question.uncertainty.minConfidence !== undefined) {
    return question.uncertainty.minConfidence
  }
  return providerDefault
}

function parseUsage(
  usage: Decisions.CreateDecisionResponse['usage']
): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined {
  if (usage === undefined) return undefined
  // Gemini omits zero-valued counts.
  const inputTokens = usage.total_input_tokens ?? 0
  const outputTokens = usage.total_output_tokens ?? 0
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

/**
 * Maps a `@google/genai` error to an SDK model error with the vendor error as `cause`. The vendor's decision
 * error classes are not exported, so the mapping reads the HTTP `status` they carry.
 */
function translateGeminiError(error: unknown): Error {
  const message = `${PROVIDER_NAME} decision request failed: ${normalizeError(error).message}`
  const status = (error as { status?: unknown } | null | undefined)?.status
  if (status === 429 || status === 503 || status === 529) return new ModelThrottledError(message, { cause: error })
  if (status === 413) return new ContextWindowOverflowError(message, { cause: error })
  return new ModelError(message, { cause: error })
}

function mapValues<T extends object, R>(record: T, map: (value: T[keyof T], key: string) => R): { [K in keyof T]: R } {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value as T[keyof T], key)])) as {
    [K in keyof T]: R
  }
}
