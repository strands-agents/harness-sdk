import { createContext, Fragment, useContext, type ReactElement } from 'react'
import { Box, type DOMElement } from '#ink'
import type { ChatPanel, ChatPanelRow, ChatSnapshot } from './chat/types.js'
import type { MetadataTarget } from './interaction.js'
import { contextColor, metadataPlacements } from './presentation.js'
import { panelHintLine, type PanelHint } from './panel-navigation.js'
import { Text, useTheme } from './theme.js'

/** The open panel and what its keys do now. */
export const PanelHelpContext = createContext<{ panel: ChatPanel; hints: readonly PanelHint[] } | undefined>(undefined)
export type FooterAction = 'settings' | 'setup' | 'help' | 'update' | 'parent'

export function panelModelId(panel: ChatPanel | undefined, row?: ChatPanelRow): string | undefined {
  if (panel?.kind !== 'models' || panel.awsProfile?.open) return undefined
  return row?.value || panel.body?.split('\n', 2)[1] || undefined
}

const PANEL_MODEL_ID_WIDTH = 24

export function PanelHelpFooter({
  width,
  centered = false,
  modelId,
}: {
  width: number
  centered?: boolean
  modelId?: string
}): ReactElement | null {
  const help = useContext(PanelHelpContext)
  if (!help) return null
  const { panel, hints } = help
  const displayedModelId = width >= 80 ? (modelId ?? panelModelId(panel)) : undefined
  const keys = panelHintLine(hints, width - (displayedModelId ? PANEL_MODEL_ID_WIDTH : 0))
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
