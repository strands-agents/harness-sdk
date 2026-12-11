/**
 * Type definitions for the OpenAI model provider.
 */

import type OpenAI from 'openai'
import type { ApiKeySetter } from 'openai/client'
import type { ClientOptions } from 'openai'
import type { BaseModelConfig, CacheConfig } from '../model.js'
import type { BedrockMantleConfig } from './mantle.js'

/**
 * Supported OpenAI API modes.
 * - `'chat'`: Chat Completions API (stateless)
 * - `'responses'`: Responses API (optional server-managed conversation state via `stateful: true`)
 *
 * @see https://platform.openai.com/docs/api-reference/chat
 * @see https://platform.openai.com/docs/api-reference/responses
 */
export type OpenAIApi = 'chat' | 'responses'

/**
 * Fields shared by both Chat Completions and Responses API configurations.
 */
interface OpenAIBaseConfig extends BaseModelConfig {
  /**
   * OpenAI model identifier (e.g., `gpt-5.4`, `gpt-5.4-mini`, `gpt-4o`).
   * Defaults depend on the selected `api`.
   */
  modelId?: string

  /**
   * Controls randomness in generation.
   */
  temperature?: number

  /**
   * Maximum number of tokens to generate in the response.
   */
  maxTokens?: number

  /**
   * Controls diversity via nucleus sampling.
   */
  topP?: number

  /**
   * Additional parameters passed through to the OpenAI API for forward compatibility.
   *
   * Provider-managed fields cannot be overridden via `params` — use the dedicated
   * config properties instead. A warning is logged at config time if any are present:
   * - Chat Completions: `model`, `messages`, `stream`
   * - Responses API: `model`, `input`, `stream`, `store`
   *
   * Chat Completions sends `stream_options: { include_usage: true }` unless `params` sets it,
   * and omits any `params` key set to `null`, such as `stream_options: null` for compatible
   * endpoints that reject the field. Without `include_usage`, the endpoint may not report usage.
   */
  params?: Record<string, unknown>

  /**
   * Prompt-caching configuration. On the Responses API, models whose `modelInfo` says they take cache
   * points (GPT-5.6 and later) cache durable conversation prefixes before temporary context;
   * `messagesTTL: false` disables that placement. There, a `'30m'`/`'12h'` `messagesTTL` sets each
   * checkpoint's `ttl` and such a `ttl` sets `prompt_cache_options.ttl`. Older models and Chat
   * Completions use implicit caching. `cacheKey` maps to `prompt_cache_key`, and retention
   * literals map to `prompt_cache_retention`. Native caching fields in `params` take precedence.
   * Checkpoints do not remove injected content retained by stateful server-side conversations.
   */
  cacheConfig?: CacheConfig
}

/**
 * Configuration fields specific to the Chat Completions API.
 */
export interface OpenAIChatConfig extends OpenAIBaseConfig {
  /**
   * Reduces repetition of token sequences (-2.0 to 2.0).
   * Chat Completions only.
   */
  frequencyPenalty?: number

  /**
   * Encourages the model to talk about new topics (-2.0 to 2.0).
   * Chat Completions only.
   */
  presencePenalty?: number
}

/**
 * Configuration fields specific to the Responses API.
 */
export interface OpenAIResponsesConfig extends OpenAIBaseConfig {
  /**
   * When `true`, the server manages conversation state: the request sets
   * `store: true` and chains turns via `previous_response_id`, the Agent
   * clears its local message history after each invocation, and a
   * `conversationManager` cannot be supplied. Defaults to `false` — the
   * Responses API is used in stateless mode, where the full message history
   * is sent on every turn.
   */
  stateful?: boolean
}

/**
 * Runtime configuration shape returned by {@link OpenAIModel.getConfig}.
 *
 * Shared fields are required-shaped (still optional as per `BaseModelConfig`), and
 * api-specific fields are optional because this is a merged view — callers cannot
 * narrow on `api` from the returned config.
 */
export interface OpenAIModelConfig extends OpenAIBaseConfig {
  frequencyPenalty?: number
  presencePenalty?: number
  stateful?: boolean
}

interface OpenAIClientOptions {
  /**
   * OpenAI API key (falls back to `OPENAI_API_KEY` environment variable).
   *
   * Accepts either a static string or an async function that resolves to a string.
   * When a function is provided, it is invoked before each request.
   */
  apiKey?: string | ApiKeySetter

  /**
   * Pre-configured OpenAI client instance. If provided, this client will be used
   * instead of creating a new one. Cannot be combined with `apiKey` or `clientConfig`.
   */
  client?: OpenAI

  /**
   * Additional OpenAI client configuration. Cannot be combined with a pre-built `client`.
   */
  clientConfig?: ClientOptions

  /**
   * Route requests through Amazon Bedrock's OpenAI-compatible "Mantle"
   * endpoint. When set, the OpenAI client's `baseURL` and `apiKey` are derived
   * from this config; the top-level `apiKey`, `clientConfig.apiKey`, and
   * `clientConfig.baseURL` options must not be passed alongside it. Cannot be
   * combined with a pre-built `client`. Requires the optional peer dependency
   * `@aws/bedrock-token-generator`.
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-openai.html
   */
  bedrockMantleConfig?: BedrockMantleConfig
}

/**
 * Options for constructing an {@link OpenAIModel}.
 *
 * Discriminated on `api` so that selecting `'chat'` type-narrows to expose
 * `frequencyPenalty` / `presencePenalty`, and selecting `'responses'` (or
 * omitting `api`) narrows to expose `stateful`.
 *
 * `api` is construction-only: it cannot be changed via {@link OpenAIModel.updateConfig}.
 */
export type OpenAIModelOptions =
  | ({ api?: 'responses' } & OpenAIResponsesConfig & OpenAIClientOptions)
  | ({ api: 'chat' } & OpenAIChatConfig & OpenAIClientOptions)

/**
 * A Chat Completions tool call buffered across `tool_calls` deltas, keyed by
 * the delta's `index`. Parallel calls interleave their deltas, so every call
 * except the one streaming inline is flushed as its own block once the stream finishes.
 *
 * @internal
 */
export interface ChatToolCall {
  name: string
  toolUseId: string
  inputDeltas: string[]
}

/**
 * Internal stream state for the Chat Completions adapter.
 *
 * @internal
 */
export interface ChatStreamState {
  messageStarted: boolean
  textContentBlockStarted: boolean
  toolCalls: Map<number, ChatToolCall>
  /** Index of the tool call streaming its fragments inline; its block stays open until the turn ends. */
  inlineToolIndex: number | undefined
  /** Set when the first tool fragment carries no id or name; every call is then buffered for the turn. */
  inlineToolBlocked: boolean
  /** Text held back while the inline tool block is open, flushed after it closes. */
  deferredText: string[]
}
