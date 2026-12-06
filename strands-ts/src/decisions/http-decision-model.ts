import { doesIdentityRequireRefresh, isIdentityExpired, memoizeIdentityProvider } from '@smithy/core'
import { Sha256 } from '@smithy/core/checksum'
import { SignatureV4 } from '@smithy/signature-v4'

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

const CLASS_NAME = 'HttpDecisionModel'
const PROVIDER_NAME = 'http'
const DEFAULT_MIN_CONFIDENCE = 0.5
const DEFAULT_TIMEOUT_MS = 60_000
/** The largest delay `setTimeout` accepts; outside (0, MAX] the timer fires after 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const MAX_CHOICE_COUNT = 255
const PROBABILITY_TOLERANCE = 1e-6
// System One servers such as strands-decider round each probability to 4 decimals,
// so a distribution over N choices may sum to 1 within N * 5e-5.
const PROBABILITY_ROUNDING_TOLERANCE = 5e-5

/** AWS credentials used to sign a request. */
export interface SigV4Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  /** Present on temporary credentials, which {@link sigV4Auth} requires in a browser by default. */
  readonly sessionToken?: string
  /** When the credentials expire. A provider is called again shortly before this. */
  readonly expiration?: Date
}

/**
 * Authenticates one request: receives the request about to be sent and returns it with authentication added,
 * typically headers. It runs on every request, under the request's timeout and cancellation. A returned URL must
 * still be https unless its host is loopback or `allowInsecureHttp` is enabled.
 * Use {@link sigV4Auth} for AWS Signature Version 4.
 *
 * To read the body, read a `request.clone()`: a request whose body was read cannot be sent.
 * Native TypeError details from `auth` are omitted from request errors because they may contain credentials.
 */
export type HttpDecisionModelAuth = (request: Request) => Request | Promise<Request>

/** Options for {@link sigV4Auth}. */
export interface SigV4AuthOptions {
  /**
   * Service to sign for: `lambda` for a Lambda Function URL with `AWS_IAM` auth, `execute-api` for API
   * Gateway with IAM auth.
   */
  readonly service: string
  /** AWS region to sign for. Defaults to the `AWS_REGION` or `AWS_DEFAULT_REGION` environment variable. */
  readonly region?: string
  /**
   * Static credentials or a provider such as `fromCognitoIdentityPool()`. A provider's result is reused until
   * it nears its `expiration`, as in an AWS SDK client. In Node.js it defaults to the standard AWS credential
   * chain; elsewhere it is required. In a browser the credentials must be temporary unless
   * `dangerouslyAllowBrowser` is enabled.
   */
  readonly credentials?: SigV4Credentials | (() => Promise<SigV4Credentials>)
  /** Allow long-term credentials in a browser, where page code and users can access them. Defaults to `false`. */
  readonly dangerouslyAllowBrowser?: boolean
}

/** Options for constructing an {@link HttpDecisionModel}. */
export interface HttpDecisionModelOptions {
  /**
   * Full URL of the System One endpoint, such as `http://localhost:8000/v1/systemone`. The endpoint must not
   * redirect: a redirect fails the request.
   *
   * With `auth` or `headers`, the URL must be `https` unless the host is `localhost`, `127.0.0.1` or `[::1]`,
   * or `allowInsecureHttp` is enabled.
   */
  readonly endpoint: string
  /**
   * Authenticates each request, such as `sigV4Auth({ service: 'lambda' })`. Omit for a server that needs no
   * authentication, such as a local one or your own backend behind the page's session cookie.
   */
  readonly auth?: HttpDecisionModelAuth
  /**
   * Static request headers, such as `Authorization: Bearer <token>` or `x-api-key` for API Gateway. They are
   * treated as secrets: they need an `https` endpoint unless the host is loopback or `allowInsecureHttp` is
   * enabled. They are rejected in a browser, where every user of the page could read them; return a per-user
   * token from `auth` instead.
   */
  readonly headers?: Readonly<Record<string, string>>
  /** Allow credentials over unencrypted HTTP outside loopback. Defaults to `false`. */
  readonly allowInsecureHttp?: boolean
  /** Default minimum confidence. Defaults to `0.5`. */
  readonly defaultMinConfidence?: number
  /**
   * Aborts a request that takes longer than this many milliseconds, counting `auth` and the response body.
   * At most 2147483647. Defaults to `60000`, which is longer than API Gateway's 29 second limit.
   */
  readonly timeoutMs?: number
  /** Custom fetch implementation, primarily for transport configuration and tests. It receives a `Request`. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * Decision model backed by any server that speaks the System One wire format over HTTP, such as a
 * local `strands-decider` server, a Lambda Function URL, or an API Gateway route.
 *
 * Results report `http` as the provider name and the model the server names in its response.
 *
 * @example
 * ```typescript
 * import { HttpDecisionModel, sigV4Auth } from '@strands-agents/sdk/decisions/http'
 *
 * // A local server needs no authentication.
 * const local = new HttpDecisionModel({ endpoint: 'http://localhost:8000/v1/systemone' })
 *
 * // A Lambda Function URL with AWS_IAM auth, signed with the standard AWS credential chain.
 * const lambda = new HttpDecisionModel({
 *   endpoint: 'https://abc123.lambda-url.us-east-1.on.aws/v1/systemone',
 *   auth: sigV4Auth({ service: 'lambda', region: 'us-east-1' }),
 * })
 *
 * // An API Gateway route, with a token fetched per request.
 * const gateway = new HttpDecisionModel({
 *   endpoint: 'https://api.example.com/v1/systemone',
 *   auth: async (request) => {
 *     request.headers.set('authorization', `Bearer ${await getToken()}`)
 *     return request
 *   },
 * })
 * ```
 */
export class HttpDecisionModel extends DecisionModel {
  private readonly _endpoint: string
  private readonly _defaultMinConfidence: number
  private readonly _fetch: typeof globalThis.fetch
  private readonly _sendsCredentials: boolean

  /**
   * @param options - Endpoint, authentication, and request configuration.
   * @throws Error if the endpoint, authentication, headers, timeout, or confidence threshold is invalid, or if
   * `headers` is set in a browser.
   */
  constructor(options: HttpDecisionModelOptions) {
    super()
    const endpoint = parseEndpoint(options.endpoint)
    const headers = parseHeaders(options.headers)
    const { auth } = options
    if (auth !== undefined && typeof auth !== 'function') {
      throw new Error(`${CLASS_NAME} auth must be a function`)
    }
    const hasHeaders = Object.keys(headers).length > 0
    if (hasHeaders && inBrowser()) {
      throw new Error(
        `${CLASS_NAME} headers would be readable by every user of the page: return a per-user token from auth instead`
      )
    }
    this._sendsCredentials = auth !== undefined || hasHeaders
    const allowInsecureHttp = options.allowInsecureHttp === true
    if (this._sendsCredentials) requireHttps(endpoint, allowInsecureHttp)
    const baseFetch = options.fetch ?? globalThis.fetch
    if (typeof baseFetch !== 'function') throw new Error(`${CLASS_NAME} requires a fetch implementation`)

    this._endpoint = endpoint.href
    this._defaultMinConfidence = resolveDefaultMinConfidence(options.defaultMinConfidence ?? DEFAULT_MIN_CONFIDENCE)
    this._fetch = guardedFetch(
      baseFetch,
      headers,
      auth,
      parseTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      allowInsecureHttp
    )
  }

  protected async _ask<const Q extends Record<string, Question>>(
    state: DecisionInput,
    questions: Q,
    options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    const body = JSON.stringify({ state: toWireState(state), questions: toWireQuestions(questions) })

    const startedAt = globalThis.performance.now()
    const payload = await this._send(body, options.cancelSignal)

    const result = parseResult(payload, questions, this._defaultMinConfidence)
    return {
      answers: result.answers,
      ...(result.usage !== undefined && { usage: result.usage }),
      metadata: {
        latencyMs: Math.round(globalThis.performance.now() - startedAt),
        providerName: PROVIDER_NAME,
        modelId: result.modelId,
        probabilities: result.probabilities,
        confidence: result.confidence,
      },
    }
  }

  private async _send(body: string, cancelSignal?: AbortSignal): Promise<unknown> {
    let response: Response
    try {
      response = await this._fetch(this._endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        ...(cancelSignal !== undefined && { signal: cancelSignal }),
      })
    } catch (error) {
      throw new ModelError(`${PROVIDER_NAME} decision request failed: ${normalizeError(error).message}`, {
        cause: error,
      })
    }

    const payload = await readPayload(response)
    if (!response.ok) throw translateHttpError(response.status, payload, this._sendsCredentials)
    return payload
  }
}

/**
 * Returns an {@link HttpDecisionModelAuth} that signs each request with AWS Signature Version 4.
 * Query parameters named `__proto__` are unsupported by the signer and are rejected.
 *
 * @param options - What to sign for and with.
 * @throws Error if the service is empty, no region is given or set in the environment, or credentials are
 * omitted outside Node.js.
 */
export function sigV4Auth(options: SigV4AuthOptions): HttpDecisionModelAuth {
  const service = options.service?.trim()
  if (!service) throw new Error('sigV4Auth requires a service')
  const env = globalThis.process?.env
  const region = options.region?.trim() || env?.AWS_REGION || env?.AWS_DEFAULT_REGION
  if (!region) throw new Error('sigV4Auth requires a region: pass region or set AWS_REGION or AWS_DEFAULT_REGION')
  if (options.credentials === undefined) {
    throw new Error('sigV4Auth requires credentials outside Node.js, such as from fromCognitoIdentityPool()')
  }
  // Defined, because the provider passed in is.
  const credentials = memoizeIdentityProvider(options.credentials, isIdentityExpired, doesIdentityRequireRefresh)!
  const signer = new SignatureV4({
    service,
    region,
    sha256: Sha256,
    credentials:
      inBrowser() && options.dangerouslyAllowBrowser !== true
        ? (): Promise<SigV4Credentials> => requireTemporary(credentials())
        : credentials,
  })

  return async (request) => {
    const url = new URL(request.url)
    const signed = await signer.sign({
      method: request.method,
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      query: queryOf(url.searchParams),
      // The signed `host` carries a non-default port, as fetch's does.
      headers: { ...Object.fromEntries(request.headers), host: url.host },
      body: await request.clone().text(),
    })
    // fetch derives `host` itself.
    const { host: _host, ...headers } = signed.headers
    return new Request(request, { headers })
  }
}

/** Long-term access keys available to page code are readable by its users. */
async function requireTemporary(pending: Promise<SigV4Credentials>): Promise<SigV4Credentials> {
  const credentials = await pending
  if (!credentials.sessionToken) {
    throw new Error('sigV4Auth in a browser requires temporary credentials with a sessionToken')
  }
  return credentials
}

function queryOf(params: URLSearchParams): Record<string, string | string[]> {
  // Smithy's canonical query builder cannot serialize this plain-object key.
  if (params.has('__proto__')) throw new Error('sigV4Auth does not support a query parameter named __proto__')
  return Object.fromEntries(
    [...new Set(params.keys())].map((name) => {
      const values = params.getAll(name)
      return [name, values.length === 1 ? values[0]! : values] as const
    })
  )
}

function inBrowser(): boolean {
  return typeof window !== 'undefined'
}

function parseEndpoint(value: string): URL {
  let endpoint: URL
  try {
    endpoint = new URL(value)
  } catch {
    // Native URL errors can retain credentials in their input property.
    throw new Error(`${CLASS_NAME} endpoint must be a valid URL`)
  }
  // `localhost:8000/v1` parses with the scheme `localhost:`, and fetch would only fail on the first request.
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error(`${CLASS_NAME} endpoint must use http or https`)
  }
  // fetch echoes a URL's password in its own error message.
  if (endpoint.username !== '' || endpoint.password !== '') {
    throw new Error(`${CLASS_NAME} endpoint must not contain credentials: use auth instead`)
  }
  return endpoint
}

function parseHeaders(headers: HttpDecisionModelOptions['headers']): Record<string, string> {
  try {
    return Object.fromEntries(new Headers(headers))
  } catch {
    // `new Headers` quotes the offending value, which may be a secret.
    throw new Error(`${CLASS_NAME} headers must have valid names and printable values`)
  }
}

function parseTimeout(timeoutMs: number): number {
  if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new Error(`${CLASS_NAME} timeoutMs must be greater than 0 and at most ${MAX_TIMEOUT_MS}`)
  }
  return timeoutMs
}

/** A credential or secret header sent in clear text is readable on the network. */
function requireHttps(url: URL, allowInsecureHttp: boolean): void {
  if (allowInsecureHttp || url.protocol === 'https:' || LOOPBACK_HOSTS.includes(url.hostname)) return
  throw new Error(`${CLASS_NAME} auth and headers require an https endpoint unless the host is loopback`)
}

/**
 * Wraps `fetch` with the static headers, `auth`, the timeout and redirect handling, so the request code
 * stays unaware of them. The timeout covers `auth`, the request and the response body.
 */
function guardedFetch(
  baseFetch: typeof globalThis.fetch,
  headers: Record<string, string>,
  auth: HttpDecisionModelAuth | undefined,
  timeoutMs: number,
  allowInsecureHttp: boolean
): typeof globalThis.fetch {
  return async (input, init) => {
    const cancelSignal = init?.signal ?? undefined
    cancelSignal?.throwIfAborted()
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(
      () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      timeoutMs
    )
    const cancel = (): void => controller.abort(cancelSignal?.reason)
    cancelSignal?.addEventListener('abort', cancel, { once: true })
    try {
      // Redirects can forward custom secret headers and replay the request body to another host.
      const request = new Request(input, {
        ...init,
        headers: mergeHeaders(headers, init?.headers),
        redirect: 'manual',
        signal,
      })
      // `auth` can stall on a credential lookup, so it runs under the same timeout and cancel signal.
      const authenticated = auth ? await abortable(authenticate(request, auth), signal) : request
      if (auth) requireHttps(parseEndpoint(authenticated.url), allowInsecureHttp)
      const response = await baseFetch(authenticated, { redirect: 'manual', signal })
      await rejectRedirect(response)
      // Read the body here, under the timeout, so a slow or dropped body fails as a request error. A 204 or 205
      // cannot be rebuilt with a body, even an empty one.
      const text = await abortable(response.text(), signal)
      return new Response(text === '' ? null : text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } finally {
      clearTimeout(timer)
      cancelSignal?.removeEventListener('abort', cancel)
    }
  }
}

async function rejectRedirect(response: Response): Promise<void> {
  if (response.type !== 'opaqueredirect' && (response.status < 300 || response.status >= 400)) return
  await response.body?.cancel().catch(() => undefined)
  const statusDetail = response.type === 'opaqueredirect' ? '' : ` (HTTP ${response.status})`
  throw new Error(`redirected${statusDetail}: set the endpoint to the redirect target`)
}

/** Native Request and Headers TypeErrors can include credentials in their messages. */
function authenticate(request: Request, auth: HttpDecisionModelAuth): Promise<Request> {
  return Promise.resolve(request)
    .then(auth)
    .catch((error: unknown) => {
      if (error instanceof TypeError) throw new TypeError('authentication failed')
      throw error
    })
}

/** Merges header sets case-insensitively, later sets winning, so the transport's `Content-Type` replaces a static one. */
function mergeHeaders(...sets: (HeadersInit | undefined)[]): Headers {
  const merged = new Headers()
  for (const set of sets) new Headers(set).forEach((value, name) => merged.set(name, value))
  return merged
}

/** Settles like `promise`, or rejects with the signal's reason when it aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    if (signal.aborted) onAbort()
  })
}

function resolveDefaultMinConfidence(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${CLASS_NAME} defaultMinConfidence must be in [0.0, 1.0]`)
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

interface Usage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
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

/** Cause attached to errors for non-2xx responses, carrying the status and parsed body. */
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

function translateHttpError(status: number, body: unknown, sendsCredentials: boolean): Error {
  const detail = errorDetail(body)
  const message = `${PROVIDER_NAME} decision request failed with HTTP ${status}${detail ? `: ${detail}` : ''}`
  const cause = new SystemOneHttpError(status, body, message)
  if (status === 429 || status === 503 || status === 529) return new ModelThrottledError(message, { cause })
  if (status === 413) return new ContextWindowOverflowError(message, { cause })
  // The server's own message, such as a Lambda's "Forbidden", does not say what to check.
  if (sendsCredentials && (status === 401 || status === 403)) {
    return new ModelError(`${message} | check the credentials and endpoint permissions`, { cause })
  }
  return new ModelError(message, { cause })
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
  usage?: Usage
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

function parseUsage(value: unknown): Usage | undefined {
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
