import { sanitizeTerminalText, wrapWords } from '../terminal/text.js'
import { type DOMElement, type Key } from '#ink'
import stringWidth from 'string-width'
import {
  type ChatControllerApi,
  type ChatModelPanel,
  type ChatPanel,
  type ChatPanelRow,
  type ChatPanelSlider,
  type ChatSnapshot,
} from './chat/controller.js'
import { AWS_PROFILE_TOGGLE, awsProfileValue, VOICE_CHECK } from './chat/panel-state.js'
import { listedBackgroundTasks } from './chat/state.js'
import { chatActivity } from './chat/turn-status.js'
import { resolveModelTarget } from '../model/selection.js'
import { COMPOSER_PANEL_HEIGHT, MIN_PROMPT_HEIGHT } from '../terminal/composer.js'
import { type MouseInput } from '../terminal/mouse-input.js'

function errorPanelMessage(panel: ChatPanel): string {
  return [panel.body, ...panel.rows.map((row) => row.description || row.label)]
    .filter(Boolean)
    .join('\n')
    .replaceAll('\t', '    ')
    .replaceAll('\r', '')
    .replace(/\n[ ]*(?:\n[ ]*)+/g, '\n')
}

export function errorPanelText(panel: ChatPanel): string {
  return sanitizeTerminalText([panel.title, errorPanelMessage(panel)].filter(Boolean).join('\n'))
}

export function errorPanelLayout(
  panel: ChatPanel,
  width: number,
  maxHeight = 10
): { lines: string[]; height: number; contentHeight: number; maxScroll: number } {
  const lines = wrapWords(errorPanelMessage(panel), Math.max(1, width - 4))
  const height = Math.min(Math.max(1, maxHeight), lines.length + 3)
  const contentHeight = Math.max(1, height - 3)
  return { lines, height, contentHeight, maxScroll: Math.max(0, lines.length - contentHeight) }
}

/** Blank lines of the screen of `/voice` while it cannot start; a short terminal keeps the first ones. */
const VOICE_SETUP_GAPS = ['hint', 'title', 'command', 'button', 'top', 'bottom'] as const

interface VoiceSetupLayout {
  framed: boolean
  /** The room inside the frame. */
  columns: number
  text: string[]
  command: string[]
  note: string[]
  height: number
}

/** The lines of `/voice` while it cannot start, and which blank lines and frame fit around them in `available` rows. */
export function voiceSetupLayout(
  { body = '', detail, command, note, rows }: Extract<ChatPanel, { kind: 'voice-setup' }>,
  width: number,
  available: number
): VoiceSetupLayout & { button: boolean; gaps: readonly (typeof VOICE_SETUP_GAPS)[number][] } {
  const button = rows.length > 0 && rows[0]!.value !== VOICE_CHECK
  const lay = (framed: boolean): VoiceSetupLayout => {
    const columns = Math.max(1, width - (framed ? 4 : 2))
    const text = [body, detail].flatMap((line) => wrapEvenly(line, columns))
    // The command starts with "$ ".
    const commandLines = command ? wrapWords(command, Math.max(1, columns - (framed ? 2 : 0))) : []
    const noteLines = wrapEvenly(note?.text, columns)
    const titleAndHint = 2
    const buttonRows = button ? VOICE_BUTTON_ROWS : 0
    const frameRows = framed ? 2 : 0
    const height = text.length + commandLines.length + noteLines.length + titleAndHint + buttonRows + frameRows
    return { framed, columns, text, command: commandLines, note: noteLines, height }
  }
  const framed = lay(true)
  const layout = framed.height <= available && framed.command.length <= 1 ? framed : lay(false)
  const gaps = VOICE_SETUP_GAPS.filter((gap) => (gap === 'command' ? command : gap === 'button' ? button : true)).slice(
    0,
    Math.max(0, available - layout.height)
  )
  return { ...layout, button, gaps, height: Math.min(available, layout.height + gaps.length) }
}

/** Wrap centered text without leaving a single word on the last line. */
function wrapEvenly(text = '', width: number): string[] {
  const rows = wrapWords(text, Math.max(1, width)).length
  let columns = Math.max(1, width)
  while (columns > 1 && wrapWords(text, columns - 1).length === rows) columns--
  return text ? wrapWords(text, columns) : []
}

export type MetadataTarget = 'model' | 'effort' | 'permissions' | 'context' | 'cwd'
export const COMPOSER_RESOURCE_PANEL_HEIGHT = COMPOSER_PANEL_HEIGHT + 2
export const COMPOSER_EXPANDED_PANEL_HEIGHT = 16
const VOICE_BUTTON_ROWS = 3
const VOICE_ERROR_ROWS = 3
export const PANEL_SECTION_BORDER_COLUMNS = 2
export const PANEL_SECTION_BORDER_ROWS = 2
export const PANEL_SECTION_PADDING_X = 1
export const PANEL_SECTION_HEADER_HEIGHT = 1
export const PANEL_SECTION_HEADER_GAP = 1
export const PANEL_HELP_FOOTER_HEIGHT = 1
export const PANEL_SEARCH_HEIGHT = 1
export const PANEL_TABLE_HEADER_HEIGHT = 1
export const CONFIG_DOCK_GAP = 2
// Border rows, the language tabs, and the divider under them.
export const CONFIG_DOCK_CHROME_HEIGHT = 4
export const CONFIG_DOCK_MIN_HEIGHT = 8
export const CONFIG_DOCK_MIN_TERMINAL_WIDTH = 90
export const CONFIG_DOCK_EDITOR_ROWS = MIN_PROMPT_HEIGHT + 2
// Rows above the startup lockup; chat and setup share them so the brand sits in the same place.
export const FULL_LOCKUP_TOP_PADDING = 6
const COMPACT_LOCKUP_TOP_PADDING = 2
const CONFIG_DOCK_MIN_WIDTH = 34
const CONFIG_DOCK_MAX_WIDTH = 52
const CONFIG_DOCK_WIDTH_RATIO = 0.42
const WIDE_DOCK_WIDTH_RATIO = 0.62
const WIDE_DOCK_MAX_WIDTH = 92
const DEV_PANEL_MIN_HEIGHT = 8
const DEV_PANEL_TRANSCRIPT_ROWS = 3
const SECTIONED_PANEL_SIDEBAR_DIVISOR = 3
const SECTIONED_PANEL_CHROME_ROWS =
  PANEL_SECTION_BORDER_ROWS + PANEL_SECTION_HEADER_HEIGHT + PANEL_SECTION_HEADER_GAP + PANEL_HELP_FOOTER_HEIGHT
/** Panels that share the plain sectioned layout and its row capacity. */
const SECTIONED_PANEL_KINDS = new Set<ChatPanel['kind']>([
  'help',
  'permission',
  'permissions',
  'tasks',
  'tools',
  'models',
  'settings',
])

/** The rows that one turn of the mouse wheel scrolls. */
export const WHEEL_ROWS = 3

export type ModelPanelFocus = 'providers' | 'profiles' | 'search' | 'models'
export type SettingsPanelFocus = 'categories' | 'settings'

/** Panels that render inside the prompt editor instead of over the conversation. */
export function isComposerPanel(kind: ChatPanel['kind'] | undefined): boolean {
  return kind !== undefined && kind !== 'agents' && kind !== 'config' && kind !== 'dev'
}

/** Beside these panels, the message box has the keys that type and the Enter that sends the text. */
export function typesMessage(panel: ChatPanel | undefined): boolean {
  return panel?.kind === 'error' || panel?.kind === 'question'
}

/** Composer panels that use the prompt editor's accent border instead of drawing their own sections. */
export function isOutlinedComposerPanel(panel: ChatPanel | undefined): boolean {
  return panel?.kind === 'effort' || panel?.kind === 'context' || panel?.loading === true
}

/** Rows above a startup lockup `height` rows tall; the full frog lockup sits lower than the compact wordmarks. */
export function startupLockupTopPadding(fullLockup: boolean, height: number): number {
  return fullLockup ? FULL_LOCKUP_TOP_PADDING : height > 2 ? COMPACT_LOCKUP_TOP_PADDING : 1
}

/** The column that centers a `lockupWidth`-wide startup lockup in `width` columns, shared by chat and setup. */
export function startupLockupLeft(width: number, lockupWidth: number, offset = 0): number {
  return Math.max(0, Math.min(width - lockupWidth, Math.round((width - lockupWidth) / 2 + offset)))
}

export function composerPanelContentHeight(panel: ChatPanel | undefined, height: number): number {
  return Math.max(1, height - (isOutlinedComposerPanel(panel) ? 2 : 0))
}

export function composerPanelHeight(
  snapshot: ChatSnapshot,
  terminalHeight: number,
  party = false,
  terminalWidth = 80
): number {
  const availableHeight = Math.max(
    party ? 3 : 1,
    terminalHeight - composerStatusLayout(snapshot, terminalHeight, terminalWidth).height - 2
  )
  return panelHeightIn(availableHeight, snapshot, terminalWidth, party)
}

/** The rows that the open panel takes of `availableHeight`. */
function panelHeightIn(availableHeight: number, snapshot: ChatSnapshot, terminalWidth: number, party = false): number {
  if (snapshot.panel?.kind === 'error') {
    return errorPanelLayout(snapshot.panel, Math.max(1, terminalWidth - 2), Math.min(10, availableHeight)).height
  }
  if (snapshot.panel?.kind === 'voice-setup') {
    return voiceSetupLayout(snapshot.panel, terminalWidth - 2, availableHeight).height
  }
  const panelHeight =
    snapshot.panel?.kind === 'models' && snapshot.panel.awsProfile
      ? COMPOSER_RESOURCE_PANEL_HEIGHT + 1
      : snapshot.panel?.kind === 'voice' ||
          snapshot.panel?.kind === 'permission' ||
          (snapshot.panel?.kind === 'context' && snapshot.context.breakdown)
        ? COMPOSER_EXPANDED_PANEL_HEIGHT
        : snapshot.panel?.kind === 'settings'
          ? COMPOSER_RESOURCE_PANEL_HEIGHT + 2
          : isComposerPanel(snapshot.panel?.kind)
            ? COMPOSER_RESOURCE_PANEL_HEIGHT
            : COMPOSER_PANEL_HEIGHT
  return Math.min(availableHeight, panelHeight + (party ? 2 : 0))
}

/**
 * The status line of a voice error, which wraps because nothing else keeps the message on screen. There is none while
 * the error panel says the same.
 */
export function voiceErrorLines(snapshot: ChatSnapshot, terminalWidth: number): string[] {
  const oneLine = (text: string): string => text.replace(/\s+/gu, ' ').trim()
  const message = oneLine(snapshot.voice?.message ?? '')
  const { panel } = snapshot
  if (message && panel?.kind === 'error' && oneLine(errorPanelMessage(panel)).includes(message)) return []
  const text = ['Voice error', message].filter(Boolean).join(' · ')
  const lines = wrapWords(text, Math.max(1, terminalWidth - 6))
  return [...lines.slice(0, VOICE_ERROR_ROWS - 1), ...[lines.slice(VOICE_ERROR_ROWS - 1).join(' ')].filter(Boolean)]
}

function voiceStatusRows(snapshot: ChatSnapshot, terminalWidth: number): number {
  const status = snapshot.voice?.status ?? 'off'
  if (status === 'error') return voiceErrorLines(snapshot, terminalWidth).length
  return Number(status !== 'off')
}

function composerStatusRows(snapshot: ChatSnapshot, terminalWidth: number): number {
  return (
    snapshot.pendingSteering.length +
    snapshot.queuedPrompts.length +
    Number(snapshot.mcpStartup !== undefined) +
    voiceStatusRows(snapshot, terminalWidth)
  )
}

/**
 * The rows of the line that says what the chat does, in at most `room` rows. The blank row below it is the place of the
 * first waiting message, so that neither that message nor the end of the turn moves the conversation.
 */
function turnStatusRows(snapshot: ChatSnapshot, room: number): number {
  const activity = chatActivity(snapshot)
  if (!activity) return 0
  const messages = snapshot.pendingSteering.length + snapshot.queuedPrompts.length
  const rows = activity === 'waitingForResponse' || messages === 0 ? 2 : 1
  return Math.max(0, Math.min(rows, room))
}

/** The rows around the message box: `turnRows` for what the chat does, then those that scroll, then those below it. */
export function composerStatusLayout(
  snapshot: ChatSnapshot,
  terminalHeight: number,
  terminalWidth: number
): { height: number; turnRows: number; viewportHeight: number; maxScroll: number } {
  const rows = composerStatusRows(snapshot, terminalWidth)
  const height = Math.min(rows, Math.max(2, Math.floor(terminalHeight / 3)))
  const viewportHeight = height - Number(rows > height)
  const backgroundHeight = Number(listedBackgroundTasks(snapshot).length > 0)
  const otherRows =
    height + backgroundHeight + Number(snapshot.parentAgent !== undefined) + Number((snapshot.devJobs?.length ?? 0) > 0)
  const room = terminalHeight - otherRows - 2
  // A panel in the message box comes first: an approval must show its choices, and no panel is resized when a turn ends.
  const boxRows = isComposerPanel(snapshot.panel?.kind)
    ? panelHeightIn(Math.max(1, room), snapshot, terminalWidth)
    : MIN_PROMPT_HEIGHT
  const turnRows = turnStatusRows(snapshot, room - boxRows)
  return {
    height: turnRows + otherRows,
    turnRows,
    viewportHeight,
    maxScroll: rows - viewportHeight,
  }
}

export function sectionedPanelSidebarWidth(panelWidth: number, preferredWidth = Infinity): number {
  return Math.max(1, Math.min(Math.floor(panelWidth / SECTIONED_PANEL_SIDEBAR_DIVISOR), preferredWidth))
}

/** A dev panel's rows above the chat input: half the terminal, or nearly all of it for a `reading` panel. */
export function devPanelHeight(terminalHeight: number, commandDeckHeight: number, reading = false): number {
  const room = Math.max(0, terminalHeight - commandDeckHeight)
  const share = reading ? room : Math.round(terminalHeight / 2)
  return Math.min(room, Math.max(DEV_PANEL_MIN_HEIGHT, Math.min(share, room - DEV_PANEL_TRANSCRIPT_ROWS)))
}

/** `wide` is for a dock holding lines to read, such as a file change, which 42% of the width cuts. */
export function configurationDockWidth(terminalWidth: number, explicit = false, wide = false): number {
  const contentWidth = Math.max(1, terminalWidth - 2)
  const splitWidth = Math.min(
    wide ? WIDE_DOCK_MAX_WIDTH : CONFIG_DOCK_MAX_WIDTH,
    Math.max(CONFIG_DOCK_MIN_WIDTH, Math.floor(contentWidth * (wide ? WIDE_DOCK_WIDTH_RATIO : CONFIG_DOCK_WIDTH_RATIO)))
  )
  return explicit && terminalWidth < CONFIG_DOCK_MIN_TERMINAL_WIDTH ? contentWidth : Math.min(contentWidth, splitWidth)
}

export function configurationDockHeight(
  snapshot: ChatSnapshot,
  terminalHeight: number,
  terminalWidth: number,
  party = false
): number {
  return Math.max(
    1,
    terminalHeight -
      composerStatusLayout(snapshot, terminalHeight, terminalWidth).height -
      CONFIG_DOCK_EDITOR_ROWS -
      (party ? 2 : 0)
  )
}

export function configurationDockCodeSize(width: number, height: number): { width: number; height: number } {
  return {
    width: Math.max(1, width - 4),
    height: Math.max(1, height - CONFIG_DOCK_CHROME_HEIGHT),
  }
}

/** The settings row activation for ← or →: the neighboring option, or Off and On for a toggle. */
export function settingArrowValue(row: ChatPanelRow, direction: -1 | 1): string | undefined {
  const { control, value } = row
  if (!value || !control) {
    return undefined
  }
  if (control.kind === 'toggle') {
    return control.checked === direction > 0 ? undefined : value
  }
  if (control.kind === 'number') {
    return undefined
  }
  const active = Math.max(
    0,
    control.options.findIndex((option) => option.active)
  )
  const option = control.options[active + direction]
  return option ? `${value}=${option.value}` : undefined
}

/** Arrow movement over permission choices: a two-column grid, or linear in the list form. */
export function movePermissionSelection(
  selected: number,
  key: Partial<Key>,
  length: number,
  grid: boolean
): number | undefined {
  if (length <= 0) {
    return undefined
  }
  const current = Math.max(0, Math.min(selected, length - 1))
  if (!grid) {
    if (key.upArrow || key.leftArrow) return Math.max(0, current - 1)
    if (key.downArrow || key.rightArrow) return Math.min(length - 1, current + 1)
    return undefined
  }
  if (key.leftArrow) return current % 2 === 1 ? current - 1 : current
  if (key.rightArrow) return current % 2 === 0 && current + 1 < length ? current + 1 : current
  if (key.upArrow) return current - 2 >= 0 ? current - 2 : current
  if (key.downArrow) return current + 2 < length ? current + 2 : current
  return undefined
}

export function moveSelection(
  selected: number,
  key: Partial<Key>,
  length: number,
  pageSize: number
): number | undefined {
  if (length <= 0) {
    return undefined
  }
  const current = Math.max(0, Math.min(selected, length - 1))
  if (key.upArrow) {
    return Math.max(0, current - 1)
  }
  if (key.downArrow) {
    return Math.min(length - 1, current + 1)
  }
  if (key.pageUp) {
    return Math.max(0, current - pageSize)
  }
  if (key.pageDown) {
    return Math.min(length - 1, current + pageSize)
  }
  if (key.home) {
    return 0
  }
  if (key.end) {
    return length - 1
  }
  return undefined
}

export function scrollPanelViewport(
  start: number,
  direction: -1 | 1,
  total: number,
  capacity: number,
  step = 1
): number {
  return Math.max(0, Math.min(total - capacity, start + direction * step))
}

export function clampViewportStart(start: number, total: number, capacity: number): number {
  return Math.max(0, Math.min(start, total - capacity))
}

/** The window start that keeps the selection on the last visible row without scrolling past the end. */
export function trailingWindowStart(selected: number, capacity: number, total: number): number {
  return Math.max(0, Math.min(selected - capacity + 1, total - capacity))
}

export function revealPanelSelection(selected: number, start: number, capacity: number, total: number): number {
  const maximum = Math.max(0, total - capacity)
  const boundedStart = Math.max(0, Math.min(start, maximum))
  const boundedSelection = Math.max(0, Math.min(selected, total - 1))
  if (boundedSelection < boundedStart) {
    return boundedSelection
  }
  if (boundedSelection >= boundedStart + capacity) {
    return Math.min(maximum, boundedSelection - capacity + 1)
  }
  return boundedStart
}

export function scrollDetail(
  current: number,
  direction: -1 | 1,
  maximum: number,
  followTail: boolean,
  step = WHEEL_ROWS
): number {
  const start = Math.max(0, Math.min(maximum, current))
  return Math.max(0, Math.min(maximum, start + (followTail ? -direction : direction) * step))
}

export function filterPanelRows(
  rows: readonly ChatPanelRow[],
  query: string,
  filter: string,
  customModel = false
): ChatPanelRow[] {
  const normalized = query.trim().toLowerCase()
  const filtered = rows.filter(
    (row) =>
      (filter === 'all' || row.filter === filter) &&
      (!normalized ||
        (
          row.searchText ??
          `${row.label} ${row.description} ${row.badge?.text ?? ''} ${row.columns?.join(' ') ?? ''} ${row.section ?? ''}`
        )
          .toLowerCase()
          .includes(normalized))
  )
  const customSpecifier = customModelSpecifier(query)
  if (filtered.length === 0 && customModel && customSpecifier) {
    return [{ label: customSpecifier, description: 'Switch to this model ID', value: customSpecifier }]
  }
  return filtered
}

/** The AWS profile dropdown's items: the closed box first, then its options while it is open. */
export function awsProfileItems(panel: ChatModelPanel, filter: string): { id: string; label: string }[] {
  const profile = panel.awsProfile
  const provider =
    filter === 'all' || filter === 'current' ? panel.rows.find((row) => row.badge?.text === 'current')?.filter : filter
  if (!profile || (provider && provider !== 'bedrock' && provider !== 'bedrock-mantle')) return []
  const current = profile.options.find((option) => option.value === profile.value)?.label ?? profile.value
  return [
    {
      id: AWS_PROFILE_TOGGLE,
      label: `${sanitizeTerminalText(profile.value ? current : 'Environment')} ${profile.open ? '▴' : '▾'}`,
    },
    ...(profile.open
      ? profile.options.map((option) => ({
          id: awsProfileValue(option.value),
          label: `${sanitizeTerminalText(option.label)}${option.value === profile.value ? ' ✓' : ''}`,
        }))
      : []),
  ]
}

function customModelSpecifier(query: string): string | undefined {
  const trimmed = query.trim()
  if (!trimmed) {
    return undefined
  }
  try {
    const target = resolveModelTarget(trimmed)
    return target.provider === 'bedrock' && !trimmed.startsWith('bedrock/')
      ? `bedrock/${target.modelId}`
      : target.specifier
  } catch {
    return undefined
  }
}

export function initialPanelFilter(panel: ChatPanel | undefined): string {
  if (panel?.kind === 'help') {
    return 'controls'
  }
  if (panel?.kind === 'settings' && panel.settingsCategory) {
    return `settings:${panel.settingsCategory}`
  }
  if (panel?.kind === 'models') {
    if (panel.filters?.some((filter) => filter.id === panel.focusModels)) return panel.focusModels!
    const current = panel.rows.find((row) => row.badge?.text === 'current')?.filter
    if (current && panel.filters?.some((filter) => filter.id === current)) {
      return current
    }
  }
  if (panel?.kind === 'config') {
    return panel.language
  }
  return 'all'
}

/** The first area of a panel, or the rows that a panel opens for. */
export function initialPanelFocus(panel: ChatPanel | undefined): ModelPanelFocus {
  if (panel?.kind === 'permissions' || panel?.kind === 'settings') return 'providers'
  if (panel?.kind === 'models' && panel.focusModels) return 'models'
  return panel?.filters?.length ? 'providers' : 'models'
}

/** The next row of the voice column that holds `selected`. */
export function moveVoiceSelection(
  rows: readonly ChatPanelRow[],
  selected: number,
  key: Partial<Key>,
  pageSize: number
): number | undefined {
  const column = voiceColumns(rows).find((candidate) => candidate.includes(selected))
  if (!column) {
    return undefined
  }
  const next = moveSelection(column.indexOf(selected), key, column.length, pageSize)
  return next === undefined ? undefined : column[next]
}

/** Row indexes of the voice panel's two columns, controls then speakers, without an empty column. */
export function voiceColumns(rows: readonly ChatPanelRow[]): number[][] {
  const controls: number[] = []
  const speakers: number[] = []
  rows.forEach((row, index) => {
    const column = row.section === 'Voice' || row.section === 'Model' ? speakers : controls
    column.push(index)
  })
  return [controls, speakers].filter((column) => column.length > 0)
}

export function panelPageSize(terminalHeight: number): number {
  return Math.max(1, Math.min(10, Math.floor((terminalHeight - 13) / 2)))
}

export interface PermissionPanelLayout {
  wide: boolean
  bodyHeight: number
  /** Bordered two-column buttons, with a compact list for very small terminals. */
  optionGrid: boolean
  /** The request details: the larger right section when wide, above the choices otherwise. */
  previewWidth: number
  previewTextWidth: number
  previewHeight: number
  /** Rows under the choices for the selected choice's description, including a spacer. */
  descriptionHeight: number
  optionsWidth: number
  optionCapacity: number
}

const PERMISSION_WIDE_MIN_WIDTH = 84

export function permissionPanelLayout(width: number, height: number, optionRows: number): PermissionPanelLayout {
  const bodyHeight = Math.max(1, height - SECTIONED_PANEL_CHROME_ROWS)
  const wide = width >= PERMISSION_WIDE_MIN_WIDTH
  const contentWidth = Math.max(1, width - PANEL_SECTION_BORDER_COLUMNS)
  const optionsWidth = wide ? Math.min(48, Math.max(40, Math.floor(width / 3))) : contentWidth
  const previewWidth = wide ? Math.max(1, width - optionsWidth) : contentWidth
  const optionsHeight = wide ? bodyHeight : Math.max(1, bodyHeight - 3)
  const optionGrid = optionsWidth >= 36 && optionsHeight >= 3
  const columns = optionGrid ? 2 : 1
  const optionHeight = optionGrid ? 3 : 1
  const optionCapacity = Math.max(1, Math.floor(optionsHeight / optionHeight) * columns)
  const visibleOptions = Math.min(optionRows, optionCapacity)
  const choicesHeight = Math.ceil(visibleOptions / columns) * optionHeight
  const descriptionHeight = Math.max(0, Math.min(wide ? 2 : 1, optionsHeight - choicesHeight))
  return {
    wide,
    bodyHeight,
    optionGrid,
    previewWidth,
    previewTextWidth: Math.max(
      1,
      previewWidth - (wide ? PANEL_SECTION_BORDER_COLUMNS : 0) - PANEL_SECTION_PADDING_X * 2
    ),
    previewHeight: wide ? bodyHeight : Math.max(1, bodyHeight - choicesHeight - descriptionHeight),
    descriptionHeight,
    optionsWidth,
    optionCapacity,
  }
}

export function permissionPreviewCapacity(lineCount: number, height: number): number {
  return Math.max(1, height - Number(lineCount > height && height > 1))
}

export function panelRowCapacity(kind: ChatPanel['kind'], terminalHeight: number): number {
  if (SECTIONED_PANEL_KINDS.has(kind)) {
    return Math.max(1, terminalHeight - SECTIONED_PANEL_CHROME_ROWS)
  }
  if (kind === 'voice') {
    return Math.max(1, (terminalHeight - SECTIONED_PANEL_CHROME_ROWS) * 2)
  }
  if (kind === 'sessions') {
    return Math.max(1, terminalHeight - SECTIONED_PANEL_CHROME_ROWS - PANEL_SEARCH_HEIGHT - PANEL_TABLE_HEADER_HEIGHT)
  }
  if (kind === 'skills' || kind === 'mcp') {
    return Math.max(1, terminalHeight - SECTIONED_PANEL_CHROME_ROWS - PANEL_SEARCH_HEIGHT)
  }
  if (kind === 'export') {
    return 2
  }
  return panelPageSize(terminalHeight)
}

export function detailPageSize(height: number): number {
  return Math.max(1, height - SECTIONED_PANEL_CHROME_ROWS)
}

export function registerElement<K>(elements: Map<K, DOMElement>, key: K, element: DOMElement | null): void {
  if (element) {
    elements.set(key, element)
  } else {
    elements.delete(key)
  }
}

export function panelControlTarget(index: number, value: string): string {
  return `${index}:${encodeURIComponent(value)}`
}

export function parsePanelControlTarget(target: string): { index: number; value: string } | undefined {
  const separator = target.indexOf(':')
  if (separator < 1) {
    return undefined
  }
  const index = Number(target.slice(0, separator))
  if (!Number.isInteger(index)) {
    return undefined
  }
  return {
    index,
    value: decodeURIComponent(target.slice(separator + 1)),
  }
}

export function elementAtMouse<K>(elements: ReadonlyMap<K, DOMElement>, mouse: MouseInput): K | undefined {
  for (const [key, element] of elements) {
    if (elementContainsMouse(element, mouse)) {
      return key
    }
  }
  return undefined
}

export function elementContainsMouse(element: DOMElement, mouse: MouseInput): boolean {
  const bounds = elementBounds(element)
  if (!bounds) {
    return false
  }
  const column = mouse.column - 1
  const row = mouse.row - 1
  return (
    column >= bounds.left &&
    column < bounds.left + bounds.width &&
    row >= bounds.top &&
    row < bounds.top + bounds.height
  )
}

export function elementBounds(
  element: DOMElement
): { left: number; top: number; width: number; height: number } | undefined {
  let current = element
  let left = 0
  let top = 0
  while (current.parentNode) {
    if (!current.yogaNode) {
      return undefined
    }
    left += current.yogaNode.getComputedLeft()
    top += current.yogaNode.getComputedTop()
    current = current.parentNode
  }
  if (!element.yogaNode) {
    return undefined
  }
  return {
    left,
    top,
    width: element.yogaNode.getComputedWidth(),
    height: element.yogaNode.getComputedHeight(),
  }
}

/** The slider that a row's segmented control describes. */
export function rowSlider(row: ChatPanelRow | undefined): ChatPanelSlider | undefined {
  return row?.control?.kind === 'segmented'
    ? { label: row.label, options: row.control.options.map(({ value: id, ...option }) => ({ id, ...option })) }
    : undefined
}

export function adjacentSliderOption(
  slider: ChatPanelSlider,
  direction: -1 | 1
): ChatPanelSlider['options'][number] | undefined {
  if (slider.disabled || slider.options.length <= 1) {
    return undefined
  }
  const active = Math.max(
    0,
    slider.options.findIndex((option) => option.active)
  )
  const index = Math.max(0, Math.min(slider.options.length - 1, active + direction))
  return index === active ? undefined : slider.options[index]
}

/** Where a slider that is `width` columns wide draws each stop, and the columns of the label below it. */
export function sliderStops(
  options: ChatPanelSlider['options'],
  width: number
): { position: number; start: number; width: number }[] {
  const intervals = Math.max(1, options.length - 1)
  const labels = options.map(({ label }) => stringWidth(label))
  // Room for the first and last label to be centered too, when all labels then fit beside each other.
  const room = Math.max(1, Math.floor(Math.max(labels[0] ?? 0, labels.at(-1) ?? 0) / 2))
  const step = Math.floor((width - 1 - 2 * room) / intervals)
  const fits = labels.slice(1).every((label, index) => {
    const [right, left] = [Math.floor(labels[index]! / 2), Math.floor((label - 1) / 2)]
    return Math.max(right, left) < step / 2 && right + left + 1 < step
  })
  const inset = fits ? room : 0
  const positions = options.map((_, index) => inset + Math.round((index / intervals) * (width - 1 - 2 * inset)))
  const edges = [0, ...positions.slice(1).map((next, index) => Math.ceil((positions[index]! + next) / 2)), width]
  const stops = positions.map((position, index) => {
    const [from, to] = [edges[index]!, edges[index + 1]!]
    // Labels that are moved still keep a column between them.
    const latest = to - labels[index]! - Number(!inset && index < intervals)
    const start = Math.max(from, Math.min(latest, position - Math.floor((labels[index]! - 1) / 2)))
    return { position, start, width: Math.min(labels[index]!, to - start) }
  })
  if (stops.every((stop, index) => stop.width === labels[index])) return stops
  // Without room for every label, only the active one and the ends that are clear of it show theirs.
  const active = Math.max(
    0,
    options.findIndex((option) => option.active)
  )
  const alone = positions.map((position, index) => {
    const label = Math.min(labels[index]!, width)
    return { start: Math.max(0, Math.min(width - label, position - Math.floor((label - 1) / 2))), width: label }
  })
  const shown = alone[active]!
  return positions.map((position, index) => {
    const label = alone[index]!
    const clear = label.start + label.width < shown.start || label.start > shown.start + shown.width
    const end = index === 0 || index === intervals
    return { position, start: label.start, width: index === active || (end && clear) ? label.width : 0 }
  })
}

export function sliderOptionAtMouse(
  slider: ChatPanelSlider,
  element: DOMElement,
  mouse: MouseInput
): ChatPanelSlider['options'][number] | undefined {
  const bounds = elementBounds(element)
  if (!bounds || slider.disabled || slider.options.length <= 1) {
    return undefined
  }
  const column = mouse.column - 1 - bounds.left
  const stops = sliderStops(slider.options, bounds.width)
  const label = stops.findIndex(({ start, width }) => column >= start && column < start + width)
  if (label >= 0 && mouse.row - 1 > bounds.top) return slider.options[label]
  const distances = stops.map(({ position }) => Math.abs(position - column))
  return slider.options[distances.lastIndexOf(Math.min(...distances))]
}

export function mouseScrollDirection(mouse: MouseInput): -1 | 1 | undefined {
  if (mouse.action !== 'press' || (mouse.button & 64) === 0) {
    return undefined
  }
  const wheelButton = mouse.button & 3
  return wheelButton === 0 ? -1 : wheelButton === 1 ? 1 : undefined
}

export function shouldToggleVoiceMute(
  character: string,
  key: Partial<Key>,
  editorInput: string,
  voiceStatus: NonNullable<ChatSnapshot['voice']>['status'] | undefined
): boolean {
  return (
    character === ' ' &&
    !key.ctrl &&
    !key.meta &&
    !key.super &&
    !key.shift &&
    editorInput.length === 0 &&
    voiceStatus !== undefined &&
    voiceStatus !== 'off' &&
    voiceStatus !== 'error'
  )
}

export async function activateMetadataTarget(
  controller: Pick<ChatControllerApi, 'openContextPanel' | 'openModelPanel' | 'submit'>,
  target: MetadataTarget
): Promise<void> {
  if (target === 'cwd') {
    return
  }
  if (target === 'model') {
    await controller.openModelPanel()
  } else if (target === 'effort') {
    await controller.submit('/effort')
  } else if (target === 'permissions') {
    await controller.submit('/permissions')
  } else {
    controller.openContextPanel()
  }
}
