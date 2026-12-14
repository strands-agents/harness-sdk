/**
 * Responses API adapter for the OpenAI model provider.
 *
 * Built-in tool support status:
 * | Tool              | Support                                                  |
 * |-------------------|----------------------------------------------------------|
 * | web_search        | Full: includes URL citations                             |
 * | file_search       | Partial: works but file citation annotations not emitted |
 * | code_interpreter  | Partial: works but executed code/stdout not surfaced     |
 * | mcp               | Partial: works but approval flow not supported           |
 * | shell             | Partial: container mode only                             |
 * | image_generation  | Not supported                                            |
 *
 * @internal
 */

import type {
  ResponseStreamEvent,
  ResponseInputItem,
  ResponseFunctionToolCall,
  ResponseFunctionCallOutputItem,
  ResponseCreateParamsStreaming,
  ResponseUsage,
  ResponseReasoningItem,
  ResponseOutputItem,
} from 'openai/resources/responses/responses'
import {
  Message,
  type ReasoningBlock,
  type ReasoningProviderData,
  type StopReason,
  type ToolResultBlock,
} from '../../types/messages.js'
import type { JSONValue } from '../../types/json.js'
import type { ImageBlock, DocumentBlock } from '../../types/media.js'
import { encodeBase64 } from '../../types/media.js'
import { toMimeType } from '../../mime.js'
import type { StateStore } from '../../state-store.js'
import type { ModelStreamEvent } from '../streaming.js'
import type { StreamOptions } from '../model.js'
import { logger } from '../../logging/logger.js'
import { MODEL_DEFAULTS } from '../defaults.js'
import {
  formatDocumentFilename,
  formatImageDataUrl,
  warnManagedParams as warnManagedParamsShared,
} from './formatting.js'
import { applyCacheConfig, CACHE_LIFETIMES } from './cache.js'
import type { OpenAIResponsesConfig } from './types.js'
import { lookupSystemPromptPlacement } from '../model-info.js'
import type { ModelInfo } from '../model-info.js'

export const DEFAULT_RESPONSES_MODEL_ID = MODEL_DEFAULTS.openai.modelId

/** Input content types that accept `prompt_cache_breakpoint` (gpt-5.6+). */
const CACHEABLE_INPUT_TYPES = new Set(['input_text', 'input_image', 'input_file'])

type InputPart = { type: string; prompt_cache_breakpoint?: { mode: 'explicit'; ttl?: string } }

const MANAGED_PARAMS: ReadonlySet<string> = new Set(['model', 'input', 'stream', 'store'])

/**
 * The `providerData.provider` tag of the reasoning items this adapter captures: their format, not the endpoint.
 * Byte-identical to the Python SDK's, since it is persisted.
 *
 * @internal
 */
export const REASONING_PROVIDER = 'openai_responses'
const ENCRYPTED_REASONING = 'reasoning.encrypted_content'

type TimingItemType = 'reasoning_deadline' | 'current_time_reminder' | 'clock_call' | 'clock_call_output'

const TIMING_ITEM_FIELDS: Readonly<Record<TimingItemType, readonly string[]>> = {
  reasoning_deadline: ['id', 'deadline', 'reason'],
  current_time_reminder: ['id', 'current_time'],
  clock_call: ['id', 'call_id'],
  clock_call_output: ['id', 'call_id', 'output'],
}
const REPLAYED_ITEM_TYPES: ReadonlySet<string> = new Set(['reasoning', ...Object.keys(TIMING_ITEM_FIELDS)])
const DEADLINE_EXCEEDED = 'reasoning_deadline_exceeded'

const isTimingItemType = (type: unknown): type is TimingItemType =>
  typeof type === 'string' && Object.hasOwn(TIMING_ITEM_FIELDS, type)

const isReplayedItem = (item: { type?: unknown }): boolean =>
  typeof item.type === 'string' && REPLAYED_ITEM_TYPES.has(item.type)

const timingItem = (type: TimingItemType, data: Record<string, JSONValue>): Record<string, JSONValue> => {
  const item: Record<string, JSONValue> = { type }
  for (const key of TIMING_ITEM_FIELDS[type]) {
    if (data[key] !== undefined) item[key] = data[key]
  }
  return item
}

/**
 * Logs a warning for each responses-managed key present in `params`.
 *
 * @internal
 */
export function warnManagedParams(params: Record<string, unknown> | undefined): void {
  warnManagedParamsShared(params, MANAGED_PARAMS)
}

/**
 * Builds a Responses API streaming request body.
 *
 * @param modelInfo - What the SDK knows about the model; decides whether durable message checkpoints are placed
 * @param replayReasoning - Whether captured reasoning is replayed; false once the endpoint has rejected it
 * @internal
 */
export function formatResponsesRequest(
  config: OpenAIResponsesConfig,
  messages: Message[],
  options: StreamOptions | undefined,
  stateful: boolean,
  modelInfo: ModelInfo,
  replayReasoning = true
): ResponseCreateParamsStreaming {
  const { cacheConfig } = config
  const modelId = config.modelId ?? DEFAULT_RESPONSES_MODEL_ID
  // A stored conversation already has its reasoning, so only a stateless request replays it.
  const reasoningModelId = stateful || !replayReasoning ? undefined : modelId
  const cachePoints = modelInfo.capabilities?.promptCaching === 'cachePoints'
  const cacheMessages = cachePoints && cacheConfig !== undefined && cacheConfig.messagesTTL !== false
  const { input, explicitCache } = cacheMessages
    ? formatCacheableResponsesMessages(
        messages,
        options?.dynamicTrailingBlocks,
        cacheConfig.messagesTTL,
        reasoningModelId
      )
    : { input: formatResponsesMessages(messages, reasoningModelId), explicitCache: false }

  // User `params` are spread first so provider-managed fields (asserted
  // required by `ResponseCreateParamsStreaming` below) always win. The
  // managed-params warning fires at config time to surface the collision.
  const request = {
    ...(config.params ?? {}),
    model: modelId,
    input,
    stream: true as const,
    store: stateful,
  } as ResponseCreateParamsStreaming

  if (stateful) {
    const responseId = options?.modelState?.get('responseId') as string | undefined
    if (responseId) {
      request.previous_response_id = responseId
    }
  } else if (request.include === null) {
    // An explicit null opts out of the SDK default.
    delete request.include
  } else if (!request.include?.includes(ENCRYPTED_REASONING)) {
    // The encrypted reasoning is what lets the next stateless request continue from it.
    request.include = [...(request.include ?? []), ENCRYPTED_REASONING]
  }

  const systemPrompt = systemPromptText(options?.systemPrompt)
  // Some models append instructions after the input, where they never cache; a leading developer message
  // does. A stored conversation would keep every resent copy.
  if (systemPrompt && !stateful && lookupSystemPromptPlacement(modelId) === 'message') {
    request.input = [{ role: 'developer', content: [{ type: 'input_text', text: systemPrompt }] }, ...input]
  } else if (systemPrompt !== undefined) {
    request.instructions = systemPrompt
  }

  if (options?.toolSpecs && options.toolSpecs.length > 0) {
    const existingTools = request.tools ?? []
    request.tools = [
      ...existingTools,
      ...options.toolSpecs.map((spec) => ({
        type: 'function' as const,
        name: spec.name,
        description: spec.description ?? '',
        parameters: (spec.inputSchema ?? {}) as Record<string, unknown>,
        // `null` defers to the OpenAI server default. The SDK's typed
        // contract requires a value; omitting it (as the Python SDK does)
        // is not an option here.
        strict: null,
      })),
    ]

    if (options.toolChoice) {
      if ('auto' in options.toolChoice) {
        request.tool_choice = 'auto'
      } else if ('any' in options.toolChoice) {
        request.tool_choice = 'required'
      } else if ('tool' in options.toolChoice) {
        request.tool_choice = { type: 'function', name: options.toolChoice.tool.name }
      }
    }
  }

  if (config.temperature !== undefined) request.temperature = config.temperature
  if (config.maxTokens !== undefined) request.max_output_tokens = config.maxTokens
  if (config.topP !== undefined) request.top_p = config.topP

  if (explicitCache) {
    // Caller-supplied mode, TTL and diagnostics take precedence.
    const native = config.params?.prompt_cache_options as object | undefined
    Object.assign(request, { prompt_cache_options: { mode: 'explicit', ...native } })
  }

  applyCacheConfig(request, cacheConfig, options?.agentMetadata, cachePoints)

  return request
}

function systemPromptText(systemPrompt: StreamOptions['systemPrompt']): string | undefined {
  if (typeof systemPrompt === 'string') return systemPrompt
  if (!Array.isArray(systemPrompt)) return undefined
  const texts = systemPrompt.flatMap((block) => (block.type === 'textBlock' ? [block.text] : []))
  return texts.length > 0 ? texts.join('') : undefined
}

/**
 * Formats messages with a cache checkpoint on the last input part of each durable user message.
 *
 * The final user message's last `dynamicTrailingBlocks` blocks are temporary: they go after the
 * checkpoint and after any tool outputs, so a changing injection never shifts the cached prefix.
 * A `messagesTTL` naming a cache lifetime becomes each checkpoint's `ttl`. `explicitCache` reports
 * whether the request should default `prompt_cache_options.mode` to explicit; without a checkpoint or
 * a temporary suffix, implicit caching stays so the request still caches.
 */
function formatCacheableResponsesMessages(
  messages: Message[],
  dynamicTrailingBlocks = 0,
  messagesTTL?: boolean | string,
  reasoningModelId?: string
): { input: ResponseInputItem[]; explicitCache: boolean } {
  const ttl = typeof messagesTTL === 'string' && CACHE_LIFETIMES.has(messagesTTL) ? { ttl: messagesTTL } : {}
  const input: ResponseInputItem[] = []
  let hasCheckpoints = false
  for (const [index, { role, content }] of messages.entries()) {
    const dynamicCount = role === 'user' && index === messages.length - 1 ? dynamicTrailingBlocks : 0
    const boundary = Math.max(0, content.length - dynamicCount)
    const items = formatResponsesMessages(
      [new Message({ role, content: content.slice(0, boundary) })],
      reasoningModelId
    )
    normalizeToolOutputs(items)
    const part = role === 'user' ? lastCacheablePart(items) : undefined
    if (part) {
      // Mark every durable user message, not just the latest: the provider bounds lookups and
      // writes itself, and earlier markers keep the previous request's cache entry reachable.
      part.prompt_cache_breakpoint = { mode: 'explicit', ...ttl }
      hasCheckpoints = true
    }
    if (dynamicCount > 0) {
      const tail = formatResponsesMessages([new Message({ role: 'user', content: content.slice(boundary) })])
      normalizeToolOutputs(tail)
      appendDynamicContent(items, tail)
    }
    input.push(...items)
  }
  return { input, explicitCache: hasCheckpoints || dynamicTrailingBlocks > 0 }
}

/**
 * Sends text tool outputs as one input_text block, so they can carry a checkpoint and replay identically.
 * An empty output stays a string: an empty text block would be a meaningless checkpoint.
 */
function normalizeToolOutputs(items: ResponseInputItem[]): void {
  for (const item of items) {
    if (item.type === 'function_call_output' && typeof item.output === 'string' && item.output !== '') {
      item.output = [{ type: 'input_text', text: item.output }]
    }
  }
}

/** Finds the final input part (text, image, or file) in a formatted, normalized durable user message. */
function lastCacheablePart(items: ResponseInputItem[]): InputPart | undefined {
  const parts = items.flatMap((item) => {
    const content = item.type === 'function_call_output' ? item.output : (item as { content?: unknown }).content
    return Array.isArray(content) ? (content as InputPart[]) : []
  })
  return parts.reverse().find((part) => CACHEABLE_INPUT_TYPES.has(part.type))
}

/** Merges temporary content into the durable user message; after tool outputs, it becomes its own message. */
function appendDynamicContent(items: ResponseInputItem[], tail: ResponseInputItem[]): void {
  const last = items.at(-1)
  const first = tail[0]
  if (last && first && 'role' in last && 'role' in first) {
    ;(last as { content: unknown[] }).content.push(...(first as { content: unknown[] }).content)
    tail.shift()
  }
  items.push(...tail)
}

/**
 * Formats SDK messages into Responses API input items.
 *
 * Per message, content blocks are split into three buckets:
 * - Text/media → grouped in `{ role, content: [...] }`
 * - Tool calls → separate `{ type: 'function_call', ... }` items
 * - Tool results → separate `{ type: 'function_call_output', ... }` items
 * - Reasoning this adapter captured from `reasoningModelId` → `{ type: 'reasoning', ... }` items ahead of the rest;
 *   other reasoning, or all of it when `reasoningModelId` is undefined, is dropped
 */
function formatResponsesMessages(messages: Message[], reasoningModelId?: string): ResponseInputItem[] {
  const input: ResponseInputItem[] = []

  for (const message of messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const reasoningItems: ResponseInputItem[] = []
    const contentItems: Array<Record<string, unknown>> = []
    const toolCallItems: ResponseInputItem[] = []
    const toolResultItems: ResponseInputItem[] = []

    for (const block of message.content) {
      switch (block.type) {
        case 'textBlock': {
          if (role === 'user') {
            contentItems.push({ type: 'input_text', text: block.text })
          } else {
            contentItems.push({ type: 'output_text', text: block.text })
          }
          break
        }

        case 'imageBlock': {
          const formatted = formatImageInput(block as ImageBlock)
          if (formatted) contentItems.push(formatted)
          break
        }

        case 'documentBlock': {
          const formatted = formatDocumentInput(block as DocumentBlock)
          if (formatted) contentItems.push(formatted)
          break
        }

        case 'citationsBlock': {
          const citBlock = block as { content: Array<{ text: string }> }
          for (const c of citBlock.content) {
            contentItems.push({ type: role === 'user' ? 'input_text' : 'output_text', text: c.text })
          }
          break
        }

        case 'toolUseBlock': {
          const toolBlock = block as { name: string; toolUseId: string; input: unknown }
          const call: ResponseFunctionToolCall = {
            type: 'function_call',
            call_id: toolBlock.toolUseId,
            name: toolBlock.name,
            arguments: JSON.stringify(toolBlock.input),
          }
          toolCallItems.push(call)
          break
        }

        case 'toolResultBlock': {
          const resultBlock = block as ToolResultBlock
          const result: ResponseInputItem.FunctionCallOutput = {
            type: 'function_call_output',
            call_id: resultBlock.toolUseId,
            output: formatToolResultOutput(resultBlock),
          }
          toolResultItems.push(result)
          break
        }

        case 'reasoningBlock': {
          const item = formatReasoningItem(block, reasoningModelId)
          if (item) {
            reasoningItems.push(item)
          } else {
            logger.warn(
              'block_type=<reasoningBlock> | reasoning from another provider or model cannot be replayed to the responses api | skipping'
            )
          }
          break
        }

        case 'unknownBlock':
          break
        default: {
          logger.warn(
            `block_type=<${block.type}> | unsupported content type in responses api message formatting | skipping`
          )
        }
      }
    }

    // A reasoning item must be followed by the output it produced, a message or a function call.
    const followed = toolCallItems.length > 0 || contentItems.some((item) => item.type === 'output_text' && item.text)
    if (reasoningItems.length > 0 && !followed) {
      logger.warn(
        `count=<${reasoningItems.length}> | reasoning without a message or tool call in its turn cannot be replayed to the responses api | skipping`
      )
    } else {
      input.push(...reasoningItems)
    }
    // Tool outputs must immediately follow their calls, before any user text in the same message.
    input.push(...toolResultItems)
    if (contentItems.length > 0) {
      if (role === 'assistant') {
        // Only the string EasyInputMessage form is a valid assistant *input* shape
        // without the full ResponseOutputMessage metadata (id/status/annotations),
        // which has already been discarded by this point. Non-text assistant history
        // has no valid input shape either. Replaying verbatim output items is
        // tracked in https://github.com/strands-agents/harness-sdk/issues/3389.
        const droppedTypes = contentItems.filter((item) => item.type !== 'output_text').map((item) => item.type)
        if (droppedTypes.length > 0) {
          logger.warn(
            `content_type=<${droppedTypes.join(', ')}> | non-text assistant history content has no valid responses api input shape | dropping`
          )
        }
        const text = contentItems
          .filter((item) => item.type === 'output_text')
          .map((item) => item.text as string)
          .join('\n')
        if (text) input.push({ role: 'assistant', content: text })
      } else {
        // Cast is needed only because `contentItems` is built as a loosely-typed
        // record array; the user-role items themselves (`input_text`/`input_image`/
        // `input_file`) are valid `EasyInputMessage` content.
        input.push({
          role,
          content: contentItems,
        } as unknown as ResponseInputItem)
      }
    }

    input.push(...toolCallItems)
  }

  return input
}

/**
 * The request without its replayed reasoning, when the endpoint rejected the request because of that reasoning;
 * otherwise undefined.
 *
 * @internal
 */
export function withoutRejectedReasoning(
  request: ResponseCreateParamsStreaming,
  error: unknown
): ResponseCreateParamsStreaming | undefined {
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  const input = Array.isArray(request.input) ? request.input : []
  const replayed = input.some(isReplayedItem)
  if ((error as { status?: number }).status !== 400 || !replayed) return undefined
  if (!message.includes('reasoning') && !message.includes('encrypted')) return undefined
  return { ...request, input: input.filter((item) => !isReplayedItem(item)) }
}

/** The reasoning input item for a block this adapter captured from `modelId`, else undefined. */
function formatReasoningItem(block: ReasoningBlock, modelId: string | undefined): ResponseInputItem | undefined {
  const providerData = block.providerData
  if (providerData?.provider !== REASONING_PROVIDER || providerData.modelId !== modelId) return undefined
  const data = providerData.data
  if (isTimingItemType(data.type)) return timingItem(data.type, data) as unknown as ResponseInputItem
  // A fixed key order keeps the replayed prefix byte-identical across requests, so it stays cached.
  const item: Record<string, JSONValue> = { type: 'reasoning', summary: data.summary ?? [] }
  for (const key of ['id', 'content', 'encrypted_content']) {
    if (data[key] !== undefined) item[key] = data[key]
  }
  return item as unknown as ResponseReasoningItem
}

/**
 * Builds a Responses API `function_call_output.output` value from a SDK
 * `toolResultBlock`. Returns a plain string for text-only results (joined with
 * newlines) or the content-item array shape when the result carries image or
 * document data.
 */
function formatToolResultOutput(resultBlock: ToolResultBlock): string | ResponseFunctionCallOutputItem[] {
  const parts: ResponseFunctionCallOutputItem[] = []
  const texts: string[] = []
  let hasMedia = false

  for (const c of resultBlock.content) {
    switch (c.type) {
      case 'textBlock':
        texts.push(c.text)
        parts.push({ type: 'input_text', text: c.text })
        break
      case 'jsonBlock': {
        const jsonBlock = c as { json: unknown }
        let text: string
        try {
          text = JSON.stringify(jsonBlock.json)
        } catch {
          text = '[JSON serialization error]'
        }
        texts.push(text)
        parts.push({ type: 'input_text', text })
        break
      }
      case 'imageBlock': {
        const imageBlock = c as ImageBlock
        const url = formatImageDataUrl(imageBlock)
        if (url) {
          hasMedia = true
          parts.push({ type: 'input_image', image_url: url, ...(imageBlock.detail && { detail: imageBlock.detail }) })
        }
        break
      }
      case 'documentBlock': {
        const docBlock = c as DocumentBlock
        if (docBlock.source.type === 'documentSourceBytes') {
          const base64 = encodeBase64(docBlock.source.bytes)
          const mimeType = toMimeType(docBlock.format) || `application/${docBlock.format}`
          hasMedia = true
          parts.push({
            type: 'input_file',
            file_data: `data:${mimeType};base64,${base64}`,
            filename: formatDocumentFilename(docBlock),
          })
        } else {
          logger.warn(
            `source_type=<${docBlock.source.type}> | only byte source documents supported in responses api tool results`
          )
        }
        break
      }
      case 'unknownBlock':
        break
      default:
        logger.warn(`block_type=<${c.type}> | unsupported tool result content type for responses api`)
    }
  }

  if (hasMedia) return parts

  // Text-only: collapse to a single string to match the API's simpler shape.
  const text = texts.join('\n')
  if (resultBlock.status === 'error') {
    return `[ERROR] ${text}`
  }
  return text
}

function formatImageInput(imageBlock: ImageBlock): Record<string, unknown> | undefined {
  const url = formatImageDataUrl(imageBlock)
  if (!url) return undefined
  return { type: 'input_image', image_url: url, ...(imageBlock.detail && { detail: imageBlock.detail }) }
}

function formatDocumentInput(docBlock: DocumentBlock): Record<string, unknown> | undefined {
  if (docBlock.source.type === 'documentSourceBytes') {
    const base64 = encodeBase64(docBlock.source.bytes)
    const mimeType = toMimeType(docBlock.format) || `application/${docBlock.format}`
    return {
      type: 'input_file',
      file_data: `data:${mimeType};base64,${base64}`,
      filename: formatDocumentFilename(docBlock),
    }
  }
  logger.warn(`source_type=<${docBlock.source.type}> | only byte source documents supported in responses api`)
  return undefined
}

/**
 * Internal stream state for the Responses adapter. Tracks the active content
 * block kind so the adapter can emit stop/start events when content type
 * switches (text ↔ reasoning ↔ citations).
 *
 * @internal
 */
export interface ResponsesStreamState {
  dataType: string | null
  /** The model whose reasoning items are captured for replay; undefined captures none. */
  reasoningModelId: string | undefined
  /** Ids of the reasoning items already captured, so the terminal output only adds the rest. */
  capturedReasoning: Set<string>
  toolCalls: Map<string, { name: string; arguments: string; callId: string; itemId: string }>
  finalUsage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadInputTokens?: number
    cacheWriteInputTokens?: number
  } | null
  stopReason: StopReason
}

/**
 * Creates fresh stream state for a new Responses API stream.
 *
 * @internal
 */
export function createResponsesStreamState(reasoningModelId?: string): ResponsesStreamState {
  return {
    dataType: null,
    reasoningModelId,
    capturedReasoning: new Set(),
    toolCalls: new Map(),
    finalUsage: null,
    stopReason: 'endTurn',
  }
}

/**
 * Maps a Responses API `usage` object to the SDK's usage shape, including
 * prompt-cache reads and writes. The Responses API reports cache hits via
 * `usage.input_tokens_details.cached_tokens` and cache writes via
 * `cache_write_tokens`; surfacing them as `cacheReadInputTokens` /
 * `cacheWriteInputTokens` keeps the Responses path consistent with the Bedrock,
 * Anthropic, and Vercel model adapters (and lets `telemetry/tracer.ts` emit
 * `gen_ai.usage.cache_read.input_tokens`).
 *
 * @internal
 */
function mapResponsesUsage(usage: ResponseUsage): NonNullable<ResponsesStreamState['finalUsage']> {
  const mapped: NonNullable<ResponsesStreamState['finalUsage']> = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
  }
  const cached = usage.input_tokens_details?.cached_tokens
  if (typeof cached === 'number' && cached > 0) {
    mapped.cacheReadInputTokens = cached
  }
  // GPT-5.6 reports cache writes here; the openai package's InputTokensDetails
  // does not type the field yet, so read it through a narrow cast.
  const cacheWrite = (usage.input_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens
  if (typeof cacheWrite === 'number' && cacheWrite > 0) {
    mapped.cacheWriteInputTokens = cacheWrite
  }
  return mapped
}

function createResponsesStreamError(
  message: string | undefined,
  code: string | null | undefined
): Error & { code?: string } {
  const error = new Error(message || 'OpenAI Responses API response failed') as Error & { code?: string }
  if (code) {
    error.code = code
  }
  return error
}

/**
 * Maps a single Responses API stream event to zero or more SDK events. Mutates
 * `state` and, when `stateful` is `true`, writes `responseId` into `modelState`.
 *
 * @internal
 */
export function mapResponsesEventToSDK(
  event: ResponseStreamEvent,
  state: ResponsesStreamState,
  stateful: boolean,
  modelState: StateStore | undefined
): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []

  // The reasoning_text variant some OpenAI-compatible servers stream; the openai package does not type it.
  const untyped = event as unknown as { type: string; delta?: unknown }
  if (untyped.type === 'response.reasoning.delta' && typeof untyped.delta === 'string') {
    events.push(...switchContent('reasoning', state.dataType))
    state.dataType = 'reasoning'
    events.push({ type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: untyped.delta } })
    return events
  }

  switch (event.type) {
    case 'response.created': {
      if (stateful && modelState) {
        modelState.set('responseId', event.response.id)
      }
      events.push({ type: 'modelMessageStartEvent', role: 'assistant' as const })
      break
    }

    case 'response.output_text.delta': {
      events.push(...switchContent('text', state.dataType))
      state.dataType = 'text'
      events.push({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: event.delta },
      })
      break
    }

    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta': {
      events.push(...switchContent('reasoning', state.dataType))
      state.dataType = 'reasoning'
      events.push({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'reasoningContentDelta', text: event.delta },
      })
      break
    }

    case 'response.output_text.annotation.added': {
      // The SDK types `event.annotation` as `unknown` and doesn't export a
      // named annotation union, so we narrow structurally on the fields we use.
      const annotation = event.annotation as { type: string; url?: string; title?: string; cited_text?: string }
      if (annotation.type === 'url_citation') {
        // Close the in-flight text block before the citation delta.
        // model.ts finalization picks ONE block kind per open block
        // (citations wins over text), so text + citation in the same
        // block drops the text on stop. Switching here forces a
        // separate CitationsBlock, and the next text delta will open
        // a fresh TextBlock.
        events.push(...switchContent('citations', state.dataType))
        state.dataType = 'citations'
        events.push({
          type: 'modelContentBlockDeltaEvent',
          delta: {
            type: 'citationsDelta',
            citations: [
              {
                location: {
                  type: 'web' as const,
                  url: annotation.url ?? '',
                },
                source: annotation.url ?? '',
                sourceContent: [],
                title: annotation.title ?? '',
              },
            ],
            content: [{ text: annotation.cited_text ?? '' }],
          },
        })
      } else {
        logger.warn(`annotation_type=<${annotation.type}> | unsupported annotation type in responses api`)
      }
      break
    }

    case 'response.output_item.done': {
      events.push(...captureReasoning([event.item], state))
      break
    }

    case 'response.output_item.added': {
      if (event.item.type === 'function_call') {
        // `id` is optional in the SDK type but load-bearing here: it keys
        // subsequent argument delta/done events. Skip rather than collapse
        // to an empty string, which would let distinct calls share a key.
        const { id: itemId, call_id: callId, name } = event.item
        if (!itemId) {
          logger.warn(`call_id=<${callId}> name=<${name}> | function_call event missing item id — skipping`)
          break
        }
        state.toolCalls.set(itemId, { name, arguments: '', callId, itemId })
      }
      break
    }

    case 'response.function_call_arguments.delta': {
      const tc = state.toolCalls.get(event.item_id)
      if (tc) {
        tc.arguments += event.delta
      }
      break
    }

    case 'response.function_call_arguments.done': {
      const tc = state.toolCalls.get(event.item_id)
      if (tc) {
        tc.arguments = event.arguments
      }
      break
    }

    case 'response.incomplete': {
      const resp = event.response
      if (resp.usage) {
        state.finalUsage = mapResponsesUsage(resp.usage)
      }
      if (resp.incomplete_details?.reason === 'max_output_tokens') {
        state.stopReason = 'maxTokens'
      } else if (resp.incomplete_details?.reason === 'content_filter') {
        state.stopReason = 'contentFiltered'
      } else if ((resp.incomplete_details?.reason as string | undefined) === DEADLINE_EXCEEDED) {
        throw createResponsesStreamError(
          'The persistent reasoning deadline passed before the response finished',
          DEADLINE_EXCEEDED
        )
      }
      events.push(...captureReasoning(resp.output, state))
      break
    }

    case 'response.failed': {
      const error = event.response.error
      throw createResponsesStreamError(error?.message, error?.code)
    }

    case 'error': {
      throw createResponsesStreamError(event.message, event.code)
    }

    case 'response.completed': {
      const resp = event.response
      if (resp.usage) {
        state.finalUsage = mapResponsesUsage(resp.usage)
      }
      events.push(...captureReasoning(resp.output, state))
      break
    }

    default:
      break
  }

  return events
}

/**
 * Emits the terminal events for a Responses API stream: closes any open content
 * block, flushes accumulated tool calls, emits usage metadata, and finishes
 * with `modelMessageStopEvent`.
 *
 * @internal
 */
export function finalizeResponsesStream(state: ResponsesStreamState): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []

  if (state.dataType !== null) {
    events.push({ type: 'modelContentBlockStopEvent' })
  }

  for (const [, tc] of state.toolCalls) {
    events.push({
      type: 'modelContentBlockStartEvent',
      start: { type: 'toolUseStart', name: tc.name, toolUseId: tc.callId },
    })
    events.push({
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'toolUseInputDelta', input: tc.arguments },
    })
    events.push({ type: 'modelContentBlockStopEvent' })
  }

  // A function call in flight at max_output_tokens has truncated arguments, so maxTokens wins.
  let stopReason = state.stopReason
  if (state.toolCalls.size > 0 && stopReason !== 'maxTokens') {
    stopReason = 'toolUse'
  }

  if (state.finalUsage) {
    events.push({ type: 'modelMetadataEvent', usage: state.finalUsage })
  }

  events.push({ type: 'modelMessageStopEvent', stopReason })

  return events
}

/**
 * Emits each new reasoning output item as its own reasoning block, carrying what replaying it needs. Reasoning text
 * already streamed into the open reasoning block stays there; an item whose text was not streamed gets it from its
 * `content` or `summary`.
 */
function captureReasoning(items: ResponseOutputItem[] | undefined, state: ResponsesStreamState): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []
  if (state.reasoningModelId === undefined || !Array.isArray(items)) return events
  for (const item of items) {
    const untyped = item as unknown as Record<string, JSONValue>
    if (isTimingItemType(untyped.type)) {
      events.push(...captureTimingItem(untyped.type, untyped, state.reasoningModelId, state))
      continue
    }
    if (item.type !== 'reasoning' || state.capturedReasoning.has(item.id)) continue
    if (item.id) state.capturedReasoning.add(item.id)
    const data: { [key: string]: JSONValue } = {}
    for (const key of ['id', 'summary', 'content', 'encrypted_content'] as const) {
      const value = item[key]
      if (value && (!Array.isArray(value) || value.length > 0)) data[key] = value as JSONValue
    }
    const parts = (item.content?.length ? item.content : item.summary) ?? []
    const text = parts.map((part) => part.text ?? '').join('\n')
    const replayable = data.content !== undefined || data.encrypted_content !== undefined
    if (state.dataType !== 'reasoning') {
      if (!text && !replayable) continue
      events.push(...switchContent('reasoning', state.dataType))
      if (text) {
        events.push({ type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text } })
      }
    }
    if (replayable) {
      const providerData: ReasoningProviderData = {
        provider: REASONING_PROVIDER,
        modelId: state.reasoningModelId,
        data,
      }
      events.push({ type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', providerData } })
    }
    events.push({ type: 'modelContentBlockStopEvent' })
    state.dataType = null
  }
  return events
}

const captureTimingItem = (
  type: TimingItemType,
  item: Record<string, JSONValue>,
  modelId: string,
  state: ResponsesStreamState
): ModelStreamEvent[] => {
  const id = typeof item.id === 'string' ? item.id : undefined
  if (id !== undefined && state.capturedReasoning.has(id)) return []
  if (id) state.capturedReasoning.add(id)
  const providerData: ReasoningProviderData = { provider: REASONING_PROVIDER, modelId, data: timingItem(type, item) }
  const closed: ModelStreamEvent[] = state.dataType === null ? [] : [{ type: 'modelContentBlockStopEvent' }]
  state.dataType = null
  return [
    ...closed,
    { type: 'modelContentBlockStartEvent' },
    { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', providerData } },
    { type: 'modelContentBlockStopEvent' },
  ]
}

function switchContent(newType: string, prevType: string | null): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []
  if (newType !== prevType) {
    if (prevType !== null) {
      events.push({ type: 'modelContentBlockStopEvent' })
    }
    events.push({ type: 'modelContentBlockStartEvent' })
  }
  return events
}
