import type { SageMakerRuntimeClient, SageMakerRuntimeClientConfig } from '@aws-sdk/client-sagemaker-runtime'

import { ContextWindowOverflowError, ModelError, ModelThrottledError, normalizeError } from '../errors.js'
import { Message, type ContentBlock, type ToolResultContent } from '../types/messages.js'
import { DecisionModel } from './decision-model.js'
import {
  Uncertain,
  type AnswerOf,
  type DecisionCallOptions,
  type DecisionInput,
  type DecisionResult,
  type Question,
} from './types.js'

const SAGEMAKER_PROVIDER_NAME = 'sagemaker'
const SAGEMAKER_DEFAULT_MIN_CONFIDENCE = 0.5
const MAX_CHOICE_COUNT = 255
const PROBABILITY_TOLERANCE = 1e-6
// System One servers such as strands-decider round each probability to 4 decimals,
// so a distribution over N choices may sum to 1 within N * 5e-5.
const PROBABILITY_ROUNDING_TOLERANCE = 5e-5

/** Options for constructing a {@link SageMakerDecisionModel}. */
export interface SageMakerDecisionModelOptions {
  /** Name of the SageMaker AI real-time endpoint that serves the System One model. */
  readonly endpointName: string
  /** AWS region of the endpoint. Takes precedence over `clientConfig.region`. Cannot be combined with `client`. */
  readonly region?: string
  /** Configuration for the SageMaker Runtime client. Cannot be combined with `client`. */
  readonly clientConfig?: SageMakerRuntimeClientConfig
  /**
   * Pre-built SageMaker Runtime client, for example one shared with other components or configured
   * with custom credentials, middleware, or an endpoint override. Used as is. Cannot be combined
   * with `region` or `clientConfig`.
   */
  readonly client?: SageMakerRuntimeClient
  /** Default minimum confidence. Defaults to `0.5`. */
  readonly defaultMinConfidence?: number
}

/**
 * Decision model backed by a System One model hosted on a SageMaker AI real-time endpoint,
 * such as a strands-decider model.
 *
 * Requests are signed with AWS Signature Version 4 using the standard AWS credential chain;
 * callers need `sagemaker:InvokeEndpoint` on the endpoint. `@aws-sdk/client-sagemaker-runtime`
 * is an optional peer dependency, loaded on the first request. Install it with
 * `npm install @aws-sdk/client-sagemaker-runtime`.
 *
 * @example
 * ```typescript
 * import { SageMakerDecisionModel } from '@strands-agents/sdk/decisions/sagemaker'
 *
 * const decisions = new SageMakerDecisionModel({ endpointName: 'my-decider-endpoint', region: 'us-east-1' })
 * const result = await decisions.ask('A customer needs a refund today.', {
 *   urgent: { question: 'Is this urgent?', choices: 'boolean' },
 * })
 * ```
 */
export class SageMakerDecisionModel extends DecisionModel {
  private readonly _endpointName: string
  private readonly _clientConfig: SageMakerRuntimeClientConfig
  private readonly _defaultMinConfidence: number
  private readonly _providedClient: SageMakerRuntimeClient | undefined
  private _runtime: Promise<SageMakerRuntime> | undefined

  /**
   * @param options - Endpoint, client, and confidence configuration.
   * @throws Error if the endpoint name or confidence threshold is invalid, or if `client` is
   * combined with `region` or `clientConfig`.
   */
  constructor(options: SageMakerDecisionModelOptions) {
    super()
    const endpointName = options.endpointName?.trim()
    if (!endpointName) {
      throw new Error('SageMakerDecisionModel requires an endpointName')
    }
    if (options.client && (options.region || options.clientConfig)) {
      throw new Error(
        'Cannot specify both client and region/clientConfig. Configure them on the SageMakerRuntimeClient instead.'
      )
    }
    this._endpointName = endpointName
    this._providedClient = options.client
    const userAgent = options.clientConfig?.customUserAgent
    const customUserAgent: [string, string?][] = [
      ...(typeof userAgent === 'string' ? [[userAgent] as [string]] : (userAgent ?? [])),
      ['strands-agents-ts-sdk'],
    ]
    this._clientConfig = {
      ...options.clientConfig,
      ...(options.region && { region: options.region }),
      customUserAgent,
    }
    this._defaultMinConfidence = resolveDefaultMinConfidence(
      options.defaultMinConfidence ?? SAGEMAKER_DEFAULT_MIN_CONFIDENCE,
      'SageMakerDecisionModel'
    )
  }

  protected async _ask<const Q extends Record<string, Question>>(
    state: DecisionInput,
    questions: Q,
    options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    // Load the SDK and build the client before the latency timer starts, so
    // `metadata.latencyMs` measures the request alone, not that one-time setup.
    const runtime = await this._getRuntime()
    const body = JSON.stringify({ state: toWireState(state), questions: toWireQuestions(questions) })

    const startedAt = globalThis.performance.now()
    const payload = await this._invoke(runtime, body, options.cancelSignal)

    const result = parseResult(payload, questions, this._defaultMinConfidence)
    return {
      answers: result.answers,
      ...(result.usage !== undefined && { usage: result.usage }),
      metadata: {
        latencyMs: Math.round(globalThis.performance.now() - startedAt),
        providerName: SAGEMAKER_PROVIDER_NAME,
        modelId: result.modelId,
        probabilities: result.probabilities,
        confidence: result.confidence,
      },
    }
  }

  private async _invoke(
    { client, InvokeEndpointCommand }: SageMakerRuntime,
    body: string,
    cancelSignal?: AbortSignal
  ): Promise<unknown> {
    let responseBody: Uint8Array | undefined
    try {
      const output = await client.send(
        new InvokeEndpointCommand({
          EndpointName: this._endpointName,
          ContentType: 'application/json',
          Accept: 'application/json',
          Body: new TextEncoder().encode(body),
        }),
        cancelSignal !== undefined ? { abortSignal: cancelSignal } : {}
      )
      responseBody = output.Body
    } catch (error) {
      throw translateSageMakerError(error)
    }

    const text = new TextDecoder().decode(responseBody)
    if (text.length === 0) return undefined
    try {
      return JSON.parse(text) as unknown
    } catch (error) {
      throw new ModelError('decision provider returned a non-JSON response', { cause: error })
    }
  }

  /** Loads the SDK module and resolves the client once; concurrent first calls share the result. */
  private _getRuntime(): Promise<SageMakerRuntime> {
    this._runtime ??= loadSageMakerRuntime().then(({ SageMakerRuntimeClient, InvokeEndpointCommand }) => ({
      client: this._providedClient ?? new SageMakerRuntimeClient(this._clientConfig),
      InvokeEndpointCommand,
    }))
    return this._runtime
  }
}

interface SageMakerRuntime {
  client: SageMakerRuntimeClient
  InvokeEndpointCommand: typeof import('@aws-sdk/client-sagemaker-runtime').InvokeEndpointCommand
}

async function loadSageMakerRuntime(): Promise<typeof import('@aws-sdk/client-sagemaker-runtime')> {
  try {
    return await import('@aws-sdk/client-sagemaker-runtime')
  } catch (cause) {
    throw new Error(
      "SageMakerDecisionModel requires the '@aws-sdk/client-sagemaker-runtime' package | " +
        "install it with: npm install '@aws-sdk/client-sagemaker-runtime'",
      { cause }
    )
  }
}

/**
 * Maps SageMaker Runtime errors to SDK model errors. A container's own HTTP error arrives as a
 * SageMaker `ModelError` that carries the container's status in `OriginalStatusCode`; any other
 * failure carries the HTTP status of the SageMaker response in `$metadata.httpStatusCode`.
 */
function translateSageMakerError(error: unknown): Error {
  const message = `${SAGEMAKER_PROVIDER_NAME} decision request failed: ${normalizeError(error).message}`
  const { name, OriginalStatusCode, OriginalMessage, $metadata } = (error ?? {}) as {
    name?: unknown
    OriginalStatusCode?: unknown
    OriginalMessage?: unknown
    $metadata?: { httpStatusCode?: unknown }
  }
  const status = Number(OriginalStatusCode ?? $metadata?.httpStatusCode)

  // Retryable SageMaker errors (InvokeEndpoint API reference and AWS common errors).
  if (name === 'ThrottlingException' || name === 'ModelNotReadyException' || name === 'ServiceUnavailable') {
    return new ModelThrottledError(message, { cause: error })
  }
  // Throttling by the container or a proxy, matching translateHttpError.
  if (status === 429 || status === 503 || status === 529) return new ModelThrottledError(message, { cause: error })
  if (status === 413) return new ContextWindowOverflowError(message)
  // Validation errors share strands-decider's 422, so only the message tells a context overflow apart.
  if (status === 422 && isContextOverflowMessage(OriginalMessage)) {
    return new ContextWindowOverflowError(message)
  }
  return new ModelError(message, { cause: error })
}

/**
 * Whether a container's 422 body reports a prompt longer than the model's context window.
 * strands-decider sends 422 `{"detail": "... exceeds the context window ..."}` when deployed with
 * `--strict-window`. Validation errors also use 422, but their `detail` is a list that echoes the
 * request, so only a string `detail` is matched.
 */
function isContextOverflowMessage(originalMessage: unknown): boolean {
  if (typeof originalMessage !== 'string') return false
  try {
    const { detail } = (JSON.parse(originalMessage) ?? {}) as { detail?: unknown }
    return typeof detail === 'string' && /context window/i.test(detail)
  } catch {
    return false
  }
}

function resolveDefaultMinConfidence(value: number, className: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${className} defaultMinConfidence must be in [0.0, 1.0]`)
  }
  return value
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
