/**
 * Truncate reduction method.
 *
 * Replaces content with a preview (head, tail, or head-tail).
 */

import { JsonBlock, TextBlock, ToolResultBlock } from '../../types/messages.js'
import type { ToolResultContent } from '../../types/messages.js'
import { formatTruncated, isOffloaded } from '../placeholder.js'
import { splitLargeStrings } from '../split.js'

const DEFAULT_PREVIEW_TOKENS = 1000
const CHARS_PER_TOKEN = 4

/**
 * Strings at least this long are archived as their own raw-text entry; shorter ones fit in a default preview anyway.
 * The preview splits at the same constant so every field ref it shows exists in the archive.
 *
 * @internal
 */
export const SPLIT_THRESHOLD_CHARS = DEFAULT_PREVIEW_TOKENS * CHARS_PER_TOKEN

/**
 * Configuration for the truncate method.
 */
export interface TruncateConfig {
  /**
   * Number of tokens to keep as preview text. Defaults to 1,000. Content that already fits is left unchanged. For
   * `Offload.truncate('*')`, the budget of whole messages kept at the head and tail; the rest are replaced by one
   * `[... earlier messages elided, ~N tokens ...]` marker.
   */
  previewTokens?: number

  /**
   * Which portion of the text to keep as preview. Defaults to 'headTail'. For `Offload.truncate('*')`, `'head'` keeps only the oldest messages and `'tail'` only the newest.
   */
  preview?: 'head' | 'tail' | 'headTail'
}

/**
 * Share of the preview budget kept from the head; the rest is kept from the tail.
 *
 * @internal
 */
export const PREVIEW_HEAD_SHARE = { head: 1, tail: 0, headTail: 0.6 } as const

/**
 * Resolves the preview token budget, defaulting to 1,000.
 *
 * @param config - Truncate configuration
 * @returns The preview token budget
 * @internal
 */
export function resolvePreviewTokens(config?: TruncateConfig): number {
  return typeof config?.previewTokens === 'number' && Number.isFinite(config.previewTokens)
    ? Math.max(0, config.previewTokens)
    : DEFAULT_PREVIEW_TOKENS
}

/**
 * Builds a preview of the given text (head, tail, or head-tail depending on config).
 *
 * @returns The preview string with truncation metadata header, or the original text if already within budget.
 */
export function buildPreview(fullText: string, blockCount: number, config?: TruncateConfig): string {
  const previewChars = resolvePreviewTokens(config) * CHARS_PER_TOKEN
  const previewMode = config?.preview ?? 'headTail'
  const totalChars = fullText.length

  if (totalChars <= previewChars) {
    return fullText
  }

  const headShare = PREVIEW_HEAD_SHARE[previewMode]
  const headChars = Math.floor(previewChars * headShare)
  const tailChars = previewChars - headChars
  const head = fullText.slice(0, headChars)
  const tail = tailChars > 0 ? fullText.slice(-tailChars) : ''
  const elided = totalChars - headChars - tailChars
  const marker = `[... ${elided.toLocaleString('en-US')} chars elided ...]`
  const preview = [head, marker, tail].filter(Boolean).join('\n\n')

  const result = formatTruncated(blockCount, Math.ceil(totalChars / CHARS_PER_TOKEN), preview)

  if (result.length >= totalChars) {
    return fullText
  }

  return result
}

/**
 * A tool result split by {@link truncateToolResultBlock}.
 *
 * @internal
 */
export interface TruncatedToolResult {
  /** Preview of the result's text and JSON items. */
  preview: string
  /** Items kept as they are: media, whose payload can't be previewed as text, and placeholders. */
  kept: ToolResultContent[]
}

/**
 * Splits a tool result into a preview of its text and JSON items and the items kept as they are.
 * With `split`, large strings are previewed after the items, under the field refs the archive stores them at, and
 * those refs are listed at the end so they survive head/tail elision.
 *
 * @returns The split result, or `null` when nothing would be truncated.
 */
export function truncateToolResultBlock(
  block: ToolResultBlock,
  config?: TruncateConfig,
  split = false
): TruncatedToolResult | null {
  const textual: string[] = []
  const bodies: string[] = []
  const fieldRefs: string[] = []
  const kept: ToolResultContent[] = []

  for (const [index, item] of block.content.entries()) {
    let content = item
    if (split && !isOffloaded(content)) {
      const { parent, fields } = splitLargeStrings(content, `${block.toolUseId}_${index}`, SPLIT_THRESHOLD_CHARS)
      content = parent
      for (const [ref, text] of Object.entries(fields)) {
        fieldRefs.push(ref)
        bodies.push(`[${ref}]\n${text}`)
      }
    }
    if (content instanceof TextBlock && !isOffloaded(content)) {
      textual.push(content.text)
    } else if (content instanceof JsonBlock) {
      textual.push(JSON.stringify(content.toJSON()))
    } else {
      kept.push(content)
    }
  }

  if (textual.length === 0) {
    return null
  }

  const fullText = [...textual, ...bodies].join('\n')
  const preview = buildPreview(fullText, textual.length, config)
  if (preview === fullText) return null

  return { preview: fieldRefs.length > 0 ? `${preview}\n\n[refs: ${fieldRefs.join(', ')}]` : preview, kept }
}

/**
 * Creates a replacement TextBlock containing the truncated preview.
 * Returns the original block unchanged if preview would not reduce size.
 */
export function truncateTextBlock(block: TextBlock, config?: TruncateConfig): TextBlock {
  const preview = buildPreview(block.text, 1, config)
  if (preview === block.text) {
    return block
  }
  return new TextBlock(preview)
}
