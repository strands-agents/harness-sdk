/**
 * OpenAI model provider implementation.
 *
 * Supports both the Responses API (default) and the Chat Completions API.
 * Selected via the `api` option at construction time.
 *
 * @see https://platform.openai.com/docs/api-reference/responses
 * @see https://platform.openai.com/docs/api-reference/chat
 */

import OpenAI, { APIUserAbortError } from 'openai'
import type { ResponseStreamEvent } from 'openai/resources/responses/responses'
import { Model, resolveConfigMetadata } from '../model.js'
import type { CountTokensOptions, StreamOptions } from '../model.js'
import { SERVER_SIDE_SUMMARY_OFF, ModelInfo, lookupModelInfo } from '../model-info.js'
import type { ChatCompletionsTools } from '../model-info.js'
import type { Message } from '../../types/messages.js'
import type { ModelStreamEvent, Usage } from '../streaming.js'
import { ContextWindowOverflowError, ModelNetworkError, ModelThrottledError } from '../../errors.js'
import { logger } from '../../logging/logger.js'
import { warnOnce } from '../../logging/warn-once.js'
import { MODEL_DEFAULTS, defaultModelWarningMessage } from '../defaults.js'
import { bedrockMantleBaseUrl, createMantleApiKeySetter, resolveMantleRegion } from './mantle.js'
import { classifyOpenAIError } from './errors.js'
import {
  applyChatCompletionsTools,
  formatChatRequest,
  mapChatChunkToEvents,
  closeChatContentBlocks,
  warnManagedParams as warnChatManagedParams,
  withResponsesHint,
} from './chat-adapter.js'
import {
  DEFAULT_RESPONSES_MODEL_ID,
  REASONING_PROVIDER,
  createResponsesStreamState,
  finalizeResponsesStream,
  formatResponsesRequest,
  mapResponsesEventToSDK,
  warnManagedParams as warnResponsesManagedParams,
  withoutRejectedReasoning,
  withStubs,
} from './responses-adapter.js'
import type {
  ChatStreamState,
  OpenAIApi,
  OpenAIChatConfig,
  OpenAIModelConfig,
  OpenAIModelOptions,
  OpenAIResponsesConfig,
} from './types.js'

/**
 * OpenAI model provider.
 *
 * Defaults to the Responses API. Pass `api: 'chat'` to use Chat Completions.
 * The `api` field is construction-only — it cannot be changed via
 * {@link OpenAIModel.updateConfig}.
 *
 * @example
 * ```typescript
 * // Responses API (default)
 * const model = new OpenAIModel({ modelId: 'gpt-5.4', apiKey: 'sk-...' })
 * ```
 *
 * @example
 * ```typescript
 * // Chat Completions
 * const model = new OpenAIModel({ api: 'chat', modelId: 'gpt-5.4', apiKey: 'sk-...' })
 * ```
 *
 * @example
 * ```typescript
 * // Responses API with built-in web search
 * const model = new OpenAIModel({
 *   modelId: 'gpt-5.4',
 *   params: { tools: [{ type: 'web_search' }] },
 * })
 * ```
 */
export class OpenAIModel extends Model<OpenAIModelConfig> {
  private readonly _api: OpenAIApi
  private _config: OpenAIModelConfig
  private _client: OpenAI
  /**
   * Base URL the current Mantle client points at, or `undefined` when the Mantle
   * pathway is not in use. Mutable: `updateConfig` moves it when a new `modelId`
   * resolves to the other base path.
   */
  private _mantleBaseUrl?: string
  /** The model id whose encrypted reasoning the endpoint rejected; it is not requested or replayed again. */
  private _rejectedReasoningModelId?: string
  /**
   * State retained so `updateConfig` can rebuild the Mantle client on a base-path
   * change. `_mantleApiKey` is the setter built at construction and is deliberately
   * reused rather than re-created: {@link createMantleApiKeySetter} memoizes its
   * token provider in a closure, so a fresh setter would drop the warm provider and
   * re-import `@aws/bedrock-token-generator` on the next request.
   */
  private _mantleRegion?: string
  private _mantleClientConfig?: OpenAIModelOptions['clientConfig']
  private _mantleApiKey?: () => Promise<string>

  constructor(options: OpenAIModelOptions) {
    super()
    const { apiKey, client, clientConfig, bedrockMantleConfig, api = 'responses', ...modelConfig } = options

    if (api !== 'chat' && api !== 'responses') {
      throw new Error(`Unsupported OpenAI API: '${api}'. Supported values: 'chat', 'responses'`)
    }

    this._api = api
    // `stateful` only exists on the responses branch of the discriminated union.
    // Storing as the merged OpenAIModelConfig matches what `getConfig` returns.
    this._config = modelConfig

    if (modelConfig.modelId === undefined) {
      warnOnce(logger, defaultModelWarningMessage(MODEL_DEFAULTS.openai.modelId))
    }

    if (api === 'responses') {
      warnResponsesManagedParams(modelConfig.params)
    } else {
      warnChatManagedParams(modelConfig.params)
    }

    if (bedrockMantleConfig && client) {
      throw new Error("'bedrockMantleConfig' cannot be combined with a pre-built 'client'.")
    }

    if (client && (apiKey !== undefined || Object.keys(clientConfig ?? {}).length > 0)) {
      throw new Error("'apiKey' and 'clientConfig' cannot be combined with a pre-built 'client'.")
    }

    if (client) {
      this._client = client
    } else if (bedrockMantleConfig) {
      const modelId = modelConfig.modelId ?? MODEL_DEFAULTS.openai.modelId
      const mantle = buildMantleClient(bedrockMantleConfig, apiKey, clientConfig, modelId)
      this._client = mantle.client
      this._mantleBaseUrl = mantle.baseURL
      this._mantleRegion = mantle.region
      this._mantleClientConfig = clientConfig
      this._mantleApiKey = mantle.apiKey
    } else {
      const hasEnvKey =
        typeof process !== 'undefined' && typeof process.env !== 'undefined' && process.env.OPENAI_API_KEY
      if (!apiKey && !hasEnvKey) {
        throw new Error(
          "OpenAI API key is required. Provide it via the 'apiKey' option (string or function) or set the OPENAI_API_KEY environment variable."
        )
      }
      this._client = new OpenAI({
        ...(apiKey ? { apiKey } : {}),
        ...clientConfig,
      })
    }
  }

  /**
   * The OpenAI API mode this model operates in (`'chat'` or `'responses'`).
   * Set at construction and immutable; exposed for debugging and serialization.
   */
  get api(): OpenAIApi {
    return this._api
  }

  /**
   * Adds whether this model manages conversation state server-side: `true` only for
   * `api: 'responses'` with `stateful === true`. Chat Completions is always stateless, and
   * Responses defaults to stateless. Turns `serverSideSummary` off, and native deferred tools back on
   * for the models the shared model info lists on the OpenAI API's Responses endpoint, where they were
   * measured with tool search. A deferred function loads only through tool search, so a call that loads by name
   * (`load_tools`) sends stubs, and only a call that searches defers natively.
   */
  override get modelInfo(): ModelInfo {
    const stateful = this._api === 'responses' && this._config.stateful === true
    const searchesTools = this._api === 'responses' && isOpenAIApi(this._client.baseURL)
    const deferredToolLoading = searchesTools
      ? lookupModelInfo(this.modelId).capabilities?.deferredToolLoading
      : undefined
    // Only reasoning from the configured model is replayed, which the request formatting checks.
    const reasoningProvider = this._api === 'responses' ? REASONING_PROVIDER : undefined
    return ModelInfo.merge(
      super.modelInfo,
      SERVER_SIDE_SUMMARY_OFF,
      { capabilities: { stateful, deferredToolLoading, ...(reasoningProvider && { reasoningProvider }) } },
      this._config.modelInfo
    )
  }

  /**
   * Counts the request with its deferred tools as the Responses API is sent them: as stubs on a call that loads by
   * name, since a deferred function loads only through tool search.
   *
   * @param messages - The messages to count
   * @param options - The request's system prompt and tools
   * @returns The estimated count
   */
  override async countTokens(messages: Message[], options?: CountTokensOptions): Promise<number> {
    if (this._api !== 'responses' || !options?.deferredTools?.size) return super.countTokens(messages, options)
    const toolSpecs = withStubs(options, this.modelInfo)
    if (toolSpecs === options.toolSpecs) return super.countTokens(messages, options)
    const { deferredTools: _sentAsStubs, ...rest } = options
    return super.countTokens(messages, { ...rest, toolSpecs })
  }

  /**
   * Updates the model configuration.
   *
   * `api` and `stateful` are construction-only — if present in `modelConfig`,
   * they are stripped with a warning. Changing either at runtime would
   * invalidate the invariants the agent builds on top of `stateful` (message
   * history management, `previous_response_id` chaining).
   *
   * Under `bedrockMantleConfig`, a `modelId` that resolves to the other Mantle
   * base path rebuilds the underlying client against the new base URL, so the
   * next request is routed correctly instead of hitting the previous path.
   * A swap within the same base path keeps the existing client.
   */
  updateConfig(modelConfig: OpenAIModelConfig & { api?: OpenAIApi }): void {
    const { api, stateful, ...rest } = modelConfig
    if (api !== undefined) {
      logger.warn(`api=<${api}> | 'api' is construction-only and cannot be changed via updateConfig — ignoring`)
    }
    if (stateful !== undefined) {
      logger.warn(
        `stateful=<${stateful}> | 'stateful' is construction-only and cannot be changed via updateConfig — ignoring`
      )
    }

    if (this._mantleBaseUrl !== undefined && rest.modelId !== undefined) {
      const nextBaseUrl = bedrockMantleBaseUrl(this._mantleRegion!, rest.modelId)
      // Only cross-boundary swaps need a new client; within one base path the
      // existing connection is still correct and worth keeping alive.
      if (nextBaseUrl !== this._mantleBaseUrl) {
        logger.debug(
          `modelId=<${rest.modelId}> | rerouting the Bedrock Mantle client from ` +
            `<${this._mantleBaseUrl}> to <${nextBaseUrl}>`
        )
        this._client = new OpenAI({
          ...this._mantleClientConfig,
          baseURL: nextBaseUrl,
          apiKey: this._mantleApiKey,
        })
        this._mantleBaseUrl = nextBaseUrl
      }
    }

    if (this._api === 'responses') {
      warnResponsesManagedParams(rest.params)
    } else {
      warnChatManagedParams(rest.params)
    }

    this._config = { ...this._config, ...rest }
  }

  getConfig(): OpenAIModelConfig {
    return resolveConfigMetadata(this._config, this._config.modelId ?? MODEL_DEFAULTS.openai.modelId)
  }

  /** The configured model ID, else the default one that gets sent. */
  override get modelId(): string {
    return this._config.modelId ?? MODEL_DEFAULTS.openai.modelId
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    if (!messages || messages.length === 0) {
      throw new Error('At least one message is required')
    }

    if (this._api === 'chat') {
      yield* this._streamChat(messages, options)
    } else {
      yield* this._streamResponses(messages, options)
    }
  }

  private async *_streamChat(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    let toolLimit: ChatCompletionsTools | undefined
    try {
      const request = formatChatRequest(this._config as OpenAIChatConfig, messages, options)
      toolLimit = applyChatCompletionsTools(request, this._client.baseURL)
      const stream = await this._client.chat.completions.create(request, { signal: options?.cancelSignal })

      const streamState: ChatStreamState = {
        messageStarted: false,
        textContentBlockStarted: false,
        toolCalls: new Map(),
        inlineToolIndex: undefined,
        inlineToolBlocked: false,
        deferredText: [],
      }

      let bufferedUsage: {
        type: 'modelMetadataEvent'
        usage: Usage
      } | null = null

      for await (const chunk of stream) {
        // OpenAI sends usage on a trailing choice-less chunk, but some compatible providers
        // (e.g. OpenRouter) attach it to the chunk that carries finish_reason.
        if (chunk.usage) {
          bufferedUsage = {
            type: 'modelMetadataEvent',
            usage: {
              inputTokens: chunk.usage.prompt_tokens ?? 0,
              outputTokens: chunk.usage.completion_tokens ?? 0,
              totalTokens: chunk.usage.total_tokens ?? 0,
            },
          }
          // Match the Responses path's present-and-positive guard so the two OpenAI paths agree.
          const cached = chunk.usage.prompt_tokens_details?.cached_tokens
          if (typeof cached === 'number' && cached > 0) {
            bufferedUsage.usage.cacheReadInputTokens = cached
          }
          // GPT-5.6 reports cache writes here; the openai package's PromptTokensDetails
          // does not type the field yet, so read it through a narrow cast.
          const cacheWrite = (chunk.usage.prompt_tokens_details as { cache_write_tokens?: number } | undefined)
            ?.cache_write_tokens
          if (typeof cacheWrite === 'number' && cacheWrite > 0) {
            bufferedUsage.usage.cacheWriteInputTokens = cacheWrite
          }
        }

        if (!chunk.choices || chunk.choices.length === 0) {
          continue
        }

        const events = mapChatChunkToEvents(chunk, streamState)
        for (const event of events) {
          if (event.type === 'modelMessageStopEvent' && bufferedUsage) {
            yield bufferedUsage
            bufferedUsage = null
          }
          yield event
        }
      }

      if (options?.cancelSignal?.aborted) {
        throw new APIUserAbortError()
      }

      yield* closeChatContentBlocks(streamState)

      if (bufferedUsage) {
        yield bufferedUsage
      }
    } catch (error) {
      throw withResponsesHint(this._rewrapError(error), toolLimit, this.modelId)
    }
  }

  private async *_streamResponses(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    try {
      const stateful = this.stateful
      const request = formatResponsesRequest(
        this._config as OpenAIResponsesConfig,
        messages,
        options,
        stateful,
        this.modelInfo,
        this._rejectedReasoningModelId !== (this.modelId ?? DEFAULT_RESPONSES_MODEL_ID)
      )
      let stream
      try {
        stream = await this._client.responses.create(request, { signal: options?.cancelSignal })
      } catch (error) {
        const retry = withoutRejectedReasoning(request, error)
        if (!retry) throw error
        // History keeps the reasoning for another model or a new instance; this one stops replaying it.
        logger.warn(
          `error=<${String(error)}> | endpoint rejected encrypted reasoning | retrying and no longer requesting or replaying it`
        )
        this._rejectedReasoningModelId = this.modelId ?? DEFAULT_RESPONSES_MODEL_ID
        stream = await this._client.responses.create(retry, { signal: options?.cancelSignal })
      }

      // Stateless only: a stored conversation keeps its reasoning server-side.
      const modelId = request.model ?? DEFAULT_RESPONSES_MODEL_ID
      const state = createResponsesStreamState(modelId, stateful ? undefined : modelId)

      for await (const event of stream as AsyncIterable<ResponseStreamEvent>) {
        for (const sdkEvent of mapResponsesEventToSDK(event, state, stateful, options?.modelState)) {
          yield sdkEvent
        }
      }

      if (options?.cancelSignal?.aborted) {
        throw new APIUserAbortError()
      }

      for (const sdkEvent of finalizeResponsesStream(state)) {
        yield sdkEvent
      }
    } catch (error) {
      throw this._rewrapError(error)
    }
  }

  private _rewrapError(error: unknown): unknown {
    const err = error as Error & { status?: number; code?: string }
    const kind = classifyOpenAIError(err)

    if (kind === 'throttling') {
      const message = err.message ?? 'Request was throttled by the model provider'
      logger.debug(`throttled | error_message=<${message}>`)
      return new ModelThrottledError(message, { cause: err })
    }

    if (kind === 'contextOverflow') {
      return new ContextWindowOverflowError(err.message, { cause: err })
    }

    if (kind === 'serverError') {
      const message = err.message ?? 'The model provider had a server error'
      logger.debug(`server error | error_message=<${message}>`)
      return new ModelNetworkError(message, { cause: err })
    }

    return error
  }
}

/** Whether a client's base URL is the OpenAI API, where the shared model info's tool search marks were measured. */
function isOpenAIApi(baseURL: string | undefined): boolean {
  try {
    return new URL(baseURL ?? '').hostname === 'api.openai.com'
  } catch {
    return false
  }
}

function buildMantleClient(
  bedrockMantleConfig: NonNullable<OpenAIModelOptions['bedrockMantleConfig']>,
  apiKey: OpenAIModelOptions['apiKey'],
  clientConfig: OpenAIModelOptions['clientConfig'],
  modelId: string
): { client: OpenAI; baseURL: string; region: string; apiKey: () => Promise<string> } {
  if (apiKey !== undefined) {
    throw new Error(
      "'apiKey' cannot be combined with 'bedrockMantleConfig'; the API key is derived from the Mantle config automatically."
    )
  }

  const conflicting: string[] = []
  if (clientConfig?.apiKey !== undefined) conflicting.push('apiKey')
  if (clientConfig?.baseURL !== undefined) conflicting.push('baseURL')
  if (conflicting.length > 0) {
    throw new Error(
      `clientConfig must not contain ${conflicting.join(', ')} when bedrockMantleConfig is set; ` +
        'these are derived from the Mantle config automatically.'
    )
  }

  // Resolve the region eagerly so missing-region configuration fails fast.
  const region = resolveMantleRegion(bedrockMantleConfig)
  const baseURL = bedrockMantleBaseUrl(region, modelId)
  // Built once and handed back so `updateConfig` can reuse it across reroutes:
  // the setter memoizes its token provider, and it already mints a fresh bearer
  // token per request, so there is nothing to refresh by rebuilding it.
  const mantleApiKey = createMantleApiKeySetter(bedrockMantleConfig, region)

  return {
    client: new OpenAI({
      ...clientConfig,
      baseURL,
      apiKey: mantleApiKey,
    }),
    baseURL,
    region,
    apiKey: mantleApiKey,
  }
}
