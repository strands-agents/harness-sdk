/**
 * Conversion utilities between Strands SDK content blocks and A2A protocol parts.
 *
 * Supports text, audio, images, videos, documents, and structured data. The part shapes of the
 * installed `@a2a-js/sdk` major stay behind {@link protocol}, so these functions are the same on
 * 0.3 and on 1.x. Call `loadProtocol()` before the first use.
 */

import type { ContentBlock } from '../types/messages.js'
import { TextBlock } from '../types/messages.js'
import type { ImageFormat, DocumentFormat, VideoFormat, AudioFormat } from '../mime.js'
import { toMimeType, toMediaFormat, toAudioMimeType, toAudioMediaFormat } from '../mime.js'
import { AudioBlock, ImageBlock, VideoBlock, DocumentBlock } from '../types/media.js'
import { InterruptResponseContent } from '../types/interrupt.js'
import type { JSONValue } from '../types/json.js'
import { logger } from '../logging/logger.js'
import { protocol } from './compat.js'
import type { FileSpec, PartView } from './compat.js'

/**
 * Key identifying a data part that carries a Strands interrupt response. The A2A payload mirrors
 * the `InterruptResponseContent` type verbatim, so the wire contract and the SDK type cannot drift.
 */
const INTERRUPT_RESPONSE_KEY = 'interruptResponse'

/**
 * Key under which an `input-required` status message advertises the interrupts awaiting an answer.
 * Each entry carries the `interruptId` that the matching interrupt response must echo back.
 *
 * @internal
 */
export const INTERRUPTS_KEY = 'interrupts'

/**
 * Builds a text part.
 *
 * @param text - The text the part carries
 * @returns An A2A text part
 * @internal
 */
export function textPart(text: string): unknown {
  return protocol().textPart(text)
}

/**
 * Builds a structured-data part.
 *
 * @param data - The JSON value the part carries
 * @returns An A2A data part
 * @internal
 */
export function dataPart(data: JSONValue): unknown {
  return protocol().dataPart(data)
}

/**
 * Joins the text of the text parts, ignoring every other part.
 *
 * @param parts - A2A parts
 * @returns The text parts' text, joined by newlines
 * @internal
 */
export function textFromParts(parts: readonly unknown[]): string {
  const { readPart } = protocol()
  return parts
    .flatMap((part) => {
      const view = readPart(part)
      return view?.type === 'text' ? [view.text] : []
    })
    .join('\n')
}

/**
 * Extracts Strands interrupt responses from inbound A2A message parts.
 *
 * A client resumes a task parked in `input-required` by sending a data part shaped like the
 * `InterruptResponseContent` type:
 *
 * ```json
 * { "data": { "interruptResponse": { "interruptId": "<id>", "response": <any> } } }
 * ```
 *
 * Only a data part with its own `interruptResponse` key counts as an interrupt response.
 *
 * @param parts - Array of A2A protocol parts from the inbound message
 * @returns The interrupt responses carried by `parts`, or undefined when none are present and the
 *   caller should fall back to generic content-block conversion
 * @throws A2AError when an interrupt response is malformed, carries a null response, repeats an
 *   interrupt id, or is accompanied by unrelated content in the same message
 * @internal
 */
export function extractInterruptResponses(parts: readonly unknown[]): InterruptResponseContent[] | undefined {
  const responses: InterruptResponseContent[] = []
  const seenIds = new Set<string>()
  let unrelatedParts = 0

  for (const part of parts) {
    const response = parseInterruptResponse(part)
    if (response === undefined) {
      unrelatedParts += 1
      continue
    }

    // Two answers for one interrupt are ambiguous.
    const { interruptId } = response.interruptResponse
    if (seenIds.has(interruptId)) {
      throw protocol().invalidParams(`Duplicate interrupt response for '${interruptId}'`)
    }

    seenIds.add(interruptId)
    responses.push(response)
  }

  if (responses.length === 0) {
    return undefined
  }

  // The agent resumes from interrupt responses alone and would silently drop any other content.
  if (unrelatedParts > 0) {
    throw protocol().invalidParams('A message carrying interrupt responses must not contain other content parts')
  }

  return responses
}

/**
 * Converts A2A protocol parts to Strands SDK content blocks.
 *
 * Handles text, file (audio/image/video/document), and structured data parts,
 * @param parts - Array of A2A protocol parts
 * @returns Array of Strands content blocks
 */
export function partsToContentBlocks(parts: readonly unknown[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  const { readPart } = protocol()

  for (const part of parts) {
    const view = readPart(part)
    if (view === undefined) continue
    try {
      switch (view.type) {
        case 'text':
          blocks.push(new TextBlock(view.text))
          break
        case 'file':
          blocks.push(_convertFilePart(view))
          break
        case 'data':
          blocks.push(new TextBlock(`[Structured Data]\n${JSON.stringify(view.data, null, 2)}`))
          break
      }
    } catch {
      logger.warn(`part_kind=<${view.type}> | failed to convert A2A part to content block`)
    }
  }

  return blocks
}

/**
 * Converts Strands SDK content blocks to A2A protocol parts.
 *
 * Supports text, audio, image, video, and document blocks. Media blocks
 * with byte sources are encoded as file parts carrying bytes; URL-based sources
 * become URI file parts. Unsupported block types are silently skipped.
 *
 * @param blocks - Array of Strands content blocks
 * @returns Array of A2A parts
 */
export function contentBlocksToParts(blocks: ContentBlock[]): unknown[] {
  const parts: unknown[] = []

  for (const block of blocks) {
    switch (block.type) {
      case 'textBlock':
        parts.push(textPart(block.text))
        break
      case 'imageBlock':
      case 'videoBlock': {
        const file = _mediaBlockToFile(block)
        if (file) parts.push(protocol().filePart(file))
        break
      }
      case 'audioBlock': {
        const file = _audioBlockToFile(block)
        if (file) parts.push(protocol().filePart(file))
        break
      }
      case 'documentBlock': {
        const part = _documentBlockToPart(block)
        if (part !== undefined) parts.push(part)
        break
      }
    }
  }

  return parts
}

/**
 * Reads one inbound A2A part as an interrupt response.
 *
 * @param part - A part of the inbound message
 * @returns The interrupt response the part carries, or undefined for any other part
 * @throws A2AError when the part carries a malformed interrupt response or a null response
 */
function parseInterruptResponse(part: unknown): InterruptResponseContent | undefined {
  const { readPart, invalidParams } = protocol()
  // `data` is unvalidated wire input and can arrive as null or a primitive.
  const view = readPart(part)
  const data: unknown = view?.type === 'data' ? view.data : undefined
  if (typeof data !== 'object' || data === null || !Object.hasOwn(data, INTERRUPT_RESPONSE_KEY)) {
    return undefined
  }

  const payload = (data as Record<string, unknown>)[INTERRUPT_RESPONSE_KEY]
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw invalidParams(`'${INTERRUPT_RESPONSE_KEY}' must be an object with 'interruptId' and 'response'`)
  }

  const { interruptId, response } = payload as { interruptId?: unknown; response?: unknown }
  if (typeof interruptId !== 'string' || interruptId.length === 0) {
    throw invalidParams("Interrupt response is missing a non-empty 'interruptId'")
  }

  // Null is refused for parity with the Python server, where a null response means "not answered yet".
  if (response === undefined || response === null) {
    throw invalidParams(`Interrupt response for '${interruptId}' must provide a non-null 'response'`)
  }

  return new InterruptResponseContent({ interruptId, response: response as JSONValue })
}

/**
 * Converts an A2A file part (bytes or a URI) to the appropriate Strands content block.
 *
 * @param file - The file view of a part
 * @returns ContentBlock for the file
 */
function _convertFilePart(file: Extract<PartView, { type: 'file' }>): ContentBlock {
  if (file.bytes !== undefined) {
    const decoded = file.bytes
    const fileType = _getFileType(file.mimeType)
    const format = _getFormat(file.mimeType, fileType)

    if (fileType === 'image') {
      return new ImageBlock({ format: format as ImageFormat, source: { bytes: decoded } })
    }

    if (fileType === 'video') {
      return new VideoBlock({ format: format as VideoFormat, source: { bytes: decoded } })
    }

    if (fileType === 'audio') {
      return new AudioBlock({ format: format as AudioFormat, source: { bytes: decoded } })
    }

    // Document or unknown — treat as document
    return new DocumentBlock({
      name: file.name ?? 'document',
      format: format as DocumentFormat,
      source: { bytes: decoded },
    })
  }

  const name = file.name ?? 'file'
  return new TextBlock(`[File: ${name} (${file.uri ?? ''})]`)
}

/**
 * Classifies a MIME type into a file category.
 *
 * @param mimeType - The MIME type string
 * @returns The file type category
 */
function _getFileType(mimeType: string | undefined): 'audio' | 'image' | 'video' | 'document' | 'unknown' {
  if (!mimeType) {
    return 'unknown'
  }

  const lower = _normalizeMimeType(mimeType)
  if (lower.startsWith('audio/')) {
    // AudioBlock only accepts known formats; unrecognized audio falls back to a document.
    if (toAudioMediaFormat(lower)) return 'audio'
    logger.warn(`mime_type=<${mimeType}> | unsupported audio MIME type, treating as document`)
    return 'unknown'
  }
  if (lower.startsWith('image/')) return 'image'
  if (lower.startsWith('video/')) return 'video'
  if (lower.startsWith('text/') || lower.startsWith('application/')) return 'document'
  return 'unknown'
}

/**
 * Resolves a MIME type to a Strands media format using the reverse MIME_TYPES lookup.
 * Falls back to the MIME subtype for unrecognized types.
 *
 * @param mimeType - The MIME type string
 * @param fileType - The classified file type
 * @returns The format string
 */
function _getFormat(mimeType: string | undefined, fileType: string): string {
  if (!mimeType) {
    return fileType === 'image' ? 'png' : fileType === 'video' ? 'mp4' : 'txt'
  }

  const lower = _normalizeMimeType(mimeType)

  // Use the reverse lookup (handles complex types like application/vnd.ms-excel → xls)
  const known = fileType === 'audio' ? toAudioMediaFormat(lower) : toMediaFormat(lower)
  if (known) {
    return known
  }

  // Fallback: extract subtype from MIME (e.g., image/tiff → tiff)
  if (lower.includes('/')) {
    return lower.split('/').pop()!
  }

  return 'txt'
}

/**
 * Strips MIME parameters (e.g. `; charset=utf-8`) and lowercases the type.
 *
 * @param mimeType - The raw MIME type string
 * @returns The bare, lowercased MIME type
 */
function _normalizeMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

/**
 * Describes an AudioBlock with a byte source as a file.
 *
 * @param block - The audio block
 * @returns The file, or undefined if the source type is unsupported
 */
function _audioBlockToFile(block: AudioBlock): FileSpec | undefined {
  if (block.source.type !== 'audioSourceBytes') {
    logger.warn(`source_type=<${block.source.type}> | unsupported audio source, skipping A2A conversion`)
    return undefined
  }

  return { bytes: block.source.bytes, mimeType: toAudioMimeType(block.format) }
}

/**
 * Describes an ImageBlock or VideoBlock as a file.
 *
 * @param block - The image or video block
 * @returns The file, or undefined if the source type is unsupported
 */
function _mediaBlockToFile(block: ImageBlock | VideoBlock): FileSpec | undefined {
  const mimeType = toMimeType(block.format)!

  if (block.source.type === 'imageSourceBytes' || block.source.type === 'videoSourceBytes') {
    return { bytes: block.source.bytes, mimeType }
  }

  if (block.source.type === 'imageSourceUrl') {
    return { uri: block.source.url, mimeType }
  }

  return undefined
}

/**
 * Converts a DocumentBlock to an A2A part: a file part for bytes, a text part for text.
 *
 * @param block - The document block
 * @returns The A2A part, or undefined if the source type is unsupported
 */
function _documentBlockToPart(block: DocumentBlock): unknown {
  const mimeType = toMimeType(block.format)!

  if (block.source.type === 'documentSourceBytes') {
    return protocol().filePart({ bytes: block.source.bytes, mimeType, name: block.name })
  }

  if (block.source.type === 'documentSourceText') {
    return textPart(block.source.text)
  }

  return undefined
}
