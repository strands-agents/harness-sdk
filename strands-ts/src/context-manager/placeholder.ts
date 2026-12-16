/**
 * Offload placeholders: the text block left where content was offloaded, and the wording of each marker it carries.
 */

import { OffloadedBlock, ToolResultBlock } from '../types/messages.js'
import type { ContentBlock, OffloadMethod } from '../types/messages.js'

/** A bare marker reads to the model as media that never arrived, so it doubts what it saw. */
const AFTER_RECEIVING = 'removed from context after it was received'

/** What a message-level marker stands for. */
export const REMOVED_MESSAGES = 'earlier messages'

/**
 * Marker standing before a kept request for the summary that follows it.
 *
 * @internal
 */
export const SUMMARY_FOLLOWS_NEXT_USER_MESSAGE =
  '[Summarized: earlier messages, the summary follows the next user message]'

/**
 * How many replaced references a placeholder carries. Compressing a run that already holds placeholders appends
 * theirs, so a long run accumulates one per compression; the oldest are kept, since their content is the most
 * compressed and the least recoverable from what is left in the window.
 */
const MAX_PRIOR_REFS = 20

/**
 * The block that stands in for offloaded content: the preview, the references of the placeholders it replaced, and
 * then the archive reference the original is retrievable under.
 *
 * Its own reference comes last so the text ends in `[ref: <id>]`, which is the form the retrieval tool tells the
 * model to read an id from.
 *
 * @param method - Offload method that replaced the content
 * @param preview - Text that stands in for the original
 * @param archiveRef - Reference the original is retrievable under, or undefined when it was not archived
 * @param tokens - Size of the content it stands for, when the token count measured it
 * @param priorRefs - References of the placeholders this one replaced, oldest first
 * @internal
 */
export function offloadPlaceholder(
  method: OffloadMethod,
  preview: string,
  archiveRef: string | undefined,
  tokens = 0,
  priorRefs: readonly string[] = []
): OffloadedBlock {
  // A prior reference equal to this placeholder's own says nothing extra: a tool result offloaded twice keeps being
  // referenced by its `toolUseId`.
  const kept = [...new Set(priorRefs)].filter((ref) => ref !== archiveRef).slice(0, MAX_PRIOR_REFS)
  const earlier = kept.length > 0 ? ` [earlier refs: ${kept.join(', ')}]` : ''
  const own = archiveRef === undefined ? '' : ` [ref: ${archiveRef}]`
  return new OffloadedBlock({
    text: `${preview}${earlier}${own}`,
    method,
    ...(archiveRef !== undefined && { ref: archiveRef }),
    ...(kept.length > 0 && { priorRefs: kept }),
    ...(tokens > 0 && { tokens }),
  })
}

/**
 * Whether a block is a placeholder the context manager left where it offloaded content.
 *
 * @internal
 */
export function isOffloaded(block: unknown): block is OffloadedBlock {
  return block instanceof OffloadedBlock
}

/**
 * The tokens the placeholders among `blocks` already stand for, including ones inside a tool result, so replacing a
 * placeholder reports the content behind it rather than its own few tokens.
 *
 * @internal
 */
export function carriedTokens(blocks: readonly ContentBlock[]): number {
  return blocks
    .flatMap((block): unknown[] => (block instanceof ToolResultBlock ? block.content : [block]))
    .reduce<number>((total, block) => total + (isOffloaded(block) ? (block.tokens ?? 0) : 0), 0)
}

/**
 * Every reference a placeholder reaches content under, oldest first: the ones it carried forward and then its own.
 *
 * @internal
 */
export function refsOf(placeholder: OffloadedBlock): string[] {
  return [...(placeholder.priorRefs ?? []), ...(placeholder.ref === undefined ? [] : [placeholder.ref])]
}

/**
 * The references the placeholders among `blocks` stand for, oldest first, including ones inside a tool result, so
 * replacing a placeholder keeps the content behind it addressable rather than reachable only through the entry the
 * replacement is written to.
 *
 * @internal
 */
export function carriedRefs(blocks: readonly ContentBlock[]): string[] {
  return blocks
    .flatMap((block): unknown[] => (block instanceof ToolResultBlock ? block.content : [block]))
    .filter(isOffloaded)
    .flatMap(refsOf)
}

/**
 * Marker for a dropped block, naming the media kind when it was media.
 *
 * @internal
 */
export function formatDropped(tokens: number, mediaKind?: string): string {
  return marker('Dropped', mediaKind, approxTokens(tokens), mediaKind && AFTER_RECEIVING)
}

/**
 * Marker for dropped messages of `tokens` in total.
 *
 * @internal
 */
export function formatDroppedMessages(tokens: number): string {
  return marker('Dropped', REMOVED_MESSAGES, approxTokens(tokens))
}

/**
 * Marker for a block replaced without a preview, naming the media kind when it was media.
 *
 * @internal
 */
export function formatOffloaded(tokens: number, mediaKind?: string): string {
  return marker('Offloaded', mediaKind, approxTokens(tokens), mediaKind && AFTER_RECEIVING)
}

/**
 * Marker for summarized content, followed by the summary when there is one.
 *
 * @param description - What was summarized, such as `'tool result'` or `'earlier messages'`
 * @param tokens - Size of the original
 * @param summary - The summary text
 * @internal
 */
export function formatSummarized(description: string, tokens: number, summary?: string): string {
  return withBody(marker('Summarized', description, approxTokens(tokens)), summary)
}

/**
 * Marker for `blockCount` blocks shortened to `preview`, followed by the preview.
 *
 * @internal
 */
export function formatTruncated(blockCount: number, tokens: number, preview: string): string {
  return withBody(marker('Truncated', countOf(blockCount, 'block'), approxTokens(tokens)), preview)
}

/**
 * Marker left where messages of `tokens` in total were removed from the context window.
 *
 * @internal
 */
export function formatElided(tokens: number): string {
  return `[... ${[`${REMOVED_MESSAGES} elided`, approxTokens(tokens)].filter(Boolean).join(', ')} ...]`
}

/** `[Label: detail, detail]`, leaving out empty details, or `[Label]` when none remain. */
function marker(label: string, ...details: (string | undefined)[]): string {
  const shown = details.filter(Boolean)
  return shown.length > 0 ? `[${label}: ${shown.join(', ')}]` : `[${label}]`
}

/** The size as `~2,525 tokens`, or empty when the token count could not measure it. */
function approxTokens(tokens: number): string {
  return tokens ? `~${tokens.toLocaleString('en-US')} tokens` : ''
}

function countOf(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`
}

function withBody(header: string, body: string | undefined): string {
  return body ? `${header}\n\n${body}` : header
}
