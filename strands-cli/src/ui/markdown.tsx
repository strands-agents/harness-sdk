import {
  createContext,
  memo,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { URL } from 'node:url'
import { Box, measureElement, Transform, type DOMElement } from '#ink'
import hexToAnsi256 from '#ink/ansi256'
import chalk from 'chalk'
import { marked, type Token, type Tokens } from 'marked'
import stringWidth from 'string-width'
import { Text, useTheme, type Theme } from './theme.js'
import { expandTabs, trimBlankLines, wrapWords, truncateText } from '../terminal/text.js'
import { hyperlinkEscapes } from '../terminal/terminal.js'
import widestLine from 'widest-line'
import type { TokenizerAndRendererExtension } from 'marked'

/** Fence languages that hold drawings. Lines of any other language are code, which is never cut. */
const DRAWING_LANGUAGES: ReadonlySet<string> = new Set([
  '',
  'text',
  'txt',
  'plain',
  'plaintext',
  'ascii',
  'diagram',
  'tree',
  'console',
  'output',
])

const BOX_CHARACTER = /[\u2500-\u257f]/u
/** A dash at the start of a line is a divider or a list marker, so a drawing starts with any other box character. */
const BOX_LINE = /^\s*(?![─━┄┅┈┉╌╍═])[\u2500-\u257f]/u
const ASCII_BORDER = /^\s*\+[-=]{2}.*\+/u
const ASCII_BRANCH = /^\s*(?:\|\s+)*(?:[|+\\]|`(?=[^`]*$))--+\s[\w./@-]*\w/u
/** A message between two lifelines, or an arrow between two boxes, as in `|---->|` and `[A] --> [B]`. */
const ARROW = /[|│┃]\s*(?:<[-─=]+|[-─=]+[>▶►])\s*[|│┃]|[\])]\s*[-─=]+[>▶►]\s*[[(]/u
const CONNECTORS = /^(?=\s*\S)[\s│┃║|▼▲↓↑←→v^/\\]+$/u
const BRANCH = /^[\s│┃║|]*(?:[├└╰┣┗╠╚][─━═┬]*|[|`+\\]--+(?![->]))\s*/u
const TRUNK = /^[\s│┃║|]*/u
const BOX_CORNER = /[┌┐┘╭╮╯╔╗╝]/u
/** Text that ends at a lifeline or an arrow, which a tree never has. */
const MESSAGE = /[^\s│┃|].*(?:[|│┃▶►]|[-─]>)\s*$/u
const DRAWING_START = /^\s*[┌╔╭┏├]/u
const ALIGNED_TEXT = /\S {3,}\S/u
const MARKDOWN_BLOCK = /^ {0,3}(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|`{3}|~{3})/u
const INLINE_MARKDOWN = /\*\*|`[^`\n]+`|\]\(/u

/**
 * Keeps the lines of a diagram that a model wrote without a code fence, which Markdown would unindent and turn into lists
 * and tables. Boxes hold text as it is, so they become a code block. A flow or a tree can hold inline Markdown.
 */
export const unfencedDiagram: TokenizerAndRendererExtension = {
  name: 'diagram',
  level: 'block',
  start(source) {
    // Marked asks for every line of a list item too, where the answer is not used.
    if (!this.lexer.state.top) return undefined
    // `source` begins inside the first line of the paragraph, so only the lines after it can start a diagram.
    const nextLine = source.indexOf('\n') + 1
    const diagram = nextLine > 0 ? findDiagram(source.slice(nextLine), true) : undefined
    return diagram && nextLine + diagram.start
  },
  tokenizer(source) {
    const diagram = findDiagram(source, false)
    if (diagram?.start !== 0) return undefined
    const raw = source.slice(0, diagram.end)
    if (hasBoxes(raw.split('\n')) || !INLINE_MARKDOWN.test(raw)) return { type: 'code', raw, text: raw.trimEnd() }
    // Markdown drops ordinary spaces at the start of a line.
    const text = raw.trimEnd().replace(/^ +/gmu, (indent) => NO_BREAK_SPACE.repeat(indent.length))
    return { type: 'paragraph', raw, text, indented: true, tokens: this.lexer.inline(text) }
  },
}

export const NO_BREAK_SPACE = '\u00a0'

interface Diagram {
  text: string
  /** The width of the widest line, when it did not fit and was cut. */
  cutFrom?: number
}

/**
 * Fits a drawing into `width` cells without moving any of its lines: a directory tree wraps its comments beside the
 * branches, and any other drawing is cut at the edge. Returns nothing when the block is not a drawing.
 */
export function layoutDiagram(text: string, language: string, width: number): Diagram | undefined {
  if (!DRAWING_LANGUAGES.has(language.split(/\s/u)[0]!.toLowerCase())) return undefined
  const lines = text.split('\n').map(expandTabs)
  // A lone connector is not enough here: compiler output has them too, and its messages must not be cut.
  if (!lines.some(isBorder)) return undefined
  const widest = Math.max(...lines.map((line) => stringWidth(line)))
  if (widest <= width) return { text: lines.join('\n') }
  if (isTree(lines)) return { text: lines.flatMap((line) => wrapBranch(line, width)).join('\n') }
  const fitted = lines.flatMap((line) =>
    isBorder(line) || BOX_CHARACTER.test(line) || /^\s*\|/u.test(line) || ALIGNED_TEXT.test(line)
      ? truncateText(line, width)
      : wrapWords(line, width)
  )
  return { text: fitted.join('\n'), cutFrom: widest }
}

function isDiagramLine(line: string): boolean {
  return isBorder(line) || (/^ {2}/u.test(line) && CONNECTORS.test(line))
}

function isBorder(line: string): boolean {
  return BOX_LINE.test(line) || ASCII_BORDER.test(line) || ASCII_BRANCH.test(line) || ARROW.test(line)
}

function isTree(lines: readonly string[]): boolean {
  return (
    lines.some((line) => BRANCH.test(line)) &&
    !hasBoxes(lines) &&
    !lines.some((line) => ARROW.test(line) || MESSAGE.test(line))
  )
}

function hasBoxes(lines: readonly string[]): boolean {
  return lines.some((line) => BOX_CORNER.test(line) || ASCII_BORDER.test(line))
}

function wrapBranch(line: string, width: number): string[] {
  if (stringWidth(line) <= width) return [line]
  const branch = (BRANCH.exec(line) ?? TRUNK.exec(line))![0]
  const trunk = branch.replace(/[├┣╠┬]/gu, '│').replace(/[└╰┗╚─━═`+\\-]/gu, ' ')
  const indent = `${trunk}  `
  const room = width - stringWidth(indent)
  if (room < 8) return [truncateText(line, width)]
  const [first, ...rest] = wrapWords(line.slice(branch.length), room)
  return [branch + first!, ...rest.map((text) => indent + text)]
}

interface SourceLine {
  text: string
  offset: number
}

/**
 * Finds a diagram that starts before the next blank line, as offsets into `source`. Without `anywhere`, the search stops
 * once the diagram can no longer start at the first line.
 */
function findDiagram(source: string, anywhere: boolean): { start: number; end: number } | undefined {
  const { lines, first } = readDiagramLines(source, anywhere)
  if (first < 0) return undefined
  let start = first
  while (start > 0 && isPartOfDrawing(lines[start - 1]!.text)) start--
  if (start === first && start > 0 && isLabel(lines[start - 1]!.text, lines[first]!.text)) start--
  let last = first
  while (last + 1 < lines.length && continuesDrawing(lines, last + 1)) last++
  // One line that starts with a bar can be a quote; a corner or a branch is always the start of a drawing.
  if (start === last && !DRAWING_START.test(lines[start]!.text)) return undefined
  return { start: lines[start]!.offset, end: lines[last]!.offset + lines[last]!.text.length }
}

/** Reads the lines that can belong to one diagram, and the index of the first drawn one, or -1 without a diagram. */
function readDiagramLines(source: string, anywhere: boolean): { lines: SourceLine[]; first: number } {
  const lines: SourceLine[] = []
  let first = -1
  for (let offset = 0; offset < source.length;) {
    const end = source.indexOf('\n', offset)
    const text = source.slice(offset, end < 0 ? undefined : end)
    const drawn = isDiagramLine(text)
    if (!drawn && (!text.trim() || MARKDOWN_BLOCK.test(text))) break
    if (!drawn && first < 0 && !canPrecede(text, lines.at(-1), anywhere)) break
    if (first < 0 && drawn) first = lines.length
    lines.push({ text, offset })
    offset += text.length + 1
  }
  return { lines, first }
}

/** True when a diagram can still start after `line`. A line that starts with `|` can be the header of a table. */
function canPrecede(line: string, previous: SourceLine | undefined, anywhere: boolean): boolean {
  return !/^\s*\|/u.test(line) && (anywhere || !previous || isPartOfDrawing(previous.text))
}

function continuesDrawing(lines: readonly SourceLine[], index: number): boolean {
  const { text } = lines[index]!
  if (isPartOfDrawing(text) || /^\s*\|/u.test(text) || CONNECTORS.test(text)) return true
  const above = lines[index - 1]!.text
  return CONNECTORS.test(above) && (isLabel(text, above) || CONNECTORS.test(lines[index + 1]?.text ?? ''))
}

function isPartOfDrawing(line: string): boolean {
  return isDiagramLine(line) || BOX_CHARACTER.test(line) || /^ {2,}\S/u.test(line)
}

/** The name next to a connector or at the root of a tree, rather than a sentence that introduces the diagram. */
function isLabel(line: string, neighbor: string): boolean {
  if (!CONNECTORS.test(neighbor) && !BRANCH.test(neighbor)) return false
  return /^\.\/?$/u.test(line.trim()) || (/[\p{L}\p{N}]/u.test(line) && !/[.:!?,;][*_]*\s*$/u.test(line))
}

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

export interface ParsedMarkdown {
  source: string
  tokens: readonly Token[]
  /** The link definitions as text, `{}` without any. A definition changes the links of blocks before it too. */
  definitions: string
}

const NO_DEFINITIONS = '{}'
/** Marked links no bare URL after an open anchor tag, in any later block. */
const ANCHOR_TAG = /<a /iu

/**
 * Parses a reply. While it streams in, the blocks of the last parse that new text can no longer change are kept, so only
 * the end is parsed again and a kept block is the same object as before.
 */
export function parseMarkdown(source: string, previous?: ParsedMarkdown): ParsedMarkdown {
  if (previous?.source === source) return previous
  const { blocks, list } = previous?.definitions === NO_DEFINITIONS ? settled(previous.tokens) : NOTHING_SETTLED
  const keptSource = rawOf([...blocks, ...(list?.items ?? [])])
  if (keptSource && source.startsWith(keptSource) && !ANCHOR_TAG.test(keptSource)) {
    const end = marked.lexer(source.slice(keptSource.length))
    const rest = Object.keys(end.links).length === 0 ? (list ? continueList(list, end) : end) : undefined
    if (rest) return { source, tokens: [...blocks, ...rest], definitions: NO_DEFINITIONS }
  }
  const tokens = marked.lexer(source)
  return { source, tokens, definitions: JSON.stringify(tokens.links) }
}

interface Settled {
  blocks: readonly Token[]
  /** The list that follows the blocks, with only its first items. */
  list?: Tokens.List
}

const NOTHING_SETTLED: Settled = { blocks: [] }

/**
 * The blocks before the last two, and the items before the last two of a list. The last one is still being written, and
 * its first characters can turn out to belong to the one before it, as `1` becomes the next item of a list. The cut
 * between blocks is after a blank line, where a paragraph and a diagram always end.
 */
function settled(tokens: readonly Token[]): Settled {
  let blocks = 0
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index]!
    if (token.type === 'space') continue
    blocks++
    if (isList(token) && token.items.length > 2) {
      return { blocks: tokens.slice(0, index), list: { ...token, items: token.items.slice(0, -2) } }
    }
    if (blocks >= 2 && /\n[ \t]*\n$/u.test(tokens[index - 1]?.raw ?? '')) {
      return { blocks: tokens.slice(0, index) }
    }
  }
  return NOTHING_SETTLED
}

/** Adds the items that `tokens` start with to the list, unless they change how its items are read. */
function continueList(list: Tokens.List, [next, ...after]: readonly Token[]): readonly Token[] | undefined {
  // One loose item makes all items of a list loose.
  if (!next || !isList(next) || next.loose !== list.loose) return undefined
  return [{ ...list, raw: rawOf(list.items) + next.raw, items: [...list.items, ...next.items] }, ...after]
}

const rawOf = (tokens: readonly Token[]): string => tokens.map(({ raw }) => raw).join('')
const isList = (token: Token): token is Tokens.List => token.type === 'list'

marked.use({ breaks: true, gfm: true, extensions: [unfencedDiagram] })

/** The columns a reply can use. Tables and diagrams are laid out for this width before Ink measures them. */
export const MarkdownWidthContext = createContext(80)

export const Markdown = memo(function Markdown({
  children,
  streaming = false,
}: {
  children: string
  /** Whether more text is on its way, so a table row at the end can be incomplete. */
  streaming?: boolean
}): ReactElement {
  const width = useContext(MarkdownWidthContext)
  const parsed = useRef<ParsedMarkdown>(undefined)
  parsed.current = parseMarkdown(streaming ? withoutPartialRow(children) : children, parsed.current)
  const { tokens, definitions } = parsed.current
  return (
    <Box flexDirection="column" gap={1}>
      {tokens.filter(isDrawn).map((token, index) => (
        <Block key={`block-${index}`} token={token} width={width} definitions={definitions} />
      ))}
    </Box>
  )
})

const Block = memo(function Block({ token, ...context }: { token: Token } & Omit<BlockContext, 'theme'>): ReactNode {
  const theme = useTheme()
  return renderBlock(token, 'block', { theme, ...context })
})

/** The marker of a list item draws its checkbox. */
const NOT_DRAWN: ReadonlySet<string> = new Set(['space', 'def', 'checkbox'])
const isDrawn = ({ type }: Token): boolean => !NOT_DRAWN.has(type)

/** A list inside an item sits right under the text that it belongs to. */
const isBelowGap = (token: Token, above: Token | undefined): boolean =>
  above !== undefined && !(token.type === 'list' && (above.type === 'text' || above.type === 'paragraph'))

/** Whether a list item holds more than one paragraph and lists, so a blank row sets the next item apart. */
const isSpacious = ({ tokens }: Tokens.ListItem): boolean =>
  tokens
    .filter(isDrawn)
    .some((token, index) =>
      token.type === 'list' ? (token as Tokens.List).items.some(isSpacious) : index > 0 || token.type === 'code'
    )

interface BlockContext {
  theme: Theme
  width: number
  definitions: string
}

function renderBlock(token: Token, key: string, context: BlockContext): ReactNode {
  const { theme, width } = context
  switch (token.type) {
    case 'heading': {
      const heading = token as Tokens.Heading
      return (
        <Prose key={key} bold underline={heading.depth <= 2}>
          {renderInline(heading.tokens, theme, width)}
        </Prose>
      )
    }
    case 'paragraph': {
      const text = renderInline((token as Tokens.Paragraph).tokens, theme, width)
      return <Prose key={key}>{'indented' in token ? text.replaceAll(NO_BREAK_SPACE, ' ') : text}</Prose>
    }
    case 'text': {
      const text = token as Tokens.Text
      return <Prose key={key}>{text.tokens ? renderInline(text.tokens, theme, width) : expandTabs(text.text)}</Prose>
    }
    case 'code': {
      const { lang = '', text } = token as Tokens.Code
      return <CodeBlock key={key} language={lang} text={text.trimEnd()} width={width - 2} />
    }
    case 'blockquote': {
      const blockquote = token as Tokens.Blockquote
      return (
        <Box key={key} paddingLeft={1} gap={1} flexDirection="column" backgroundColor={theme.surface}>
          {blockquote.tokens
            .filter(isDrawn)
            .map((child, index) => renderBlock(child, `${key}-${index}`, { ...context, width: width - 1 }))}
        </Box>
      )
    }
    case 'list': {
      const list = token as Tokens.List
      return (
        <Box key={key} flexDirection="column">
          {Array.from({ length: Math.ceil(list.items.length / LIST_PART) }, (_, part) => {
            const start = part * LIST_PART
            return (
              <ListPart
                key={`${key}-part-${part}`}
                items={list.items.slice(start, start + LIST_PART)}
                first={list.ordered ? Number(list.start) + start : undefined}
                apart={start > 0 && isSpacious(list.items[start - 1]!)}
                followed={start + LIST_PART < list.items.length}
                width={width}
                definitions={context.definitions}
              />
            )
          })}
        </Box>
      )
    }
    case 'table':
      return <Table key={key} token={token as Tokens.Table} width={width} definitions={context.definitions} />
    case 'hr':
      return (
        <Text key={key} dimColor>
          {'─'.repeat(Math.max(1, Math.min(40, width)))}
        </Text>
      )
    default:
      return (
        <Text key={key}>
          {trimBlankLines(expandTabs('text' in token && typeof token.text === 'string' ? token.text : token.raw))}
        </Text>
      )
  }
}

/** A list that streams in only draws its last part again. */
const LIST_PART = 25

const ListPart = memo(
  function ListPart({
    items,
    first,
    apart,
    followed,
    ...context
  }: {
    items: readonly Tokens.ListItem[]
    /** The number of the first item, in an ordered list. */
    first: number | undefined
    /** Whether a blank row sets the first item apart from the one before it. */
    apart: boolean
    followed: boolean
  } & Omit<BlockContext, 'theme'>): ReactElement {
    const theme = useTheme()
    const ref = useRef<DOMElement>(null)
    const layout = `${items.map(({ raw }) => raw).join('')}${apart}${context.width}`
    const [measured, setMeasured] = useState<{ layout: string; height: number }>()
    // Yoga measures a box without a height again whenever the box around it grows, however little of it changed.
    const height = followed && measured?.layout === layout ? measured.height : undefined
    useLayoutEffect(() => {
      if (followed && ref.current) setMeasured({ layout, height: measureElement(ref.current).height })
    }, [followed, layout])
    return (
      <Box ref={ref} flexDirection="column" flexShrink={0} {...(height === undefined ? {} : { height })}>
        {items.map((item, index) => {
          const marker = first === undefined ? '•' : `${first + index}.`
          const spaced = index === 0 ? apart : isSpacious(items[index - 1]!)
          return renderListItem(item, marker, spaced, `item-${index}`, { theme, ...context })
        })}
      </Box>
    )
  },
  ({ items, ...previous }, { items: nextItems, ...next }) =>
    items.length === nextItems.length &&
    items.every((item, index) => item.raw === nextItems[index]!.raw) &&
    previous.first === next.first &&
    previous.apart === next.apart &&
    previous.followed === next.followed &&
    previous.width === next.width &&
    previous.definitions === next.definitions
)

function renderListItem(
  item: Tokens.ListItem,
  bullet: string,
  apart: boolean,
  key: string,
  context: BlockContext
): ReactElement {
  const marker = item.task ? (item.checked ? '[x]' : '[ ]') : bullet
  return (
    <Box key={key} marginTop={apart ? 1 : 0}>
      <Box width={marker.length + 1} flexShrink={0}>
        <Text color={context.theme.accent}>{marker} </Text>
      </Box>
      <Box flexDirection="column" flexGrow={1}>
        {item.tokens.filter(isDrawn).map((token, tokenIndex, tokens) => {
          const block = renderBlock(token, `${key}-${tokenIndex}`, {
            ...context,
            width: context.width - marker.length - 1,
          })
          if (!isBelowGap(token, tokens[tokenIndex - 1])) return block
          return (
            <Box key={`${key}-${tokenIndex}`} flexDirection="column" marginTop={1}>
              {block}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

const CodeBlock = memo(function CodeBlock({
  language,
  text,
  width,
}: {
  language: string
  text: string
  width: number
}): ReactElement {
  const theme = useTheme()
  const diagram = layoutDiagram(text, language, width)
  return (
    <Box backgroundColor={theme.surface} paddingX={1} flexDirection="column">
      {language ? <Text dimColor>{expandTabs(language)}</Text> : null}
      <Text color="green">{diagram?.text ?? expandTabs(text)}</Text>
      {diagram?.cutFrom ? <Text dimColor>Cut to fit. Full width: {diagram.cutFrom} columns.</Text> : null}
    </Box>
  )
})

const Table = memo(
  function Table({ token, width }: { token: Tokens.Table; width: number; definitions: string }): ReactElement {
    const theme = useTheme()
    const lines = layoutTable(
      [
        token.header.map((cell) => inlineSpans(cell.tokens, { bold: true })),
        ...token.rows.map((row) => row.map((cell) => inlineSpans(cell.tokens))),
      ],
      token.align,
      width - 2
    )
    return (
      <Box backgroundColor={theme.surface} paddingX={1}>
        <Text wrap="truncate">{lines.map((line) => paintSpans(line, theme)).join('\n')}</Text>
      </Box>
    )
  },
  // Every streamed chunk parses the reply into new tokens. A table with the same source only differs in its links, which
  // can be defined after it.
  (previous, next) =>
    previous.token.raw === next.token.raw && previous.width === next.width && previous.definitions === next.definitions
)

/** Text whose no-break spaces only guide the wrapping, so that copied text has plain ones. */
function Prose({ children, ...style }: { children: string; bold?: boolean; underline?: boolean }): ReactElement {
  return (
    <Transform transform={(line) => line.replaceAll(NO_BREAK_SPACE, ' ')}>
      <Text {...style}>{children}</Text>
    </Transform>
  )
}

/** The punctuation between a space and the code, on either side of it. */
const OPENING = /(?:^|\s)([\p{Ps}\p{Pi}"']*)$/u
const CLOSING = /^(\p{P}*)(?:\s|$)/u

/**
 * Code stands out from the text around it by its background, which needs a space on each side. A no-break space keeps to
 * the line of the code. Where the text has no space of its own, or the line no room, that would cut the code in two.
 */
function padCode(code: string, before: string, after: string, width: number): string {
  const opening = OPENING.exec(before)
  const closing = CLOSING.exec(after)
  const room = width - 2 - stringWidth(`${opening?.[1] ?? ''}${closing?.[1] ?? ''}`)
  const fits = code.split(' ').every((word) => stringWidth(word) <= room)
  return `${opening && fits ? NO_BREAK_SPACE : ' '}${code}${closing && fits ? NO_BREAK_SPACE : ' '}`
}

function renderInline(tokens: readonly Token[], theme: Theme, width: number): string {
  const spans = inlineSpans(tokens)
  const padded = spans.map((span, index) =>
    span.style.code
      ? { ...span, text: padCode(span.text, spans[index - 1]?.text ?? '', spans[index + 1]?.text ?? '', width) }
      : span
  )
  // A `<br>` on a line of its own is three line breaks.
  return paintSpans(padded, theme).replace(/\n{3,}/gu, '\n\n')
}

/** One styled string costs Ink far less to lay out and redraw than an element for each run of text. */
function paintSpans(spans: readonly Span[], theme: Theme): string {
  return spans.map((span) => paintSpan(span, theme)).join('')
}

function paintSpan({ text, style }: Span, theme: Theme): string {
  let paint = chalk
  if (style.bold) paint = paint.bold
  if (style.italic) paint = paint.italic
  if (style.strikethrough) paint = paint.strikethrough
  if (style.underline) paint = paint.underline
  const fewColors = chalk.level === 2
  if (style.color) {
    const color = theme[style.color]
    paint = fewColors ? paint.ansi256(hexToAnsi256(color)) : paint.hex(color)
  }
  if (style.code) {
    paint = fewColors ? paint.bgAnsi256(hexToAnsi256(theme.surface)) : paint.bgHex(theme.surface)
  }
  const escapes = style.href ? hyperlinkEscapes(style.href) : undefined
  return escapes ? `${escapes.open}${paint(text)}${escapes.close}` : paint(text)
}

/** Flattens nested inline Markdown into runs of text that can be measured and wrapped. */
function inlineSpans(tokens: readonly Token[], style: SpanStyle = {}): Span[] {
  return tokens.flatMap((token): Span[] => {
    switch (token.type) {
      case 'strong':
        return inlineSpans((token as Tokens.Strong).tokens, { ...style, bold: true })
      case 'em':
        return inlineSpans((token as Tokens.Em).tokens, { ...style, italic: true })
      case 'del':
        return inlineSpans((token as Tokens.Del).tokens, { ...style, strikethrough: true })
      case 'codespan':
        return [
          { text: expandTabs((token as Tokens.Codespan).text), style: { ...style, color: 'warning', code: true } },
        ]
      case 'link':
        return linkSpans(token as Tokens.Link, style)
      case 'image': {
        const image = token as Tokens.Image
        return [{ text: `[image: ${expandTabs(image.text || image.href)}]`, style: { ...style, color: 'accent' } }]
      }
      case 'checkbox':
        return []
      case 'br':
        return [{ text: '\n', style }]
      case 'html':
        return [{ text: /^<br\s*\/?>$/iu.test(token.raw.trim()) ? '\n' : expandTabs(token.raw), style }]
      case 'text': {
        const text = token as Tokens.Text
        return text.tokens ? inlineSpans(text.tokens, style) : [{ text: expandTabs(text.text), style }]
      }
      default:
        return [{ text: expandTabs('text' in token ? String(token.text) : token.raw), style }]
    }
  })
}

function linkSpans(link: Tokens.Link, style: SpanStyle): Span[] {
  const linkStyle: SpanStyle = { ...style, color: 'accent', underline: true }
  const target = hyperlinkTarget(link.href)
  if (target && hyperlinkEscapes(target)) return inlineSpans(link.tokens, { ...linkStyle, href: target })
  const label = inlineSpans(link.tokens, linkStyle)
  return link.text === link.href ? label : [...label, { text: ` (${expandTabs(link.href)})`, style: linkStyle }]
}

function hyperlinkTarget(href: string): string | undefined {
  try {
    const url = new URL(href)
    return ['http:', 'https:', 'mailto:', 'file:'].includes(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}
