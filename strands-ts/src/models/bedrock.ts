/**
 * AWS Bedrock model provider implementation.
 *
 * This module provides integration with AWS Bedrock's Converse API,
 * supporting streaming responses, tool use, and prompt caching.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html
 */

import {
  BedrockRuntimeClient,
  type BedrockRuntimeClientConfig,
  type CachePointBlock as BedrockCachePointBlock,
  type CacheTTL as BedrockSdkCacheTTL,
  type ContentBlock as BedrockContentBlock,
  type ToolResultContentBlock,
  type ContentBlockDeltaEvent as BedrockContentBlockDeltaEvent,
  type ContentBlockStartEvent as BedrockContentBlockStartEvent,
  ConverseCommand,
  type ConverseResponse,
  ConverseStreamCommand,
  type ConverseStreamResponse,
  CountTokensCommand,
  type CountTokensResponse,
  type ConverseStreamCommandInput,
  type OutputConfig,
  type ConverseStreamMetadataEvent as BedrockConverseStreamMetadataEvent,
  type ConverseStreamOutput,
  type InferenceConfiguration,
  type Message as BedrockMessage,
  type MessageStartEvent as BedrockMessageStartEvent,
  type MessageStopEvent as BedrockMessageStopEvent,
  type ReasoningContentBlock,
  type ReasoningContentBlockDelta,
  type Tool,
  type ToolConfiguration,
  type TokenUsage as BedrockTokenUsage,
  type ToolUseBlockDelta,
  type AudioSource as BedrockAudioSource,
  type ImageSource as BedrockImageSource,
  type VideoSource as BedrockVideoSource,
  type DocumentBlock as BedrockDocumentBlock,
  type DocumentSource as BedrockDocumentSource,
  type SystemContentBlock,
  AudioFormat,
  ImageFormat,
  VideoFormat,
  type BedrockRuntimeClientResolvedConfig,
  type CitationLocation as BedrockCitationLocation,
  type Citation as BedrockCitation,
  type CitationsContentBlock as BedrockCitationsContentBlock,
  type CitationsDelta as BedrockCitationsDelta,
  type GuardrailTraceAssessment,
} from '@aws-sdk/client-bedrock-runtime'
import { FetchHttpHandler, type FetchHttpHandlerOptions } from '@smithy/fetch-http-handler'
import {
  type BaseModelConfig,
  type CacheConfig,
  type CacheSection,
  type CacheTTL,
  type CountTokensOptions,
  limitCachePoints,
  MAX_CACHE_POINTS,
  Model,
  type StreamOptions,
  resolveCacheSections,
  resolveConfigMetadata,
  resolveMaxTokens,
  type ResolvedCacheSection,
} from '../models/model.js'
import { SERVER_SIDE_SUMMARY_OFF, ModelInfo, acceptsMimeType } from './model-info.js'
import { bedrockCacheModelInfo, bedrockLimitsCachePoints, bedrockTakesGptCachePoints } from './bedrock-cache.js'
import {
  THINKING_BINDING_BETA,
  isThinkingBindingError,
  recordStaleThinking,
  replayedThinkingKeys,
  thinkingWithDropBlock,
} from './thinking-binding.js'
import type { ContentBlock, Message, ReasoningBlock, StopReason, ToolUseBlock } from '../types/messages.js'
import type { AudioSource, ImageSource, VideoSource, DocumentBlock, DocumentSource } from '../types/media.js'
import type { CitationsDelta, ModelStreamEvent, ReasoningContentDelta, Usage } from '../models/streaming.js'
import type { Citation, CitationLocation, CitationsBlockData } from '../types/citations.js'
import type { JSONSchema, JSONValue } from '../types/json.js'
import {
  ContextWindowOverflowError,
  ModelError,
  ModelNetworkError,
  ModelThrottledError,
  ProviderTokenCountError,
  isFetchNetworkError,
  normalizeError,
} from '../errors.js'
import { ensureDefined } from '../types/validation.js'
import { logger } from '../logging/logger.js'
import { warnOnce } from '../logging/warn-once.js'
import { NOOP_TOOL_SPEC } from '../tools/noop-tool.js'
import { ensureStrictJsonSchema, findUnsupportedStrictKeywords, isRecord } from './strict-schema.js'
import {
  handleRejectedMechanism,
  structuredOutputMechanisms,
  toNativeOutputSchema,
  type StructuredOutputMechanism,
} from './native-output.js'
import { zodSchemaToJsonSchema } from '../tools/zod-utils.js'
import { STRUCTURED_OUTPUT_TOOL_NAME } from '../tools/structured-output-tool.js'
import type { z } from 'zod'
import { MODEL_DEFAULTS, defaultMaxTokensWarningMessage, defaultModelWarningMessage } from './defaults.js'

const DEFAULT_BEDROCK_REGION_SUPPORTS_FIP = false

/**
 * Default request timeout in milliseconds. The AWS SDK defaults to 0 (disabled), which lets
 * a stuck connection hang indefinitely — we pick 120s to bound that. Callers can override
 * via `BedrockModelOptions.requestTimeout`.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000

/**
 * Models Bedrock documents as supporting the status field in tool results. Deliberately an allow-list:
 * undocumented models may accept it (Llama 4) or reject it with a ValidationException (Writer).
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolResultBlock.html
 */
const MODELS_INCLUDE_STATUS = ['amazon.nova', 'anthropic.claude']

/**
 * Models that hallucinate when a tool result contains `json` content blocks; their JSON is sent as text instead.
 * @see https://github.com/strands-agents/harness-sdk/issues/1095
 */
const MODELS_CONVERT_JSON_TO_TEXT = ['amazon.nova']

/**
 * Models that reject any reasoning text block replayed in history
 * ("User messages cannot contain reasoning content").
 */
const MODELS_REJECT_REASONING_TEXT = [
  'amazon.nova-lite',
  'amazon.nova-pro',
  'google.gemma',
  'meta.llama',
  'mistral.devstral',
  'mistral.ministral',
  'mistral.mistral-large',
  'nvidia.nemotron-nano-9b',
  'nvidia.nemotron-super',
  'openai.gpt-5',
  'openai.gpt-6',
  'openai.gpt-daybreak',
  'qwen.qwen3-235b',
  'qwen.qwen3-coder',
  'writer.palmyra',
  'xai.grok',
]

/**
 * Error message substrings that indicate a Bedrock context-window overflow.
 *
 * Used by {@link BedrockModel} and {@link isBedrockContextWindowOverflow} to detect when an input
 * exceeds the model's context or media limits and surface {@link ContextWindowOverflowError}.
 */
export const BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES: readonly string[] = Object.freeze([
  'Input is too long for requested model',
  'input length and `max_tokens` exceed context limit',
  'too many total text bytes',
  'prompt is too long',
  "This model's maximum context length is",
  'Input Tokens Exceeded',
  'Too much media',
  'too many images and documents',
  'image inputs but this model supports at most',
])

/**
 * Checks whether an error or error message indicates a Bedrock context-window overflow.
 *
 * Matches string inputs and objects carrying a string `message` property against
 * {@link BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES} using the same substring check
 * {@link BedrockModel} uses to raise {@link ContextWindowOverflowError}.
 *
 * @param error - An error message string, `Error` instance, or object with a string `message`
 * @returns True when the message contains a known Bedrock context-window overflow phrase
 */
export function isBedrockContextWindowOverflow(error: unknown): boolean {
  const message = extractErrorMessage(error)
  return message !== undefined && BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES.some((phrase) => message.includes(phrase))
}

/**
 * Bedrock reports an output content-filter block mid-stream as a validationException carrying this substring.
 */
const BEDROCK_CONTENT_FILTER_STREAM_ERROR_MESSAGE = 'Output blocked by content filtering policy'

/**
 * AWS SDK error names that indicate Bedrock throttling.
 */
const BEDROCK_THROTTLING_ERROR_NAMES = new Set([
  'ThrottlingException',
  'throttlingException',
  'TooManyRequestsException',
])

/**
 * Error names that indicate a transport-level timeout or network failure.
 */
const BEDROCK_NETWORK_ERROR_NAMES = new Set(['TimeoutError', 'NetworkingError', 'FetchError'])

/**
 * Node.js and transport error codes that indicate a network connection failure.
 * In Node the Bedrock Runtime client sends requests over HTTP/2 (`NodeHttp2Handler`),
 * so a reset stream or dropped session surfaces as an `ERR_HTTP2_*` code, not `ECONNRESET`.
 */
const BEDROCK_NETWORK_ERROR_CODES = new Set([
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_GOAWAY_SESSION',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

/**
 * Cache of model IDs for which CountTokens API calls should be skipped.
 * Prevents repeated failing API calls that will never succeed for the lifetime of the process.
 */
const SKIP_COUNT_TOKENS_MODELS = new Set<string>()

/**
 * The regions Converse refused cache points in, by OpenAI GPT model ID. Requests to a model in one of its regions go
 * without cache points for the lifetime of the process.
 */
const CACHE_POINTS_REFUSED = new Map<string, Set<string>>()

/** The `AccessDeniedException` message Converse refuses every cache point for a model with. */
const CACHE_POINTS_REFUSED_MESSAGE = 'did not allow prompt caching'

/**
 * Mapping of Bedrock stop reasons to SDK stop reasons.
 */
const STOP_REASON_MAP = {
  end_turn: 'endTurn',
  tool_use: 'toolUse',
  max_tokens: 'maxTokens',
  stop_sequence: 'stopSequence',
  content_filtered: 'contentFiltered',
  guardrail_intervened: 'guardrailIntervened',
} as const

/**
 * Tool use blocks seen in one ConverseStream response. Bedrock sometimes reports end_turn for a
 * response that contains tool use, so the stop reason is corrected from the streamed content.
 * Only a closed block counts: an unclosed one yields no tool use block to execute.
 */
interface StreamedToolUseState {
  /** Whether a tool use block has started and not yet stopped. */
  open: boolean
  /** Whether any tool use block has stopped. */
  completed: boolean
}

/**
 * Default message for redacted input.
 */
const DEFAULT_REDACT_INPUT_MESSAGE = '[User input redacted.]'

/**
 * Default message for redacted output.
 */
const DEFAULT_REDACT_OUTPUT_MESSAGE = '[Assistant output redacted.]'

/**
 * TTL durations accepted by Bedrock for prompt-cache checkpoints.
 *
 * Bedrock accepts `'5m'` (default) and `'1h'`, and validates the value server-side, rejecting
 * unsupported values with `ValidationException`.
 *
 * Bedrock also requires checkpoint TTLs to be **non-increasing** across
 * `toolConfig` → system → messages. See {@link CacheConfig.ttl} for how the cache sections
 * are kept in that order.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_CachePointBlock.html
 */
export type BedrockCacheTTL = CacheTTL

/**
 * Prompt-caching configuration for the Bedrock provider.
 */
export type BedrockCacheConfig = CacheConfig

/**
 * Redaction configuration for Bedrock guardrails.
 * Controls whether and how blocked content is replaced.
 */
export interface BedrockGuardrailRedactionConfig {
  /** Redact input when blocked. @defaultValue true */
  input?: boolean

  /** Replacement message for redacted input. @defaultValue '[User input redacted.]' */
  inputMessage?: string

  /** Redact output when blocked. @defaultValue false */
  output?: boolean

  /** Replacement message for redacted output. @defaultValue '[Assistant output redacted.]' */
  outputMessage?: string
}

/**
 * Configuration for Bedrock guardrails.
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html
 */
export interface BedrockGuardrailConfig {
  /** Guardrail identifier */
  guardrailIdentifier: string

  /** Guardrail version (e.g., "1", "DRAFT") */
  guardrailVersion: string

  /** Trace mode for evaluation. @defaultValue 'enabled' */
  trace?: 'enabled' | 'disabled' | 'enabled_full'

  /** Stream processing mode */
  streamProcessingMode?: 'sync' | 'async'

  /** Redaction behavior when content is blocked */
  redaction?: BedrockGuardrailRedactionConfig

  /**
   * Only evaluate the latest user message with guardrails.
   * When true, wraps the latest user message's text/image content in guardContent blocks.
   * This can improve performance and reduce costs in multi-turn conversations.
   *
   * @remarks
   * The implementation finds the last user message containing text or image content
   * (not just the last message), ensuring correct behavior during tool execution cycles
   * where toolResult messages may follow the user's actual input.
   *
   * @defaultValue false
   */
  guardLatestUserMessage?: boolean
}

/**
 * Converts a snake_case string to camelCase.
 * Used for mapping unknown stop reasons from Bedrock to SDK format.
 *
 * @param str - Snake case string
 * @returns Camel case string
 */
function snakeToCamel(str: string): string {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
}

/**
 * Drops blank or whitespace-only object keys at any depth, which Bedrock Converse rejects
 * in toolUse input and tool-result json.
 *
 * @param value - JSON value to clean
 * @returns A copy of the value without blank keys
 */
function stripBlankJsonKeys(value: JSONValue): JSONValue {
  if (Array.isArray(value)) {
    return value.map(stripBlankJsonKeys)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key.trim() !== '')
        .map(([key, child]) => [key, stripBlankJsonKeys(child)])
    )
  }
  return value
}

/**
 * Drops cache point blocks over the request's limit, the earliest first. Each point is a block of its own, so a
 * dropped point removes its block. The lists are replaced, never changed.
 *
 * @param request - The formatted request, modified in place.
 * @param defaultToolsPoint - Whether the tools cache point is one the caller never configured.
 */
function limitBedrockCachePoints(request: ConverseStreamCommandInput, defaultToolsPoint: boolean): void {
  type Block = Tool | SystemContentBlock | BedrockContentBlock
  const tools = request.toolConfig?.tools ?? []
  const system = request.system ?? []
  const messages = request.messages ?? []
  const limited = limitCachePoints<Block>(
    [tools, system, ...messages.map((message) => message.content ?? [])],
    2,
    (block) => 'cachePoint' in block && block.cachePoint !== undefined,
    (block) => (block as { cachePoint: BedrockCachePointBlock }).cachePoint.ttl,
    () => undefined,
    defaultToolsPoint
  )
  if (!limited) return
  if (request.toolConfig?.tools) request.toolConfig = { ...request.toolConfig, tools: limited[0] as Tool[] }
  if (request.system) request.system = limited[1] as SystemContentBlock[]
  request.messages = messages.map((message, index) => ({
    ...message,
    content: limited[index + 2] as BedrockContentBlock[],
  }))
}

/**
 * Configuration interface for AWS Bedrock model provider.
 *
 * Extends BaseModelConfig with Bedrock-specific configuration options
 * for model parameters, caching, and additional request/response fields.
 *
 * @example
 * ```typescript
 * const config: BedrockModelConfig = {
 *   modelId: 'global.anthropic.claude-sonnet-4-6',
 *   maxTokens: 1024,
 *   temperature: 0.7,
 *   cacheConfig: { strategy: 'auto' }
 * }
 * ```
 */
export interface BedrockModelConfig extends BaseModelConfig {
  /**
   * Maximum number of tokens to generate in the response.
   *
   * @defaultValue the model's `maxOutputTokens` from the model info when known; otherwise `maxTokens` is not
   * sent and Bedrock's per-model default applies.
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InferenceConfiguration.html
   */
  maxTokens?: number

  /**
   * Controls randomness in generation.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InferenceConfiguration.html
   */
  temperature?: number

  /**
   * Controls diversity via nucleus sampling.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InferenceConfiguration.html
   */
  topP?: number

  /**
   * Array of sequences that will stop generation when encountered.
   */
  stopSequences?: string[]

  /**
   * Configuration for prompt caching.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
   */
  cacheConfig?: BedrockCacheConfig

  /**
   * Additional fields to include in the Bedrock request.
   */
  additionalRequestFields?: JSONValue

  /**
   * Additional response field paths to extract from the Bedrock response.
   */
  additionalResponseFieldPaths?: string[]

  /**
   * Additional arguments to pass through to the Bedrock Converse API. Spread over the built request; an
   * `inferenceConfig` here is merged per key over the one built from the typed options, so the caller's keys win.
   * @see https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/bedrock-runtime/command/ConverseStreamCommand/
   */
  additionalArgs?: JSONValue

  /**
   * Whether or not to stream responses from the model.
   *
   * This will use the ConverseStream API instead of the Converse API.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html
   */
  stream?: boolean

  /**
   * Flag to include status field in tool results.
   * - `true`: Always include status field
   * - `false`: Never include status field
   * - `'auto'`: Automatically determine based on model ID (default)
   */
  includeToolResultStatus?: 'auto' | boolean

  /**
   * Guardrail configuration for content filtering and safety controls.
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html
   */
  guardrailConfig?: BedrockGuardrailConfig

  /**
   * Key-value metadata to attach to the request for cost tracking and attribution.
   *
   * Appears in model invocation logs when invocation logging is enabled.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/cost-mgmt-request-metadata.html
   */
  requestMetadata?: Record<string, string>

  /**
   * Whether to use the native Bedrock CountTokens API.
   *
   * When `true`, `countTokens()` calls the Bedrock CountTokens API for
   * accurate counts. When `false` or not set (default), skips the API call and uses
   * the character-based heuristic estimator.
   *
   * @defaultValue false
   */
  useNativeTokenCount?: boolean

  /**
   * Constrain the model to emit tool names and inputs that conform to each tool's schema.
   *
   * When `true`, every tool is sent with `strict: true` and a copy of its `inputSchema` with
   * `additionalProperties: false` added to each object type, so a free-form `{ type: 'object' }`
   * parameter becomes one the model can only fill with `{}`. Numeric, length and array size bounds
   * (`minimum`/`maximum`, `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `minLength`/
   * `maxLength`, `maxItems`, `minItems` above 1) are moved into the field's description in that
   * copy. A tool with a zod schema still enforces them when it validates its input. A tool defined
   * with a JSON schema, including an MCP tool, gets no input validation from the SDK, so for it the
   * bounds become a hint to the model. Bedrock rejects other features outside its strict subset
   * (tuples via `prefixItems`, recursive or external `$ref`, `additionalProperties` other than
   * `false`) with a 400 at request time, and compiles each new schema on first use, which can take
   * minutes.
   * Incompatible with citations for Anthropic models. Turns deferred tool loading off, so `Offload.defer` and the
   * `deferredToolLoading` preset send every full spec: strict mode needs each tool's full input schema. A `modelInfo`
   * override of `deferredToolLoading` still wins.
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html
   * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolSpecification.html
   *
   * @defaultValue false
   */
  strictTools?: boolean
}

/**
 * Client contract for sending Bedrock Converse and token-counting commands.
 *
 * Satisfied by `BedrockRuntimeClient` from `@aws-sdk/client-bedrock-runtime` as well as custom
 * gateway or proxy transports that accept Converse request inputs.
 */
export interface BedrockClient {
  /**
   * Sends a Bedrock command and resolves with its response payload.
   *
   * @param command - The Converse, ConverseStream, or CountTokens command to execute
   * @param options - Per-request transport options
   * @returns The command's response payload
   */
  send(
    command: ConverseStreamCommand | ConverseCommand | CountTokensCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ConverseStreamResponse | Partial<ConverseResponse> | Partial<CountTokensResponse>>
}

/**
 * Options for creating a BedrockModel instance.
 */
export interface BedrockModelOptions extends BedrockModelConfig {
  /**
   * AWS region to use for the Bedrock service.
   */
  region?: string

  /**
   * Pre-built client for sending Bedrock commands; cannot be combined with `region`, `clientConfig`, `requestTimeout`, or `apiKey`.
   */
  client?: BedrockClient

  /**
   * Configuration for the Bedrock Runtime client.
   */
  clientConfig?: BedrockRuntimeClientConfig

  /**
   * Milliseconds of stream inactivity before a Bedrock request is aborted.
   *
   * Applies to the default request handler and takes precedence over
   * `clientConfig.requestHandler.requestTimeout`. Ignored when `clientConfig.requestHandler`
   * is a constructed handler instance, whose own timeouts apply.
   *
   * @defaultValue 120000
   */
  requestTimeout?: number

  /**
   * Amazon Bedrock API key for bearer token authentication.
   * When provided, requests use the API key instead of SigV4 signing.
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html
   */
  apiKey?: string
}

/**
 * Steps a cache point index back over the adjacent run of non-PDF documents directly ahead of it. Claude on Bedrock
 * only rejects a cache point *directly* preceded by a non-PDF document; moving further would evict durable content -
 * usually the document itself, the expensive part - from the cached prefix for no reason.
 *
 * @param content - Content blocks of the message
 * @param idx - Index of the cache point
 * @returns The index the cache point may legally sit at
 */
function stepBackOverDocuments(content: BedrockContentBlock[], idx: number): number {
  let targetIdx = idx
  while (targetIdx > 0) {
    const previous = content[targetIdx - 1]
    if (!previous || !('document' in previous) || previous.document?.format === 'pdf') {
      return targetIdx
    }
    targetIdx--
  }
  return targetIdx
}

/**
 * Steps a cache point index back to directly after the nearest text block ahead of it, for a model that takes a
 * cache point only directly after text.
 *
 * @param content - Content blocks of the message
 * @param idx - Index of the cache point
 * @returns The index the cache point may legally sit at, or 0 when no text block precedes it
 */
function stepBackToText(content: BedrockContentBlock[], idx: number): number {
  for (let targetIdx = idx; targetIdx > 0; targetIdx--) {
    const previous = content[targetIdx - 1]
    if (previous && 'text' in previous) return targetIdx
  }
  return 0
}

/** With one point on the system prompt, that is the four Converse accepts. */
const NOVA_CONVERSATION_CACHE_POINTS = 3

/**
 * Where the Nova conversation cache points go, newest first: directly after the last text block of each of the last
 * `count` user messages that have one, ahead of the final message's per-call blocks. Nova takes a cache point only
 * directly after text and reads an entry only at a position an earlier call marked too, so the points on earlier
 * turns are what let a new turn read. More than one of them helps on a cross-region inference profile, where a call
 * only finds entries written in the region that serves it. In a tool loop, whose user messages hold tool results,
 * the points stay where they are.
 *
 * @param messages - Formatted messages
 * @param lastUserIdx - Index of the last user message
 * @param dynamicTrailingBlocks - Per-call blocks at the end of the last user message, kept out of the prefix
 * @param count - The most positions to return
 * @returns The message and block index to insert each point at, empty when no user message has text
 */
function novaCachePointPositions(
  messages: BedrockMessage[],
  lastUserIdx: number,
  dynamicTrailingBlocks: number,
  count: number
): { msgIdx: number; blockIdx: number }[] {
  const positions: { msgIdx: number; blockIdx: number }[] = []
  for (let msgIdx = lastUserIdx; msgIdx >= 0 && positions.length < count; msgIdx--) {
    const message = messages[msgIdx]
    if (message?.role !== 'user') continue
    const content = message.content ?? []
    const end = msgIdx === lastUserIdx ? Math.max(0, content.length - dynamicTrailingBlocks) : content.length
    const blockIdx = stepBackToText(content, end)
    if (blockIdx > 0) positions.push({ msgIdx, blockIdx })
  }
  return positions
}

/**
 * AWS Bedrock model provider implementation.
 *
 * Implements the Model interface for AWS Bedrock using the Converse Stream API.
 * Supports streaming responses, tool use, prompt caching, and comprehensive error handling.
 * JSON and XML document attachments are sent with the Bedrock `txt` format.
 *
 * @example
 * ```typescript
 * const provider = new BedrockModel({
 *   modelConfig: {
 *     modelId: 'global.anthropic.claude-sonnet-4-6',
 *     maxTokens: 1024,
 *     temperature: 0.7
 *   },
 *   clientConfig: {
 *     region: 'us-west-2'
 *   }
 * })
 *
 * const messages: Message[] = [
 *   { type: 'message', role: 'user', content: [{ type: 'textBlock', text: 'Hello!' }] }
 * ]
 *
 * for await (const event of provider.stream(messages)) {
 *   if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'textDelta') {
 *     process.stdout.write(event.delta.text)
 *   }
 * }
 * ```
 */
export class BedrockModel extends Model<BedrockModelConfig> {
  private _config: BedrockModelConfig
  private _client: BedrockClient
  private _staleThinking = new Set<string>()
  /** The client's region, resolved before each request once Converse has refused cache points for this model ID. */
  private _region: string | undefined

  /**
   * Clears the cache of model IDs for which CountTokens is skipped.
   * After calling this, the next countTokens invocation will attempt the API again.
   *
   * @internal
   */
  static clearCountTokensCache(): void {
    SKIP_COUNT_TOKENS_MODELS.clear()
  }

  /**
   * Creates a new BedrockModel instance.
   *
   * @param options - Optional configuration for model and client
   * @throws \{Error\} When `client` is combined with `region`, `clientConfig`, `requestTimeout`, or `apiKey`, or when `cacheConfig` puts a longer TTL after a shorter one
   *
   * @example
   * ```typescript
   * // Minimal configuration with defaults
   * const provider = new BedrockModel({
   *   region: 'us-west-2'
   * })
   *
   * // With model configuration
   * const provider = new BedrockModel({
   *   region: 'us-west-2',
   *   modelId: 'global.anthropic.claude-sonnet-4-6',
   *   maxTokens: 2048,
   *   temperature: 0.8,
   *   cacheConfig: { strategy: 'auto' }
   * })
   *
   * // With client configuration
   * const provider = new BedrockModel({
   *   region: 'us-east-1',
   *   clientConfig: {
   *     credentials: myCredentials
   *   }
   * })
   *
   * // With a pre-built client
   * const provider = new BedrockModel({
   *   modelId: 'global.anthropic.claude-sonnet-4-6',
   *   client: myConverseClient
   * })
   * ```
   */
  constructor(options?: BedrockModelOptions) {
    super()

    const { region, client, clientConfig, apiKey, requestTimeout, ...modelConfig } = options ?? {}
    validateBedrockClientOptions({ region, client, clientConfig, apiKey, requestTimeout })

    // Initialize model config with default model ID if not provided
    this._config = {
      modelId: MODEL_DEFAULTS.bedrock.modelId,
      ...modelConfig,
    }
    if (modelConfig.cacheConfig) resolveCacheSections(modelConfig.cacheConfig)

    if (modelConfig.modelId === undefined) {
      warnOnce(logger, defaultModelWarningMessage(MODEL_DEFAULTS.bedrock.modelId))
    }

    // Warn only when the value comes from the shared model info, not when the user pinned it through `modelInfo`.
    const maxTokens = this.getConfig().maxTokens
    if (
      modelConfig.maxTokens === undefined &&
      modelConfig.modelInfo?.limits?.maxOutputTokens === undefined &&
      maxTokens !== undefined
    ) {
      warnOnce(logger, defaultMaxTokensWarningMessage(maxTokens))
    }

    this._client = client ?? createBedrockRuntimeClient({ region, clientConfig, apiKey, requestTimeout })
  }

  /**
   * Turns `serverSideSummary` off, reports how Converse caches the model where that differs from the shared model
   * info, and turns deferred tool loading off under `strictTools`; a `modelInfo` override still wins over all three.
   * Strict mode needs each tool's full input schema, so it can't take a deferred tool as a stub.
   */
  override get modelInfo(): ModelInfo {
    // Claude-signed reasoning is taken back on a Claude model ID, and on one that names no vendor (an application
    // inference profile ARN); reasoning produced through the latter is not tagged, so it is not kept from other vendors.
    const namesNoVendor = !(this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId).split('/').pop()!.includes('.')
    const reasoning = this._namesAnthropic() || namesNoVendor ? { reasoningProvider: 'anthropic' } : {}
    const info = super.modelInfo
    const acceptedMimeTypes = info.capabilities?.acceptedMimeTypes
    // The agent checks the input MIME type before the document is formatted for Converse.
    const acceptedMimeTypesWithTextAliases =
      acceptedMimeTypes && acceptsMimeType(info, 'text/plain')
        ? [...new Set([...acceptedMimeTypes, 'application/json', 'application/xml'])]
        : undefined
    return ModelInfo.merge(
      info,
      SERVER_SIDE_SUMMARY_OFF,
      this._takesGptCachePoints(info) ? undefined : bedrockCacheModelInfo(this.modelId ?? ''),
      { capabilities: { ...reasoning, acceptedMimeTypes: acceptedMimeTypesWithTextAliases } },
      this._config.strictTools === true ? { capabilities: { deferredToolLoading: 'unsupported' } } : undefined,
      this._config.modelInfo
    )
  }

  /**
   * Returns the cache strategy for this model based on its model ID.
   * Returns the appropriate cache strategy name, or null if automatic caching is not supported.
   *
   * @returns Cache strategy name or null
   */
  private _getCacheStrategy(): 'anthropic' | null {
    const promptCaching = this.modelInfo.capabilities?.promptCaching
    if (promptCaching === undefined) {
      // Unlisted ids (a Claude release newer than the data, a prompt-router or custom-model ARN)
      // keep the historical name test so caching does not turn off until the data catches up.
      const modelId = (this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId).toLowerCase()
      return modelId.includes('claude') || modelId.includes('anthropic') ? 'anthropic' : null
    }
    return promptCaching === 'cachePoints' ? 'anthropic' : null
  }

  /**
   * Determines if caching should be enabled.
   * Returns true when:
   * - strategy is 'anthropic' (explicit enable)
   * - strategy is 'auto' (the default) and the model supports caching (auto-detect)
   *
   * @returns True if caching should be enabled.
   */
  private _shouldEnableCaching(): boolean {
    const cacheConfig = this._config.cacheConfig
    if (!cacheConfig) {
      return false
    }

    let strategy = cacheConfig.strategy ?? 'auto'

    if (strategy === 'auto') {
      const detectedStrategy = this._getCacheStrategy()
      // A model the provider caches implicitly needs no cache points, so it gets no warning.
      if (!detectedStrategy && this.modelInfo.capabilities?.promptCaching === 'auto') {
        return false
      }
      if (!detectedStrategy) {
        warnOnce(
          logger,
          `model_id=<${this._config.modelId}> | cache_config is enabled but this model does not support automatic caching`
        )
        return false
      }
      strategy = detectedStrategy
    }

    return strategy === 'anthropic'
  }

  /**
   * Whether Converse limits where this model takes cache points (no tools cache point, no TTL, only directly after
   * text).
   *
   * @returns True for a Nova or OpenAI GPT model that takes cache points
   */
  private _limitsCachePoints(): boolean {
    return (
      bedrockLimitsCachePoints(this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId) ||
      this._takesGptCachePoints(super.modelInfo)
    )
  }

  /**
   * Whether this is an OpenAI GPT model that takes cache points, unless Converse has refused them for it in the
   * client's region.
   *
   * The region is resolved before each request once the model ID has a refusal, so a read before this instance's first
   * such request does not see a refusal in its region.
   *
   * @param info - The model info before the Converse caching override
   * @returns True when cache points are placed for an OpenAI GPT model
   */
  private _takesGptCachePoints(info: ModelInfo): boolean {
    return bedrockTakesGptCachePoints(this.modelId ?? '', info) && !this._cachePointsRefused()
  }

  /**
   * Whether Converse has refused cache points for this model ID in the client's last resolved region.
   *
   * @returns True once a refusal is recorded for the model ID and region
   */
  private _cachePointsRefused(): boolean {
    const regions = CACHE_POINTS_REFUSED.get(this.modelId ?? '')
    return this._region !== undefined && regions?.has(this._region) === true
  }

  /**
   * Resolves a cache section against the whole `cacheConfig`, dropping the TTL with a one-time warning when the
   * model rejects one.
   *
   * @param section - The section to resolve
   * @returns The resolved section
   */
  private _cacheSection(section: CacheSection): ResolvedCacheSection {
    const resolved = resolveCacheSections(this._config.cacheConfig ?? {})[section]
    if (!resolved.ttl || !this._limitsCachePoints()) {
      return resolved
    }
    warnOnce(
      logger,
      `model_id=<${this._config.modelId}> | ttl is not supported by this model, using the default cache duration`
    )
    return { enabled: resolved.enabled }
  }

  /**
   * Resolves the tools cache section, disabled when caching is off or the model rejects a tools cache point.
   *
   * @returns The resolved section
   */
  private _toolsCacheSection(): ResolvedCacheSection {
    if (!this._shouldEnableCaching()) {
      return { enabled: false }
    }
    const toolsTTL = this._config.cacheConfig?.toolsTTL
    if (this._limitsCachePoints()) {
      if (toolsTTL !== undefined && toolsTTL !== false) {
        warnOnce(
          logger,
          `model_id=<${this._config.modelId}>, toolsTTL=<${toolsTTL}> | this model accepts no tool-level cache point, tool definitions are cached only as part of the system prompt prefix`
        )
      }
      return { enabled: false }
    }
    return this._cacheSection('toolsTTL')
  }

  /**
   * Removes caller-placed TTLs from system cache points when the model rejects any TTL, warning once.
   *
   * @param system - The formatted system blocks (modified in place)
   */
  private _dropUnsupportedSystemTTLs(system: SystemContentBlock[]): void {
    if (!this._limitsCachePoints()) {
      return
    }
    for (const block of system) {
      if (!('cachePoint' in block) || !block.cachePoint?.ttl) continue
      delete block.cachePoint.ttl
      warnOnce(
        logger,
        `model_id=<${this._config.modelId}> | ttl is not supported by this model, using the default cache duration`
      )
    }
  }

  /**
   * Whether to auto-inject a cache point at the end of the system prompt.
   *
   * @param system - The system content blocks that will be sent to Bedrock.
   * @returns True if a cache point should be appended.
   */
  private _shouldCacheSystem(system: SystemContentBlock[] | undefined): system is SystemContentBlock[] {
    if (!this._shouldEnableCaching()) {
      return false
    }
    if (this._config.cacheConfig?.systemPromptTTL === false) {
      return false
    }
    if (!system || system.length === 0) {
      return false
    }
    return !system.some((block) => 'cachePoint' in block)
  }

  /**
   * Fills the resolved system-section TTL into a system cache point that carries none of its own,
   * whether auto-injected or caller-placed.
   *
   * @param request - The formatted request, with `system` and `toolConfig` already populated.
   */
  private _applySystemCacheTTL(request: ConverseStreamCommandInput): void {
    const system = request.system
    if (!system || !this._shouldEnableCaching()) {
      return
    }
    this._dropUnsupportedSystemTTLs(system)
    const ttl = this._cacheSection('systemPromptTTL').ttl

    for (const block of system) {
      if ('cachePoint' in block && block.cachePoint && !block.cachePoint.ttl) {
        delete block.cachePoint.ttl
        if (ttl) {
          block.cachePoint.ttl = ttl as BedrockSdkCacheTTL
        }
      }
    }
  }

  /**
   * Updates the model configuration.
   * Merges the provided configuration with existing settings.
   *
   * @param modelConfig - Configuration object with model-specific settings to update
   *
   * @example
   * ```typescript
   * // Update temperature and maxTokens
   * provider.updateConfig({
   *   temperature: 0.9,
   *   maxTokens: 2048
   * })
   * ```
   */
  updateConfig(modelConfig: BedrockModelConfig): void {
    if (modelConfig.cacheConfig) resolveCacheSections(modelConfig.cacheConfig)
    this._config = { ...this._config, ...modelConfig }
  }

  /**
   * Retrieves the current model configuration.
   *
   * @returns The current configuration object
   *
   * @example
   * ```typescript
   * const config = provider.getConfig()
   * console.log(config.modelId)
   * ```
   */
  getConfig(): BedrockModelConfig {
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId
    const config = resolveConfigMetadata(this._config, modelId)
    const maxTokens = resolveMaxTokens(this._config, modelId)
    return maxTokens === undefined || config.maxTokens !== undefined ? config : { ...config, maxTokens }
  }

  /**
   * Count tokens using Bedrock's native CountTokens API.
   *
   * Uses the same message format as the Converse API to get accurate token counts
   * directly from the Bedrock service. Falls back to the base class heuristic on failure.
   *
   * @param messages - Array of conversation messages to count tokens for
   * @param options - Optional options containing system prompt and tool specs
   * @returns Total input token count
   */
  override async countTokens(messages: Message[], options?: CountTokensOptions): Promise<number> {
    if (this._config.useNativeTokenCount !== true) return super.countTokens(messages, options)

    const modelId = this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId

    if (SKIP_COUNT_TOKENS_MODELS.has(modelId)) {
      return super.countTokens(messages, options)
    }

    try {
      const request = this._formatRequest(messages, options)
      const converseInput: Record<string, unknown> = {}
      if (request.messages) converseInput.messages = request.messages
      if (request.system) converseInput.system = request.system
      if (request.toolConfig) converseInput.toolConfig = request.toolConfig

      const response = await this._client.send(
        new CountTokensCommand({
          modelId: this._config.modelId,
          input: { converse: converseInput },
        })
      )
      const inputTokens = 'inputTokens' in response ? response.inputTokens : undefined

      if (inputTokens == null) {
        throw new ProviderTokenCountError('Bedrock CountTokens returned undefined for inputTokens')
      }

      logger.debug(`total_tokens=<${inputTokens}> | native token count`)
      return inputTokens
    } catch (error) {
      if (error instanceof Error && error.name === 'AccessDeniedException') {
        warnOnce(
          logger,
          `model_id=<${modelId}> | bedrock:CountTokens permission denied, falling back to heuristic estimation`
        )
        SKIP_COUNT_TOKENS_MODELS.add(modelId)
      } else if (
        error instanceof Error &&
        error.name === 'ValidationException' &&
        error.message.includes("doesn't support counting tokens")
      ) {
        logger.debug(
          `model_id=<${modelId}> | model does not support CountTokens, caching for future calls, falling back to estimation`
        )
        SKIP_COUNT_TOKENS_MODELS.add(modelId)
      } else {
        logger.debug(`error=<${error}> | native token counting failed, falling back to estimation`)
      }
      return super.countTokens(messages, options)
    }
  }

  /**
   * Streams a conversation with the Bedrock model.
   * Returns an async iterable that yields streaming events as they occur.
   *
   * @param messages - Array of conversation messages
   * @param options - Optional streaming configuration
   * @returns Async iterable of streaming events
   *
   * @throws \{ContextWindowOverflowError\} When input exceeds the model's context window
   * @throws \{ModelThrottledError\} When Bedrock service throttles requests
   * @throws \{ModelNetworkError\} When the network connection to Bedrock fails
   *
   * @example
   * ```typescript
   * const messages: Message[] = [
   *   { type: 'message', role: $1, content: [{ type: 'textBlock', text: 'What is 2+2?' }] }
   * ]
   *
   * const options: StreamOptions = {
   *   systemPrompt: 'You are a helpful math assistant.',
   *   toolSpecs: [calculatorTool]
   * }
   *
   * for await (const event of provider.stream(messages, options)) {
   *   if (event.type === 'modelContentBlockDeltaEvent') {
   *     console.log(event.delta)
   *   }
   * }
   * ```
   */
  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    try {
      if (this._config.stream !== false) {
        // Create and send the command
        const response = await this._sendRequest(messages, options, (input) => {
          const command = new ConverseStreamCommand(input)
          return options?.cancelSignal
            ? this._client.send(command, { abortSignal: options.cancelSignal })
            : this._client.send(command)
        })
        // Stream the response
        const responseStream = 'stream' in response ? response.stream : undefined
        if (responseStream) {
          let lastStopReason: string | undefined
          let redactionEmitted = false
          let sawGuardrailTrace = false
          const toolUseState: StreamedToolUseState = { open: false, completed: false }
          let textBlockOpen = false
          try {
            for await (const chunk of responseStream) {
              const result = this._mapStreamedBedrockEventToSDKEvent(chunk, toolUseState, lastStopReason)
              lastStopReason = result.stopReason
              // The guardrail trace arrives with the metadata event and is authoritative for
              // BLOCKED vs ANONYMIZED (masking) — Bedrock reports guardrail_intervened for both
              // but only BLOCKED content warrants SDK redaction. Wait for the metadata chunk to
              // decide, and fall back to the stop reason only when no trace was carried.
              if (!redactionEmitted && this._config.guardrailConfig && 'metadata' in chunk) {
                const guardrailData = chunk.metadata?.trace?.guardrail
                if (guardrailData !== undefined) {
                  sawGuardrailTrace = true
                  if (this._hasBlockedGuardrailPolicy(guardrailData)) {
                    redactionEmitted = true
                    yield* this._generateRedactionEvents(guardrailData)
                  }
                } else if (lastStopReason === 'guardrail_intervened') {
                  redactionEmitted = true
                  yield* this._generateRedactionEvents({})
                }
              }
              textBlockOpen = isTextBlockOpen(chunk, textBlockOpen)
              for (const event of result.events) {
                yield event
              }
            }
          } catch (error) {
            if (!isContentFilterStreamError(error)) {
              throw error
            }
            // Bedrock reports an output content-filter block as a stream error, not a messageStop.
            // Keep streamed text; drop an unfinished tool use or reasoning block.
            logger.info(`text_block_open=<${textBlockOpen}> | output blocked by content filter, ending stream`)
            if (textBlockOpen) {
              yield { type: 'modelContentBlockStopEvent' }
            }
            lastStopReason = 'content_filtered'
            yield { type: 'modelMessageStopEvent', stopReason: 'contentFiltered' }
          }

          // Safety net: guardrail_intervened but no metadata event ever arrived.
          if (
            !redactionEmitted &&
            !sawGuardrailTrace &&
            lastStopReason === 'guardrail_intervened' &&
            this._config.guardrailConfig
          ) {
            yield* this._generateRedactionEvents({})
          }
        }
      } else {
        const response = await this._sendRequest(messages, options, (input) => {
          const command = new ConverseCommand(input)
          return options?.cancelSignal
            ? this._client.send(command, { abortSignal: options.cancelSignal })
            : this._client.send(command)
        })
        for (const event of this._mapBedrockEventToSDKEvent('output' in response ? response : {})) {
          yield event
        }
      }
    } catch (unknownError) {
      throw translateBedrockError(unknownError)
    }
  }

  /**
   * Formats and sends the request, with the strongest structured output mechanism the model accepts when the call
   * must produce a schema.
   *
   * @param messages - Conversation messages
   * @param options - Stream options
   * @param send - Sends a request to the Converse or ConverseStream API
   * @returns The API response
   */
  private async _sendRequest<T>(
    messages: Message[],
    options: StreamOptions | undefined,
    send: (input: ConverseStreamCommandInput) => Promise<T>
  ): Promise<T> {
    // Resolved before formatting so placement sees a refusal in this region; other model IDs format without waiting.
    if (CACHE_POINTS_REFUSED.has(this.modelId ?? '')) {
      this._region = await this._resolveClientRegion()
    }
    const schema = options?.structuredOutputSchema
    const modelId = this._config.modelId
    if (!schema || !modelId) {
      return this._send(this._formatRequest(messages, options), send)
    }
    return this._sendStructuredOutputRequest(messages, options, schema, modelId, send)
  }

  /**
   * Formats and sends the request with the strongest structured output mechanism the model accepts.
   *
   * Mechanisms the model rejects are remembered for the process, so later requests start at the one that works.
   * Rejections happen during request validation, before the model generates anything. AnthropicModel follows the
   * same order but resends through stream(), since its rejection arrives inside the stream.
   *
   * @param messages - Conversation messages
   * @param options - Stream options
   * @param schema - The schema the response must produce
   * @param modelId - The configured model ID
   * @param send - Sends a request to the Converse or ConverseStream API
   * @returns The API response
   */
  private async _sendStructuredOutputRequest<T>(
    messages: Message[],
    options: StreamOptions,
    schema: z.ZodSchema,
    modelId: string,
    send: (input: ConverseStreamCommandInput) => Promise<T>
  ): Promise<T> {
    const mechanisms = structuredOutputMechanisms('bedrock', modelId, options.toolChoice, schema, this.modelInfo)
    for (const mechanism of mechanisms.slice(0, -1)) {
      try {
        return await this._send(this._structuredOutputRequest(messages, options, mechanism, schema), send)
      } catch (error) {
        if (!recordRejectedMechanism(error, mechanism, modelId, schema)) throw error
      }
    }
    const fallback = mechanisms[mechanisms.length - 1] ?? 'auto'
    return this._send(this._structuredOutputRequest(messages, options, fallback, schema), send)
  }

  /**
   * Formats the request for a structured output mechanism.
   *
   * Converse has no tool choice that rules out tool calls, so on native and auto the model may still call another
   * tool; the agent loop runs it and the retry continues with the same mechanism.
   *
   * @param messages - Conversation messages
   * @param options - Stream options, whose tool choice forces the structured output tool
   * @param mechanism - The mechanism to enforce structured output with
   * @param schema - The schema the response must produce
   * @returns Formatted Bedrock request
   */
  private _structuredOutputRequest(
    messages: Message[],
    options: StreamOptions,
    mechanism: StructuredOutputMechanism,
    schema: z.ZodSchema
  ): ConverseStreamCommandInput {
    if (mechanism === 'forced') {
      return this._formatRequest(messages, options)
    }
    // Formatted with auto tool choice, which also keeps the thinking config forcing strips.
    const request = this._formatRequest(messages, { ...options, toolChoice: { auto: {} } })
    if (mechanism === 'native') {
      request.outputConfig = { ...request.outputConfig, ...nativeOutputConfig(schema) }
    }
    return request
  }

  /**
   * Sends the request, retrying once with drop_block when an edit before replayed thinking made it stale.
   *
   * The retry turns drop_block on for every later request that replays the same thinking blocks, since the stale
   * blocks stay in history.
   *
   * @param request - Formatted Bedrock request
   * @param send - Sends a request to the Converse or ConverseStream API
   * @returns The API response
   */
  private async _send<T>(
    request: ConverseStreamCommandInput,
    send: (input: ConverseStreamCommandInput) => Promise<T>
  ): Promise<T> {
    const stale =
      this._staleThinking.size > 0 &&
      replayedThinkingKeys(request.modelId, request.messages).some((key) => this._staleThinking.has(key))
    const sent = (stale && requestWithDropBlock(request)) || request
    try {
      return await this._sendWithCachePointFallback(sent, send)
    } catch (error) {
      const isBindingError =
        error instanceof Error && error.name === 'ValidationException' && isThinkingBindingError(error)
      const replayed = isBindingError ? replayedThinkingKeys(request.modelId, request.messages) : []
      // Without a replayed key nothing latches, so like AnthropicModel it throws rather than retry every turn.
      const retryRequest = replayed.length > 0 ? requestWithDropBlock(sent) : undefined
      if (!retryRequest) throw error

      logger.warn(
        `model_id=<${request.modelId}> | history edit invalidated replayed thinking blocks, retrying with drop_block`
      )
      const response = await this._sendWithCachePointFallback(retryRequest, send)
      // Latched only once the retry is accepted, so a rejected retry does not alter later requests.
      recordStaleThinking(this._staleThinking, replayed)
      return response
    }
  }

  /**
   * Sends the request, resending it once without cache points when Converse refuses every cache point for an OpenAI
   * GPT model this provider places them for.
   *
   * Converse takes cache points for some OpenAI GPT models and refuses them for others with an
   * `AccessDeniedException`. Once the resend is accepted, every later request to this model ID in the client's region
   * goes without cache points for the process, caller-placed ones included. Any other error, including a
   * `ValidationException` for one misplaced cache point, and any error for another model, is rethrown.
   *
   * @param request - Formatted Bedrock request
   * @param send - Sends a request to the Converse or ConverseStream API
   * @returns The API response
   */
  private async _sendWithCachePointFallback<T>(
    request: ConverseStreamCommandInput,
    send: (input: ConverseStreamCommandInput) => Promise<T>
  ): Promise<T> {
    if (!this._fallsBackFromCachePoints()) {
      return send(request)
    }
    if (this._cachePointsRefused()) {
      return send(requestWithoutCachePoints(request) ?? request)
    }
    try {
      return await send(request)
    } catch (error) {
      const retryRequest = isCachePointsRefusal(error) ? requestWithoutCachePoints(request) : undefined
      if (!retryRequest) throw error

      const response = await send(retryRequest)
      await this._recordCachePointsRefusal()
      return response
    }
  }

  /**
   * Whether a refusal of every cache point is resent without them: only for an OpenAI GPT model this provider places
   * cache points for, whether or not Converse has refused them yet.
   *
   * @returns True when the cache point fallback applies
   */
  private _fallsBackFromCachePoints(): boolean {
    return bedrockTakesGptCachePoints(this.modelId ?? '', super.modelInfo)
  }

  /**
   * Records that Converse refused cache points for this model ID in the client's region, warning once per pair.
   */
  private async _recordCachePointsRefusal(): Promise<void> {
    const modelId = this.modelId ?? ''
    const region = await this._resolveClientRegion()
    this._region = region
    CACHE_POINTS_REFUSED.set(modelId, (CACHE_POINTS_REFUSED.get(modelId) ?? new Set()).add(region))
    warnOnce(
      logger,
      `model_id=<${modelId}>, region=<${region}> | converse rejected cache points for this model, sending none`
    )
  }

  /**
   * Resolves the client's region when available, falling back to `'unknown'` for custom clients without one.
   */
  private async _resolveClientRegion(): Promise<string> {
    return hasRegionProvider(this._client) ? await this._client.config.region() : 'unknown'
  }

  /**
   * Formats a request for the Bedrock Converse Stream API.
   *
   * @param messages - Conversation messages
   * @param options - Stream options
   * @returns Formatted Bedrock request
   */
  private _formatRequest(messages: Message[], options?: StreamOptions): ConverseStreamCommandInput {
    const request: ConverseStreamCommandInput = { modelId: this._config.modelId }

    // Add system prompt
    if (options?.systemPrompt !== undefined) {
      if (typeof options.systemPrompt === 'string') {
        request.system = [{ text: options.systemPrompt }]
      } else if (options.systemPrompt.length > 0) {
        request.system = options.systemPrompt.map((block) => this._formatContentBlock(block) as SystemContentBlock)
      }
    }

    if (this._shouldCacheSystem(request.system)) {
      request.system!.push({ cachePoint: { type: 'default' } })
    }

    const systemCachePoints = (request.system ?? []).filter((block) => 'cachePoint' in block).length
    request.messages = this._formatMessages(messages, options?.dynamicTrailingBlocks ?? 0, systemCachePoints)

    // Add tool configuration
    // Bedrock requires toolConfig when messages contain tool use/result blocks.
    // When no tools were provided but messages reference past tool usage (e.g. during
    // summarization), inject a noop tool to satisfy the API requirement.
    let toolSpecs = options?.toolSpecs ?? []
    if (toolSpecs.length === 0) {
      const hasToolBlocks = messages.some((msg) =>
        msg.content.some((block) => block.type === 'toolUseBlock' || block.type === 'toolResultBlock')
      )
      if (hasToolBlocks) {
        toolSpecs = [NOOP_TOOL_SPEC]
      }
    }

    // Whether the tools cache point below is one the caller never configured.
    let defaultToolsPoint = false
    if (toolSpecs.length > 0) {
      const strictTools = this._config.strictTools === true
      const tools: Tool[] = toolSpecs.map(
        (spec) =>
          ({
            toolSpec: {
              name: spec.name,
              description: spec.description,
              inputSchema: {
                json:
                  strictTools && spec.inputSchema ? toStrictInputSchema(spec.name, spec.inputSchema) : spec.inputSchema,
              },
              ...(strictTools ? { strict: true } : {}),
            },
          }) as Tool
      )

      const toolsCache = this._toolsCacheSection()
      if (toolsCache.enabled) {
        defaultToolsPoint = this._config.cacheConfig?.toolsTTL === undefined
        const cachePoint: BedrockCachePointBlock = { type: 'default' }
        if (toolsCache.ttl) {
          // Bedrock validates TTL values server-side, so accept any string here.
          cachePoint.ttl = toolsCache.ttl as BedrockSdkCacheTTL
        }
        tools.push({ cachePoint })
      }

      const toolConfig: ToolConfiguration = {
        tools: tools,
      }

      if (options?.toolChoice) {
        toolConfig.toolChoice = options.toolChoice
      }

      request.toolConfig = toolConfig
    }

    this._applySystemCacheTTL(request)
    // Runs before additionalArgs, whose objects belong to the caller and are sent as written.
    limitBedrockCachePoints(request, defaultToolsPoint)

    // Add inference configuration; an additionalArgs inferenceConfig is merged per key over it.
    const additionalArgs = this._config.additionalArgs as Record<string, JSONValue> | undefined
    const inferenceConfig: InferenceConfiguration = {}
    const maxTokens = this.getConfig().maxTokens
    if (maxTokens !== undefined) inferenceConfig.maxTokens = maxTokens
    if (this._config.temperature !== undefined) inferenceConfig.temperature = this._config.temperature
    if (this._config.topP !== undefined) inferenceConfig.topP = this._config.topP
    if (this._config.stopSequences !== undefined) inferenceConfig.stopSequences = this._config.stopSequences
    Object.assign(inferenceConfig, additionalArgs?.inferenceConfig)

    if (Object.keys(inferenceConfig).length > 0) {
      request.inferenceConfig = inferenceConfig
    }

    // Add additional request fields
    const additionalRequestFields = this._getAdditionalRequestFields(options)
    if (additionalRequestFields) {
      request.additionalModelRequestFields = additionalRequestFields
    }

    // Add additional response field paths
    if (this._config.additionalResponseFieldPaths) {
      request.additionalModelResponseFieldPaths = this._config.additionalResponseFieldPaths
    }

    // Add request metadata
    if (this._config.requestMetadata && Object.keys(this._config.requestMetadata).length > 0) {
      request.requestMetadata = this._config.requestMetadata
    }

    // Add additional args (spread them into the request for forward compatibility)
    if (additionalArgs) {
      const { inferenceConfig: _merged, ...rest } = additionalArgs
      Object.assign(request, rest)
    }

    // Add guardrail configuration
    if (this._config.guardrailConfig) {
      request.guardrailConfig = {
        guardrailIdentifier: this._config.guardrailConfig.guardrailIdentifier,
        guardrailVersion: this._config.guardrailConfig.guardrailVersion,
        trace: this._config.guardrailConfig.trace ?? 'enabled',
        ...(this._config.guardrailConfig.streamProcessingMode && {
          streamProcessingMode: this._config.guardrailConfig.streamProcessingMode,
        }),
      }
    }

    return request
  }

  /**
   * Get additional request fields, adjusted for compatibility with the current stream options.
   *
   * Certain additional request fields are incompatible with specific API options. For example,
   * Bedrock does not allow thinking mode when tool_choice forces tool use.
   *
   * @param options - The stream options for the current request
   * @returns The additional request fields, or undefined if none
   */
  private _getAdditionalRequestFields(options?: StreamOptions): JSONValue | undefined {
    const fields = this._config.additionalRequestFields as Record<string, JSONValue> | undefined
    if (!fields || !('thinking' in fields)) {
      return fields
    }

    const toolChoice = options?.toolChoice
    if (!toolChoice || 'auto' in toolChoice) {
      return fields
    }

    const { thinking: _, ...rest } = fields
    return Object.keys(rest).length > 0 ? rest : undefined
  }

  /**
   * Formats messages for Bedrock API.
   *
   * @param messages - SDK messages
   * @param dynamicTrailingBlocks - Per-call blocks at the end of the last user message
   * @param systemCachePoints - How many cache points the system prompt carries
   * @returns Bedrock-formatted messages
   */
  private _formatMessages(messages: Message[], dynamicTrailingBlocks = 0, systemCachePoints = 0): BedrockMessage[] {
    // Pre-compute the index of the last user message containing text/image content
    // This ensures guardContent wrapping is maintained across tool execution cycles
    const lastUserTextIdx = this._config.guardrailConfig?.guardLatestUserMessage
      ? this._findLastUserTextMessageIndex(messages)
      : undefined

    let droppedReasoningContent = false

    const formattedMessages = messages.reduce<BedrockMessage[]>((acc, message, idx) => {
      const shouldApplyGuardBlocks = idx === lastUserTextIdx
      const content = message.content
        .filter((block: ContentBlock) => {
          if (block.type !== 'reasoningBlock' || !this._rejectsReasoningBlock(block)) return true
          droppedReasoningContent = true
          return false
        })
        .map((block: ContentBlock) => {
          const formattedBlock = this._formatContentBlock(block)
          return shouldApplyGuardBlocks ? this._applyGuardBlocks(formattedBlock) : formattedBlock
        })
        .filter((block) => block !== undefined)

      if (content.length > 0) {
        acc.push({ role: message.role, content })
      }

      return acc
    }, [])

    if (droppedReasoningContent) {
      logger.debug(
        `model_id=<${this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId}> | dropped reasoningContent blocks the model does not accept`
      )
    }

    const messagesCache = this._shouldEnableCaching() ? this._cacheSection('messagesTTL') : { enabled: false }
    if (messagesCache.enabled) {
      this._injectCachePoint(formattedMessages, messagesCache.ttl, dynamicTrailingBlocks, systemCachePoints)
    }

    return formattedMessages
  }

  /** Whether the model ID names an Anthropic model. */
  private _namesAnthropic(): boolean {
    const modelId = (this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId).toLowerCase()
    return modelId.includes('anthropic') || modelId.includes('claude')
  }

  /** Tags a Claude model's signed or redacted reasoning; a model ID that names no vendor stays untagged. */
  private _tagReasoning(delta: ReasoningContentDelta): ReasoningContentDelta {
    if (!this._namesAnthropic() || (!delta.signature && !delta.redactedContent)) return delta
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId
    return { ...delta, providerData: { provider: 'anthropic', modelId, data: {} } }
  }

  /**
   * Whether the configured model would reject this reasoning block if it were replayed.
   *
   * Only blocks that are certain to fail are dropped. `signature` is Anthropic-only: Anthropic models reject
   * reasoning text without one and every other model rejects reasoning text with one. Models in
   * `MODELS_REJECT_REASONING_TEXT` reject reasoning text outright and DeepSeek rejects any reasoning block.
   * `redactedContent` is otherwise opaque and kept, as is every block when the model ID is an ARN or bare
   * inference profile ID that names no vendor.
   *
   * @param block - Reasoning block replayed from message history
   * @returns True if the block must be dropped from the request
   */
  private _rejectsReasoningBlock(block: ReasoningBlock): boolean {
    const modelId = (this._config.modelId ?? MODEL_DEFAULTS.bedrock.modelId).toLowerCase()
    if (modelId.includes('deepseek')) return true
    if (block.text === undefined && block.signature === undefined) return false

    const signed = Boolean(block.signature)
    if (modelId.includes('anthropic') || modelId.includes('claude')) return !signed
    if (modelId.startsWith('arn:') || !modelId.includes('.')) return false
    if (MODELS_REJECT_REASONING_TEXT.some((model) => modelId.includes(model))) return true
    return signed
  }

  /**
   * Keep a caller-placed cache point, applying the configured TTL and the document rule.
   *
   * The caller's position is honored; their TTL is not. Bedrock processes cache points in the order
   * toolConfig, system, messages and rejects a longer TTL that follows a shorter one (see CacheConfig),
   * so a TTL written here can turn a working configuration into a rejected request. Normalizing to
   * `cacheConfig.messagesTTL` is what makes the honored path TTL-identical to the automatic one.
   *
   * @param content - Content blocks of the last user message (modified in place)
   * @param placedIdx - Index of the caller-placed cache point
   * @param msgIdx - Index of the message, for logging
   * @param ttl - TTL for the honored cache point. Falsy leaves the Bedrock default.
   * @returns True when the point was kept, possibly relocated. False when nothing cacheable precedes
   *   it, or, on a model that takes a cache point only after text, no text precedes it, so the point was
   *   removed: Bedrock rejects a cache point with no content ahead of it ("There is nothing available
   *   to cache"). The caller then retries automatic placement, except after a leading document,
   *   where the blocks after the point are per-call content and no position ahead of them is legal.
   */
  private _honorPlacedCachePoint(
    content: BedrockContentBlock[],
    placedIdx: number,
    msgIdx: number,
    ttl?: CacheTTL
  ): boolean {
    // Unreachable in practice - the caller scans for cache points to get this index - but the
    // compiler cannot know that under noUncheckedIndexedAccess.
    const placed = content[placedIdx]
    if (!placed || !('cachePoint' in placed)) {
      return false
    }

    if (placedIdx === 0) {
      content.splice(placedIdx, 1)
      logger.warn(
        `msg_idx=<${msgIdx}> | removed cache point with no content ahead of it, falling back to automatic placement`
      )
      return false
    }

    // Honor the caller's position, not their TTL: Bedrock processes cache points in the order
    // toolConfig, system, messages and rejects a longer TTL that follows a shorter one, so a TTL
    // written here can invalidate a request against one configured for tools or system. Deleting it
    // unconditionally also handles null and "", which are rejected before placement is even judged.
    delete placed.cachePoint.ttl
    if (ttl) {
      // Bedrock validates TTL values server-side, so accept any string here. An empty configured TTL
      // is not a TTL, matching the Python side rather than forwarding "" for the enum to reject.
      placed.cachePoint.ttl = ttl as BedrockSdkCacheTTL
    }

    const novaRules = this._limitsCachePoints()
    const targetIdx = novaRules ? stepBackToText(content, placedIdx) : stepBackOverDocuments(content, placedIdx)

    if (targetIdx !== placedIdx) {
      content.splice(placedIdx, 1)
      if (targetIdx === 0 && novaRules) {
        warnOnce(
          logger,
          `model_id=<${this._config.modelId}> | dropped a caller-placed cache point with no text ahead of it, this model takes one only directly after text, placing it automatically instead`
        )
        return false
      }
      if (targetIdx === 0) {
        // Nothing precedes the documents, so the point has nowhere legal to go ahead of the caller's boundary.
        logger.warn(`msg_idx=<${msgIdx}> | dropped cache point ahead of a leading document`)
        return false
      }
      content.splice(targetIdx, 0, placed)
      logger.debug(`msg_idx=<${msgIdx}>, block_idx=<${targetIdx}> | relocated caller-placed cache point`)
      return true
    }

    logger.debug(`msg_idx=<${msgIdx}>, block_idx=<${placedIdx}> | honored caller-placed cache point`)
    return true
  }

  /**
   * Place the conversation cache points: one in the last user message, several across recent ones on Nova.
   *
   * A cache point already present in the last user message is honored where it sits rather than
   * replaced: a caller places one to mark where its reusable prefix ends, ahead of content that is
   * rebuilt every call. Moving it to the end of the message would put that per-call content inside
   * the cached prefix, so every request would write a new entry and none would ever read one.
   *
   * Cache points in earlier messages are still removed, so they cannot accumulate one per turn
   * against the provider's cache-point budget. Nova is the exception: it gets a point on each of its last
   * few user messages with text (see `novaCachePointPositions`).
   *
   * @param messages - List of messages to inject cache point into (modified in place)
   * @param ttl - TTL for the injected cache point. Falsy leaves the Bedrock default.
   * @param dynamicTrailingBlocks - Per-call blocks at the end of the last user message
   * @param systemCachePoints - How many cache points the system prompt carries. Nova gets fewer conversation
   * points when the full set would take the request past the cache points Converse accepts.
   */
  private _injectCachePoint(
    messages: BedrockMessage[],
    ttl?: CacheTTL,
    dynamicTrailingBlocks = 0,
    systemCachePoints = 0
  ): void {
    if (messages.length === 0) {
      return
    }

    let lastUserIdx: number | null = null
    for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
      if (messages[msgIdx]?.role === 'user') {
        lastUserIdx = msgIdx
      }
    }

    // Strip cache points everywhere except the last user message, whose own point is the caller's
    // boundary and is handled below.
    for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
      if (msgIdx === lastUserIdx) continue
      const msg = messages[msgIdx]
      if (!msg) continue

      const content = msg.content ?? []

      for (let blockIdx = content.length - 1; blockIdx >= 0; blockIdx--) {
        const block = content[blockIdx]
        if (block && 'cachePoint' in block) {
          content.splice(blockIdx, 1)
          logger.warn(
            `msg_idx=<${msgIdx}>, block_idx=<${blockIdx}> | stripped existing cache point (auto mode manages cache points)`
          )
        }
      }
    }

    // Add cache point to last user message
    if (lastUserIdx !== null) {
      const lastMsg = messages[lastUserIdx]
      if (lastMsg && lastMsg.content) {
        const content = lastMsg.content

        const placedIdxs: number[] = []
        for (let blockIdx = 0; blockIdx < content.length; blockIdx++) {
          const block = content[blockIdx]
          if (block && 'cachePoint' in block) {
            placedIdxs.push(blockIdx)
          }
        }

        // Blocks after the caller's boundary are per-call content, so a fallback point never lands among them.
        let trailingBlocks = dynamicTrailingBlocks
        const novaPoints = Math.min(NOVA_CONVERSATION_CACHE_POINTS, MAX_CACHE_POINTS - systemCachePoints)
        if (placedIdxs.length > 0) {
          // One boundary per message, so this message contributes a single cache point to the budget.
          // Extras are not worthless - a second point ahead of the per-call tail doubles the cached
          // prefix - but Bedrock allows only four cache points per request and the budget is shared
          // across toolConfig, system and messages. The SDK already spends up to two of them via
          // cacheTools and cachePrompt, so honoring a caller's extras needs that arithmetic first, or
          // three caller points become a hard rejection rather than weaker caching. Descending, so
          // each removal is above every index still to be used.
          for (const extraIdx of placedIdxs.slice(1).reverse()) {
            content.splice(extraIdx, 1)
            logger.warn(
              `msg_idx=<${lastUserIdx}>, block_idx=<${extraIdx}> | stripped existing cache point (auto mode manages cache points)`
            )
          }
          const placedIdx = placedIdxs[0] as number
          if (this._limitsCachePoints() && novaPoints <= 0) {
            content.splice(placedIdx, 1)
            logger.warn(
              `msg_idx=<${lastUserIdx}>, block_idx=<${placedIdx}> | no cache point left after the system prompt | dropped caller-placed cache point`
            )
            return
          }
          if (this._honorPlacedCachePoint(content, placedIdx, lastUserIdx, ttl)) {
            if (this._limitsCachePoints()) {
              // The caller's point is the newest one, so the rest go on the user messages before it.
              this._injectNovaCachePoints(messages, lastUserIdx - 1, 0, novaPoints - 1)
            }
            return
          }
          trailingBlocks = Math.max(trailingBlocks, content.length - placedIdx)
          if (content.length === 0) {
            // Removing the point emptied the message, so there is nothing left to cache and
            // re-adding one would rebuild the request Bedrock just refused.
            logger.debug(`msg_idx=<${lastUserIdx}> | no content left to cache`)
            return
          }
          if (placedIdx > 0 && !this._limitsCachePoints()) {
            // Only leading documents preceded the point, and the blocks after it are per-call content.
            logger.debug(`msg_idx=<${lastUserIdx}> | no position ahead of the caller's boundary`)
            return
          }
          // The point could not legally stay, so fall through to automatic placement below.
        }

        if (this._limitsCachePoints()) {
          this._injectNovaCachePoints(messages, lastUserIdx, trailingBlocks, novaPoints)
          return
        }

        const cachePoint: BedrockCachePointBlock = { type: 'default' }
        if (ttl) {
          // Bedrock validates TTL values server-side, so accept any string here.
          cachePoint.ttl = ttl as BedrockSdkCacheTTL
        }

        if (dynamicTrailingBlocks > 0) {
          // Per-call content sits at the end, so the reusable prefix ends where that content begins.
          // Routed through the honor path so the document rule and configured TTL apply identically.
          const boundaryIdx = Math.max(0, content.length - dynamicTrailingBlocks)
          if (boundaryIdx === 0) {
            logger.debug(`msg_idx=<${lastUserIdx}> | skipped cache point, no durable prefix`)
            return
          }
          content.splice(boundaryIdx, 0, { cachePoint })
          // A false here means a leading document left no legal position ahead of the per-call blocks.
          this._honorPlacedCachePoint(content, boundaryIdx, lastUserIdx, ttl)
          return
        }

        const insertIdx = this._autoCachePointIdx(content, lastUserIdx)
        if (insertIdx === undefined) {
          return
        }
        content.splice(insertIdx, 0, { cachePoint })

        logger.debug(`msg_idx=<${lastUserIdx}> | added cache point to last user message`)
      }
    }
  }

  /**
   * Where automatic placement puts the conversation cache point in the last user message: at the end, stepped back
   * over any trailing non-PDF documents, since Bedrock rejects a cache point directly after one.
   *
   * @param content - Content blocks of the last user message
   * @param msgIdx - Index of the message, for logging
   * @returns The insertion index, or undefined when the message holds only non-PDF documents
   */
  private _autoCachePointIdx(content: BedrockContentBlock[], msgIdx: number): number | undefined {
    const insertIdx = stepBackOverDocuments(content, content.length)
    if (insertIdx === 0) {
      logger.debug(`msg_idx=<${msgIdx}> | skipped cache point, message holds only non-PDF documents`)
      return undefined
    }
    return insertIdx
  }

  /**
   * Places the Nova conversation cache points, which take no TTL, at `novaCachePointPositions`.
   *
   * @param messages - Formatted messages (modified in place)
   * @param lastUserIdx - Index of the last user message
   * @param dynamicTrailingBlocks - Per-call blocks at the end of the last user message
   * @param count - The most points to place
   */
  private _injectNovaCachePoints(
    messages: BedrockMessage[],
    lastUserIdx: number,
    dynamicTrailingBlocks: number,
    count: number
  ): void {
    const positions = novaCachePointPositions(messages, lastUserIdx, dynamicTrailingBlocks, count)
    if (positions.length === 0) {
      logger.debug('no user text to follow or no cache point left, skipped conversation cache point')
    }
    for (const { msgIdx, blockIdx } of positions) {
      messages[msgIdx]?.content?.splice(blockIdx, 0, { cachePoint: { type: 'default' } })
      logger.debug(`msg_idx=<${msgIdx}>, block_idx=<${blockIdx}> | added cache point after text`)
    }
  }

  /**
   * Wraps a formatted content block in guardContent for guardrail evaluation.
   *
   * When guardLatestUserMessage is enabled, this method wraps text and image blocks
   * in guardContent blocks to signal to Bedrock's guardrails to evaluate only that content.
   * Other content types (toolUse, toolResult, etc.) pass through unchanged.
   *
   * @param formattedBlock - The formatted content block to potentially wrap
   * @returns The block wrapped in guardContent if applicable, or the original block
   */
  private _applyGuardBlocks(formattedBlock: BedrockContentBlock | undefined): BedrockContentBlock | undefined {
    if (formattedBlock === undefined) {
      return undefined
    }

    if ('text' in formattedBlock) {
      return {
        guardContent: {
          text: {
            text: formattedBlock.text,
          },
        },
      }
    }

    if ('image' in formattedBlock) {
      // Extract image data and validate for guardContent compatibility
      const imageBlock = formattedBlock.image
      if (!imageBlock?.format || !imageBlock?.source) {
        return formattedBlock
      }

      const format = imageBlock.format

      // Bedrock guardrails only support png/jpeg formats
      if (format !== 'png' && format !== 'jpeg') {
        logger.warn(
          `image_format=<${format}> | format not supported by bedrock guardrails | skipping guardContent wrap`
        )
        return formattedBlock
      }

      // Bedrock guardrails only support bytes source (not S3 or URL)
      if (!('bytes' in imageBlock.source)) {
        logger.warn(
          'source_type=<non-bytes> | image source must be bytes for bedrock guardrails | skipping guardContent wrap'
        )
        return formattedBlock
      }

      return {
        guardContent: {
          image: {
            format: format as 'png' | 'jpeg',
            source: imageBlock.source as { bytes: Uint8Array },
          },
        },
      }
    }

    // Other content types (toolUse, toolResult, etc.) pass through unchanged
    return formattedBlock
  }

  /**
   * Find the index of the last user message containing text or image content.
   *
   * This is used for guardLatestUserMessage guardrail evaluation to ensure that guardContent
   * wrapping targets the correct message even when toolResult messages (role='user') follow
   * the actual user text/image input during tool execution cycles.
   *
   * @param messages - Array of messages to search
   * @returns Index of the last user message with text/image content, or undefined if not found
   */
  private _findLastUserTextMessageIndex(messages: Message[]): number | undefined {
    for (let idx = messages.length - 1; idx >= 0; idx--) {
      const msg = messages[idx]
      if (msg === undefined) continue
      if (
        msg.role === 'user' &&
        msg.content.some((block) => block.type === 'textBlock' || block.type === 'imageBlock')
      ) {
        return idx
      }
    }
    return undefined
  }

  /**
   * Determines whether to include the status field in tool results.
   *
   * Uses the includeToolResultStatus config option:
   * - If explicitly true, always include status
   * - If explicitly false, never include status
   * - If 'auto' (default), check if model ID matches known patterns
   *
   * @returns True if status field should be included, false otherwise
   */
  private _shouldIncludeToolResultStatus(): boolean {
    const includeStatus = this._config.includeToolResultStatus ?? 'auto'

    if (includeStatus === true) return true
    if (includeStatus === false) return false

    // Auto-detection mode: check if modelId contains any pattern
    const shouldInclude = MODELS_INCLUDE_STATUS.some((pattern) => this._config.modelId?.includes(pattern))

    // Log debug message for auto-detection
    logger.debug(
      `model_id=<${this._config.modelId}>, include_tool_result_status=<${shouldInclude}> | auto-detected includeToolResultStatus`
    )

    return shouldInclude
  }

  /**
   * Determines whether `json` tool-result blocks should be sent as text.
   *
   * @returns True if the model id matches a model that hallucinates on `json` blocks
   */
  private _shouldConvertJsonToText(): boolean {
    return MODELS_CONVERT_JSON_TO_TEXT.some((pattern) => this._config.modelId?.includes(pattern))
  }

  /**
   * Formats a content block for Bedrock API.
   *
   * @param block - SDK content block
   * @returns Bedrock-formatted content block
   */
  private _formatContentBlock(block: ContentBlock): BedrockContentBlock | undefined {
    switch (block.type) {
      case 'textBlock':
        return { text: block.text }

      case 'toolUseBlock':
        return {
          toolUse: {
            toolUseId: block.toolUseId,
            name: block.name,
            input: stripBlankJsonKeys(block.input),
          },
        }

      case 'toolResultBlock': {
        const content = block.content.flatMap((content): ToolResultContentBlock[] => {
          switch (content.type) {
            case 'unknownBlock':
              return []
            // ModelProxy sends references as text unless a modelInfo override reports native deferral, which Converse
            // lacks. Converse then gets every full spec, so the tool only needs naming.
            case 'toolReferenceBlock':
              return [{ text: `Loaded ${content.name}.` }]
            case 'textBlock':
              return [{ text: content.text }]
            case 'jsonBlock': {
              if (this._shouldConvertJsonToText()) {
                return [{ text: JSON.stringify(content.json) }]
              }
              // Converse requires tool-result json to be an object; wrap anything else under the
              // same "$value" key FunctionTool uses for array results.
              const json = stripBlankJsonKeys(content.json)
              return [{ json: isRecord(json) ? json : { $value: json } }]
            }
            case 'imageBlock':
              return [
                {
                  image: {
                    format: content.format as ImageFormat,
                    source: this._formatMediaSource(content.source),
                  },
                },
              ]
            case 'videoBlock':
              return [
                {
                  video: {
                    format: content.format === '3gp' ? 'three_gp' : (content.format as VideoFormat),
                    source: this._formatMediaSource(content.source),
                  },
                },
              ]
            case 'documentBlock':
              return [{ document: this._formatDocument(content) }]
          }
        })

        return {
          toolResult: {
            toolUseId: block.toolUseId,
            content,
            ...(this._shouldIncludeToolResultStatus() && { status: block.status }),
          },
        }
      }

      case 'reasoningBlock': {
        if (block.text !== undefined || block.signature !== undefined) {
          return {
            reasoningContent: {
              reasoningText: {
                text: block.text ?? '',
                ...(block.signature !== undefined && { signature: block.signature }),
              },
            },
          }
        } else if (block.redactedContent) {
          return {
            reasoningContent: {
              redactedContent: block.redactedContent,
            },
          }
        } else {
          throw Error("reasoning content requires one of 'text', 'signature', or 'redactedContent' to be set")
        }
      }

      case 'cachePointBlock': {
        const cachePoint: BedrockCachePointBlock = { type: block.cacheType }
        if (block.ttl) {
          // Bedrock validates non-empty TTL values server-side, so do not restrict them to known values here.
          cachePoint.ttl = block.ttl as BedrockSdkCacheTTL
        }
        return { cachePoint }
      }

      case 'audioBlock':
        return {
          audio: {
            format: block.format as AudioFormat,
            source: this._formatMediaSource(block.source),
          },
        }

      case 'imageBlock':
        return {
          image: {
            format: block.format as ImageFormat,
            source: this._formatMediaSource(block.source),
          },
        }

      case 'videoBlock':
        return {
          video: {
            format: block.format === '3gp' ? 'three_gp' : block.format,
            source: this._formatMediaSource(block.source),
          },
        }

      case 'documentBlock':
        return { document: this._formatDocument(block) }

      case 'citationsBlock':
        return {
          citationsContent: {
            citations: block.citations.map((c) => this._mapCitationToBedrock(c)),
            content: block.content,
          },
        }

      case 'guardContentBlock': {
        if (block.text) {
          return {
            guardContent: {
              text: {
                text: block.text.text,
                qualifiers: block.text.qualifiers,
              },
            },
          }
        } else if (block.image) {
          return {
            guardContent: {
              image: {
                format: block.image.format,
                source: { bytes: block.image.source.bytes },
              },
            },
          }
        } else {
          throw new Error('guardContent must have either text or image')
        }
      }

      case 'injectedBlock':
        // ModelProxy turns the ones Bedrock should see into text, so only a direct call or a modelInfo override that
        // turns temporaryMessages on gets here.
        warnOnce(logger, 'block_type=<injectedBlock> | bedrock does not send injected blocks | skipping it')
        return undefined
      case 'summaryBlock':
        throw new Error(`content_type=<${block.type}> | unsupported type`)
      case 'serverToolBlock':
      case 'unknownBlock':
        return undefined
    }
  }

  /**
   * Format media source (audio/image/video) for Bedrock API.
   * Handles bytes, S3 locations, and s3:// URLs.
   *
   * @param source - Media source
   * @returns Formatted source for Bedrock API
   */
  private _formatMediaSource(
    source: AudioSource | ImageSource | VideoSource
  ):
    | BedrockAudioSource.BytesMember
    | BedrockAudioSource.S3LocationMember
    | BedrockImageSource.BytesMember
    | BedrockImageSource.S3LocationMember
    | BedrockVideoSource.BytesMember
    | BedrockVideoSource.S3LocationMember
    | undefined {
    switch (source.type) {
      case 'audioSourceBytes':
      case 'imageSourceBytes':
      case 'videoSourceBytes':
        return { bytes: source.bytes }

      case 'imageSourceUrl':
        // Check if URL is actually an S3 URI
        if (source.url.startsWith('s3://')) {
          return {
            s3Location: {
              uri: source.url,
            },
          }
        }
        logger.warn('source_type=<imageSourceUrl> | not supported by bedrock | skipping')
        return

      case 'audioSourceS3Location':
      case 'imageSourceS3Location':
      case 'videoSourceS3Location':
        return {
          s3Location: {
            uri: source.location.uri,
            ...(source.location.bucketOwner && { bucketOwner: source.location.bucketOwner }),
          },
        }

      default:
        throw new Error('Invalid media source')
    }
  }

  private _formatDocument(block: DocumentBlock): BedrockDocumentBlock {
    return {
      name: block.name,
      format: block.format === 'json' || block.format === 'xml' ? 'txt' : block.format,
      source: this._formatDocumentSource(block.source),
      ...(block.citations && { citations: block.citations }),
      ...(block.context && { context: block.context }),
    }
  }

  /**
   * Format document source for Bedrock API.
   * Handles bytes, text, content, and S3 locations.
   * Note: Bedrock API only accepts bytes, content, or s3Location - text is converted to bytes.
   *
   * @param source - Document source
   * @returns Formatted source for Bedrock API
   */
  private _formatDocumentSource(
    source: DocumentSource
  ): BedrockDocumentSource.BytesMember | BedrockDocumentSource.ContentMember | BedrockDocumentSource.S3LocationMember {
    switch (source.type) {
      case 'documentSourceBytes':
        return {
          bytes: source.bytes,
        }

      case 'documentSourceText': {
        // Convert text to bytes - Bedrock API doesn't accept text directly
        const encoder = new TextEncoder()
        return { bytes: encoder.encode(source.text) }
      }

      case 'documentSourceContentBlock':
        return {
          content: source.content.map((block) => ({
            text: block.text,
          })),
        }

      case 'documentSourceS3Location':
        return {
          s3Location: {
            uri: source.location.uri,
            ...(source.location.bucketOwner && { bucketOwner: source.location.bucketOwner }),
          },
        }

      default:
        throw new Error('Invalid document source')
    }
  }

  /**
   * Maps a Bedrock `TokenUsage` to the SDK's `Usage`. Shared by the streaming and non-streaming
   * paths so the cache counters they surface cannot drift apart.
   */
  private _mapBedrockUsage(usage: BedrockTokenUsage): Usage {
    const mapped: Usage = {
      inputTokens: ensureDefined(usage.inputTokens, 'usage.inputTokens'),
      outputTokens: ensureDefined(usage.outputTokens, 'usage.outputTokens'),
      totalTokens: ensureDefined(usage.totalTokens, 'usage.totalTokens'),
    }
    if (usage.cacheReadInputTokens !== undefined) {
      mapped.cacheReadInputTokens = usage.cacheReadInputTokens
    }
    if (usage.cacheWriteInputTokens !== undefined) {
      mapped.cacheWriteInputTokens = usage.cacheWriteInputTokens
    }
    return mapped
  }

  private _mapBedrockEventToSDKEvent(event: Partial<ConverseResponse>): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = []

    // Message start
    const output = ensureDefined(event.output, 'event.output')
    const message = ensureDefined(output.message, 'output.message')
    const role = ensureDefined(message.role, 'message.role')
    if (role !== 'user' && role !== 'assistant') {
      throw new Error(`Unexpected role from Bedrock: '${role}'`)
    }
    events.push({
      type: 'modelMessageStartEvent',
      role,
    })

    // Match on content blocks
    const blockHandlers = {
      text: (textBlock: string): void => {
        events.push({ type: 'modelContentBlockStartEvent' })
        events.push({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'textDelta', text: textBlock },
        })
        events.push({ type: 'modelContentBlockStopEvent' })
      },
      toolUse: (block: ToolUseBlock): void => {
        events.push({
          type: 'modelContentBlockStartEvent',
          start: {
            type: 'toolUseStart',
            name: ensureDefined(block.name, 'toolUse.name'),
            toolUseId: ensureDefined(block.toolUseId, 'toolUse.toolUseId'),
          },
        })
        events.push({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'toolUseInputDelta', input: JSON.stringify(ensureDefined(block.input, 'toolUse.input')) },
        })
        events.push({ type: 'modelContentBlockStopEvent' })
      },
      reasoningContent: (block: ReasoningContentBlock): void => {
        if (!block) return
        events.push({ type: 'modelContentBlockStartEvent' })

        const delta: ReasoningContentDelta = { type: 'reasoningContentDelta' }
        if (block.reasoningText) {
          delta.text = ensureDefined(block.reasoningText.text, 'reasoningText.text')
          if (block.reasoningText.signature) delta.signature = block.reasoningText.signature
        } else if (block.redactedContent) {
          delta.redactedContent = block.redactedContent
        }

        if (Object.keys(delta).length > 1) {
          events.push({ type: 'modelContentBlockDeltaEvent', delta: this._tagReasoning(delta) })
        }

        events.push({ type: 'modelContentBlockStopEvent' })
      },
      citationsContent: (block: BedrockCitationsContentBlock): void => {
        if (!block) return
        events.push({ type: 'modelContentBlockStartEvent' })

        const mapped = this._mapBedrockCitationsData(block)
        const delta: CitationsDelta = {
          type: 'citationsDelta',
          citations: mapped.citations,
          content: mapped.content,
        }
        events.push({ type: 'modelContentBlockDeltaEvent', delta })
        events.push({ type: 'modelContentBlockStopEvent' })
      },
    }

    const content = ensureDefined(message.content, 'message.content')
    content.forEach((block) => {
      for (const key in block) {
        if (key in blockHandlers) {
          const handlerKey = key as keyof typeof blockHandlers
          // @ts-expect-error - We know the value type corresponds to the handler key.
          blockHandlers[handlerKey](block[handlerKey])
        } else {
          logger.warn(`block_key=<${key}> | skipping unsupported block key`)
        }
      }
    })

    const stopReasonRaw = ensureDefined(event.stopReason, 'event.stopReason') as string
    events.push({
      type: 'modelMessageStopEvent',
      stopReason: this._transformStopReason(
        stopReasonRaw,
        content.some((block) => 'toolUse' in block)
      ),
    })

    const usage = ensureDefined(event.usage, 'output.usage')
    const metadataEvent: ModelStreamEvent = {
      type: 'modelMetadataEvent',
      usage: this._mapBedrockUsage(usage),
    }

    if (event.metrics) {
      metadataEvent.metrics = {
        latencyMs: ensureDefined(event.metrics.latencyMs, 'metrics.latencyMs'),
      }
    }

    // Handle trace and guardrail check for non-streaming responses
    if (event.trace) {
      metadataEvent.trace = event.trace
    }

    // Bedrock reports guardrail_intervened for both BLOCKED and ANONYMIZED (masking). When the
    // trace is carried it is authoritative — only BLOCKED policies warrant redaction. When it
    // isn't (typically guardrailConfig.trace='disabled'), fall back to the stop reason.
    if (this._config.guardrailConfig && stopReasonRaw === 'guardrail_intervened') {
      const guardrail = event.trace?.guardrail
      const shouldRedact = guardrail !== undefined ? this._hasBlockedGuardrailPolicy(guardrail) : true
      if (shouldRedact) {
        for (const redactionEvent of this._generateRedactionEvents(guardrail ?? {})) {
          events.push(redactionEvent)
        }
      }
    }

    events.push(metadataEvent)

    return events
  }

  /**
   * Maps a Bedrock event to SDK streaming events.
   *
   * @param chunk - Bedrock event chunk
   * @param toolUseState - Tool use blocks seen so far in this response, updated in place
   * @param lastStopReason - Stop reason from previous messageStop event
   * @returns Object containing events array and optional stopReason
   */
  private _mapStreamedBedrockEventToSDKEvent(
    chunk: ConverseStreamOutput,
    toolUseState: StreamedToolUseState,
    lastStopReason?: string
  ): { events: ModelStreamEvent[]; stopReason?: string } {
    const events: ModelStreamEvent[] = []
    let stopReason = lastStopReason

    // Extract the event type key
    const eventType = ensureDefined(Object.keys(chunk)[0], 'eventType') as keyof ConverseStreamOutput
    const eventData = chunk[eventType as keyof ConverseStreamOutput]

    switch (eventType) {
      case 'messageStart': {
        const data = eventData as BedrockMessageStartEvent
        const role = ensureDefined(data.role, 'messageStart.role')
        if (role !== 'user' && role !== 'assistant') {
          throw new Error(`Unexpected role from Bedrock: '${role}'`)
        }
        events.push({
          type: 'modelMessageStartEvent',
          role,
        })
        break
      }

      case 'contentBlockStart': {
        const data = eventData as BedrockContentBlockStartEvent

        const event: ModelStreamEvent = {
          type: 'modelContentBlockStartEvent',
        }

        if (data.start?.toolUse) {
          const toolUse = data.start.toolUse
          event.start = {
            type: 'toolUseStart',
            name: ensureDefined(toolUse.name, 'toolUse.name'),
            toolUseId: ensureDefined(toolUse.toolUseId, 'toolUse.toolUseId'),
          }
          toolUseState.open = true
        }

        events.push(event)
        break
      }

      case 'contentBlockDelta': {
        const data = eventData as BedrockContentBlockDeltaEvent
        const delta = ensureDefined(data.delta, 'contentBlockDelta.delta')
        const deltaHandlers = {
          text: (textValue: string): void => {
            events.push({
              type: 'modelContentBlockDeltaEvent',
              delta: { type: 'textDelta', text: textValue },
            })
          },
          toolUse: (toolUse: ToolUseBlockDelta): void => {
            if (!toolUse?.input) return
            events.push({
              type: 'modelContentBlockDeltaEvent',
              delta: { type: 'toolUseInputDelta', input: toolUse.input },
            })
          },
          reasoningContent: (reasoning: ReasoningContentBlockDelta): void => {
            if (!reasoning) return
            const reasoningDelta: ReasoningContentDelta = { type: 'reasoningContentDelta' }
            if (reasoning.text) reasoningDelta.text = reasoning.text
            if (reasoning.signature) reasoningDelta.signature = reasoning.signature
            if (reasoning.redactedContent) reasoningDelta.redactedContent = reasoning.redactedContent

            if (Object.keys(reasoningDelta).length > 1) {
              events.push({ type: 'modelContentBlockDeltaEvent', delta: this._tagReasoning(reasoningDelta) })
            }
          },
          citation: (citation: BedrockCitationsDelta): void => {
            const location = citation.location ? this._mapBedrockCitationLocation(citation.location) : undefined
            if (!location) return
            events.push({
              type: 'modelContentBlockDeltaEvent',
              delta: {
                type: 'citationsDelta',
                citations: [
                  {
                    location,
                    sourceContent: (citation.sourceContent ?? []).map((sc) => ({ text: sc.text! })),
                    source: citation.source ?? '',
                    title: citation.title ?? '',
                  },
                ],
                content: [],
              },
            })
          },
        }

        for (const key in delta) {
          if (key in deltaHandlers) {
            const handlerKey = key as keyof typeof deltaHandlers
            // @ts-expect-error - We know the value type corresponds to the handler key.
            deltaHandlers[handlerKey](delta[handlerKey])
          } else {
            logger.warn(`delta_key=<${key}> | skipping unsupported delta key`)
          }
        }

        break
      }

      case 'contentBlockStop': {
        toolUseState.completed ||= toolUseState.open
        toolUseState.open = false
        events.push({
          type: 'modelContentBlockStopEvent',
        })
        break
      }

      case 'messageStop': {
        const data = eventData as BedrockMessageStopEvent

        const stopReasonRaw = ensureDefined(data.stopReason, 'messageStop.stopReason') as string
        stopReason = stopReasonRaw
        const event: ModelStreamEvent = {
          type: 'modelMessageStopEvent',
          stopReason: this._transformStopReason(stopReasonRaw, toolUseState.completed),
        }

        if (data.additionalModelResponseFields) {
          event.additionalModelResponseFields = data.additionalModelResponseFields
        }

        events.push(event)
        break
      }

      case 'metadata': {
        const data = eventData as BedrockConverseStreamMetadataEvent

        const event: ModelStreamEvent = {
          type: 'modelMetadataEvent',
        }

        if (data.usage) {
          event.usage = this._mapBedrockUsage(data.usage)
        }

        if (data.metrics) {
          event.metrics = {
            latencyMs: ensureDefined(data.metrics.latencyMs, 'metrics.latencyMs'),
          }
        }

        if (data.trace) {
          event.trace = data.trace
        }

        events.push(event)
        break
      }
      case 'internalServerException':
      case 'modelStreamErrorException':
      case 'serviceUnavailableException':
      case 'validationException': {
        throw eventData
      }
      case 'throttlingException': {
        const message = (eventData as { message?: string }).message ?? 'Request was throttled by the model provider'
        logger.debug(`throttled | error_message=<${message}>`)
        throw new ModelThrottledError(message, { cause: eventData })
      }
      default:
        // Log warning for unsupported event types (for forward compatibility)
        logger.warn(`event_type=<${eventType}> | unsupported bedrock event type`)
        break
    }

    return stopReason !== undefined ? { events, stopReason } : { events }
  }

  /**
   * Transforms a Bedrock stop reason into the SDK's format.
   *
   * @param stopReasonRaw - The raw stop reason string from Bedrock.
   * @param hasToolUse - Whether the response contains a complete tool use block.
   * @returns The transformed stop reason.
   */
  private _transformStopReason(stopReasonRaw: string, hasToolUse = false): StopReason {
    let mappedStopReason: StopReason

    if (stopReasonRaw in STOP_REASON_MAP) {
      mappedStopReason = STOP_REASON_MAP[stopReasonRaw as keyof typeof STOP_REASON_MAP]
    } else {
      const camelCaseReason = snakeToCamel(stopReasonRaw)
      logger.warn(
        `stop_reason=<${stopReasonRaw}>, fallback=<${camelCaseReason}> | unknown stop reason, converting to camelCase`
      )
      mappedStopReason = camelCaseReason
    }

    // Adjust for tool_use, which is sometimes incorrectly reported as end_turn
    if (mappedStopReason === 'endTurn' && hasToolUse) {
      mappedStopReason = 'toolUse'
      logger.warn('stop_reason=<end_turn> | adjusting to tool_use due to tool use in content blocks')
    }

    return mappedStopReason
  }

  /**
   * Maps a Bedrock object-key citation location to the SDK's type-field format.
   *
   * Bedrock uses object-key discrimination (`{ documentChar: { ... } }`) while the SDK uses
   * type-field discrimination (`{ type: 'documentChar', ... }`). Also normalizes Bedrock's
   * `searchResultLocation` key to the shorter `searchResult`.
   *
   * @param bedrockLocation - Bedrock citation location with object-key discrimination
   * @returns SDK CitationLocation with type field discrimination
   */
  private _mapBedrockCitationLocation(bedrockLocation: BedrockCitationLocation): CitationLocation | undefined {
    if (bedrockLocation.documentChar) {
      const loc = bedrockLocation.documentChar
      return { type: 'documentChar', documentIndex: loc.documentIndex!, start: loc.start!, end: loc.end! }
    }
    if (bedrockLocation.documentPage) {
      const loc = bedrockLocation.documentPage
      return { type: 'documentPage', documentIndex: loc.documentIndex!, start: loc.start!, end: loc.end! }
    }
    if (bedrockLocation.documentChunk) {
      const loc = bedrockLocation.documentChunk
      return { type: 'documentChunk', documentIndex: loc.documentIndex!, start: loc.start!, end: loc.end! }
    }
    if (bedrockLocation.searchResultLocation) {
      const loc = bedrockLocation.searchResultLocation
      return { type: 'searchResult', searchResultIndex: loc.searchResultIndex!, start: loc.start!, end: loc.end! }
    }
    if (bedrockLocation.web) {
      const loc = bedrockLocation.web
      return { type: 'web', url: loc.url!, ...(loc.domain && { domain: loc.domain }) }
    }
    logger.warn(`citation_location=<${JSON.stringify(bedrockLocation)}> | unknown citation location type`)
    return undefined
  }

  /**
   * Maps a Bedrock CitationsContentBlock to SDK CitationsBlockData.
   *
   * @param bedrockData - Bedrock CitationsContentBlock
   * @returns SDK CitationsBlockData with type-field CitationLocations
   */
  private _mapBedrockCitationsData(bedrockData: BedrockCitationsContentBlock): CitationsBlockData {
    return {
      citations: (bedrockData.citations ?? [])
        .map((citation) => {
          const location = citation.location ? this._mapBedrockCitationLocation(citation.location) : undefined
          if (!location) return undefined
          return {
            source: citation.source ?? '',
            title: citation.title ?? '',
            sourceContent: (citation.sourceContent ?? []).map((sc) => ({ text: sc.text! })),
            location,
          }
        })
        .filter((c) => c !== undefined),
      content: (bedrockData.content ?? []).map((gc) => ({ text: gc.text! })),
    }
  }

  /**
   * Maps an SDK Citation to Bedrock's Citation format.
   *
   * @param citation - SDK Citation with type-field location
   * @returns Bedrock Citation with object-key location
   */
  private _mapCitationToBedrock(citation: Citation): BedrockCitation {
    return {
      location: this._mapCitationLocationToBedrock(citation.location),
      sourceContent: citation.sourceContent.map((sc) => ({ text: sc.text })),
      // An empty source marks one Bedrock never returned (e.g. document citations), and Bedrock
      // rejects `source` on those locations while requiring it on search-result locations.
      ...(citation.source && { source: citation.source }),
      title: citation.title,
    }
  }

  /**
   * Maps an SDK CitationLocation to Bedrock's object-key format.
   *
   * @param location - SDK CitationLocation with type field
   * @returns Bedrock CitationLocation with object-key discrimination
   */
  private _mapCitationLocationToBedrock(location: CitationLocation): BedrockCitationLocation {
    switch (location.type) {
      case 'documentChar': {
        const { type: _, ...fields } = location
        return { documentChar: fields }
      }
      case 'documentPage': {
        const { type: _, ...fields } = location
        return { documentPage: fields }
      }
      case 'documentChunk': {
        const { type: _, ...fields } = location
        return { documentChunk: fields }
      }
      case 'searchResult': {
        const { type: _, ...fields } = location
        return { searchResultLocation: fields }
      }
      case 'web':
        return { web: { url: location.url, ...(location.domain && { domain: location.domain }) } }
      default:
        return location as unknown as BedrockCitationLocation
    }
  }

  /**
   * Recursively check a guardrail trace assessment for any detected-and-blocked policy.
   *
   * Bedrock reports guardrail_intervened for both BLOCKED and ANONYMIZED (masking) actions, so
   * the trace is the only signal that distinguishes them: only BLOCKED entries warrant
   * SDK-level redaction — masked spans have already been substituted in place server-side.
   *
   * @param guardrailData - The guardrail trace assessment
   * @returns True if any assessment contains action='BLOCKED' with detected=true
   */
  private _hasBlockedGuardrailPolicy(guardrailData: GuardrailTraceAssessment): boolean {
    const visit = (value: unknown): boolean => {
      if (value === null || value === undefined) return false
      if (Array.isArray(value)) return value.some(visit)
      if (typeof value !== 'object') return false
      const record = value as Record<string, unknown>
      if (record.action === 'BLOCKED' && record.detected === true) return true
      return Object.values(record).some(visit)
    }
    return visit(guardrailData)
  }

  /**
   * Generate redaction events based on guardrail configuration.
   *
   * @param guardrailData - The guardrail trace assessment data
   * @returns Array of redaction events to emit
   */
  private _generateRedactionEvents(guardrailData: GuardrailTraceAssessment): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = []
    const redaction = this._config.guardrailConfig?.redaction

    // Default: redact input is true unless explicitly set to false
    if (redaction?.input !== false) {
      logger.debug('redacting input due to guardrail')
      events.push({
        type: 'modelRedactionEvent',
        inputRedaction: {
          replaceContent: redaction?.inputMessage ?? DEFAULT_REDACT_INPUT_MESSAGE,
        },
      })
    }

    // Only redact output if explicitly enabled
    if (redaction?.output) {
      logger.debug('redacting output due to guardrail')
      const outputRedactionEvent: ModelStreamEvent = {
        type: 'modelRedactionEvent',
        outputRedaction: {
          replaceContent: redaction?.outputMessage ?? DEFAULT_REDACT_OUTPUT_MESSAGE,
        },
      }

      // Include the original model output if available
      if (guardrailData.modelOutput && guardrailData.modelOutput.length > 0) {
        outputRedactionEvent.outputRedaction!.redactedContent = guardrailData.modelOutput.join('')
      }

      events.push(outputRedactionEvent)
    }

    return events
  }
}

/** Builds the Converse outputConfig that constrains the response to the schema. */
function nativeOutputConfig(schema: z.ZodSchema): OutputConfig {
  const nativeSchema = toNativeOutputSchema(zodSchemaToJsonSchema(schema))
  return {
    textFormat: {
      type: 'json_schema',
      structure: { jsonSchema: { schema: JSON.stringify(nativeSchema), name: STRUCTURED_OUTPUT_TOOL_NAME } },
    },
  }
}

/**
 * Records a structured output rejection, so the request should be resent with the next mechanism.
 *
 * @returns True if the rejection was recorded; false if the error is unrelated and should surface unchanged
 */
function recordRejectedMechanism(
  error: unknown,
  mechanism: StructuredOutputMechanism,
  modelId: string,
  schema: z.ZodSchema
): boolean {
  if (!(error instanceof Error) || error.name !== 'ValidationException') return false
  return handleRejectedMechanism('bedrock', modelId, mechanism, schema, error.message)
}

/**
 * Return the request with stale thinking blocks dropped, or undefined if it cannot change.
 *
 * @param request - The Bedrock request
 * @returns The request with drop_block and its beta, or undefined
 */
function requestWithDropBlock(request: ConverseStreamCommandInput): ConverseStreamCommandInput | undefined {
  const fields = request.additionalModelRequestFields ?? {}
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return undefined
  const toolChoice = request.toolConfig?.toolChoice
  const thinking = thinkingWithDropBlock(fields.thinking, !!toolChoice && ('any' in toolChoice || 'tool' in toolChoice))
  if (!thinking) return undefined
  const betas = Array.isArray(fields.anthropic_beta) ? fields.anthropic_beta : []
  const anthropicBeta = betas.includes(THINKING_BINDING_BETA) ? betas : [...betas, THINKING_BINDING_BETA]
  return { ...request, additionalModelRequestFields: { ...fields, anthropic_beta: anthropicBeta, thinking } }
}

/**
 * Whether Converse refused the request because the model takes no cache points at all.
 *
 * @param error - The error the request failed with
 * @returns True for a refusal of every cache point
 */
function isCachePointsRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'AccessDeniedException' &&
    error.message.includes(CACHE_POINTS_REFUSED_MESSAGE)
  )
}

/**
 * Return the request with every cache point removed from the system prompt, messages and tool definitions, or
 * undefined if it carries none.
 *
 * @param request - The Bedrock request
 * @returns The request without cache points, or undefined
 */
function requestWithoutCachePoints(request: ConverseStreamCommandInput): ConverseStreamCommandInput | undefined {
  const { system, messages, toolConfig } = request
  const blocks = [
    ...(system ?? []),
    ...(toolConfig?.tools ?? []),
    ...(messages ?? []).flatMap((message) => message.content ?? []),
  ]
  if (!blocks.some(isCachePoint)) return undefined
  const stripped = { ...request }
  if (system) {
    stripped.system = system.filter((block) => !isCachePoint(block))
  }
  if (messages) {
    stripped.messages = messages.map((message) => ({
      ...message,
      content: message.content?.filter((block) => !isCachePoint(block)),
    }))
  }
  if (toolConfig?.tools) {
    stripped.toolConfig = { ...toolConfig, tools: toolConfig.tools.filter((tool) => !isCachePoint(tool)) }
  }
  return stripped
}

function isCachePoint(block: object): boolean {
  return 'cachePoint' in block
}

/**
 * Return the strict-mode copy of a tool's input schema, warning once per tool when it still uses
 * keywords Bedrock's strict mode rejects.
 */
function toStrictInputSchema(toolName: string, inputSchema: JSONSchema): JSONSchema {
  const strictSchema = ensureStrictJsonSchema(inputSchema)
  const unsupported = findUnsupportedStrictKeywords(strictSchema)
  if (unsupported.length > 0) {
    warnOnce(
      logger,
      `tool=<${toolName}>, keywords=<${unsupported.join(',')}> | tool schema uses keywords bedrock strict mode rejects, request may fail`
    )
  }
  return strictSchema
}

interface BedrockClientBuildOptions {
  region?: string | undefined
  client?: BedrockClient | undefined
  clientConfig?: BedrockRuntimeClientConfig | undefined
  apiKey?: string | undefined
  requestTimeout?: number | undefined
}

/**
 * Ensures client-construction options are not combined with a pre-built `client`.
 */
function validateBedrockClientOptions({
  region,
  client,
  clientConfig,
  apiKey,
  requestTimeout,
}: BedrockClientBuildOptions): void {
  if (!client) return
  const hasClientOptions =
    region !== undefined ||
    apiKey !== undefined ||
    requestTimeout !== undefined ||
    Object.keys(clientConfig ?? {}).length > 0
  if (hasClientOptions) {
    throw new Error(
      "'region', 'clientConfig', 'requestTimeout', and 'apiKey' cannot be combined with a pre-built 'client'."
    )
  }
}

/**
 * Constructs and configures the default `BedrockRuntimeClient`.
 */
function createBedrockRuntimeClient({
  region,
  clientConfig,
  apiKey,
  requestTimeout,
}: Omit<BedrockClientBuildOptions, 'client'>): BedrockRuntimeClient {
  const customUserAgent = clientConfig?.customUserAgent
    ? `${clientConfig.customUserAgent} strands-agents-ts-sdk`
    : 'strands-agents-ts-sdk'

  const requestHandler = withDefaultRequestTimeout(clientConfig?.requestHandler, requestTimeout)
  const client = new BedrockRuntimeClient({
    ...(clientConfig ?? {}),
    requestHandler,
    // region takes precedence over clientConfig
    ...(region ? { region } : {}),
    customUserAgent,
  })
  applyAbortAwareBrowserRequestHandler(client.config, requestHandler)

  if (apiKey) {
    applyApiKey(client, apiKey)
  }

  applyDefaultRegion(client.config)
  return client
}

/**
 * Checks whether a client exposes an AWS SDK async `config.region` provider.
 */
function hasRegionProvider(client: unknown): client is { config: { region: () => Promise<string> } } {
  if (typeof client !== 'object' || client === null || !('config' in client)) return false
  const config = client.config
  return typeof config === 'object' && config !== null && 'region' in config && typeof config.region === 'function'
}

/**
 * Extracts a string message from a raw string, `Error`, or message-bearing error object.
 */
function extractErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return undefined
}

/**
 * Merges a default request timeout into the caller's requestHandler options.
 *
 * The SDK's `requestHandler` slot accepts either a constructed handler instance
 * or an options bag that the SDK uses to build its default handler. We only
 * inject a timeout in the options-bag case: a handler instance has its timeouts
 * baked in at construction time, so we pass it through untouched and warn if a
 * `requestTimeout` was given that the instance cannot honour.
 *
 * Precedence: the `requestTimeout` option, then `requestHandler.requestTimeout`, then the default.
 */
function withDefaultRequestTimeout(
  handler: BedrockRuntimeClientConfig['requestHandler'],
  requestTimeout?: number
): NonNullable<BedrockRuntimeClientConfig['requestHandler']> {
  if (!isRequestHandlerInstance(handler)) {
    const options = (handler ?? {}) as { requestTimeout?: number; [key: string]: unknown }
    // Use `??` rather than spread order so an explicit `requestTimeout: undefined` still gets
    // the default (spread would otherwise overwrite the default with `undefined`, disabling it).
    return { ...options, requestTimeout: requestTimeout ?? options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS }
  }
  if (requestTimeout !== undefined) {
    logger.warn(
      `request_timeout=<${requestTimeout}> | requestTimeout is ignored when clientConfig.requestHandler is a handler instance`
    )
  }
  return handler
}

/**
 * Whether the `requestHandler` slot holds a constructed handler instance rather than an options bag.
 * Mirrors the SDK's own discriminator — see `NodeHttp2Handler.create` in `@smithy/node-http-handler`.
 */
function isRequestHandlerInstance(
  handler: BedrockRuntimeClientConfig['requestHandler']
): handler is NonNullable<BedrockRuntimeClientConfig['requestHandler']> {
  return typeof (handler as { handle?: unknown } | undefined)?.handle === 'function'
}

/**
 * Replaces the AWS browser default WebSocket wrapper for this model's HTTPS
 * requests. The wrapper drops HttpHandlerOptions when delegating to fetch, so
 * abortSignal never reaches the transport. Node defaults and caller-provided
 * handler instances are left unchanged.
 */
function applyAbortAwareBrowserRequestHandler(
  config: BedrockRuntimeClientResolvedConfig,
  requestHandler: NonNullable<BedrockRuntimeClientConfig['requestHandler']>
): void {
  if (typeof (requestHandler as { handle?: unknown }).handle === 'function') {
    return
  }
  if (config.requestHandler?.metadata?.handlerProtocol !== 'websocket/h1.1') {
    return
  }
  config.requestHandler = new FetchHttpHandler(requestHandler as FetchHttpHandlerOptions)
}

/**
 * Adds middleware to override the Authorization header with a Bearer token.
 * Runs after SigV4 signing to replace the signature with the API key.
 *
 * @param client - BedrockRuntimeClient instance
 * @param apiKey - Bedrock API key
 */
function applyApiKey(client: BedrockRuntimeClient, apiKey: string): void {
  client.middlewareStack.add(
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    (next) => async (args) => {
      const request = args.request as { headers: Record<string, string> }
      request.headers['authorization'] = `Bearer ${apiKey}`
      return next(args)
    },
    {
      step: 'finalizeRequest',
      priority: 'low',
      name: 'bedrockApiKeyMiddleware',
    }
  )
}

/**
 * What region is used for the BedrockConfiguration can't be known at construction-time so to apply a default
 * we have to use an async function to intercept "Region is missing" errors and then apply our default (this
 * is actually how many bedrock configuration parameters are implemented).
 *
 * We need to override both region & useFipsEndpoint because the region is used in both of those places:
 * https://github.com/smithy-lang/smithy-typescript/blob/e11f7499c1bad30a515217f82a07b9e3e69a1f60/packages/config-resolver/src/regionConfig/resolveRegionConfig.ts#L42
 *
 * We do this unconditionally so that if a region is updated dynamically (environment variable or profile value) we
 * also pick up those changes and stop applying the default.
 */
function applyDefaultRegion(config: BedrockRuntimeClientResolvedConfig): void {
  // Bind original region function and wrap with error handling
  const originalRegion = config.region.bind(config)
  config.region = async (): Promise<string> => {
    try {
      return await originalRegion()
    } catch (error) {
      // Note: it was observed that the browser version of the BedrockClient
      // uses a string instead of an error object - thus the normalizeError call
      if (normalizeError(error).message === 'Region is missing') {
        return MODEL_DEFAULTS.bedrock.region
      }

      throw error
    }
  }

  // Bind original useFipsEndpoint function and wrap with error handling
  const originalUseFipsEndpoint = config.useFipsEndpoint.bind(config)
  config.useFipsEndpoint = async (): Promise<boolean> => {
    try {
      return await originalUseFipsEndpoint()
    } catch (error) {
      // Note: it was observed that the browser version of the BedrockClient
      // uses a string instead of an error object - thus the normalizeError call
      if (normalizeError(error).message === 'Region is missing') {
        return DEFAULT_BEDROCK_REGION_SUPPORTS_FIP
      }
      throw error
    }
  }
}

interface AwsSdkErrorShape {
  name?: unknown
  code?: unknown
  cause?: unknown
  $metadata?: { httpStatusCode?: unknown }
  $retryable?: { throttling?: unknown }
}

/**
 * Maps Bedrock client and stream errors into SDK error subclasses.
 *
 * @param unknownError - Error thrown while sending the request or reading the stream
 * @returns The mapped SDK error, or the normalized original error
 */
function translateBedrockError(unknownError: unknown): Error {
  if (unknownError instanceof ModelError) {
    return unknownError
  }

  const error = normalizeError(unknownError)

  if (isBedrockContextWindowOverflow(unknownError)) {
    return new ContextWindowOverflowError(extractErrorMessage(unknownError) ?? error.message, { cause: unknownError })
  }

  if (isBedrockThrottlingError(unknownError)) {
    const message = error.message || 'Request was throttled by the model provider'
    logger.debug(`throttled | error_message=<${message}>`)
    return new ModelThrottledError(message, { cause: unknownError })
  }

  if (isBedrockNetworkError(unknownError)) {
    const message = error.message || 'Network connection to the model provider failed'
    logger.debug(`network_error | error_message=<${message}>`)
    return new ModelNetworkError(message, { cause: unknownError })
  }

  return error
}

/**
 * Whether an AWS SDK error represents a Bedrock throttling response.
 *
 * @param error - The thrown error value
 * @returns True when the error indicates throttling or HTTP 429
 */
function isBedrockThrottlingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, $metadata, $retryable } = error as AwsSdkErrorShape
  return (
    (typeof name === 'string' && BEDROCK_THROTTLING_ERROR_NAMES.has(name)) ||
    $metadata?.httpStatusCode === 429 ||
    $retryable?.throttling === true
  )
}

/**
 * Whether a ConverseStream error is Bedrock's content filter blocking the model's output.
 *
 * @param error - Error thrown while reading the stream
 * @returns True for a validationException carrying the content-filter message
 */
function isContentFilterStreamError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, message } = error as { name?: unknown; message?: unknown }
  return (
    typeof name === 'string' &&
    name.toLowerCase() === 'validationexception' &&
    typeof message === 'string' &&
    message.includes(BEDROCK_CONTENT_FILTER_STREAM_ERROR_MESSAGE)
  )
}

/**
 * Whether a text block is still open after this ConverseStream chunk.
 * Citations arrive as deltas inside a text block. Tool use and reasoning blocks never count as open text.
 *
 * @param chunk - Bedrock stream chunk
 * @param wasOpen - Whether a text block was open before this chunk
 * @returns Whether a text block is open after this chunk
 */
function isTextBlockOpen(chunk: ConverseStreamOutput, wasOpen: boolean): boolean {
  if (chunk.contentBlockDelta) {
    const delta = chunk.contentBlockDelta.delta ?? {}
    return 'text' in delta || 'citation' in delta
  }
  if (chunk.contentBlockStart || chunk.contentBlockStop) return false
  return wasOpen
}

/**
 * Whether an error represents a transport-level timeout or network connection failure.
 *
 * @param error - The thrown error value
 * @param depth - Recursion depth for inspecting nested `cause` chains
 * @returns True when the error or its cause chain indicates a network failure
 */
function isBedrockNetworkError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false
  const { name, code, cause } = error as AwsSdkErrorShape
  if (name === 'AbortError') return false
  if (isFetchNetworkError(error)) return true
  if (typeof name === 'string' && BEDROCK_NETWORK_ERROR_NAMES.has(name)) return true
  if (typeof code === 'string' && (BEDROCK_NETWORK_ERROR_CODES.has(code) || code.startsWith('UND_ERR_'))) return true
  return cause !== undefined && isBedrockNetworkError(cause, depth + 1)
}
