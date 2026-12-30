import type { Key } from '#ink'
import type { ChatPanel, ChatPanelRow, ChatSnapshot } from '../chat/controller.js'
import {
  AWS_PROFILE_TOGGLE,
  EFFORT_VALUE,
  PERMISSION_PRESET_VALUE,
  permissionEscapeRow,
  SPEED_STANDARD,
  SPEED_ULTRAFAST,
  VOICE_CHECK,
} from '../chat/panel-state.js'
import { oneLine, truncateText } from '../../terminal/text.js'
import { isCopyShortcut } from '../clipboard.js'
import {
  adjacentSliderOption,
  awsProfileItems,
  composerPanelContentHeight,
  movePermissionSelection,
  moveSelection,
  moveVoiceSelection,
  panelRowCapacity,
  permissionPanelLayout,
  revealPanelSelection,
  settingArrowValue,
  shouldToggleVoiceMute,
  voiceColumns,
  type ModelPanelFocus,
} from '../interaction.js'
import {
  isMoveKey,
  panelListFocus,
  queryEdit,
  type PanelActions,
  type PanelAreaKeys,
  type PanelKeys,
  type PanelSearch,
  type PanelShortcut,
} from '../panel-navigation.js'
import { agentGridLayout, moveAgentGridSelection, revealAgentGridSelection } from './agents.js'

export const EFFORT_ROW = 0
export const SPEED_ROW = 1

/** The parts of the chat view that decide what a panel's keys do. */
export interface PanelView {
  snapshot: ChatSnapshot
  input: string
  terminalWidth: number
  terminalHeight: number
  composerHeight?: number
  panelRows?: readonly ChatPanelRow[]
  panelQuery: string
  panelFilter: string
  modelPanelFocus: ModelPanelFocus
  modelProfileSelection: number
  panelSelection: number
}

type NumberControl = Extract<NonNullable<ChatPanelRow['control']>, { kind: 'number' }>
type ViewOf<Kind extends ChatPanel['kind']> = PanelView & {
  panel: Extract<ChatPanel, { kind: Kind }>
  rows: readonly ChatPanelRow[]
  /** The highlighted row. */
  row: ChatPanelRow | undefined
}

const close = { label: 'close', run: (actions: PanelActions): void => actions.close() }
const back = { ...close, label: 'back' }
const nothing = { run: (): void => {} }
/** Enter and Space on a slider, which ←→ have already set. */
const done: Pick<PanelAreaKeys, 'act' | 'space'> = { act: { label: 'done', run: close.run }, space: nothing }

const letter =
  (expected: string) =>
  (character: string, key: Partial<Key>): boolean =>
    character.toLowerCase() === expected && !key.ctrl && !key.meta && !key.super

const control =
  (expected: string) =>
  (character: string, key: Partial<Key>): boolean =>
    key.ctrl === true && character === expected

function panelCapacity({ snapshot, terminalWidth, terminalHeight, composerHeight }: PanelView): number {
  const panel = snapshot.panel!
  if (panel.kind === 'agents') return agentGridLayout(terminalWidth, terminalHeight).capacity
  return panelRowCapacity(
    panel.kind,
    composerHeight === undefined ? terminalHeight : composerPanelContentHeight(panel, composerHeight)
  )
}

const permissionLayout = (
  { terminalWidth, terminalHeight, composerHeight }: PanelView,
  rows: readonly ChatPanelRow[]
): ReturnType<typeof permissionPanelLayout> =>
  permissionPanelLayout(Math.max(1, terminalWidth - 2), composerHeight ?? terminalHeight, rows.length)

/** The first visible row that keeps `selected` on screen, moving as little as possible from `start`. */
export function revealPanelRow(view: PanelView, selected: number, start: number): number {
  const panel = view.snapshot.panel!
  const rows = view.panelRows ?? panel.rows
  const capacity = panelCapacity(view)
  if (panel.kind === 'agents') {
    const { columns } = agentGridLayout(view.terminalWidth, view.terminalHeight)
    return revealAgentGridSelection(selected, start, capacity, rows.length, columns)
  }
  return revealPanelSelection(
    selected,
    start,
    panel.kind === 'permission' ? permissionLayout(view, rows).optionCapacity : capacity,
    rows.length
  )
}

/** Moves the highlight to the row that `next` picks, where there is more than one. */
function moves(
  count: number,
  hint: Pick<NonNullable<PanelAreaKeys['move']>, 'label' | 'grid' | 'keys'>,
  next: (key: Partial<Key>) => number | undefined,
  select = (index: number, actions: PanelActions): void => actions.select(index)
): Pick<PanelAreaKeys, 'move'> {
  if (count < 2) return {}
  return {
    move: {
      ...hint,
      run: (key, actions): void => {
        const index = next(key)
        if (index !== undefined) select(index, actions)
      },
    },
  }
}

const moveRows = (view: ViewOf<ChatPanel['kind']>, label: string): Pick<PanelAreaKeys, 'move'> =>
  moves(view.rows.length, { label }, (key) =>
    moveSelection(view.panelSelection, key, view.rows.length, panelCapacity(view))
  )

const open = (label: string, row: ChatPanelRow | undefined): Pick<PanelAreaKeys, 'act'> =>
  row?.value ? { act: { label, run: (actions) => actions.activate(row) } } : {}

/** → goes in where a row leads somewhere. */
const goIn = (run: (actions: PanelActions) => void, label?: string): Pick<PanelAreaKeys, 'adjust'> => ({
  adjust: { keys: '→', ...(label ? { label } : {}), run: (direction, actions) => direction === 1 && run(actions) },
})

/** ←→ and Enter on a row with a switch or options; both keys reach every option. ←→ alone set a slider. */
function changeRow(row: ChatPanelRow | undefined, label?: string): Pick<PanelAreaKeys, 'adjust' | 'act' | 'space'> {
  const { control, value } = row ?? {}
  if (!row || !value || !control || control.kind === 'number') return {}
  const slider = control.kind === 'segmented' && control.slider === true
  const options = control.kind === 'segmented' ? control.options : []
  const next = options[(options.findIndex(({ active }) => active) + 1) % options.length]
  return {
    adjust: {
      ...(label ? { label } : {}),
      run: (direction, actions): void => {
        const changed = settingArrowValue(row, direction)
        if (changed) actions.activate({ ...row, value: changed })
      },
    },
    ...(slider
      ? done
      : {
          act: {
            label: control.kind === 'toggle' ? 'toggle' : 'next',
            run: (actions) => actions.activate(next ? { ...row, value: `${value}=${next.value}` } : row),
          },
        }),
  }
}

/** The list that picks what the rows beside it show. */
function filterArea(view: ViewOf<ChatPanel['kind']>, labels: { move: string; act: string }): PanelAreaKeys {
  const { panel, panelFilter, rows } = view
  const filters = panel.filters ?? []
  const current = filters.findIndex(({ id }) => id === panelFilter)
  const enter = (actions: PanelActions): void => actions.focus(panelListFocus(rows))
  return {
    id: 'providers',
    empty: filters.length === 0,
    ...moves(
      filters.length,
      { label: labels.move },
      (key) => moveSelection(current, key, filters.length, panelCapacity(view)),
      (index, actions) => index !== current && actions.setFilter(filters[index]!.id)
    ),
    ...(panel.rows.length > 0 ? { ...goIn(enter), act: { label: labels.act, run: enter } } : {}),
  }
}

function searchOf({ panel, panelQuery, panelFilter, panelSelection, rows }: ViewOf<ChatPanel['kind']>): PanelSearch {
  const listed = panel.rows.some((row) => panelFilter === 'all' || row.filter === panelFilter)
  return {
    query: panelQuery,
    results: rows.length > 0,
    atTop: panelSelection === 0,
    afterClear: listed || !panel.filters?.length ? 'models' : 'providers',
  }
}

/** A list with its search field and, when the panel has filters, the list that picks what it shows. */
function searchableList(
  view: ViewOf<ChatPanel['kind']>,
  list: Omit<PanelAreaKeys, 'id'>,
  filters?: { move: string; act: string }
): PanelKeys {
  const { panel, modelPanelFocus: focus } = view
  const searchable = panel.searchable === true && panel.rows.length > 0
  return {
    areas: [...(filters ? [filterArea(view, filters)] : []), { id: 'models', empty: panel.rows.length === 0, ...list }],
    focus,
    ...(searchable ? { search: searchOf(view) } : {}),
    back: close,
  }
}

/** A panel with one area. */
const oneArea = (keys: Omit<PanelAreaKeys, 'id'> = {}, leave: PanelKeys['back'] = close): PanelKeys => ({
  areas: [{ id: 'models', ...keys }],
  focus: 'models',
  back: leave,
})

const scrollText: NonNullable<PanelAreaKeys['move']> = {
  label: 'scroll',
  scrolls: true,
  run: (key, actions) => actions.scroll(key),
}

const textKeys: Omit<PanelAreaKeys, 'id'> = {
  move: scrollText,
  otherHints: [{ keys: 'PgUp/PgDn', label: 'page', optional: true, scrolls: true }],
}

const deleteKey: PanelShortcut = {
  matches: (character, key) => Boolean(key.backspace || key.delete || character === '\u007f'),
  run: close.run,
}
const setUpKey: PanelShortcut = {
  hint: { keys: 'Ctrl+S', label: 'set up a model', short: 'set up' },
  matches: control('s'),
  run: (actions) => actions.setUpModel(),
}
const fixKey: PanelShortcut = {
  hint: { keys: 'Ctrl+F', label: 'fix with Strands', short: 'fix' },
  matches: control('f'),
  run: (actions) => actions.fixError(),
}
const copyKey: PanelShortcut = {
  hint: { keys: 'Ctrl+Y', label: 'copy error' },
  matches: (character, key) => isCopyShortcut(character, key as Key),
  run: (actions) => actions.copyError(),
}

/** What the user types goes to the message box, which the panel covers, so the hint of Enter shows the text. */
function errorKeys({ panel, input }: ViewOf<'error'>): PanelKeys {
  const label = `send "${truncateText(oneLine(input), 30, true)}"`
  return oneArea({
    ...textKeys,
    otherHints: [...(input.trim() ? [{ keys: 'Enter', label, short: label }] : []), ...textKeys.otherHints!],
    shortcuts: [
      ...(panel.modelSetup ? [setUpKey] : []),
      ...(panel.fixDirectory ? [fixKey] : []),
      ...(panel.copyable ? [copyKey] : []),
    ],
  })
}

/** What the user types while a list loads already searches it. */
const loadingKeys = ({ panelQuery: query, modelPanelFocus: focus }: PanelView): PanelKeys => ({
  areas: [],
  focus,
  search: { query, results: false, atTop: false, afterClear: 'models' },
  enterLeaves: false,
  back: close,
})

const toggleProfiles = (actions: PanelActions): void => actions.activateProfile(AWS_PROFILE_TOGGLE)

function profileArea(view: ViewOf<'models'>): PanelAreaKeys {
  const { panel, panelFilter, modelProfileSelection } = view
  const [toggle, ...options] = awsProfileItems(panel, panelFilter)
  const area = { id: 'profiles', empty: !toggle } as const
  if (!panel.awsProfile?.open) {
    return {
      ...area,
      move: { run: (_key, actions) => toggleProfiles(actions) },
      act: { label: 'open list', run: toggleProfiles },
    }
  }
  const goToSearch: PanelShortcut = {
    matches: (character) => character === '/',
    run: (actions): void => {
      toggleProfiles(actions)
      actions.focus('search')
    },
  }
  return {
    ...area,
    ...moves(
      options.length,
      { label: 'profile' },
      (key) => moveSelection(modelProfileSelection, key, options.length, panelCapacity(view)),
      (index, actions) => actions.selectProfile(index)
    ),
    act: {
      label: 'use',
      run: (actions) => actions.activateProfile(options[modelProfileSelection]?.id ?? AWS_PROFILE_TOGGLE),
    },
    shortcuts: [goToSearch],
  }
}

function modelKeys(view: ViewOf<'models'>): PanelKeys {
  const { panel, row, rows } = view
  // A panel that waits for the agent to reload cannot close.
  if (panel.loading) return { ...loadingKeys(view), ...(panel.focusModels ? { back: nothing } : {}) }
  const list: PanelAreaKeys = {
    id: 'models',
    ...moveRows(view, 'model'),
    ...open('use', row),
    otherHints: [{ keys: 'Ctrl+Y', label: 'copy ID', optional: true }],
  }
  const areas = [filterArea(view, { move: 'provider', act: 'models' }), profileArea(view), list]
  if (!panel.awsProfile?.open) return { areas, focus: view.modelPanelFocus, search: searchOf(view), back: close }
  // The open profile list comes before the search: Esc and Tab close it, and typing does nothing.
  return {
    areas: areas.map((area) => ({
      ...area,
      enter: (actions): void => {
        toggleProfiles(actions)
        actions.focus(area.id === 'models' ? panelListFocus(rows) : area.id)
      },
    })),
    focus: 'profiles',
    back: { label: 'cancel', run: toggleProfiles },
  }
}

function effortKeys({ panel, panelSelection }: ViewOf<'effort'>): PanelKeys {
  const { slider, ultrafast } = panel
  const lines = ultrafast === undefined ? 1 : 2
  const onSpeed = lines === 2 && panelSelection === SPEED_ROW
  const setSpeed = (actions: PanelActions, on: boolean): void => actions.activate(on ? SPEED_ULTRAFAST : SPEED_STANDARD)
  return oneArea({
    ...moves(lines, { label: 'move' }, (key) => moveSelection(panelSelection, key, lines, 1)),
    adjust: {
      label: 'change',
      run: (direction, actions): void => {
        if (onSpeed) {
          if ((direction === 1) !== ultrafast) setSpeed(actions, !ultrafast)
          return
        }
        const option = adjacentSliderOption(slider, direction)
        if (option) actions.activate(`${EFFORT_VALUE}${option.id}`)
      },
    },
    ...done,
    ...(onSpeed ? { space: { run: (actions) => setSpeed(actions, !ultrafast) } } : {}),
  })
}

/** A number setting, which takes digits and changes only when it is saved. */
function numberRow(row: ChatPanelRow, { editing, max }: NumberControl): Omit<PanelAreaKeys, 'id'> {
  return {
    act: { ...(editing ? { label: 'save' } : {}), run: (actions) => actions.saveNumber(row) },
    otherHints: [{ keys: '0-9', label: 'type a whole number', optional: true }],
    field: (character, key, actions): boolean => {
      if (isMoveKey(key)) return false
      actions.editNumber(row, (digits) => numberSettingEdit(digits, max, character, key))
      return true
    },
  }
}

function settingsKeys(view: ViewOf<'settings'>): PanelKeys {
  const { row, modelPanelFocus: focus } = view
  const number = row?.value && row.control?.kind === 'number' ? row.control : undefined
  return {
    areas: [
      filterArea(view, { move: 'category', act: 'settings' }),
      {
        id: 'models',
        ...moveRows(view, 'setting'),
        ...(number ? numberRow(row!, number) : { ...open('open', row), ...changeRow(row, 'change') }),
      },
    ],
    focus,
    back: {
      label: number?.editing ? 'cancel' : 'close',
      run: (actions): void => {
        if (!actions.dropNumber()) actions.close()
      },
    },
  }
}

function voiceKeys(view: ViewOf<'voice'>): PanelKeys {
  const { snapshot, input, rows, row, panelSelection } = view
  const columns = voiceColumns(rows)
  const column = Math.max(
    0,
    columns.findIndex((indexes) => indexes.includes(panelSelection))
  )
  const position = columns[column]?.indexOf(panelSelection) ?? 0
  const pageSize = Math.max(1, Math.floor(panelCapacity(view) / 2))
  const muting = shouldToggleVoiceMute(' ', {}, input, snapshot.voice?.status)
  const ids = ['providers', 'models'] as const
  return {
    areas: columns.map((indexes, index) => ({
      id: ids[index]!,
      enter: (actions) => actions.select(indexes[Math.min(position, indexes.length - 1)]!),
      ...moves(indexes.length, { label: 'move' }, (key) => moveVoiceSelection(rows, panelSelection, key, pageSize)),
      ...open('choose', row),
      ...changeRow(row, 'change'),
      // While voice listens, Space mutes in every part of the chat.
      ...(muting ? { space: { label: 'mute', run: (actions) => actions.toggleVoiceMute() } } : {}),
    })),
    focus: ids[column]!,
    back: close,
  }
}

function voiceSetupKeys({ rows, row }: ViewOf<'voice-setup'>): PanelKeys {
  // Someone who types is writing a message, whose Enter must not press the button.
  const field = (character: string, key: Partial<Key>, actions: PanelActions): boolean => {
    const typed = character.trim() !== '' && queryEdit(character, key) !== undefined
    if (typed && rows[0]?.value !== VOICE_CHECK) actions.select(1)
    return typed
  }
  if (rows.length === 0) return oneArea({ field })
  const select = { label: 'select', run: (_key: Partial<Key>, actions: PanelActions): void => actions.select(0) }
  return oneArea({
    ...(row ? open(row.label.toLowerCase(), row) : { move: select }),
    // A stray Space must not run a command that changes the machine.
    ...(row?.value === VOICE_CHECK ? {} : { space: nothing }),
    field,
  })
}

function permissionsKeys(view: ViewOf<'permissions'>): PanelKeys {
  const { panel, row } = view
  const list = searchableList(view, {
    ...moveRows(view, 'tool'),
    ...open('remove', row),
    ...changeRow(row),
  })
  const mode: PanelAreaKeys = {
    id: 'providers',
    adjust: {
      label: 'mode',
      run: (direction, actions): void => {
        const option = adjacentSliderOption(panel.slider, direction)
        if (option) actions.activate(`${PERMISSION_PRESET_VALUE}${option.id}`)
      },
    },
    ...done,
  }
  return { ...list, areas: [mode, ...list.areas] }
}

function mcpKeys(view: ViewOf<'mcp'>): PanelKeys {
  const { panel, row } = view
  const name = row?.value ? decodeURIComponent(row.value.slice('mcp:toggle:'.length)) : undefined
  const details = (actions: PanelActions): void => actions.openDetails(name!)
  const retry: PanelShortcut = {
    hint: { keys: 'Ctrl+R', label: 'retry' },
    matches: control('r'),
    run: (actions) => actions.retryMcpServer(name!),
  }
  return searchableList(view, {
    ...moveRows(view, 'server'),
    ...(name === undefined
      ? {}
      : {
          ...goIn(details, 'details'),
          act: row!.control
            ? { label: 'toggle', run: (actions) => actions.activate(row!) }
            : { label: 'details', run: details },
        }),
    ...(name !== undefined && panel.retryable?.includes(name) ? { shortcuts: [retry] } : {}),
  })
}

function skillKeys(view: ViewOf<'skills'>): PanelKeys {
  const { row } = view
  return searchableList(view, {
    ...moveRows(view, 'skill'),
    ...open('choose', row),
    ...(row?.value ? goIn((actions) => actions.openDetails(decodeURIComponent(row.value!)), 'details') : {}),
  })
}

function permissionKeys(view: ViewOf<'permission'>): PanelKeys {
  const { panel, rows, row, panelSelection } = view
  const escapeRow = permissionEscapeRow(rows, panel.stage)
  const pages: PanelShortcut = {
    hint: { keys: 'PgUp/PgDn', label: 'scroll', scrolls: true, optional: true },
    matches: (_character, key) => Boolean(key.pageUp || key.pageDown || key.home || key.end),
    run: (actions, key) => actions.scroll(key),
  }
  return oneArea(
    {
      ...moves(rows.length, { label: 'move', grid: true }, (key) =>
        movePermissionSelection(panelSelection, key, rows.length, permissionLayout(view, rows).optionGrid)
      ),
      ...open(panel.stage ? 'save rule' : 'choose', row),
      // A stray Space must never grant a tool call.
      space: nothing,
      shortcuts: [pages],
    },
    escapeRow
      ? {
          label: panel.stage ? 'back' : 'deny once',
          run: (actions): void => actions.activate(escapeRow),
        }
      : nothing
  )
}

function exportKeys({ panel, rows, row, panelQuery, panelSelection }: ViewOf<'export'>): PanelKeys {
  if (panel.nameInput) {
    const { language, defaultName } = panel.nameInput
    const value = `export:name:${language}:${encodeURIComponent(panelQuery.trim() || defaultName)}`
    return oneArea(
      {
        act: { label: 'continue', run: (actions) => actions.activate(value) },
        field: (character, key, actions): boolean => {
          const edit = queryEdit(character, key, ' ')
          if (edit) actions.setQuery(edit)
          return true
        },
      },
      back
    )
  }
  return oneArea(
    {
      ...moves(rows.length, { label: 'move', grid: true, keys: '←→' }, (key) =>
        movePermissionSelection(panelSelection, key, rows.length, false)
      ),
      ...open('continue', row),
    },
    back
  )
}

function agentKeys(view: ViewOf<'agents'>): PanelKeys {
  const { panel, rows, row, panelSelection, terminalWidth, terminalHeight } = view
  if (panel.renameInput) {
    return oneArea(
      {
        act: { label: 'save', run: (actions) => actions.activate('rename:save') },
        field: (character, key, actions): boolean => {
          actions.editAgentName(character, key)
          return true
        },
      },
      { ...close, label: 'cancel' }
    )
  }
  const { capacity, columns } = agentGridLayout(terminalWidth, terminalHeight)
  const rename: PanelShortcut = {
    hint: { keys: 'R', label: 'rename' },
    matches: letter('r'),
    run: (actions) => actions.activate({ ...row!, value: `${row!.value}=rename` }),
  }
  return oneArea({
    ...moves(rows.length, { label: 'move', grid: true }, (key) =>
      moveAgentGridSelection(panelSelection, key, rows.length, columns, capacity)
    ),
    ...open('open', row),
    ...(row?.value?.startsWith('conversation:') ? { shortcuts: [rename] } : {}),
  })
}

function configKeys(view: ViewOf<'config'>): PanelKeys {
  const filters = view.panel.filters ?? []
  const current = filters.findIndex(({ id }) => id === view.panelFilter)
  return oneArea({
    ...textKeys,
    adjust: {
      label: 'language',
      run: (direction, actions): void => {
        const next = filters[current + direction]
        if (next) actions.setFilter(next.id)
      },
    },
    ...(view.panel.configuration.project
      ? { shortcuts: [{ hint: { keys: 'E', label: 'open' }, matches: letter('e'), run: (a) => a.openProject() }] }
      : {}),
  })
}

const PANEL_KEYS: { [Kind in Exclude<ChatPanel['kind'], 'dev'>]: (view: ViewOf<Kind>) => PanelKeys } = {
  models: modelKeys,
  effort: effortKeys,
  settings: settingsKeys,
  voice: voiceKeys,
  'voice-setup': voiceSetupKeys,
  permissions: permissionsKeys,
  permission: permissionKeys,
  mcp: mcpKeys,
  skills: skillKeys,
  export: exportKeys,
  agents: agentKeys,
  config: configKeys,
  context: () => oneArea(),
  detail: () => oneArea({ ...textKeys, shortcuts: [deleteKey] }, back),
  'help-detail': () => oneArea({ ...textKeys, shortcuts: [deleteKey] }, back),
  error: errorKeys,
  tasks: (view) => searchableList(view, { ...moveRows(view, 'task'), ...open('open', view.row) }),
  tools: (view) => oneArea({ ...moveRows(view, 'tool'), ...changeRow(view.row) }, { ...close, label: 'save' }),
  help: (view) =>
    searchableList(
      view,
      { ...moveRows(view, 'item'), ...open(view.row?.value?.startsWith('help:command:') ? 'run' : 'open', view.row) },
      { move: 'category', act: 'items' }
    ),
  sessions: (view) =>
    view.panel.loading
      ? loadingKeys(view)
      : searchableList(
          view,
          { ...moveRows(view, 'session'), ...open('open', view.row) },
          { move: 'directory', act: 'sessions' }
        ),
}

/** The row to highlight after its panel's rows changed. A panel without rows can still have its own things to select. */
export function shownPanelSelection(
  kind: ChatPanel['kind'] | undefined,
  selection: number,
  rows: readonly ChatPanelRow[]
): number {
  if (rows.length === 0 || kind === 'voice-setup') return selection
  return Math.min(selection, rows.length - 1)
}

/** The keys of the open panel; a dev panel reads its own. */
export function panelKeys(view: PanelView): PanelKeys | undefined {
  const { panel } = view.snapshot
  if (!panel || panel.kind === 'dev') return undefined
  const rows = view.panelRows ?? panel.rows
  const panelSelection = shownPanelSelection(panel.kind, view.panelSelection, rows)
  const keysOf = PANEL_KEYS[panel.kind] as (view: ViewOf<ChatPanel['kind']>) => PanelKeys
  return {
    enterLeaves: !panel.rows.some(({ value }) => value),
    ...keysOf({ ...view, panel, rows, panelSelection, row: rows[panelSelection] }),
  }
}

/**
 * The digits of a number setting after a key, or `undefined` when the key does not edit them. Only digits go in:
 * a key or a paste with anything else changes nothing, and a number over the maximum is not taken.
 */
export function numberSettingEdit(text: string, max: number, character: string, key: Partial<Key>): string | undefined {
  if (key.backspace || key.delete || character === '\u007f') return text.slice(0, -1)
  if (key.ctrl && character === 'u') return ''
  if (key.ctrl || key.meta || key.super || !/^\d+$/u.test(character)) return undefined
  const digits = `${text}${character}`.replace(/^0+(?=\d)/u, '')
  return Number(digits) <= max ? digits : text
}
