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
  FunctionTool,
  ResponseStreamEvent,
  ResponseInputItem,
  ResponseFunctionToolCall,
  ResponseFunctionCallOutputItem,
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
  ResponseUsage,
  ResponseReasoningItem,
  Tool,
} from 'openai/resources/responses/responses'
import {
  Message,
  type ReasoningBlock,
  type ReasoningProviderData,
  type ServerToolBlock,
  type StopReason,
  type ToolResultBlock,
  type ToolUseBlock,
} from '../../types/messages.js'
import type { JSONValue } from '../../types/json.js'
import type { ImageBlock, DocumentBlock } from '../../types/media.js'
import { encodeBase64 } from '../../types/media.js'
import { toMimeType } from '../../mime.js'
import type { StateStore } from '../../state-store.js'
import type { ModelStreamEvent } from '../streaming.js'
import type { CountTokensOptions, StreamOptions } from '../model.js'
import { logger } from '../../logging/logger.js'
import { countSkipped, logSkippedBlocks, type SkippedBlocks } from '../skipped-blocks.js'
import { warnOnce } from '../../logging/warn-once.js'
import { DEFAULT_CONTEXT_WINDOW_LIMIT, MODEL_DEFAULTS } from '../defaults.js'
import {
  formatDocumentFilename,
  formatImageDataUrl,
  warnManagedParams as warnManagedParamsShared,
} from './formatting.js'
import { applyCacheConfig, CACHE_LIFETIMES } from './cache.js'
import type { OpenAIResponsesConfig } from './types.js'
import { lookupSystemPromptPlacement } from '../model-info.js'
import type { ModelInfo } from '../model-info.js'
import { referenceText, stub, withToolReferenceText } from '../tool-references.js'
import { loaderFor, loaderListing, SEARCH_TOOLS_TOOL_NAME, withToolListing } from '../../tools/search-tools.js'
import type { ToolSpec } from '../../tools/types.js'

export const DEFAULT_RESPONSES_MODEL_ID = MODEL_DEFAULTS.openai.modelId

/** Input content types that accept `prompt_cache_breakpoint` (gpt-5.6+). */
const CACHEABLE_INPUT_TYPES = new Set(['input_text', 'input_image', 'input_file'])

type InputPart = { type: string; prompt_cache_breakpoint?: { mode: 'explicit'; ttl?: string } }

const MANAGED_PARAMS: ReadonlySet<string> = new Set(['model', 'input', 'stream', 'store'])

/**
 * The `providerData.provider` tag of the reasoning items and server tool blocks this adapter captures: their format,
 * not the endpoint.
 * Byte-identical to the Python SDK's, since it is persisted.
 *
 * @internal
 */
export const REASONING_PROVIDER = 'openai_responses'
const ENCRYPTED_REASONING = 'reasoning.encrypted_content'

/**
 * How a request to a model that defers tools natively sends its deferred tools and their loads: with `defer_loading`,
 * and loaded by the provider's tool search, or by the SDK's loader (`load_tools` or `search_tools`) as a client tool
 * search.
 */
interface DeferredToolsRequest {
  /** The tools the request defers. */
  readonly deferred: ReadonlySet<string>
  /** Whether the API searches the deferred tools itself, in place of the loader. */
  readonly onServer: boolean
  /** The request's tool specs by name, which a client tool search output loads. */
  readonly toolSpecs: ReadonlyMap<string, ToolSpec>
  /** The listing of the deferred tools, which the client tool search shows. */
  readonly listing: string
  /** IDs of the loader calls in the messages that loaded tools, which go as client tool searches. */
  readonly searchCalls: ReadonlySet<string>
  /** The tools those client tool searches loaded, which the API puts each in a namespace of its own name. */
  readonly searchLoaded: ReadonlySet<string>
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
 * @param replayReasoning - Whether encrypted reasoning is requested and replayed; false once the endpoint has rejected it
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
  const skipped: SkippedBlocks = new Map()
  const { cacheConfig } = config
  const modelId = config.modelId ?? DEFAULT_RESPONSES_MODEL_ID
  // A stored conversation already has its reasoning, so only a stateless request replays it.
  const reasoningModelId = stateful || !replayReasoning ? undefined : modelId
  const cachePoints = modelInfo.capabilities?.promptCaching === 'cachePoints'
  const cacheMessages = cachePoints && cacheConfig !== undefined && cacheConfig.messagesTTL !== false
  const deferral = deferredToolsRequest(messages, options, modelInfo)
  // A model that defers natively gets tool references as they are; on a call that loads by name they go as text.
  if (!deferral && modelInfo.capabilities?.deferredToolLoading === 'native') {
    messages = withToolReferenceText(messages, options?.toolSpecs ?? [])
  }
  const { input, explicitCache } = cacheMessages
    ? formatCacheableResponsesMessages(
        messages,
        skipped,
        options?.dynamicTrailingBlocks,
        cacheConfig.messagesTTL,
        reasoningModelId,
        deferral
      )
    : { input: formatResponsesMessages(messages, skipped, reasoningModelId, deferral), explicitCache: false }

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
  } else {
    setEncryptedReasoning(request, replayReasoning)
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
    const toolSpecs = withStubs(options, modelInfo)
    request.tools = [...existingTools, ...formatTools(toolSpecs, deferral, existingTools)]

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

  logSkippedBlocks(logger, skipped)
  return request
}

/**
 * The request's tools: a function per spec, each deferred one with `defer_loading`. When the request defers tools,
 * `search_tools` becomes a client tool search, or the provider's tool search takes its place under `toolSearch` 'auto'
 * or 'server' or when the caller configured one, since a request takes one tool search.
 */
function formatTools(
  toolSpecs: ToolSpec[],
  deferral: DeferredToolsRequest | undefined,
  existingTools: readonly Tool[]
): Tool[] {
  const deferred = deferral?.deferred ?? new Set<string>()
  const configured = existingTools.some((tool) => tool.type === 'tool_search')
  const tools = toolSpecs.flatMap((spec): Tool[] => {
    if (!deferral || deferred.size === 0 || spec.name !== SEARCH_TOOLS_TOOL_NAME) {
      return [functionTool(spec, deferred.has(spec.name))]
    }
    if (deferral.onServer || configured) return []
    // The loader as a client tool search that lists the deferred tools, since the model can't see them.
    const description = withToolListing(spec.description, deferral.listing)
    return [{ type: 'tool_search', execution: 'client', description, parameters: spec.inputSchema ?? {} }]
  })
  if (deferral?.onServer && !configured) tools.push({ type: 'tool_search' })
  return tools
}

/** A tool spec as a function tool. */
function functionTool(spec: ToolSpec, deferred: boolean): FunctionTool {
  return {
    type: 'function',
    name: spec.name,
    description: spec.description ?? '',
    parameters: (spec.inputSchema ?? {}) as Record<string, unknown>,
    // `null` defers to the OpenAI server default. The SDK's typed
    // contract requires a value; omitting it (as the Python SDK does)
    // is not an option here.
    strict: null,
    ...(deferred && { defer_loading: true }),
  }
}

/**
 * How the request sends deferred tools and their loads, or undefined when it doesn't defer them natively: the model
 * doesn't, or the model loads by name. A deferred function loads only through tool search, so only a call that
 * searches (`search_tools`) defers natively.
 */
function deferredToolsRequest(
  messages: Message[],
  options: StreamOptions | undefined,
  modelInfo: ModelInfo
): DeferredToolsRequest | undefined {
  if (modelInfo.capabilities?.deferredToolLoading !== 'native' || options?.toolSearch === undefined) return undefined
  const deferred = options?.deferredTools ?? new Set<string>()
  const toolSpecs = options?.toolSpecs ?? []
  const contextWindow = modelInfo.limits?.contextWindow || DEFAULT_CONTEXT_WINDOW_LIMIT
  return {
    deferred,
    onServer: deferred.size > 0 && options?.toolSearch !== 'client',
    toolSpecs: new Map(toolSpecs.map((spec) => [spec.name, spec])),
    listing: loaderListing(
      options?.toolSearch,
      toolSpecs.filter((spec) => deferred.has(spec.name)),
      contextWindow
    ),
    ...loadingSearchCalls(messages),
  }
}

/**
 * The call's tool specs, each deferred one as a stub when the model defers natively but the call loads by name, as
 * on a model that takes stubs. A model that takes stubs already got them from the agent.
 *
 * @param options - The call's tool specs, deferred tools and tool search
 * @param modelInfo - The model's model info
 * @returns The tool specs the request sends
 * @internal
 */
export function withStubs(options: CountTokensOptions, modelInfo: ModelInfo): ToolSpec[] {
  const deferred = options.deferredTools
  const toolSpecs = options.toolSpecs ?? []
  const loadsByName = modelInfo.capabilities?.deferredToolLoading === 'native' && options.toolSearch === undefined
  if (!deferred?.size || !loadsByName) return toolSpecs
  const loader = loaderFor(options.toolSearch)
  return toolSpecs.map((spec) => (deferred.has(spec.name) ? stub(spec, loader) : spec))
}

/**
 * IDs of the loader calls whose result loaded tools, since it holds only tool references, and the tools they loaded.
 * Any other loader call, such as a failed load, goes as a function call with its text.
 */
function loadingSearchCalls(messages: Message[]): { searchCalls: Set<string>; searchLoaded: Set<string> } {
  const searches = new Set<string>()
  const searchCalls = new Set<string>()
  const searchLoaded = new Set<string>()
  for (const block of messages.flatMap((message) => message.content)) {
    if (block.type === 'toolUseBlock' && block.name === SEARCH_TOOLS_TOOL_NAME) searches.add(block.toolUseId)
    const onlyReferences =
      block.type === 'toolResultBlock' &&
      block.content.length > 0 &&
      block.content.every((content) => content.type === 'toolReferenceBlock')
    if (onlyReferences && searches.has(block.toolUseId)) {
      searchCalls.add(block.toolUseId)
      for (const content of block.content) if (content.type === 'toolReferenceBlock') searchLoaded.add(content.name)
    }
  }
  return { searchCalls, searchLoaded }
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
  skipped: SkippedBlocks,
  dynamicTrailingBlocks = 0,
  messagesTTL?: boolean | string,
  reasoningModelId?: string,
  deferral?: DeferredToolsRequest
): { input: ResponseInputItem[]; explicitCache: boolean } {
  const ttl = typeof messagesTTL === 'string' && CACHE_LIFETIMES.has(messagesTTL) ? { ttl: messagesTTL } : {}
  const input: ResponseInputItem[] = []
  let hasCheckpoints = false
  for (const [index, { role, content }] of messages.entries()) {
    const dynamicCount = role === 'user' && index === messages.length - 1 ? dynamicTrailingBlocks : 0
    const boundary = Math.max(0, content.length - dynamicCount)
    const items = formatResponsesMessages(
      [new Message({ role, content: content.slice(0, boundary) })],
      skipped,
      reasoningModelId,
      deferral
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
      const tail = formatResponsesMessages(
        [new Message({ role: 'user', content: content.slice(boundary) })],
        skipped,
        reasoningModelId,
        deferral
      )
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
 * Per message, content blocks are split into four buckets:
 * - Text/media → grouped in `{ role, content: [...] }`
 * - This API's own tool items, such as the provider's tool search → sent as they came
 * - Tool calls → separate `{ type: 'function_call', ... }` items, or client tool search calls
 * - Tool results → separate `{ type: 'function_call_output', ... }` items, or client tool search outputs
 * - Reasoning this adapter captured from `reasoningModelId` → `{ type: 'reasoning', ... }` items ahead of the rest;
 *   other reasoning, or all of it when `reasoningModelId` is undefined, is dropped
 */
function formatResponsesMessages(
  messages: Message[],
  skipped: SkippedBlocks,
  reasoningModelId?: string,
  deferral?: DeferredToolsRequest
): ResponseInputItem[] {
  const input: ResponseInputItem[] = []

  for (const message of messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const reasoningItems: ResponseInputItem[] = []
    const contentItems: Array<Record<string, unknown>> = []
    const serverItems: ResponseInputItem[] = []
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
          const formatted = formatDocumentInput(block as DocumentBlock, skipped)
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

        case 'toolUseBlock':
          toolCallItems.push(formatToolCall(block, deferral))
          break

        case 'toolResultBlock':
          toolResultItems.push(formatToolCallOutput(block, deferral, skipped))
          break

        case 'serverToolBlock':
          serverItems.push(...formatServerTool(block, deferral))
          break

        case 'reasoningBlock': {
          const item = formatReasoningItem(block, reasoningModelId)
          if (item) {
            reasoningItems.push(item)
          } else {
            countSkipped(
              skipped,
              'block_type=<reasoningBlock> | reasoning from another provider or model cannot be replayed to the responses api | skipping'
            )
          }
          break
        }

        case 'unknownBlock':
          break
        default: {
          countSkipped(
            skipped,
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

    input.push(...serverItems)
    input.push(...toolCallItems)
  }

  return input
}

/** A tool call as a function call with its namespace, or as a client tool search for a load that loaded tools. */
function formatToolCall(block: ToolUseBlock, deferral: DeferredToolsRequest | undefined): ResponseInputItem {
  if (deferral?.searchCalls.has(block.toolUseId)) {
    return {
      type: 'tool_search_call',
      call_id: block.toolUseId,
      execution: 'client',
      status: 'completed',
      arguments: block.input,
    }
  }
  const call: ResponseFunctionToolCall = {
    type: 'function_call',
    call_id: block.toolUseId,
    name: block.name,
    arguments: JSON.stringify(block.input),
  }
  const reported = block.providerData?.provider === REASONING_PROVIDER ? block.providerData.data.namespace : undefined
  if (typeof reported === 'string') return { ...call, namespace: reported }
  // A call another model made has no namespace, which the API wants for a tool a client tool search loaded.
  return deferral?.searchLoaded.has(block.name) ? { ...call, namespace: block.name } : call
}

/** A tool result as a function call output, or as the client tool search output of a loader call that loaded tools. */
function formatToolCallOutput(
  block: ToolResultBlock,
  deferral: DeferredToolsRequest | undefined,
  skipped: SkippedBlocks
): ResponseInputItem {
  if (deferral?.searchCalls.has(block.toolUseId)) return toolSearchOutput(block, deferral)
  return {
    type: 'function_call_output',
    call_id: block.toolUseId,
    output: formatToolResultOutput(block, skipped, deferral?.toolSpecs),
  }
}

/**
 * A server tool block this API wrote, as the item it came as; another provider's is left out. Only a model that defers
 * tools natively gets one back, since the API rejects a tool search item for a model without tool search.
 */
function formatServerTool(block: ServerToolBlock, deferral: DeferredToolsRequest | undefined): ResponseInputItem[] {
  return deferral && block.providerData.provider === REASONING_PROVIDER
    ? [block.providerData.data as unknown as ResponseInputItem]
    : []
}

/** A loader result as the client tool search output that loads its tools, each the request still has. */
function toolSearchOutput(block: ToolResultBlock, deferral: DeferredToolsRequest): ResponseInputItem {
  const tools = block.content.flatMap((content) => {
    const spec = content.type === 'toolReferenceBlock' ? deferral.toolSpecs.get(content.name) : undefined
    return spec ? [functionTool(spec, true)] : []
  })
  return { type: 'tool_search_output', call_id: block.toolUseId, execution: 'client', status: 'completed', tools }
}

/**
 * The request without its replayed reasoning and its encrypted reasoning `include`, when the endpoint rejected the
 * request because of either; otherwise undefined.
 *
 * @internal
 */
export function withoutRejectedReasoning(
  request: ResponseCreateParamsStreaming,
  error: unknown
): ResponseCreateParamsStreaming | undefined {
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  const input = Array.isArray(request.input) ? request.input : []
  const replayed = input.some((item) => item.type === 'reasoning')
  const requested = request.include?.includes(ENCRYPTED_REASONING) ?? false
  if ((error as { status?: number }).status !== 400) return undefined
  const encrypted = message.includes('encrypted')
  // Non-reasoning models reject the `include` itself: "Encrypted content is not supported with this model."
  if (!(replayed && (encrypted || message.includes('reasoning'))) && !(requested && encrypted)) return undefined
  const retry = { ...request, input: input.filter((item) => item.type !== 'reasoning') }
  setEncryptedReasoning(retry, false)
  return retry
}

/**
 * Adds `reasoning.encrypted_content` to a stateless request's `include` when `requested`; otherwise removes it,
 * even when the caller set it, since the endpoint rejected it. An explicit null opts out of the SDK default.
 */
function setEncryptedReasoning(request: ResponseCreateParamsStreaming, requested: boolean): void {
  const include = request.include ?? []
  if (requested && request.include !== null) {
    // The encrypted reasoning is what lets the next stateless request continue from it.
    if (!include.includes(ENCRYPTED_REASONING)) request.include = [...include, ENCRYPTED_REASONING]
    return
  }
  const kept = include.filter((value) => value !== ENCRYPTED_REASONING)
  if (kept.length) request.include = kept
  else delete request.include
}

/** The reasoning input item for a block this adapter captured from `modelId`, else undefined. */
function formatReasoningItem(block: ReasoningBlock, modelId: string | undefined): ResponseInputItem | undefined {
  const providerData = block.providerData
  if (providerData?.provider !== REASONING_PROVIDER || providerData.modelId !== modelId) return undefined
  const data = providerData.data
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
function formatToolResultOutput(
  resultBlock: ToolResultBlock,
  skipped: SkippedBlocks,
  toolSpecs?: ReadonlyMap<string, ToolSpec>
): string | ResponseFunctionCallOutputItem[] {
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
          countSkipped(
            skipped,
            `source_type=<${docBlock.source.type}> | only byte source documents supported in responses api tool results`
          )
        }
        break
      }
      // A function call output can't load a tool, so a reference goes as its parameters.
      case 'toolReferenceBlock': {
        const text = referenceText(c.name, toolSpecs?.get(c.name))
        texts.push(text)
        parts.push({ type: 'input_text', text })
        break
      }
      case 'unknownBlock':
        break
      default:
        countSkipped(skipped, `block_type=<${c.type}> | unsupported tool result content type for responses api`)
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

function formatDocumentInput(docBlock: DocumentBlock, skipped: SkippedBlocks): Record<string, unknown> | undefined {
  if (docBlock.source.type === 'documentSourceBytes') {
    const base64 = encodeBase64(docBlock.source.bytes)
    const mimeType = toMimeType(docBlock.format) || `application/${docBlock.format}`
    return {
      type: 'input_file',
      file_data: `data:${mimeType};base64,${base64}`,
      filename: formatDocumentFilename(docBlock),
    }
  }
  countSkipped(skipped, `source_type=<${docBlock.source.type}> | only byte source documents supported in responses api`)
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
  /** The model whose response it is, recorded on its server tool blocks. */
  modelId: string
  /** The model whose reasoning items are captured for replay; undefined captures none. */
  reasoningModelId: string | undefined
  /** Ids of the reasoning items already captured, so the terminal output only adds the rest. */
  capturedReasoning: Set<string>
  toolCalls: Map<
    string,
    { name: string; arguments: string; callId: string; itemId: string; namespace?: string | undefined }
  >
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
export function createResponsesStreamState(modelId: string, reasoningModelId?: string): ResponsesStreamState {
  return {
    dataType: null,
    modelId,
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

    case 'response.output_item.added': {
      if (event.item.type === 'function_call') {
        // `id` is optional in the SDK type but load-bearing here: it keys
        // subsequent argument delta/done events. Skip rather than collapse
        // to an empty string, which would let distinct calls share a key.
        const { id: itemId, call_id: callId, name, namespace } = event.item
        if (!itemId) {
          logger.warn(`call_id=<${callId}> name=<${name}> | function_call event missing item id — skipping`)
          break
        }
        state.toolCalls.set(itemId, { name, arguments: '', callId, itemId, namespace })
      }
      break
    }

    case 'response.output_item.done': {
      events.push(...captureReasoning([event.item], state), ...toolSearchItemEvents(event.item, state))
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
      start: {
        type: 'toolUseStart',
        name: tc.name,
        toolUseId: tc.callId,
        ...(tc.namespace && {
          providerData: { provider: REASONING_PROVIDER, modelId: state.modelId, data: { namespace: tc.namespace } },
        }),
      },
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
 * The events for a finished tool search item. A client tool search is a call to the loader the agent runs, sent with
 * the other calls at the end; the API's own search becomes a server tool block where it happened.
 */
function toolSearchItemEvents(item: ResponseOutputItem, state: ResponsesStreamState): ModelStreamEvent[] {
  if (item.type !== 'tool_search_call' && item.type !== 'tool_search_output') return []
  if (item.type === 'tool_search_call' && item.execution === 'client') {
    const callId = item.call_id ?? item.id
    const args = JSON.stringify(item.arguments ?? {})
    state.toolCalls.set(item.id, { name: SEARCH_TOOLS_TOOL_NAME, arguments: args, callId, itemId: item.id })
    return []
  }
  const events: ModelStreamEvent[] = state.dataType !== null ? [{ type: 'modelContentBlockStopEvent' }] : []
  state.dataType = null
  const loadedTools = item.type === 'tool_search_output' ? loadedFunctions(item.tools) : []
  const data = item as unknown as { [key: string]: JSONValue }
  events.push(
    { type: 'modelContentBlockStartEvent' },
    {
      type: 'modelContentBlockDeltaEvent',
      delta: {
        type: 'serverToolDelta',
        loadedTools,
        providerData: { provider: REASONING_PROVIDER, modelId: state.modelId, data },
      },
    },
    { type: 'modelContentBlockStopEvent' }
  )
  return events
}

/**
 * Names of the functions a tool search output loaded, those in a namespace included. An output whose tools yield no
 * name is logged, since its loads then don't reach a model the conversation switches to.
 */
function loadedFunctions(tools: Tool[]): string[] {
  const names = tools.flatMap((tool) => {
    if (tool.type === 'function') return [tool.name]
    if (tool.type !== 'namespace') return []
    return tool.tools.flatMap((inner) => (inner.type === 'function' ? [inner.name] : []))
  })
  if (tools.length > 0 && names.length === 0) {
    warnOnce(
      logger,
      `provider=<openai>, tool_types=<${tools.map((tool) => tool.type).join(',')}> | tool search output loaded no ` +
        'function the sdk reads | its loads are not tracked'
    )
  }
  return names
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
