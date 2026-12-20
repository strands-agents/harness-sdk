/**
 * Model resolution from `provider/name` strings, with per-provider reasoning-effort config.
 *
 * Consumers pass a ready `Model` instance, a `"provider/name"` string, a bare Bedrock model
 * id, or `undefined` for the harness default. Every provider uses its real model ids directly.
 * The `effort` level is mapped to each provider's own request fields here, so the caller sets
 * one value regardless of provider.
 *
 * Prompt caching is requested via `caching` and reaches the provider one of two ways: the harness
 * passes an SDK cache config to Bedrock and Anthropic direct (cache points plus cached tool
 * definitions) and to OpenAI and bedrock-mantle (a per-session cache key, plus cache points on
 * models that take them), while Google and litellm cache automatically server-side (Gemini on
 * models 2.5 and newer; litellm through its OpenAI-compatible backend). Only a pre-built `Model`
 * or `ModelRouter` instance can't be honored (its provider is unknown), so a warning is logged.
 *
 * Claude on Bedrock runs through the Anthropic Messages API (`AnthropicModel` with an
 * `AnthropicBedrock` client) so it gets the Anthropic-API features Converse doesn't expose; other
 * Bedrock families use Converse (`BedrockModel`).
 *
 * Providers are imported dynamically so a consumer only needs the peer dependency for the
 * provider they actually use (`openai` or `@google/genai`); Bedrock and Anthropic need none
 * beyond the harness's own dependencies. This makes resolution async.
 */

import { BedrockModel, Model, ModelRouter, type JSONValue } from '@strands-agents/sdk'
import type { AnthropicModelOptions } from '@strands-agents/sdk/models/anthropic'
import { DEFAULT_MODEL } from './defaults.js'
import { lookupModel } from './model-info.js'
import { warnOnce } from './logging.js'
import type { Effort } from './types/agent.js'

const ANTHROPIC_MAX_TOKENS = 32_000
// Claude calls the search directly (not from code execution), so results come back as citations
// and the tool works on every Claude model, not only those with programmatic tool calling. The
// type is a dated version; the current ones are listed at
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
const ANTHROPIC_WEB_SEARCH = {
  type: 'web_search_20260318' as const,
  name: 'web_search' as const,
  allowed_callers: ['direct' as const],
}

function claudeOutputTokens(modelId: string): number {
  return lookupModel(modelId).limits?.maxOutputTokens ?? ANTHROPIC_MAX_TOKENS
}

// Small, fast model per provider for the web_fetch summarizer. Keyed by the main agent's provider
// so the summarizer shares its credentials. Kept byte-identical with `_WEB_FETCH_MODELS` in the
// Python `models.py`.
const WEB_FETCH_MODELS: Record<string, string> = {
  bedrock: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
  'bedrock-mantle': 'openai.gpt-5.6-luna',
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-5.6-luna',
  google: 'gemini-3.5-flash',
}

// Cross-region inference profile prefixes stripped from a Bedrock model id before matching its
// provider family. Kept byte-identical with `_BEDROCK_REGION_PREFIXES` in the Python `models.py`.
// Providers whose endpoint can be repointed by an env var. A non-default endpoint publishes its
// own model list, so the vended small summarizer is not guaranteed to exist on it.
const CUSTOM_ENDPOINT_VARS: Record<string, string | undefined> = {
  anthropic: 'ANTHROPIC_BASE_URL',
  openai: 'OPENAI_BASE_URL',
}

const BEDROCK_REGION_PREFIXES = ['global.', 'apac.', 'us.', 'eu.', 'au.', 'jp.'] as const
const BEDROCK_GPT_NO_NONE_PREFIXES = [
  'openai.gpt-6-astra',
  'openai.gpt-6.1-sol',
  'openai.gpt-6.2-astra',
  'openai.gpt-6.2-sol',
] as const
const BEDROCK_GPT_PREFIXES = ['openai.gpt-5.', 'openai.gpt-daybreak-', 'openai.gpt-6-', 'openai.gpt-6.'] as const
const BEDROCK_TEXT_ONLY_FAMILIES = ['openai.', 'amazon.ergo-', 'xai.grok-'] as const

// Small regional summarizer per Bedrock model family, keyed by family prefix. These ids are served
// regionally, so unlike the OpenAI-on-Bedrock case no inference-profile prefix is carried over.
// Kept byte-identical with `_BEDROCK_WEB_FETCH_FAMILY_MODELS` in the Python `models.py`.
const BEDROCK_WEB_FETCH_FAMILY_MODELS: Record<string, string> = {
  'amazon.': 'amazon.nova-lite-v1:0',
  'mistral.': 'mistral.mistral-small-2402-v1:0',
}

// Reasoning levels each provider's API accepts. `'off'` is the harness's spelling of a provider's
// "none" where it has one (OpenAI, Bedrock GPT and Qwen) and omits the reasoning field elsewhere.
// The harness validates against the resolved provider's set so an unsupported level fails here rather
// than as a request error.
const ANTHROPIC_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const OPENAI_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'none'] as const
const OPENAI_NO_MINIMAL_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh'] as const
const OPENAI_LOW_TO_XHIGH_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
const OPENAI_MEDIUM_TO_XHIGH_LEVELS = ['medium', 'high', 'xhigh'] as const
const OPENAI_HIGH_ONLY_LEVELS = ['high'] as const
const OPENAI_GPT5_LEVELS = ['minimal', 'low', 'medium', 'high'] as const
const OPENAI_GPT5_1_LEVELS = ['none', 'low', 'medium', 'high'] as const
const OPENAI_REASONING_BASIC_LEVELS = ['low', 'medium', 'high'] as const
const OPENAI_NON_REASONING_PREFIXES = [
  'gpt-4o',
  'gpt-4.1',
  'gpt-4.5',
  'gpt-4',
  'gpt-3.5',
  'chatgpt',
  'o1-mini',
  'o1-preview',
] as const
// Ordered from specialized variants (-pro, -codex) to broader version families.
const OPENAI_LEVEL_RULES: readonly [readonly string[], readonly string[]][] = [
  [['gpt-5-pro'], OPENAI_HIGH_ONLY_LEVELS],
  [['gpt-5.2-pro', 'gpt-5.4-pro', 'gpt-5.5-pro'], OPENAI_MEDIUM_TO_XHIGH_LEVELS],
  [['gpt-5.1-codex-max', 'gpt-5.2-codex', 'gpt-5.3-codex'], OPENAI_LOW_TO_XHIGH_LEVELS],
  [['gpt-5-codex', 'gpt-5.1-codex', 'o1', 'o3', 'o4', 'codex-mini', 'gpt-oss'], OPENAI_REASONING_BASIC_LEVELS],
  [['gpt-5.2', 'gpt-5.4', 'gpt-5.5'], OPENAI_NO_MINIMAL_LEVELS],
  [['gpt-5.1'], OPENAI_GPT5_1_LEVELS],
  [['gpt-5'], OPENAI_GPT5_LEVELS],
]
const BEDROCK_GPT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
// Converse rejects max on GPT-5.4/5.5 and none on GPT-6 Astra/6.1 Sol.
const BEDROCK_GPT_NO_MAX_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh'] as const
const BEDROCK_GPT_NO_NONE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const BEDROCK_GPT_OSS_LEVELS = ['low', 'medium', 'high'] as const
const BEDROCK_QWEN_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const BEDROCK_XAI_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
const BEDROCK_NOVA_LEVELS = ['low', 'medium', 'high'] as const
const BEDROCK_ERGO_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const GOOGLE_LEVELS = ['low', 'medium', 'high'] as const
const GOOGLE_MINIMAL_LEVELS = ['minimal', 'low', 'medium', 'high'] as const
const GOOGLE_XHIGH_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
// Per-model levels: https://ai.google.dev/gemini-api/docs/thinking#controlling-thinking for Gemini;
// Gemma 4 on Mantle only reasons at `high`.
// GPT-6 Astra / 6.1 Sol / 6.2 (including healthcare) / 6.3 Astra on OpenAI only accept
// low/medium/high/xhigh/max; they reject none/minimal.
const OPENAI_GPT6_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const MODEL_LEVELS: Record<string, [string, readonly string[]][]> = {
  google: [
    ['gemini-4-neon', GOOGLE_XHIGH_LEVELS],
    ['gemini-4-hydrogen', GOOGLE_XHIGH_LEVELS],
    ['gemini-3.1-flash-lite-image', ['minimal', 'high']],
    ['gemini-3.6-flash', GOOGLE_MINIMAL_LEVELS],
    ['gemini-3.5-flash', GOOGLE_MINIMAL_LEVELS],
    ['gemini-3-flash-preview', GOOGLE_MINIMAL_LEVELS],
    ['gemini-robotics-er-2-preview', GOOGLE_MINIMAL_LEVELS],
  ],
  openai: [
    ['gpt-6-astra', OPENAI_GPT6_LEVELS],
    ['gpt-6.1-sol', OPENAI_GPT6_LEVELS],
    ['gpt-6.2-', OPENAI_GPT6_LEVELS],
    ['gpt-6.3-astra', OPENAI_GPT6_LEVELS],
  ],
  'bedrock-mantle': [['google.gemma-4-', ['none', 'high']]],
}
const NO_THINKING_LEVELS: readonly string[] = []

const ADAPTIVE_THINKING_SINCE: Record<string, [number, number]> = { opus: [4, 6], sonnet: [4, 6], haiku: [5, 5] }
const EXTENDED_THINKING_SINCE: Record<string, [number, number]> = { opus: [4, 5], sonnet: [4, 5], haiku: [4, 5] }
const CLAUDE_ID =
  /claude-(?:(\d{1,2})(?:[-.](\d{1,2}))?-)?(opus|sonnet|haiku|fable|mythos)(?:[-.](\d{1,2}))?(?:[-.](\d{1,2}))?(?!\d)/
const EXTENDED_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 32_768,
  max: 49_152,
}

function atLeast(version: [number, number], floor: [number, number] | undefined): boolean {
  if (floor === undefined) {
    return false
  }
  return version[0] > floor[0] || (version[0] === floor[0] && version[1] >= floor[1])
}

function claudeThinkingMode(modelId: string): 'adaptive' | 'extended' | null {
  const match = CLAUDE_ID.exec(modelId)
  if (match === null) {
    return 'adaptive'
  }
  const [leadMajor, leadMinor, family, major, minor] = [match[1], match[2], match[3] ?? '', match[4], match[5]]
  if (major === undefined && leadMajor === undefined) {
    const takesAdaptive = EXTENDED_THINKING_SINCE[family] === undefined || ADAPTIVE_THINKING_SINCE[family] !== undefined
    return takesAdaptive ? 'adaptive' : 'extended'
  }
  const version: [number, number] =
    major === undefined ? [Number(leadMajor), Number(leadMinor ?? 0)] : [Number(major), Number(minor ?? 0)]
  if (EXTENDED_THINKING_SINCE[family] === undefined) {
    return 'adaptive'
  }
  if (atLeast(version, ADAPTIVE_THINKING_SINCE[family])) {
    return 'adaptive'
  }
  return atLeast(version, EXTENDED_THINKING_SINCE[family]) ? 'extended' : null
}

function claudeThinking(effort: string): Record<string, unknown> {
  return {
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort },
  }
}

function claudeExtendedThinking(effort: string, maxTokens: number): Record<string, unknown> {
  const budget = Math.min(EXTENDED_THINKING_BUDGETS[effort] ?? EXTENDED_THINKING_BUDGETS.high!, maxTokens - 1)
  return { thinking: { type: 'enabled', budget_tokens: budget } }
}

function claudeThinkingBlock(modelId: string, effort: string, maxTokens: number): Record<string, unknown> {
  return claudeThinkingMode(modelId) === 'extended' ? claudeExtendedThinking(effort, maxTokens) : claudeThinking(effort)
}

function bedrockFamily(modelId: string): string {
  const unprefixed = BEDROCK_REGION_PREFIXES.find((prefix) => modelId.startsWith(prefix))
  return unprefixed ? modelId.slice(unprefixed.length) : modelId
}

function isBedrockGpt(family: string): boolean {
  return BEDROCK_GPT_PREFIXES.some((prefix) => family.startsWith(prefix))
}

function bedrockLevels(modelId: string): readonly string[] {
  const family = bedrockFamily(modelId)
  if (family.startsWith('anthropic.')) {
    return claudeThinkingMode(family) !== null ? ANTHROPIC_LEVELS : NO_THINKING_LEVELS
  }
  if (family.startsWith('amazon.nova-2')) {
    return BEDROCK_NOVA_LEVELS
  }
  if (family.startsWith('openai.gpt-5.4') || family.startsWith('openai.gpt-5.5')) {
    return BEDROCK_GPT_NO_MAX_LEVELS
  }
  if (BEDROCK_GPT_NO_NONE_PREFIXES.some((prefix) => family.startsWith(prefix))) {
    return BEDROCK_GPT_NO_NONE_LEVELS
  }
  if (isBedrockGpt(family)) {
    return BEDROCK_GPT_LEVELS
  }
  if (family.startsWith('openai.gpt-oss-')) {
    return BEDROCK_GPT_OSS_LEVELS
  }
  if (family.startsWith('qwen.')) {
    return BEDROCK_QWEN_LEVELS
  }
  if (family.startsWith('xai.')) {
    return BEDROCK_XAI_LEVELS
  }
  if (family.startsWith('amazon.ergo-')) {
    return BEDROCK_ERGO_LEVELS
  }
  return NO_THINKING_LEVELS
}

function bedrockEffort(modelId: string, effort: Effort, recommended: string | null): string | null {
  const levels = bedrockLevels(modelId)
  // Families that take no level get none by default; an explicit level is rejected by resolveEffort.
  const fallback = levels.length > 0 ? defaultEffort(modelId, levels, recommended) : null
  return resolveEffort(effort, fallback, levels, `Bedrock model ${modelId}`)
}

function bedrockThinking(modelId: string, effort: string | null): JSONValue | undefined {
  if (effort === null) {
    return undefined
  }
  const family = bedrockFamily(modelId)
  if (family.startsWith('anthropic.')) {
    return claudeThinkingBlock(family, effort, claudeOutputTokens(modelId)) as JSONValue
  }
  if (family.startsWith('amazon.nova-2')) {
    return { reasoningConfig: { type: 'enabled', maxReasoningEffort: effort } }
  }
  if (isBedrockGpt(family)) {
    return { reasoning: { effort } }
  }
  if (family.startsWith('openai.gpt-oss-')) {
    return { reasoning_effort: effort }
  }
  if (family.startsWith('qwen.')) {
    return { reasoning_effort: effort }
  }
  if (family.startsWith('xai.')) {
    return { reasoning_effort: effort }
  }
  if (family.startsWith('amazon.ergo-')) {
    return { reasoning: { effort } }
  }
  return undefined
}

async function bedrock(modelId: string, effort: string | null, _webSearch: boolean, caching: boolean): Promise<Model> {
  const thinking = bedrockThinking(modelId, effort)
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION
  if (bedrockFamily(modelId).startsWith('anthropic.claude-')) {
    const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')
    // Anthropic's client reads ANTHROPIC_BEDROCK_BASE_URL (and AWS_BEARER_TOKEN_BEDROCK) itself, but not the AWS
    // endpoint overrides the AWS SDK behind BedrockModel honors, so pass those through.
    const endpoint = process.env.ANTHROPIC_BEDROCK_BASE_URL
      ? undefined
      : process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME || process.env.AWS_ENDPOINT_URL
    const client = new AnthropicBedrock({
      awsRegion: region || (await awsConfigRegion()),
      ...(endpoint ? { baseURL: endpoint } : {}),
    })
    return claude(modelId, claudeOutputTokens(modelId), thinking as Record<string, unknown> | undefined, caching, {
      client,
    })
  }
  const { BedrockModel } = await import('@strands-agents/sdk/models/bedrock')
  // The 'auto' strategy injects cache points (messages and tools) for Anthropic model ids on
  // Bedrock, and is a no-op for models that don't support caching.
  const cacheConfig = caching ? { strategy: 'auto' as const } : undefined
  return new BedrockModel({
    modelId,
    ...(region ? { region } : {}),
    ...(cacheConfig ? { cacheConfig } : {}),
    ...(thinking ? { additionalRequestFields: thinking } : {}),
  })
}

// The region BedrockModel falls back to without AWS_REGION: the AWS shared config, else the SDK's us-west-2.
async function awsConfigRegion(): Promise<string> {
  const { BedrockRuntimeClient } = await import('@aws-sdk/client-bedrock-runtime')
  return new BedrockRuntimeClient({}).config.region().catch(() => 'us-west-2')
}

async function anthropic(modelId: string, effort: string | null, webSearch: boolean, caching: boolean): Promise<Model> {
  const maxTokens = claudeOutputTokens(modelId)
  const thinking = effort === null ? undefined : claudeThinkingBlock(modelId, effort, maxTokens)
  return claude(modelId, maxTokens, thinking, caching, webSearch ? { anthropicTools: [ANTHROPIC_WEB_SEARCH] } : {})
}

async function claude(
  modelId: string,
  maxTokens: number,
  thinking: Record<string, unknown> | undefined,
  caching: boolean,
  options: Pick<AnthropicModelOptions, 'client' | 'anthropicTools'>
): Promise<Model> {
  const { AnthropicModel } = await import('@strands-agents/sdk/models/anthropic')
  return new AnthropicModel({
    modelId,
    maxTokens,
    ...(caching ? { cacheConfig: { strategy: 'auto' as const } } : {}),
    ...(thinking ? { params: thinking } : {}),
    ...options,
  })
}

async function openai(modelId: string, effort: string | null, webSearch: boolean, caching: boolean): Promise<Model> {
  const { OpenAIModel } = await import('@strands-agents/sdk/models/openai')
  const params: Record<string, unknown> = {}
  if (effort !== null) {
    params.reasoning = { effort }
  }
  // The Responses API merges built-in tools carried in `params` with the agent's function tools.
  if (webSearch) {
    params.tools = [{ type: 'web_search' }]
  }
  // The SDK derives a per-session `prompt_cache_key` from the cache config and, on models whose model
  // info takes cache points (GPT-5.6 and later), places them on durable content so per-turn reminders
  // stay out of the cached prefix.
  return new OpenAIModel({
    modelId,
    ...(caching ? { cacheConfig: { strategy: 'auto' as const } } : {}),
    ...(Object.keys(params).length === 0 ? {} : { params }),
  })
}

async function bedrockMantle(
  modelId: string,
  effort: string | null,
  webSearch: boolean,
  caching: boolean
): Promise<Model> {
  const { OpenAIModel } = await import('@strands-agents/sdk/models/openai')
  const params: Record<string, unknown> = {}
  if (effort !== null) {
    params.reasoning = { effort }
  }
  if (webSearch) {
    params.tools = [{ type: 'web_search', external_web_access: true }]
  }
  // Same cache config as `openai`: without explicit cache points, Mantle reads little or nothing
  // from cache across the turns of a conversation.
  return new OpenAIModel({
    modelId,
    bedrockMantleConfig: {},
    ...(caching ? { cacheConfig: { strategy: 'auto' as const } } : {}),
    ...(Object.keys(params).length === 0 ? {} : { params }),
  })
}

function matchesOpenaiPrefix(modelId: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => modelId === prefix || modelId.startsWith(`${prefix}-`))
}

function openaiLevels(modelId: string): readonly string[] {
  if (
    modelId === 'chat-latest' ||
    modelId.includes('-chat-latest') ||
    matchesOpenaiPrefix(modelId, OPENAI_NON_REASONING_PREFIXES)
  ) {
    return NO_THINKING_LEVELS
  }
  // Upstream per-model rows (GPT-6 Astra/Sol: low..max, no none/minimal) win over the
  // broader family rules below.
  const perModel = MODEL_LEVELS['openai']?.find(([prefix]) => modelId.startsWith(prefix))
  if (perModel !== undefined) {
    return perModel[1]
  }
  const matched = OPENAI_LEVEL_RULES.find(([prefixes]) => matchesOpenaiPrefix(modelId, prefixes))
  if (matched !== undefined) {
    return matched[1]
  }
  // Unmatched OpenAI/shared codenames (e.g. gpt-5.6*, gpt-6-sol, gpt-6-luna,
  // gpt-6.1-terra, gpt-6-cyber) fail open to full OPENAI_LEVELS, matching Bedrock's
  // unrestricted GPT defaults and CLI setup-policy tests (only astra/6.1-sol/6.2-* drop none/minimal).
  return OPENAI_LEVELS
}

function modelLevels(providerName: string, modelId: string, fallback: readonly string[]): readonly string[] {
  if (providerName === 'openai') {
    return openaiLevels(modelId)
  }
  return MODEL_LEVELS[providerName]?.find(([prefix]) => modelId.startsWith(prefix))?.[1] ?? fallback
}

// `_caching` is unused: Gemini caches implicitly server-side (models 2.5 and newer).
async function gemini(modelId: string, effort: string | null, webSearch: boolean, _caching: boolean): Promise<Model> {
  const { GoogleModel } = await import('@strands-agents/sdk/models/google')
  return new GoogleModel({
    modelId,
    ...(effort === null ? {} : { params: { thinkingConfig: { thinkingLevel: effort } } }),
    // `builtInTools` is appended alongside functionDeclarations, so search coexists with tools.
    ...(webSearch ? { builtInTools: [{ googleSearch: {} }] } : {}),
  })
}

async function ollama(modelId: string, _effort: string | null, _webSearch: boolean, _caching: boolean): Promise<Model> {
  const { OpenAIModel } = await import('@strands-agents/sdk/models/openai')
  return new OpenAIModel({
    api: 'chat',
    modelId,
    apiKey: process.env.OLLAMA_API_KEY ?? 'ollama',
    clientConfig: { baseURL: openAICompatibleBaseUrl(process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434') },
  })
}

// `_caching` is unused: LiteLLM caches server-side via its OpenAI-compatible backend.
async function litellm(
  modelId: string,
  _effort: string | null,
  _webSearch: boolean,
  _caching: boolean
): Promise<Model> {
  const { OpenAIModel } = await import('@strands-agents/sdk/models/openai')
  return new OpenAIModel({
    api: 'chat',
    modelId,
    apiKey: process.env.LITELLM_API_KEY ?? 'litellm',
    clientConfig: {
      baseURL: openAICompatibleBaseUrl(process.env.LITELLM_BASE_URL ?? 'http://127.0.0.1:4000'),
    },
  })
}

function openAICompatibleBaseUrl(value: string): string {
  return value.replace(/\/+$/u, '').endsWith('/v1') ? value.replace(/\/+$/u, '') : `${value.replace(/\/+$/u, '')}/v1`
}

interface Provider {
  build: (modelId: string, effort: string | null, webSearch: boolean, caching: boolean) => Promise<Model>
  recommended: string | null
  levels: readonly string[]
  // Native web search is enabled through model config on the providers whose SDK exposes a
  // non-clobbering seam for it (OpenAI Responses `params.tools` for OpenAI and bedrock-mantle, Gemini
  // `builtInTools`, Anthropic-direct `anthropicTools`); `hasWebSearch` narrows bedrock-mantle to its
  // GPT-5, GPT-6, and Daybreak models. Bedrock has no native search, so every other Bedrock API
  // gets AgentCore web search as a harness tool instead (`webSearchKind`).
  webSearch: boolean
  // Whether prompt caching is in effect when requested, whether or not the harness configures anything:
  // Bedrock, Anthropic direct, OpenAI, and bedrock-mantle (the harness passes an SDK cache config)
  // plus Google and litellm (automatic server-side). Only a pre-built `Model` instance can't be
  // honored (its provider is unknown), so the factory warns there.
  caching: boolean
}

const PROVIDERS: Record<string, Provider> = {
  bedrock: { build: bedrock, recommended: 'high', levels: ANTHROPIC_LEVELS, webSearch: false, caching: true },
  'bedrock-mantle': {
    build: bedrockMantle,
    recommended: 'high',
    levels: OPENAI_LEVELS,
    webSearch: true,
    caching: true,
  },
  anthropic: { build: anthropic, recommended: 'high', levels: ANTHROPIC_LEVELS, webSearch: true, caching: true },
  openai: { build: openai, recommended: 'high', levels: OPENAI_LEVELS, webSearch: true, caching: true },
  google: { build: gemini, recommended: 'high', levels: GOOGLE_LEVELS, webSearch: true, caching: true },
  ollama: { build: ollama, recommended: null, levels: NO_THINKING_LEVELS, webSearch: false, caching: false },
  litellm: { build: litellm, recommended: null, levels: NO_THINKING_LEVELS, webSearch: false, caching: true },
}

/** Every value the `effort` option accepts, for validation of untyped (JSON / JS) callers. */
export const EFFORT_LEVELS: readonly Effort[] = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The level `'auto'` resolves to: the vendor's default for the model from the shared model info
 * (what Claude Code, Codex, or Gemini CLI run it at), else the provider's `recommended` level.
 */
function defaultEffort(modelId: string, levels: readonly string[], recommended: string | null): string | null {
  if (levels.length === 0) {
    return null
  }
  const vendorDefault = lookupModel(modelId).capabilities?.defaultEffort
  if (vendorDefault !== undefined && levels.includes(vendorDefault)) {
    return vendorDefault
  }
  return recommended !== null && levels.includes(recommended) ? recommended : null
}

/**
 * Map an `effort` to the level sent to a provider: the provider's `none` (or `null`, omitting the
 * reasoning field, where it has no such level) for `'off'`, the model's default level for
 * `'auto'`, the level itself when the provider supports it; anything else throws.
 */
function resolveEffort(
  effort: Effort,
  recommended: string | null,
  levels: readonly string[],
  subject: string
): string | null {
  if (effort === 'off') {
    return levels.includes('none') ? 'none' : null
  }
  if (effort === 'auto') {
    return recommended
  }
  if (typeof effort === 'string' && levels.includes(effort)) {
    return effort
  }
  if (!EFFORT_LEVELS.includes(effort)) {
    throw new Error(`Effort ${JSON.stringify(effort)} is not valid. Supported: ${EFFORT_LEVELS.join(', ')}.`)
  }
  const supported = levels.filter((level) => level !== 'none')
  const detail =
    supported.length > 0
      ? `Supported levels: ${supported.join(', ')} (or 'auto', 'off').`
      : "It supports no reasoning levels; pass 'auto' or 'off'."
  throw new Error(`Effort ${JSON.stringify(effort)} is not supported by ${subject}. ${detail}`)
}

function splitProvider(spec: string): [string, string] {
  const sepIndex = spec.indexOf('/')
  return sepIndex === -1 ? ['bedrock', spec] : [spec.slice(0, sepIndex), spec.slice(sepIndex + 1)]
}

/**
 * Throw `error` when a feature was requested explicitly but can't be honored; otherwise (the
 * feature is on only by default) warn and let the caller build without it.
 */
function requireOrWarn(explicit: boolean, error: string, warning: string): void {
  if (explicit) {
    throw new Error(error)
  }
  warnOnce(warning)
}

/**
 * Resolve the `model` argument into a concrete `Model` instance.
 *
 * A passed-in `Model`/`ModelRouter` instance is used verbatim; `effort` and `caching` do not apply
 * to it. The harness warns once when one of them was requested explicitly and stays silent when they are
 * only on by default. `webSearch` turns on the model's native search and is only passed for models
 * that have one (`webSearchKind` is `'native'`).
 *
 * @param model - A `Model` instance, a `"provider/name"` string, a bare Bedrock model id, or
 *   `undefined` to use `defaultModel`.
 * @param defaultModel - The model string to use when `model` is `undefined`.
 * @param effort - Reasoning effort, mapped to the resolved provider's request fields.
 * @returns The resolved `Model` instance.
 */
export async function resolveModel(
  model: Model | ModelRouter | string | undefined,
  defaultModel: string,
  effort: Effort = 'auto',
  webSearch = false,
  caching = false,
  cachingExplicit = false
): Promise<Model | ModelRouter> {
  if (model instanceof Model || model instanceof ModelRouter) {
    // The instance's provider is unknown, so none of these can be applied; the caller configures
    // them on the instance. Warn (once) and pass the instance through, never throw.
    if (effort !== 'auto') {
      warnOnce(
        `effort ${JSON.stringify(effort)} not applied to a pre-built Model instance or ModelRouter; configure reasoning on the instance`
      )
    }
    if (caching && cachingExplicit) {
      warnOnce('prompt caching not applied to a pre-built Model instance or ModelRouter; configure it on the instance')
    }
    return model
  }
  const spec = model ?? defaultModel

  const [providerName, name] = splitProvider(spec)

  const provider = PROVIDERS[providerName]
  if (provider === undefined) {
    const supported = Object.keys(PROVIDERS).sort().join(', ')
    throw new Error(
      `Unknown model provider ${JSON.stringify(providerName)} in ${JSON.stringify(spec)}. ` +
        `Supported providers: ${supported}. Pass a Model instance for anything else.`
    )
  }

  const nativeSearch = webSearch && hasWebSearch(providerName, name)

  if (caching && !provider.caching) {
    const supported = Object.keys(PROVIDERS)
      .filter((p) => PROVIDERS[p]!.caching)
      .join(', ')
    requireOrWarn(
      cachingExplicit,
      `Provider ${JSON.stringify(providerName)} does not support prompt caching. ` +
        `Providers with caching: ${supported}. Pass caching: false, or switch to a supported provider.`,
      `provider=<${providerName}> | prompt caching not supported by this provider; continuing without it`
    )
  }
  const unsupportedCaching = providerName === 'bedrock' && bedrockFamily(name).startsWith('anthropic.claude-3-haiku-')
  if (caching && unsupportedCaching) {
    requireOrWarn(
      cachingExplicit,
      `Model ${providerName}/${name} does not support prompt caching. Pass caching: false.`,
      `model=<${providerName}/${name}> | prompt caching not supported by this model; continuing without it`
    )
  }

  let level: string | null
  if (providerName === 'bedrock') {
    level = bedrockEffort(name, effort, provider.recommended)
  } else if (providerName === 'anthropic' && claudeThinkingMode(name) === null) {
    level = resolveEffort(effort, null, NO_THINKING_LEVELS, `model ${name}`)
  } else {
    const levels = modelLevels(providerName, name, provider.levels)
    level = resolveEffort(effort, defaultEffort(name, levels, provider.recommended), levels, `model ${name}`)
  }
  return provider.build(name, level, nativeSearch, caching && provider.caching && !unsupportedCaching)
}

/**
 * Whether `model` accepts image and document blocks in a tool result.
 *
 * OpenAI and Grok models on Bedrock Converse reject media tool results ("This model doesn't support the
 * image field for user messages"), which fails the whole turn rather than degrading, so `read`
 * describes those files in text instead.
 *
 * A `ModelRouter` may switch models mid-conversation, so every candidate has to accept media for the
 * tool to keep emitting it: one rejecting candidate is enough to fail a turn. A `BedrockModel`
 * instance is resolved through its configured `modelId`; any other instance has an unknown provider
 * and is assumed capable. Pass `builtinTools.read.media` to override.
 *
 * Async where the Python `_supports_media` is sync: the SDK's Bedrock model is only reachable
 * through a dynamic import here.
 */
export async function supportsMedia(model: Model | ModelRouter | string | undefined): Promise<boolean> {
  if (model instanceof ModelRouter) {
    const results = await Promise.all(model.candidates.map((candidate) => supportsMedia(candidate.model)))
    return results.every(Boolean)
  }
  if (model instanceof Model) {
    const { BedrockModel } = await import('@strands-agents/sdk/models/bedrock')
    if (!(model instanceof BedrockModel)) {
      return true
    }
    const modelId = model.getConfig().modelId
    return typeof modelId === 'string' ? supportsMedia(modelId) : true
  }
  const [providerName, name] = splitProvider(model ?? DEFAULT_MODEL)
  if (providerName === 'bedrock') {
    const family = bedrockFamily(name)
    return !BEDROCK_TEXT_ONLY_FAMILIES.some((prefix) => family.startsWith(prefix))
  }
  return true
}

export function supportsThinking(model: Model | ModelRouter | string | undefined): boolean {
  if (model instanceof Model || model instanceof ModelRouter) {
    return true
  }
  const [providerName, name] = splitProvider(model ?? DEFAULT_MODEL)
  if (providerName === 'bedrock') {
    return bedrockLevels(name).length > 0
  }
  if (providerName === 'anthropic') {
    return claudeThinkingMode(name) !== null
  }
  const provider = PROVIDERS[providerName]
  if (provider === undefined) {
    return false
  }
  return modelLevels(providerName, name, provider.levels).length > 0
}

/** The SDK client a model wraps; it has no public accessor on the model. */
interface ModelClient {
  _client?: { baseURL?: string }
}

// Hosts of Anthropic's Bedrock and Mantle clients and of OpenAI's `bedrockMantleConfig`, including FIPS
// and VPC (PrivateLink) endpoints. Matching the host (not an `awsRegion` field) keeps non-Bedrock AWS
// clients such as Claude Platform on AWS out.
const BEDROCK_BASE_URL =
  /^https:\/\/(?:[a-z0-9-]+\.)?bedrock-(?:runtime|mantle)(?:-fips)?\.[a-z0-9-]+\.(?:vpce\.)?(?:amazonaws\.com|api\.aws)(?:\/|$)/

/** Whether a non-Converse model's client targets a Bedrock host. */
function onBedrockHost(model: Model): boolean {
  const client = (model as unknown as ModelClient)._client
  return client !== null && typeof client === 'object' && BEDROCK_BASE_URL.test(client.baseURL ?? '')
}

/**
 * Whether a model instance calls Amazon Bedrock: `BedrockModel` (Converse), a vendor model whose
 * client targets a Bedrock host (`AnthropicModel` on `AnthropicBedrock` / `AnthropicBedrockMantle`,
 * `OpenAIModel` with `bedrockMantleConfig`), or a router of only those.
 */
function onBedrock(model: Model | ModelRouter): boolean {
  if (model instanceof ModelRouter) {
    return model.candidates.every((c) => onBedrock(c.model))
  }
  return model instanceof BedrockModel || onBedrockHost(model)
}

/**
 * How `web_search` is served for `model` without the Exa opt-in: the provider's native search, else
 * AgentCore web search on any Bedrock API (a harness tool), else `undefined`.
 *
 * Bedrock means `bedrock/...` and `bedrock-mantle/...` strings (Mantle's GPT models have native
 * search instead) and instances that call Bedrock: `BedrockModel`, an `AnthropicModel` on a Bedrock
 * or Mantle client, an `OpenAIModel` with `bedrockMantleConfig`, or a router of only those. Any other
 * instance has an unknown provider, so it gets `undefined`.
 *
 * @param model - A `Model` instance, a `"provider/name"` string, a bare Bedrock id, or undefined.
 * @returns `'native'`, `'agentcore'`, or `undefined` when the model has no built-in web search.
 *
 * @internal
 */
export function webSearchKind(model: Model | ModelRouter | string | undefined): 'native' | 'agentcore' | undefined {
  if (model instanceof Model || model instanceof ModelRouter) {
    return onBedrock(model) ? 'agentcore' : undefined
  }
  const [providerName, name] = splitProvider(model ?? DEFAULT_MODEL)
  if (hasWebSearch(providerName, name)) {
    return 'native'
  }
  return providerName === 'bedrock' || providerName === 'bedrock-mantle' ? 'agentcore' : undefined
}

/**
 * Whether `web_search` works for `model` without the Exa opt-in.
 *
 * True where the provider has native web search, and on every Bedrock API, where AgentCore web
 * search serves it as the harness's native search. Any other instance has an unknown provider, so this is
 * `false`. `undefined` resolves to the default model.
 *
 * @param model - A `Model` instance, a `"provider/name"` string, a bare Bedrock id, or undefined.
 * @returns Whether `web_search` is available for the resolved model.
 */
export function supportsWebSearch(model: Model | ModelRouter | string | undefined): boolean {
  return webSearchKind(model) !== undefined
}

function hasWebSearch(providerName: string, name: string): boolean {
  const provider = PROVIDERS[providerName]
  if (provider === undefined || !provider.webSearch) {
    return false
  }
  // Only Mantle's GPT-5, GPT-6, and Daybreak models serve Bedrock Web Search; others reject the tool (HTTP 400).
  return providerName !== 'bedrock-mantle' || isBedrockGpt(name)
}

/**
 * Resolve the model the web_fetch summarizer runs on.
 *
 * An explicit `webFetchModel` (`builtinTools.web_fetch.model`: a `Model` instance or
 * `"provider/name"` string) wins. With none set, pick the small fast model for the main agent's
 * provider so the summarizer shares its credentials; when the main model is a `Model` instance
 * (provider unknown), reuse it as the summarizer. On Bedrock the summarizer follows the main
 * model's family (Anthropic-on-Bedrock gets Haiku, OpenAI-on-Bedrock gets the OpenAI small model,
 * Amazon/Mistral get their small regional models); a Bedrock family we can't identify reuses the
 * main model and logs a warning rather than guessing. Thinking is never applied: summarizing a
 * page is a fast task.
 *
 * `caching` is deliberately not forwarded: the single message carries the per-call prompt before the
 * page body, so every fetch would write a cache entry no later call can read.
 *
 * @param mainModel - The main agent's `model` argument (instance, string, or undefined).
 * @param webFetchModel - Explicit summarizer override, or undefined to use the provider table.
 * @returns The resolved summarizer `Model` instance.
 */
export async function resolveWebFetchModel(
  mainModel: Model | ModelRouter | string | undefined,
  webFetchModel: Model | ModelRouter | string | undefined
): Promise<Model> {
  if (webFetchModel instanceof ModelRouter) {
    return webFetchModel.defaultModel
  }
  if (webFetchModel instanceof Model) {
    return webFetchModel
  }
  if (webFetchModel !== undefined) {
    return concreteModel(await resolveModel(webFetchModel, webFetchModel, 'off'))
  }

  if (mainModel instanceof ModelRouter) {
    return mainModel.defaultModel
  }
  if (mainModel instanceof Model) {
    return mainModel
  }
  const main = mainModel ?? DEFAULT_MODEL
  const [providerName, name] = splitProvider(main)
  let small: string | undefined
  if (providerName === 'bedrock') {
    small = bedrockWebFetchModel(name)
    if (small === undefined) {
      warnOnce(
        `model=<${main}> | no small web_fetch summarizer is mapped for this Bedrock model family; ` +
          'reusing the main model. Pass builtinTools.web_fetch.model to choose a smaller one.'
      )
      return concreteModel(await resolveModel(main, main, 'off'))
    }
  } else if (CUSTOM_ENDPOINT_VARS[providerName] && process.env[CUSTOM_ENDPOINT_VARS[providerName]!]) {
    const baseUrlVar = CUSTOM_ENDPOINT_VARS[providerName]!
    warnOnce(
      `model=<${main}> | ${baseUrlVar} points provider <${providerName}> at a non-default endpoint, ` +
        'which serves its own model list, so the vended summarizer may not exist there; reusing the ' +
        'main model. Pass builtinTools.web_fetch.model to choose a smaller one.'
    )
    return concreteModel(await resolveModel(main, main, 'off'))
  } else {
    small = WEB_FETCH_MODELS[providerName]
  }
  if (small === undefined) {
    if (providerName === 'ollama' || providerName === 'litellm') {
      warnOnce(
        `model=<${main}> | no separate web_fetch summarizer is configured for provider ` +
          `<${providerName}>; reusing the main model. Pass builtinTools.web_fetch.model to choose another model.`
      )
      return concreteModel(await resolveModel(main, main, 'off'))
    }
    throw new Error(
      `No default web_fetch model for provider ${JSON.stringify(providerName)}. ` +
        'Pass builtinTools.web_fetch.model explicitly, or disable web_fetch via builtinTools.'
    )
  }
  return concreteModel(await resolveModel(`${providerName}/${small}`, small, 'off'))
}

function concreteModel(model: Model | ModelRouter): Model {
  return model instanceof ModelRouter ? model.defaultModel : model
}

/**
 * Small Bedrock summarizer id for a Bedrock main model `name`, or `undefined` if its family has no
 * mapped small model.
 *
 * Bedrock hosts models from several providers, so the summarizer follows the main model's family.
 * An Anthropic-on-Bedrock model (an `anthropic.` prefix, after any cross-region prefix like `us.`)
 * gets Anthropic Haiku; an OpenAI-on-Bedrock model (an `openai.` prefix) gets the OpenAI small model
 * hosted on Bedrock (`openai.` + the OpenAI-provider summarizer), carrying the main model's
 * cross-region prefix because those ids are only served through an inference profile. Amazon and
 * Mistral families get their small regional models. Either way the summarizer shares the main
 * model's provider. Any other family returns `undefined` so the caller can reuse the main model
 * rather than guess.
 */
function bedrockWebFetchModel(name: string): string | undefined {
  const family = bedrockFamily(name)
  if (family.startsWith('anthropic.')) {
    return WEB_FETCH_MODELS.bedrock!
  }
  if (family.startsWith('openai.')) {
    const prefix = name.slice(0, name.length - family.length)
    return `${prefix}openai.${WEB_FETCH_MODELS.openai}`
  }
  return Object.entries(BEDROCK_WEB_FETCH_FAMILY_MODELS).find(([familyPrefix]) => family.startsWith(familyPrefix))?.[1]
}
