import stringWidth from 'string-width'
import widestLine from 'widest-line'

import { wrapWords } from '../terminal/text.js'

/** Colors are theme keys, so layout does not depend on the theme. */
export interface SpanStyle {
  bold?: boolean
  italic?: boolean
  strikethrough?: boolean
  underline?: boolean
  color?: 'accent' | 'muted' | 'warning'
  code?: boolean
  href?: string
}

export interface Span {
  text: string
  style: SpanStyle
}

type Line = readonly Span[]
type Alignment = 'left' | 'center' | 'right' | null

/** The rows of a table, header first. */
type Rows<Cell> = readonly (readonly Cell[])[]

interface TableCell {
  spans: Line
  text: string
}

const SEPARATOR = ' │ '
const RULE_JUNCTION = '─┼─'
const PLAIN: SpanStyle = {}
const RULE: SpanStyle = { color: 'muted' }
/** The longest word a shrinking column keeps whole while the grid still fits. */
const MAX_WHOLE_WORD = 32
/** The narrowest a column with longer words gets, or any column when whole words do not fit. */
const BROKEN_WORD_WIDTH = 16
/** A cell taller than this reads better as a labelled field, when that gives it clearly more room. */
const MAX_CELL_LINES = 8
const WIDER_FIELD_RATIO = 1.5
/** Below this, the fields of a stacked table leave no room for their labels. */
const MIN_LABELLED_WIDTH = 8

/** Chinese and Japanese text has no spaces, so each character is a word, along with the punctuation after it. */
const WORDS =
  /\s+|[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}][、。，．！？：；」』）】ー…]*|[^\s\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+/gu

/**
 * Lays a table out as lines of at most `width` cells: a grid with wrapped cells, or one block of labelled fields per row
 * when the columns would be too narrow to read.
 */
export function layoutTable(rows: Rows<Line>, align: readonly Alignment[], width: number): Line[] {
  const table = rows.map((row) => row.map((spans): TableCell => ({ spans, text: trimLines(plainText(spans)) })))
  const columns = table[0]!.map((_, column) => table.map((row) => row[column]!.text))
  const room = Math.max(columns.length, width - SEPARATOR.length * (columns.length - 1))
  const natural = columns.map((texts) => Math.max(1, ...texts.map(widestLine)))
  const longestWord = columns.map((texts) =>
    Math.max(1, ...texts.flatMap((text) => text.match(WORDS) ?? []).map((word) => stringWidth(word)))
  )
  const broken = longestWord.map((word) => Math.min(BROKEN_WORD_WIDTH, word))
  const whole = longestWord.map((word, column) => (word <= MAX_WHOLE_WORD ? word : broken[column]!))
  const smallest = [whole, broken].find((widths) => sum(widths) <= room)
  const widestLabel = Math.max(...table[0]!.map(({ text }) => widestLine(text)))
  const labelWidth = width < MIN_LABELLED_WIDTH ? 0 : Math.min(widestLabel, Math.floor(width / 3))
  const fieldWidth = Math.max(1, width - (labelWidth ? labelWidth + SEPARATOR.length : 0))
  if (!smallest && columns.length > 1) return stackedLines(table, labelWidth, fieldWidth)

  const widths = columnWidths(natural, smallest ?? [room], room)
  const cells = table.map((row) => row.map((cell, column) => wrapCell(cell, widths[column]!)))
  const cramped = (lines: readonly Line[], column: number): boolean =>
    lines.length > MAX_CELL_LINES && fieldWidth >= widths[column]! * WIDER_FIELD_RATIO
  if (cells.some((row) => row.some(cramped))) return stackedLines(table, labelWidth, fieldWidth)
  return gridLines(cells, widths, align)
}

/**
 * Holds back the end of a reply while it streams in: a table row until all its cells are there, and a table header until
 * the delimiter row that makes it a table. Without this, raw pipes show first and the columns move with each character.
 */
export function withoutPartialRow(markdown: string): string {
  const lines = markdown.split('\n')
  const lastLine = lines.pop()!
  const inRow = isTableRow(lastLine)
  if (/[^\s>]/u.test(lastLine) && !inRow) return markdown
  const lineAbove = lines.at(-1) ?? ''
  // The last row of a reply has no line break after it, and a tool call can follow it for a long time.
  if (inRow && isTableRow(lineAbove) && columnBreaks(lastLine) >= columnBreaks(lineAbove)) return markdown
  const inHeader = isTableRow(lineAbove) && !isTableRow(lines.at(-2) ?? '')
  if (inHeader) lines.pop()
  return inRow || inHeader ? lines.join('\n') : markdown
}

function isTableRow(line: string): boolean {
  return /^[\s>]*\|/u.test(line)
}

function columnBreaks(line: string): number {
  return line.match(/(?<!\\)\|/gu)?.length ?? 0
}

/** Narrow columns keep their natural width; the room that is left goes to the narrowest column that still needs it. */
function columnWidths(natural: readonly number[], smallest: readonly number[], room: number): number[] {
  if (sum(natural) <= room) return [...natural]
  const widths = [...smallest]
  for (let spare = room - sum(widths); spare > 0; spare--) {
    let narrowest = -1
    for (const [column, width] of widths.entries()) {
      if (width < natural[column]! && (narrowest < 0 || width < widths[narrowest]!)) narrowest = column
    }
    widths[narrowest]!++
  }
  return widths
}

function gridLines(cells: Rows<readonly Line[]>, widths: readonly number[], align: readonly Alignment[]): Line[] {
  const [header, ...rows] = cells
  const hasHeader = header!.some((cell) => cell.some((line) => line.length > 0))
  const lines = hasHeader ? [...rowLines(header!, widths, align), ruleLine(widths)] : []
  let previousWrapped = false
  for (const [index, row] of rows.entries()) {
    const wrapped = row.some((cell) => cell.length > 1)
    // Rows of one line need no rule between them; next to a wrapped row it shows where each row ends.
    if (index > 0 && (wrapped || previousWrapped)) lines.push(ruleLine(widths))
    lines.push(...rowLines(row, widths, align))
    previousWrapped = wrapped
  }
  return lines
}

function stackedLines(table: Rows<TableCell>, labelWidth: number, fieldWidth: number): Line[] {
  const [header, ...rows] = table
  const widths = labelWidth ? [labelWidth, fieldWidth] : [fieldWidth]
  const labels = header!.map((label) => wrapCell(label, labelWidth))
  // A table without rows still shows its labels.
  const shown = rows.length > 0 ? rows : [header!.map((): TableCell => ({ spans: [], text: '' }))]
  return shown.flatMap((row, index) => [
    ...(index > 0 ? [ruleLine(widths)] : []),
    ...row.flatMap((cell, column) => {
      if (rows.length > 0 && !cell.text) return []
      const field = wrapCell(cell, fieldWidth)
      return rowLines(labelWidth ? [labels[column]!, field] : [field], widths, [])
    }),
  ])
}

function rowLines(cells: Rows<Line>, widths: readonly number[], align: readonly Alignment[]): Line[] {
  const height = Math.max(...cells.map((cell) => cell.length))
  return Array.from({ length: height }, (_, index) =>
    cells.flatMap((cell, column) => {
      const line = cell[index] ?? []
      const spare = Math.max(0, widths[column]! - stringWidth(plainText(line)))
      const before = { left: 0, center: Math.floor(spare / 2), right: spare }[align[column] ?? 'left']
      // Copied text has no trailing spaces when the last column is not padded.
      const after = column === cells.length - 1 ? 0 : spare - before
      return [
        ...(column > 0 ? [{ text: SEPARATOR, style: RULE }] : []),
        { text: ' '.repeat(before), style: PLAIN },
        ...line,
        { text: ' '.repeat(after), style: PLAIN },
      ]
    })
  )
}

function ruleLine(widths: readonly number[]): Line {
  return [{ text: widths.map((width) => '─'.repeat(width)).join(RULE_JUNCTION), style: RULE }]
}

/** Wraps the text of a cell, and gives each line the styles that the text has there. */
function wrapCell({ spans, text }: TableCell, width: number): Line[] {
  const source = plainText(spans)
  let end = 0
  return wrapWords(text, width, WORDS).map((line) => {
    const start = source.indexOf(line, end)
    end = start + line.length
    let offset = 0
    return spans.flatMap((span) => {
      const part = span.text.slice(Math.max(0, start - offset), Math.max(0, end - offset))
      offset += span.text.length
      return part ? [{ ...span, text: part }] : []
    })
  })
}

function plainText(spans: Line): string {
  return spans.map(({ text }) => text).join('')
}

function trimLines(text: string): string {
  return text.trim().replace(/[^\S\n]*\n[^\S\n]*/gu, '\n')
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
