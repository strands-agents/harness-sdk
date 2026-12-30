import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { type DOMElement, type Key } from '#ink'
import elementText from '#ink/element-text'
import {
  selectScreenText,
  type MouseInput,
  type ScreenSelection,
  type ScreenSelectionSegment,
} from '../../terminal/mouse-input.js'
import { sanitizeTerminalText } from '../../terminal/text.js'
import { elementBounds, mouseScrollDirection } from '../interaction.js'

const WHEEL_ROWS = 3
const DRAG_INTERVAL_MS = 40
const MAX_EDGE_ROWS = 4
const NO_BUTTON = 3
/** Set for the wheel and for the buttons past the third. */
const EXTRA_BUTTONS = 64 | 128
const NO_SELECTION: readonly ScreenSelectionSegment[] = []

type Point = Pick<MouseInput, 'column' | 'row'>
type ElementBounds = NonNullable<ReturnType<typeof elementBounds>>

export interface TranscriptScrollState {
  /** The first content row on screen, or `undefined` to follow the end. */
  readonly top: number | undefined
  /** A drag is selecting, so the transcript keeps the content it had when the drag began. */
  readonly held: boolean
  /** The selected text on screen, in content rows. */
  readonly selection: readonly ScreenSelectionSegment[]
}

interface TranscriptDrag {
  /** In content rows and columns, counted from 1 like a mouse report. */
  readonly anchor: Point
  readonly press: Point
  readonly width: number
  pointer: Point
  /** The edge rows scroll only a pointer that came from elsewhere, so a line at the edge can be selected on its own. */
  leftPressRow: boolean
  /** Rows seen so far, contiguous from content row `first`. Rows that scroll out of view stay here for the copy. */
  first: number
  lines: string[]
  /** The rows on screen when `lines` was last filled. */
  visible: { top: number; height: number }
  applied: Point
  timer: ReturnType<typeof setInterval> | undefined
  /** Output arrived during the drag. */
  outdated: boolean
}

const boxChildren = (element: DOMElement): DOMElement[] =>
  element.childNodes.filter(
    (child): child is DOMElement => child.nodeName === 'ink-box' && child.style.position !== 'absolute'
  )

export interface RowAnchor {
  readonly element: DOMElement
  /** The row inside `element`; negative when the element starts below it. */
  readonly row: number
}

/** The elements that hold content row `row`, or the first ones below it when it is a gap, innermost first. */
export function anchorsAtRow(content: DOMElement, row: number): RowAnchor[] {
  const anchors: RowAnchor[] = [{ element: content, row }]
  let element = content
  let offset = row
  while (offset >= 0) {
    const child = boxChildren(element).find(({ yogaNode }) => {
      const height = yogaNode?.getComputedHeight() ?? 0
      return height > 0 && yogaNode!.getComputedTop() + height > offset
    })
    if (!child) break
    offset -= child.yogaNode!.getComputedTop()
    element = child
    anchors.unshift({ element, row: offset })
  }
  return anchors
}

/** The row of `element` inside `content`, or `undefined` once it is unmounted. */
export function rowWithin(element: DOMElement, content: DOMElement): number | undefined {
  let row = 0
  for (let current: DOMElement | undefined = element; current !== content; current = current.parentNode) {
    if (!current?.yogaNode) return undefined
    row += current.yogaNode.getComputedTop()
  }
  return row
}

const topRow = (viewport: DOMElement): number => {
  const [content] = boxChildren(viewport)
  return content?.yogaNode ? 0 - content.yogaNode.getComputedTop() : 0
}

const visibleLines = (viewport: DOMElement): string[] =>
  sanitizeTerminalText(elementText(viewport))
    .split('\n')
    .map((line) => line.trimEnd())

/** Rows to scroll while the pointer is held at an edge or past it, faster the further out it is. */
function edgeRows({ pointer, leftPressRow }: TranscriptDrag, { top, height }: ElementBounds): number {
  const row = pointer.row - 1 - top
  const past = row <= 0 ? row - 1 : row >= height - 1 ? row - height + 2 : 0
  if (!leftPressRow && row >= 0 && row < height) return 0
  return Math.max(-MAX_EDGE_ROWS, Math.min(MAX_EDGE_ROWS, past))
}

function selectRows(drag: TranscriptDrag, focus: Point, from: number, to: number): ScreenSelection | undefined {
  const [start, end] = [drag.anchor, focus].sort((left, right) => left.row - right.row || left.column - right.column)
  if (start!.row > to || end!.row < from) return undefined
  const base = Math.max(from, drag.first + 1)
  const selected = selectScreenText(
    drag.lines.slice(base - drag.first - 1, to - drag.first),
    start!.row < base ? { column: 1, row: 1 } : { column: start!.column, row: start!.row - base + 1 },
    end!.row > to ? { column: drag.width, row: to - base + 1 } : { column: end!.column, row: end!.row - base + 1 }
  )
  return (
    selected && {
      text: selected.text,
      segments: selected.segments.map((segment) => ({ ...segment, row: segment.row + base - 1 })),
    }
  )
}

/** Where the transcript is scrolled to, and the drag that selects its text. */
export class TranscriptScroll {
  private readonly _copyText: (text: string) => void
  private readonly _listeners = new Set<() => void>()
  private _state: TranscriptScrollState = { top: undefined, held: false, selection: NO_SELECTION }
  private _viewport: DOMElement | undefined
  private _deck: DOMElement | undefined
  private _maximum = 0
  private _drag: TranscriptDrag | undefined
  /** The drag was cancelled with the button still down; its release is not a click. */
  private _ignoreRelease = false

  constructor(copyText: (text: string) => void) {
    this._copyText = copyText
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener)
    return () => this._listeners.delete(listener)
  }

  readonly getState = (): TranscriptScrollState => this._state

  readonly setViewport = (element: DOMElement | null): void => {
    this._viewport = element ?? undefined
  }

  readonly setDeck = (element: DOMElement | null): void => {
    this._deck = element ?? undefined
  }

  /**
   * Takes the furthest `top` that fills the viewport, and how far the text at the current one moved. A view that
   * reaches the furthest row follows the end again.
   */
  readonly measured = (maximum: number, shift: number): void => {
    this._maximum = maximum
    if (this._state.top === undefined) return
    if (shift !== 0) this.cancel()
    this._moveTo(this._state.top + shift)
  }

  readonly follow = (): void => this._update({ top: undefined })

  readonly scroll = (direction: -1 | 1, rows = WHEEL_ROWS): void =>
    this._moveTo((this._state.top ?? this._maximum) + direction * rows)

  /** Scrolls for a key that scrolls the transcript; Home and End do so alone only while `plainEnds` is set. */
  scrollKey(key: Key, page: number, plainEnds = false): boolean {
    if (key.home || key.end) {
      if (!key.ctrl && !plainEnds) return false
      if (key.home) this._moveTo(0)
      else this.follow()
      return true
    }
    if (key.pageUp || key.pageDown) {
      this.scroll(key.pageUp ? -1 : 1, page)
      return true
    }
    if (!key.ctrl || !(key.upArrow || key.downArrow)) return false
    this.scroll(key.upArrow ? -1 : 1)
    return true
  }

  contains(mouse: Point): boolean {
    const bounds = this._visibleBounds()
    if (!bounds) return false
    const row = mouse.row - 1
    return row >= bounds.top && row < bounds.top + bounds.height && mouse.column <= bounds.left + bounds.width + 1
  }

  get dragging(): boolean {
    return this._drag !== undefined
  }

  /** Starts a selection where the left button went down. */
  press(mouse: MouseInput): void {
    const bounds = this._visibleBounds()
    if (!this._viewport || !bounds) return
    const top = topRow(this._viewport)
    const lines = visibleLines(this._viewport)
    this._drag = {
      anchor: { column: mouse.column - bounds.left, row: top + mouse.row - bounds.top },
      press: mouse,
      width: bounds.width,
      pointer: mouse,
      leftPressRow: false,
      first: top,
      lines,
      visible: { top, height: bounds.height },
      applied: mouse,
      timer: undefined,
      outdated: false,
    }
    this._update({ held: true, selection: NO_SELECTION })
  }

  /** Takes the reports that belong to a drag. Returns whether the report is handled. */
  handleMouse(mouse: MouseInput): boolean {
    const scroll = mouseScrollDirection(mouse)
    const drag = this._drag
    if (!drag) {
      if (!this._ignoreRelease || scroll !== undefined || mouse.action === 'move') return false
      this._ignoreRelease = false
      return mouse.action === 'release'
    }
    const button = mouse.button & 3
    const otherButton = button === 1 || button === 2 || (mouse.button & EXTRA_BUTTONS) !== 0
    if (mouse.action !== 'move' && scroll === undefined && otherButton) return true
    if (mouse.action === 'press' && scroll === undefined) {
      this.cancel()
      this._ignoreRelease = false
      return false
    }
    if (mouse.action === 'move' && button === NO_BUTTON) {
      this._finish(drag)
      return true
    }
    drag.pointer = mouse
    drag.leftPressRow ||= mouse.row !== drag.press.row
    if (mouse.action === 'release') return this._finish(drag)
    if (scroll !== undefined) this.scroll(scroll)
    drag.timer ??= setInterval(() => this._followPointer(drag), DRAG_INTERVAL_MS)
    return true
  }

  /** Reads the rows a scroll brought into view. Runs once the scrolled layout is computed. */
  committed(): void {
    if (this._drag) this._extend(this._drag)
  }

  /** The turns changed: a finished selection no longer marks the text that it copied. */
  contentChanged(): void {
    if (this._drag) this._drag.outdated = true
    else this.clearSelection()
  }

  clearSelection(): void {
    if (this._state.selection.length > 0) this._update({ selection: NO_SELECTION })
  }

  cancel(): void {
    if (this._drag) {
      this._release()
      this._ignoreRelease = true
    }
    this.clearSelection()
  }

  /** The transcript without the rows that the command palette or a panel covers. */
  private _visibleBounds(): ElementBounds | undefined {
    const bounds = this._viewport && elementBounds(this._viewport)
    const deck = this._deck && elementBounds(this._deck)
    if (!bounds || !deck) return bounds
    return { ...bounds, height: Math.max(0, Math.min(bounds.height, deck.top - bounds.top)) }
  }

  private _release(): void {
    clearInterval(this._drag?.timer)
    this._drag = undefined
    this._update({ held: false })
  }

  private _finish(drag: TranscriptDrag): boolean {
    const focus = this._extend(drag)
    if (this._drag !== drag) return true
    const selected = focus && selectRows(drag, focus, drag.first + 1, drag.first + drag.lines.length)
    this._release()
    if (drag.outdated || !selected) this.clearSelection()
    if (selected) this._copyText(selected.text)
    return selected !== undefined
  }

  private _followPointer(drag: TranscriptDrag): void {
    const bounds = this._visibleBounds()
    if (!bounds) {
      this.cancel()
      return
    }
    const rows = edgeRows(drag, bounds)
    const { top } = this._state
    if (rows !== 0) this.scroll(rows < 0 ? -1 : 1, Math.abs(rows))
    // A scroll extends the selection when it is committed.
    if (this._state.top === top && drag.pointer !== drag.applied) this._extend(drag)
  }

  /** Extends the selection to the pointer, and returns where that is in the content. */
  private _extend(drag: TranscriptDrag): Point | undefined {
    const bounds = this._visibleBounds()
    if (!this._viewport || !bounds || bounds.width !== drag.width) {
      this.cancel()
      return undefined
    }
    const top = topRow(this._viewport)
    if ((top !== drag.visible.top || bounds.height !== drag.visible.height) && !this._readRows(drag, top, bounds)) {
      this.cancel()
      return undefined
    }
    drag.applied = drag.pointer
    const row = drag.pointer.row - bounds.top
    const focus =
      row > bounds.height
        ? { column: drag.width, row: top + bounds.height }
        : { column: drag.pointer.column - bounds.left, row: top + Math.max(1, row) }
    const selected = selectRows(drag, focus, top + 1, top + bounds.height)
    this._update({ selection: selected?.segments ?? NO_SELECTION })
    return focus
  }

  /** Adds the rows on screen to the ones already read. Returns false when they do not join up. */
  private _readRows(drag: TranscriptDrag, top: number, { height }: ElementBounds): boolean {
    const end = drag.first + drag.lines.length
    if (top > end || top + height < drag.first) return false
    if (top < drag.first || top + height > end) {
      const lines = visibleLines(this._viewport!)
      drag.lines = [
        ...lines.slice(0, Math.max(0, drag.first - top)),
        ...drag.lines,
        ...lines.slice(Math.min(lines.length, end - top)),
      ]
      drag.first = Math.min(drag.first, top)
    }
    drag.visible = { top, height }
    return true
  }

  private _moveTo(row: number): void {
    const drag = this._drag
    // A drag moves at most one screen past what it has read, so the copy has no gap.
    const lowest = drag ? Math.max(0, drag.first - drag.visible.height) : 0
    const highest = drag ? drag.first + drag.lines.length : this._maximum
    const top = Math.max(lowest, Math.min(highest, row))
    this._update({ top: top >= this._maximum ? undefined : top })
  }

  private _update(change: Partial<TranscriptScrollState>): void {
    const next = { ...this._state, ...change }
    if (
      next.top === this._state.top &&
      next.held === this._state.held &&
      (next.selection === this._state.selection || next.selection.length + this._state.selection.length === 0)
    )
      return
    this._state = next
    for (const listener of this._listeners) listener()
  }
}

/** The scroll position of the transcript. A change of `screen` drops the drag, a change of `content` the highlight. */
export function useTranscriptScroll(
  copyText: (text: string) => void,
  screen: readonly unknown[],
  content: readonly unknown[]
): [TranscriptScroll, TranscriptScrollState] {
  const [scroll] = useState(() => new TranscriptScroll(copyText))
  const state = useSyncExternalStore(scroll.subscribe, scroll.getState)
  useLayoutEffect(() => scroll.committed(), [scroll, state.top])
  useLayoutEffect(() => scroll.cancel(), [scroll, ...screen])
  useLayoutEffect(() => scroll.contentChanged(), [scroll, ...content])
  useEffect((): (() => void) => () => scroll.cancel(), [scroll])
  return [scroll, state]
}
