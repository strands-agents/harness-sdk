import type { Key } from '#ink'
import type { ChatEffortPanel } from '../chat/controller.js'
import { SPEED_STANDARD, SPEED_ULTRAFAST } from '../chat/panel-state.js'
import { adjacentSliderOption } from '../interaction.js'
import { panelIntent, type PanelHint } from '../panel-navigation.js'

export const EFFORT_ROW = 0
export const SPEED_ROW = 1

export interface EffortPanelActions {
  selectRow(row: number): void
  /** Applies `effort:<id>` or one of the two speeds. */
  apply(value: string): void
  close(): void
}

export function handleEffortPanelKey(
  character: string,
  key: Partial<Key>,
  { panel, row }: { panel: ChatEffortPanel; row: number },
  actions: EffortPanelActions
): void {
  const intent = panelIntent(character, key)
  const onSpeed = panel.ultrafast !== undefined && row === SPEED_ROW
  const setSpeed = (ultrafast: boolean): void => actions.apply(ultrafast ? SPEED_ULTRAFAST : SPEED_STANDARD)
  // Arrow keys already apply the choice, so Enter closes like Escape.
  if (key.return || intent?.type === 'back') return actions.close()
  if (intent?.type === 'act') {
    if (onSpeed) setSpeed(!panel.ultrafast)
    return
  }
  if (intent?.type === 'move' && panel.ultrafast !== undefined) {
    if (key.upArrow || key.downArrow) actions.selectRow(key.upArrow ? EFFORT_ROW : SPEED_ROW)
    return
  }
  if (intent?.type !== 'adjust') return
  if (onSpeed) {
    if ((intent.direction === 1) !== panel.ultrafast) setSpeed(!panel.ultrafast)
    return
  }
  const option = panel.slider.disabled ? undefined : adjacentSliderOption(panel.slider, intent.direction)
  if (option) actions.apply(`effort:${option.id}`)
}

export function effortPanelHints(panel: ChatEffortPanel): PanelHint[] {
  return [
    ...(panel.ultrafast === undefined ? [] : [{ keys: '↑↓', label: 'move' }]),
    { keys: '←→', label: 'change' },
    { keys: 'Enter', label: 'done' },
    { keys: 'Esc', label: 'close' },
  ]
}
