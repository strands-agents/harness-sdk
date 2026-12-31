/**
 * Trimming messages from the context window while keeping it valid for the model: removing them with
 * their tool pairs, leaving a placeholder for each removed run, and restoring user/assistant alternation.
 *
 * @internal
 */

import { logger } from '../logging/logger.js'
import { Message, ToolResultBlock, ToolUseBlock } from '../types/messages.js'
import type { ContentBlock, MessageMetadata, OffloadMethod, TextBlock } from '../types/messages.js'
import { carriedRefs, carriedTokens, offloadPlaceholder, SUMMARY_FOLLOWS_NEXT_USER_MESSAGE } from './placeholder.js'
import type { Archive } from './archive.js'
import type { Model } from '../models/model.js'

/**
 * The tokens a run stands for once it is removed: its current content plus what any marker it carries already stood
 * for, so re-removing a marker's carrier reports the whole size rather than the marker's own few tokens.
 *
 * @internal
 */
export async function removedTokens(run: Message[], model: Pick<Model, 'countTokens'>): Promise<number> {
  const carried = carriedTokens(run.flatMap((message) => message.content))
  return (await model.countTokens(run)) + carried
}

/**
 * A {@link removeMessages} placeholder reading `format(tokens)`, for the methods that always leave a marker.
 * Summarize writes its own, since a failed summary keeps the run.
 *
 * @internal
 */
export function placeholderFor(
  model: Pick<Model, 'countTokens'>,
  format: (tokens: number) => string
): (removed: Message[]) => Promise<{ text: string; tokens: number }> {
  return async (removed) => {
    const tokens = await removedTokens(removed, model)
    return { text: format(tokens), tokens }
  }
}

/**
 * Collects a message and its paired partner (if any) for safe removal.
 * If removing a message would orphan a tool-use/tool-result pair, includes the partner
 * so the pair is removed together. Never collects message 0 or the last message, which the
 * next model call responds to.
 */
export function collectRemovableWithPair(messages: Message[], index: number): Message[] {
  const message = messages[index]
  if (!message) return []
  if (index === 0 || index === messages.length - 1) return []

  const result: Message[] = [message]

  const hasToolResult = message.content.some((block) => block instanceof ToolResultBlock)
  if (hasToolResult) {
    const prev = messages[index - 1]
    if (prev && prev.content.some((block) => block instanceof ToolUseBlock)) {
      if (index - 1 > 0) result.push(prev)
      else return []
    }
  }

  const hasToolUse = message.content.some((block) => block instanceof ToolUseBlock)
  if (hasToolUse) {
    const next = messages[index + 1]
    if (next && next.content.some((block) => block instanceof ToolResultBlock)) {
      if (index + 1 < messages.length - 1) result.push(next)
      else return []
    }
  }

  return result
}

/**
 * The removable messages among `toRemove`, with their tool pairs, in conversation order.
 */
export function withPairs(messages: Message[], toRemove: Message[]): Message[] {
  const removable = new Set<Message>()
  for (const message of toRemove) {
    const index = messages.indexOf(message)
    if (index === -1) continue
    for (const partner of collectRemovableWithPair(messages, index)) removable.add(partner)
  }
  return messages.filter((message) => removable.has(message))
}

/**
 * Adds a marker as assistant content at the gap left by removed messages.
 *
 * The marker joins an assistant message beside the gap, before any trailing `toolUse` blocks, which
 * keeps that message's tracking id for archive refs; otherwise it becomes its own assistant message.
 * It never joins message 0, and the last message is never removed, so a new marker never ends the
 * history.
 */
export function insertMarker(messages: Message[], index: number, marker: TextBlock): void {
  index = Math.max(1, Math.min(index, messages.length))
  for (const neighbor of [index - 1, index]) {
    const carrier = messages[neighbor]
    if (neighbor > 0 && carrier?.role === 'assistant') {
      messages[neighbor] = carrier.with({ content: contentWithMarker(carrier.content, marker) })
      return
    }
  }
  messages.splice(index, 0, new Message({ role: 'assistant', content: [marker] }))
}

/**
 * The carrier's content with the marker added before any trailing `toolUse` blocks.
 *
 * Anthropic models with thinking enabled reject a request whose assistant message carries a text
 * block after a `toolUse` block, as assistant prefill.
 */
function contentWithMarker(content: ContentBlock[], marker: TextBlock): ContentBlock[] {
  let end = content.length
  while (end > 0 && content[end - 1] instanceof ToolUseBlock) end--
  return [...content.slice(0, end), marker, ...content.slice(end)]
}

/**
 * Merges consecutive same-role messages to restore the user/assistant alternation
 * that Anthropic/Bedrock APIs require. Called after message-level operations that
 * may leave gaps. Constructs new Message objects for merges to avoid mutating
 * objects that may be referenced elsewhere (session storage, event payloads).
 * A merge keeps the earlier message's tracking id and merges both messages' metadata, so it is pinned if either was.
 */
export function repairAlternation(messages: Message[]): void {
  let writeIndex = 0
  for (let readIndex = 0; readIndex < messages.length; readIndex++) {
    const current = messages[readIndex]!
    if (writeIndex > 0 && messages[writeIndex - 1]!.role === current.role) {
      const prev = messages[writeIndex - 1]!
      const metadata = mergeMetadata(prev.metadata, current.metadata)
      messages[writeIndex - 1] = prev.with({
        content: [...prev.content, ...current.content],
        ...(metadata && { metadata }),
      })
    } else {
      messages[writeIndex] = current
      writeIndex++
    }
  }
  messages.length = writeIndex
}

/** The later message's metadata fields win, and `custom` holds both messages' entries. */
function mergeMetadata(earlier?: MessageMetadata, later?: MessageMetadata): MessageMetadata | undefined {
  if (!earlier || !later) return later ?? earlier
  const custom = { ...earlier.custom, ...later.custom }
  return { ...earlier, ...later, ...(Object.keys(custom).length > 0 && { custom }) }
}

/**
 * Writes the placeholder for messages about to be removed with their tool pairs: its text, such as
 * `[Dropped: earlier messages, ~1,200 tokens]` or a summary, and the tokens it stands for. Returning null keeps
 * them, as summarize does when its model call fails. A run joined through a kept message includes it.
 */
type PlaceholderText = (removed: Message[]) => Promise<{ text: string; tokens: number } | null>

/**
 * Removes messages with their tool pairs and leaves one placeholder for each contiguous run of them, each archived
 * under its own reference. A run whose text is null is kept, and a failed archive write leaves the placeholder without
 * a reference. Callers restore alternation once they are done.
 *
 * A `keep` message between two runs joins them into one run, which keeps one stretch of the history together; `keep`
 * stays in the history at the run's start, with the placeholder after it.
 *
 * @returns Whether anything was removed
 * @internal
 */
export async function removeMessages(
  messages: Message[],
  toRemove: Message[],
  textFor: PlaceholderText,
  method: OffloadMethod,
  archive: Archive | undefined,
  keep?: Message
): Promise<boolean> {
  let acted = false
  const runs = joinedThrough(messages, splitIntoRuns(messages, withPairs(messages, toRemove)), keep)
  // Last run first, so removing a run leaves the earlier runs' positions unchanged.
  for (const run of runs.reverse()) {
    if (await removeRun(messages, run, textFor, method, archive, keep)) acted = true
  }
  return acted
}

/**
 * Replaces a contiguous run of messages with one placeholder.
 *
 * A `keep` message inside the run stays in the history at the run's start, since it is not part of what the
 * placeholder stands for. When a user message precedes the run, a marker pointing at the summary goes before `keep`,
 * so restoring alternation does not merge it into a user message that holds an earlier request.
 */
async function removeRun(
  messages: Message[],
  run: Message[],
  textFor: PlaceholderText,
  method: OffloadMethod,
  archive: Archive | undefined,
  keep: Message | undefined
): Promise<boolean> {
  const placeholder = await textFor(run)
  if (placeholder === null) return false

  const removed = run.filter((message) => message !== keep)
  const archiveRef = await archiveRemoved(archive, removed, method)
  let start = runStart(messages, run)
  if (start === undefined) return false
  // Archived before the splice and the marker inserted without an await between: a cancellation here would
  // otherwise leave the run neither in the history nor retrievable.
  messages.splice(start, run.length)
  if (removed.length < run.length) {
    messages.splice(start, 0, keep!)
    if (start > 0 && messages[start - 1]!.role === 'user') {
      insertMarker(messages, start, offloadPlaceholder(method, SUMMARY_FOLLOWS_NEXT_USER_MESSAGE, undefined))
      start += 1
    }
    start += 1
  }
  const priorRefs = carriedRefs(removed.flatMap((message) => message.content))
  insertMarker(messages, start, offloadPlaceholder(method, placeholder.text, archiveRef, placeholder.tokens, priorRefs))
  return true
}

/** `runs` with the two runs either side of `keep` joined into one through it. */
function joinedThrough(messages: Message[], runs: Message[][], keep: Message | undefined): Message[][] {
  if (keep === undefined) return runs
  const index = messages.indexOf(keep)
  if (index < 1 || index + 1 >= messages.length) return runs
  const [before, after] = [messages[index - 1], messages[index + 1]]
  const position = runs.findIndex((run, at) => run.at(-1) === before && runs[at + 1]?.[0] === after)
  if (position === -1) return runs
  return [...runs.slice(0, position), [...runs[position]!, keep, ...runs[position + 1]!], ...runs.slice(position + 2)]
}

/**
 * The index `run` starts at, or undefined once `messages` no longer holds it as a contiguous run.
 *
 * A pass awaits between selecting a run and removing it, so the run can be displaced or broken up before the
 * removal reaches it. Removing `run.length` messages from a stale start takes messages nobody selected, and those
 * are not in the archive entry the run was written to.
 */
function runStart(messages: Message[], run: Message[]): number | undefined {
  const start = messages.indexOf(run[0]!)
  if (start === -1 || !holdsRun(messages, start, run)) return undefined
  return start
}

/**
 * Whether `messages` still holds `run` as a contiguous run beginning at `start`, by identity.
 *
 * @internal
 */
export function holdsRun(messages: Message[], start: number, run: Message[]): boolean {
  return run.every((message, offset) => messages[start + offset] === message)
}

/**
 * The reference a run of removed messages is retrievable under, or undefined when there is no archive or the write
 * failed, which leaves the placeholder without a reference rather than keeping content the caller has accounted for.
 *
 * @internal
 */
export async function archiveRemoved(
  archive: Archive | undefined,
  removed: Message[],
  method: OffloadMethod
): Promise<string | undefined> {
  if (!archive || removed.length === 0) return undefined
  try {
    return await archive.storeRemoved(removed)
  } catch (error) {
    logger.warn(`method=<${method}>, error=<${error}> | failed to archive removed messages`)
    return undefined
  }
}

/** Splits `selected`, in conversation order, into runs of messages adjacent in `messages`. */
function splitIntoRuns(messages: Message[], selected: Message[]): Message[][] {
  const runs: Message[][] = []
  let previousIndex = -2
  for (const message of selected) {
    const index = messages.indexOf(message)
    if (index === previousIndex + 1) runs.at(-1)!.push(message)
    else runs.push([message])
    previousIndex = index
  }
  return runs
}
