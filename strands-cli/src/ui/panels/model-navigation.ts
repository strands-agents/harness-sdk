import type { Key } from '#ink'
import type { ChatModelPanel, ChatPanelRow } from '../chat/controller.js'
import { awsProfileItems, moveSelection, type ModelPanelFocus } from '../interaction.js'
import { nextPanelArea, panelIntent, type PanelArea, type PanelHint } from '../panel-navigation.js'

export const AWS_PROFILE_TOGGLE = 'aws-profile:toggle'

export interface ModelPanelView {
  panel: ChatModelPanel
  rows: readonly ChatPanelRow[]
  query: string
  filter: string
  focus: ModelPanelFocus
  /** The highlighted profile while the profile list is open. */
  profileSelected: number
  rowSelected: number
  pageSize: number
}

export interface ModelPanelActions {
  focus(focus: ModelPanelFocus): void
  setFilter(filter: string): void
  setQuery(edit: (query: string) => string): void
  selectProfile(index: number): void
  selectRow(index: number): void
  activateRow(row: ChatPanelRow): void
  activateProfile(value: string): void
  close(): void
}

/** The model list, or its search field while it has no rows to highlight. */
export const modelListFocus = (rows: readonly ChatPanelRow[]): ModelPanelFocus => (rows.length ? 'models' : 'search')

function modelPanelAreas(panel: ChatModelPanel, filter: string): PanelArea<ModelPanelFocus>[] {
  return [
    { id: 'providers', empty: !panel.filters?.length },
    { id: 'profiles', empty: awsProfileItems(panel, filter).length === 0 },
    { id: 'models' },
  ]
}

const profileOptions = (view: ModelPanelView): { id: string }[] => awsProfileItems(view.panel, view.filter).slice(1)

const clearSearch = ({ panel, filter, focus }: ModelPanelView, actions: ModelPanelActions): void => {
  const hasModels = panel.rows.some((row) => filter === 'all' || row.filter === filter)
  actions.setQuery(() => '')
  if (focus !== 'search') return
  actions.focus(hasModels || !panel.filters?.length ? 'models' : 'providers')
}

const MOVES: Record<ModelPanelFocus, (view: ModelPanelView, key: Partial<Key>, actions: ModelPanelActions) => void> = {
  providers: ({ panel, filter, pageSize }, key, actions) => {
    const filters = panel.filters ?? []
    const current = filters.findIndex((item) => item.id === filter)
    const next = moveSelection(current, key, filters.length, pageSize)
    if (next !== undefined && next !== current) actions.setFilter(filters[next]!.id)
  },
  profiles: (view, key, actions) => {
    if (!view.panel.awsProfile?.open) return actions.activateProfile(AWS_PROFILE_TOGGLE)
    const next = moveSelection(view.profileSelected, key, profileOptions(view).length, view.pageSize)
    if (next !== undefined) actions.selectProfile(next)
  },
  search: ({ rows }, key, actions) => {
    if (key.downArrow) actions.focus(modelListFocus(rows))
  },
  models: ({ rows, rowSelected, pageSize }, key, actions) => {
    if (key.upArrow && rowSelected === 0) return actions.focus('search')
    const next = moveSelection(rowSelected, key, rows.length, pageSize)
    if (next !== undefined) actions.selectRow(next)
  },
}

const ACTS: Record<ModelPanelFocus, (view: ModelPanelView, actions: ModelPanelActions) => void> = {
  providers: ({ rows }, actions) => actions.focus(modelListFocus(rows)),
  profiles: (view, actions) => {
    const selected = view.panel.awsProfile?.open ? profileOptions(view)[view.profileSelected]?.id : undefined
    actions.activateProfile(selected ?? AWS_PROFILE_TOGGLE)
  },
  search: ({ rows }, actions) => actions.focus(modelListFocus(rows)),
  models: ({ rows, rowSelected }, actions) => {
    const row = rows[Math.min(rowSelected, rows.length - 1)]
    if (row?.value) actions.activateRow(row)
  },
}

export function handleModelPanelKey(
  character: string,
  key: Partial<Key>,
  view: ModelPanelView,
  actions: ModelPanelActions
): void {
  const { panel, filter, query } = view
  const focus = panel.awsProfile?.open ? 'profiles' : view.focus
  const intent = panelIntent(character, key, focus === 'search')
  if (!intent) return
  if (panel.loading) {
    if (intent.type === 'back') actions.close()
    return
  }
  if (panel.awsProfile?.open) {
    if (intent.type === 'search' && intent.edit) return
    if (intent.type === 'back' || intent.type === 'area' || intent.type === 'search') {
      actions.activateProfile(AWS_PROFILE_TOGGLE)
    }
    if (intent.type === 'back') return
  }
  switch (intent.type) {
    case 'back':
      if (query || focus === 'search') clearSearch(view, actions)
      else actions.close()
      return
    case 'area': {
      const area = focus === 'search' ? 'models' : focus
      const next = nextPanelArea(modelPanelAreas(panel, filter), area, intent.direction)
      if (next !== area) actions.focus(next === 'models' ? modelListFocus(view.rows) : next)
      return
    }
    case 'search':
      actions.focus('search')
      if (intent.edit) actions.setQuery(intent.edit)
      return
    case 'act':
      return ACTS[focus](view, actions)
    case 'move':
      return MOVES[focus](view, key, actions)
  }
}

/** What the keys do right now, for the hint line. */
export function modelPanelHints({
  panel,
  filter,
  focus,
  query,
  rows,
}: Pick<ModelPanelView, 'panel' | 'filter' | 'focus' | 'query' | 'rows'>): PanelHint[] {
  // A panel that waits for the agent to reload takes no keys.
  if (panel.loading) return panel.focusModels ? [] : [{ keys: 'Esc', label: 'close' }]
  if (panel.awsProfile?.open) {
    return [
      { keys: '↑↓', label: 'profile' },
      { keys: 'Enter', label: 'use' },
      { keys: 'Tab', label: 'section', optional: true },
      { keys: 'Esc', label: 'cancel' },
    ]
  }
  const sections = modelPanelAreas(panel, filter).filter((area) => !area.empty).length > 1
  const tab: PanelHint[] = sections ? [{ keys: 'Tab', label: 'section' }] : []
  const search: PanelHint = { keys: '/', label: 'or type to search', optional: true }
  const back: PanelHint = { keys: 'Esc', label: query ? 'clear search' : 'close' }
  switch (focus) {
    case 'providers':
      return [{ keys: '↑↓', label: 'provider' }, { keys: 'Enter', label: 'models' }, ...tab, search, back]
    case 'profiles':
      return [{ keys: 'Enter', label: 'open list' }, ...tab, search, back]
    case 'search':
      return [
        ...(rows.length ? [{ keys: '↓/Enter', label: 'results' }] : []),
        ...tab,
        { keys: 'Esc', label: query ? 'clear search' : 'leave search' },
      ]
    case 'models':
      return [
        { keys: '↑↓', label: 'model' },
        { keys: 'Enter', label: 'use' },
        ...tab,
        search,
        { keys: 'Ctrl+Y', label: 'copy ID', optional: true },
        back,
      ]
  }
}
