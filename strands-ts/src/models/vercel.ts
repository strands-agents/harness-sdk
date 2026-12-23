/**
 * Vercel LanguageModelV3 model provider implementation.
 *
 * This module provides integration with any Vercel v3 compatible model provider,
 * supporting streaming responses, tool use, and reasoning content.
 *
 * @see https://github.com/vercel/ai/tree/main/packages/provider/src/language-model/v3
 */
import type {
  JSONObject,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FilePart,
  LanguageModelV3FinishReason,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3ReasoningPart,
  LanguageModelV3StreamPart,
  LanguageModelV3TextPart,
  LanguageModelV3ToolCallPart,
  LanguageModelV3ToolChoice,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3ToolResultPart,
  LanguageModelV3Usage,
  SharedV3ProviderOptions,
  SharedV3ProviderMetadata,
} from '@ai-sdk/provider'
import { APICallError } from '@ai-sdk/provider'
import { isThinkingBindingError } from './thinking-binding.js'
import type { SystemPrompt, StopReason } from '../types/messages.js'
import type { ToolChoice, ToolSpec } from '../tools/types.js'
import type { ModelStreamEvent, Usage } from './streaming.js'
import { Message, TextBlock, type ReasoningBlock, type ToolResultContent } from '../types/messages.js'
import { decodeBase64, encodeBase64, ImageBlock, DocumentBlock, VideoBlock } from '../types/media.js'
import {
  Model,
  resolveCacheSections,
  type BaseModelConfig,
  type CacheConfig,
  type CacheTTL,
  type ResolvedCacheSection,
  type StreamOptions,
} from './model.js'
import { SERVER_SIDE_SUMMARY_OFF, ModelInfo } from './model-info.js'
import { bedrockCacheModelInfo, bedrockLimitsCachePoints } from './bedrock-cache.js'
import { resolveOpenAICache, warnUnsupportedRetention } from './openai/cache.js'
import {
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ModelContentBlockStopEvent,
  ModelMessageStartEvent,
  ModelMessageStopEvent,
  ModelMetadataEvent,
} from './streaming.js'
import {
  ContextWindowOverflowError,
  ModelError,
  ModelThrottledError,
  ModelNetworkError,
  isFetchNetworkError,
} from '../errors.js'
import { toMimeType } from '../mime.js'
import { logger } from '../logging/logger.js'
import { warnOnce } from '../logging/warn-once.js'

/**
 * Error message patterns that indicate context window overflow.
 * These patterns are common across Vercel providers (Bedrock, OpenAI, Anthropic, etc.).
 */
const CONTEXT_WINDOW_OVERFLOW_PATTERNS = [
  'too many tokens',
  'context length',
  'context_length_exceeded',
  'max_tokens exceeded',
  'too many total text bytes',
  'input is too long for requested model',
  'prompt is too long',
  'input too long',
]

/**
 * Call option fields from LanguageModelV3CallOptions that can be configured.
 * Excludes prompt, tools, and toolChoice which are managed by the agent loop.
 */
type LanguageModelCallSettings = Omit<LanguageModelV3CallOptions, 'prompt' | 'tools' | 'toolChoice'>

/**
 * Configuration for the VercelModel adapter.
 *
 * Extends BaseModelConfig with all LanguageModelV3 call settings (temperature, topP, topK,
 * presencePenalty, frequencyPenalty, stopSequences, seed, etc.). When new fields are added
 * to the Language Model Specification, they become available here automatically.
 *
 * Note: `maxTokens` (from BaseModelConfig) maps to `maxOutputTokens` in the underlying call.
 * If both are set, `maxOutputTokens` takes precedence.
 */
export interface VercelModelConfig extends BaseModelConfig, LanguageModelCallSettings {
  /**
   * Caching configuration, routed by the underlying Vercel provider. Anthropic honors every placement
   * field (`ttl`, `toolsTTL`, `systemPromptTTL`, `messagesTTL`); Bedrock honors `systemPromptTTL` and
   * `messagesTTL`, caches tools as part of that prefix (so `toolsTTL` is inert), and under the default
   * `'auto'` strategy caches only models known to support it; OpenAI honors `cacheKey` and a retention
   * `ttl`; every other provider ignores it with a one-time warning. On Bedrock, where the conversation cache point
   * may go follows `modelId`, so set it to the underlying model when the provider's id does not name it, like an
   * application inference profile ARN for Nova.
   */
  cacheConfig?: CacheConfig
}

/**
 * Options for creating a VercelModel instance.
 */
export interface VercelModelOptions extends Partial<VercelModelConfig> {
  /**
   * A LanguageModelV3 instance from any Vercel provider.
   */
  provider: LanguageModelV3
}

/**
 * Adapter that wraps a LanguageModelV3 instance
 * for use as a Strands model provider.
 *
 * Implements the Model interface for any Vercel v3 compatible provider.
 * Supports streaming responses, tool use, and reasoning content.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { VercelModel } from '@strands-agents/sdk/models/vercel'
 * import { bedrock } from '@ai-sdk/amazon-bedrock'
 *
 * const agent = new Agent({
 *   model: new VercelModel({ provider: bedrock('global.anthropic.claude-sonnet-4-6') }),
 * })
 *
 * for await (const event of agent.stream('Hello!')) {
 *   if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'textDelta') {
 *     process.stdout.write(event.delta.text)
 *   }
 * }
 * ```
 */
export class VercelModel extends Model<VercelModelConfig> {
  private _provider: LanguageModelV3
  private _config: VercelModelConfig

  /**
   * Creates a new VercelModel instance.
   *
   * @param options - The model and optional configuration
   */
  constructor(options: VercelModelOptions) {
    super()
    const { provider, modelId, maxTokens, ...callSettings } = options
    validateCacheOrder(provider.provider, callSettings.cacheConfig)
    this._provider = provider
    this._config = {
      modelId: modelId ?? provider.modelId,
      ...(maxTokens != null && { maxTokens }),
      ...callSettings,
    }
  }

  getConfig(): VercelModelConfig {
    return { ...this._config }
  }

  /**
   * The model the model info describes: the configured `modelId`, else the wrapped provider's. Set it
   * when the provider's id does not name the model, like a gateway or a Bedrock inference profile ARN.
   */
  override get modelId(): string {
    return this._config.modelId ?? this._provider.modelId
  }

  /**
   * Turns `serverSideSummary` off, and on Bedrock reports how Converse caches the model where that differs from the
   * shared model info; a `modelInfo` override still wins over both.
   */
  override get modelInfo(): ModelInfo {
    const bedrock = this._provider.provider.split('.')[0] === 'amazon-bedrock'
    return ModelInfo.merge(
      super.modelInfo,
      SERVER_SIDE_SUMMARY_OFF,
      bedrock ? bedrockCacheModelInfo(this.modelId) : undefined,
      this._config.modelInfo
    )
  }

  updateConfig(config: VercelModelConfig): void {
    validateCacheOrder(this._provider.provider, config.cacheConfig)
    this._config = { ...this._config, ...config }
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    yield* this._streamCore(messages, options, false)
  }

  /**
   * Streams a response, optionally with replayed reasoning stripped from the prompt.
   *
   * @param messages - Conversation messages
   * @param options - Stream options
   * @param dropReasoning - Omits replayed reasoning blocks; the binding-retry fallback
   * @returns The model's stream events
   */
  private async *_streamCore(
    messages: Message[],
    options: StreamOptions | undefined,
    dropReasoning: boolean
  ): AsyncIterable<ModelStreamEvent> {
    const reasoningKey = reasoningOptionsKey(this._provider)
    const prompt = formatMessages(messages, options?.systemPrompt, reasoningKey, dropReasoning)
    const tools = options?.toolSpecs ? formatTools(options.toolSpecs) : undefined
    const toolChoice = options?.toolChoice ? formatToolChoice(options.toolChoice) : undefined

    const { modelId: _, maxTokens, cacheConfig, modelInfo: _modelInfo, ...callSettings } = this._config

    const callOptions: LanguageModelV3CallOptions = {
      prompt,
      ...(tools && { tools }),
      ...(toolChoice && { toolChoice }),
      ...(maxTokens != null && { maxOutputTokens: maxTokens }),
      ...callSettings,
      // Abort the in-flight HTTP request when the caller cancels the stream, without
      // discarding an abortSignal the caller configured on the model.
      ...(options?.cancelSignal && {
        abortSignal: callSettings.abortSignal
          ? AbortSignal.any([callSettings.abortSignal, options.cancelSignal])
          : options.cancelSignal,
      }),
    }

    applyVercelCacheConfig(
      callOptions,
      this._provider.provider,
      this.modelId,
      cacheConfig,
      this.modelInfo,
      options?.dynamicTrailingBlocks
    )

    let result
    try {
      result = await this._provider.doStream(callOptions)
    } catch (error) {
      // The adapters expose no drop_block passthrough, so the retry falls back to the
      // pre-preservation behaviour: drop the stale reasoning instead of failing the turn.
      if (!dropReasoning && isBindingError(error) && promptHasReasoning(prompt)) {
        logger.warn(
          `model_id=<${this._provider.modelId}> | history edit invalidated replayed thinking blocks, retrying without them`
        )
        yield* this._streamCore(messages, options, true)
        return
      }
      throw classifyError(error)
    }

    const reader = result.stream.getReader()
    const incrementalToolCallIds = new Set<string>()
    const clientToolInputStarts = new Set<string>()
    let sawToolUse = false
    try {
      while (true) {
        let readResult
        try {
          readResult = await reader.read()
        } catch (error) {
          throw classifyError(error)
        }
        const { done, value } = readResult
        if (done) break
        if (value.type === 'tool-input-start') {
          incrementalToolCallIds.add(value.id)
          // Only client-executed tool calls need the agent to run them; provider-executed calls
          // were already handled by the provider, so they must not drive the promotion below.
          // Remember the flag here, but don't promote yet: a block that never closes produces no
          // ToolUseBlock in the aggregator, and promoting the stop reason for it would leave the
          // agent with stopReason toolUse and zero tool blocks — an invariant violation.
          if (value.providerExecuted !== true) {
            clientToolInputStarts.add(value.id)
          }
        }
        if (value.type === 'tool-input-end' && clientToolInputStarts.has(value.id)) {
          sawToolUse = true
        }
        // Skip complete tool-call events when we already received incremental tool-input-* events for the same call
        if (value.type === 'tool-call' && incrementalToolCallIds.has(value.toolCallId)) {
          continue
        }
        if (value.type === 'tool-call' && value.providerExecuted !== true) {
          sawToolUse = true
        }
        for (const event of mapStreamPart(value, reasoningKey)) {
          // Some community providers (e.g. ai-sdk-ollama) stream tool-call blocks but still report
          // finish_reason "stop", which maps to endTurn and would leave the agent skipping tool
          // execution. Decide from the streamed content, not just the provider's finish label: if any
          // client tool use block completed, promote the terminating endTurn to toolUse. See #3185.
          if (event.type === 'modelMessageStopEvent' && sawToolUse && event.stopReason === 'endTurn') {
            yield new ModelMessageStopEvent({ ...event, stopReason: 'toolUse' })
          } else {
            yield event
          }
        }
      }
    } finally {
      // Cancel (not just release) so the underlying provider stream stops on early exit.
      try {
        await reader.cancel()
      } catch {
        // The stream may have errored already; cleanup must not mask the in-flight error.
      }
    }
  }
}

/**
 * Applies a `CacheConfig` to a Vercel call by the underlying provider. See
 * {@link VercelModelConfig.cacheConfig} for the per-provider routing.
 *
 * @param provider - The wrapped ai-sdk provider name, whose namespace picks the route
 * @param modelId - The model the model info describes, which decides the per-model cache rules
 * @param modelInfo - What the SDK knows about the wrapped model; decides the default `'auto'` strategy
 * @param dynamicTrailingBlocks - Trailing content parts of the last user message a context injector
 * rebuilds every call; the conversation breakpoint stays ahead of them so the cached prefix is stable.
 * @internal
 */
function applyVercelCacheConfig(
  callOptions: LanguageModelV3CallOptions,
  provider: string,
  modelId: string,
  cacheConfig: CacheConfig | undefined,
  modelInfo: ModelInfo,
  dynamicTrailingBlocks = 0
): void {
  if (!cacheConfig) return

  // The segment before the first '.' is the provider namespace in the ai-sdk
  switch (provider.split('.')[0]) {
    case 'anthropic':
      if (!infoForbidsAutoCaching(cacheConfig, modelInfo, modelId)) {
        applyAnthropicCache(callOptions, cacheConfig, dynamicTrailingBlocks)
      }
      break
    case 'amazon-bedrock':
      applyBedrockCache(callOptions, cacheConfig, dynamicTrailingBlocks, modelId, modelInfo)
      break
    case 'openai':
      if (!infoForbidsAutoCaching(cacheConfig, modelInfo, modelId)) {
        applyOpenAICache(callOptions, cacheConfig)
      }
      break
    default:
      warnOnce(logger, `provider=<${provider}> | cacheConfig is not supported for this vercel provider, ignoring`)
  }
}

/**
 * Reports whether the default `'auto'` strategy is turned off by a `promptCaching: 'unsupported'` override,
 * warning once when it is. An explicit strategy is never turned off.
 *
 * @param cacheConfig - The caller's cache configuration
 * @param modelInfo - What the SDK knows about the model
 * @param modelId - The model id, used in the warning
 * @returns True when caching must be skipped
 * @internal
 */
function infoForbidsAutoCaching(cacheConfig: CacheConfig, modelInfo: ModelInfo, modelId: string): boolean {
  const auto = (cacheConfig.strategy ?? 'auto') === 'auto'
  if (!auto || modelInfo.capabilities?.promptCaching !== 'unsupported') return false
  warnOnce(
    logger,
    `model_id=<${modelId}> | cacheConfig is enabled but the model info says this model does not support prompt caching, ignoring`
  )
  return true
}

/**
 * Reports whether the configured cache strategy is supported
 *
 * @internal
 */
function isCacheStrategySupported(cacheConfig: CacheConfig): boolean {
  const strategy = cacheConfig.strategy ?? 'auto'
  if (strategy !== 'auto' && strategy !== 'anthropic') {
    warnOnce(logger, `strategy=<${strategy}> | unknown cache strategy, prompt caching disabled`)
    return false
  }
  return true
}

/**
 * Injects Anthropic `cacheControl` breakpoints
 *
 * @internal
 */
function applyAnthropicCache(
  callOptions: LanguageModelV3CallOptions,
  cacheConfig: CacheConfig,
  dynamicTrailingBlocks: number
): void {
  if (!isCacheStrategySupported(cacheConfig)) return

  const sections = resolveCacheSections(cacheConfig)
  const tools = sections.toolsTTL
  if (tools.enabled) {
    // Anthropic caches the whole prefix up to the last function tool, so one breakpoint on it covers
    // every tool definition; provider-defined tools carry no providerOptions and are skipped.
    for (let index = (callOptions.tools?.length ?? 0) - 1; index >= 0; index--) {
      const tool = callOptions.tools?.[index]
      if (tool?.type === 'function') {
        setAnthropicCacheControl(tool, tools.ttl)
        break
      }
    }
  }

  const systemPrompt = sections.systemPromptTTL
  if (systemPrompt.enabled) {
    const system = callOptions.prompt.find((message) => message.role === 'system')
    if (system) setAnthropicCacheControl(system, systemPrompt.ttl)
  }

  const messages = sections.messagesTTL
  if (messages.enabled) {
    // ai-sdk honors cacheControl on any user content or tool-result part, so place it on the durable part directly
    // (message-level would land on the last part, ahead of no per-call content).
    const part = conversationCachePart(callOptions.prompt, dynamicTrailingBlocks, () => true)
    if (part) setAnthropicCacheControl(part, messages.ttl)
  }
}

/**
 * Injects Bedrock `cachePoint` breakpoints on system and the conversation, the latter on the last durable part
 * the model takes one after (see `bedrockAcceptsCachePointAfter`).
 *
 * @param modelId - The model the model info describes, which decides the per-model cache rules
 * @param modelInfo - What the SDK knows about the wrapped model; the default `'auto'` strategy follows its
 * `promptCaching`, falling back to the Claude name test for unlisted ids, matching `BedrockModel`
 * @internal
 */
function applyBedrockCache(
  callOptions: LanguageModelV3CallOptions,
  cacheConfig: CacheConfig,
  dynamicTrailingBlocks: number,
  modelId: string,
  modelInfo: ModelInfo
): void {
  if (!isCacheStrategySupported(cacheConfig)) return
  if (!bedrockModelSupportsCaching(cacheConfig, modelId, modelInfo)) return

  // The amazon-bedrock ai-sdk adapter accepts no tool-level cache point, so toolsTTL does nothing here.
  // Tool definitions are cached only as part of the system/messages prefix.
  if (cacheConfig.toolsTTL !== undefined && cacheConfig.toolsTTL !== true) {
    warnOnce(
      logger,
      `toolsTTL=<${cacheConfig.toolsTTL}> | toolsTTL has no effect on the amazon-bedrock vercel adapter, it accepts no tool-level cache point`
    )
  }

  const sections = bedrockCacheSections(cacheConfig)
  const systemPrompt = bedrockCacheSection(sections.systemPromptTTL, modelId)
  if (systemPrompt.enabled) {
    const system = callOptions.prompt.find((message) => message.role === 'system')
    if (system) setBedrockCachePoint(system, systemPrompt.ttl)
  }

  const messages = bedrockCacheSection(sections.messagesTTL, modelId)
  if (messages.enabled) {
    const part = conversationCachePart(
      callOptions.prompt,
      dynamicTrailingBlocks,
      bedrockAcceptsCachePointAfter(modelId)
    )
    if (part) setBedrockCachePoint(part, messages.ttl)
  }
}

/**
 * Resolves the cache sections for the amazon-bedrock adapter. It takes no tools checkpoint, so `toolsTTL` takes no
 * part in the TTL order.
 *
 * @param cacheConfig - The caller's cache configuration
 * @internal
 */
function bedrockCacheSections(cacheConfig: CacheConfig): ReturnType<typeof resolveCacheSections> {
  return resolveCacheSections({ ...cacheConfig, toolsTTL: false })
}

/**
 * Throws when `cacheConfig` puts a longer TTL after a shorter one on a provider that reads its cache checkpoints in
 * order, so the conflict surfaces when the model is configured rather than on every request. OpenAI cache lifetimes
 * have no such order.
 *
 * @param provider - The ai-sdk provider name
 * @param cacheConfig - The caller's cache configuration
 * @internal
 */
function validateCacheOrder(provider: string, cacheConfig: CacheConfig | undefined): void {
  if (!cacheConfig) return
  const family = provider.split('.')[0]
  if (family === 'anthropic') resolveCacheSections(cacheConfig)
  else if (family === 'amazon-bedrock') bedrockCacheSections(cacheConfig)
}

/**
 * Drops a resolved Bedrock cache section's TTL with a one-time warning when the wrapped model rejects one
 * (matching `BedrockModel`).
 *
 * @param resolved - The resolved section
 * @param modelId - The wrapped Bedrock model id
 * @internal
 */
function bedrockCacheSection(resolved: ResolvedCacheSection, modelId: string): ResolvedCacheSection {
  if (!resolved.ttl || !bedrockLimitsCachePoints(modelId)) return resolved
  warnOnce(logger, `model_id=<${modelId}> | ttl is not supported by this model, using the default cache duration`)
  return { enabled: resolved.enabled }
}

/**
 * Reports whether the wrapped Bedrock model takes cache points. An explicit `'anthropic'` strategy
 * opts in regardless; the default `'auto'` caches when `modelInfo` says `'cachePoints'`, or when the id is
 * unlisted and names Claude, warning once and skipping otherwise (mirroring `BedrockModel`).
 *
 * @param cacheConfig - The caller's cache configuration
 * @param modelId - The wrapped Bedrock model id, used in the skip warning
 * @param modelInfo - What the SDK knows about the wrapped model
 * @internal
 */
function bedrockModelSupportsCaching(cacheConfig: CacheConfig, modelId: string, modelInfo: ModelInfo): boolean {
  if ((cacheConfig.strategy ?? 'auto') !== 'auto') return true

  const promptCaching = modelInfo.capabilities?.promptCaching
  // Unlisted ids (a Claude release newer than the data, a prompt-router or custom-model ARN)
  // keep the historical name test so caching does not turn off until the data catches up.
  const supported =
    promptCaching === undefined
      ? modelId.toLowerCase().includes('claude') || modelId.toLowerCase().includes('anthropic')
      : promptCaching === 'cachePoints'
  // A model the provider caches implicitly needs no cache points, so it gets no warning.
  if (!supported && promptCaching !== 'auto') {
    warnOnce(
      logger,
      `model_id=<${modelId}> | cacheConfig is enabled but this bedrock model is not known to support automatic caching, ignoring`
    )
  }
  return supported
}

/**
 * Picks which parts the wrapped Bedrock model takes a cache point directly after: text only on Nova, which keeps the
 * point on the last text ahead of a tool loop's results. Every other model gets the Claude rule, after anything but a
 * non-PDF document, tool results included, as `BedrockModel` does for an id it cannot place.
 *
 * @param modelId - The model the model info describes
 * @internal
 */
function bedrockAcceptsCachePointAfter(modelId: string): (part: CacheablePart) => boolean {
  if (bedrockLimitsCachePoints(modelId)) return (part) => part.type === 'text'
  return (part) => part.type === 'tool-result' || !blocksCachePoint(part)
}

/**
 * Reports whether Claude on Bedrock forbids a cache point directly after this part. The adapter turns every
 * non-image file part into a document, and Claude rejects a cache point after a non-PDF document (a PDF
 * document is fine). Nova follows a stricter rule, text only.
 *
 * @internal
 */
function blocksCachePoint(part: LanguageModelV3TextPart | LanguageModelV3FilePart): boolean {
  return part.type === 'file' && !part.mediaType.startsWith('image/') && part.mediaType !== 'application/pdf'
}

/** A user-turn part a conversation cache breakpoint can sit on. */
type CacheablePart = LanguageModelV3TextPart | LanguageModelV3FilePart | LanguageModelV3ToolResultPart

/**
 * Finds the part the single conversation breakpoint sits on: the last user or tool-result part the provider accepts
 * a breakpoint after. `VercelModel` sends a user message's tool results as `tool` messages ahead of its other
 * content, so both are read in prompt order. Returns undefined when none qualifies, so the caller skips the point.
 *
 * `dynamicTrailingBlocks` counts the trailing parts a context injector rebuilds every call (e.g. a per-turn
 * reminder); the breakpoint stays ahead of them, or the cached prefix changes every call and is written but never
 * read. Anthropic looks for the previous call's entry only about 20 blocks back from the point, so a call adding
 * more blocks than that since the last one, like a wide round of parallel tool use, writes the prefix without
 * reading it.
 *
 * @internal
 */
function conversationCachePart(
  prompt: LanguageModelV3Prompt,
  dynamicTrailingBlocks: number,
  accepts: (part: CacheablePart) => boolean
): CacheablePart | undefined {
  const parts = prompt.flatMap((message): CacheablePart[] => {
    if (message.role === 'user') return message.content
    if (message.role === 'tool') return message.content.filter((part) => part.type === 'tool-result')
    return []
  })
  for (let index = parts.length - 1 - dynamicTrailingBlocks; index >= 0; index--) {
    const part = parts[index]!
    if (accepts(part)) return part
  }
  logger.debug('no durable part to cache after, skipped conversation cache point')
  return undefined
}

/**
 * Sets the Anthropic `cacheControl` breakpoint, preserving other options.
 *
 * @internal
 */
function setAnthropicCacheControl(target: { providerOptions?: SharedV3ProviderOptions }, ttl?: CacheTTL): void {
  target.providerOptions = {
    ...target.providerOptions,
    anthropic: {
      ...target.providerOptions?.anthropic,
      cacheControl: ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' },
    },
  }
}

/**
 * Sets the Bedrock `cachePoint` breakpoint on a system message or user content part, preserving other
 * options.
 *
 * @internal
 */
function setBedrockCachePoint(target: { providerOptions?: SharedV3ProviderOptions }, ttl?: CacheTTL): void {
  target.providerOptions = {
    ...target.providerOptions,
    bedrock: {
      ...target.providerOptions?.bedrock,
      cachePoint: ttl ? { type: 'default', ttl } : { type: 'default' },
    },
  }
}

/**
 * Maps a `CacheConfig` onto `providerOptions.openai`.
 *
 * ai-sdk translates the camelCase options to the wire `prompt_cache_key`/`prompt_cache_retention`,
 * so the Vercel path writes camelCase.
 *
 * @internal
 */
function applyOpenAICache(callOptions: LanguageModelV3CallOptions, cacheConfig: CacheConfig): void {
  const openai: JSONObject = { ...callOptions.providerOptions?.openai }
  const openaiCache = resolveOpenAICache(cacheConfig)

  if (openaiCache.cacheKey !== undefined && openai.promptCacheKey === undefined) {
    openai.promptCacheKey = openaiCache.cacheKey
  }

  // Leave an explicit promptCacheRetention untouched; otherwise map a retention ttl or, if it names
  // no retention literal, warn that it was ignored.
  if (openai.promptCacheRetention === undefined) {
    if (openaiCache.retention !== undefined) openai.promptCacheRetention = openaiCache.retention
    else if (cacheConfig.ttl !== undefined) warnUnsupportedRetention(cacheConfig.ttl)
  }

  // Nothing to cache on (e.g. placement-only config) — leave providerOptions untouched rather than
  // injecting an empty openai namespace.
  if (Object.keys(openai).length > 0) {
    callOptions.providerOptions = { ...callOptions.providerOptions, openai }
  }
}

/**
 * Classifies an error from doStream into the appropriate Strands error type.
 *
 * @param error - The error thrown by the Vercel provider
 * @returns A classified error (ContextWindowOverflowError, ModelThrottledError, ModelNetworkError, or ModelError)
 */
function classifyError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)

  if (APICallError.isInstance(error)) {
    if (error.statusCode === 429) {
      logger.debug(`throttled | error_message=<${message}>`)
      return new ModelThrottledError(message, { cause: error })
    }

    const searchText = (error.responseBody ?? message).toLowerCase()
    if (CONTEXT_WINDOW_OVERFLOW_PATTERNS.some((pattern) => searchText.includes(pattern))) {
      return new ContextWindowOverflowError(message, { cause: error })
    }
  }

  if (CONTEXT_WINDOW_OVERFLOW_PATTERNS.some((pattern) => message.toLowerCase().includes(pattern))) {
    return new ContextWindowOverflowError(message, { cause: error })
  }

  if (isNetworkError(error)) {
    return new ModelNetworkError(`Language model stream error: ${message}`, { cause: error })
  }

  return new ModelError(`Language model stream error: ${message}`, { cause: error })
}

/**
 * Whether a Vercel provider error is a network failure. In Node, ai-sdk wraps fetch failures as a
 * retryable `APICallError` with no status code; in browsers they surface as a raw `TypeError`.
 */
function isNetworkError(error: unknown): boolean {
  if (isFetchNetworkError(error)) return true
  return APICallError.isInstance(error) && error.isRetryable && error.statusCode === undefined
}

/**
 * Maps a single LanguageModelV3 stream part to zero or more Strands ModelStreamEvents.
 */
function* mapStreamPart(part: LanguageModelV3StreamPart, reasoningKey?: string): Generator<ModelStreamEvent> {
  switch (part.type) {
    case 'stream-start':
      yield new ModelMessageStartEvent({ type: 'modelMessageStartEvent', role: 'assistant' })
      break

    case 'text-start':
      yield new ModelContentBlockStartEvent({ type: 'modelContentBlockStartEvent' })
      break

    case 'text-delta':
      yield new ModelContentBlockDeltaEvent({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: part.delta },
      })
      break

    case 'text-end':
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' })
      break

    case 'reasoning-start': {
      yield new ModelContentBlockStartEvent({ type: 'modelContentBlockStartEvent' })
      // The Anthropic adapter delivers redacted reasoning here rather than on a delta.
      const { redactedData } = reasoningMetadata(part.providerMetadata, reasoningKey)
      if (redactedData) {
        yield new ModelContentBlockDeltaEvent({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'reasoningContentDelta', redactedContent: decodeBase64(redactedData) },
        })
      }
      break
    }

    case 'reasoning-delta': {
      // Signatures (and Bedrock redacted reasoning) arrive on an empty-text delta via providerMetadata.
      const { signature, redactedData } = reasoningMetadata(part.providerMetadata, reasoningKey)
      if (part.delta || signature || redactedData) {
        yield new ModelContentBlockDeltaEvent({
          type: 'modelContentBlockDeltaEvent',
          delta: {
            type: 'reasoningContentDelta',
            ...(part.delta && { text: part.delta }),
            ...(signature && { signature }),
            ...(redactedData && { redactedContent: decodeBase64(redactedData) }),
          },
        })
      }
      break
    }

    case 'reasoning-end':
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' })
      break

    case 'tool-input-start':
      yield new ModelContentBlockStartEvent({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: part.toolName, toolUseId: part.id },
      })
      break

    case 'tool-input-delta':
      yield new ModelContentBlockDeltaEvent({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input: part.delta },
      })
      break

    case 'tool-input-end':
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' })
      break

    // Some providers (e.g. Responses API) emit only the complete tool-call without incremental tool-input-* events.
    // Synthesize the start/delta/stop sequence so the aggregation logic builds ToolUseBlocks correctly.
    case 'tool-call':
      yield new ModelContentBlockStartEvent({
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: part.toolName, toolUseId: part.toolCallId },
      })
      yield new ModelContentBlockDeltaEvent({
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'toolUseInputDelta',
          input: typeof part.input === 'string' ? part.input : JSON.stringify(part.input),
        },
      })
      yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' })
      break

    case 'finish':
      yield new ModelMetadataEvent({
        type: 'modelMetadataEvent',
        usage: mapUsage(part.usage),
      })
      yield new ModelMessageStopEvent({
        type: 'modelMessageStopEvent',
        stopReason: mapFinishReason(part.finishReason),
      })
      break

    case 'error':
      throw new ModelError(
        `Language model stream error: ${part.error instanceof Error ? part.error.message : JSON.stringify(part.error)}`,
        { cause: part.error }
      )

    case 'response-metadata':
      logger.debug(`event_type=<${part.type}>, id=<${part.id}>, modelId=<${part.modelId}> | response metadata`)
      break

    default:
      logger.warn(`event_type=<${part.type}> | unsupported vercel stream event type, skipping`)
      break
  }
}

/**
 * Maps LanguageModelV3 finish reason to Strands StopReason.
 */
function mapFinishReason(finishReason: LanguageModelV3FinishReason): StopReason {
  switch (finishReason.unified) {
    case 'stop':
      return 'endTurn'
    case 'length':
      return 'maxTokens'
    case 'content-filter':
      return 'contentFiltered'
    case 'tool-calls':
      return 'toolUse'
    case 'other':
      return 'endTurn'
    case 'error':
      throw new ModelError(`model finished with error | raw=<${finishReason.raw}>`)
    default:
      logger.warn(`finish_reason=<${finishReason.unified}> | unknown vercel finish reason, defaulting to endTurn`)
      return 'endTurn'
  }
}

/**
 * Maps LanguageModelV3 usage to Strands Usage.
 */
function mapUsage(usage: LanguageModelV3Usage): Usage {
  const inputTokens = usage.inputTokens.total ?? 0
  const outputTokens = usage.outputTokens.total ?? 0
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(usage.inputTokens.cacheRead != null && { cacheReadInputTokens: usage.inputTokens.cacheRead }),
    ...(usage.inputTokens.cacheWrite != null && { cacheWriteInputTokens: usage.inputTokens.cacheWrite }),
  }
}

/**
 * Extracts the reasoning signature and redacted reasoning a provider attached to a stream
 * part, reading only the `providerOptions` key the same provider reads on replay.
 */
function reasoningMetadata(
  providerMetadata: SharedV3ProviderMetadata | undefined,
  key?: string
): {
  signature?: string
  redactedData?: string
} {
  const options = key ? providerMetadata?.[key] : undefined
  if (!options || typeof options !== 'object') return {}
  const { signature, redactedData } = options as { signature?: unknown; redactedData?: unknown }
  return {
    ...(typeof signature === 'string' && { signature }),
    ...(typeof redactedData === 'string' && { redactedData }),
  }
}

/**
 * Maps the provider and model to the `providerOptions` key its adapter exchanges reasoning
 * metadata under. Bedrock accepts reasoning only from Claude models; other models reject
 * signed reasoning outright, so they get no key.
 */
function reasoningOptionsKey(model: LanguageModelV3): string | undefined {
  const modelId = model.modelId.toLowerCase()
  switch (model.provider.split('.')[0]) {
    case 'amazon-bedrock':
      return modelId.includes('anthropic') || modelId.includes('claude') ? 'bedrock' : undefined
    case 'anthropic':
      return 'anthropic'
    default:
      return undefined
  }
}

/**
 * Whether the provider rejected a replayed reasoning block because history before it changed.
 * The native models retry with drop_block (#5171); the AI SDK adapters expose no such field,
 * so VercelModel's retry drops the stale reasoning instead.
 */
function isBindingError(error: unknown): boolean {
  return APICallError.isInstance(error) && error.statusCode === 400 && isThinkingBindingError(error)
}

/**
 * Whether a formatted prompt carries any reasoning part to drop on the binding retry.
 */
function promptHasReasoning(prompt: LanguageModelV3Prompt): boolean {
  return prompt.some(
    (message) => message.role === 'assistant' && message.content.some((part) => part.type === 'reasoning')
  )
}

/**
 * Builds the `providerOptions` that make the AI SDK forward a stored reasoning block,
 * or `undefined` when the block carries no signature or redacted data.
 */
function reasoningProviderOptions(block: ReasoningBlock, key?: string): SharedV3ProviderOptions | undefined {
  if (!key) return undefined
  const options: { signature?: string; redactedData?: string } = {}
  if (block.signature) options.signature = block.signature
  if (block.redactedContent) options.redactedData = encodeBase64(block.redactedContent)
  return Object.keys(options).length > 0 ? { [key]: options } : undefined
}

/**
 * Converts Strands messages + system prompt to LanguageModelV3 prompt format.
 */
function formatMessages(
  messages: Message[],
  systemPrompt?: SystemPrompt,
  reasoningKey?: string,
  dropReasoning = false
): LanguageModelV3Prompt {
  const prompt: LanguageModelV3Prompt = []

  if (systemPrompt) {
    if (typeof systemPrompt === 'string') {
      prompt.push({ role: 'system', content: systemPrompt })
    } else {
      const textBlocks: string[] = []
      let hasCachePoints = false
      let hasGuardContent = false

      for (const block of systemPrompt) {
        if (isTextBlock(block)) {
          textBlocks.push(block.text)
        } else if (block.type === 'cachePointBlock') {
          hasCachePoints = true
        } else if (block.type === 'guardContentBlock') {
          hasGuardContent = true
        }
      }

      if (hasCachePoints) {
        logger.warn('cache points are not supported in vercel system prompts, ignoring cache points')
      }

      if (hasGuardContent) {
        logger.warn('guard content is not supported in vercel system prompts, removing guard content block')
      }

      const text = textBlocks.join('')
      if (text) {
        prompt.push({ role: 'system', content: text })
      }
    }
  }

  // Build a global toolCallId -> toolName map across all messages
  const toolNameMap = new Map<string, string>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'toolUseBlock') {
        toolNameMap.set(block.toolUseId, block.name)
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'user') {
      formatUserMessage(message, prompt, toolNameMap)
    } else if (message.role === 'assistant') {
      formatAssistantMessage(message, prompt, reasoningKey, dropReasoning)
    }
  }

  return prompt
}

/**
 * Formats a Strands user message to LanguageModelV3 format. Tool result blocks are extracted into
 * separate `tool` messages, always emitted before the text/media `user` message regardless of their
 * order within the source message. A provider adapter re-merges the split messages in prompt order,
 * so leading with the tool results keeps each one adjacent to the assistant tool call it answers
 * (tool_use → tool_result) — the LanguageModelV3 prompt itself carries no such adjacency guarantee.
 *
 * @param message - The user message to format
 * @param prompt - The prompt array to push formatted messages into
 * @param toolNameMap - Map of toolCallId to toolName for resolving tool result names
 */
function formatUserMessage(message: Message, prompt: LanguageModelV3Prompt, toolNameMap: Map<string, string>): void {
  const content: Array<LanguageModelV3TextPart | LanguageModelV3FilePart> = []
  const toolResults: LanguageModelV3ToolResultPart[] = []

  for (const block of message.content) {
    switch (block.type) {
      case 'textBlock':
        content.push({ type: 'text', text: block.text })
        break
      case 'imageBlock':
      case 'documentBlock':
      case 'videoBlock':
        content.push(...formatMediaBlock(block))
        break
      case 'toolResultBlock':
        toolResults.push({
          type: 'tool-result',
          toolCallId: block.toolUseId,
          toolName: toolNameMap.get(block.toolUseId) ?? '',
          output: formatToolResultOutput(block.status, block.content),
        })
        break
      case 'unknownBlock':
        break
      default:
        logger.warn(`block_type=<${block.type}> | unsupported content type in vercel user message, skipping`)
        break
    }
  }

  for (const result of toolResults) {
    prompt.push({ role: 'tool', content: [result] })
  }

  if (content.length > 0) {
    prompt.push({ role: 'user', content })
  }
}

/**
 * Formats a Strands assistant message to LanguageModelV3 format.
 *
 * @param message - The assistant message to format
 * @param prompt - The prompt array to push formatted messages into
 */
function formatAssistantMessage(
  message: Message,
  prompt: LanguageModelV3Prompt,
  reasoningKey?: string,
  dropReasoning = false
): void {
  const content: Array<
    LanguageModelV3TextPart | LanguageModelV3FilePart | LanguageModelV3ReasoningPart | LanguageModelV3ToolCallPart
  > = []

  for (const block of message.content) {
    switch (block.type) {
      case 'textBlock':
        content.push({ type: 'text', text: block.text })
        break
      case 'reasoningBlock': {
        if (dropReasoning) break
        // The AI SDK drops reasoning parts without a signature or redacted data. Attach the
        // stored signature under the current provider's key; cross-provider replay stays
        // unguarded until #4779's provenance tracking.
        const reasoningOptions = reasoningProviderOptions(block, reasoningKey)
        if (block.text || reasoningOptions) {
          content.push({
            type: 'reasoning',
            text: block.text ?? '',
            ...(reasoningOptions && { providerOptions: reasoningOptions }),
          })
        }
        break
      }
      case 'toolUseBlock':
        content.push({
          type: 'tool-call',
          toolCallId: block.toolUseId,
          toolName: block.name,
          input: block.input,
        })
        break
      case 'toolResultBlock':
        logger.warn('tool result in assistant message is not supported, skipping')
        break
      case 'imageBlock':
      case 'documentBlock':
      case 'videoBlock':
        content.push(...formatMediaBlock(block))
        break
      // Only the provider that ran the tool reads it.
      case 'serverToolBlock':
      case 'unknownBlock':
        break
      default:
        logger.warn(`block_type=<${block.type}> | unsupported content type in vercel assistant message, skipping`)
        break
    }
  }

  if (content.length > 0) {
    prompt.push({ role: 'assistant', content })
  }
}

/**
 * Converts an image, document, or video block to LanguageModelV3 file/text parts.
 */
function formatMediaBlock(
  block: ImageBlock | DocumentBlock | VideoBlock
): Array<LanguageModelV3TextPart | LanguageModelV3FilePart> {
  const parts: Array<LanguageModelV3TextPart | LanguageModelV3FilePart> = []

  switch (block.type) {
    case 'imageBlock': {
      const mediaType = toMimeType(block.format) ?? `image/${block.format}`
      if (block.source.type === 'imageSourceBytes') {
        parts.push({ type: 'file', data: block.source.bytes, mediaType })
      } else if (block.source.type === 'imageSourceUrl') {
        parts.push({ type: 'file', data: new URL(block.source.url), mediaType })
      } else {
        logger.warn(`source_type=<${block.source.type}> | unsupported image source type, skipping`)
      }
      break
    }
    case 'documentBlock': {
      const mediaType = toMimeType(block.format) ?? `application/${block.format}`
      if (block.source.type === 'documentSourceBytes') {
        parts.push({ type: 'file', data: block.source.bytes, mediaType })
      } else if (block.source.type === 'documentSourceText') {
        parts.push({ type: 'text', text: block.source.text })
      } else if (block.source.type === 'documentSourceContentBlock') {
        for (const contentBlock of block.source.content) {
          parts.push({ type: 'text', text: contentBlock.text })
        }
      } else {
        logger.warn(`source_type=<${block.source.type}> | unsupported document source type, skipping`)
      }
      break
    }
    case 'videoBlock': {
      if (block.source.type === 'videoSourceBytes') {
        parts.push({
          type: 'file',
          data: block.source.bytes,
          mediaType: toMimeType(block.format) ?? `video/${block.format}`,
        })
      } else {
        logger.warn(`source_type=<${block.source.type}> | unsupported video source type, skipping`)
      }
      break
    }
  }

  return parts
}

/**
 * Formats tool result content to LanguageModelV3 ToolResultOutput.
 */
function formatToolResultOutput(
  status: string,
  content: ReadonlyArray<ToolResultContent>
): LanguageModelV3ToolResultOutput {
  if (status === 'error') {
    const errorText = content
      .filter((c): c is ToolResultContent & { text: string } => 'text' in c && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
    return { type: 'error-text', value: errorText || 'Tool execution failed' }
  }

  const value: Array<{ type: 'text'; text: string } | { type: 'file-data'; data: string; mediaType: string }> = []
  for (const c of content) {
    switch (c.type) {
      case 'textBlock':
        value.push({ type: 'text', text: c.text })
        break
      case 'jsonBlock':
        value.push({ type: 'text', text: JSON.stringify(c.json) })
        break
      case 'imageBlock': {
        const mediaType = toMimeType(c.format) ?? `image/${c.format}`
        if (c.source.type === 'imageSourceBytes') {
          value.push({ type: 'file-data', data: encodeBase64(c.source.bytes), mediaType })
        } else if (c.source.type === 'imageSourceUrl') {
          value.push({ type: 'text', text: c.source.url })
        } else {
          logger.warn(`source_type=<${c.source.type}> | unsupported image source in vercel tool result, skipping`)
        }
        break
      }
      case 'documentBlock': {
        const mediaType = toMimeType(c.format) ?? `application/${c.format}`
        if (c.source.type === 'documentSourceBytes') {
          value.push({ type: 'file-data', data: encodeBase64(c.source.bytes), mediaType })
        } else if (c.source.type === 'documentSourceText') {
          value.push({ type: 'text', text: c.source.text })
        } else if (c.source.type === 'documentSourceContentBlock') {
          for (const block of c.source.content) {
            value.push({ type: 'text', text: block.text })
          }
        } else {
          logger.warn(`source_type=<${c.source.type}> | unsupported document source in vercel tool result, skipping`)
        }
        break
      }
      case 'videoBlock': {
        const mediaType = toMimeType(c.format) ?? `video/${c.format}`
        if (c.source.type === 'videoSourceBytes') {
          value.push({ type: 'file-data', data: encodeBase64(c.source.bytes), mediaType })
        } else {
          logger.warn(`source_type=<${c.source.type}> | unsupported video source in vercel tool result, skipping`)
        }
        break
      }
      case 'unknownBlock':
        break
      default:
        logger.warn(
          `block_type=<${(c as unknown as { type: string }).type}> | unsupported content type in vercel tool result, skipping`
        )
        break
    }
  }
  return { type: 'content', value }
}

/**
 * Converts Strands ToolSpec[] to LanguageModelV3 FunctionTool[].
 */
function formatTools(toolSpecs: ToolSpec[]): LanguageModelV3FunctionTool[] {
  return toolSpecs.map((spec) => ({
    type: 'function' as const,
    name: spec.name,
    description: spec.description,
    inputSchema: (spec.inputSchema ?? {
      type: 'object',
      properties: {},
    }) as LanguageModelV3FunctionTool['inputSchema'],
  }))
}

/**
 * Converts Strands ToolChoice to LanguageModelV3 ToolChoice.
 */
function formatToolChoice(toolChoice: ToolChoice): LanguageModelV3ToolChoice {
  if ('auto' in toolChoice) return { type: 'auto' }
  if ('any' in toolChoice) return { type: 'required' }
  if ('tool' in toolChoice) return { type: 'tool', toolName: toolChoice.tool.name }
  return { type: 'auto' }
}

/**
 * Type guard for TextBlock instances in system prompt content.
 */
function isTextBlock(block: unknown): block is TextBlock {
  return typeof block === 'object' && block !== null && 'text' in block && typeof (block as TextBlock).text === 'string'
}
