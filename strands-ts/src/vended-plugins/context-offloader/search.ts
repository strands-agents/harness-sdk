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

/** Returns the index of the first matched line (`>` prefix) in formatted output, or -1. */
function firstMatchLine(output: string): number {
  if (output.startsWith('>')) return 0
  const newline = output.indexOf('\n>')
  return newline === -1 ? -1 : newline + 1
}

/**
 * Cuts output at the last newline before {@link maxChars} and appends a truncation message.
 *
 * When the first matched line (`>` prefix) within the budget begins after that newline, cuts at
 * {@link maxChars} instead so the matched line stays visible.
 */
function truncate(output: string, maxChars: number, message: string): string {
  if (output.length <= maxChars) return output

  const cut = output.lastIndexOf('\n', maxChars)
  const firstMatch = firstMatchLine(output)
  const dropsFirstMatch = firstMatch !== -1 && firstMatch < maxChars && firstMatch > cut
  const sliceEnd = cut > 0 && !dropsFirstMatch ? cut : maxChars

  return output.slice(0, sliceEnd) + `\n\n[${message}]`
}

/**
 * Clips a line to a {@link width}-char window centered on {@link match}, marking cut ends with `…`.
 *
 * A match wider than the window (e.g. `ERROR.*`) shows its head and tail rather than its middle.
 */
function clipToMatch(line: string, match: RegExpExecArray, width: number): string {
  const matchStart = match.index
  const matchEnd = matchStart + match[0].length
  if (matchEnd - matchStart > width) {
    const half = Math.floor(width / 2)
    const head = line.slice(matchStart, matchStart + half)
    const tail = line.slice(matchEnd - half, matchEnd)
    return (matchStart > 0 ? '…' : '') + head + '…' + tail + (matchEnd < line.length ? '…' : '')
  }
  const center = Math.floor((matchStart + matchEnd) / 2)
  const start = Math.min(Math.max(0, center - Math.floor(width / 2)), line.length - width)
  const end = start + width
  return (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '')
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
  let regex: RegExp
  const truncated = pattern.length > MAX_PATTERN_LENGTH ? pattern.slice(0, MAX_PATTERN_LENGTH) : pattern
  try {
    if (NESTED_QUANTIFIER.test(truncated)) throw new Error('ReDoS')
    regex = new RegExp(truncated)
  } catch {
    regex = new RegExp(truncated.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  }

  const matches = new Map<number, RegExpExecArray>()
  for (let i = scopeStart; i <= scopeEnd; i++) {
    const match = regex.exec(lines[i]!)
    if (match) matches.set(i, match)
  }

  if (matches.size === 0) {
    return `No matches found for pattern '${pattern}'${scopeLabel} (searched ${scopeEnd - scopeStart + 1} lines).`
  }

  const matchedSet = new Set(matches.keys())
  const visible = new Set<number>()
  for (const idx of matchedSet) {
    for (let i = Math.max(scopeStart, idx - contextLines); i <= Math.min(scopeEnd, idx + contextLines); i++) {
      visible.add(i)
    }
  }

  const safePattern = pattern.replace(/[\n\r/\]]/g, ' ').slice(0, 50)
  const header = `[${matchedSet.size} match${matchedSet.size > 1 ? 'es' : ''} for /${safePattern}/${scopeLabel}]`
  // Clip long matched lines so truncate cannot cut the match away. Half the budget leaves room for the line prefix and
  // preceding context lines.
  const display = [...lines]
  for (const [idx, match] of matches) {
    if (lines[idx]!.length > maxChars) display[idx] = clipToMatch(lines[idx]!, match, Math.floor(maxChars / 2))
  }
  const body = formatLines(
    display,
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

  let scopeStart = 0
  let scopeEnd = totalLines - 1
  if (input.line_range) {
    if (input.line_range.start > input.line_range.end) {
      throw new Error(
        `line_range.start (${input.line_range.start}) must be <= line_range.end (${input.line_range.end}).`
      )
    }
    if (input.line_range.start > totalLines) {
      throw new Error(
        `line_range.start (${input.line_range.start}) is beyond content length (${totalLines} lines).${note}`
      )
    }
    scopeStart = input.line_range.start - 1
    scopeEnd = Math.min(input.line_range.end - 1, totalLines - 1)
  }

  let result: string
  if (input.pattern) {
    const scopeLabel = input.line_range ? ` in lines ${input.line_range.start}-${scopeEnd + 1}` : ''
    result = searchByPattern(lines, input.pattern, scopeStart, scopeEnd, input.context_lines, maxChars, scopeLabel)
  } else {
    result = searchByLineRange(lines, scopeStart, scopeEnd, totalLines, maxChars)
  }

  return result + note
}
