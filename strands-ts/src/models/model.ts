import {
  type ContentBlock,
  Message,
  type MessageMetadata,
  ReasoningBlock,
  type ProviderData,
  type ReasoningProviderData,
  type Role,
  type StopReason,
  ServerToolBlock,
  type SystemPrompt,
  TextBlock,
  ToolUseBlock,
} from '../types/messages.js'
import { CitationsBlock } from '../types/citations.js'
import type { Citation, CitationGeneratedContent } from '../types/citations.js'
import type { StateStore } from '../state-store.js'
import type { ToolChoice, ToolSpec } from '../tools/types.js'
import type { AgentMetadata } from '../agent/agent-metadata.js'
import type { z } from 'zod'
import {
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ModelContentBlockStopEvent,
  ModelMessageStartEvent,
  ModelMessageStopEvent,
  ModelMetadataEvent,
  ModelRedactionEvent,
  type ModelStreamEvent,
  type ServerToolDelta,
} from './streaming.js'
import { MaxTokensError, ModelError, normalizeError } from '../errors.js'
import type { Redaction } from '../hooks/events.js'
import { logger } from '../logging/logger.js'
import type { JSONValue } from '../types/json.js'
import { DEFAULT_CONTEXT_WINDOW_LIMIT } from './defaults.js'
import { lookupModelInfo, ModelInfo } from './model-info.js'
import { ownsServerTool } from './tool-references.js'
import { warnOnce } from '../logging/warn-once.js'
import { summarizeWithStream, type SummarizeResult } from './summarize.js'

/**
 * Fills `contextWindowLimit` on a config object when not explicitly set. Explicit values pass
 * through unchanged.
 *
 * Kept so `getConfig().contextWindowLimit` keeps its documented value. The filled value is resolved
 * through every layer below the user's (shared model info, then the `modelInfo` override), so
 * `Model.modelInfo` can take it at face value.
 *
 * @internal
 * @param config - The stored model config
 * @param modelId - The model ID to look up
 * @returns A new config with the limit filled in, or the original config if nothing to fill
 */
export function resolveConfigMetadata<T extends BaseModelConfig>(config: T, modelId: string): T {
  if (config.contextWindowLimit !== undefined) return config
  const contextWindow = ModelInfo.merge(lookupModelInfo(modelId), config.modelInfo).limits?.contextWindow
  if (contextWindow === undefined) return config
  return { ...config, contextWindowLimit: contextWindow }
}

/**
 * The `maxTokens` to send: the configured value, else the model's output ceiling from the shared model
 * info with the `modelInfo` override applied, else `undefined`. Reads the layers directly rather than
 * `Model.modelInfo` so `getConfig()` can call it.
 *
 * @internal
 * @param config - The stored model config
 * @param modelId - The model ID to look up
 * @returns The resolved `maxTokens`, or `undefined` when neither the user nor the model info says
 */
export function resolveMaxTokens(config: BaseModelConfig, modelId: string): number | undefined {
  if (config.maxTokens !== undefined) return config.maxTokens
  return ModelInfo.merge(lookupModelInfo(modelId), config.modelInfo).limits?.maxOutputTokens
}

class CitationAccumulator {
  citations: Citation[] = []
  content: CitationGeneratedContent[] = []

  push(citations: Citation[], content: CitationGeneratedContent[]): void {
    this.citations.push(...citations)
    this.content.push(...content)
  }

  hasData(): boolean {
    return this.citations.length > 0
  }

  reset(): void {
    this.citations = []
    this.content = []
  }
}

/**
 * Configuration for prompt caching.
 *
 * Providers consume only the fields they support.
 */
export interface CacheConfig {
  /**
   * Whether to skip caching for models that do not support it.
   * - "auto": cache only when the model is known to support it
   * - "anthropic": cache without that check, for model identifiers it cannot inspect
   *   (an application inference profile, for example)
   *
   * @defaultValue 'auto'
   */
  strategy?: 'auto' | 'anthropic'

  /**
   * TTL for every cache point, overridden by a per-section TTL. Provider default when omitted.
   *
   * Anthropic and Bedrock read checkpoints in the order tools, system prompt, messages, and reject a
   * longer TTL that follows a shorter one. A section that inherits this TTL (or the provider default)
   * therefore bends to fit the TTLs set on other sections, with a warning: `{ messagesTTL: '1h' }` sends
   * `'1h'` on the tools and system prompt checkpoints too, and `{ ttl: '1h', toolsTTL: '5m' }` sends `'5m'`
   * on every checkpoint. TTLs set on two sections that put a longer one after a shorter one, such
   * as `{ toolsTTL: '5m', messagesTTL: '1h' }`, throw when the model is configured.
   *
   * The system prompt section's TTL also fills in for a cache point placed by hand in the system prompt
   * that carries none of its own. A TTL written on such a point is left as written.
   */
  ttl?: CacheTTL

  /**
   * Cache the tool definitions. A TTL sets this section's duration; `false` disables it.
   *
   * @defaultValue true
   */
  toolsTTL?: boolean | CacheTTL

  /**
   * Cache the system prompt, auto-injecting a cache point at its end so repeated calls with the same
   * static system prefix hit the cache. A TTL sets this section's duration; `true` (the default) reads
   * the value from `ttl`; `false` disables systemPrompt cache injection.
   *
   * @defaultValue true
   */
  systemPromptTTL?: boolean | CacheTTL

  /**
   * Cache the conversation prefix, on the last user message. A TTL sets this section's duration;
   * `false` disables it.
   *
   * @defaultValue true
   */
  messagesTTL?: boolean | CacheTTL

  /**
   * Stable identity a prompt-cache-routing provider (OpenAI, LiteLLM) uses as its cache key. Left
   * unset, it is derived per request as `strands-<sessionId>` whenever the agent has a session
   * manager, so repeat runs of a session share a cache prefix with no key management. Set it to a
   * string to pin your own key; set it to `false` to opt out of routing entirely. The resolved key
   * (whether set or derived from the session id) is transmitted to the provider. Because the derived
   * key is resolved per request, it is not reflected in `getConfig()`.
   */
  cacheKey?: string | false
}

/**
 * TTL duration for a cache entry.
 *
 * The literals are the valid Anthropic options. Providers validate TTLs server-side.
 */
export type CacheTTL = '5m' | '1h' | (string & {})

/**
 * A cache section resolved to the values a provider emits.
 *
 * @internal
 */
export interface ResolvedCacheSection {
  /** Whether this section should carry a cache point. */
  enabled: boolean

  /** The TTL to emit, absent when no TTL applies. */
  ttl?: CacheTTL
}

/**
 * Resolves whether a cache section is enabled and which TTL it carries.
 *
 * @param section - The section as configured.
 * @param ttlFallbacks - TTLs to fall back to, most specific first.
 * @returns The section's enabled state and resolved TTL.
 *
 * @internal
 */
export function resolveCacheSection(
  section: boolean | CacheTTL | undefined,
  ...ttlFallbacks: (CacheTTL | undefined)[]
): ResolvedCacheSection {
  const enabled = section !== false
  const sectionTTL = typeof section === 'string' ? section : undefined
  const ttl = [sectionTTL, ...ttlFallbacks].find(Boolean)

  return ttl ? { enabled, ttl } : { enabled }
}

/**
 * The cache sections of a {@link CacheConfig}, in the order providers read their checkpoints.
 */
const CACHE_SECTIONS = ['toolsTTL', 'systemPromptTTL', 'messagesTTL'] as const

/**
 * A cache section of a {@link CacheConfig}, named by its field.
 *
 * @internal
 */
export type CacheSection = (typeof CACHE_SECTIONS)[number]

/**
 * The TTLs with a known duration, ranked shortest first. A point with no TTL takes the five-minute default.
 */
const CACHE_TTL_RANK: Record<string, number> = { '5m': 0, '1h': 1 }

/**
 * Resolves every cache section so that no checkpoint carries a longer TTL than one ahead of it.
 *
 * Checkpoints are read in the order tools, system prompt, messages, and Anthropic and Bedrock reject a
 * longer TTL after a shorter one. A TTL set on a section itself is kept as written. A section that only
 * inherits `ttl` or the provider default bends to fit: it is raised to a longer TTL set on a later
 * section, or lowered to a shorter TTL set on an earlier one, with a warning either way; a tools section the
 * caller never configured bends with a debug log instead. TTLs other than `'5m'` and `'1h'` take no part in the
 * ordering.
 *
 * @param cacheConfig - The caller's cache configuration.
 * @returns Each section's enabled state and TTL.
 * @throws Error when TTLs set on two sections put a longer one after a shorter one.
 *
 * @internal
 */
export function resolveCacheSections(cacheConfig: CacheConfig): Record<CacheSection, ResolvedCacheSection> {
  const sections = CACHE_SECTIONS.map((name) => {
    const value = cacheConfig[name]
    const resolved = resolveCacheSection(value, cacheConfig.ttl)
    const own = typeof value === 'string' && value !== ''
    return { name, resolved, own, rank: resolved.enabled ? CACHE_TTL_RANK[resolved.ttl ?? '5m'] : undefined }
  })
  const ranked = sections.filter((section) => section.own && section.rank !== undefined)

  for (const [index, later] of ranked.entries()) {
    const earlier = ranked.slice(0, index).find((section) => section.rank! < later.rank!)
    if (earlier) {
      throw new Error(
        `cacheConfig.${earlier.name}=<${earlier.resolved.ttl}> is shorter than cacheConfig.${later.name}=<${later.resolved.ttl}> | ` +
          'cache checkpoints are read as tools, system prompt, messages, and a longer ttl may not follow a shorter one'
      )
    }
  }

  for (const [index, section] of sections.entries()) {
    if (section.own || section.rank === undefined) continue
    const floor = ranked.find((other) => sections.indexOf(other) > index && other.rank! > section.rank!)
    const cap = ranked.filter((other) => sections.indexOf(other) < index && other.rank! < section.rank!).at(-1)
    if (floor) {
      const message = `section=<${section.name}>, ttl=<${section.resolved.ttl ?? 'default'}>, ${floor.name}=<${floor.resolved.ttl}> | raised the inherited cache ttl, a longer ttl may not follow a shorter one`
      // A tools section the caller never configured is only logged: there is nothing for them to change.
      if (section.name === 'toolsTTL' && cacheConfig.toolsTTL === undefined) {
        logger.debug(message)
      } else {
        warnOnce(logger, message)
      }
      section.resolved = { enabled: true, ttl: floor.resolved.ttl! }
    } else if (cap) {
      warnOnce(
        logger,
        `section=<${section.name}>, ttl=<${section.resolved.ttl}>, ${cap.name}=<${cap.resolved.ttl}> | lowered the inherited cache ttl, a longer ttl may not follow a shorter one`
      )
      section.resolved = { enabled: true, ttl: cap.resolved.ttl! }
    }
  }

  return Object.fromEntries(sections.map((section) => [section.name, section.resolved])) as Record<
    CacheSection,
    ResolvedCacheSection
  >
}

/**
 * The most cache points Anthropic and Bedrock accept in one request, across tools, system and messages.
 *
 * @internal
 */
export const MAX_CACHE_POINTS = 4

/**
 * Drops the cache points over {@link MAX_CACHE_POINTS}, the earliest first, with a one-time warning (a debug log for
 * the provider's default tools point).
 *
 * A point caches everything ahead of it, so a dropped point's content stays in the prefix a later point caches.
 * The last point ahead of the conversation (covering tools and system, which every call reads) and the last point
 * in the conversation are always kept. So is the last `'1h'` point, which is often the earliest, so that a 1h TTL the
 * caller set still caches its prefix for an hour. Dropping points keeps the TTLs of the rest in order. Parts are never
 * changed.
 *
 * @param sections - The request's parts in request order: tools, then system, then each message.
 * @param conversationStart - The index of the first section that belongs to the conversation.
 * @param isPoint - Whether a part carries a cache point.
 * @param pointTTL - The TTL of a part's cache point, or `undefined` when it has none.
 * @param withoutPoint - The part without its cache point, or `undefined` to drop the whole part.
 * @param defaultToolsPoint - Whether the provider placed the last point in the tools section for a caller who never
 *   configured tool caching. Dropping it is logged at debug level, not warned. Points the caller placed on earlier
 *   tools are still warned about.
 * @returns The sections with the extra points dropped, or `undefined` when the request is within the limit.
 *
 * @internal
 */
export function limitCachePoints<T>(
  sections: readonly (readonly T[])[],
  conversationStart: number,
  isPoint: (part: T) => boolean,
  pointTTL: (part: T) => string | undefined,
  withoutPoint: (part: T) => T | undefined,
  defaultToolsPoint = false
): T[][] | undefined {
  const points = sections.flatMap((parts, index) =>
    parts.flatMap((part, partIndex) => (isPoint(part) ? [[index, partIndex, pointTTL(part)] as const] : []))
  )
  const excess = points.length - MAX_CACHE_POINTS
  if (excess <= 0) return undefined

  const kept = [
    points.filter(([index]) => index < conversationStart).at(-1),
    points.filter(([index]) => index >= conversationStart).at(-1),
    points.filter(([, , ttl]) => ttl === '1h').at(-1),
  ]
  const dropped = new Set(
    points
      .filter((point) => !kept.includes(point))
      .slice(0, excess)
      .map(([index, partIndex]) => `${index}:${partIndex}`)
  )
  // The provider places its default tools point after every tool the caller could mark, so it is the last one there.
  const defaultPoint = defaultToolsPoint ? points.filter(([index]) => index === 0).at(-1) : undefined
  const defaultDropped = defaultPoint !== undefined && dropped.has(`${defaultPoint[0]}:${defaultPoint[1]}`)
  if (defaultDropped) {
    logger.debug(`limit=<${MAX_CACHE_POINTS}> | dropped the default tools cache point over the limit`)
  }
  const reported = dropped.size - (defaultDropped ? 1 : 0)
  if (reported > 0) {
    warnOnce(
      logger,
      `count=<${reported}>, limit=<${MAX_CACHE_POINTS}> | dropped the earliest cache points over the limit, a later point caches their content`
    )
  }

  return sections.map((parts, index) =>
    parts.flatMap((part, partIndex) => {
      if (!dropped.has(`${index}:${partIndex}`)) return [part]
      const stripped = withoutPoint(part)
      return stripped === undefined ? [] : [stripped]
    })
  )
}

/**
 * Base configuration interface for all model providers.
 *
 * This interface defines the common configuration properties that all
 * model providers should support. Provider-specific configurations
 * should extend this interface.
 */
export interface BaseModelConfig {
  /**
   * The model identifier.
   * This typically specifies which model to use from the provider's catalog.
   */
  modelId?: string

  /**
   * Maximum number of tokens to generate in the response.
   *
   * @see Provider-specific documentation for exact behavior
   */
  maxTokens?: number

  /**
   * Controls randomness in generation.
   *
   * @see Provider-specific documentation for valid range
   */
  temperature?: number

  /**
   * Controls diversity via nucleus sampling.
   *
   * @see Provider-specific documentation for details
   */
  topP?: number

  /**
   * Maximum context window size in tokens for the model.
   *
   * The same fact as `modelInfo.limits.contextWindow`; setting it here is shorthand for setting it
   * through `modelInfo`, and it wins over the shared model info. When both are set, `modelInfo` wins.
   * When not provided, vended providers still populate it from the shared model info for
   * callers that read `getConfig()`; `modelInfo` is the resolved view to read.
   */
  contextWindowLimit?: number

  /**
   * Overrides for what the SDK knows about the model. Fields set here win over the shared model
   * info and the provider; `capabilities.stateful` changes how the agent loop sends history, so set
   * it only for a provider that keeps state server-side. `updateConfig({ modelInfo })` replaces the
   * previous override entirely, it does not merge into it.
   */
  modelInfo?: ModelInfo
}

/**
 * Options interface for configuring streaming model invocation.
 */
export interface StreamOptions {
  /**
   * Optional cancellation signal that a provider implementation can forward to abort an in-flight request.
   * Support is provider-dependent.
   */
  cancelSignal?: AbortSignal

  /**
   * System prompt to guide the model's behavior.
   * Can be a simple string or an array of content blocks for advanced caching.
   */
  systemPrompt?: SystemPrompt

  /**
   * Array of tool specifications that the model can use.
   */
  toolSpecs?: ToolSpec[]

  /**
   * Controls how the model selects tools to use.
   */
  toolChoice?: ToolChoice

  /**
   * Runtime state for model providers that manage server-side conversation state.
   * The model can read and write this state during streaming (e.g., to store a
   * response ID for conversation chaining). Mutations via `set`/`delete` are
   * visible to the caller after the stream completes.
   */
  modelState?: StateStore

  /** How many trailing blocks of the last user message are rebuilt on every call. */
  dynamicTrailingBlocks?: number

  /** Metadata of the invoking agent, supplied per request. */
  agentMetadata?: AgentMetadata

  /**
   * Schema this call must produce, set by the agent on its structured output retry so the provider can choose how to
   * enforce it. The response must then be either a call to the tool named in `toolChoice` or a final text response
   * whose text is exactly one JSON object that validates against this schema.
   */
  structuredOutputSchema?: z.ZodSchema

  /**
   * Names of the tools in `toolSpecs` this call defers. A provider whose model defers tools natively
   * (`modelInfo.capabilities.deferredToolLoading` is `'native'`) keeps their input schemas out of the model's context
   * until the model loads them; every other provider ignores it.
   *
   * @internal
   */
  deferredTools?: ReadonlySet<string>

  /**
   * The `Offload.defer` config's `search`, on a call that defers tools. Unset, the call's loader in `toolSpecs` is
   * `load_tools`; set, it is `search_tools`, and a provider whose model defers tools natively searches with its own
   * tool search in its place under `'auto'` or `'server'`. A provider treats only the call's loader as the loader, so a
   * tool with the other name is an ordinary tool.
   *
   * @internal
   */
  toolSearch?: 'auto' | 'client' | 'server'
}

/**
 * Options for counting tokens in a set of messages.
 */
export interface CountTokensOptions {
  /**
   * System prompt to guide the model's behavior.
   * Can be a simple string or an array of content blocks for advanced caching.
   */
  systemPrompt?: SystemPrompt

  /**
   * Array of tool specifications to include in the count.
   */
  toolSpecs?: ToolSpec[]

  /**
   * Names of the tools in `toolSpecs` the request defers, as in {@link StreamOptions.deferredTools}, so the count
   * measures them as the request sends them.
   *
   * @internal
   */
  deferredTools?: ReadonlySet<string>

  /**
   * How the request's deferred tools are searched, as in {@link StreamOptions.toolSearch}.
   *
   * @internal
   */
  toolSearch?: 'auto' | 'client' | 'server'
}

/**
 * Options for {@link Model.summarize}.
 */
export interface SummarizeOptions {
  /**
   * The request's system prompt.
   */
  systemPrompt?: SystemPrompt

  /**
   * The request's tool specifications.
   */
  toolSpecs?: ToolSpec[]

  /**
   * Summarization instructions replacing the default ones, which `undefined` or `''` keeps. The base
   * implementation's instruction not to act on the request or call tools is always sent.
   */
  instructions?: string

  /**
   * Signal that aborts the call.
   */
  cancelSignal?: AbortSignal

  /**
   * Metadata of the invoking agent, as passed to `stream()`. A provider may consult it to derive a prompt-cache
   * routing key, so a replay can share the agent's cache.
   */
  agentMetadata?: AgentMetadata

  /**
   * Names of the tools in `toolSpecs` the request defers, as in {@link StreamOptions.deferredTools}.
   *
   * @internal
   */
  deferredTools?: ReadonlySet<string>

  /**
   * How the request's deferred tools are searched, as in {@link StreamOptions.toolSearch}.
   *
   * @internal
   */
  toolSearch?: 'auto' | 'client' | 'server'
}

/**
 * Result interface for the streamAggregated method.
 * Contains the complete message, stop reason, and optional metadata.
 */
export interface StreamAggregatedResult {
  /**
   * The complete message from the model.
   */
  message: Message

  /**
   * The reason why the model stopped generating.
   */
  stopReason: StopReason

  /**
   * Optional metadata about the model invocation, including usage statistics and metrics.
   */
  metadata?: ModelMetadataEvent

  /**
   * Optional redaction information when guardrails blocked input.
   * Output redaction is handled by updating the message directly.
   */
  redaction?: Redaction
}

/**
 * Base abstract class for model providers.
 * Defines the contract that all model provider implementations must follow.
 *
 * Model providers handle communication with LLM APIs and implement streaming
 * responses using async iterables.
 *
 * @typeParam T - Model configuration type extending BaseModelConfig
 */
export abstract class Model<T extends BaseModelConfig = BaseModelConfig> {
  /**
   * Updates the model configuration.
   * Merges the provided configuration with existing settings.
   *
   * @param modelConfig - Configuration object with model-specific settings to update
   */
  abstract updateConfig(modelConfig: T): void

  /**
   * Retrieves the current model configuration.
   *
   * @returns The current configuration object
   */
  abstract getConfig(): T

  /**
   * The model ID from the current configuration, if configured.
   */
  get modelId(): string | undefined {
    return this.getConfig().modelId
  }

  /**
   * Whether this model manages conversation state server-side.
   *
   * When `true`, the server tracks conversation context across turns, so the SDK
   * sends only the latest message instead of the full history. After each invocation,
   * the agent's local message history is cleared automatically.
   *
   * Reads `modelInfo.capabilities.stateful`, so a provider that keeps state server-side sets it there
   * (see {@link modelInfo}) and a `modelInfo` config override can change it.
   *
   * @returns `false` when unknown
   */
  get stateful(): boolean {
    return this.modelInfo.capabilities?.stateful ?? false
  }

  /**
   * Everything the SDK knows about the configured model, resolved on each read. Layers, later ones winning: the shared
   * model info for `modelId`, `temporaryMessages` off (a provider that sends them turns them back on),
   * `deferredToolLoading` as `'stubs'` unless the shared info says `'unsupported'` (a provider that defers natively
   * says `'native'`), the `contextWindowLimit` config value, and the `modelInfo` config override. Each read returns a
   * new record, so do not compare reads by reference.
   *
   * A provider that knows better than the shared model info overrides this getter: put its facts over
   * `super.modelInfo`, then the user's `getConfig().modelInfo` over those so the override still wins:
   * `ModelInfo.merge(super.modelInfo, { capabilities: { promptCaching: 'auto' } }, this.getConfig().modelInfo)`.
   * Do not read {@link stateful} inside the override; it reads this getter.
   */
  get modelInfo(): ModelInfo {
    const config = this.getConfig()
    const shared = lookupModelInfo(this.modelId ?? '')
    const deferredToolLoading = shared.capabilities?.deferredToolLoading === 'unsupported' ? 'unsupported' : 'stubs'
    return ModelInfo.merge(
      shared,
      {
        capabilities: { temporaryMessages: false, deferredToolLoading },
        limits: { contextWindow: config.contextWindowLimit },
      },
      config.modelInfo
    )
  }

  /**
   * Streams a conversation with the model.
   * Returns an async iterable that yields streaming events as they occur.
   *
   * @param messages - Array of conversation messages
   * @param options - Optional streaming configuration
   * @returns Async iterable of streaming events
   */
  abstract stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent>

  /**
   * Count tokens for the given input before sending to the model.
   *
   * Used for proactive context management (e.g., triggering compression at a threshold).
   * The base implementation uses a character-based heuristic (chars/4 for text, chars/2 for JSON). It counts only the
   * latest user message's injected blocks, the ones a model reads.
   *
   * Subclasses should override this method to use native token counting APIs
   * (e.g., Bedrock CountTokens, Anthropic countTokens, Gemini countTokens)
   * for improved accuracy, falling back to `super.countTokens()` on API failure.
   *
   * @param messages - Array of conversation messages to count tokens for
   * @param options - Optional options containing system prompt and tool specs
   * @returns Total input token count
   */
  async countTokens(messages: Message[], options?: CountTokensOptions): Promise<number> {
    return estimateTokensHeuristic(messages, options, this.modelInfo)
  }

  /**
   * Summarizes `messages`.
   *
   * `messages` is a request as the caller would send it to `stream()`, along with its tool specs and system
   * prompt. The base implementation sends that request closed by an instruction not to act on it or call tools,
   * followed by `instructions` (or default ones), and otherwise as given, so a caller that replays its own
   * conversation can share its prompt cache. The summary is the reply's text, including a reply cut off at the
   * output limit or a stop sequence. A reply that ends for another reason, such as a cancellation or a guardrail, or
   * that holds no text, gives an empty result. A reply that ends with `toolUse` is asked for once more without the
   * tool specs, and its tool call is never run.
   *
   * Every summary is a `summaryBlock`. The base implementation leaves its `provider` unset. A provider that reports
   * `modelInfo.capabilities.serverSideSummary` as `true` overrides this method to summarize server-side and sets
   * `provider` to its own name, using the base implementation when the capability is off or the server-side
   * summary fails, as `AnthropicModel` does. A summary with a `provider` can stand in for the messages it
   * summarized only when they start at the conversation's first message; a caller that summarizes anything else
   * uses only its text.
   *
   * @param messages - The request to summarize, left unmodified
   * @param options - The request's system prompt and tools, summarization instructions, cancel signal and agent metadata
   * @returns The summary and the token usage of the calls made for it
   */
  async summarize(messages: Message[], options?: SummarizeOptions): Promise<SummarizeResult> {
    return summarizeWithStream(this, messages, options)
  }

  /**
   * Estimate the fraction of the model's context window consumed by the given input token count.
   *
   * Resolves the model's context window limit (falling back to {@link DEFAULT_CONTEXT_WINDOW_LIMIT}
   * with a warning when not configured) and returns `inputTokens / contextWindowLimit`.
   *
   * @param inputTokens - Total input token count (e.g. from a model event's projectedInputTokens)
   * @returns Token usage ratio (0–1+; above 1.0 means overflow)
   */
  estimateUtilization(inputTokens: number): number {
    let contextWindowLimit = this.modelInfo.limits?.contextWindow
    if (!contextWindowLimit) {
      contextWindowLimit = DEFAULT_CONTEXT_WINDOW_LIMIT
      warnOnce(
        logger,
        `contextWindowLimit is not set on the model, using default of ${DEFAULT_CONTEXT_WINDOW_LIMIT} for utilization estimate | set contextWindowLimit in your model config for accurate results`
      )
    }

    return inputTokens / contextWindowLimit
  }

  /**
   * Converts event data to event class representation
   *
   * @param event_data - Interface representation of event
   * @returns Class representation of event
   */
  private _convert_to_class_event(event_data: ModelStreamEvent): ModelStreamEvent {
    switch (event_data.type) {
      case 'modelMessageStartEvent':
        return new ModelMessageStartEvent(event_data)
      case 'modelContentBlockStartEvent':
        return new ModelContentBlockStartEvent(event_data)
      case 'modelContentBlockDeltaEvent':
        return new ModelContentBlockDeltaEvent(event_data)
      case 'modelContentBlockStopEvent':
        return new ModelContentBlockStopEvent(event_data)
      case 'modelMessageStopEvent':
        return new ModelMessageStopEvent(event_data)
      case 'modelMetadataEvent':
        return new ModelMetadataEvent(event_data)
      case 'modelRedactionEvent':
        return new ModelRedactionEvent(event_data)
      default:
        throw new Error(`Unsupported event type: ${(event_data as { type: string }).type}`)
    }
  }

  /**
   * Streams a conversation with aggregated content blocks and messages.
   * Returns an async generator that yields streaming events and content blocks, and returns the final message with stop reason and optional metadata.
   *
   * This method enhances the basic stream() by collecting streaming events into complete
   * ContentBlock and Message objects, which are needed by the agentic loop for tool execution
   * and conversation management.
   *
   * The method yields:
   * - ModelStreamEvent - Original streaming events (passed through)
   * - ContentBlock - Complete content block (emitted when block completes)
   *
   * The method returns:
   * - StreamAggregatedResult containing the complete message, stop reason, and optional metadata
   *
   * All exceptions thrown from this method are wrapped in ModelError to provide
   * a consistent error type for model-related errors. Specific error subtypes like
   * ContextWindowOverflowError, ModelThrottledError, and MaxTokensError are preserved.
   *
   * @param messages - Array of conversation messages
   * @param options - Optional streaming configuration
   * @returns Async generator yielding ModelStreamEvent | ContentBlock and returning a StreamAggregatedResult
   * @throws ModelError - Base class for all model-related errors
   * @throws ContextWindowOverflowError - When input exceeds the model's context window
   * @throws ModelThrottledError - When the model provider throttles requests
   * @throws MaxTokensError - When the model reaches its maximum token limit
   */
  async *streamAggregated(
    messages: Message[],
    options?: StreamOptions
  ): AsyncGenerator<ModelStreamEvent | ContentBlock, StreamAggregatedResult, undefined> {
    try {
      // State maintained in closure
      // Providers can end an empty turn with only a stop event, so a message is assumed to be the assistant's.
      let messageRole: Role = 'assistant'
      const contentBlocks: ContentBlock[] = []
      let accumulatedText = ''
      let accumulatedToolInput = ''
      let toolName = ''
      let toolUseId = ''
      let toolReasoningSignature = ''
      let toolProviderData: ProviderData | undefined
      let serverTool: ServerToolDelta | undefined
      let accumulatedReasoning: {
        text?: string
        signature?: string
        redactedContent?: Uint8Array
        providerData?: ReasoningProviderData
      } = {}
      const accumulatedCitations = new CitationAccumulator()
      let stoppedMessage: Message | null = null
      let finalStopReason: StopReason | null = null
      let metadata: ModelMetadataEvent | undefined = undefined
      let redactionMessage: string | undefined = undefined
      let toolInputParseError: SyntaxError | undefined = undefined
      // Tool blocks whose input parsed only after appending closers, keyed by their index in contentBlocks.
      // The stop reason arrives after the block, so they are applied once it is known not to be maxTokens.
      const repairedToolUses = new Map<number, ToolUseBlock>()

      const resetContentBlockState = (): void => {
        accumulatedText = ''
        accumulatedToolInput = ''
        toolName = ''
        toolUseId = ''
        toolReasoningSignature = ''
        toolProviderData = undefined
        accumulatedReasoning = {}
        accumulatedCitations.reset()
        serverTool = undefined
      }

      for await (const event_data of this.stream(messages, options)) {
        const event = this._convert_to_class_event(event_data)

        // A new reasoning payload after a signature starts a block, even under the same index.
        if (
          event.type === 'modelContentBlockDeltaEvent' &&
          event.delta.type === 'reasoningContentDelta' &&
          accumulatedReasoning.signature !== undefined &&
          (event.delta.text || event.delta.redactedContent)
        ) {
          const block = new ReasoningBlock({ ...accumulatedReasoning })
          accumulatedReasoning = {}
          contentBlocks.push(block)
          yield block
        }

        yield* applyRepairedToolUses(event, repairedToolUses, contentBlocks)
        yield event // Pass through immediately

        // Aggregation logic based on event type
        switch (event.type) {
          case 'modelMessageStartEvent':
            messageRole = event.role
            contentBlocks.length = 0 // Reset
            break

          case 'modelContentBlockStartEvent':
            resetContentBlockState()
            if (event.start?.type === 'toolUseStart') {
              toolName = event.start.name
              toolUseId = event.start.toolUseId
              toolReasoningSignature = event.start.reasoningSignature ?? ''
              toolProviderData = event.start.providerData
            }
            break

          case 'modelContentBlockDeltaEvent': {
            switch (event.delta.type) {
              case 'textDelta':
                accumulatedText += event.delta.text
                break
              case 'toolUseInputDelta':
                accumulatedToolInput += event.delta.input
                break
              case 'reasoningContentDelta':
                if (event.delta.text) accumulatedReasoning.text = (accumulatedReasoning.text ?? '') + event.delta.text
                if (event.delta.signature) accumulatedReasoning.signature = event.delta.signature
                if (event.delta.redactedContent) accumulatedReasoning.redactedContent = event.delta.redactedContent
                if (event.delta.providerData) accumulatedReasoning.providerData = event.delta.providerData
                break
              case 'citationsDelta':
                accumulatedCitations.push(event.delta.citations, event.delta.content)
                break
              case 'serverToolDelta':
                serverTool = event.delta
                break
            }
            break
          }

          case 'modelContentBlockStopEvent': {
            // Finalize and emit complete ContentBlock
            let block: ContentBlock
            try {
              if (toolUseId) {
                block = toolUseBlock(
                  {
                    name: toolName,
                    toolUseId,
                    reasoningSignature: toolReasoningSignature,
                    providerData: toolProviderData,
                  },
                  accumulatedToolInput ? JSON.parse(accumulatedToolInput) : {}
                )
              } else if (serverTool) {
                block = new ServerToolBlock(serverTool)
              } else if (Object.keys(accumulatedReasoning).length > 0) {
                block = new ReasoningBlock({
                  ...accumulatedReasoning,
                })
              } else if (accumulatedCitations.hasData()) {
                block = new CitationsBlock({
                  citations: accumulatedCitations.citations,
                  // Citations deltas that ground already-streamed text carry no content of their own.
                  content:
                    accumulatedCitations.content.length > 0
                      ? accumulatedCitations.content
                      : accumulatedText
                        ? [{ text: accumulatedText }]
                        : [],
                })
              } else {
                block = new TextBlock(accumulatedText)
              }
              contentBlocks.push(block)
              yield block
            } catch (e: unknown) {
              if (e instanceof SyntaxError) {
                const repairedInput = parseWithMissingClosers(accumulatedToolInput)
                if (repairedInput === undefined) {
                  logger.error('unable to parse tool input JSON', e)
                  toolInputParseError = e
                } else {
                  repairedToolUses.set(
                    contentBlocks.length,
                    toolUseBlock(
                      {
                        name: toolName,
                        toolUseId,
                        reasoningSignature: toolReasoningSignature,
                        providerData: toolProviderData,
                      },
                      repairedInput
                    )
                  )
                }
                // Kept for the maxTokens partial message; any other stop reason swaps in the repaired block or throws on toolInputParseError.
                contentBlocks.push(
                  toolUseBlock({ name: toolName, toolUseId, reasoningSignature: toolReasoningSignature }, {})
                )
                toolUseId = ''
                toolName = ''
                toolReasoningSignature = ''
              }
            } finally {
              resetContentBlockState()
            }
            break
          }

          case 'modelMessageStopEvent':
            // Store message and stop reason
            stoppedMessage = new Message({
              role: messageRole,
              content: contentBlocks.filter((block) => !(block instanceof TextBlock && block.text.trim() === '')),
            })
            finalStopReason = event.stopReason!
            break

          case 'modelMetadataEvent':
            // Store metadata, keeping the last one if multiple events occur
            metadata = event
            break

          case 'modelRedactionEvent':
            // Handle content redaction from guardrails
            if (event.inputRedaction) {
              // Store redaction message for agent to handle input message redaction
              redactionMessage = event.inputRedaction.replaceContent
            }
            if (event.outputRedaction) {
              // Update output message directly with redacted content
              // Redaction event comes after modelMessageStopEvent, so we overwrite stoppedMessage
              stoppedMessage = new Message({
                role: 'assistant',
                content: [new TextBlock(event.outputRedaction.replaceContent)],
              })
            }
            break

          default:
            break
        }
      }

      if (!stoppedMessage || !finalStopReason) {
        // If we exit the loop without completing a message or stop reason, throw an error
        throw new ModelError(
          'Stream ended without completing a message',
          toolInputParseError ? { cause: toolInputParseError } : undefined
        )
      }

      // Attach metadata after redaction so it applies to the final message.
      const messageMetadata: MessageMetadata = {
        ...(metadata?.usage !== undefined && { usage: metadata.usage }),
        ...(metadata?.metrics !== undefined && { metrics: metadata.metrics }),
      }
      if (Object.keys(messageMetadata).length > 0) {
        stoppedMessage = new Message({
          role: stoppedMessage.role,
          content: stoppedMessage.content,
          metadata: messageMetadata,
        })
      }

      // Handle stop reason
      if (finalStopReason === 'maxTokens') {
        throw new MaxTokensError('Model reached maximum token limit.', stoppedMessage)
      }

      if (toolInputParseError !== undefined) {
        throw new ModelError('unable to parse tool input JSON', { cause: toolInputParseError })
      }

      // Return the final message with stop reason and optional metadata
      const result: StreamAggregatedResult = {
        message: stoppedMessage,
        stopReason: finalStopReason,
      }
      if (metadata !== undefined) {
        result.metadata = metadata
      }
      if (redactionMessage !== undefined) {
        result.redaction = { userMessage: redactionMessage }
      }
      return result
    } catch (error) {
      // Wrap non-ModelError errors in ModelError
      if (error instanceof ModelError) {
        throw error
      }
      const normalizedError = normalizeError(error)
      throw new ModelError(normalizedError.message, { cause: error })
    }
  }
}

/**
 * Estimate tokens for a content block using character-based heuristics.
 *
 * @param block - Content block to estimate tokens for
 * @returns Estimated token count
 */
function estimateContentBlockTokens(block: ContentBlock): number {
  let total = 0

  switch (block.type) {
    case 'textBlock':
      total += heuristicText(block.text)
      break
    case 'toolUseBlock':
      total += heuristicText(block.name)
      total += heuristicJson(block.input)
      break
    case 'toolResultBlock':
      for (const item of block.content) {
        if (item.type === 'textBlock') {
          total += heuristicText(item.text)
        } else if (item.type === 'jsonBlock') {
          total += heuristicJson(item.json)
        }
      }
      break
    case 'reasoningBlock':
      if (block.text) total += heuristicText(block.text)
      break
    case 'guardContentBlock':
      if (block.text) total += heuristicText(block.text.text)
      break
    case 'citationsBlock':
      for (const item of block.content) {
        if ('text' in item) total += heuristicText(item.text)
      }
      break
    case 'injectedBlock':
      total += heuristicText(block.injected.text)
      break
    case 'summaryBlock':
      total += heuristicText(block.text)
      break
    case 'serverToolBlock':
      total += heuristicJson(block.providerData.data)
      break
    default:
      break
  }

  return total
}

/**
 * Estimate token count using character-based heuristics (text: chars/4, JSON: chars/2).
 * Dependency-free fallback used by the base Model class.
 */
function estimateTokensHeuristic(
  messages: Message[],
  options: CountTokensOptions | undefined,
  modelInfo: ModelInfo
): number {
  let total = 0

  if (options?.systemPrompt) {
    if (typeof options.systemPrompt === 'string') {
      total += heuristicText(options.systemPrompt)
    } else {
      for (const block of options.systemPrompt) {
        if (block.type === 'textBlock') total += heuristicText(block.text)
        else if (block.type === 'guardContentBlock' && block.text) total += heuristicText(block.text.text)
      }
    }
  }

  total += estimateMessageTokens(messages)

  return total + estimateToolTokens(messages, options, modelInfo)
}

/** Counts the tool specs, each deferred one by its name and description until a block this model owns loads it. */
function estimateToolTokens(
  messages: Message[],
  options: CountTokensOptions | undefined,
  modelInfo: ModelInfo
): number {
  const deferred = options?.deferredTools
  const loaded = deferred?.size ? searchedTools(messages, modelInfo) : new Set<string>()
  return (options?.toolSpecs ?? []).reduce((total, spec) => {
    const unloaded = deferred?.has(spec.name) && !loaded.has(spec.name)
    return total + heuristicJson(unloaded ? { name: spec.name, description: spec.description } : spec)
  }, 0)
}

/** The tools the provider's tool search loaded in blocks this model owns, which it has in full. */
function searchedTools(messages: Message[], modelInfo: ModelInfo): Set<string> {
  return new Set(
    messages.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === 'serverToolBlock' && ownsServerTool(block, modelInfo) ? block.loadedTools : []
      )
    )
  )
}

/** Counts the messages, with only the latest user message's injected blocks, the ones a model reads. */
function estimateMessageTokens(messages: Message[]): number {
  const latestUser = latestUserIndex(messages)
  return messages
    .flatMap((message, index) =>
      index === latestUser ? message.content : message.content.filter((block) => block.type !== 'injectedBlock')
    )
    .reduce((total, block) => total + estimateContentBlockTokens(block), 0)
}

/**
 * Index of the latest user message, or -1 when there is none.
 *
 * @internal
 */
export function latestUserIndex(messages: Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.role === 'user') return index
  }
  return -1
}

function heuristicText(text: string): number {
  return Math.ceil(text.length / 4)
}

/**
 * Estimates the tokens of a JSON value the way {@link Model.countTokens} does by default.
 *
 * @param obj - The value to estimate
 * @returns The estimated token count, or 0 when the value can't be serialized
 * @internal
 */
export function heuristicJson(obj: unknown): number {
  try {
    return Math.ceil(JSON.stringify(obj).length / 2)
  } catch {
    logger.debug('unable to serialize object for token estimation, skipping')
    return 0
  }
}

interface ToolUseParts {
  name: string
  toolUseId: string
  reasoningSignature: string
  providerData?: ProviderData | undefined
}

function toolUseBlock(parts: ToolUseParts, input: JSONValue): ToolUseBlock {
  return new ToolUseBlock({
    name: parts.name,
    toolUseId: parts.toolUseId,
    input,
    ...(parts.reasoningSignature && { reasoningSignature: parts.reasoningSignature }),
    ...(parts.providerData && { providerData: parts.providerData }),
  })
}

/**
 * Swaps repaired tool use blocks into the message and yields them ahead of a message stop that is not maxTokens.
 * A maxTokens stop means the input was cut off by the output limit, so it is never repaired.
 *
 * @param event - The stream event about to be passed through
 * @param repaired - Repaired blocks keyed by their index in contentBlocks
 * @param contentBlocks - The message content being aggregated
 */
function* applyRepairedToolUses(
  event: ModelStreamEvent,
  repaired: Map<number, ToolUseBlock>,
  contentBlocks: ContentBlock[]
): Generator<ToolUseBlock> {
  if (event.type !== 'modelMessageStopEvent' || event.stopReason === 'maxTokens') return
  for (const [index, block] of repaired) {
    logger.warn(
      `tool_name=<${block.name}>, tool_use_id=<${block.toolUseId}> | appended missing closing brackets to tool input JSON`
    )
    contentBlocks[index] = block
    yield block
  }
  repaired.clear()
}

/**
 * Parses JSON that is valid except for missing closing `}` / `]` characters at the end.
 *
 * Only appends characters, so the model's own input is never altered or dropped.
 *
 * @param text - The accumulated JSON text that failed to parse
 * @returns The parsed value, or undefined when appending closers does not make the text valid
 */
function parseWithMissingClosers(text: string): JSONValue | undefined {
  const closers: string[] = []
  let inString = false
  let escaped = false
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
    } else if (char === '{') {
      closers.push('}')
    } else if (char === '[') {
      closers.push(']')
    } else if (char === '}' || char === ']') {
      closers.pop()
    }
  }
  if (closers.length === 0) return undefined
  try {
    return JSON.parse(text + closers.reverse().join('')) as JSONValue
  } catch {
    return undefined
  }
}
