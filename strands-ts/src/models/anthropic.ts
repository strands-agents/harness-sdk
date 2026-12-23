import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { VERSION as ANTHROPIC_SDK_VERSION } from '@anthropic-ai/sdk/version'
import {
  Model,
  type BaseModelConfig,
  type CountTokensOptions,
  type StreamOptions,
  type SummarizeOptions,
  resolveConfigMetadata,
  resolveMaxTokens,
  resolveCacheSections,
  limitCachePoints,
  type CacheConfig,
  type CacheSection,
  type ResolvedCacheSection,
} from '../models/model.js'
import {
  THINKING_BINDING_BETA,
  isThinkingBindingError,
  recordStaleThinking,
  replayedThinkingKeys,
  thinkingWithDropBlock,
} from './thinking-binding.js'
import {
  handleRejectedMechanism,
  structuredOutputMechanisms,
  toNativeOutputSchema,
  type StructuredOutputMechanism,
} from './native-output.js'
import { zodSchemaToJsonSchema } from '../tools/zod-utils.js'
import { loaderFor, loaderListing, SEARCH_TOOLS_TOOL_NAME, withToolListing } from '../tools/search-tools.js'
import type { ToolSpec } from '../tools/types.js'
import { bedrockModelInfo } from './bedrock-model-info.js'
import { acceptsMimeType, lookupModelInfo, ModelInfo } from './model-info.js'
import { withToolReferenceText } from './tool-references.js'
import { Message, ServerToolBlock, SummaryBlock } from '../types/messages.js'
import type { ContentBlock, SystemPrompt, ToolResultContent } from '../types/messages.js'
import type { JSONValue } from '../types/json.js'
import type { ModelStreamEvent, ReasoningContentDelta, Usage } from '../models/streaming.js'
import { createEmptyUsage } from '../models/streaming.js'
import { sumUsage, type SummarizeResult } from './summarize.js'
import { ContextWindowOverflowError, ModelError, ModelThrottledError, normalizeError } from '../errors.js'
import type { Citation } from '../types/citations.js'
import type { ImageBlock, DocumentBlock } from '../types/media.js'
import { encodeBase64, decodeBase64 } from '../types/media.js'
import { logger } from '../logging/logger.js'
import { warnOnce } from '../logging/warn-once.js'
import {
  DEFAULT_CONTEXT_WINDOW_LIMIT,
  MODEL_DEFAULTS,
  defaultMaxTokensWarningMessage,
  defaultModelWarningMessage,
} from './defaults.js'

// Union of overflow phrases observed across Anthropic responses, matched
// case-insensitively. Kept in lowercase so the comparison is a single
// ``toLowerCase`` on the error message.
const CONTEXT_WINDOW_OVERFLOW_ERRORS = [
  'prompt is too long',
  'max_tokens exceeded',
  'input too long',
  'input is too long',
  'input length exceeds context window',
  'input and output tokens exceed your context limit',
  'too much media',
  'too many images and documents',
]
// Content blocks for tools Anthropic executes server side. They have no toolUse/toolResult equivalent
// (the agent never runs them), so they are not streamed, but for tool search's, which ServerToolCollector keeps.
const SERVER_TOOL_BLOCK_TYPES = new Set([
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'container_upload',
  'mcp_tool_result',
  'mcp_tool_use',
  'server_tool_use',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
])

// Anthropic pauses a long server-side tool turn with stop_reason=pause_turn and expects the paused
// assistant message to be sent back as-is to resume it. Bounds how many times stream() does so.
const MAX_PAUSE_TURN_CONTINUATIONS = 10

/**
 * `ephemeral` is the only cache type the Anthropic API supports.
 */
const ANTHROPIC_CACHE_TYPE = 'ephemeral' as const

/**
 * Beta that lets a mid-conversation system message carry `clear_at`.
 *
 * @see https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
 */
const TURN_SCOPED_SYSTEM_BETA = 'mid-conversation-system-clear-at-2026-08-21'

/**
 * A system message cleared at the next user message. Declared here because the SDK types lack `clear_at`, and
 * because `MessageParam` is an interface before SDK 1.x and a union from it.
 */
interface TurnScopedSystemMessage {
  role: 'system'
  content: Anthropic.TextBlockParam[]
  clear_at: 'next_user_message'
}
// The media types this provider's formatter sends; it raises on any other media block.
const SENDABLE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/csv',
  'text/html',
  'text/markdown',
  'text/plain',
]
const TEXT_FILE_FORMATS = ['txt', 'md', 'markdown', 'csv', 'json', 'xml', 'html', 'yml', 'yaml', 'js', 'ts', 'py']

// API version 2026-10-21 removed the sampling params and rejects document blocks in assistant messages.
// @see https://platform.claude.com/docs/en/api/migration-2026-10-21
const SAMPLING_PARAMS_REMOVED_VERSION = '2026-10-21'
const REMOVED_SAMPLING_PARAMS = ['temperature', 'top_p', 'top_k']
// InvokeModel on bedrock-runtime takes its own API version in the body, which still accepts the sampling params.
// An `anthropic_version` set in `params` wins.
const BEDROCK_INVOKE_MODEL_API_VERSION = 'bedrock-2023-05-31'
const BEDROCK_THROTTLING_EVENTS = ['throttlingException', 'serviceUnavailableException']
const THROTTLING_STATUSES = [429, 529]
const THROTTLING_ERROR_TYPES = [...BEDROCK_THROTTLING_EVENTS, 'overloaded_error']

// An `AnthropicBedrock` client (bedrock-runtime InvokeModel), found without importing the optional
// `@anthropic-ai/bedrock-sdk`: by class name, or by its bedrock-runtime base URL when a bundler renamed the class.
// The Mantle client is a separate class on a bedrock-mantle host and takes the Anthropic API versions.
function isBedrockRuntimeClient(client: unknown): boolean {
  for (let proto = Object.getPrototypeOf(client); proto; proto = Object.getPrototypeOf(proto)) {
    if ((proto as { constructor?: { name?: string } }).constructor?.name === 'AnthropicBedrock') return true
  }
  const baseURL = (client as { baseURL?: unknown } | null)?.baseURL
  return typeof baseURL === 'string' && /\bbedrock-runtime\./.test(baseURL)
}

/**
 * The `max_tokens` set through `params`, which counts as configured because it overrides `maxTokens` on the wire.
 *
 * @param config - The model config
 * @returns `params.max_tokens`, or undefined when it is not a number
 */
function paramsMaxTokens(config: AnthropicModelConfig): number | undefined {
  const maxTokens = config.params?.max_tokens
  return typeof maxTokens === 'number' ? maxTokens : undefined
}

/**
 * Validates that `anthropicTools` does not contain function tool definitions.
 *
 * @param anthropicTools - The configured server-side tools
 * @throws Error - When an entry carries an `input_schema`
 */
function validateAnthropicTools(anthropicTools: Anthropic.ToolUnion[]): void {
  for (const tool of anthropicTools) {
    if ('input_schema' in tool) {
      throw new Error(
        'anthropicTools should not contain function tool definitions. Use the standard tools interface for ' +
          'function calling tools. anthropicTools is reserved for Anthropic server-side tools like web_search, ' +
          'web_fetch, and code_execution.'
      )
    }
  }
}

/**
 * Formats tool specs as function tools, each deferred one with `defer_loading`. The `listing` of the deferred tools
 * goes in the loader's description, since the API hides them until they are loaded.
 */
function formatFunctionTools(
  toolSpecs: ToolSpec[],
  deferredTools: ReadonlySet<string>,
  loader: string | undefined,
  listing: string | undefined
): Anthropic.Tool[] {
  return toolSpecs.map((tool) => ({
    name: tool.name,
    description: tool.name === loader && listing ? withToolListing(tool.description, listing) : tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    ...(deferredTools.has(tool.name) && { defer_loading: true }),
  }))
}

/** The provider's tool search, which takes natural-language queries. */
const TOOL_SEARCH_TOOL: Anthropic.ToolSearchToolBm25_20251119 = {
  type: 'tool_search_tool_bm25_20251119',
  name: 'tool_search_tool_bm25',
}

/** Names the API gives its tool search tools in `server_tool_use` blocks. */
const TOOL_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(['tool_search_tool_bm25', 'tool_search_tool_regex'])

/** How a request sends its deferred tools. */
interface DeferredToolsRequest {
  /** The request's tool specs, the loader left out where the provider's tool search takes its place. */
  readonly toolSpecs: ToolSpec[]
  /** The tools sent with `defer_loading`. */
  readonly deferredTools: ReadonlySet<string>
  /** The listing of the deferred tools for the loader's description. */
  readonly loaderListing?: string
  /** The listing of the deferred tools for the system prompt, for the provider's tool search. */
  readonly systemListing?: string
  /** The server tools the deferred tools need: the provider's tool search, or none. */
  readonly serverTools: readonly Anthropic.ToolUnion[]
}

/** These server tools, without a tool search when the caller configured one, since a request takes one. */
function withoutConfigured(
  needed: readonly Anthropic.ToolUnion[],
  configured: readonly Anthropic.ToolUnion[]
): readonly Anthropic.ToolUnion[] {
  return configured.some(isToolSearchTool) ? needed.filter((tool) => !isToolSearchTool(tool)) : needed
}

/** Whether a server tool is one of the provider's tool search tools. */
function isToolSearchTool(tool: Anthropic.ToolUnion): boolean {
  return 'type' in tool && typeof tool.type === 'string' && tool.type.startsWith('tool_search_tool_')
}

/** The system prompt with the listing of the deferred tools after it, for the provider's tool search to find. */
function withSystemToolListing(
  system: string | Anthropic.TextBlockParam[] | undefined,
  listing: string
): string | Anthropic.TextBlockParam[] {
  const text = `Tools you can search for and load:\n${listing}`
  if (system === undefined) return text
  const blocks = typeof system === 'string' ? [{ type: 'text' as const, text: system }] : system
  return [...blocks, { type: 'text', text }]
}

/**
 * The messages with each tool search result from this API naming only tools the request lists, since the API rejects
 * a reference to any other.
 */
function withListedToolSearchResults(messages: Message[], listed: ReadonlySet<string>): Message[] {
  const unlisted = (block: ContentBlock): block is ServerToolBlock =>
    isAnthropicServerTool(block) && block.loadedTools.some((name) => !listed.has(name))
  if (!messages.some((message) => message.content.some(unlisted))) return messages
  return messages.map((message) =>
    message.content.some(unlisted)
      ? new Message({
          role: message.role,
          content: message.content.map((block) => (unlisted(block) ? listedToolSearchResult(block, listed) : block)),
          trackingId: message.trackingId,
          ...(message.metadata !== undefined && { metadata: message.metadata }),
        })
      : message
  )
}

/** A tool search result citing only the listed tools. */
function listedToolSearchResult(block: ServerToolBlock, listed: ReadonlySet<string>): ServerToolBlock {
  const data = block.providerData.data as unknown as Anthropic.ToolSearchToolResultBlockParam
  const content = data.content as Anthropic.ToolSearchToolSearchResultBlockParam
  const references = content.tool_references.filter((reference) => listed.has(reference.tool_name))
  const listedData = { ...data, content: { ...content, tool_references: references } }
  return new ServerToolBlock({
    loadedTools: references.map((reference) => reference.tool_name),
    providerData: { ...block.providerData, data: listedData as unknown as { [key: string]: JSONValue } },
  })
}

/**
 * A server tool block as this API sent it, or undefined for another provider's. Only a model that defers tools natively
 * gets one back, since only such a model has the provider's tool search.
 */
function formatServerTool(block: ServerToolBlock, nativeDeferral: boolean): Anthropic.ContentBlockParam | undefined {
  return nativeDeferral && isAnthropicServerTool(block)
    ? (block.providerData.data as unknown as Anthropic.ContentBlockParam)
    : undefined
}

/** Whether a block is a server tool block this API wrote. */
function isAnthropicServerTool(block: ContentBlock): block is ServerToolBlock {
  return block.type === 'serverToolBlock' && block.providerData.provider === 'anthropic'
}

/**
 * The server tool blocks of a stream. The provider's tool search blocks are collected whole, so each reaches the
 * history: the call, whose input streams in parts, and the result, which names the tools it loaded. Every other one is
 * left out, since it has no toolUse/toolResult equivalent and the agent never runs the tool.
 */
class ServerToolCollector {
  private readonly _skipped = new Set<number>()
  private readonly _collected = new Map<number, { block: Record<string, unknown>; input: string }>()
  private readonly _logSkipped: (block: { type: string; content?: unknown }) => void
  private readonly _modelId: string

  /**
   * @param modelId - The model whose response it is, recorded on each block
   * @param logSkipped - Logs a server tool block that is left out
   */
  constructor(modelId: string, logSkipped: (block: { type: string; content?: unknown }) => void) {
    this._modelId = modelId
    this._logSkipped = logSkipped
  }

  /** Takes the block at this index when it is a server tool block, and reports whether it is. */
  start(index: number, block: { type: string; name?: string; content?: unknown }): boolean {
    const isSearchCall = block.type === 'server_tool_use' && TOOL_SEARCH_TOOL_NAMES.has(block.name ?? '')
    if (isSearchCall || block.type === 'tool_search_tool_result') {
      this._collected.set(index, { block: block as unknown as Record<string, unknown>, input: '' })
      return true
    }
    if (!SERVER_TOOL_BLOCK_TYPES.has(block.type)) return false
    this._skipped.add(index)
    this._logSkipped(block)
    return true
  }

  /** Takes a delta of the server tool block at this index, and reports whether there is one. */
  delta(index: number, delta: { type: string; partial_json?: string }): boolean {
    const collected = this._collected.get(index)
    if (collected && delta.type === 'input_json_delta') collected.input += delta.partial_json ?? ''
    return collected !== undefined || this._skipped.has(index)
  }

  /**
   * The events of the server tool block at this index once it stops: none for one left out, and undefined when the
   * block is not a server tool's.
   */
  stop(index: number): ModelStreamEvent[] | undefined {
    if (this._skipped.delete(index)) return []
    const collected = this._collected.get(index)
    if (!collected) return undefined
    this._collected.delete(index)
    const { block, input } = collected
    const data = (block.type === 'server_tool_use' ? { ...block, input: input ? JSON.parse(input) : {} } : block) as {
      [key: string]: JSONValue
    }
    const providerData = { provider: 'anthropic', modelId: this._modelId, data }
    return [
      { type: 'modelContentBlockStartEvent' },
      {
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'serverToolDelta', loadedTools: loadedByToolSearch(block) ?? [], providerData },
      },
      { type: 'modelContentBlockStopEvent' },
    ]
  }
}

/**
 * The tools a tool search result loaded, or undefined for the call or a failed search. A result this can't read names
 * is logged, since its loads then don't reach a model the conversation switches to.
 */
function loadedByToolSearch(block: Record<string, unknown>): string[] | undefined {
  if (block.type !== 'tool_search_tool_result') return undefined
  const content = block.content as { type?: string; tool_references?: { tool_name?: unknown }[] } | undefined
  if (content?.type === 'tool_search_tool_result_error') return undefined
  const references = content?.type === 'tool_search_tool_search_result' ? (content.tool_references ?? []) : undefined
  const names = (references ?? []).flatMap((reference) =>
    typeof reference.tool_name === 'string' ? [reference.tool_name] : []
  )
  if (references === undefined || names.length < references.length) {
    warnOnce(
      logger,
      `provider=<anthropic>, content_type=<${content?.type}> | tool search result names tools in a shape the sdk ` +
        'does not read | its loads are not tracked'
    )
  }
  return references === undefined ? undefined : names
}

/** A server tool's `name`, or its `type` for a toolset, which has none. */
function serverToolName(tool: Anthropic.ToolUnion): string {
  // The cast keeps 0.x compiling, where every ToolUnion member has a name and the else branch is `never`.
  return 'name' in tool ? tool.name : (tool as { type: string }).type
}

/**
 * Copies the numeric fields of an Anthropic usage object; `null` fields leave the existing value in place.
 */
function mergeUsage(target: Record<string, number>, source: object): void {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number') target[key] = value
  }
}

/** The stream options to format the request with: the requested ones, or auto when the mechanism does not force. */
function mechanismOptions(
  options: StreamOptions | undefined,
  mechanism: StructuredOutputMechanism | undefined
): StreamOptions | undefined {
  if (mechanism !== 'native' && mechanism !== 'auto') return options
  return { ...options, toolChoice: { auto: {} } }
}

/**
 * Constrains the response to the schema, keeping other `output_config` settings.
 *
 * `tool_choice` none keeps the tools array unchanged while ruling out tool calls, so the response is the JSON object.
 */
function withNativeOutput(
  request: Anthropic.MessageStreamParams,
  mechanism: StructuredOutputMechanism | undefined,
  options: StreamOptions | undefined
): Anthropic.MessageStreamParams {
  if (mechanism !== 'native' || !options?.structuredOutputSchema) return request
  const schema = toNativeOutputSchema(
    zodSchemaToJsonSchema(options.structuredOutputSchema)
  ) as Anthropic.JSONOutputFormat['schema']
  return {
    ...request,
    tool_choice: { type: 'none' },
    output_config: { ...request.output_config, format: { type: 'json_schema', schema } },
  }
}

/**
 * Drops `cache_control` marks over the request's limit, the earliest first. A dropped mark leaves a copy of its
 * block, so a block the caller passed in through `params` is never changed.
 *
 * @param request - The formatted request, modified in place.
 * @param defaultToolsPoint - Whether the tools cache point is one the caller never configured.
 */
function limitAnthropicCachePoints(request: Anthropic.MessageStreamParams, defaultToolsPoint: boolean): void {
  type Part = { cache_control?: unknown }
  const system = Array.isArray(request.system) ? request.system : []
  const contents = request.messages.map((message) => (Array.isArray(message.content) ? message.content : []))
  const limited = limitCachePoints<Part>(
    [(request.tools ?? []) as Part[], system as Part[], ...(contents as Part[][])],
    2,
    (part) => part.cache_control !== undefined && part.cache_control !== null,
    (part) => (part.cache_control as { ttl?: string }).ttl,
    ({ cache_control: _dropped, ...rest }) => rest,
    defaultToolsPoint
  )
  if (!limited) return
  if (request.tools) request.tools = limited[0] as NonNullable<Anthropic.MessageStreamParams['tools']>
  if (Array.isArray(request.system)) request.system = limited[1] as Anthropic.TextBlockParam[]
  request.messages = request.messages.map((message, index) =>
    Array.isArray(message.content) ? ({ ...message, content: limited[index + 2] } as Anthropic.MessageParam) : message
  )
}

/** Whether the request forces a tool call, which rules thinking out. */
function isToolForced(request: Anthropic.MessageStreamParams): boolean {
  return request.tool_choice?.type === 'any' || request.tool_choice?.type === 'tool'
}

/**
 * The provider's error text. The SDK's error message is the JSON-encoded response body, which escapes quotes in the
 * text, so the body's own message is read when present.
 */
function apiErrorMessage(error: unknown): string {
  const message = (error as { error?: { error?: { message?: unknown } } }).error?.error?.message
  return typeof message === 'string' ? message : normalizeError(error).message
}

/**
 * Reads a header's values from client default headers, matching the name case-insensitively and skipping the
 * `undefined` and `null` values the SDK leaves out of the request.
 */
function headerValues(headers: ClientOptions['defaultHeaders'], name: string): string[] {
  if (!headers) return []
  const rows: Iterable<readonly unknown[]> =
    headers instanceof Headers || Array.isArray(headers) ? headers : Object.entries(headers)
  return [...rows]
    .filter(([key]) => typeof key === 'string' && key.toLowerCase() === name)
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string')
}

/**
 * Adds Strands to the SDK's `User-Agent`. A `User-Agent` set in `defaultHeaders` or in the `ANTHROPIC_CUSTOM_HEADERS`
 * environment variable is kept, since the header set here would replace one from the environment variable. Headers
 * given as a `Headers` instance or an array are passed through unchanged.
 */
function withStrandsUserAgent(headers: ClientOptions['defaultHeaders']): ClientOptions['defaultHeaders'] {
  if (headers instanceof Headers || Array.isArray(headers)) return headers
  const customHeaders = globalThis.process?.env?.ANTHROPIC_CUSTOM_HEADERS ?? ''
  if (
    Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'user-agent') ||
    /^\s*user-agent\s*:/im.test(customHeaders)
  ) {
    return headers
  }
  // A default User-Agent header replaces the SDK's own, so this repeats the SDK's private getUserAgent() on purpose.
  // A unit test compares the two, so an SDK release that changes the format fails it.
  return { ...headers, 'User-Agent': `Anthropic/JS ${ANTHROPIC_SDK_VERSION} strands-agents-ts-sdk` }
}

/** Beta that enables on-demand compaction, and compaction blocks in later requests. */
const COMPACTION_BETA = 'compact-2026-09-04'

type UsageCounters = Partial<
  Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number | null>
>

type CompactionUsage = UsageCounters & { iterations?: UsageCounters[] | null }

const USAGE_COUNTERS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const

/** Converts an Anthropic usage payload to a Strands usage. */
function formatUsage(usage: UsageCounters): Usage {
  const inputTokens = usage.input_tokens ?? 0
  const outputTokens = usage.output_tokens ?? 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  // Anthropic's input_tokens excludes tokens read from or written to the cache, so the
  // billed total is the sum of all four counters.
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens + cacheRead + cacheWrite,
    ...(cacheRead && { cacheReadInputTokens: cacheRead }),
    ...(cacheWrite && { cacheWriteInputTokens: cacheWrite }),
  }
}

/** Converts a compaction response's usage, which counts its tokens per iteration and zero at the top level. */
function formatCompactionUsage(usage: CompactionUsage): Usage {
  const iterations = usage.iterations ?? []
  if (iterations.length === 0) return formatUsage(usage)
  const totals: UsageCounters = {}
  for (const key of USAGE_COUNTERS) {
    totals[key] = iterations.reduce((sum, iteration) => sum + (iteration[key] ?? 0), 0)
  }
  return formatUsage(totals)
}

/** Whether `block` holds a compaction block Anthropic returned. */
function isCompaction(block: ContentBlock): block is SummaryBlock {
  return block.type === 'summaryBlock' && block.provider === 'anthropic'
}

/**
 * Returns the messages from the last compaction block, which stands in for everything before it, or all of them.
 * The API rejects any content before a compaction block.
 */
function fromLastCompaction(messages: Message[]): Message[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const position = message.content.map(isCompaction).lastIndexOf(true)
    if (position < 0) continue
    const first = new Message({ role: message.role, content: message.content.slice(position) })
    return [first, ...messages.slice(index + 1)]
  }
  return messages
}

/** Reads the `anthropic-beta` values from client default headers. */
function headerBetas(headers: ClientOptions['defaultHeaders']): string[] {
  return headerValues(headers, 'anthropic-beta').flatMap((value) =>
    value.split(',').flatMap((beta) => beta.trim() || [])
  )
}

/** The `anthropic-version` the SDK sends unless a default header pins one: `2023-06-01` on 0.x, `2026-10-21` from 1.0. */
function sdkDefaultApiVersion(): string {
  return ANTHROPIC_SDK_VERSION.startsWith('0.') ? '2023-06-01' : SAMPLING_PARAMS_REMOVED_VERSION
}

export interface AnthropicModelConfig extends BaseModelConfig {
  /**
   * Maximum number of tokens the model can generate in a response.
   *
   * @defaultValue the model's `maxOutputTokens` from the model info, else 64000 — subject to change between versions.
   * Set this explicitly to avoid unexpected changes.
   */
  maxTokens?: number
  stopSequences?: string[]
  params?: Record<string, unknown>

  /**
   * Built-in server-side tools (e.g. `web_search`, `web_fetch`, `code_execution`).
   * These are appended alongside the agent's function tools.
   *
   * @see https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview
   */
  anthropicTools?: Anthropic.ToolUnion[]

  /**
   * Beta features to enable via the `anthropic-beta` header.
   *
   * No header is sent by default. Provide a list of beta identifiers to opt into
   * features such as `interleaved-thinking-2025-05-14` or `mcp-client-2025-11-20`.
   *
   * @see https://docs.anthropic.com/en/api/beta-headers
   */
  betas?: string[]

  /**
   * Whether to use the native Anthropic countTokens API.
   *
   * When `true`, `countTokens()` calls the Anthropic token counting API for
   * accurate counts. When `false` or not set (default), skips the API call and uses
   * the character-based heuristic estimator.
   *
   * @defaultValue false
   */
  useNativeTokenCount?: boolean

  /**
   * Prompt caching configuration. Setting it caches the tool definitions and adds a cache point
   * to the last user message; caching is off when unset.
   *
   * `strategy` has no effect here, since prompt caching is supported on every active Claude model.
   */
  cacheConfig?: CacheConfig
}

type AnthropicMessagesClient = {
  messages: Pick<Anthropic['messages'], 'stream'> & Partial<Pick<Anthropic['messages'], 'countTokens'>>
}

export interface AnthropicModelOptions extends AnthropicModelConfig {
  apiKey?: string
  /**
   * Pre-built client for any Anthropic Messages API endpoint, such as `Anthropic`, or
   * `AnthropicBedrock` / `AnthropicBedrockMantle` from `@anthropic-ai/bedrock-sdk`.
   * Cannot be combined with `apiKey` or `clientConfig`.
   */
  client?: AnthropicMessagesClient
  /**
   * Options for the `Anthropic` client this model builds. The client's `User-Agent` gets a `strands-agents-ts-sdk`
   * suffix unless `defaultHeaders` or `ANTHROPIC_CUSTOM_HEADERS` sets one.
   */
  clientConfig?: ClientOptions
}

export class AnthropicModel extends Model<AnthropicModelConfig> {
  private _config: AnthropicModelConfig
  private _client: AnthropicMessagesClient
  private _bedrockRuntime: boolean
  private _staleThinking = new Set<string>()
  private _clientBetas: string[]
  // Unknown for an injected client, which may not be this SDK's `Anthropic` (e.g. a Bedrock or Vertex client).
  private _apiVersion: string | undefined
  private _apiVersionOrigin = ''

  constructor(options?: AnthropicModelOptions) {
    super()
    const { apiKey, client, clientConfig, ...modelConfig } = options || {}
    if (client && (apiKey !== undefined || Object.keys(clientConfig ?? {}).length > 0)) {
      throw new Error("'apiKey' and 'clientConfig' cannot be combined with a pre-built 'client'.")
    }
    this._clientBetas = headerBetas(clientConfig?.defaultHeaders)

    this._config = {
      modelId: MODEL_DEFAULTS.anthropic.modelId,
      ...modelConfig,
    }
    this._bedrockRuntime = client !== undefined && isBedrockRuntimeClient(client)

    if (modelConfig.anthropicTools) validateAnthropicTools(modelConfig.anthropicTools)
    if (modelConfig.cacheConfig) resolveCacheSections(modelConfig.cacheConfig)

    if (modelConfig.modelId === undefined) {
      warnOnce(logger, defaultModelWarningMessage(MODEL_DEFAULTS.anthropic.modelId))
    }

    // Warn only on the fixed fallback, not when the model info supplies the limit.
    if (
      paramsMaxTokens(this._config) === undefined &&
      resolveMaxTokens(
        this._config,
        this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId,
        this._providerModelInfo()
      ) === undefined
    ) {
      warnOnce(logger, defaultMaxTokensWarningMessage(MODEL_DEFAULTS.anthropic.maxTokens))
    }

    if (client) {
      this._client = client
    } else {
      this._client = new Anthropic({
        ...(apiKey ? { apiKey } : {}),
        ...clientConfig,
        defaultHeaders: withStrandsUserAgent(clientConfig?.defaultHeaders),
      })
      this._resolveApiVersion(clientConfig)
    }
  }

  /** Bedrock-specific model facts, only when this client calls Bedrock Runtime. */
  private _providerModelInfo(): ModelInfo | undefined {
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId
    return this._bedrockRuntime ? bedrockModelInfo(modelId) : undefined
  }

  /**
   * Reports Bedrock-specific limits when routed there, turns temporary messages and native deferred tools back on for
   * the models the shared model info lists, and narrows the accepted media types to those this provider sends.
   */
  override get modelInfo(): ModelInfo {
    const shared = lookupModelInfo(this.modelId ?? '')
    const capabilities = shared.capabilities ?? {}
    // JSON and XML documents go out as text, so a model that reads text reads them.
    const asText = acceptsMimeType(shared, 'text/plain') ? ['application/json', 'application/xml'] : []
    const acceptedMimeTypes = [...SENDABLE_MIME_TYPES.filter((type) => acceptsMimeType(shared, type)), ...asText]
    return ModelInfo.merge(
      super.modelInfo,
      this._providerModelInfo(),
      {
        capabilities: {
          temporaryMessages: capabilities.temporaryMessages,
          deferredToolLoading: capabilities.deferredToolLoading,
          acceptedMimeTypes,
          // Claude signatures are bound to the vendor, so any Claude model or endpoint takes them back.
          reasoningProvider: 'anthropic',
        },
      },
      this._config.modelInfo
    )
  }

  updateConfig(modelConfig: AnthropicModelConfig): void {
    if (modelConfig.anthropicTools) validateAnthropicTools(modelConfig.anthropicTools)
    if (modelConfig.cacheConfig) resolveCacheSections(modelConfig.cacheConfig)

    this._config = { ...this._config, ...modelConfig }
  }

  getConfig(): AnthropicModelConfig {
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId
    const config = resolveConfigMetadata(this._config, modelId)
    return { ...config, maxTokens: this._resolvedMaxTokens() }
  }

  /**
   * The `maxTokens` to send: `params.max_tokens` (spread into the request last, so it is what goes on the wire), else
   * the user's value, else the model's output ceiling (see `resolveMaxTokens`), else the fixed default. Resolved on
   * each read so it follows `updateConfig({ modelId })`.
   */
  private _resolvedMaxTokens(): number {
    const fromParams = paramsMaxTokens(this._config)
    if (fromParams !== undefined) return fromParams
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId
    return resolveMaxTokens(this._config, modelId, this._providerModelInfo()) ?? MODEL_DEFAULTS.anthropic.maxTokens
  }

  /**
   * Count tokens using Anthropic's native countTokens API.
   *
   * Uses the same message format as the Messages API to get accurate token counts
   * directly from the Anthropic service. Falls back to the base class heuristic on failure.
   *
   * @param messages - Array of conversation messages to count tokens for
   * @param options - Optional options containing system prompt and tool specs
   * @returns Total input token count
   */
  override async countTokens(messages: Message[], options?: CountTokensOptions): Promise<number> {
    // Count what a request sends, which starts at the last compaction block.
    if (this._serverSideSummary()) messages = fromLastCompaction(messages)
    if (this._config.useNativeTokenCount !== true) return super.countTokens(messages, options)

    // Bedrock clients omit `countTokens`.
    const countTokens = this._client.messages.countTokens?.bind(this._client.messages)
    if (!countTokens) return super.countTokens(messages, options)

    try {
      const request = this._formatRequest(messages, options)
      const params: Anthropic.MessageCountTokensParams = {
        model: request.model,
        messages: request.messages,
        ...(request.system && { system: request.system }),
        ...(request.tools && { tools: request.tools }),
        ...(request.tool_choice && { tool_choice: request.tool_choice }),
      }

      const requestOptions = this._buildRequestOptions(request, this._compactionBetas(messages))
      const response = requestOptions ? await countTokens(params, requestOptions) : await countTokens(params)

      logger.debug(`total_tokens=<${response.input_tokens}> | native token count`)
      return response.input_tokens
    } catch (error) {
      logger.debug(`error=<${error}> | native token counting failed, falling back to estimation`)
      return super.countTokens(messages, options)
    }
  }

  /** Tags signed or redacted Claude reasoning; the signature is bound to the vendor, so any Claude model takes it. */
  private _tagReasoning(delta: ReasoningContentDelta): ReasoningContentDelta {
    if (!delta.signature && !delta.redactedContent) return delta
    const modelId = this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId
    return { ...delta, providerData: { provider: 'anthropic', modelId, data: {} } }
  }

  /**
   * Streams a conversation with the Anthropic model.
   *
   * A server-side tool turn that Anthropic pauses is resumed with follow-up requests inside this call, so
   * an error thrown by one of those requests can surface after earlier events were already yielded.
   *
   * @param messages - Array of conversation messages
   * @param options - Optional streaming configuration
   * @returns Async iterable of streaming events
   */
  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    let thinking: Anthropic.ThinkingConfigParam | undefined
    let requestMessages: Anthropic.MessageParam[] = []
    let toolForced = false
    let continuations = 0
    const mechanism = this._structuredOutputMechanism(options)
    try {
      let request = withNativeOutput(
        this._formatRequest(messages, mechanismOptions(options, mechanism)),
        mechanism,
        options
      )
      thinking = request.thinking
      requestMessages = request.messages
      toolForced = isToolForced(request)
      const requestOptions = this._buildRequestOptions(request, this._compactionBetas(messages), options?.cancelSignal)
      const usage = createEmptyUsage()

      while (true) {
        const stream = requestOptions
          ? this._client.messages.stream(request, requestOptions)
          : this._client.messages.stream(request)

        let stopReason = 'endTurn'
        let messageStopped = false
        const responseUsage: Record<string, number> = {}

        const serverToolCollector = new ServerToolCollector(
          this._config.modelId ?? MODEL_DEFAULTS.anthropic.modelId,
          (block) => this._logServerToolBlock(block)
        )

        for await (const event of stream) {
          switch (event.type) {
            case 'message_start': {
              mergeUsage(responseUsage, event.message.usage)

              if (continuations === 0) {
                yield {
                  type: 'modelMessageStartEvent',
                  role: event.message.role,
                }
              }
              break
            }

            case 'content_block_start':
              if (serverToolCollector.start(event.index, event.content_block)) break

              if (event.content_block.type === 'tool_use') {
                yield {
                  type: 'modelContentBlockStartEvent',
                  start: {
                    type: 'toolUseStart',
                    name: event.content_block.name,
                    toolUseId: event.content_block.id,
                  },
                }
              } else if (event.content_block.type === 'thinking') {
                yield { type: 'modelContentBlockStartEvent' }
                if (event.content_block.thinking) {
                  yield {
                    type: 'modelContentBlockDeltaEvent',
                    delta: this._tagReasoning({
                      type: 'reasoningContentDelta',
                      text: event.content_block.thinking,
                      signature: event.content_block.signature,
                    }),
                  }
                }
              } else if (event.content_block.type === 'redacted_thinking') {
                yield { type: 'modelContentBlockStartEvent' }
                yield {
                  type: 'modelContentBlockDeltaEvent',
                  delta: this._tagReasoning({
                    type: 'reasoningContentDelta',
                    redactedContent: decodeBase64(event.content_block.data),
                  }),
                }
              } else {
                yield { type: 'modelContentBlockStartEvent' }
                if (event.content_block.type === 'text' && event.content_block.text) {
                  yield {
                    type: 'modelContentBlockDeltaEvent',
                    delta: { type: 'textDelta', text: event.content_block.text },
                  }
                }
              }
              break

            case 'content_block_delta':
              if (serverToolCollector.delta(event.index, event.delta)) break

              if (event.delta.type === 'text_delta') {
                yield {
                  type: 'modelContentBlockDeltaEvent',
                  delta: { type: 'textDelta', text: event.delta.text },
                }
              } else if (event.delta.type === 'citations_delta') {
                const citation = this._formatCitation(event.delta.citation)
                if (citation) {
                  yield {
                    type: 'modelContentBlockDeltaEvent',
                    delta: { type: 'citationsDelta', citations: [citation], content: [] },
                  }
                }
              } else if (event.delta.type === 'input_json_delta') {
                yield {
                  type: 'modelContentBlockDeltaEvent',
                  delta: { type: 'toolUseInputDelta', input: event.delta.partial_json },
                }
              } else if (event.delta.type === 'thinking_delta') {
                yield {
                  type: 'modelContentBlockDeltaEvent',
                  delta: { type: 'reasoningContentDelta', text: event.delta.thinking },
                }
              } else if (event.delta.type === 'signature_delta') {
                yield {
                  type: 'modelContentBlockDeltaEvent',
                  delta: this._tagReasoning({ type: 'reasoningContentDelta', signature: event.delta.signature }),
                }
              }
              break

            case 'content_block_stop':
              yield* serverToolCollector.stop(event.index) ?? [{ type: 'modelContentBlockStopEvent' as const }]
              break

            case 'message_delta':
              if (event.usage) {
                // Cumulative within one response; fields Anthropic omits keep their message_start value.
                mergeUsage(responseUsage, event.usage)
              }
              if (event.delta.stop_reason) {
                stopReason = this._mapStopReason(event.delta.stop_reason)
              }
              break

            case 'message_stop':
              messageStopped = true
              break
          }
        }

        // A stream that ends without message_stop is incomplete; emit no stop event so the caller can tell.
        if (!messageStopped) return
        usage.inputTokens += responseUsage.input_tokens ?? 0
        usage.outputTokens += responseUsage.output_tokens ?? 0
        if (responseUsage.cache_creation_input_tokens !== undefined) {
          usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + responseUsage.cache_creation_input_tokens
        }
        if (responseUsage.cache_read_input_tokens !== undefined) {
          usage.cacheReadInputTokens = (usage.cacheReadInputTokens ?? 0) + responseUsage.cache_read_input_tokens
        }

        if (stopReason === 'pauseTurn') {
          if (continuations >= MAX_PAUSE_TURN_CONTINUATIONS) {
            throw new ModelError(`server-side tool turn did not complete after ${continuations} continuations`)
          }
          continuations++
          const pausedMessage = await stream.finalMessage()
          request = {
            ...request,
            messages: [...request.messages, { role: 'assistant', content: pausedMessage.content }],
          }
          logger.debug(`continuation=<${continuations}> | resuming paused server-side tool turn`)
          continue
        }

        // Anthropic's input_tokens excludes tokens read from or written to the cache, so the
        // billed total is the sum of all four counters.
        usage.totalTokens =
          usage.inputTokens +
          usage.outputTokens +
          (usage.cacheReadInputTokens ?? 0) +
          (usage.cacheWriteInputTokens ?? 0)
        yield {
          type: 'modelMetadataEvent',
          usage,
        }
        yield {
          type: 'modelMessageStopEvent',
          stopReason,
        }
        return
      }
    } catch (unknownError) {
      const newStaleThinking =
        continuations === 0 &&
        (unknownError as { status?: number }).status === 400 &&
        isThinkingBindingError(unknownError) &&
        thinkingWithDropBlock(thinking, toolForced)
          ? replayedThinkingKeys(this._config.modelId, requestMessages).filter((key) => !this._staleThinking.has(key))
          : []
      if (newStaleThinking.length > 0) {
        // Stale blocks stay in history, so drop_block stays on for every later request that replays them.
        logger.warn(
          `model_id=<${this._config.modelId}> | history edit invalidated replayed thinking blocks, retrying with drop_block`
        )
        recordStaleThinking(this._staleThinking, newStaleThinking)
        let yielded = false
        try {
          for await (const event of this.stream(messages, options)) {
            yielded = true
            yield event
          }
        } catch (error) {
          // A rejected retry must not leave drop_block on for later requests.
          if (!yielded) for (const key of newStaleThinking) this._staleThinking.delete(key)
          throw error
        }
        return
      }

      // A mechanism is rejected on a turn's first request, before any event is yielded; continuations reuse an
      // accepted one. So the request can be resent with the next mechanism, the same order BedrockModel tries.
      if (continuations === 0 && this._recordRejectedMechanism(unknownError, mechanism, options)) {
        yield* this.stream(messages, options)
        return
      }

      throw this._translateError(unknownError)
    }
  }

  /** Maps a context overflow or a throttle to the SDK's error types; any other error is normalized. */
  private _translateError(unknownError: unknown): Error {
    const error = normalizeError(unknownError)

    const lowered = error.message.toLowerCase()
    if (CONTEXT_WINDOW_OVERFLOW_ERRORS.some((msg) => lowered.includes(msg))) {
      return new ContextWindowOverflowError(error.message, { cause: error })
    }

    const err = unknownError as Error & { status?: number; type?: string }
    // A throttle that arrives mid-stream has no status: Bedrock sends an exception frame, Anthropic an error event.
    if (THROTTLING_STATUSES.includes(err.status ?? 0) || THROTTLING_ERROR_TYPES.includes(err.type ?? '')) {
      const message = error.message ?? 'Request was throttled by the model provider'
      logger.debug(`throttled | error_message=<${message}>`)
      return new ModelThrottledError(message, { cause: err })
    }

    return error
  }

  /**
   * Summarizes `messages` with Anthropic on-demand compaction.
   *
   * Sends the request unchanged under beta `compact-2026-09-04`, so the thinking kept after a summary of the live
   * conversation stays valid. Later requests from a model with `serverSideSummary` rebuild the compaction block
   * from the returned summary block and start from it; requests without it send the summary text. Uses the base
   * {@link Model.summarize} when `modelInfo.capabilities.serverSideSummary` is not `true`, when the client has no
   * beta messages API, when the compaction request fails with an API error (a rejection, an overload, a timeout or
   * a connection error), or when the response holds no compaction block.
   *
   * @param messages - The request to summarize, left unmodified
   * @param options - The request's system prompt and tools, instructions replacing the API's own prompt, and the
   *   cancel signal and agent metadata passed to the base implementation
   * @returns The summary and the usage of every call made for it
   */
  override async summarize(messages: Message[], options?: SummarizeOptions): Promise<SummarizeResult> {
    if (!this._serverSideSummary()) return super.summarize(messages, options)

    const result = await this._compact(messages, options)
    if (result.content.length > 0) return result

    const fallback = await super.summarize(messages, options)
    const usage = sumUsage(result.usage, fallback.usage)
    return { content: fallback.content, ...(usage && { usage }) }
  }

  /** Sends `messages` as a compaction request; the result is empty when the response holds no compaction. */
  private async _compact(messages: Message[], options?: SummarizeOptions): Promise<SummarizeResult> {
    const request = this._formatRequest(messages, {
      ...(options?.systemPrompt !== undefined && { systemPrompt: options.systemPrompt }),
      ...(options?.toolSpecs !== undefined && { toolSpecs: options.toolSpecs }),
      ...(options?.deferredTools !== undefined && { deferredTools: options.deferredTools }),
      ...(options?.toolSearch && { toolSearch: options.toolSearch }),
    })
    // The API rejects these on a compaction request.
    const {
      stop_sequences: _stopSequences,
      context_management: _contextManagement,
      ...rest
    } = request as Anthropic.MessageStreamParams & { context_management?: unknown }
    const params = {
      ...rest,
      compaction: { type: 'summarize', ...(options?.instructions && { instructions: options.instructions }) },
    } as unknown as Anthropic.Beta.Messages.MessageCreateParamsStreaming
    const requestOptions = this._buildRequestOptions(request, [COMPACTION_BETA], options?.cancelSignal)

    // On-demand compaction is only on the beta endpoint, which a narrower injected client may not have.
    const beta = (this._client as Partial<Pick<Anthropic, 'beta'>>).beta
    if (!beta) {
      logger.warn(`model_id=<${this._config.modelId}> | client has no beta messages API | summarizing client-side`)
      return { content: [] }
    }
    let response: Anthropic.Beta.Messages.BetaMessage
    try {
      response = await beta.messages.stream(params, requestOptions).finalMessage()
    } catch (error) {
      if (!(error instanceof Anthropic.APIError)) throw this._translateError(error)
      // A cancel aborts the request; the base implementation then sends nothing, so this is no failure.
      if (options?.cancelSignal?.aborted) return { content: [] }
      logger.warn(
        `model_id=<${this._config.modelId}>, error=<${error.message}> | compaction request failed | summarizing client-side`
      )
      return { content: [] }
    }
    const responseUsage = response.usage as unknown as CompactionUsage | undefined
    const usage = responseUsage ? formatCompactionUsage(responseUsage) : undefined

    const block = (response.content as unknown as Record<string, unknown>[] | undefined)?.find(
      (item) => item.type === 'compaction'
    )
    if ((response.stop_reason as string) !== 'compaction' || !block || !block.content) {
      logger.debug(
        `model_id=<${this._config.modelId}>, stop_reason=<${response.stop_reason}> | compaction returned no summary | summarizing client-side`
      )
      return { content: [], ...(usage && { usage }) }
    }
    const summary = new SummaryBlock({
      provider: 'anthropic',
      ...(typeof block.signature === 'string' && { signature: block.signature }),
      text: block.content as string,
    })
    return { content: [summary], ...(usage && { usage }) }
  }

  /** Chooses the strongest structured output mechanism not yet rejected for this model. */
  private _structuredOutputMechanism(options: StreamOptions | undefined): StructuredOutputMechanism | undefined {
    const schema = options?.structuredOutputSchema
    if (!schema || !this._config.modelId) return undefined
    return structuredOutputMechanisms('anthropic', this._config.modelId, options.toolChoice, schema, this.modelInfo)[0]
  }

  /**
   * Records a structured output rejection, so the request should be resent with the next mechanism.
   *
   * @returns True if the rejection was recorded; false if the error is unrelated and should surface unchanged
   */
  private _recordRejectedMechanism(
    error: unknown,
    mechanism: StructuredOutputMechanism | undefined,
    options: StreamOptions | undefined
  ): boolean {
    const schema = options?.structuredOutputSchema
    const modelId = this._config.modelId
    if (!mechanism || !schema || !modelId || (error as { status?: number }).status !== 400) return false
    return handleRejectedMechanism('anthropic', modelId, mechanism, schema, apiErrorMessage(error))
  }

  private _buildRequestOptions(
    request: Anthropic.MessageStreamParams,
    extra: string[] = [],
    cancelSignal?: AbortSignal
  ): Anthropic.RequestOptions | undefined {
    const required = [
      ...extra,
      ...(this._dropsStaleThinking(request) ? [THINKING_BINDING_BETA] : []),
      ...(request.messages.some((message) => 'clear_at' in message) ? [TURN_SCOPED_SYSTEM_BETA] : []),
    ]
    let betas = this._config.betas ?? []
    // Request headers replace client headers of the same name, so betas set on the client are carried over.
    if (required.length > 0 && betas.length === 0) betas = this._clientBetas
    betas = [...new Set([...betas, ...required])]
    if (betas.length === 0 && !cancelSignal) return undefined
    return {
      ...(betas.length > 0 && { headers: { 'anthropic-beta': betas.join(',') } }),
      ...(cancelSignal && { signal: cancelSignal }),
    }
  }

  /** The compaction beta when `messages` carry a compaction block this model sends as one. */
  private _compactionBetas(messages: Message[]): string[] {
    const carries = messages.some((message) => message.content.some(isCompaction))
    return this._serverSideSummary() && carries ? [COMPACTION_BETA] : []
  }

  private _serverSideSummary(): boolean {
    return this.modelInfo.capabilities?.serverSideSummary === true
  }

  /** Formats a summary as a compaction block when Anthropic wrote it and compaction is enabled, else as text. */
  private _formatSummary(summary: SummaryBlock): Anthropic.ContentBlockParam {
    if (summary.provider !== 'anthropic' || !this._serverSideSummary()) return { type: 'text', text: summary.text }
    return {
      type: 'compaction',
      content: summary.text,
      ...(summary.signature && { signature: summary.signature }),
    } as unknown as Anthropic.ContentBlockParam
  }

  /** Whether `request` replays a thinking block a binding error showed to be stale for the configured model. */
  private _dropsStaleThinking(request: Anthropic.MessageStreamParams): boolean {
    return (
      this._staleThinking.size > 0 &&
      replayedThinkingKeys(this._config.modelId, request.messages).some((key) => this._staleThinking.has(key))
    )
  }

  /** Resolves the `anthropic-version` the built client sends, and where it comes from for error messages. */
  private _resolveApiVersion(clientConfig: ClientOptions | undefined): void {
    // The SDK merges ANTHROPIC_CUSTOM_HEADERS into `_options.defaultHeaders`; fall back to clientConfig if that moves.
    const sent =
      (this._client as unknown as { _options?: ClientOptions })._options?.defaultHeaders ?? clientConfig?.defaultHeaders
    // The SDK lets the last of several case-variant keys win.
    const pinned = headerValues(sent, 'anthropic-version').at(-1)
    this._apiVersion = pinned ?? sdkDefaultApiVersion()
    if (pinned === undefined) {
      this._apiVersionOrigin = `the default for @anthropic-ai/sdk ${ANTHROPIC_SDK_VERSION}`
    } else if (pinned === headerValues(clientConfig?.defaultHeaders, 'anthropic-version').at(-1)) {
      this._apiVersionOrigin = "pinned by clientConfig.defaultHeaders['anthropic-version']"
    } else {
      this._apiVersionOrigin = 'pinned by the ANTHROPIC_CUSTOM_HEADERS environment variable'
    }
  }

  /** Whether the request goes to an API version that dropped the sampling params and assistant documents. */
  private _usesCurrentApiVersion(): boolean {
    return this._apiVersion !== undefined && this._apiVersion >= SAMPLING_PARAMS_REMOVED_VERSION
  }

  /** The API rejects these params with a 400, so a request that carries them fails here with the fixes instead. */
  private _rejectRemovedSamplingParams(request: Record<string, unknown>): void {
    if (!this._usesCurrentApiVersion()) return
    const set = REMOVED_SAMPLING_PARAMS.filter((name) => request[name] !== undefined)
    if (set.length === 0) return
    throw new Error(
      `${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} not supported by Anthropic API version ` +
        `${this._apiVersion}, ${this._apiVersionOrigin}. Remove the ${set.length === 1 ? 'param' : 'params'}, or pin API ` +
        `version 2023-06-01 for models that still honor them: ` +
        `clientConfig: { defaultHeaders: { 'anthropic-version': '2023-06-01' } }`
    )
  }

  /** Resolves a cache section, disabled when `cacheConfig` is unset or its strategy is unknown. */
  private _cacheSection(section: CacheSection): ResolvedCacheSection {
    const cacheConfig = this._config.cacheConfig
    if (!cacheConfig) {
      return { enabled: false }
    }

    const strategy = cacheConfig.strategy ?? 'auto'
    if (strategy !== 'auto' && strategy !== 'anthropic') {
      logger.warn(`strategy=<${strategy}> | unknown cache strategy, prompt caching disabled`)
      return { enabled: false }
    }
    if (strategy === 'auto' && this.modelInfo.capabilities?.promptCaching === 'unsupported') {
      warnOnce(
        logger,
        `model_id=<${this._config.modelId}> | cacheConfig is enabled but the model info says this model does not support prompt caching, ignoring`
      )
      return { enabled: false }
    }

    return resolveCacheSections(cacheConfig)[section]
  }

  /** Builds an Anthropic `cache_control` value. A falsy `ttl` leaves the API default. */
  private _formatCacheControl(ttl?: string): Anthropic.CacheControlEphemeral {
    const cacheControl: Anthropic.CacheControlEphemeral = { type: ANTHROPIC_CACHE_TYPE }
    if (ttl) {
      // The API validates TTL values server-side, so any string is passed through.
      cacheControl.ttl = ttl as NonNullable<Anthropic.CacheControlEphemeral['ttl']>
    }
    return cacheControl
  }

  /**
   * Marks the last formatted block the API accepts `cache_control` on, mutating `content` in place.
   * Scans backwards because the nearest block may be a rejected type or dropped in translation.
   *
   * @returns True when a block was marked.
   */
  private _attachCacheControl(content: Anthropic.ContentBlockParam[], ttl?: string, skipTrailing = 0): boolean {
    // Skip trailing blocks rebuilt every call so the cache point stays ahead of them; a prefix that
    // changes every call is written every call and never read.
    for (let i = content.length - 1 - skipTrailing; i >= 0; i--) {
      const block = content[i]
      if (block && this._isCacheableBlock(block)) {
        block.cache_control = this._formatCacheControl(ttl)
        return true
      }
    }

    return false
  }

  /**
   * Formats the system prompt for the Anthropic API, auto-injecting a cache point at its end.
   *
   * @param systemPrompt - The system prompt as a string or content blocks.
   * @returns The API system value (string or text blocks), or undefined when nothing cacheable remains.
   */
  private _formatSystemPrompt(systemPrompt: SystemPrompt): string | Anthropic.TextBlockParam[] | undefined {
    const systemCache = this._cacheSection('systemPromptTTL')

    if (typeof systemPrompt === 'string') {
      if (!systemCache.enabled) return systemPrompt
      return [{ type: 'text', text: systemPrompt, cache_control: this._formatCacheControl(systemCache.ttl) }]
    }

    const systemBlocks: Anthropic.TextBlockParam[] = []
    let hasPlacedCachePoint = false
    for (let index = 0; index < systemPrompt.length; index++) {
      const block = systemPrompt[index]
      if (!block) continue
      if (block.type === 'guardContentBlock') {
        logger.warn(
          'block_type=<guardContentBlock> | guard content not supported in anthropic system prompt | skipping'
        )
        continue
      }
      if (block.type !== 'textBlock') continue

      const nextBlock = systemPrompt[index + 1]
      const cacheControl =
        nextBlock?.type === 'cachePointBlock' ? this._formatCacheControl(nextBlock.ttl || systemCache.ttl) : undefined
      systemBlocks.push({ type: 'text', text: block.text, ...(cacheControl && { cache_control: cacheControl }) })
      if (cacheControl) {
        hasPlacedCachePoint = true
        index++
      }
    }

    if (systemBlocks.length === 0) return undefined

    if (systemCache.enabled && !hasPlacedCachePoint) {
      const lastBlock = systemBlocks[systemBlocks.length - 1]
      if (lastBlock) lastBlock.cache_control = this._formatCacheControl(systemCache.ttl)
    }

    return systemBlocks
  }

  /**
   * How a request sends its deferred tools. A model that defers natively gets them with `defer_loading`, and a listing
   * of them, since the API hides them until they are loaded: in the loader's description, or in the system prompt when
   * the provider's tool search takes the loader's place.
   */
  private _deferredToolsRequest(options: StreamOptions | undefined): DeferredToolsRequest {
    const nativeDeferral = this.modelInfo.capabilities?.deferredToolLoading === 'native'
    const deferredTools: ReadonlySet<string> = (nativeDeferral && options?.deferredTools) || new Set()
    const allSpecs = options?.toolSpecs ?? []
    const deferred = allSpecs.filter((spec) => deferredTools.has(spec.name))
    if (deferred.length === 0) return { toolSpecs: allSpecs, deferredTools, serverTools: [] }
    const contextWindow = this.modelInfo.limits?.contextWindow || DEFAULT_CONTEXT_WINDOW_LIMIT
    const listing = loaderListing(options?.toolSearch, deferred, contextWindow)
    if (options?.toolSearch !== 'auto' && options?.toolSearch !== 'server') {
      return { toolSpecs: allSpecs, deferredTools, loaderListing: listing, serverTools: [] }
    }
    return {
      toolSpecs: allSpecs.filter((spec) => spec.name !== SEARCH_TOOLS_TOOL_NAME),
      deferredTools,
      systemListing: listing,
      serverTools: [TOOL_SEARCH_TOOL],
    }
  }

  private _formatRequest(messages: Message[], options?: StreamOptions): Anthropic.MessageStreamParams {
    if (!this._config.modelId) throw new Error('Model ID is required')
    if (this._serverSideSummary()) messages = fromLastCompaction(messages)
    const deferral = this._deferredToolsRequest(options)
    const { toolSpecs, deferredTools } = deferral
    // Requests that skip ModelProxy, such as server-side summaries and native token counts, can carry references too.
    messages = withToolReferenceText(messages, toolSpecs, deferredTools)
    messages = withListedToolSearchResults(messages, new Set(toolSpecs.map((spec) => spec.name)))

    const messagesCache = this._cacheSection('messagesTTL')
    // The cache point goes on the last user message with content, not counting cache point blocks.
    let cacheTargetMessage = -1
    if (messagesCache.enabled) {
      for (let messageIndex = messages.length - 1; messageIndex >= 0 && cacheTargetMessage < 0; messageIndex--) {
        const message = messages[messageIndex]
        if (message?.role === 'user' && message.content.some((block) => block.type !== 'cachePointBlock')) {
          cacheTargetMessage = messageIndex
        }
      }
    }

    const request: Anthropic.MessageStreamParams = {
      model: this._config.modelId,
      max_tokens: this._resolvedMaxTokens(),
      messages: this._formatMessages(messages, messagesCache, cacheTargetMessage, options?.dynamicTrailingBlocks ?? 0),
      stream: true,
    }

    if (options?.systemPrompt) {
      const system = this._formatSystemPrompt(options.systemPrompt)
      if (system !== undefined) request.system = system
    }
    if (deferral.systemListing) request.system = withSystemToolListing(request.system, deferral.systemListing)

    const tools: Anthropic.ToolUnion[] = formatFunctionTools(
      toolSpecs,
      deferredTools,
      loaderFor(options?.toolSearch),
      deferral.loaderListing
    )
    const serverTools = [
      ...(this._config.anthropicTools ?? []),
      ...((this._config.params?.tools as Anthropic.ToolUnion[] | undefined) ?? []),
    ]
    // Forcing a tool means this turn must call a function tool, so server tools are left out.
    if (!options?.toolChoice || 'auto' in options.toolChoice) {
      // Copied so the cache_control below never lands on the caller's config.
      tools.push(
        ...[...serverTools, ...withoutConfigured(deferral.serverTools, serverTools)].map((tool) => ({ ...tool }))
      )
    } else if (serverTools.length > 0) {
      logger.warn(
        `tool_choice=<${Object.keys(options.toolChoice)[0]}>, server_tools=<${serverTools.map(serverToolName).join(',')}> | forced tool call, omitting server tools`
      )
    }

    // A cache_control on the last tool caches all of them, so one cache point suffices. Deferred tools
    // are left out of the cached prefix and the API rejects cache_control on them.
    const toolsCache = this._cacheSection('toolsTTL')
    const lastTool = tools.filter((tool) => !('defer_loading' in tool && tool.defer_loading)).pop()
    if (toolsCache.enabled && lastTool) {
      lastTool.cache_control = this._formatCacheControl(toolsCache.ttl)
    }
    const defaultToolsPoint =
      toolsCache.enabled && lastTool !== undefined && this._config.cacheConfig?.toolsTTL === undefined

    if (tools.length > 0 && options?.toolChoice) {
      if ('auto' in options.toolChoice) {
        request.tool_choice = { type: 'auto' }
      } else if ('any' in options.toolChoice) {
        request.tool_choice = { type: 'any' }
      } else if ('tool' in options.toolChoice) {
        request.tool_choice = { type: 'tool', name: options.toolChoice.tool.name }
      }
    }

    const sampling: Record<string, number> = {}
    if (this._config.temperature !== undefined) sampling.temperature = this._config.temperature
    if (this._config.topP !== undefined) sampling.top_p = this._config.topP
    if (this._config.stopSequences !== undefined) request.stop_sequences = this._config.stopSequences
    Object.assign(request, sampling, this._config.params)
    if (isBedrockRuntimeClient(this._client)) {
      const body = request as unknown as Record<string, unknown>
      body.anthropic_version ??= BEDROCK_INVOKE_MODEL_API_VERSION
    }
    this._rejectRemovedSamplingParams(request)
    const dropBlockThinking = this._dropsStaleThinking(request)
      ? thinkingWithDropBlock(request.thinking, isToolForced(request))
      : undefined
    if (dropBlockThinking) request.thinking = dropBlockThinking
    // params.tools is already merged into tools above; never let it bypass the forced-turn rule.
    if (tools.length > 0) request.tools = tools
    else delete request.tools
    limitAnthropicCachePoints(request, defaultToolsPoint)

    return request
  }

  private _formatMessages(
    messages: Message[],
    messagesCache: ResolvedCacheSection = { enabled: false },
    cacheTargetMessage = -1,
    dynamicTrailingBlocks = 0
  ): Anthropic.MessageParam[] {
    let strippedCachePoints = 0
    const cacheManaged = messagesCache.enabled

    const formatted = messages.map((msg, messageIndex) => {
      const role = (msg.role as string) === 'tool' ? 'user' : msg.role
      const isCacheTarget = cacheManaged && messageIndex === cacheTargetMessage

      const content: Anthropic.ContentBlockParam[] = []
      let marked = false
      let honored = false

      for (const block of msg.content) {
        if (!block) continue

        if (block.type === 'cachePointBlock') {
          if (!cacheManaged) {
            if (!this._attachCacheControl(content, block.ttl)) {
              logger.warn('no preceding block accepts a cache point | skipped cache point')
            }
          } else if (isCacheTarget && !honored) {
            // A TTL written on the point is more specific than the configured one.
            honored = true
            marked = this._attachCacheControl(content, block.ttl || messagesCache.ttl)
            if (!marked) {
              logger.warn(
                `msg_idx=<${messageIndex}> | nothing ahead of the placed cache point can carry one, ` +
                  `falling back to automatic placement`
              )
            }
          } else {
            strippedCachePoints += 1
          }
          continue
        }

        const formattedBlock = this._formatContentBlock(block)
        if (!formattedBlock) continue
        if (formattedBlock.type === 'document' && role === 'assistant' && this._usesCurrentApiVersion()) {
          logger.warn(
            `msg_idx=<${messageIndex}>, api_version=<${this._apiVersion}> | document blocks are not accepted in ` +
              `assistant messages, skipping`
          )
          continue
        }
        content.push(formattedBlock)
      }

      // Placed after formatting so the cache point lands on a block that survived translation.
      // Per-call trailing blocks apply only to the cache-target message, where a producer appends
      // content rebuilt every call.
      if (isCacheTarget && !marked) {
        if (this._attachCacheControl(content, messagesCache.ttl, dynamicTrailingBlocks)) {
          logger.debug(`msg_idx=<${messageIndex}> | added cache point to last user message`)
        } else {
          logger.debug(`msg_idx=<${messageIndex}> | no cacheable content block, skipped cache point`)
        }
      }

      return {
        role: role as 'user' | 'assistant',
        content,
      }
    })

    if (strippedCachePoints > 0) {
      logger.warn(
        `count=<${strippedCachePoints}> | stripped extra cache points, cacheConfig keeps the first cache ` +
          `point in the last user message; unset cacheConfig to keep every cache point`
      )
    }

    return requestMessages(messages, formatted, this.modelInfo.capabilities?.temporaryMessages === true)
  }

  private _isCacheableBlock(
    block: Anthropic.ContentBlockParam | Anthropic.ToolResultBlockParam
  ): block is (
    | Anthropic.TextBlockParam
    | Anthropic.ImageBlockParam
    | Anthropic.ToolUseBlockParam
    | Anthropic.ToolResultBlockParam
    | Anthropic.DocumentBlockParam
  ) & { cache_control?: { type: 'ephemeral' } } {
    return ['text', 'image', 'tool_use', 'tool_result', 'document'].includes(block.type)
  }

  private _formatContentBlock(
    block: ContentBlock
  ): Anthropic.ContentBlockParam | Anthropic.ToolResultBlockParam | undefined {
    switch (block.type) {
      case 'textBlock':
        return { type: 'text', text: block.text }

      case 'summaryBlock':
        return this._formatSummary(block)

      case 'serverToolBlock':
        return formatServerTool(block, this.modelInfo.capabilities?.deferredToolLoading === 'native')

      case 'imageBlock': {
        const imgBlock = block as ImageBlock
        let mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'

        switch (imgBlock.format) {
          case 'jpeg':
          case 'jpg':
            mediaType = 'image/jpeg'
            break
          case 'png':
            mediaType = 'image/png'
            break
          case 'gif':
            mediaType = 'image/gif'
            break
          case 'webp':
            mediaType = 'image/webp'
            break
          default:
            throw new Error(`Unsupported image format for Anthropic: ${imgBlock.format}`)
        }

        switch (imgBlock.source.type) {
          case 'imageSourceBytes':
            return {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mediaType,
                data: encodeBase64(imgBlock.source.bytes),
              },
            }
          case 'imageSourceUrl':
            return {
              type: 'image',
              source: {
                type: 'url',
                url: imgBlock.source.url,
              },
            }
          case 'imageSourceS3Location':
            logger.warn(
              'source_type=<imageSourceS3Location> | s3 location sources are not supported by anthropic | skipping'
            )
            return undefined
          default:
            throw new Error(`Unsupported image source for Anthropic: ${(imgBlock.source as { type: string }).type}`)
        }
      }

      case 'documentBlock': {
        const docBlock = block as DocumentBlock

        if (docBlock.format === 'pdf' && docBlock.source.type === 'documentSourceBytes') {
          return {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: encodeBase64(docBlock.source.bytes),
            },
            ...(docBlock.name && { title: docBlock.name }),
          } as unknown as Anthropic.ContentBlockParam
        }

        if (TEXT_FILE_FORMATS.includes(docBlock.format)) {
          let textContent: string | undefined

          if (docBlock.source.type === 'documentSourceText') {
            textContent = docBlock.source.text
          } else if (docBlock.source.type === 'documentSourceBytes') {
            if (typeof TextDecoder !== 'undefined') {
              textContent = new TextDecoder().decode(docBlock.source.bytes)
            } else {
              logger.warn(`format=<${docBlock.format}> | cannot decode document bytes | TextDecoder not available`)
            }
          }

          if (textContent) {
            return {
              type: 'text',
              text: textContent,
            }
          }
        }

        throw new Error(
          `Unsupported document format or source for Anthropic: format=${docBlock.format}, source=${docBlock.source.type}`
        )
      }

      case 'toolUseBlock':
        return {
          type: 'tool_use',
          id: block.toolUseId,
          name: block.name,
          input: block.input as Record<string, unknown>,
        }

      case 'videoBlock':
        logger.warn('block_type=<videoBlock> | video blocks not supported by anthropic, skipping')
        return undefined

      case 'toolResultBlock': {
        const innerContent = block.content
          .map((content) => this._formatToolResultContent(content))
          .filter((c): c is NonNullable<typeof c> => !!c)

        let contentVal: string | (Anthropic.ContentBlockParam | Anthropic.ToolReferenceBlockParam)[]

        const firstItem = innerContent[0]
        if (innerContent.length === 1 && firstItem && firstItem.type === 'text') {
          contentVal = firstItem.text
        } else {
          contentVal = innerContent
        }

        return {
          type: 'tool_result',
          tool_use_id: block.toolUseId,
          content: contentVal,
          is_error: block.status === 'error',
        } as Anthropic.ToolResultBlockParam
      }

      case 'reasoningBlock':
        if (block.signature) {
          return {
            type: 'thinking',
            thinking: block.text ?? '',
            signature: block.signature,
          } as unknown as Anthropic.ContentBlockParam
        } else if (block.redactedContent) {
          return {
            type: 'redacted_thinking',
            data: encodeBase64(block.redactedContent),
          } as unknown as Anthropic.ContentBlockParam
        }
        return undefined

      case 'citationsBlock': {
        const text = block.content.map((generated) => generated.text).join('')
        return text ? { type: 'text', text } : undefined
      }

      case 'cachePointBlock':
        return undefined

      default:
        return undefined
    }
  }

  /** Formats one item of a tool result's content. */
  private _formatToolResultContent(
    content: ToolResultContent
  ): Anthropic.ContentBlockParam | Anthropic.ToolReferenceBlockParam | undefined {
    if (content.type === 'textBlock') return { type: 'text', text: content.text }
    if (content.type === 'jsonBlock') return { type: 'text', text: JSON.stringify(content.json) }
    if (content.type === 'toolReferenceBlock') return { type: 'tool_reference', tool_name: content.name }
    // Recursively format any other content block (image, document, video, etc.)
    return this._formatContentBlock(content as unknown as ContentBlock)
  }

  /**
   * Maps an Anthropic citation onto a Strands citation.
   *
   * @param citation - Citation from a `citations_delta` event
   * @returns The mapped citation, or `undefined` when the location type has no Strands equivalent
   */
  private _formatCitation(citation: Anthropic.TextCitation): Citation | undefined {
    const citedText = 'cited_text' in citation && citation.cited_text ? [{ text: citation.cited_text }] : []

    switch (citation.type) {
      case 'web_search_result_location': {
        const url = citation.url ?? ''
        let domain: string | undefined
        try {
          domain = new URL(url).hostname
        } catch {
          domain = undefined
        }
        return {
          location: { type: 'web', url, ...(domain ? { domain } : {}) },
          source: url,
          sourceContent: citedText,
          title: citation.title ?? '',
        }
      }

      case 'search_result_location':
        return {
          location: {
            type: 'searchResult',
            searchResultIndex: citation.search_result_index,
            start: citation.start_block_index,
            end: citation.end_block_index,
          },
          source: citation.source,
          sourceContent: citedText,
          title: citation.title ?? '',
        }

      case 'char_location':
        return {
          location: {
            type: 'documentChar',
            documentIndex: citation.document_index,
            start: citation.start_char_index,
            end: citation.end_char_index,
          },
          source: citation.file_id ?? '',
          sourceContent: citedText,
          title: citation.document_title ?? '',
        }

      case 'page_location':
        return {
          location: {
            type: 'documentPage',
            documentIndex: citation.document_index,
            start: citation.start_page_number,
            end: citation.end_page_number,
          },
          source: citation.file_id ?? '',
          sourceContent: citedText,
          title: citation.document_title ?? '',
        }

      case 'content_block_location':
        return {
          location: {
            type: 'documentChunk',
            documentIndex: citation.document_index,
            start: citation.start_block_index,
            end: citation.end_block_index,
          },
          source: citation.file_id ?? '',
          sourceContent: citedText,
          title: citation.document_title ?? '',
        }

      default:
        logger.warn(`citation_type=<${(citation as { type: string }).type}> | unsupported citation location | skipping`)
        return undefined
    }
  }

  /**
   * Logs a skipped server-side tool block, at warn level when the tool returned an error.
   *
   * @param contentBlock - The `content_block` of a `content_block_start` event
   */
  private _logServerToolBlock(contentBlock: { type: string; content?: unknown }): void {
    const errorCode = (contentBlock.content as { error_code?: string } | undefined)?.error_code
    if (errorCode !== undefined) {
      logger.warn(`block_type=<${contentBlock.type}>, error_code=<${errorCode}> | server-side tool failed`)
    } else {
      logger.debug(`block_type=<${contentBlock.type}> | skipping server-side tool block`)
    }
  }

  private _mapStopReason(anthropicReason: string): string {
    switch (anthropicReason) {
      case 'end_turn':
        return 'endTurn'
      case 'max_tokens':
        return 'maxTokens'
      case 'stop_sequence':
        return 'stopSequence'
      case 'tool_use':
        return 'toolUse'
      case 'pause_turn':
        return 'pauseTurn'
      case 'refusal':
        return 'refusal'
      case 'model_context_window_exceeded':
        return 'modelContextWindowExceeded'
      default:
        logger.warn(`stop_reason=<${anthropicReason}> | unknown anthropic stop reason`)
        return anthropicReason
    }
  }
}

/**
 * Drops the formatted messages left empty, which the API rejects anywhere but the trailing assistant turn. With
 * `temporaryMessages`, each user message's injected text follows it as a turn-scoped system message.
 *
 * @param messages - The messages of the request
 * @param formatted - The formatted messages, one per message
 * @param temporaryMessages - Whether to send injected text as turn-scoped system messages
 * @returns The messages to send
 */
function requestMessages(
  messages: Message[],
  formatted: Anthropic.MessageParam[],
  temporaryMessages: boolean
): Anthropic.MessageParam[] {
  const kept = formatted
    .map((message, index) => ({ message, source: messages[index]! }))
    .filter(({ message }) => message.content.length > 0)
  if (!temporaryMessages) return kept.map(({ message }) => message)
  return kept.flatMap(({ message, source }, index) => {
    const systemMessage = turnScopedSystemMessage(source)
    // The API rejects one followed directly by a user message. No assistant turn can have read it, so it is left out.
    if (!systemMessage || message.role !== 'user' || kept[index + 1]?.message.role === 'user') return [message]
    return [message, systemMessage]
  })
}

/**
 * The message's injected text as a system message the model reads only until a later user message exists. Once
 * cleared, it stays in the request but renders nothing, so the history before every later assistant turn is sent
 * unchanged. Never carries `cache_control`: a cleared message is not part of any cache key.
 *
 * @param message - A message of the conversation
 * @returns The system message, or `undefined` when the message has no injected text
 */
function turnScopedSystemMessage(message: Message): TurnScopedSystemMessage | undefined {
  const content = message.content.flatMap((block): Anthropic.TextBlockParam[] =>
    block.type === 'injectedBlock' ? [{ type: 'text', text: block.injected.text }] : []
  )
  if (content.length === 0) return undefined
  return { role: 'system', content, clear_at: 'next_user_message' }
}
