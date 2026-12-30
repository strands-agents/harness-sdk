import { createContext, Fragment, useContext, type ReactElement } from 'react'
import { Box, type DOMElement } from '#ink'
import type { ChatPanel, ChatPanelRow, ChatSnapshot } from './chat/types.js'
import type { MetadataTarget } from './interaction.js'
import { contextColor, metadataPlacements } from './presentation.js'
import { Text, useTheme } from './theme.js'

export const PanelHelpContext = createContext<ChatPanel | undefined>(undefined)
export type FooterAction = 'settings' | 'setup' | 'help' | 'update' | 'parent'

export function panelModelId(panel: ChatPanel | undefined, row?: ChatPanelRow): string | undefined {
  if (panel?.kind !== 'models' || panel.awsProfile?.open) return undefined
  return row?.value || panel.body?.split('\n', 2)[1] || undefined
}

export function PanelHelpFooter({
  width,
  centered = false,
  modelId,
  scrollable = false,
}: {
  width: number
  centered?: boolean
  modelId?: string
  scrollable?: boolean
}): ReactElement | null {
  const panel = useContext(PanelHelpContext)
  if (!panel) return null
  const displayedModelId = width >= 80 ? (modelId ?? panelModelId(panel)) : undefined
  const keys = panelHelpKeys(panel, width, scrollable)
  return (
    <Box
      width={Math.max(1, width)}
      height={1}
      flexShrink={0}
      justifyContent={displayedModelId ? 'space-between' : centered ? 'center' : 'flex-start'}
      overflow="hidden"
    >
      {displayedModelId ? (
        <Box flexShrink={1} marginRight={1} overflow="hidden">
          <Text dimColor wrap="truncate-end">
            {displayedModelId}
          </Text>
        </Box>
      ) : null}
      <Box flexShrink={displayedModelId ? 0 : 1} overflow="hidden">
        <Text dimColor wrap="truncate-end">
          {keys}
        </Text>
      </Box>
    </Box>
  )
}

function devErrorPanelKeys(panel: Extract<ChatPanel, { kind: 'error' }>, width: number, scrollable: boolean): string {
  const narrow = width < 60
  const keys = !scrollable
    ? 'Ctrl+Y copy error · Esc close'
    : narrow
      ? '↑↓ scroll · Ctrl+Y copy · Esc close'
      : '↑↓ / PgUp / PgDn scroll · Ctrl+Y copy error · Esc close'
  if (panel.modelSetup) return `${narrow ? 's set up' : 's set up a model'} · ${keys}`
  if (!panel.fixDirectory) return keys
  return `${narrow ? 'f fix' : 'f fix with Strands'} · ${keys}`
}

function panelHelpKeys(panel: ChatPanel, width: number, scrollable: boolean): string {
  if (panel.kind === 'agents' && panel.renameInput) return 'Enter save · Esc cancel'
  if (panel.kind === 'permission') {
    return panel.stage
      ? '↑↓←→ · Enter save rule · Esc back'
      : width < 64
        ? '↑↓←→ · Enter choose · Esc deny'
        : '↑↓←→ · Enter choose · PgUp/PgDn scroll · Esc deny once'
  }
  if (panel.kind === 'error' && (panel.copyable || panel.fixDirectory || panel.modelSetup)) {
    return devErrorPanelKeys(panel, width, scrollable)
  }
  if (panel.kind === 'error' && scrollable) {
    return width < 53 ? '↑↓ scroll · Esc close' : '↑↓ / PgUp / PgDn scroll · Esc close'
  }
  if (panel.kind === 'detail' || panel.kind === 'help-detail') {
    return width < 53 ? '↑↓ scroll · Esc back' : '↑↓ / PgUp / PgDn scroll · Esc back'
  }
  if (panel.kind === 'config') {
    return width < 53
      ? `${panel.configuration.project ? 'E open · ' : ''}←→ language · ↑↓ scroll · Esc`
      : `${panel.configuration.project ? 'E open · ' : ''}←→ language · ↑↓ / PgUp / PgDn scroll · Esc close`
  }
  if (panel.kind === 'effort') {
    return width < 53 ? '←→ · Enter done · Esc close' : '←→ change · Enter done · Esc close'
  }
  if (panel.kind === 'models' && panel.awsProfile?.open) {
    return width < 53 ? 'Tab · ↑↓ · Enter · Esc' : 'Tab section · ↑↓ · Enter choose · Esc back'
  }
  if (!panel.rows.some((row) => row.value !== undefined) && !(panel.kind === 'models' && panel.awsProfile)) {
    return 'Esc close'
  }
  switch (panel.kind) {
    case 'settings':
      if (panel.rows.some((row) => row.control?.kind === 'number' && row.control.editing)) {
        return width < 42 ? 'Enter save · Esc cancel' : '0-9 type a whole number · Enter save · Esc cancel'
      }
      return width < 42 ? '↑↓ move · ←→ change · Esc back' : '↑↓ · ←→ change · Tab section · Esc back'
    case 'help':
      return width < 53
        ? 'Tab · / search · ↑↓ · Enter · Esc'
        : 'Tab section · / search · ↑↓ · Enter open/run · Esc back'
    case 'models':
      return width < 53
        ? 'Ctrl+Y · Tab · / · ↑↓ · Enter · Esc'
        : 'Ctrl+Y copy ID · Tab section · / search in models · ↑↓ · Enter choose · Esc back'
    case 'sessions':
      return width < 53 ? 'Tab · / · ↑↓ · Enter · Esc' : 'Tab section · / search sessions · ↑↓ · Enter open · Esc back'
    case 'export':
      return '←→ / Tab choose · Enter continue · Esc back'
    case 'voice':
      return width < 53
        ? 'Tab · ↑↓ · ←→ · Space mute · Enter · Esc'
        : 'Tab section · ↑↓ move · ←→ change · Space mute · Enter choose · Esc back'
    case 'tools':
      return '↑↓ · Enter toggle · Esc save'
    case 'tasks':
      return width < 53 ? '/ search · ↑↓ · Enter · Esc' : '/ search tasks · ↑↓ · Enter open · Esc back'
    case 'permissions': {
      const custom = panel.slider.options.some((option) => option.id === 'custom' && option.active)
      return width < 53
        ? custom
          ? 'Tab · / · ←→ · ↑↓ · Enter · Esc'
          : '←→ mode · Tab tools · / search · Esc'
        : custom
          ? 'Tab section · / search tools · ←→ mode · ↑↓ · Enter toggle · Esc save'
          : '←→ mode · Tab tools · / search · choose Custom to edit · Esc save'
    }
    case 'mcp': {
      const toggle = panel.rows.some((row) => row.control) ? 'Enter toggle · ' : ''
      return width < 64
        ? `/ · ${toggle}→ info · ${panel.canRetry ? 'R · ' : ''}Esc`
        : `/ search · ↑↓ · ${toggle}→ details · ${panel.canRetry ? 'R retry · ' : ''}Esc back`
    }
    case 'skills':
      return '↑↓ · Enter choose · → details · Esc back'
    case 'agents':
      return width < 26
        ? 'Arrows · R rename · Esc'
        : width < 64
          ? '↑↓←→ · Enter open · R rename · Esc'
          : '↑↓←→ / Tab choose · Enter open · R rename · PgUp/PgDn scroll · Esc back'
    default:
      return panel.filters?.length ? 'Tab category · Enter · Esc back' : '↑↓ · Enter open · Esc back'
  }
}

export function ComposerFooter({
  snapshot,
  width,
  pressed,
  hovered,
  hoveredAction,
  availableUpdate,
  onMetadataElement,
  onActionElement,
}: {
  snapshot: ChatSnapshot
  width: number
  pressed?: MetadataTarget
  hovered?: MetadataTarget
  hoveredAction?: FooterAction
  availableUpdate?: string
  onMetadataElement?: (target: MetadataTarget, element: DOMElement | null) => void
  onActionElement?: (action: FooterAction, element: DOMElement | null) => void
}): ReactElement {
  const palette = useTheme()
  const { accent, foreground, warning } = palette
  return (
    <Box height={1} marginTop={1} width={width} flexShrink={0} paddingX={1} overflow="hidden">
      {metadataPlacements(snapshot, width, availableUpdate).map((segment) => (
        <Box
          key={segment.target}
          width={segment.width}
          flexShrink={0}
          justifyContent={segment.alignment}
          overflow="hidden"
        >
          {segment.actions ? (
            segment.actions.map((action, index) => (
              <Fragment key={action.target}>
                {index > 0 ? <Text>{'  '}</Text> : null}
                <Box ref={(element) => onActionElement?.(action.target, element)}>
                  <Text
                    color={hoveredAction === action.target ? accent : action.target === 'update' ? warning : foreground}
                  >
                    {action.text}
                  </Text>
                </Box>
              </Fragment>
            ))
          ) : segment.controls ? (
            segment.controls.map((control, index) => (
              <Fragment key={control.target}>
                {index > 0 ? <Text color={foreground}> • </Text> : null}
                <Box ref={(element) => onMetadataElement?.(control.target, element)}>
                  <Text
                    color={
                      hovered === control.target || pressed === control.target
                        ? accent
                        : control.target === 'context'
                          ? contextColor(snapshot.context, palette)
                          : foreground
                    }
                  >
                    {control.text}
                  </Text>
                </Box>
              </Fragment>
            ))
          ) : (
            <Text dimColor>{segment.text}</Text>
          )}
        </Box>
      ))}
    </Box>
  )
}
