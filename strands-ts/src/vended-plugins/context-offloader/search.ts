/**
 * Search and formatting utilities for offloaded content.
 *
 * Provides grep-like pattern matching and line-range random access over stored
 * text content, with output capped to a character budget.
 */

/** A window notice a tool appends after paged output, e.g. read's "[Showing lines 1-2000 of 4001. ...]". */
const WINDOW_NOTICE = /^\[([^[\]]*[0-9]+-[0-9]+ of [0-9]+[^[\]]*)\]$/
/** Real notices run ~60-100 chars; a longer last line is data, not a notice, and is never echoed back. */
const MAX_WINDOW_NOTICE_LENGTH = 200

/** Cuts output at the last newline before {@link maxChars} and appends a truncation message. */
function truncate(output: string, maxChars: number, message: string): string {
  if (output.length <= maxChars) return output

  const cut = output.lastIndexOf('\n', maxChars)
  const sliceEnd = cut > 0 ? cut : maxChars

  return output.slice(0, sliceEnd) + `\n\n[${message}]`
}

/** Formats line indices with line numbers, `>` prefixes for matches, and `---` separators for gaps. */
function formatLines(lines: string[], indices: number[], matchedSet: Set<number>): string {
  if (indices.length === 0) return ''
  const padWidth = String(indices[indices.length - 1]! + 1).length
  const output: string[] = []
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i]!
    if (i > 0 && idx > indices[i - 1]! + 1) output.push('---')
    const lineNum = String(idx + 1).padStart(padWidth)
    const prefix = matchedSet.has(idx) ? '>' : ' '
    output.push(`${prefix} ${lineNum}| ${lines[idx]}`)
  }
  return output.join('\n')
}

const MAX_PATTERN_LENGTH = 200
// Best-effort heuristic; does not catch all catastrophic patterns (e.g. (.*a){12}$).
const NESTED_QUANTIFIER = /[+*]\s*\)\s*[+*]/

/**
 * Compiles a caller-supplied `pattern`: an over-long pattern is cut, and one that does not compile, or
 * that risks catastrophic backtracking, matches literally instead. Carries no `g` flag, so the result
 * is safe to `test()` repeatedly.
 *
 * @internal
 */
export function patternRegex(pattern: string): RegExp {
  const truncated = pattern.length > MAX_PATTERN_LENGTH ? pattern.slice(0, MAX_PATTERN_LENGTH) : pattern
  try {
    if (NESTED_QUANTIFIER.test(truncated)) throw new Error('ReDoS')
    return new RegExp(truncated)
  } catch {
    return new RegExp(truncated.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  }
}

/**
 * A query or pattern as a header can echo it: no newlines or delimiters of its own, and bounded.
 *
 * @param text - Caller-supplied query or pattern
 * @returns The text with its own delimiters replaced by spaces, cut to 50 characters
 *
 * @internal
 */
export function safeLabel(text: string): string {
  return text.replace(/[\n\r/\]]/g, ' ').slice(0, 50)
}

/**
 * The 0-indexed inclusive bounds a `line_range` names, defaulting to the whole content.
 *
 * @param totalLines - Number of lines in the content
 * @param lineRange - Caller-supplied 1-indexed inclusive range, if any
 * @param note - Appended to the out-of-range message, for content that holds only a window of the original
 * @returns The bounds to search within, with `end` clamped to the last line
 * @throws If `lineRange` is inverted or starts past the end of the content. Callers are tools, and the
 *   tool factory turns a throw into an error-status result; returning the message would report the
 *   failure as a success.
 *
 * @internal
 */
export function resolveScope(
  totalLines: number,
  lineRange: { start: number; end: number } | undefined,
  note = ''
): { start: number; end: number } {
  if (!lineRange) return { start: 0, end: totalLines - 1 }
  if (lineRange.start > lineRange.end) {
    throw new Error(`line_range.start (${lineRange.start}) must be <= line_range.end (${lineRange.end}).`)
  }
  if (lineRange.start > totalLines) {
    throw new Error(`line_range.start (${lineRange.start}) is beyond content length (${totalLines} lines).${note}`)
  }
  return { start: lineRange.start - 1, end: Math.min(lineRange.end - 1, totalLines - 1) }
}

/** Finds lines matching a pattern, expands with context, and formats with truncation. */
function searchByPattern(
  lines: string[],
  pattern: string,
  scopeStart: number,
  scopeEnd: number,
  contextLines: number,
  maxChars: number,
  scopeLabel: string
): string {
  const regex = patternRegex(pattern)

  const matchedSet = new Set<number>()
  for (let i = scopeStart; i <= scopeEnd; i++) {
    if (regex.test(lines[i]!)) matchedSet.add(i)
  }

  if (matchedSet.size === 0) {
    return `No matches found for pattern '${pattern}'${scopeLabel} (searched ${scopeEnd - scopeStart + 1} lines).`
  }

  const visible = new Set<number>()
  for (const idx of matchedSet) {
    for (let i = Math.max(scopeStart, idx - contextLines); i <= Math.min(scopeEnd, idx + contextLines); i++) {
      visible.add(i)
    }
  }

  const header = `[${matchedSet.size} match${matchedSet.size > 1 ? 'es' : ''} for /${safeLabel(pattern)}/${scopeLabel}]`
  const body = formatLines(
    lines,
    [...visible].sort((a, b) => a - b),
    matchedSet
  )
  const truncatedBody = truncate(body, maxChars, 'output truncated, narrow your search')
  return `${header}\n\n${truncatedBody}`
}

/** Formats a contiguous range of lines with truncation. */
function searchByLineRange(lines: string[], start: number, end: number, totalLines: number, maxChars: number): string {
  const indices = Array.from({ length: end - start + 1 }, (_, i) => start + i)
  const header = `[Lines ${start + 1}-${end + 1} of ${totalLines}]`
  const body = formatLines(lines, indices, new Set())
  const truncatedBody = truncate(body, maxChars, 'output truncated, narrow your range')
  return `${header}\n\n${truncatedBody}`
}

const TEXT_APPLICATION_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/sql',
  'application/graphql',
  'application/xhtml+xml',
])

/** Returns whether the given MIME content type can be searched as text. */
export function isSearchableContent(contentType: string): boolean {
  return contentType.startsWith('text/') || TEXT_APPLICATION_TYPES.has(contentType)
}

/**
 * Search offloaded text content by pattern or line range.
 *
 * @param text - The full text content to search
 * @param input - Search parameters (pattern, line_range, context_lines)
 * @param maxChars - Maximum output size in characters; results are truncated beyond this
 * @param detectWindowNotice - Whether a trailing window notice adds the note; off when the text joins several outputs
 * @returns Formatted search results with line numbers, or a message saying the content held no match. When the
 *   content ends with a window notice (e.g. `read`'s pagination footer), a note that the rest of the original output
 *   is not stored under this reference is appended.
 * @throws If `line_range` is inverted or starts past the end of the content. Callers are tools, and the
 *   tool factory turns a throw into an error-status result; returning the message would report the
 *   failure as a success.
 */
export function searchContent(
  text: string,
  input: {
    pattern?: string | undefined
    line_range?: { start: number; end: number } | undefined
    context_lines: number
  },
  maxChars: number,
  detectWindowNotice = true
): string {
  const lines = text.split('\n')
  const totalLines = lines.length

  if (totalLines === 0 || (totalLines === 1 && lines[0] === '')) {
    return 'Content is empty (0 lines).'
  }

  let last = totalLines - 1
  while (last > 0 && lines[last] === '') last--
  const lastLine = lines[last]!
  const notice =
    detectWindowNotice && totalLines > 1 && lastLine.length <= MAX_WINDOW_NOTICE_LENGTH
      ? WINDOW_NOTICE.exec(lastLine)
      : null
  const note = notice
    ? `\n\n[This reference holds only a window of the original output ("${notice[1]}"). ` +
      'The rest is not stored here; call the original tool again with an offset to get it.]'
    : ''

  const { start: scopeStart, end: scopeEnd } = resolveScope(totalLines, input.line_range, note)

  let result: string
  if (input.pattern) {
    const scopeLabel = input.line_range ? ` in lines ${input.line_range.start}-${scopeEnd + 1}` : ''
    result = searchByPattern(lines, input.pattern, scopeStart, scopeEnd, input.context_lines, maxChars, scopeLabel)
  } else {
    result = searchByLineRange(lines, scopeStart, scopeEnd, totalLines, maxChars)
  }

  return result + note
}
