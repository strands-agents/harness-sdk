import type { Key } from '#ink'
import stringWidth from 'string-width'

import {
  commandAssistance,
  isCommand,
  maskCode,
  type CommandToken,
  type LocalCommandSpec,
} from '../ui/chat/commands.js'
import { isNewlineKey } from './keyboard.js'
import { graphemes, sanitizeTerminalText, truncateText } from './text.js'

export const MIN_PROMPT_HEIGHT = 4
export const MIN_PROMPT_ROWS = 2
export const DEFAULT_MAX_PROMPT_ROWS = 8
export const PROMPT_PADDING_WIDTH = 2
// Fixed height shared by command-plus-input, loading, and inline panel states; taller than the resting prompt.
export const COMPOSER_PANEL_HEIGHT = 10

export function composerMaxRows(terminalHeight: number, statusRows = 0): number {
  return Math.max(
    MIN_PROMPT_ROWS,
    Math.min(DEFAULT_MAX_PROMPT_ROWS, Math.floor(terminalHeight) - 10 - Math.max(0, statusRows))
  )
}

export function promptEditorHeight(
  input: string,
  cursor: number,
  width = 80,
  maxRows = DEFAULT_MAX_PROMPT_ROWS,
  hasStatus = false,
  party = false,
  maxHeight = Infinity,
  previewRows = 0
): number {
  const minimumHeight = MIN_PROMPT_HEIGHT + (party ? 2 : 0)
  if (hasStatus) {
    return Math.min(minimumHeight, maxHeight)
  }
  const rows = promptViewport(input, cursor, width - PROMPT_PADDING_WIDTH - 2, Math.max(MIN_PROMPT_ROWS, maxRows))
  return Math.min(maxHeight, Math.max(minimumHeight, previewRows + rows.length + 2))
}

/**
 * A file in the text of a message: a private character that tells which file it is, the label that people read, and an
 * end mark. The editor treats all of it as one character. The same label typed by hand has no such characters.
 */
const FILE_MARKER = /([\u{100000}-\u{10fffc}][^\u{100000}-\u{10fffd}]*\u{10fffd})/gu
const MAX_LABEL_WIDTH = 32

export function fileMarker(id: number, label: string): string {
  const clean = truncateText(label.replace(/[\u{100000}-\u{10fffd}]/gu, ''), MAX_LABEL_WIDTH - 2, true)
  return `${String.fromCodePoint(0x100000 + id)}[${clean}]\u{10fffd}`
}

/** Each file marker in the text once, in order. */
export function fileMarkers(text: string): string[] {
  return [...new Set(text.match(FILE_MARKER))]
}

export function withoutFileMarkers(text: string): string {
  return text.replace(FILE_MARKER, '')
}

/** Invisible after a slash, and one character with it for the editor: the name behind it runs nothing. */
const PLAIN_NAME = '\ufe0e'

/** The text as people and models read it. */
export function readableText(text: string): string {
  return text.replace(FILE_MARKER, (marker) => marker.slice(2, -2)).replace(/([/$])\ufe0e/g, '$1')
}

/** Makes the skills in a long paste, such as a log, plain text: the message box cannot show all of them in color. */
export function plainPaste(text: string, tokensIn: (text: string) => readonly CommandToken[]): string {
  if (text.split('\n').length <= DEFAULT_MAX_PROMPT_ROWS) return text
  // Behind a character of its own, no command or skill is at the start of the message.
  const tokens = tokensIn(`.\n${text}`).map(({ start }) => start - 1)
  return tokens.reduceRight(
    (plain, end) => (end > 1 ? plain.slice(0, end) + PLAIN_NAME + plain.slice(end) : plain),
    text
  )
}

/** What the cursor moves over: characters, and whole file markers. */
export function editorUnits(text: string): string[] {
  return splitFileMarkers(text).flatMap((part, index) => (index % 2 === 1 ? [part] : graphemes(part)))
}

/** The text around the file markers, with the markers at the odd places. */
export function splitFileMarkers(text: string): string[] {
  return text.split(FILE_MARKER)
}

export interface EditorState {
  input: string
  cursor: number
  history: readonly string[]
  historyIndex: number
  draft: string
}

export type InputPhase = 'idle' | 'running'

type InputResult =
  | { state: EditorState; action: 'none' }
  | { state: EditorState; action: 'submit'; prompt: string }
  | { state: EditorState; action: 'cancel' }

export interface PromptViewportRow {
  before: string
  current?: string
  after: string
  /** Where the row has the tokens that run something. */
  tokens?: readonly TextRange[]
}

export interface TextRange {
  readonly start: number
  readonly end: number
}

export function emptyEditor(): EditorState {
  return { input: '', cursor: 0, history: [], historyIndex: 0, draft: '' }
}

export function reduceInput(state: EditorState, character: string, key: Partial<Key>, phase: InputPhase): InputResult {
  if (key.escape && phase === 'running') {
    return { state, action: 'cancel' }
  }
  const characters = editorUnits(state.input)
  if (isNewlineKey(character, key)) {
    return edit(state, characters, state.cursor, state.cursor, ['\n'])
  }
  if (key.return) {
    return submitEditor(state, state.input)
  }
  if (key.upArrow) {
    const lineAbove = verticalCursor(characters, state.cursor, -1)
    if (lineAbove !== undefined) {
      return moveCursor(state, lineAbove)
    }
    if (state.history.length === 0) {
      return { state, action: 'none' }
    }
    const historyIndex = Math.max(0, Math.min(state.historyIndex, state.history.length) - 1)
    const draft = state.historyIndex === state.history.length ? state.input : state.draft
    const input = state.history[historyIndex] ?? ''
    return {
      state: { ...state, input, cursor: editorUnits(input).length, historyIndex, draft },
      action: 'none',
    }
  }
  if (key.downArrow) {
    const lineBelow = verticalCursor(characters, state.cursor, 1)
    if (lineBelow !== undefined) {
      return moveCursor(state, lineBelow)
    }
    if (state.historyIndex >= state.history.length) {
      return { state, action: 'none' }
    }
    const historyIndex = state.historyIndex + 1
    const input = historyIndex === state.history.length ? state.draft : (state.history[historyIndex] ?? '')
    return {
      state: { ...state, input, cursor: editorUnits(input).length, historyIndex },
      action: 'none',
    }
  }
  if (key.leftArrow || ((key.ctrl || key.meta) && character === 'b')) {
    return moveCursor(
      state,
      key.meta || key.super ? previousWord(characters, state.cursor) : Math.max(0, state.cursor - 1)
    )
  }
  if (key.rightArrow || ((key.ctrl || key.meta) && character === 'f')) {
    return moveCursor(
      state,
      key.meta || key.super ? nextWord(characters, state.cursor) : Math.min(characters.length, state.cursor + 1)
    )
  }
  if (key.home || (key.ctrl && character === 'a')) {
    return moveCursor(state, 0)
  }
  if (key.end || (key.ctrl && character === 'e')) {
    return moveCursor(state, characters.length)
  }
  if (key.backspace || key.delete || character === '\u007f') {
    return state.cursor > 0 ? edit(state, characters, state.cursor - 1, state.cursor) : { state, action: 'none' }
  }
  if (key.tab) {
    const suggestions = commandAssistance(state.input)?.completions ?? []
    if (suggestions.length === 1) {
      return { state: completeSuggestion(state, suggestions[0]!), action: 'none' }
    }
    return { state, action: 'none' }
  }
  if (key.ctrl) {
    if (character === 'u') {
      return edit(state, characters, 0, state.cursor)
    }
    if (character === 'k') {
      return edit(state, characters, state.cursor, characters.length)
    }
    if (character === 'w') {
      return edit(state, characters, previousWord(characters, state.cursor), state.cursor)
    }
    return { state, action: 'none' }
  }
  if (key.super) {
    return { state, action: 'none' }
  }
  if (character) {
    const clean = sanitizeTerminalText(character)
    // A file marker comes with a space behind it, and people type one too.
    if (
      clean === ' ' &&
      characters[state.cursor - 1] === ' ' &&
      fileMarkers(characters[state.cursor - 2] ?? '').length
    ) {
      return { state, action: 'none' }
    }
    if (clean) {
      return edit(state, characters, state.cursor, state.cursor, graphemes(clean))
    }
  }
  return { state, action: 'none' }
}

export function reduceInputSequence(
  state: EditorState,
  character: string,
  key: Partial<Key>,
  phase: InputPhase
): InputResult {
  if (!/[\b\u007f]/.test(character)) {
    return reduceInput(state, character, key, phase)
  }

  let current = state
  for (const segment of character.split(/([\b\u007f])/).filter(Boolean)) {
    const result = /[\b\u007f]/.test(segment)
      ? reduceInput(current, '', { delete: true }, phase)
      : reduceInput(current, segment, {}, phase)
    current = result.state
  }
  return { state: current, action: 'none' }
}

export function completeSuggestion(state: EditorState, command: LocalCommandSpec): EditorState {
  const completed = command.replacement ?? `/${command.name} `
  return updateInput(state, completed, command.cursor ?? editorUnits(completed).length)
}

/** The skills that complete the `/name` before the cursor, each as the whole text with only that name replaced. */
export function skillCompletions(
  input: string,
  cursor: number,
  skills: readonly LocalCommandSpec[]
): LocalCommandSpec[] {
  const offset = editorUnits(input).slice(0, cursor).join('').length
  const typed = /(?<![^\s(])\/([^\s/]*)$/.exec(maskCode(input).slice(0, offset))?.[1]
  if (typed === undefined) return []
  const before = input.slice(0, offset - typed.length)
  const after = input.slice(offset)
  const gap = /^[\s.,;:!?)]/.test(after) ? '' : ' '
  const completions = skills
    .filter(({ name }) => name.toLowerCase().startsWith(typed.toLowerCase()))
    .sort((left, right) => Number(right.name === typed) - Number(left.name === typed))
  if (completions.length === 1 && completions[0]?.name === typed) return []
  return completions.map((skill) => ({
    ...skill,
    usage: `/${sanitizeTerminalText(skill.name)}`,
    replacement: `${before}${skill.name}${gap}${after}`,
    cursor: editorUnits(before + skill.name).length + Number(gap === ' ' || after.startsWith(' ')),
  }))
}

export function submitEditor(state: EditorState, input: string): Extract<InputResult, { action: 'submit' | 'none' }> {
  const prompt = input.trim()
  if (!prompt) {
    return { state, action: 'none' }
  }
  const history = state.history.at(-1) === prompt ? [...state.history] : [...state.history, prompt]
  return {
    state: { input: '', cursor: 0, history, historyIndex: history.length, draft: '' },
    action: 'submit',
    prompt,
  }
}

/** Puts a sent message back in the editor, above anything typed since. A command goes below, as it would take that text. */
export function restorePrompt(state: EditorState, prompt: string): EditorState {
  const recalled = browsingHistory(state) && state.input === state.history[state.historyIndex]
  const current = recalled
    ? { ...state, input: state.draft, cursor: editorUnits(state.draft).length, historyIndex: state.history.length }
    : state
  if (!current.input) {
    return updateInput(current, prompt, editorUnits(prompt).length)
  }
  if (isCommand(prompt) && !isCommand(current.input)) {
    return updateInput(current, `${current.input}\n${prompt}`, current.cursor)
  }
  const prefix = prompt ? `${prompt}\n` : ''
  return updateInput(current, prefix + current.input, editorUnits(prefix).length + current.cursor)
}

/** Puts a file marker at the cursor, apart from the words around it. */
export function insertFileMarker(state: EditorState, marker: string): EditorState {
  const characters = editorUnits(state.input)
  const isSpace = (character: string | undefined): boolean => character !== undefined && /^\s/u.test(character)
  const before = state.cursor === 0 || isSpace(characters[state.cursor - 1]) ? '' : ' '
  const after = isSpace(characters[state.cursor]) ? '' : ' '
  return edit(state, characters, state.cursor, state.cursor, [before, marker, after]).state
}

export function removeFileMarker(state: EditorState, marker: string): EditorState {
  const without = (text: string): string => text.replaceAll(`${marker} `, '').replaceAll(marker, '')
  const before = without(editorUnits(state.input).slice(0, state.cursor).join(''))
  return updateInput(state, without(state.input), editorUnits(before).length)
}

export function promptViewport(
  input: string,
  cursor: number,
  width: number,
  maxRows: number = MIN_PROMPT_ROWS
): PromptViewportRow[] {
  return promptLayout(input, cursor, width, maxRows).rows
}

/** The visible prompt rows plus how many wrapped rows the viewport hides above and below them. */
export function promptLayout(
  input: string,
  cursor: number,
  width: number,
  maxRows: number = MIN_PROMPT_ROWS,
  tokens: readonly TextRange[] = []
): { rows: PromptViewportRow[]; hiddenAbove: number; hiddenBelow: number } {
  const safeWidth = Math.max(1, width)
  const characters = editorUnits(input).map((character) =>
    character === '\t' ? ' '.repeat(Math.min(4, safeWidth)) : sanitizeTerminalText(character) || '�'
  )
  const safeCursor = Math.max(0, Math.min(cursor, characters.length))
  const lines: Array<{ start: number; end: number }> = []
  let start = 0
  let columns = 0

  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]!
    if (character === '\n') {
      lines.push({ start, end: index })
      start = index + 1
      columns = 0
      continue
    }

    const characterWidth = stringWidth(readableText(character))
    if (columns > 0 && columns + characterWidth > safeWidth) {
      lines.push({ start, end: index })
      start = index
      columns = 0
    }
    columns += characterWidth
  }
  lines.push({ start, end: characters.length })

  if (safeCursor === characters.length && columns >= safeWidth) {
    lines.push({ start: characters.length, end: characters.length })
  }

  let cursorRow =
    safeCursor === characters.length
      ? lines.length - 1
      : lines.findIndex((line) => {
          if (characters[safeCursor] === '\n') {
            return line.end === safeCursor
          }
          return line.start <= safeCursor && safeCursor < line.end
        })
  if (cursorRow < 0) {
    cursorRow = lines.length - 1
  }

  const unitAt = (offset: number): number => editorUnits(input.slice(0, offset)).length
  const colored = tokens.map(({ start, end }) => ({ start: unitAt(start), end: unitAt(end) }))
  const length = (from: number, to: number): number => characters.slice(from, to).join('').length
  const tokensOf = (line: TextRange): { tokens?: TextRange[] } => {
    const shown = colored.filter(({ start, end }) => start < line.end && end > line.start)
    if (shown.length === 0) return {}
    return {
      tokens: shown.map(({ start, end }) => ({
        start: length(line.start, Math.max(start, line.start)),
        end: length(line.start, Math.min(end, line.end)),
      })),
    }
  }

  const rowCount = Math.max(1, maxRows)
  const viewportStart = Math.max(0, cursorRow - rowCount + 1)
  const rows = lines.slice(viewportStart, viewportStart + rowCount).map((line, index) => {
    if (viewportStart + index !== cursorRow) {
      return {
        before: characters.slice(line.start, line.end).join(''),
        after: '',
        ...tokensOf(line),
      }
    }

    const current = characters[safeCursor]
    const cursorEndsLine = safeCursor >= line.end || current === '\n'
    return {
      before: characters.slice(line.start, cursorEndsLine ? line.end : safeCursor).join(''),
      current: cursorEndsLine ? ' ' : (current ?? ' '),
      after: cursorEndsLine ? '' : characters.slice(safeCursor + 1, line.end).join(''),
      ...tokensOf(line),
    }
  })
  return { rows, hiddenAbove: viewportStart, hiddenBelow: Math.max(0, lines.length - viewportStart - rows.length) }
}

function edit(
  state: EditorState,
  characters: readonly string[],
  start: number,
  end: number,
  insertion: readonly string[] = []
): InputResult {
  const prefix = [...characters.slice(0, start), ...insertion].join('')
  const next = prefix + characters.slice(end).join('')
  return {
    state: updateInput(state, next, editorUnits(prefix).length),
    action: 'none',
  }
}

// Editing a recalled entry leaves the unsent draft intact; navigating away discards the edit.
function updateInput(state: EditorState, input: string, cursor: number): EditorState {
  if (browsingHistory(state)) {
    return { ...state, input, cursor }
  }
  return {
    ...state,
    input,
    cursor,
    historyIndex: state.history.length,
    draft: input,
  }
}

/** Whether the editor shows a history entry rather than the unsent draft. */
export function browsingHistory(state: EditorState): boolean {
  return state.historyIndex < state.history.length
}

/** The cursor one logical line up or down at the same column, or undefined on the first or last line. */
function verticalCursor(characters: readonly string[], cursor: number, direction: -1 | 1): number | undefined {
  const lineStart = logicalLineStart(characters, cursor)
  const column = cursor - lineStart
  if (direction === -1) {
    return lineStart === 0 ? undefined : Math.min(logicalLineStart(characters, lineStart - 1) + column, lineStart - 1)
  }
  const lineEnd = characters.indexOf('\n', cursor)
  if (lineEnd < 0) return undefined
  const nextEnd = characters.indexOf('\n', lineEnd + 1)
  return Math.min(lineEnd + 1 + column, nextEnd < 0 ? characters.length : nextEnd)
}

function logicalLineStart(characters: readonly string[], index: number): number {
  return index <= 0 ? 0 : characters.lastIndexOf('\n', index - 1) + 1
}

function moveCursor(state: EditorState, cursor: number): InputResult {
  return { state: { ...state, cursor }, action: 'none' }
}

function previousWord(characters: readonly string[], cursor: number): number {
  let index = cursor
  while (index > 0 && /^\s/u.test(characters[index - 1]!)) {
    index--
  }
  while (index > 0 && !/^\s/u.test(characters[index - 1]!)) {
    index--
  }
  return index
}

function nextWord(characters: readonly string[], cursor: number): number {
  let index = cursor
  while (index < characters.length && !/^\s/u.test(characters[index]!)) {
    index++
  }
  while (index < characters.length && /^\s/u.test(characters[index]!)) {
    index++
  }
  return index
}
