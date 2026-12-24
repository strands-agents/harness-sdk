/**
 * Chat Completions API adapter for the OpenAI model provider.
 *
 * @internal
 */

import OpenAI, { type BadRequestError } from 'openai'
import type { ChatCompletionContentPartText } from 'openai/resources/index.mjs'
import type { Message, StopReason, ToolResultBlock } from '../../types/messages.js'
import type { ImageBlock, DocumentBlock } from '../../types/media.js'
import { encodeBase64 } from '../../types/media.js'
import { toMimeType } from '../../mime.js'
import type { ModelStreamEvent } from '../streaming.js'
import type { StreamOptions } from '../model.js'
import { logger } from '../../logging/logger.js'
import { countSkipped, logSkippedBlocks, type SkippedBlocks } from '../skipped-blocks.js'
import { warnOnce } from '../../logging/warn-once.js'
import { lookupChatCompletionsTools } from '../model-info.js'
import type { ChatCompletionsTools } from '../model-info.js'
import { MODEL_DEFAULTS } from '../defaults.js'
import {
  formatDocumentFilename,
  formatImageDataUrl,
  warnManagedParams as warnManagedParamsShared,
} from './formatting.js'
import { applyCacheConfig } from './cache.js'
import type { ChatStreamState, OpenAIChatConfig } from './types.js'

export const DEFAULT_CHAT_MODEL_ID = MODEL_DEFAULTS.openai.modelId

const MANAGED_PARAMS: ReadonlySet<string> = new Set(['model', 'messages', 'stream'])

/**
 * Logs a warning for each chat-managed key present in `params`.
 *
 * @internal
 */
export function warnManagedParams(params: Record<string, unknown> | undefined): void {
  warnManagedParamsShared(params, MANAGED_PARAMS)
}

type OpenAIChatChoice = {
  delta?: {
    role?: string
    content?: string
    tool_calls?: Array<{
      index: number
      id?: string
      type?: string
      function?: {
        name?: string
        arguments?: string
      }
    }>
  }
  finish_reason?: string
  index: number
}

// The OpenAI API and Bedrock Mantle, where the tool limits in the shared model info were measured.
const TOOL_LIMITS_HOST = /^(api\.openai\.com|bedrock-mantle\.[a-z0-9-]+\.api\.aws)$/

function hasOpenAIToolLimits(baseURL: string | undefined): boolean {
  try {
    return TOOL_LIMITS_HOST.test(new URL(baseURL ?? '').hostname)
  } catch {
    return false
  }
}

/**
 * Turns reasoning off in a request with tools when OpenAI's Chat Completions API accepts them for the model
 * only that way and `params.reasoning_effort` is unset. Leaves requests to other endpoints as they are.
 *
 * @internal
 * @param request - The request to send, changed in place
 * @param baseURL - The base URL of the client that sends it
 * @returns The limit the API puts on the request's tools, undefined when it has none or the data does not say
 */
export function applyChatCompletionsTools(
  request: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
  baseURL: string | undefined
): ChatCompletionsTools | undefined {
  if (!request.tools?.length || !hasOpenAIToolLimits(baseURL)) return undefined
  const limit = lookupChatCompletionsTools(request.model)
  if (limit === 'reasoningOff' && (request.reasoning_effort === undefined || request.reasoning_effort === null)) {
    warnOnce(
      logger,
      `model_id=<${request.model}> | this model accepts tools on the Chat Completions API only with reasoning off, sending reasoning_effort='none'; use api: 'responses' to keep reasoning`
    )
    request.reasoning_effort = 'none'
  }
  return limit
}

/**
 * Adds the way out to OpenAI's rejection of tools for a model that accepts none on Chat Completions: its message
 * suggests `reasoning_effort: 'none'`, which such a model rejects too.
 *
 * @internal
 * @param error - The error the request failed with
 * @param toolLimit - What {@link applyChatCompletionsTools} returned for the request
 * @param modelId - The model the request was sent to
 * @returns For that rejection of a model with the `unsupported` limit, a copy of the error with the hint in its
 *   message and the error as its cause; else the error as given
 */
export function withResponsesHint(
  error: unknown,
  toolLimit: ChatCompletionsTools | undefined,
  modelId: string
): unknown {
  // OpenAI names this param in both of its rejections: tools with reasoning, and 'none' unsupported.
  const rejection = error as BadRequestError | null | undefined
  if (toolLimit !== 'unsupported' || rejection?.status !== 400 || rejection.param !== 'reasoning_effort') return error
  // The error's own class, since a client can come from another copy of the openai package. Its constructor
  // takes the message from the body, so the hint is set after it.
  const hinted = new (rejection.constructor as typeof BadRequestError)(
    400,
    rejection.error,
    undefined,
    rejection.headers
  )
  hinted.message = `${rejection.message} ${modelId} does not accept tools on the Chat Completions API with any reasoning_effort. Use OpenAIModel with api: 'responses' instead.`
  hinted.cause = rejection
  return hinted
}

/**
 * Builds a Chat Completions streaming request body.
 *
 * @internal
 */
export function formatChatRequest(
  config: OpenAIChatConfig,
  messages: Message[],
  options?: StreamOptions
): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming {
  // User `params` are spread first so provider-managed fields always win.
  // The managed-params warning fires at config time to surface the collision.
  const request = {
    ...(config.params ?? {}),
    model: config.modelId ?? DEFAULT_CHAT_MODEL_ID,
    messages: [] as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
    stream: true as const,
  } as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming

  // `params` may override the `stream_options` default or omit it with `null`. A missing or
  // `undefined` value keeps the default.
  if (request.stream_options === undefined) {
    request.stream_options = { include_usage: true }
  }

  if (options?.systemPrompt !== undefined) {
    if (typeof options.systemPrompt === 'string') {
      if (options.systemPrompt.trim().length > 0) {
        request.messages.push({ role: 'system', content: options.systemPrompt })
      }
    } else if (Array.isArray(options.systemPrompt) && options.systemPrompt.length > 0) {
      const textBlocks: string[] = []
      let hasCachePoints = false
      let hasGuardContent = false

      for (const block of options.systemPrompt) {
        if (block.type === 'textBlock') {
          textBlocks.push(block.text)
        } else if (block.type === 'cachePointBlock') {
          hasCachePoints = true
        } else if (block.type === 'guardContentBlock') {
          hasGuardContent = true
        }
      }

      if (hasCachePoints) {
        logger.warn('cache points are not supported in openai system prompts, ignoring cache points')
      }
      if (hasGuardContent) {
        logger.warn('guard content is not supported in openai system prompts, removing guard content block')
      }

      if (textBlocks.length > 0) {
        request.messages.push({ role: 'system', content: textBlocks.join('') })
      }
    }
  }

  const skipped: SkippedBlocks = new Map()
  request.messages.push(...formatChatMessages(messages, skipped))

  if (config.temperature !== undefined) request.temperature = config.temperature
  if (config.maxTokens !== undefined) request.max_completion_tokens = config.maxTokens
  if (config.topP !== undefined) request.top_p = config.topP
  if (config.frequencyPenalty !== undefined) request.frequency_penalty = config.frequencyPenalty
  if (config.presencePenalty !== undefined) request.presence_penalty = config.presencePenalty

  if (options?.toolSpecs && options.toolSpecs.length > 0) {
    request.tools = options.toolSpecs.map((spec) => {
      if (!spec.name || !spec.description) {
        throw new Error('Tool specification must have both name and description')
      }
      return {
        type: 'function' as const,
        function: {
          name: spec.name,
          description: spec.description,
          parameters: spec.inputSchema as Record<string, unknown>,
        },
      }
    })

    if (options.toolChoice) {
      if ('auto' in options.toolChoice) {
        request.tool_choice = 'auto'
      } else if ('any' in options.toolChoice) {
        request.tool_choice = 'required'
      } else if ('tool' in options.toolChoice) {
        request.tool_choice = {
          type: 'function',
          function: { name: options.toolChoice.tool.name },
        }
      }
    }
  }

  applyCacheConfig(request, config.cacheConfig, options?.agentMetadata)
  omitNullParams(request)

  if ('n' in request && request.n !== undefined && request.n !== null && request.n > 1) {
    throw new Error('Streaming with n > 1 is not supported')
  }

  logSkippedBlocks(logger, skipped)
  return request
}

/**
 * Removes every field still `null` after the request is built. Only `params` can leave one, so
 * `null` there omits the field for endpoints that reject it (such as `stream_options`).
 */
function omitNullParams(request: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming): void {
  const fields = request as unknown as Record<string, unknown>
  for (const key of Object.keys(fields)) {
    if (fields[key] === null) delete fields[key]
  }
}

/**
 * Converts SDK messages into Chat Completions message params. Tool result blocks
 * are split out into separate `tool`-role messages, emitted before any text/media
 * `user` message from the same turn so the tool responses stay adjacent to the
 * assistant `tool_calls` they answer; media inside tool results is hoisted into a
 * following user-role message (OpenAI restricts media to user role).
 */
function formatChatMessages(
  messages: Message[],
  skipped: SkippedBlocks
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const openAIMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = []

  for (const message of messages) {
    if (message.role === 'user') {
      const toolResults = message.content.filter((b) => b.type === 'toolResultBlock')
      const otherContent = message.content.filter((b) => b.type !== 'toolResultBlock')

      // OpenAI requires the assistant `tool_calls` message to be followed immediately by the matching
      // `tool` responses, with no other message interposed
      const deferredUserMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = []

      if (otherContent.length > 0) {
        const contentParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = []

        for (const block of otherContent) {
          switch (block.type) {
            case 'textBlock': {
              contentParts.push({ type: 'text', text: block.text })
              break
            }
            case 'imageBlock': {
              const formatted = formatImageContentPart(block as ImageBlock)
              if (formatted) contentParts.push(formatted)
              break
            }
            case 'documentBlock': {
              const docBlock = block as DocumentBlock
              switch (docBlock.source.type) {
                case 'documentSourceBytes': {
                  const mimeType = toMimeType(docBlock.format) || `application/${docBlock.format}`
                  const base64 = encodeBase64(docBlock.source.bytes)
                  contentParts.push({
                    type: 'file',
                    file: {
                      file_data: `data:${mimeType};base64,${base64}`,
                      filename: formatDocumentFilename(docBlock),
                    },
                  })
                  break
                }
                case 'documentSourceText': {
                  countSkipped(
                    skipped,
                    'source_type=<documentSourceText> | openai does not support text document sources directly | converting to string content'
                  )
                  contentParts.push({ type: 'text', text: docBlock.source.text })
                  break
                }
                case 'documentSourceContentBlock': {
                  contentParts.push(
                    ...docBlock.source.content.map<ChatCompletionContentPartText>((b) => ({
                      type: 'text',
                      text: b.text,
                    }))
                  )
                  break
                }
                default: {
                  countSkipped(
                    skipped,
                    `source_type=<${docBlock.source.type}> | openai only supports text content in user messages | skipping document block`
                  )
                  break
                }
              }
              break
            }
            case 'unknownBlock':
              break
            default: {
              countSkipped(
                skipped,
                `block_type=<${block.type}> | unsupported content type in openai user message | skipping`
              )
              break
            }
          }
        }

        if (contentParts.length > 0) {
          deferredUserMessages.push({ role: 'user', content: contentParts })
        }
      }

      const userMessagesWithMedia: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = []

      for (const toolResult of toolResults) {
        const [textContent, mediaParts] = splitToolResultMedia(toolResult, skipped)
        const hasImage = mediaParts.some((p) => p.type === 'image_url')
        const hasDocument = mediaParts.some((p) => p.type === 'file')

        if (mediaParts.length > 0) {
          const kinds = [hasDocument && 'documents', hasImage && 'images'].filter(Boolean).join(' and ')
          logger.warn(
            `tool_call_id=<${toolResult.toolUseId}> | moving ${kinds} from tool result to separate user message for openai compatibility`
          )
        }

        const placeholders = [
          hasImage && 'Tool successfully returned an image. The image is being provided in the following user message.',
          hasDocument &&
            'Tool successfully returned a document. The document is being provided in the following user message.',
        ].filter(Boolean)
        const effectiveTextContent =
          textContent.trim().length === 0 && mediaParts.length > 0 ? placeholders.join('\n') : textContent

        if (!effectiveTextContent || effectiveTextContent.trim().length === 0) {
          throw new Error(
            `Tool result for toolUseId "${toolResult.toolUseId}" has empty content. ` +
              'OpenAI requires tool messages to have non-empty content.'
          )
        }

        const finalContent = toolResult.status === 'error' ? `[ERROR] ${effectiveTextContent}` : effectiveTextContent

        openAIMessages.push({
          role: 'tool',
          tool_call_id: toolResult.toolUseId,
          content: finalContent,
        })

        if (mediaParts.length > 0) {
          userMessagesWithMedia.push({ role: 'user', content: mediaParts })
        }
      }

      openAIMessages.push(...userMessagesWithMedia)
      openAIMessages.push(...deferredUserMessages)
    } else {
      const toolUseCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] = []
      const textParts: string[] = []

      for (const block of message.content) {
        switch (block.type) {
          case 'textBlock': {
            textParts.push(block.text)
            break
          }
          case 'toolUseBlock': {
            try {
              toolUseCalls.push({
                id: block.toolUseId,
                type: 'function',
                function: {
                  name: block.name,
                  arguments: JSON.stringify(block.input),
                },
              })
            } catch (error: unknown) {
              if (error instanceof Error) {
                throw new Error(`Failed to serialize tool input for "${block.name}`, error)
              }
              throw error
            }
            break
          }
          case 'reasoningBlock': {
            if (block.text) {
              countSkipped(
                skipped,
                'block_type=<reasoningBlock> | reasoning blocks not supported by openai | converting to text'
              )
              textParts.push(block.text)
            }
            break
          }
          // Only the provider that ran the tool reads it.
          case 'serverToolBlock':
          case 'unknownBlock':
            break
          default: {
            countSkipped(
              skipped,
              `block_type=<${block.type}> | unsupported content type in openai assistant message | skipping`
            )
          }
        }
      }

      const textContent = textParts.join('').trim()
      const assistantMessage: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam = {
        role: 'assistant',
        content: textContent,
      }
      if (toolUseCalls.length > 0) {
        assistantMessage.tool_calls = toolUseCalls
      }
      if (textContent.length > 0 || toolUseCalls.length > 0) {
        openAIMessages.push(assistantMessage)
      }
    }
  }

  return openAIMessages
}

function formatImageContentPart(
  imageBlock: ImageBlock
): OpenAI.Chat.Completions.ChatCompletionContentPartImage | undefined {
  const url = formatImageDataUrl(imageBlock)
  if (!url) return undefined
  return { type: 'image_url', image_url: { url, ...(imageBlock.detail && { detail: imageBlock.detail }) } }
}

function splitToolResultMedia(
  toolResult: ToolResultBlock,
  skipped: SkippedBlocks
): [string, OpenAI.Chat.Completions.ChatCompletionContentPart[]] {
  const textParts: string[] = []
  const mediaParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = []

  for (const c of toolResult.content) {
    if (c.type === 'textBlock') {
      textParts.push(c.text)
    } else if (c.type === 'jsonBlock') {
      try {
        textParts.push(JSON.stringify(c.json))
      } catch (error: unknown) {
        if (error instanceof Error) {
          const dataPreview =
            typeof c.json === 'object' && c.json !== null
              ? `object with keys: ${Object.keys(c.json).slice(0, 5).join(', ')}`
              : typeof c.json
          textParts.push(`[JSON Serialization Error: ${error.message}. Data type: ${dataPreview}]`)
        }
      }
    } else if (c.type === 'imageBlock') {
      const formatted = formatImageContentPart(c as ImageBlock)
      if (formatted) mediaParts.push(formatted)
    } else if (c.type === 'documentBlock' && c.format === 'pdf' && c.source.type === 'documentSourceBytes') {
      // Only PDF is accepted as a `file` part in the user role
      mediaParts.push({
        type: 'file',
        file: {
          file_data: `data:application/pdf;base64,${encodeBase64(c.source.bytes)}`,
          filename: formatDocumentFilename(c as DocumentBlock),
        },
      })
    } else if (c.type === 'documentBlock') {
      countSkipped(
        skipped,
        `block_type=<documentBlock>, format=<${c.format}>, source_type=<${c.source.type}> | only pdf byte documents are supported in openai tool results, skipping`
      )
    } else if (c.type === 'videoBlock') {
      countSkipped(skipped, 'block_type=<videoBlock> | videos not supported in openai tool results, skipping')
    }
  }

  return [textParts.join('\n'), mediaParts]
}

/**
 * Maps a Chat Completions streaming chunk to one or more SDK events. Mutates
 * `state` as a side effect.
 *
 * @internal
 */
export function mapChatChunkToEvents(chunk: { choices: unknown[] }, state: ChatStreamState): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []

  if (!chunk.choices || chunk.choices.length === 0) return events

  const choice = chunk.choices[0]
  if (!choice || typeof choice !== 'object') {
    logger.warn(`choice=<${choice}> | invalid choice format in openai chunk`)
    return events
  }

  const typedChoice = choice as OpenAIChatChoice
  if (!typedChoice.delta && !typedChoice.finish_reason) return events

  const delta = typedChoice.delta

  if (delta?.role && !state.messageStarted) {
    state.messageStarted = true
    events.push({ type: 'modelMessageStartEvent', role: delta.role as 'user' | 'assistant' })
  }

  if (delta?.content && delta.content.length > 0 && state.inlineToolIndex !== undefined) {
    state.deferredText.push(delta.content)
  } else if (delta?.content && delta.content.length > 0) {
    if (!state.textContentBlockStarted) {
      state.textContentBlockStarted = true
      events.push({ type: 'modelContentBlockStartEvent' })
    }
    events.push({
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'textDelta', text: delta.content },
    })
  }

  if (delta?.tool_calls && delta.tool_calls.length > 0) {
    for (const toolCall of delta.tool_calls) {
      if (toolCall.index === undefined || typeof toolCall.index !== 'number') {
        logger.warn(`tool_call=<${JSON.stringify(toolCall)}> | received tool call with invalid index`)
        continue
      }

      // Blocks accumulate one at a time in streamAggregated, so only the first call streams inline.
      if (state.inlineToolIndex === undefined && !state.inlineToolBlocked) {
        if (toolCall.id && toolCall.function?.name) {
          if (state.textContentBlockStarted) {
            events.push({ type: 'modelContentBlockStopEvent' })
            state.textContentBlockStarted = false
          }
          events.push({
            type: 'modelContentBlockStartEvent',
            start: { type: 'toolUseStart', name: toolCall.function.name, toolUseId: toolCall.id },
          })
          state.inlineToolIndex = toolCall.index
        } else {
          state.inlineToolBlocked = true
        }
      }

      if (state.inlineToolIndex === toolCall.index) {
        if (toolCall.function?.arguments) {
          events.push({
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'toolUseInputDelta', input: toolCall.function.arguments },
          })
        }
        continue
      }

      if (toolCall.id && toolCall.function?.name) {
        state.toolCalls.set(toolCall.index, {
          name: toolCall.function.name,
          toolUseId: toolCall.id,
          inputDeltas: [],
        })
      }

      const bufferedCall = state.toolCalls.get(toolCall.index)
      if (bufferedCall && toolCall.function?.arguments) {
        bufferedCall.inputDeltas.push(toolCall.function.arguments)
      }
    }
  }

  if (typedChoice.finish_reason) {
    events.push(...closeChatContentBlocks(state))

    const stopReasonMap: Record<string, StopReason> = {
      stop: 'endTurn',
      tool_calls: 'toolUse',
      length: 'maxTokens',
      content_filter: 'contentFiltered',
    }
    const stopReason: StopReason = stopReasonMap[typedChoice.finish_reason] ?? snakeToCamel(typedChoice.finish_reason)
    if (!stopReasonMap[typedChoice.finish_reason]) {
      logger.warn(
        `finish_reason=<${typedChoice.finish_reason}>, fallback=<${stopReason}> | unknown openai stop reason, using camelCase conversion as fallback`
      )
    }

    events.push({ type: 'modelMessageStopEvent', stopReason })
  }

  return events
}

/**
 * Closes the open text or inline tool block, flushes text deferred while the tool block was open,
 * then replays the buffered parallel tool calls.
 * Mutates `state` as a side effect.
 *
 * @internal
 */
export function closeChatContentBlocks(state: ChatStreamState): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []

  if (state.textContentBlockStarted || state.inlineToolIndex !== undefined) {
    events.push({ type: 'modelContentBlockStopEvent' })
    state.textContentBlockStarted = false
    state.inlineToolIndex = undefined
  }

  if (state.deferredText.length > 0) {
    events.push({ type: 'modelContentBlockStartEvent' })
    for (const text of state.deferredText) {
      events.push({ type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } })
    }
    events.push({ type: 'modelContentBlockStopEvent' })
    state.deferredText = []
  }

  // Blocks accumulate one at a time in streamAggregated, so buffered parallel
  // tool calls flush as sequential start/deltas/stop sequences.
  for (const [, toolCall] of state.toolCalls) {
    events.push({
      type: 'modelContentBlockStartEvent',
      start: { type: 'toolUseStart', name: toolCall.name, toolUseId: toolCall.toolUseId },
    })
    for (const input of toolCall.inputDeltas) {
      events.push({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input },
      })
    }
    events.push({ type: 'modelContentBlockStopEvent' })
  }
  state.toolCalls.clear()
  state.inlineToolBlocked = false

  return events
}

function snakeToCamel(str: string): string {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
}
