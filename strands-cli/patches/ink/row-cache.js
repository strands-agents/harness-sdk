import stringWidth from 'string-width'
import { ansiCodesToString, diffAnsiCodes, reduceAnsiCodesIncremental, tokenize } from '@alcalzone/ansi-tokenize'

const INVISIBLE = /^\p{Default_Ignorable_Code_Point}+$/u
const NO_STYLES = []

/** Keeps what the last two frames asked for, so its size follows the texts on screen. */
class FrameMap {
  #current = new Map()
  #previous = new Map()

  get(key, create) {
    let value = this.#current.get(key)
    if (value === undefined) {
      value = this.#previous.get(key) ?? create(key)
      this.#current.set(key, value)
    }
    return value
  }

  endFrame() {
    this.#previous = this.#current
    this.#current = new Map()
  }

  get size() {
    return this.#current.size + this.#previous.size
  }
}

// Cells with the same styles share one array, so comparing two neighbors is an identity check.
const styleSets = new FrameMap()
const transitions = new WeakMap()
const cells = new FrameMap()
const rows = new FrameMap()
const widths = new FrameMap()

const transition = (from, to) => {
  if (from === to) return ''
  let targets = transitions.get(from)
  if (!targets) transitions.set(from, (targets = new WeakMap()))
  let codes = targets.get(to)
  if (codes === undefined) targets.set(to, (codes = ansiCodesToString(diffAnsiCodes(from, to))))
  return codes
}

const sharedStyles = (codes) =>
  codes.length === 0 ? NO_STYLES : styleSets.get(codes.map(({ code }) => code).join(''), () => codes)

const readCells = (text) => {
  const result = []
  let codes = NO_STYLES
  for (const token of tokenize(text)) {
    if (token.type === 'ansi') {
      codes = sharedStyles(reduceAnsiCodesIncremental(codes, [token]))
    } else if (token.type === 'char' && !INVISIBLE.test(token.value)) {
      const columns = stringWidth(token.value)
      result.push({ ...token, styles: codes, columns, width: Math.max(1, columns) })
    }
  }
  return result
}

/** The cells a row of styled text fills, without standalone invisible characters. */
export const getCells = (row) => cells.get(row, readCells)

export const cellsToString = (row) => {
  let text = ''
  let styles = NO_STYLES
  for (const cell of row) {
    text += transition(styles, cell.styles) + cell.value
    styles = cell.styles
  }
  return text + transition(styles, NO_STYLES)
}

/** The rows of a text, each with the styles that were open at its start. */
export const getRows = (text) =>
  rows.get(text, () => {
    const split = [[]]
    for (const cell of readCells(text)) {
      if (cell.value === '\n') split.push([])
      else split.at(-1).push(cell)
    }
    return split.map(cellsToString)
  })

export const getWidestRow = (text) =>
  widths.get(text, () => text.split('\n').reduce((widest, row) => Math.max(widest, stringWidth(row)), 0))

export const endFrame = () => {
  for (const cache of [styleSets, cells, rows, widths]) cache.endFrame()
}

export const cachedRows = () => cells.size + rows.size + widths.size + styleSets.size
