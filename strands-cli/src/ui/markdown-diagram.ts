import stringWidth from 'string-width'
import type { TokenizerAndRendererExtension } from 'marked'

import { expandTabs, truncateText, wrapWords } from '../terminal/text.js'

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

function isDrawn(line: string): boolean {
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
    const drawn = isDrawn(text)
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
  return isDrawn(line) || BOX_CHARACTER.test(line) || /^ {2,}\S/u.test(line)
}

/** The name next to a connector or at the root of a tree, rather than a sentence that introduces the diagram. */
function isLabel(line: string, neighbor: string): boolean {
  if (!CONNECTORS.test(neighbor) && !BRANCH.test(neighbor)) return false
  return /^\.\/?$/u.test(line.trim()) || (/[\p{L}\p{N}]/u.test(line) && !/[.:!?,;][*_]*\s*$/u.test(line))
}
