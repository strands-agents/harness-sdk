/**
 * Retrieval tool for accessing archived (L1) content.
 *
 * Registered automatically when the ContextManager has storage configured.
 *
 * @internal
 */

import { z } from 'zod'
import { tool } from '../tools/tool-factory.js'
import { patternRegex, resolveScope, safeLabel, searchContent } from '../vended-plugins/context-offloader/search.js'
import { matchingSections, queryTokensOf, searchOrScan, tokenOverlapScore } from '../storage/search/keyword.js'
import type { MatchingSection, TextScorer } from '../storage/search/keyword.js'
import { logger } from '../logging/logger.js'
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
import type { Tool, ToolContext } from '../tools/tool.js'
import { parseArchiveKey, type Archive } from './archive.js'
import { flattenMessagesToContent } from './content-rendering.js'
import { isOffloaded } from './placeholder.js'

/** What an archive entry holds: one stored block, or the messages removed together. */
type ArchiveEntry = ToolResultContent | ContentBlock | Message[]

export const RETRIEVAL_TOOL_NAME = 'retrieve_context'

const DEFAULT_MAX_RESULT_TOKENS = 10_000
const CHARS_PER_TOKEN = 4

/**
 * Default budget for a result assembled by relevance rather than taken whole: any `query`, and a
 * `pattern` over the whole archive. Lower than the whole-result ceiling because accuracy over the
 * retrieval corpora stops improving here, and the header tells the model when raising `max_tokens`
 * would show it more.
 */
const DEFAULT_SEARCH_TOKENS = 2_400

/** Default lines of context kept on either side of a match, shared by `query` and `pattern`. */
const CONTEXT_LINES = 5

/** Bounds a query's cost, which scores a window of this many lines around every matching line. */
const MAX_QUERY_CONTEXT_LINES = 20

const retrievalInputSchema = z.object({
  reference: z
    .string()
    .optional()
    .describe(
      'The <id> from the "[ref: <id>]" at the end of the offload placeholder. Omit it with a query or a ' +
        'pattern to search all offloaded content at once.'
    ),
  query: z
    .string()
    .optional()
    .describe(
      'Question to answer from the content. Returns the sections most relevant to it, ranked. Pass a pattern ' +
        'too to keep only the ranked sections that also match it.'
    ),
  pattern: z
    .string()
    .optional()
    .describe(
      'Regex or keyword to grep for. Returns matching lines with context; passed with a query, narrows that ' +
        'query to the sections matching it.'
    ),
  line_range: z
    .object({
      start: z.number().int().min(1).describe('First line to return (1-indexed).'),
      end: z.number().int().min(1).describe('Last line to return (1-indexed).'),
    })
    .optional()
    .describe('Return only this span of lines. Needs a reference.'),
  context_lines: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      `Lines of context around each match (default: ${CONTEXT_LINES}; at most ${MAX_QUERY_CONTEXT_LINES} with query).`
    ),
  max_tokens: z
    .number()
    .int()
    .min(100)
    .optional()
    .describe(
      `Cap on the result size (default ${DEFAULT_SEARCH_TOKENS} for a query, or a pattern without a reference; ` +
        'otherwise the size limit). Raise it when the result says content was withheld; values above the size ' +
        'limit are capped at it.'
    ),
})

/**
 * Creates the retrieval tool for the given archive.
 *
 * @param archive - The archive instance to retrieve from
 * @param maxResultTokens - Maximum tokens in the retrieval result
 * @returns A Tool that can retrieve archived content
 *
 * @internal
 */
export function createRetrievalTool(archive: Archive, maxResultTokens?: number): Tool {
  const maxChars = (maxResultTokens ?? DEFAULT_MAX_RESULT_TOKENS) * CHARS_PER_TOKEN

  return tool({
    name: RETRIEVAL_TOOL_NAME,
    description:
      'Retrieve content that was offloaded from context.\n\n' +
      'When content is offloaded (truncated, dropped, or summarized), the original is ' +
      'persisted and the placeholder left in its place ends in "[ref: <id>]". Pass that ' +
      '<id> as the reference to access the original content.\n\n' +
      'Options:\n' +
      '  - query: a question, to get the sections that answer it. Prefer this when you do not ' +
      'already know a string that appears in the content.\n' +
      '  - pattern: regex/keyword to find matching lines with context\n' +
      '  - query and pattern together: the sections answering the query that also match the pattern\n' +
      '  - line_range: { start, end } to read a specific span\n' +
      '  - Without query/pattern/line_range: returns the full original content\n\n' +
      'Omit the reference to search every offloaded entry at once, with a query, a pattern, or both. The ' +
      'result names the references that matched, so you can then pass one to search it on its own.\n\n' +
      'Examples:\n' +
      '  { reference: "toolu_abc", query: "why did the checkout requests fail" }\n' +
      '  { reference: "toolu_abc", query: "why did checkout fail", pattern: "ECONNREFUSED" }\n' +
      '  { reference: "toolu_abc", pattern: "error" }\n' +
      '  { reference: "toolu_abc", line_range: { start: 10, end: 25 } }\n' +
      '  { reference: "toolu_abc" }\n' +
      '  { query: "which host ran out of database connections" }\n' +
      '  { pattern: "db-replica-\\\\d+" }',
    inputSchema: retrievalInputSchema,
    callback: (input, context) => retrieve(archive, input, maxChars, context),
  })
}

/**
 * Resolves the reference, then returns the slice of it the input asked for, within `maxChars`. An input
 * that names no reference searches the whole archive instead.
 */
async function retrieve(
  archive: Archive,
  input: z.infer<typeof retrievalInputSchema>,
  maxChars: number,
  context?: ToolContext
): Promise<JSONValue> {
  if (input.query && (input.context_lines ?? 0) > MAX_QUERY_CONTEXT_LINES) {
    throw new Error(
      `context_lines is at most ${MAX_QUERY_CONTEXT_LINES} with query. Use pattern or line_range for wider context.`
    )
  }

  const reference = input.reference?.trim()
  if (!reference) return searchArchive(archive, input, maxChars, inContextIds(context?.agent.messages ?? []))

  const entries = await resolveReference(archive, reference)
  rejectUnservableEntries(entries, reference)

  const fallback = input.query ? Math.min(DEFAULT_SEARCH_TOKENS * CHARS_PER_TOKEN, maxChars) : maxChars
  const budget = input.max_tokens ? Math.min(input.max_tokens * CHARS_PER_TOKEN, maxChars) : fallback
  if (!input.query && !input.pattern && !input.line_range) return fullContent(entries, budget)
  return searchEntries(entries, input, budget, budget >= maxChars)
}

/**
 * Rejects the entries a reference resolved to when none of them can be served at all.
 *
 * Thrown, not returned: the tool factory gives a returned string success status, and a model that reads
 * "Error" under success retries and then invents the content. Only content offloaded again is terminal;
 * a reference that resolves to nothing may be a misread id, which a search without one can recover.
 */
function rejectUnservableEntries(entries: ArchiveEntry[], reference: string): void {
  if (entries.length === 0) {
    throw new Error(
      `reference not found: ${reference}. Pass only the <id> from the placeholder's "[ref: <id>]". ` +
        'If that is what you passed, search without a reference to find the id holding the content.'
    )
  }
  if (entries.some(isOffloaded)) {
    throw new Error(`original content for reference ${reference} is no longer available — do not retry.`)
  }
  if (entries.some((entry) => entry instanceof AudioBlock)) {
    throw new Error(`content for reference ${reference} is audio, which a tool result cannot carry`)
  }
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

/** The lines of the entries' text that answer `query`, match `pattern`, or fall in `line_range`. */
function searchEntries(
  entries: ArchiveEntry[],
  input: z.infer<typeof retrievalInputSchema>,
  maxChars: number,
  atCeiling: boolean
): string {
  const text = joinText(entries.map(entryText))
  // Actionable rather than terminal: the content is there, the search arguments are what cannot apply.
  if (!text) throw new Error('cannot search non-text content. Omit query/pattern/line_range to retrieve full content.')
  if (input.query) {
    const contextLines = input.context_lines ?? CONTEXT_LINES
    return searchByQuery(text, input.query, input.pattern, input.line_range, contextLines, maxChars, atCeiling)
  }
  return searchContent(
    text,
    { pattern: input.pattern, line_range: input.line_range, context_lines: input.context_lines ?? CONTEXT_LINES },
    maxChars,
    // A removed span joins many messages, so its last line says nothing about the whole reference.
    !entries.some((entry) => Array.isArray(entry))
  )
}

/** A line window of the content. Bounds are 0-indexed and inclusive. */
interface LineWindow {
  start: number
  end: number
}

/**
 * Answers `query` with the content's best-ranked line windows, within `maxChars`.
 *
 * `maxChars` decides how many windows fit, and they are taken in rank order, so the budget drops the
 * least relevant rather than whatever happens to come last in the content.
 *
 * Throws rather than returns on a bad `line_range`, mirroring `searchContent`: the tool factory turns
 * a throw into an error-status result, so returning the message would report the failure as a success.
 */
function searchByQuery(
  text: string,
  query: string,
  pattern: string | undefined,
  lineRange: { start: number; end: number } | undefined,
  contextLines: number,
  maxChars: number,
  atCeiling: boolean
): string {
  const lines = text.split('\n')
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return 'Content is empty (0 lines).'

  const scope = resolveScope(lines.length, lineRange)
  const scopeLabel = lineRange ? ` in lines ${lineRange.start}-${scope.end + 1}` : ''
  const label = safeLabel(query)
  const filterLabel = pattern ? ` matching /${safeLabel(pattern)}/` : ''

  // Ranked before the pattern narrows it, so an empty result can say which of the two emptied it.
  const scoped = matchingSections(lines.slice(scope.start, scope.end + 1), queryScorer(query), contextLines)
  const ranked = scoped.map((section) => ({
    ...section,
    start: scope.start + section.start,
    end: scope.start + section.end,
  }))
  const kept = keepMatching(lines, ranked, pattern ? patternRegex(pattern) : undefined)
  if (kept.length === 0) return noQueryMatch(label, ranked.length > 0 ? pattern : undefined, scopeLabel)

  // The header's width depends on how many sections fit and fitting depends on the room left over. Sized
  // from its widest form at this call's own counts, which breaks that circle without holding back room
  // for a header this result cannot produce.
  const subject = `'${label}'${filterLabel}${scopeLabel}`
  const widest = queryHeader(kept.length, kept.length, subject, withheldNote(kept.length, atCeiling))
  const taken = fitWindows(lines, kept, maxChars - widest.length)

  // A single window wider than the whole budget is still returned, cut by render rather than dropped.
  const shown = taken.length > 0 ? taken : [kept[0]!]
  const note = withheldNote(kept.length - shown.length, atCeiling)
  const truncated = atCeiling ? 'output truncated at the size limit' : 'output truncated, raise max_tokens'
  return render(queryHeader(shown.length, kept.length, subject, note), formatWindows(lines, shown), maxChars, truncated)
}

/** The header of a query result within one reference, which is sized before the sections that fit are known. */
function queryHeader(shown: number, ranked: number, subject: string, note: string): string {
  return `[showing ${shown} of ${ranked} relevant section${ranked > 1 ? 's' : ''} for ${subject}${note}]`
}

/** What the header says about the sections the budget left out, and how to see them. */
function withheldNote(withheld: number, atCeiling: boolean): string {
  if (withheld <= 0) return ''
  const reason = atCeiling
    ? 'by the size limit — narrow the query or line_range'
    : 'by max_tokens — raise max_tokens to see them'
  return `, ${withheld} withheld ${reason}`
}

/**
 * Why a query found nothing, naming which of the two excluded everything so a too-narrow pattern does
 * not read as content that holds no answer. `pattern` is passed only when the query alone did match.
 */
function noQueryMatch(label: string, pattern: string | undefined, scopeLabel: string): string {
  if (!pattern) return `No relevant content found for query '${label}'${scopeLabel}.`
  return (
    `No content answering query '${label}' also matches /${safeLabel(pattern)}/${scopeLabel}. ` +
    'Drop the pattern to see what the query alone finds.'
  )
}

/**
 * The leading windows of `ranked` whose formatted lines fit in `room` characters. Sized incrementally with
 * an upper bound per line (widest gutter, one `---` per window), so fitting stays linear in the lines shown
 * instead of re-formatting every prefix of the ranking.
 */
function fitWindows(lines: string[], ranked: LineWindow[], room: number): LineWindow[] {
  const gutter = String(lines.length).length + 5
  const covered = new Uint8Array(lines.length)
  const taken: LineWindow[] = []
  let used = 0
  for (const window of ranked) {
    let added = 4
    for (let line = window.start; line <= window.end; line++) {
      if (!covered[line]) added += gutter + lines[line]!.length
    }
    if (used + added > room) break
    for (let line = window.start; line <= window.end; line++) covered[line] = 1
    used += added
    taken.push(window)
  }
  return taken
}

/** References listed at most by an archive-wide search; the header says how many matched in total. */
const MAX_SEARCH_REFERENCES = 5

/** Room held back per reference still to be listed, so a long first match cannot crowd the rest out. */
const REFERENCE_TITLE_ROOM = 80

/** A candidate of an archive-wide search: a reference id and every key its content is stored under. */
interface ArchiveReference {
  id: string
  keys: string[]
}

/** A reference an archive-wide search matched: its text, and the sections of it to show, best-first. */
interface ReferenceMatch {
  id: string
  lines: string[]
  sections: MatchingSection[]
}

/** The references an archive-wide search matched, capped at {@link MAX_SEARCH_REFERENCES}. */
interface ArchiveMatches {
  matches: ReferenceMatch[]
  /** How many references matched, when every candidate was read; the capped list does not say. */
  total?: number
  /** What was searched for, as the result echoes it back. */
  label: string
  /** How `matches` is ordered, named for the model deciding which reference to open. */
  order: string
  /** Why nothing matched, when "no content matches" would blame the wrong half of the input. */
  noMatch?: string
}

/**
 * The references the input matches, or an error naming what the input is missing.
 *
 * A `query` decides the path even when a `pattern` comes with it: the pattern narrows which of the query's
 * sections count, where grepping alone would rank references by how many lines match.
 */
function archiveMatches(
  archive: Archive,
  input: z.infer<typeof retrievalInputSchema>,
  contextLines: number,
  inContext: ReadonlySet<string>
): Promise<ArchiveMatches> {
  if (input.query) return queryMatches(archive, input.query, input.pattern, contextLines, inContext)
  if (input.pattern) return patternMatches(archive, input.pattern, contextLines, inContext)
  throw new Error('pass a reference, or a query or pattern to search all offloaded content.')
}

/**
 * Searches every offloaded entry, naming the references that match and showing each one's own best
 * sections within the input's budget.
 *
 * The reference ids are the point of the result: the model narrows to one and searches it on its own,
 * so each reference gets a small share of the budget rather than the first one taking it all. That is
 * also why the budget defaults low here even though `maxChars` would allow more.
 */
async function searchArchive(
  archive: Archive,
  input: z.infer<typeof retrievalInputSchema>,
  maxChars: number,
  inContext: ReadonlySet<string>
): Promise<string> {
  if (input.line_range) throw new Error('line_range needs a reference. Pass the reference of the content to read.')
  const contextLines = input.context_lines ?? CONTEXT_LINES
  const budget = Math.min((input.max_tokens ?? DEFAULT_SEARCH_TOKENS) * CHARS_PER_TOKEN, maxChars)

  const found = await archiveMatches(archive, input, contextLines, inContext)
  if (found.matches.length === 0) return found.noMatch ?? `No offloaded content matches ${found.label}.`

  const header = (shown: number): string =>
    `[references matching ${found.label}${moreNote(found.total, shown)}, ${found.order} — pass one as reference to search it alone]`

  // Room for a title line per reference still to come is held back here. `shown` never exceeds
  // MAX_SEARCH_REFERENCES, so header(0) is already as wide as the header can get.
  let room = budget - header(0).length - 2 - MAX_SEARCH_REFERENCES * REFERENCE_TITLE_ROOM
  let listed = found.matches.length
  const blocks: string[] = []
  for (const match of found.matches) {
    // An equal share of what is left per reference still to come, so a long first match cannot spend the
    // room the others need; whatever a share leaves unspent rolls on to the next.
    const taken = fitWindows(match.lines, match.sections, Math.floor(room / listed))
    const body = taken.length > 0 ? `\n${formatWindows(match.lines, taken)}` : ''
    room -= body.length
    listed--
    const sections = match.sections.length
    blocks.push(`[ref: ${match.id}] showing ${taken.length} of ${sections} section${sections === 1 ? '' : 's'}${body}`)
  }

  return render(
    header(blocks.length),
    blocks.join('\n\n'),
    budget,
    'output truncated, pass a reference to search one entry'
  )
}

/** How the header says the list is capped: a known total, or that the cap was reached with more possible. */
function moreNote(total: number | undefined, shown: number): string {
  if (total === undefined) return shown < MAX_SEARCH_REFERENCES ? '' : ` (top ${shown}, more may match)`
  return total > shown ? ` (top ${shown} of ${total})` : ''
}

/**
 * The references the storage's search strategy ranks highest for `query`, with the best sections of each.
 * A strategy ranks whole entries, so which lines to show is still decided by the local scan — and so is
 * whether `pattern` keeps the entry at all, since a regex cannot be pushed down to a strategy.
 *
 * A result's own `data` is not what gets scanned: a reference covers every key stored under its id, so one
 * matched key holds only part of it, and a strategy backed by an index need not return bytes at all.
 */
async function queryMatches(
  archive: Archive,
  query: string,
  pattern: string | undefined,
  contextLines: number,
  inContext: ReadonlySet<string>
): Promise<ArchiveMatches> {
  const score = queryScorer(query)
  const filter = pattern ? patternRegex(pattern) : undefined
  const label = `query '${safeLabel(query)}'${pattern ? ` matching /${safeLabel(pattern)}/` : ''}`
  const references = await archiveReferences(archive, inContext)
  const keys = (await searchOrScan(archive.searchStorage, query)).map((result) => result.key)

  const ranked = await collectMatches(archive, rankedReferences(keys, references), score, filter, contextLines, {
    limit: MAX_SEARCH_REFERENCES,
  })
  // The strategy's own order is the ranking, so the total is whatever it named minus what the budget cut.
  if (ranked.matches.length > 0) return { matches: ranked.matches, label, order: 'best first' }

  // A strategy that names nothing has not answered the question: it sees the archive's JSON framing rather
  // than the text in it (#6392), so the default keyword scan reads a line break as part of the word after
  // it, QMD requires every term, and a shared vector index takes its top-k before this archive's own
  // entries are picked out of it. The model reads "nothing matches" as settled, so the entries are scanned
  // here before that is claimed.
  const scanned = await collectMatches(archive, references, score, filter, contextLines, { rank: byBestSection })
  return {
    matches: scanned.matches,
    total: scanned.found,
    label,
    order: 'best first',
    // Reached only with no matches, where a scored section before the filter means the filter emptied it.
    ...(scanned.scored && pattern ? { noMatch: emptyIntersection(query, pattern) } : {}),
  }
}

/** Why an archive-wide query found nothing although the query alone matched: the pattern ruled it out. */
function emptyIntersection(query: string, pattern: string): string {
  return (
    `No offloaded content answering query '${safeLabel(query)}' also matches /${safeLabel(pattern)}/. ` +
    'Drop the pattern to see what the query alone finds.'
  )
}

/**
 * Every reference whose text matches `pattern`, the ones with the most matching passages first.
 *
 * This reads the whole archive: a regex cannot be pushed down to a search strategy, and narrowing the
 * candidates by a keyword search first would silently drop references the regex does match. On the
 * shipped backends it costs no more than a query, whose keyword fallback also reads every entry.
 */
async function patternMatches(
  archive: Archive,
  pattern: string,
  contextLines: number,
  inContext: ReadonlySet<string>
): Promise<ArchiveMatches> {
  const regex = patternRegex(pattern)
  const references = await archiveReferences(archive, inContext)
  // Per line rather than over the joined section: a section scores its matching lines, and a pattern that
  // backtracks is bounded by the longest line instead of by the whole section.
  const score: TextScorer = (text) => text.split('\n').filter((line) => regex.test(line)).length
  const found = await collectMatches(archive, references, score, undefined, contextLines, { rank: byMatchCount })

  return {
    matches: found.matches,
    total: found.found,
    label: `pattern /${safeLabel(pattern)}/`,
    order: 'most matches first',
  }
}

/** Ranks a reference by its best section, for a query whose scorer grades how well a passage answers it. */
function byBestSection(left: ReferenceMatch, right: ReferenceMatch): number {
  return right.sections[0]!.score - left.sections[0]!.score
}

/** Ranks a reference by how many passages matched, for a pattern whose score counts lines, not relevance. */
function byMatchCount(left: ReferenceMatch, right: ReferenceMatch): number {
  return right.sections.length - left.sections.length
}

/**
 * The `references` with something to show, at most {@link MAX_SEARCH_REFERENCES} of them.
 *
 * `rank` decides which survive: without one, the first `limit` matches in the order they came in, and
 * the references after them are never read; with one, the best by it, which costs reading every
 * reference. Either way only the survivors' text is held, so scanning a whole archive does not keep
 * every match in memory.
 */
async function collectMatches(
  archive: Archive,
  references: readonly ArchiveReference[],
  score: TextScorer,
  filter: RegExp | undefined,
  contextLines: number,
  options: { limit?: number; rank?: (left: ReferenceMatch, right: ReferenceMatch) => number }
): Promise<{ matches: ReferenceMatch[]; found: number; scored: boolean }> {
  const matches: ReferenceMatch[] = []
  let found = 0
  let scored = false
  for (const reference of references) {
    if (matches.length === options.limit) break
    const sections = await referenceSections(archive, reference, score, filter, contextLines)
    if (!sections) continue
    scored ||= sections.scored
    if (sections.kept.length === 0) continue
    found++
    // Trimmed as it goes rather than at the end, so the text of every match is never held at once.
    // The sort is stable, so equally ranked references stay in the order they came in.
    matches.push({ id: reference.id, lines: sections.lines, sections: sections.kept })
    if (options.rank) matches.sort(options.rank)
    if (matches.length > MAX_SEARCH_REFERENCES) matches.pop()
  }
  return { matches, found, scored }
}

/**
 * The reference's sections that `score` ranks and `filter` keeps, or null when it holds no text at all.
 *
 * `scored` tells a reference the filter emptied from one that never matched, so the caller can say which
 * of the two left it with nothing.
 */
async function referenceSections(
  archive: Archive,
  reference: ArchiveReference,
  score: TextScorer,
  filter: RegExp | undefined,
  contextLines: number
): Promise<{ lines: string[]; kept: MatchingSection[]; scored: boolean } | null> {
  const lines = await referenceLines(archive, reference)
  if (!lines) return null
  const sections = matchingSections(lines, score, contextLines)
  return { lines, kept: keepMatching(lines, sections, filter), scored: sections.length > 0 }
}

/** Scores a passage by how much of `query`'s vocabulary it holds. */
function queryScorer(query: string): TextScorer {
  const queryTokens = queryTokensOf(query)
  return (text) => tokenOverlapScore(queryTokens, text)
}

/**
 * The windows `filter` matches, or all of them when there is no filter.
 *
 * `filter` is applied to the whole window rather than the matching line, because the term a caller greps
 * for and the words that answer their question are rarely on the same line — a log puts the error code on
 * one and the cause on the next.
 */
function keepMatching<Window extends LineWindow>(lines: string[], windows: Window[], filter?: RegExp): Window[] {
  if (!filter) return windows
  return windows.filter((window) => lines.slice(window.start, window.end + 1).some((line) => filter.test(line)))
}

/**
 * Every reference the archive holds, with the keys each is stored under, leaving out the ids
 * `inContext` names.
 *
 * Listed once per search rather than per reference: a reference's keys are a group of this one listing,
 * and asking for each group on its own costs a listing per reference — which on a storage that walks a
 * directory tree to answer one is quadratic in the size of the archive.
 */
async function archiveReferences(archive: Archive, inContext: ReadonlySet<string>): Promise<ArchiveReference[]> {
  const indexed = new Map<string, Array<{ key: string; index: number }>>()
  for (const key of await archive.list()) {
    const parsed = parseArchiveKey(key)
    if (!parsed || inContext.has(parsed.id)) continue
    const group = indexed.get(parsed.id) ?? []
    group.push({ key, index: parsed.index })
    indexed.set(parsed.id, group)
  }
  return [...indexed].map(([id, group]) => ({
    id,
    // In index order, which a listing is not: sorted lexicographically it puts `_10` before `_2`.
    keys: group.sort((left, right) => left.index - right.index).map(({ key }) => key),
  }))
}

/**
 * The references the ranked `keys` name, best first. One key names only part of a reference, so the
 * first key of each is what places it; a key the archive no longer holds names nothing.
 */
function rankedReferences(keys: readonly string[], references: readonly ArchiveReference[]): ArchiveReference[] {
  const byId = new Map(references.map((reference) => [reference.id, reference]))
  const ranked: ArchiveReference[] = []
  for (const key of keys) {
    const parsed = parseArchiveKey(key)
    const reference = parsed ? byId.get(parsed.id) : undefined
    if (!reference) continue
    // Dropped once placed, so the rest of its keys do not name it again.
    byId.delete(reference.id)
    ranked.push(reference)
  }
  return ranked
}

/**
 * The reference ids whose content is still in the context window, which an archive-wide search leaves
 * out: every message is archived as it arrives, not only what was offloaded, so searching the archive
 * would otherwise rank the conversation the model is already reading against the content it cannot.
 *
 * An id covers every block stored under it, so one offloaded block keeps the whole id searchable — that
 * block is exactly what the model has no other way to read back.
 */
function inContextIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block instanceof ToolResultBlock && !block.content.some(isOffloaded)) ids.add(block.toolUseId)
    }
    if (!message.content.some(isOffloaded)) ids.add(message.trackingId)
  }
  return ids
}

/** The text the reference's keys hold, split into lines, or null when they hold none to search. */
async function referenceLines(archive: Archive, reference: ArchiveReference): Promise<string[] | null> {
  try {
    const entries = entriesFrom(await Promise.all(reference.keys.map((key) => archive.retrieve(key))))
    const text = entries.some(isOffloaded) ? null : joinText(entries.map(entryText))
    return text ? text.split('\n') : null
  } catch (error) {
    // An entry the archive did not frame — a stray key written under its prefix — cannot be read back as a
    // block, and one of those must not fail a search over every other reference.
    logger.debug(`reference=<${reference.id}>, error=<${error}> | skipping unreadable archive entry`)
    return null
  }
}

/**
 * Formats the lines the windows cover with 1-indexed line numbers, `---` between non-contiguous
 * windows, and the same leading gutter the pattern path uses for an unmarked line.
 */
function formatWindows(lines: string[], windows: LineWindow[]): string {
  const covered = new Set<number>()
  for (const window of windows) {
    for (let line = window.start; line <= window.end; line++) covered.add(line)
  }
  const indices = [...covered].sort((left, right) => left - right)
  if (indices.length === 0) return ''

  const padWidth = String(indices[indices.length - 1]! + 1).length
  const output: string[] = []
  for (const [position, index] of indices.entries()) {
    if (position > 0 && index > indices[position - 1]! + 1) output.push('---')
    output.push(`  ${String(index + 1).padStart(padWidth)}| ${lines[index]}`)
  }
  return output.join('\n')
}

/**
 * Formats a header and a body cut to the last newline that keeps the whole result within `maxChars`,
 * appending a truncation message when the body did not fit.
 */
function render(header: string, body: string, maxChars: number, message: string): string {
  const room = Math.max(0, maxChars - header.length - 2)
  if (body.length <= room) return `${header}\n\n${body}`

  // The message is appended after the cut, so it has to come out of the body's share of the budget.
  const limit = Math.max(0, room - message.length - 4)
  const cut = body.lastIndexOf('\n', limit)

  return `${header}\n\n${body.slice(0, cut > 0 ? cut : limit)}\n\n[${message}]`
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
