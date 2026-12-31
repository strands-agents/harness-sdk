import type { Key } from '#ink'
import type { ChatConfigurationLanguage, ChatConfigurationSource, ChatDiffPreview } from '../../agent/types.js'
import type { ChatSnapshot } from '../chat/controller.js'
import { isConfigurationTool } from '../chat/state.js'
import {
  configurationDockCodeSize,
  configurationDockHeight,
  configurationDockWidth,
  detailPageSize,
  errorPanelLayout,
  permissionPanelLayout,
  scrollDetail,
} from '../interaction.js'
import { maxDetailScroll, maxPermissionScroll } from '../presentation.js'
import { configurationDocument, maxConfigurationScroll } from './configuration.js'

interface PanelScroll {
  maxScroll: number
  page: number
  /** The text is anchored to its end, so 0 is the bottom. */
  followTail: boolean
}

/** How far the text of a panel scrolls; `undefined` for a panel that lists rows. */
export function panelScroll({
  snapshot,
  terminalWidth,
  terminalHeight,
  composerHeight,
  panelFilter,
  panelSelection,
  party,
}: {
  snapshot: ChatSnapshot
  terminalWidth: number
  terminalHeight: number
  composerHeight?: number
  panelFilter: string
  panelSelection: number
  party: boolean
}): PanelScroll | undefined {
  const { panel } = snapshot
  switch (panel?.kind) {
    case 'detail':
    case 'help-detail':
    case 'question':
      return {
        maxScroll: maxDetailScroll(panel, terminalWidth, composerHeight),
        page: detailPageSize(composerHeight ?? terminalHeight),
        followTail: panel.followTail === true,
      }
    case 'error': {
      const { maxScroll, contentHeight } = errorPanelLayout(panel, Math.max(1, terminalWidth - 2), composerHeight)
      return { maxScroll, page: contentHeight, followTail: false }
    }
    case 'config': {
      const { maxScroll, codeSize } = configurationScrollBounds(
        panel.configuration,
        panelFilter,
        configurationDockWidth(terminalWidth, true),
        configurationDockHeight(snapshot, terminalHeight, terminalWidth, party),
        (language) => activeConfigurationDiff(snapshot, language)
      )
      return { maxScroll, page: codeSize.height, followTail: false }
    }
    case 'permission': {
      const width = Math.max(1, terminalWidth - 2)
      const { previewHeight } = permissionPanelLayout(width, composerHeight ?? terminalHeight, panel.rows.length)
      return {
        maxScroll: maxPermissionScroll(panel, terminalHeight, terminalWidth, composerHeight, panelSelection),
        page: Math.max(1, previewHeight - 1),
        followTail: false,
      }
    }
    default:
      return undefined
  }
}

/** The scroll position after ↑↓, Page Up/Down, Home, or End. */
export function scrollByKey(current: number, key: Partial<Key>, { maxScroll, page, followTail }: PanelScroll): number {
  if (key.home) return followTail ? maxScroll : 0
  if (key.end) return followTail ? 0 : maxScroll
  const direction = key.upArrow || key.pageUp ? -1 : 1
  return scrollDetail(current, direction, maxScroll, followTail, key.pageUp || key.pageDown ? page : 1)
}

export function configurationScrollBounds(
  configuration: ChatConfigurationSource,
  language: string,
  dockWidth: number,
  dockHeight: number,
  diffFor: (language: ChatConfigurationLanguage) => ChatDiffPreview | undefined
): { maxScroll: number; codeSize: { width: number; height: number } } {
  const selected = configurationDocument(configuration, language)
  const codeSize = configurationDockCodeSize(dockWidth, dockHeight)
  const maxScroll = maxConfigurationScroll(
    selected.document.source,
    codeSize.width,
    codeSize.height,
    diffFor(selected.language)
  )
  return { maxScroll, codeSize }
}

function activeConfigurationDiff(
  snapshot: ChatSnapshot,
  language: ChatConfigurationLanguage
): ChatDiffPreview | undefined {
  const active = (snapshot.activeTurn ?? snapshot.completedTurns.at(-1))?.entries.some(
    (entry) => entry.type === 'tool' && isConfigurationTool(entry.name)
  )
  return active ? snapshot.configurationDiffs?.[language] : undefined
}
