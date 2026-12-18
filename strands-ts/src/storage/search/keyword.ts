import { logger } from '../../logging/logger.js'
import type { Storage, StorageSearchResult } from '../storage.js'
import type { SearchStrategy } from './types.js'

/** Split text into a set of lowercased word tokens for keyword matching. */
export function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter(Boolean)
  )
}

const SIBILANT_PLURALS = ['sses', 'shes', 'tches', 'rches', 'nches', 'xes', 'zes']

/**
 * Reduce a lowercased ASCII word to a light inflectional stem, so common English word forms (plurals,
 * third-person singular, `-ed`, `-ing`) match. Non-ASCII tokens, identifiers containing digits or
 * underscores, and short words are returned unchanged.
 */
export function stem(token: string): string {
  if (token.length < 4 || !/^[a-z]+$/i.test(token)) return token

  for (const suffix of ['ies', 'ied']) {
    if (token.endsWith(suffix) && token.length - 3 >= 2) return `${token.slice(0, -3)}y`
  }
  if (token.length >= 5 && SIBILANT_PLURALS.some((suffix) => token.endsWith(suffix))) return token.slice(0, -2)
  if (token.endsWith('s') && !['ss', 'us', 'is', 'as'].some((suffix) => token.endsWith(suffix))) {
    return token.slice(0, -1)
  }

  const ingBase = token.slice(0, -3)
  if (token.endsWith('ing') && ingBase.length >= 3 && hasVowel(ingBase)) return dedupTrailingConsonant(ingBase)

  const edBase = token.slice(0, -2)
  if (token.endsWith('ed') && edBase.length >= 3 && !edBase.endsWith('e') && hasVowel(edBase)) {
    return dedupTrailingConsonant(edBase)
  }
  return token
}

function hasVowel(text: string): boolean {
  return /[aeiouy]/.test(text)
}

function dedupTrailingConsonant(text: string): string {
  const last = text.at(-1)!
  return text.length >= 4 && last === text.at(-2) && 'bdgmnprt'.includes(last) ? text.slice(0, -1) : text
}

/** Lexical relevance score: distinct stemmed query tokens that appear in the content. Returns 0 when there is no overlap. */
export function tokenOverlapScore(queryTokens: Set<string>, content: string): number {
  return stemmedOverlapScore(new Set([...queryTokens].map(stem)), content)
}

function stemmedOverlapScore(stemmedQuery: Set<string>, content: string): number {
  let score = 0
  for (const token of new Set([...tokenize(content)].map(stem))) {
    if (stemmedQuery.has(token)) score++
  }
  return score
}

export const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'shall',
  'can',
  'need',
  'dare',
  'ought',
  'used',
  'to',
  'of',
  'in',
  'for',
  'on',
  'with',
  'at',
  'by',
  'from',
  'as',
  'into',
  'through',
  'during',
  'before',
  'after',
  'above',
  'below',
  'between',
  'out',
  'off',
  'over',
  'under',
  'again',
  'further',
  'then',
  'once',
  'and',
  'but',
  'or',
  'nor',
  'not',
  'so',
  'yet',
  'both',
  'either',
  'neither',
  'each',
  'every',
  'all',
  'any',
  'few',
  'more',
  'most',
  'other',
  'some',
  'such',
  'no',
  'only',
  'own',
  'same',
  'than',
  'too',
  'very',
  'just',
  'because',
  'about',
  'up',
  'its',
  'it',
  'he',
  'she',
  'they',
  'we',
  'you',
  'i',
  'me',
  'him',
  'her',
  'us',
  'them',
  'my',
  'your',
  'his',
  'our',
  'their',
  'this',
  'that',
  'these',
  'those',
  'what',
  'which',
  'who',
  'whom',
  'when',
  'where',
  'why',
  'how',
  'if',
  'while',
  'although',
  'though',
  'unless',
  'until',
  'since',
])

/** Entries read concurrently per batch during a keyword scan, to avoid throttling remote backends such as S3. */
const READ_BATCH_SIZE = 8

/**
 * The query tokens of `query`: lowercased, with stop words dropped so they cannot match on their own.
 *
 * @internal
 */
export function queryTokensOf(query: string): Set<string> {
  return new Set([...tokenize(query)].filter((token) => !STOP_WORDS.has(token)))
}

/** Strip a key's file extension so it is not scored as a word (e.g. `md` on every `.md` entry). */
function stripExtension(key: string): string {
  return key.replace(/(?<=[^/])\.[^./]*$/, '')
}

/**
 * Keyword search strategy using token-overlap scoring.
 *
 * Tokenizes the query and each stored entry (key without its file extension + content),
 * then scores by the number of distinct query tokens that appear, comparing light English stems
 * so `models` matches `model`. Stop words in the query (`the`, `is`, `what`, ...) are ignored. Works on any storage backend with `list()` and
 * `read()` — no index or embedding model required. Entries are read in small concurrent
 * batches. Each result includes the bytes read during the scan, so callers do not need to
 * read hits again. Entries whose `read()` throws are skipped and logged at debug level.
 *
 * This is the default search strategy for all shipped storage backends.
 *
 * @example
 * ```typescript
 * import { KeywordSearchStrategy } from '@strands-agents/sdk/storage/search'
 *
 * const results = await KeywordSearchStrategy.search(storage, 'dark mode toggle')
 * ```
 */
export const KeywordSearchStrategy: SearchStrategy = {
  async search(storage: Storage, query: string): Promise<StorageSearchResult[]> {
    const queryTokens = new Set([...queryTokensOf(query)].map(stem))
    if (queryTokens.size === 0) return []

    const allKeys = await storage.list('')
    const decoder = new TextDecoder()
    const scored: StorageSearchResult[] = []
    for (let offset = 0; offset < allKeys.length; offset += READ_BATCH_SIZE) {
      const keys = allKeys.slice(offset, offset + READ_BATCH_SIZE)
      const batch = await Promise.all(keys.map((key) => readOrSkip(storage, key)))
      keys.forEach((key, index) => {
        const bytes = batch[index]
        if (!bytes) return
        const score = stemmedOverlapScore(queryTokens, `${stripExtension(key)} ${decoder.decode(bytes)}`)
        // Return the bytes already read so callers (e.g. FileMemoryStore) need not re-read each hit.
        if (score > 0) scored.push({ key, score, data: bytes })
      })
    }

    scored.sort((a, b) => b.score - a.score)
    return scored
  },
}

/** Read `key`, returning `null` when the read throws so one unreadable entry (e.g. a permissions error) cannot fail a search. */
async function readOrSkip(storage: Storage, key: string): Promise<Uint8Array | null> {
  try {
    return await storage.read(key)
  } catch (error) {
    logger.debug(`key=<${key}>, error=<${error}> | skipped unreadable entry`)
    return null
  }
}

/**
 * Searches `storage` with its own `search`, falling back to a keyword scan.
 *
 * `Storage.search` is optional, and a backend that has one still throws when its configured strategy
 * fails, so a consumer that must return something ranked cannot rely on either. The scan needs only
 * `list()` and `read()`, so it works on any backend.
 *
 * @param storage - The storage to search over
 * @param query - Natural-language search query
 * @returns Matched keys with relevance scores, ranked best-first
 *
 * @internal
 */
export async function searchOrScan(storage: Storage, query: string): Promise<StorageSearchResult[]> {
  if (storage.search) {
    try {
      return await storage.search(query)
    } catch (error) {
      logger.warn(`error=<${error}> | storage search failed, falling back to a keyword scan`)
    }
  }
  return KeywordSearchStrategy.search(storage, query)
}

/**
 * A matching section of an entry's text: 0-indexed inclusive line bounds and its relevance score.
 *
 * @internal
 */
export interface MatchingSection {
  start: number
  end: number
  score: number
}

/**
 * Scores how relevant a piece of text is to a query the scorer already holds. Must return 0 when
 * the text does not match, since that is what rules a line out as the centre of a section.
 *
 * @internal
 */
export type TextScorer = (text: string) => number

/**
 * The sections of `lines` that `score` matches, best-first: each matching line with `contextLines`
 * of context on either side.
 *
 * Sections are centred on the match rather than cut on a fixed grid, so a match sits in the middle
 * of its section instead of wherever a boundary happened to fall. Adjacent matches therefore
 * produce overlapping sections, and a consumer rendering several should show the union of the lines
 * they cover rather than concatenate them.
 *
 * @param lines - The text to search, split into lines
 * @param score - Scores a candidate section; 0 means no match
 * @param contextLines - Lines of context to keep on either side of a matching line
 * @returns The matching sections, best-first
 *
 * @internal
 */
export function matchingSections(lines: string[], score: TextScorer, contextLines: number): MatchingSection[] {
  const candidates: Array<MatchingSection & { match: number }> = []
  for (const [line, text] of lines.entries()) {
    if (score(text) === 0) continue
    const start = Math.max(0, line - contextLines)
    const end = Math.min(lines.length - 1, line + contextLines)
    // Scored over the whole section, not the matching line: a passage whose query terms are spread
    // across neighbouring lines outranks one line repeating a single term.
    candidates.push({ start, end, score: score(lines.slice(start, end + 1).join('\n')), match: line })
  }
  candidates.sort((left, right) => right.score - left.score)

  const sections: MatchingSection[] = []
  const shown = new Uint8Array(lines.length)
  for (const candidate of candidates) {
    // Kept unless a better section already shows the matching line itself, so one passage is
    // reported once. Overlapping is not on its own enough to drop a candidate: two matches up to
    // `contextLines` apart have overlapping sections, and the better one need not reach the other's
    // match, which would then be left out of the results altogether.
    if (shown[candidate.match]) continue
    shown.fill(1, candidate.start, candidate.end + 1)
    sections.push({ start: candidate.start, end: candidate.end, score: candidate.score })
  }
  return sections
}
