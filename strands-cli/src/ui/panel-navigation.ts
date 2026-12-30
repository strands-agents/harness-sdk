import type { Key } from '#ink'
import stringWidth from 'string-width'
import { graphemes, sanitizeTerminalText } from '../terminal/text.js'

/** What a key means in every slash panel; the rules are in `strands-cli/AGENTS.md`. */
export type PanelIntent =
  | { type: 'back' }
  | { type: 'area'; direction: -1 | 1 }
  | { type: 'act' }
  | { type: 'move' }
  | { type: 'adjust'; direction: -1 | 1 }
  | { type: 'search'; edit?: (query: string) => string }

/** `searching` is whether the search field has the keyboard, where Space and `/` are text. */
export function panelIntent(character: string, key: Partial<Key>, searching = false): PanelIntent | undefined {
  if (key.escape) return { type: 'back' }
  if (key.tab) return { type: 'area', direction: key.shift ? -1 : 1 }
  if (key.return) return { type: 'act' }
  if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.home || key.end) return { type: 'move' }
  if (key.leftArrow || key.rightArrow) return { type: 'adjust', direction: key.leftArrow ? -1 : 1 }
  if (!searching) {
    if (character === ' ') return { type: 'act' }
    if (character === '/') return { type: 'search' }
    if (key.backspace || key.delete || key.ctrl || character === '\u007f') return undefined
  }
  const edit = queryEdit(character, key)
  return edit && { type: 'search', edit }
}

/** The change a key makes to a single-line panel query, or `undefined` when the key does not edit it. */
export function queryEdit(character: string, key: Partial<Key>, newline = ''): ((query: string) => string) | undefined {
  if (key.backspace || key.delete || character === '\u007f') {
    return (query) => graphemes(query).slice(0, -1).join('')
  }
  if (key.ctrl && character === 'u') return (): string => ''
  if (key.ctrl || key.meta || key.super || !character) return undefined
  const clean = sanitizeTerminalText(character).replaceAll('\n', newline)
  return clean ? (query): string => query + clean : undefined
}

export interface PanelArea<Id extends string> {
  id: Id
  /** An area with nothing to focus is skipped. */
  empty?: boolean
}

/** The area Tab (`1`) or Shift+Tab (`-1`) goes to, in reading order and wrapping around. */
export function nextPanelArea<Id extends string>(areas: readonly PanelArea<Id>[], current: Id, direction: -1 | 1): Id {
  const index = areas.findIndex((area) => area.id === current)
  const ordered = [...areas.slice(index + 1), ...areas.slice(0, Math.max(0, index))]
  const candidates = ordered.filter((area) => !area.empty)
  return (direction === 1 ? candidates[0] : candidates.at(-1))?.id ?? current
}

export interface PanelHint {
  keys: string
  label: string
  /** Left out first when the line is too long. */
  optional?: boolean
}

/** The hint line, cut to `width`: optional hints go first, last one first, then the labels. */
export function panelHintLine(hints: readonly PanelHint[], width: number): string {
  const line = (shown: readonly PanelHint[]): string => shown.map(({ keys, label }) => `${keys} ${label}`).join(' · ')
  const shown = [...hints]
  while (stringWidth(line(shown)) > width) {
    const last = shown.map((hint) => hint.optional === true).lastIndexOf(true)
    if (last < 0) return shown.map(({ keys }) => keys).join(' · ')
    shown.splice(last, 1)
  }
  return line(shown)
}
