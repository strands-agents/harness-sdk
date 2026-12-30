import type { Key } from '#ink'
import stringWidth from 'string-width'
import { graphemes, sanitizeTerminalText } from '../terminal/text.js'
import type { ChatPanelRow } from './chat/types.js'
import type { ModelPanelFocus } from './interaction.js'

/** The change a key makes to a single-line panel query, or `undefined` when the key does not edit it. */
export function queryEdit(character: string, key: Partial<Key>, newline = ''): ((query: string) => string) | undefined {
  if (key.backspace || key.delete || character === '\u007f') {
    return (query) => graphemes(query).slice(0, -1).join('')
  }
  if (key.ctrl && character === 'u') return (): string => ''
  if (key.ctrl || key.meta || key.super || !character) return undefined
  const clean = sanitizeTerminalText(character).replaceAll('\n', newline).replaceAll('\t', '')
  return clean ? (query): string => query + clean : undefined
}

/** What a panel can ask the chat to do. */
export interface PanelActions {
  close(): void
  focus(area: ModelPanelFocus): void
  select(index: number): void
  setFilter(filter: string): void
  setQuery(edit: (query: string) => string): void
  activate(row: ChatPanelRow | string): void
  /** Scrolls the text of a panel that shows more than fits. */
  scroll(key: Partial<Key>): void
  openDetails(name: string): void
  retryMcpServer(name: string): void
  selectProfile(index: number): void
  activateProfile(value: string): void
  editNumber(row: ChatPanelRow, edit: (digits: string) => string | undefined): void
  saveNumber(row: ChatPanelRow): void
  /** Whether there were unsaved digits to drop. */
  dropNumber(): boolean
  editAgentName(character: string, key: Partial<Key>): void
  toggleVoiceMute(): void
  openProject(): void
  copyError(): void
  fixError(): void
  setUpModel(): void
}

type Run = (actions: PanelActions) => void

/** Without a `label`, a key works but the hint line does not name it. */
interface PanelAct {
  label?: string
  run: Run
}

export interface PanelShortcut {
  /** Absent for a key that the hint line does not name. */
  hint?: PanelHint
  matches(character: string, key: Partial<Key>): boolean
  run(actions: PanelActions, key: Partial<Key>): void
}

/** What the keys do in one area; a key that does nothing there is left out. */
export interface PanelAreaKeys {
  id: ModelPanelFocus
  /** Tab skips an area with nothing to focus. */
  empty?: boolean
  move?: {
    label?: string
    /** Takes ←→ too, for choices that are not one column. */
    grid?: boolean
    keys?: string
    scrolls?: boolean
    run(key: Partial<Key>, actions: PanelActions): void
  }
  /** ←→ on the highlighted row. */
  adjust?: { label?: string; keys?: string; run(direction: -1 | 1, actions: PanelActions): void }
  act?: PanelAct
  /** What Space does where it differs from Enter. */
  space?: PanelAct
  shortcuts?: readonly PanelShortcut[]
  /** Names keys that the chat or a text field reads itself. */
  otherHints?: readonly PanelHint[]
  /** A text field with the keyboard: it is offered each key but Esc, Enter, and Tab first, and says whether it took it. */
  field?(character: string, key: Partial<Key>, actions: PanelActions): boolean
  /** What Tab does to reach the area, where that is more than moving the focus. */
  enter?: Run
}

export interface PanelSearch {
  query: string
  /** Whether the query leaves rows to go to. */
  results: boolean
  /** Whether ↑ on the highlighted row of the list returns to the field. */
  atTop: boolean
  /** Where Esc goes from the field. */
  afterClear: ModelPanelFocus
}

/** One panel's keys as they are now: `handlePanelKey` runs them and `panelHints` names them. */
export interface PanelKeys {
  areas: readonly PanelAreaKeys[]
  focus: ModelPanelFocus
  /** The search field of the `models` area. */
  search?: PanelSearch
  back: PanelAct
  /** Enter leaves too, in a panel with nothing to act on. */
  enterLeaves?: boolean
}

/** The list, or its search field while it has no rows to highlight. */
export const panelListFocus = (rows: readonly unknown[]): ModelPanelFocus => (rows.length ? 'models' : 'search')

const focusedArea = ({ areas, focus }: PanelKeys): PanelAreaKeys | undefined => areas.find(({ id }) => id === focus)

const focusResults = ({ search }: PanelKeys, actions: PanelActions): void => {
  if (search?.results) actions.focus('models')
}

function goBack({ search, focus, back }: PanelKeys, actions: PanelActions): void {
  if (!search || (!search.query && focus !== 'search')) return back.run(actions)
  actions.setQuery(() => '')
  if (focus === 'search') actions.focus(search.afterClear)
}

/** Goes to the next area that is not empty, in reading order and wrapping around. */
function changeArea({ areas, focus, search }: PanelKeys, direction: -1 | 1, actions: PanelActions): void {
  const current = focus === 'search' ? 'models' : focus
  const stops = areas.filter(({ id, empty }) => id === current || !empty)
  const index = stops.findIndex(({ id }) => id === current)
  const next = stops.at((index + direction) % stops.length)
  if (!next || next.id === current) return
  if (next.enter) return next.enter(actions)
  actions.focus(next.id === 'models' && search && !search.results ? 'search' : next.id)
}

function act(keys: PanelKeys, actions: PanelActions): void {
  if (keys.focus === 'search') return focusResults(keys, actions)
  const action = focusedArea(keys)?.act
  if (action) action.run(actions)
  else if (keys.enterLeaves) keys.back.run(actions)
}

function move(keys: PanelKeys, key: Partial<Key>, actions: PanelActions): void {
  if (keys.focus === 'search') {
    if (key.downArrow) focusResults(keys, actions)
    return
  }
  if (key.upArrow && keys.focus === 'models' && keys.search?.atTop) return actions.focus('search')
  focusedArea(keys)?.move?.run(key, actions)
}

function adjust(keys: PanelKeys, key: Partial<Key>, actions: PanelActions): void {
  const area = focusedArea(keys)
  if (area?.adjust) area.adjust.run(key.leftArrow ? -1 : 1, actions)
  else if (area?.move?.grid) area.move.run(key, actions)
}

/** A key that types. Outside the search field, Space acts, `/` goes to the field, and a key that edits does nothing. */
function typeKey(keys: PanelKeys, character: string, key: Partial<Key>, actions: PanelActions): void {
  const searching = keys.focus === 'search'
  if (!searching) {
    if (key.backspace || key.delete || key.ctrl || key.meta || key.super || character === '\u007f') return
    const area = focusedArea(keys)
    // A held Space can arrive as several at once.
    if (/^ +$/u.test(character)) return (area?.space ?? area?.act)?.run(actions)
  }
  if (!keys.search) return
  const slash = !searching && character.startsWith('/')
  const edit = queryEdit(slash ? character.slice(1) : character, key)
  if (slash || edit) actions.focus('search')
  if (edit) actions.setQuery(edit)
}

/** ↑↓, Page Up/Down, Home, and End. */
export const isMoveKey = (key: Partial<Key>): boolean =>
  Boolean(key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.home || key.end)

/** Runs what a key does in the panel that `keys` describes; the rules are in `strands-cli/AGENTS.md`. */
export function handlePanelKey(character: string, key: Partial<Key>, keys: PanelKeys, actions: PanelActions): void {
  const area = focusedArea(keys)
  const shortcut = area?.shortcuts?.find(({ matches }) => matches(character, key))
  if (shortcut) return shortcut.run(actions, key)
  if (key.escape) return goBack(keys, actions)
  if (key.tab) return changeArea(keys, key.shift ? -1 : 1, actions)
  if (key.return) return act(keys, actions)
  if (area?.field?.(character, key, actions)) return
  if (isMoveKey(key)) return move(keys, key, actions)
  if (key.leftArrow || key.rightArrow) return adjust(keys, key, actions)
  typeKey(keys, character, key, actions)
}

const hint = (keys: string, action: { label?: string } | undefined, scrolls = false): PanelHint[] =>
  action?.label ? [{ keys, label: action.label, scrolls }] : []

/** What the keys do right now, in the order of the rules in `strands-cli/AGENTS.md`. */
export function panelHints(keys: PanelKeys): PanelHint[] {
  const { areas, focus, search, back } = keys
  const tab = areas.filter(({ empty }) => !empty).length > 1 ? [{ keys: 'Tab', label: 'section' }] : []
  const cleared = search?.query ? 'clear search' : undefined
  if (search && focus === 'search') {
    return [
      ...(search.results ? [{ keys: '↓/Enter', label: 'results' }] : []),
      ...tab,
      { keys: 'Esc', label: cleared ?? 'leave search' },
    ]
  }
  const { move, adjust, act, space, shortcuts = [], otherHints = [] } = focusedArea(keys) ?? {}
  return [
    ...hint(move?.keys ?? (move?.grid ? '↑↓←→' : '↑↓'), move, move?.scrolls),
    ...hint(adjust?.keys ?? '←→', adjust),
    ...hint('Enter', act),
    ...hint('Space', space),
    ...tab,
    ...(search ? [{ keys: '/', label: 'or type to search', optional: true }] : []),
    ...otherHints,
    ...shortcuts.flatMap((shortcut) => shortcut.hint ?? []),
    ...hint('Esc', back.label && cleared ? { label: cleared } : back),
  ]
}

export interface PanelHint {
  keys: string
  label: string
  /** What stays of the label when the line is too long; otherwise nothing does. */
  short?: string
  /** Left out first when the line is too long. */
  optional?: boolean
  /** Shown only while the text it scrolls does not fit. */
  scrolls?: boolean
}

/**
 * The hint line, cut to `width`: optional hints go first, last one first. Then the keys that explain themselves lose
 * their labels, or shorten them, before the others: Tab, then the arrows and on to the right.
 */
export function panelHintLine(hints: readonly PanelHint[], width: number): string {
  const text = ({ keys, label }: PanelHint): string => (label ? `${keys} ${label}` : keys)
  const shown = [...hints]
  for (;;) {
    const line = shown.map(text).join(' · ')
    if (stringWidth(line) <= width) return line
    const optional = shown.map((hint) => hint.optional === true).lastIndexOf(true)
    if (optional >= 0) {
      shown.splice(optional, 1)
      continue
    }
    const labeled = shown.filter(({ label, short = '' }) => label !== short)
    const next = labeled.find(({ keys }) => keys === 'Tab') ?? labeled[0]
    if (!next) return line
    shown[shown.indexOf(next)] = { ...next, label: next.short ?? '' }
  }
}
