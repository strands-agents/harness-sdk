/**
 * Adapters for converting between Strands SDK types and Gemini API format.
 *
 * @internal This module is not part of the public API.
 */

import {
  type Content,
  type GenerateContentResponse,
  type Part,
  FunctionResponse,
  FinishReason as GeminiFinishReason,
} from '@google/genai'
import type {
  Message,
  StopReason,
  ContentBlock,
  ReasoningBlock,
  ToolUseBlock,
  ToolResultBlock,
  ReasoningProviderData,
} from '../../types/messages.js'
import type { ModelStreamEvent } from '../streaming.js'
import type { GoogleStreamState } from './types.js'
import { encodeBase64, type ImageBlock, type DocumentBlock, type VideoBlock } from '../../types/media.js'
import { toMimeType } from '../../mime.js'
import { logger } from '../../logging/logger.js'
import { countSkipped, logSkippedBlocks, type SkippedBlocks } from '../skipped-blocks.js'

/**
 * Mapping of Gemini finish reasons to SDK stop reasons.
 * Only MAX_TOKENS needs explicit mapping; everything else defaults to endTurn.
 * Gemini has no tool use finish reason, so a function call (the hasToolCalls flag in
 * GoogleStreamState) turns endTurn into toolUse; a truncated turn keeps maxTokens.
 *
 * @internal
 */
export const FINISH_REASON_MAP: Partial<Record<GeminiFinishReason, StopReason>> = {
  [GeminiFinishReason.MAX_TOKENS]: 'maxTokens',
}

// =============================================================================
// Strands → Gemini
// =============================================================================

/**
 * Splits a user turn's parts into one content for the parts, or two when function responses sit alongside other parts.
 *
 * Vertex AI rejects a user turn whose function responses are followed by text, so the function responses go in a
 * turn of their own, right after the model's function calls, and the other parts follow in a second user turn.
 */
function splitFunctionResponses(parts: Part[], role: 'user' | 'model'): Content[] {
  const responses = parts.filter((part) => part.functionResponse)
  if (role !== 'user' || responses.length === 0 || responses.length === parts.length) {
    return [{ role, parts }]
  }
  const others = parts.filter((part) => !part.functionResponse)
  return [
    { role, parts: responses },
    { role, parts: others },
  ]
}

/**
 * Formats an array of messages for the Gemini API.
 *
 * @param messages - SDK messages to format
 * @returns Gemini-formatted contents array
 *
 * @internal
 */
export function formatMessages(messages: Message[]): Content[] {
  const contents: Content[] = []
  const skipped: SkippedBlocks = new Map()

  // Build toolUseId → name mapping for resolving tool result names
  const toolUseIdToName = new Map<string, string>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'toolUseBlock') {
        toolUseIdToName.set(block.toolUseId, block.name)
      }
    }
  }

  for (const message of messages) {
    const parts: Part[] = []

    for (const block of message.content) {
      parts.push(...formatContentBlock(block, toolUseIdToName, skipped))
    }

    if (parts.length > 0) {
      const role = message.role === 'assistant' ? 'model' : 'user'
      contents.push(...splitFunctionResponses(parts, role))
    }
  }

  logSkippedBlocks(logger, skipped)
  return contents
}

/**
 * Formats a content block to Gemini Parts.
 *
 * @param block - SDK content block
 * @returns Array of Gemini Parts
 *
 * @internal
 */
function formatContentBlock(block: ContentBlock, toolUseIdToName: Map<string, string>, skipped: SkippedBlocks): Part[] {
  switch (block.type) {
    case 'textBlock':
      return [{ text: block.text }]

    case 'imageBlock':
      return formatImageBlock(block, skipped)

    case 'reasoningBlock':
      return formatReasoningBlock(block)

    case 'documentBlock':
      return formatDocumentBlock(block, skipped)

    case 'videoBlock':
      return formatVideoBlock(block, skipped)

    case 'toolUseBlock':
      return formatToolUseBlock(block)

    case 'toolResultBlock':
      return formatToolResultBlock(block, toolUseIdToName, skipped)

    case 'cachePointBlock':
      countSkipped(skipped, 'block_type=<cachePointBlock> | cache points not supported by gemini, skipping')
      return []

    case 'guardContentBlock':
      countSkipped(skipped, 'block_type=<guardContentBlock> | guard content not supported by gemini, skipping')
      return []

    default:
      return []
  }
}

/**
 * Formats an image block to Gemini Parts.
 *
 * @param block - Image block to format
 * @returns Array of Gemini Parts
 *
 * @internal
 */
function formatImageBlock(block: ImageBlock, skipped: SkippedBlocks): Part[] {
  const mimeType = toMimeType(block.format) ?? `image/${block.format}`

  switch (block.source.type) {
    case 'imageSourceBytes':
      return [{ inlineData: { data: encodeBase64(block.source.bytes), mimeType } }]

    case 'imageSourceUrl':
      return [{ fileData: { fileUri: block.source.url, mimeType } }]

    case 'imageSourceS3Location':
      countSkipped(skipped, 'source_type=<imageSourceS3Location> | s3 sources not supported by gemini, skipping')
      return []

    default:
      return []
  }
}

/**
 * Formats a reasoning block to Gemini Parts.
 *
 * @param block - Reasoning block to format
 * @returns Array of Gemini Parts
 *
 * @internal
 */
function formatReasoningBlock(block: ReasoningBlock): Part[] {
  if (!block.text && !block.signature) {
    return []
  }

  const part: Part = {
    text: block.text ?? '',
    thought: true,
  }

  // Add thought signature if present
  if (block.signature) {
    part.thoughtSignature = block.signature
  }

  return [part]
}

/**
 * Formats a document block to Gemini Parts.
 *
 * @param block - Document block to format
 * @returns Array of Gemini Parts
 *
 * @internal
 */
function formatDocumentBlock(block: DocumentBlock, skipped: SkippedBlocks): Part[] {
  const mimeType = toMimeType(block.format) ?? `application/${block.format}`

  switch (block.source.type) {
    case 'documentSourceBytes':
      return [{ inlineData: { data: encodeBase64(block.source.bytes), mimeType } }]

    case 'documentSourceText':
      // Convert text to bytes - Gemini API doesn't accept text directly
      return [{ inlineData: { data: encodeBase64(new TextEncoder().encode(block.source.text)), mimeType } }]

    case 'documentSourceContentBlock':
      return block.source.content.map((contentBlock) => ({ text: contentBlock.text }))

    case 'documentSourceS3Location':
      countSkipped(skipped, 'source_type=<documentSourceS3Location> | s3 sources not supported by gemini, skipping')
      return []

    default:
      return []
  }
}

/**
 * Formats a video block to Gemini Parts.
 *
 * @param block - Video block to format
 * @returns Array of Gemini Parts
 *
 * @internal
 */
function formatVideoBlock(block: VideoBlock, skipped: SkippedBlocks): Part[] {
  const mimeType = toMimeType(block.format) ?? `video/${block.format}`

  switch (block.source.type) {
    case 'videoSourceBytes':
      return [{ inlineData: { data: encodeBase64(block.source.bytes), mimeType } }]

    case 'videoSourceS3Location':
      countSkipped(skipped, 'source_type=<videoSourceS3Location> | s3 sources not supported by gemini, skipping')
      return []

    default:
      return []
  }
}

/**
 * Formats a tool use block to a Gemini Part.
 *
 * @param block - Tool use block to format
 * @returns Array of Gemini Parts with functionCall
 *
 * @internal
 */
function formatToolUseBlock(block: ToolUseBlock): Part[] {
  return [
    {
      functionCall: {
        id: block.toolUseId,
        name: block.name,
        args: block.input as Record<string, unknown>,
      },
      ...(block.reasoningSignature && { thoughtSignature: block.reasoningSignature }),
    },
  ]
}

/**
 * Formats a tool result block to a Gemini Part.
 *
 * @param block - Tool result block to format
 * @param toolUseIdToName - Mapping from tool use IDs to tool names
 * @returns Array of Gemini Parts with functionResponse
 *
 * @internal
 */
function formatToolResultBlock(
  block: ToolResultBlock,
  toolUseIdToName: Map<string, string>,
  skipped: SkippedBlocks
): Part[] {
  const parts: Part[] = []
  const output: Array<{ text?: string; json?: unknown; $ref?: string }> = []

  // Gemini enforces unique displayNames within one function_response.parts. Disambiguate
  // collisions (e.g. two same-format images, or two documents sharing a name) by suffixing.
  const usedDisplayNames = new Set<string>()
  const uniqueDisplayName = (name: string): string => {
    if (!usedDisplayNames.has(name)) {
      usedDisplayNames.add(name)
      return name
    }
    const dot = name.lastIndexOf('.')
    const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
    let i = 1
    let candidate = `${base}-${i}${ext}`
    while (usedDisplayNames.has(candidate)) {
      candidate = `${base}-${++i}${ext}`
    }
    usedDisplayNames.add(candidate)
    return candidate
  }
  // Gemini replaces each { $ref: displayName } in the output with the part of that display name.
  // Docs: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/function-calling#mm-fr
  const addMedia = (data: string, mimeType: string, name: string): void => {
    const displayName = uniqueDisplayName(name)
    output.push({ $ref: displayName })
    parts.push({ inlineData: { data, mimeType, displayName } })
  }

  for (const c of block.content) {
    switch (c.type) {
      case 'textBlock':
        output.push({ text: c.text })
        break
      case 'jsonBlock':
        output.push({ json: c.json })
        break
      case 'imageBlock': {
        const mimeType = toMimeType(c.format) ?? `image/${c.format}`
        if (c.source.type === 'imageSourceBytes') {
          addMedia(encodeBase64(c.source.bytes), mimeType, `image.${c.format}`)
        } else {
          countSkipped(skipped, `source_type=<${c.source.type}> | only bytes sources supported in gemini tool results`)
        }
        break
      }
      case 'documentBlock': {
        const mimeType = toMimeType(c.format) ?? `application/${c.format}`
        const name = c.name || `document.${c.format}`
        if (c.source.type === 'documentSourceBytes') {
          addMedia(encodeBase64(c.source.bytes), mimeType, name)
        } else if (c.source.type === 'documentSourceText') {
          addMedia(encodeBase64(new TextEncoder().encode(c.source.text)), mimeType, name)
        } else {
          countSkipped(
            skipped,
            `source_type=<${c.source.type}> | only bytes/text sources supported in gemini tool results`
          )
        }
        break
      }
      case 'videoBlock':
        countSkipped(skipped, 'block_type=<videoBlock> | videos not supported in gemini tool results, skipping')
        break
    }
  }

  const functionResponse = new FunctionResponse()
  functionResponse.id = block.toolUseId
  functionResponse.name = toolUseIdToName.get(block.toolUseId) ?? block.toolUseId
  functionResponse.response = { output }
  if (parts.length > 0) {
    functionResponse.parts = parts
  }

  return [{ functionResponse }]
}

// =============================================================================
// Gemini → Strands
// =============================================================================

/**
 * Signature fields for a reasoning delta, bound to the vendor so any Gemini model takes it back.
 */
function signedReasoning(
  signature: string,
  streamState: GoogleStreamState
): { signature: string; providerData: ReasoningProviderData } {
  return { signature, providerData: { provider: 'google', modelId: streamState.modelId, data: {} } }
}

/**
 * Maps a Gemini response chunk to SDK streaming events.
 *
 * @param chunk - Gemini response chunk
 * @param streamState - Mutable state object tracking message and content block state
 * @returns Array of SDK streaming events
 *
 * @internal
 */
export function mapChunkToEvents(chunk: GenerateContentResponse, streamState: GoogleStreamState): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = []

  // Extract usage metadata if available
  if (chunk.usageMetadata) {
    const usageMetadata = chunk.usageMetadata
    const promptTokens = usageMetadata.promptTokenCount || 0
    const toolUsePromptTokens = usageMetadata.toolUsePromptTokenCount || 0
    const totalTokens = usageMetadata.totalTokenCount || 0
    const candidatesTokens = usageMetadata.candidatesTokenCount
    const thoughtsTokens = usageMetadata.thoughtsTokenCount || 0
    const inputTokens = promptTokens + toolUsePromptTokens

    streamState.inputTokens = inputTokens
    streamState.outputTokens =
      candidatesTokens === undefined ? Math.max(0, totalTokens - inputTokens) : candidatesTokens + thoughtsTokens
    streamState.totalTokens = totalTokens
    const cachedTokens = usageMetadata.cachedContentTokenCount
    if (typeof cachedTokens === 'number' && cachedTokens > 0) {
      streamState.cacheReadInputTokens = cachedTokens
    } else {
      delete streamState.cacheReadInputTokens
    }
  }

  const candidates = chunk.candidates
  if (!candidates || candidates.length === 0) {
    return events
  }

  const candidate = candidates[0]
  if (!candidate) {
    return events
  }

  // Handle message start
  if (!streamState.messageStarted) {
    streamState.messageStarted = true
    events.push({
      type: 'modelMessageStartEvent',
      role: 'assistant',
    })
  }

  // Process content parts
  const content = candidate.content
  if (content && content.parts) {
    for (const part of content.parts) {
      // Handle function call parts
      if (part.functionCall) {
        // Close any open text/reasoning blocks before tool use
        if (streamState.textContentBlockStarted) {
          events.push({ type: 'modelContentBlockStopEvent' })
          streamState.textContentBlockStarted = false
        }
        if (streamState.reasoningContentBlockStarted) {
          events.push({ type: 'modelContentBlockStopEvent' })
          streamState.reasoningContentBlockStarted = false
        }

        const toolUseId = part.functionCall.id || `tooluse_${globalThis.crypto.randomUUID()}`

        events.push({
          type: 'modelContentBlockStartEvent',
          start: {
            type: 'toolUseStart',
            name: part.functionCall.name!,
            toolUseId,
            ...(part.thoughtSignature && { reasoningSignature: part.thoughtSignature }),
          },
        })

        events.push({
          type: 'modelContentBlockDeltaEvent',
          delta: {
            type: 'toolUseInputDelta',
            input: JSON.stringify(part.functionCall.args ?? {}),
          },
        })

        events.push({ type: 'modelContentBlockStopEvent' })

        streamState.hasToolCalls = true
        continue
      }

      // Handle text and reasoning parts
      const isThought = part.thought === true
      if (part.text) {
        if (isThought) {
          // Handle reasoning content
          // Close text block if transitioning from text to reasoning
          if (streamState.textContentBlockStarted) {
            events.push({ type: 'modelContentBlockStopEvent' })
            streamState.textContentBlockStarted = false
          }

          if (!streamState.reasoningContentBlockStarted) {
            streamState.reasoningContentBlockStarted = true
            events.push({ type: 'modelContentBlockStartEvent' })
          }

          // Extract signature if present
          const signature = part.thoughtSignature

          events.push({
            type: 'modelContentBlockDeltaEvent',
            delta: {
              type: 'reasoningContentDelta',
              text: part.text,
              ...(signature !== undefined && signedReasoning(signature, streamState)),
            },
          })
        } else {
          // Handle regular text content
          // Close reasoning block if transitioning from reasoning to text
          if (streamState.reasoningContentBlockStarted) {
            events.push({ type: 'modelContentBlockStopEvent' })
            streamState.reasoningContentBlockStarted = false
          }

          if (!streamState.textContentBlockStarted) {
            streamState.textContentBlockStarted = true
            events.push({ type: 'modelContentBlockStartEvent' })
          }

          events.push({
            type: 'modelContentBlockDeltaEvent',
            delta: {
              type: 'textDelta',
              text: part.text,
            },
          })
        }
      }

      // A signature can ride on a non-thought text part or on a part with no text at all (Gemini
      // attaches it to a trailing empty part). Inside a text block it is held until the message
      // ends so the answer stays one block; otherwise it gets a reasoning block of its own.
      if (part.thoughtSignature && !(part.text && isThought)) {
        if (streamState.textContentBlockStarted) {
          streamState.deferredSignatures.push(part.thoughtSignature)
          continue
        }
        if (!streamState.reasoningContentBlockStarted) {
          streamState.reasoningContentBlockStarted = true
          events.push({ type: 'modelContentBlockStartEvent' })
        }
        events.push({
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'reasoningContentDelta', ...signedReasoning(part.thoughtSignature, streamState) },
        })
      }
    }
  }

  // Handle finish reason
  const finishReason = candidate.finishReason
  if (finishReason && finishReason !== GeminiFinishReason.FINISH_REASON_UNSPECIFIED) {
    // Close any open content blocks
    if (streamState.textContentBlockStarted) {
      events.push({ type: 'modelContentBlockStopEvent' })
      streamState.textContentBlockStarted = false
    }
    if (streamState.reasoningContentBlockStarted) {
      events.push({ type: 'modelContentBlockStopEvent' })
      streamState.reasoningContentBlockStarted = false
    }
    for (const signature of streamState.deferredSignatures) {
      events.push({ type: 'modelContentBlockStartEvent' })
      events.push({
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'reasoningContentDelta', ...signedReasoning(signature, streamState) },
      })
      events.push({ type: 'modelContentBlockStopEvent' })
    }
    streamState.deferredSignatures = []

    const mappedStopReason = FINISH_REASON_MAP[finishReason] || 'endTurn'
    const stopReason = streamState.hasToolCalls && mappedStopReason === 'endTurn' ? 'toolUse' : mappedStopReason

    events.push({
      type: 'modelMessageStopEvent',
      stopReason,
    })
  }

  return events
}
