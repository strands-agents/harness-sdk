/**
 * Shared media formatting helpers for OpenAI adapters.
 *
 * @internal
 */

import type { DocumentBlock, ImageBlock } from '../../types/media.js'
import { encodeBase64 } from '../../types/media.js'
import { DOCUMENT_FORMATS, toMimeType } from '../../mime.js'
import { logger } from '../../logging/logger.js'

/**
 * Logs a warning for each key in `params` that is managed by the provider and
 * would be overwritten at request time. Fires at config time so callers notice
 * before sending a request.
 */
export function warnManagedParams(params: Record<string, unknown> | undefined, managed: ReadonlySet<string>): void {
  if (!params) return
  for (const key of Object.keys(params)) {
    if (managed.has(key)) {
      logger.warn(
        `params_key=<${key}> | '${key}' is managed by the provider and will be ignored in params — use the dedicated config property instead`
      )
    }
  }
}

/**
 * Builds a `data:<mime>;base64,<payload>` URL for an image block.
 * Returns `undefined` for unsupported source types.
 */
export function formatImageDataUrl(imageBlock: ImageBlock): string | undefined {
  if (imageBlock.source.type === 'imageSourceBytes') {
    const base64 = encodeBase64(imageBlock.source.bytes)
    const mimeType = toMimeType(imageBlock.format) || `image/${imageBlock.format}`
    return `data:${mimeType};base64,${base64}`
  }
  if (imageBlock.source.type === 'imageSourceUrl') {
    return imageBlock.source.url
  }
  return undefined
}

// pptx is not a DocumentFormat, but Mantle accepts it and A2A file parts can carry it.
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([...DOCUMENT_FORMATS, 'pptx'])

/**
 * Returns the document's name, appending its format as the extension when the name has no document extension.
 * OpenAI-compatible endpoints such as Bedrock Mantle reject a `filename` that has no extension.
 * A name that already carries a document extension is kept as-is, even if it differs from `format`,
 * because the endpoint treats the file by that extension. A name with any extension is also kept when
 * `format` is not a known document format (such as an A2A MIME-subtype fallback like `x-python`).
 */
export function formatDocumentFilename(docBlock: DocumentBlock): string {
  const dot = docBlock.name.lastIndexOf('.')
  const ext = dot === -1 ? undefined : docBlock.name.slice(dot + 1).toLowerCase()
  if (ext && (DOCUMENT_EXTENSIONS.has(ext) || !DOCUMENT_EXTENSIONS.has(docBlock.format))) return docBlock.name
  return `${docBlock.name}.${docBlock.format}`
}
