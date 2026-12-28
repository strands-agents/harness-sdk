/**
 * Retrieval tool for accessing archived (L1) content.
 *
 * Registered automatically when the ContextManager has storage configured.
 *
 * @internal
 */

import { z } from 'zod'
import { tool } from '../tools/tool-factory.js'
import { searchContent } from '../vended-plugins/context-offloader/search.js'
import { AudioBlock, DocumentBlock, ImageBlock, VideoBlock } from '../types/media.js'
import { CitationsBlock } from '../types/citations.js'
import {
  contentBlockFromData,
  JsonBlock,
  Message,
  TextBlock,
  ToolResultBlock,
  toolResultContentFromData,
} from '../types/messages.js'
import type {
  ContentBlock,
  ContentBlockData,
  MessageData,
  ToolResultContent,
  ToolResultContentData,
} from '../types/messages.js'
import type { JSONValue } from '../types/json.js'
import type { Tool } from '../tools/tool.js'
import { parseArchiveKey, type Archive } from './archive.js'
import { formatQueryHits, rankCandidates, type QueryCandidate } from './retrieval-query.js'
import type { AgentGraph } from './graph/agent-graph.js'
import { cardCandidates, cardContent, relatedCards } from './graph/retrieval.js'
import { flattenMessagesToContent } from './content-rendering.js'
import { isOffloaded } from './placeholder.js'

/** What an archive entry holds: one stored block, or the messages removed together. */
type ArchiveEntry = ToolResultContent | ContentBlock | Message[]

export const RETRIEVAL_TOOL_NAME = 'retrieve_context'

const DEFAULT_MAX_RESULT_TOKENS = 10_000
const CHARS_PER_TOKEN = 4
/** Refs the not-found error lists. */
const MAX_LISTED_REFS = 10
/** A message's `trackingId`, the id its archived text blocks are keyed under; a tool use id is not shaped like one. */
const TRACKING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const retrievalInputSchema = z.object({
  reference: z.string().optional().describe('The <id> from the "[ref: <id>]" at the end of the offload placeholder.'),
  query: z
    .string()
    .optional()
    .describe(
      'Words to search all offloaded content for, when you do not know the reference. Use instead of reference.'
    ),
  pattern: z.string().optional().describe('Regex or keyword to grep for. Returns matching lines with context.'),
  line_range: z
    .object({
      start: z.number().int().min(1).describe('First line to return (1-indexed).'),
      end: z.number().int().min(1).describe('Last line to return (1-indexed).'),
    })
    .optional()
    .describe('Return only this span of lines.'),
  context_lines: z.number().int().min(0).optional().describe('Lines of context around each match (default: 5).'),
})

/** With a context graph, `related` lists a Card's neighbors. Added only then, so a request without a graph is unchanged. */
const graphRetrievalInputSchema = retrievalInputSchema.extend({
  related: z
    .string()
    .optional()
    .describe('A card id ("t-3") or ref: list the cards linked to it, as titles and refs. Use instead of reference.'),
})

type RetrievalInput = z.infer<typeof graphRetrievalInputSchema>

/**
 * Creates the retrieval tool for the given archive.
 *
 * @param archive - The archive instance to retrieve from
 * @param maxResultTokens - Maximum tokens in the retrieval result
 * @param graph - The agent's context graph, when configured: adds Card refs, Cards in `query`, and `related`
 * @returns A Tool that can retrieve archived content
 *
 * @internal
 */
export function createRetrievalTool(archive: Archive, maxResultTokens?: number, graph?: AgentGraph): Tool {
  const maxChars = (maxResultTokens ?? DEFAULT_MAX_RESULT_TOKENS) * CHARS_PER_TOKEN

  const callback = async (input: RetrievalInput): Promise<JSONValue> => {
    if (input.related !== undefined && graph) {
      if (input.reference !== undefined || input.query !== undefined || input.pattern || input.line_range) {
        throw new Error('pass related on its own.')
      }
      return relatedCards(await graph.sync(), input.related.trim())
    }
    if (input.query !== undefined) {
      if (input.reference !== undefined || input.pattern !== undefined || input.line_range !== undefined) {
        throw new Error('pass query on its own, or a reference with optional pattern/line_range — not both.')
      }
      const query = input.query.trim()
      if (!query) throw new Error('query is empty. Pass the words to search for.')
      const candidates = await archiveCandidates(archive)
      if (graph) {
        const synced = await graph.sync()
        for (const candidate of candidates) {
          const card = synced.resolve(candidate.reference)
          if (card) candidate.label = `[card ${card.id}] ${card.title}`
        }
        candidates.push(...cardCandidates(synced, new Set(candidates.map((candidate) => candidate.reference))))
      }
      return formatQueryHits(rankCandidates(candidates, query), query)
    }
    if (input.reference === undefined) {
      throw new Error('pass a reference from a placeholder\'s "[ref: <id>]", or a query to search for one.')
    }
    let reference = input.reference.trim()
    let entries = await resolveReference(archive, reference)
    if (entries.length === 0 && graph) {
      const card = (await graph.sync()).resolve(reference)
      if (card?.toolUseId) {
        const archived = await resolveReference(archive, card.toolUseId)
        if (archived.length > 0) {
          reference = card.toolUseId
          entries = archived
        }
      }
      if (card && entries.length === 0) {
        const text = cardContent(graph.graph, card, maxChars)
        if (!input.pattern && !input.line_range) return text
        return searchEntries([new TextBlock(text)], input, maxChars)
      }
    }
    // Thrown, not returned: the tool factory gives a returned string success status, and a model that
    // reads "Error" under success retries and then invents the content. A missing reference is terminal
    // only once the id was passed as the placeholder lists it; content offloaded again never comes back.
    if (entries.length === 0) throw await notFoundError(reference, archive, graph)
    if (entries.some(isOffloaded)) {
      throw new Error(`original content for reference ${reference} is no longer available — do not retry.`)
    }
    if (entries.some((entry) => entry instanceof AudioBlock)) {
      throw new Error(`content for reference ${reference} is audio, which a tool result cannot carry`)
    }
    if (!input.pattern && !input.line_range) return fullContent(entries, maxChars)
    return searchEntries(entries, input, maxChars)
  }

  return tool({
    name: RETRIEVAL_TOOL_NAME,
    description:
      'Retrieve content that was offloaded from context.\n\n' +
      'When content is offloaded (truncated, dropped, or summarized), the original is ' +
      'persisted and the placeholder left in its place ends in "[ref: <id>]". Pass that ' +
      '<id> as the reference to access the original content.\n\n' +
      'Without a reference, pass query to search all offloaded content; each match names its reference.\n\n' +
      'Options:\n' +
      '  - pattern: regex/keyword to find matching lines with context\n' +
      '  - line_range: { start, end } to read a specific span\n' +
      '  - Without pattern/line_range: returns the full original content\n\n' +
      'Examples:\n' +
      '  { reference: "<id from a placeholder>", pattern: "error" }\n' +
      '  { reference: "<id from a placeholder>", line_range: { start: 10, end: 25 } }\n' +
      '  { reference: "<id from a placeholder>" }\n' +
      '  { query: "<words from the content you need>" }' +
      (graph
        ? '\n\nA "[card <id>]" line stands for part of the conversation shortened to fit. Pass the card id as ' +
          'reference to read it, or as related to list the cards linked to it: { related: "t-3" }'
        : ''),
    inputSchema: graph ? graphRetrievalInputSchema : retrievalInputSchema,
    callback,
  })
}

/**
 * The stored content itself. Tool result items, and removed messages rendered as role markers and their
 * content, are returned as blocks, so media reaches the model as media and only their text is cut to
 * `maxChars`; anything else is returned in its JSON form.
 */
function fullContent(entries: ArchiveEntry[], maxChars: number): JSONValue {
  const blocks = entries.flatMap((entry) => (Array.isArray(entry) ? flattenMessagesToContent(entry) : [entry]))
  if (blocks.every(isToolResultContent)) {
    const clipped = clipText(blocks, maxChars)
    return (clipped.length === 1 ? clipped[0]! : clipped) as unknown as JSONValue
  }
  const data = entries.length === 1 ? entryToData(entries[0]!) : entries.map(entryToData)
  const serialized = JSON.stringify(data)
  return serialized.length <= maxChars ? data : `${serialized.slice(0, maxChars)}\n\n[truncated]`
}

function isToolResultContent(entry: ArchiveEntry): entry is ToolResultContent {
  return (
    entry instanceof TextBlock ||
    entry instanceof JsonBlock ||
    entry instanceof ImageBlock ||
    entry instanceof VideoBlock ||
    entry instanceof DocumentBlock
  )
}

/**
 * Cuts the items' text to `maxChars` in total, in order: the item that exhausts the budget is cut and
 * marked, later textual items are left out, and media passes through untouched.
 */
function clipText(blocks: ToolResultContent[], maxChars: number): ToolResultContent[] {
  let budget = maxChars
  const kept: ToolResultContent[] = []
  for (const block of blocks) {
    const text = blockText(block)
    if (text === null) {
      kept.push(block)
    } else if (text.length <= budget) {
      budget -= text.length
      kept.push(block)
    } else if (budget > 0) {
      kept.push(new TextBlock(`${text.slice(0, budget)}\n\n[truncated]`))
      budget = 0
    }
  }
  return kept
}

/** The lines of the entries' text that match `pattern` or fall in `line_range`. */
function searchEntries(
  entries: ArchiveEntry[],
  input: RetrievalInput,
  maxChars: number
): ReturnType<typeof searchContent> {
  const text = joinText(entries.map(entryText))
  // Actionable rather than terminal: the content is there, the search arguments are what cannot apply.
  if (!text) throw new Error('cannot search non-text content. Omit pattern/line_range to retrieve full content.')
  return searchContent(
    text,
    { pattern: input.pattern, line_range: input.line_range, context_lines: input.context_lines ?? 5 },
    maxChars,
    // A removed span joins many messages, so its last line says nothing about the whole reference.
    !entries.some((entry) => Array.isArray(entry))
  )
}

function isTrackingId(id: string): boolean {
  return TRACKING_ID.test(id)
}

/** The error for a reference that resolves to nothing, naming refs that do resolve so the model need not guess. */
async function notFoundError(reference: string, archive: Archive, graph?: AgentGraph): Promise<Error> {
  const known = await knownRefs(archive, graph)
  if (known.length === 0) {
    return new Error(
      `reference not found: ${reference}. Pass only the <id> from the placeholder's "[ref: <id>]". ` +
        'If that is what you passed, the content is unavailable — do not retry.'
    )
  }
  return new Error(
    `reference not found: ${reference}. Pass an <id> from a placeholder's "[ref: <id>]", or use query. ` +
      `Refs that exist: ${known.join(', ')}.`
  )
}

/** Up to {@link MAX_LISTED_REFS} refs that resolve: Cards with their titles when there is a graph, archive refs otherwise. */
async function knownRefs(archive: Archive, graph?: AgentGraph): Promise<string[]> {
  if (graph) {
    const cards = (await graph.sync()).cards.filter((card) => card.kind === 'artifact')
    return cards.slice(0, MAX_LISTED_REFS).map((card) => `${card.id} (${card.title})`)
  }
  const ids = (await archive.list()).map((key) => parseArchiveKey(key)?.id ?? key)
  return [...new Set(ids.filter((id) => !isTrackingId(id)))].slice(0, MAX_LISTED_REFS)
}

/**
 * Every archived entry as a query candidate, one per reference: the entries of a tool result share its id, so they are
 * searched as one text, as `retrieve_context({ reference })` returns them.
 */
async function archiveCandidates(archive: Archive): Promise<QueryCandidate[]> {
  const ids = [...new Set((await archive.list()).map((key) => parseArchiveKey(key)?.id ?? key))]
  const candidates: QueryCandidate[] = []
  for (const id of ids) {
    const entries = await resolveReference(archive, id)
    if (entries.some(isOffloaded)) continue
    const text = joinText(entries.map(entryText))
    if (text) candidates.push({ reference: id, text, ...(isTrackingId(id) && { messageText: true }) })
  }
  return candidates
}

/**
 * The text archived under a reference, as the retrieval tool would read it.
 *
 * @param archive - The agent's archive
 * @param reference - A tool use id or other archive reference
 * @returns The stored text, or an empty string when nothing is stored under it
 * @internal
 */
export async function archivedText(archive: Archive, reference: string): Promise<string> {
  return joinText((await resolveReference(archive, reference)).map(entryText)) ?? ''
}

/**
 * Resolves a reference to its stored entries. An id (a tool result's `toolUseId`, or a `removed-`
 * reference) resolves to every entry keyed under it, in index order; otherwise the
 * reference is an exact key and resolves to that entry. Ids take precedence because a placeholder
 * references a tool result by id, and an id may itself end like a key (`tool_1`).
 */
async function resolveReference(archive: Archive, reference: string): Promise<ArchiveEntry[]> {
  const keys = await archive.keysOf(reference)
  if (keys.length > 0) return entriesFrom(await Promise.all(keys.map((key) => archive.retrieve(key))))

  const exact = await archive.retrieve(reference)
  return exact ? entriesFrom([exact]) : []
}

function entriesFrom(results: ReadonlyArray<{ data: unknown } | null>): ArchiveEntry[] {
  return results.flatMap((result) => {
    const entry = result && archiveEntryFromData(result.data)
    return entry ? [entry] : []
  })
}

/** Deserializes an archive entry with the same readers that load it from a session. */
function archiveEntryFromData(data: unknown): ArchiveEntry | null {
  if (Array.isArray(data)) return data.map((message) => Message.fromMessageData(message as MessageData))
  if (data === null || typeof data !== 'object') return null
  try {
    return toolResultContentFromData(data as ToolResultContentData)
  } catch {
    try {
      return contentBlockFromData(data as ContentBlockData)
    } catch {
      return null
    }
  }
}

function entryToData(entry: ArchiveEntry): JSONValue {
  const data = Array.isArray(entry) ? entry.map((message) => message.toJSON()) : entry.toJSON()
  return data as unknown as JSONValue
}

/** The searchable text of an entry: its text, JSON, and tool-result text, in order. */
function entryText(entry: ArchiveEntry): string | null {
  if (Array.isArray(entry)) return joinText(entry.flatMap((message) => message.content.map(blockText)))
  return blockText(entry)
}

function blockText(block: ContentBlock | ToolResultContent): string | null {
  if (block instanceof TextBlock) return block.text
  if (block instanceof JsonBlock) return JSON.stringify(block.json, null, 2)
  if (block instanceof ToolResultBlock) return joinText(block.content.map(blockText))
  if (block instanceof CitationsBlock) return joinText(block.content.map((cited) => cited.text ?? null))
  return null
}

function joinText(parts: ReadonlyArray<string | null>): string | null {
  const present = parts.filter((part): part is string => part !== null)
  return present.length > 0 ? present.join('\n') : null
}
