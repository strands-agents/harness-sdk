import type { JSONValue } from '@strands-agents/sdk'
import stringWidth from 'string-width'

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function graphemes(value: string): string[] {
  return [...SEGMENTER.segment(value)].map((segment) => segment.segment)
}

export function wrapCells(value: string, width: number): string[] {
  const lines: string[] = []
  for (const line of value.split('\n')) {
    let current = ''
    let cells = 0
    for (const { segment } of SEGMENTER.segment(line)) {
      const size = stringWidth(segment)
      if (current && cells + size > width) {
        lines.push(current)
        current = ''
        cells = 0
      }
      current += segment
      cells += size
    }
    lines.push(current)
  }
  return lines
}

export function wrapLines(value: string, width: number): string[] {
  return wrapCells(normalizeDetailText(value), Math.max(1, width))
}

/** `words` splits a line into runs of spaces and the words between them. */
export function wrapWords(value: string, width: number, words = /\s+|\S+/gu): string[] {
  const room = Math.max(1, width)
  return normalizeDetailText(value)
    .split('\n')
    .flatMap((line) => wrapLineAtWords(line, room, words))
}

function wrapLineAtWords(line: string, width: number, words: RegExp): string[] {
  const rows: string[] = []
  let current = ''
  for (const token of line.match(words) ?? []) {
    if (/^\s/u.test(token) || stringWidth(current + token) <= width) {
      current += token
      continue
    }
    if (current.trim()) rows.push(current.trimEnd())
    const pieces = wrapCells(token, width)
    rows.push(...pieces.slice(0, -1))
    current = pieces.at(-1) ?? ''
  }
  rows.push(current.trimEnd())
  return rows
}

/** `middle` keeps more of the end than of the start. */
export function truncateText(value: string, width: number, middle = false): string {
  if (width <= 0) {
    return ''
  }
  if (stringWidth(value) <= width) {
    return value
  }
  if (width === 1 && /^[\x20-\x7e]*$/u.test(value)) {
    return value[0]!
  }
  const segments = graphemes(value)
  let suffix = ''
  const suffixWidth = middle ? Math.ceil((width - 1) * 0.7) : 0
  while (segments.length && stringWidth(segments.at(-1)! + suffix) <= suffixWidth) {
    suffix = segments.pop()! + suffix
  }
  let prefix = ''
  for (const segment of segments) {
    if (stringWidth(prefix + segment + suffix) > width - 1) {
      break
    }
    prefix += segment
  }
  return `${prefix}…${suffix}`
}

export function expandTabs(value: string): string {
  return value.replaceAll('\t', '    ')
}

/** Drops the blank lines at both ends, and keeps the indentation of the first line. */
export function trimBlankLines(value: string): string {
  return value.replace(/^\s*\n/u, '').trimEnd()
}

/** Also leaves at most one blank line between two paragraphs. */
export function trimProse(value: string): string {
  return trimBlankLines(value).replace(/\n\s*\n/gu, '\n\n')
}

export function normalizeDetailText(value: string): string {
  return expandTabs(value).replaceAll('\r', '')
}

/** Terminals paste line breaks as `\r` or `\r\n`, and `sanitizeTerminalText` drops a lone `\r`. */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/gu, '\n')
}

// eslint-disable-next-line no-control-regex
const REMOVED_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u

export function sanitizeTerminalText(text: string): string {
  if (!REMOVED_CHARACTER.test(text)) return text
  let state: 'text' | 'escape' | 'csi' | 'string' | 'stringEscape' = 'text'
  let result = ''

  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (state === 'csi') {
      if (code >= 0x40 && code <= 0x7e) {
        state = 'text'
      }
      continue
    }
    if (state === 'string') {
      if (character === '\u0007' || code === 0x9c) {
        state = 'text'
      } else if (character === '\u001b') {
        state = 'stringEscape'
      }
      continue
    }
    if (state === 'stringEscape') {
      state = character === '\\' || code === 0x9c ? 'text' : 'string'
      continue
    }
    if (state === 'escape') {
      if (character === '[') {
        state = 'csi'
      } else if (character === ']' || character === 'P' || character === '^' || character === '_') {
        state = 'string'
      } else {
        state = 'text'
      }
      continue
    }
    if (character === '\u001b') {
      state = 'escape'
      continue
    }
    if (code === 0x9b) {
      state = 'csi'
      continue
    }
    if (code === 0x90 || code === 0x9d || code === 0x9e || code === 0x9f) {
      state = 'string'
      continue
    }
    if (character === '\n' || character === '\t' || (code >= 0x20 && (code < 0x7f || code > 0x9f))) {
      result += character
    }
  }
  return result
}

/** The end of what a process printed before it stopped, which tells why. */
export function lastOutput(output: string): string {
  const lines = sanitizeTerminalText(output)
    .split('\n')
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
  return lines
    .slice(-12)
    .map((line) => truncateText(line, 300))
    .join('\n')
}

/** Untrusted text for one line of the screen. */
export function oneLine(text: string): string {
  return sanitizeTerminalText(text).replace(/\s+/gu, ' ').trim()
}

export function errorMessage(error: unknown): string {
  return sanitizeTerminalText(error instanceof Error ? error.message : String(error))
}

export function sanitizeTerminalValue(value: JSONValue): JSONValue {
  if (Array.isArray(value)) {
    return value.map(sanitizeTerminalValue)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [sanitizeTerminalText(key), sanitizeTerminalValue(child)])
    )
  }
  return typeof value === 'string' ? sanitizeTerminalText(value) : value
}

export function isControlCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)
}

/** Everything invisible, except a line break and the parts of an emoji. */
const HIDDEN_CHARACTER =
  /(?!\n|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])(?:\u200d|\ufe0f))[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu

/** Shows control, bidirectional, and invisible characters as escapes, so displayed input never hides what runs. */
export function escapePermissionText(value: string): string {
  return value.replace(HIDDEN_CHARACTER, unicodeEscape)
}

function unicodeEscape(character: string): string {
  const code = character.codePointAt(0) ?? 0
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`
}
