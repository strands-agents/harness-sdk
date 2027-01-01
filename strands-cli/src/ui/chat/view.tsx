import { useCallback, useMemo, useRef, useSyncExternalStore, type ReactElement, type ReactNode, type Ref } from 'react'
import type { DOMElement } from '#ink'
import stringWidth from 'string-width'
import { isRecord } from '../../values.js'

import type { ChatAttachment, ChatConfigurationLanguage, ChatTask, ChatTurn } from '../../agent/types.js'
import type {
  ChatMcpStartup,
  ChatPanel,
  ChatSnapshot,
  ChatVoiceStore,
  DevChatJob,
  DevChatJobGroup,
  DevJobTarget,
} from './controller.js'
import { isConfigurationTool, listedBackgroundTasks } from './state.js'
import {
  commandAssistance as commandAssistanceForInput,
  type CommandAssistance,
  type LocalCommandSpec,
  type CommandToken,
} from './commands.js'
import { composerMaxRows, promptEditorHeight, readableText } from '../../terminal/composer.js'
import type { ScreenSelectionSegment } from '../../terminal/mouse-input.js'
import { VOICE_METER_WIDTH, voiceMeterFill } from '../../agent/voice.js'
import {
  composerPanelHeight,
  composerStatusLayout,
  voiceErrorLines,
  configurationDockWidth,
  CONFIG_DOCK_CHROME_HEIGHT,
  CONFIG_DOCK_GAP,
  CONFIG_DOCK_MIN_HEIGHT,
  CONFIG_DOCK_MIN_TERMINAL_WIDTH,
  devPanelHeight,
  isComposerPanel,
  isOutlinedComposerPanel,
  type MetadataTarget,
  type ModelPanelFocus,
} from '../interaction.js'
import { attachmentsWidth, PromptEditor, promptContentSize, CommandPalette } from './prompt.js'
import { ResourcePanel } from '../panels/panel.js'
import { DEV_PANEL_FRAME_COLUMNS, DevPanelFrame, type DevPanelClicks } from '../panels/dev.js'
import { AgentsPanel, agentGridLayout, clampAgentGridViewport } from '../panels/agents.js'
import {
  FROG_ANIMATION_HEIGHT,
  FrogEasterEgg,
  type FrogVariant,
  VOICE_FROG_HEIGHT,
  VOICE_FROG_WIDTH,
  VoiceFrog,
} from '../frog.js'
import {
  RisingStartupCard,
  StartupContentRows,
  StartupView,
  startupHeaderLayout,
  useBrandAnimation,
  useIntroPlaying,
} from '../startup.js'
import { SelectionOverlay, TranscriptViewport } from './transcript.js'
import { SkillText } from './transcript-turn.js'
import { TurnStatusLine } from './turn-status.js'
import { MarkdownWidthContext } from '../markdown.js'
import { PARTY_FRAME_INTERVAL_MS, usePartyFrame, useSpinner, FadeIn } from '../animation.js'
import { Box, Text, ThemeProvider, useTheme } from '../theme.js'
import { ComposerFooter, PanelHelpContext, type FooterAction } from '../footer.js'
import { isMaxEffort } from '../panels/models.js'
import { panelHintLine, panelHints, type PanelHint } from '../panel-navigation.js'
import { panelKeys, type PanelView } from '../panels/panel-keys.js'
import { panelScroll } from '../panels/panel-scroll.js'
import { draftAttachmentRows, type AttachmentRemoval } from '../media.js'
import { clipboardNoticeText, type ClipboardNotice } from '../clipboard.js'
import {
  CONFIGURATION_OPEN_CONTROL,
  ConfigurationDock,
  passiveConfigurationDockHeight,
} from '../panels/configuration.js'
import { sanitizeTerminalText } from '../../terminal/text.js'

const QUEUED_PROMPT_ACTIONS = [
  { action: 'up', label: '↑', enter: 'moves it up' },
  { action: 'down', label: '↓', enter: 'moves it down' },
  { action: 'edit', label: 'Edit', enter: 'edits it' },
  { action: 'steer', label: 'Steer', enter: 'sends it now' },
  { action: 'delete', label: 'Delete', enter: 'deletes it' },
] as const
export type QueuedPromptAction = (typeof QUEUED_PROMPT_ACTIONS)[number]['action']
export type QueuedPromptTarget = `${string}:${QueuedPromptAction}`

/** What can be done with the message at `index` of those the user has queued. */
export const queuedPromptActions = (index: number, count: number): readonly QueuedPromptAction[] =>
  QUEUED_PROMPT_ACTIONS.map(({ action }) => action).filter(
    (action) => !(action === 'up' && index === 0) && !(action === 'down' && index === count - 1)
  )

/** Below this width, the queue leaves out the word "Queued" to have room for the messages. */
const NARROW_QUEUE_WIDTH = 65

const STARTUP_CARD_MIN_CONTENT_ROWS = 12
const STARTUP_CARD_BORDER_ROWS = 2
const STARTUP_CARD_PADDING_ROWS = 4
// The harness picker is the shortest startup card: ten rows and its border.
const STARTUP_CARD_MIN_ROWS = 12

const startupCardLayout = (
  terminalHeight: number,
  { headerHeight, paddingTop, lockupHeight }: ReturnType<typeof startupHeaderLayout>
): { top: number; padding: 0 | 1; contentRows: number } => {
  const logoBottom = paddingTop + lockupHeight
  const paddedFrameRows = STARTUP_CARD_BORDER_ROWS + STARTUP_CARD_PADDING_ROWS
  const padding = terminalHeight - headerHeight - paddedFrameRows >= STARTUP_CARD_MIN_CONTENT_ROWS ? 1 : 0
  const frameRows = padding ? paddedFrameRows : STARTUP_CARD_BORDER_ROWS
  const top = Math.max(logoBottom, Math.min(headerHeight, terminalHeight - frameRows - STARTUP_CARD_MIN_CONTENT_ROWS))
  return { top, padding, contentRows: Math.max(1, terminalHeight - top - frameRows) }
}

/** What the mouse is over. A row and the control in it are both lit. */
export interface HoveredParts {
  hoveredPanelRow?: number | undefined
  hoveredPanelControl?: string | undefined
  hoveredPanelFilter?: string | undefined
  hoveredSuggestion?: number | undefined
  hoveredAction?: FooterAction | undefined
  hoveredJumpToBottom?: boolean | undefined
  hoveredMetadata?: MetadataTarget | undefined
  hoveredBackgroundTask?: boolean | undefined
  hoveredDevJobs?: boolean | undefined
}

/** What the mouse button went down on. */
export interface PressedParts {
  pressedMetadata?: MetadataTarget | undefined
  pressedPanelFilter?: string | undefined
  pressedPanelRow?: number | undefined
  pressedPanelControl?: string | undefined
  pressedSuggestion?: number | undefined
  pressedQueuedPrompt?: QueuedPromptTarget | undefined
}

export function ChatView(props: Parameters<typeof ChatViewContent>[0]): ReactElement {
  return (
    <ThemeProvider settings={props.snapshot.settings}>
      <ChatViewContent {...props} />
    </ThemeProvider>
  )
}

function ChatViewContent({
  startupContent,
  onActionElement,
  snapshot,
  input,
  cursor,
  terminalWidth = 80,
  terminalHeight = 24,
  screenRef,
  overlayRef,
  commandAssistance,
  suggestions,
  commandTokens = [],
  suggestionSelection = 0,
  panelSelection = 0,
  panelViewportStart = 0,
  panelQuery = '',
  agentNameEditor,
  panelFilter = 'all',
  modelPanelFocus = 'models',
  modelProfileSelection = 0,
  detailScroll = 0,
  permissionNotice,
  dockLanguage,
  dockScroll,
  transcriptTop,
  transcriptHeld = false,
  transcriptSelection,
  statusScroll = 0,
  onTranscriptElement,
  onTranscriptMeasure,
  onDeckElement,
  pressedMetadata,
  hoveredMetadata,
  hoveredAction,
  availableUpdate,
  pressedPanelFilter,
  hoveredPanelFilter,
  pressedPanelRow,
  hoveredPanelRow,
  pressedPanelControl,
  hoveredPanelControl,
  pressedSuggestion,
  hoveredSuggestion,
  pressedQueuedPrompt,
  editingQueuedPromptId,
  focusedQueuedPrompt,
  focusedBackgroundTask,
  hoveredBackgroundTask,
  focusedDevJob,
  hoveredDevJobs,
  onDevJobsElement,
  devPanelClicks,
  panelKeyboard = true,
  onPanelBlur,
  onMetadataElement,
  onPanelElement,
  onDockElement,
  onPanelRowElement,
  onPanelControlElement,
  onPanelFilterElement,
  onPanelSearchElement,
  onPanelSliderElement,
  onSuggestionElement,
  onQueuedPromptElement,
  onBackgroundTaskElement,
  onStatusElement,
  onFrogElement,
  onJumpToBottomElement,
  hoveredJumpToBottom = false,
  expandedToolGroups,
  onToolGroupElement,
  frogBrandAnimationId,
  introStartedAt,
  panelRows,
  composerHeight,
  frog,
  onFrogComplete,
  selection,
  voice,
  clipboardNotice,
  attachments = [],
  attachmentRemoval,
  party = false,
  entranceFade = true,
}: {
  startupContent?: ReactNode
  onActionElement?: (action: FooterAction, element: DOMElement | null) => void
  snapshot: ChatSnapshot
  input: string
  cursor: number
  terminalWidth?: number
  terminalHeight?: number
  screenRef?: Ref<DOMElement>
  /** What is drawn over the screen for a moment; a selection takes the text below it. */
  overlayRef?: Ref<DOMElement>
  commandAssistance?: CommandAssistance
  suggestions?: readonly LocalCommandSpec[]
  commandTokens?: readonly CommandToken[]
  suggestionSelection?: number
  panelSelection?: number
  panelViewportStart?: number
  panelQuery?: string
  agentNameEditor?: { input: string; cursor: number }
  panelFilter?: string
  modelPanelFocus?: ModelPanelFocus
  modelProfileSelection?: number
  detailScroll?: number
  /** Shown with the choices of a permission question while the user types. */
  permissionNotice?: string
  dockLanguage?: ChatConfigurationLanguage
  dockScroll?: number
  /** The first transcript row on screen; without it the transcript follows its end. */
  transcriptTop?: number
  /** A selection drag keeps the transcript still. */
  transcriptHeld?: boolean
  transcriptSelection?: readonly ScreenSelectionSegment[]
  statusScroll?: number
  onTranscriptElement?: (element: DOMElement | null) => void
  onTranscriptMeasure?: (maximum: number, shift: number) => void
  /** The composer and what rises from it, which can cover the end of the transcript. */
  onDeckElement?: (element: DOMElement | null) => void
  availableUpdate?: string
  editingQueuedPromptId?: string
  focusedQueuedPrompt?: QueuedPromptTarget
  focusedBackgroundTask?: string
  focusedDevJob?: DevJobTarget
  onDevJobsElement?: (element: DOMElement | null) => void
  devPanelClicks?: DevPanelClicks
  panelKeyboard?: boolean
  onPanelBlur?: () => void
  onMetadataElement?: (target: MetadataTarget, element: DOMElement | null) => void
  onPanelElement?: (element: DOMElement | null) => void
  onDockElement?: (element: DOMElement | null) => void
  onPanelRowElement?: (index: number, element: DOMElement | null) => void
  onPanelControlElement?: (key: string, element: DOMElement | null) => void
  onPanelFilterElement?: (id: string, element: DOMElement | null) => void
  onPanelSearchElement?: (element: DOMElement | null) => void
  onPanelSliderElement?: (key: string, element: DOMElement | null) => void
  onSuggestionElement?: (index: number, element: DOMElement | null) => void
  onQueuedPromptElement?: (target: QueuedPromptTarget, element: DOMElement | null) => void
  onBackgroundTaskElement?: (element: DOMElement | null) => void
  onStatusElement?: (element: DOMElement | null) => void
  onFrogElement?: (element: DOMElement | null) => void
  onJumpToBottomElement?: (element: DOMElement | null) => void
  expandedToolGroups?: ReadonlySet<string>
  onToolGroupElement?: (id: string, element: DOMElement | null) => void
  frogBrandAnimationId?: number
  introStartedAt?: number
  /** Skips the command deck's mount fade when the deck was already on screen (controller swap, setup return). */
  entranceFade?: boolean
  panelRows?: ChatPanel['rows']
  composerHeight?: number
  frog?: { id: number; variant: FrogVariant }
  onFrogComplete?: (id: number) => void
  selection?: readonly ScreenSelectionSegment[]
  voice?: ChatVoiceStore
  clipboardNotice?: ClipboardNotice
  attachments?: readonly ChatAttachment[]
  attachmentRemoval?: AttachmentRemoval
  party?: boolean
} & HoveredParts &
  PressedParts): ReactElement {
  const { canvas, foreground, accent, panel, selection: selectionBackground } = useTheme()
  const resolvedCommandAssistance =
    commandAssistance ??
    (suggestions === undefined ? commandAssistanceForInput(input, commandTokens[0]?.token) : undefined)
  const resolvedSuggestions = suggestions ?? resolvedCommandAssistance?.completions ?? []
  const hasActivity =
    snapshot.completedTurns.length > 0 || snapshot.activeTurn !== undefined || snapshot.notices.length > 0
  const composerPanel = isComposerPanel(snapshot.panel?.kind) ? snapshot.panel : undefined
  const openDevPanel = snapshot.panel?.kind === 'dev' ? snapshot.panel : undefined
  // A docked dev panel goes back above the chat input on a small terminal, judged by the terminal size alone.
  const dockedDevPanel =
    openDevPanel?.dock?.() === true &&
    terminalWidth >= CONFIG_DOCK_MIN_TERMINAL_WIDTH &&
    terminalHeight >= CONFIG_DOCK_MIN_HEIGHT + CONFIG_DOCK_CHROME_HEIGHT
      ? openDevPanel
      : undefined
  const devPanel = dockedDevPanel ? undefined : openDevPanel
  const devPanelFrame = {
    active: panelKeyboard,
    ...(onPanelElement ? { onElement: onPanelElement } : {}),
    ...(onPanelBlur ? { blur: onPanelBlur } : {}),
    ...(devPanelClicks ? { clicks: devPanelClicks } : {}),
  }
  const keyView = {
    snapshot,
    input,
    terminalWidth,
    terminalHeight,
    panelQuery,
    panelFilter,
    modelPanelFocus,
    modelProfileSelection,
    panelSelection,
    party,
    ...(panelRows ? { panelRows } : {}),
    ...(composerHeight === undefined ? {} : { composerHeight }),
  } satisfies PanelView & { party: boolean }
  const keys = panelKeys(keyView)
  // Measuring wraps the whole text, which can be a long log.
  const scrollable = useMemo(
    () => (panelScroll(keyView)?.maxScroll ?? 0) > 0,
    [snapshot, terminalWidth, terminalHeight, composerHeight, panelFilter, panelSelection, party]
  )
  const keyHints = keys ? panelHints(keys).filter(({ scrolls }) => !scrolls || scrollable) : []
  const maxEffort = composerPanel?.kind === 'effort' && isMaxEffort(composerPanel.slider)
  const composerPanelOutlined = isOutlinedComposerPanel(composerPanel)
  const showCommandPicker = resolvedCommandAssistance !== undefined && !snapshot.panel
  const showVoiceStatus = snapshot.voice !== undefined && snapshot.voice.status !== 'off'
  const activeBackgroundTasks = listedBackgroundTasks(snapshot)
  const backgroundTaskIndex = Math.max(
    0,
    activeBackgroundTasks.findIndex((task) => task.id === focusedBackgroundTask)
  )
  const backgroundTask = activeBackgroundTasks[backgroundTaskIndex]
  const statusHint = input.startsWith('/') ? 'click view' : input ? 'Tab view' : '↓ view'
  const startSpinner = useSpinner(snapshot.starting === true, snapshot.settings.animations)
  const mcpStartupSpinner = useSpinner(snapshot.mcpStartup !== undefined, snapshot.settings.animations)
  const partyFrame = usePartyFrame((party || maxEffort) && snapshot.settings.animations)
  const currentStatusLayout = composerStatusLayout(snapshot, terminalHeight, terminalWidth)
  const statusLayoutRef = useRef(currentStatusLayout)
  // Rows that come or go above the message box would move the text being selected.
  if (!transcriptHeld) statusLayoutRef.current = currentStatusLayout
  const statusLayout = statusLayoutRef.current
  const statusOffset = Math.max(0, Math.min(statusScroll, statusLayout.maxScroll))
  const canConfigure = snapshot.runtime.tools.some(({ name }) => isConfigurationTool(name))
  const showConfigurationHint =
    canConfigure &&
    !hasActivity &&
    snapshot.status === 'idle' &&
    !snapshot.panel &&
    !showCommandPicker &&
    !clipboardNotice &&
    statusLayout.height === 0
  const { turnRows } = statusLayout
  // A turn that starts or ends resizes neither the message box nor what is sized with it, so these leave out its rows.
  const waitingRows = statusLayout.height - turnRows + Number(showConfigurationHint)
  const composerStatusRows = turnRows + waitingRows
  const editorWidth = Math.max(1, terminalWidth - 2)
  const suggestionCapacity = Math.max(1, Math.min(5, terminalHeight - waitingRows - 10))
  const suggestionRows = showCommandPicker
    ? Math.min(suggestionCapacity, resolvedSuggestions.length) +
      Number(resolvedCommandAssistance.signature !== undefined) +
      Number(resolvedCommandAssistance.message !== undefined) +
      2
    : 0
  const editorMaxRows = composerMaxRows(terminalHeight, waitingRows + suggestionRows)
  const editorMaxHeight = Math.max(party ? 3 : 1, terminalHeight - composerStatusRows - suggestionRows - 2)
  const attachmentRows =
    !composerPanel && !snapshot.panel
      ? draftAttachmentRows(attachments.length, attachmentsWidth(editorWidth), editorMaxHeight)
      : 0
  const editorHeight = composerPanel
    ? (composerHeight ?? composerPanelHeight(snapshot, terminalHeight, party, terminalWidth))
    : promptEditorHeight(
        input,
        cursor,
        editorWidth,
        editorMaxRows,
        snapshot.panel !== undefined,
        party,
        editorMaxHeight,
        attachmentRows
      )
  const restingEditorHeight = composerPanel
    ? promptEditorHeight('', 0, editorWidth, editorMaxRows, false, party, editorMaxHeight)
    : editorHeight
  // A panel that would dock to be read (a change to review) keeps that claim when the terminal is too narrow to dock.
  const devPanelShare = devPanel
    ? Math.min(
        devPanelHeight(terminalHeight, waitingRows + restingEditorHeight + 2, devPanel.dock?.() === true),
        Math.max(0, terminalHeight - composerStatusRows - restingEditorHeight - 2)
      )
    : 0
  const devPanelWanted = devPanel?.contentRows?.(Math.max(1, editorWidth - DEV_PANEL_FRAME_COLUMNS))
  const devPanelRows =
    devPanelWanted === undefined ? devPanelShare : Math.max(1, Math.min(devPanelShare, devPanelWanted + 2))
  const commandDeckHeight = composerStatusRows + restingEditorHeight + 2 + devPanelRows
  // A composer panel opens at full size and fades in; its contents carry the only animation.
  const expandedCommandDeckHeight = composerStatusRows + suggestionRows + editorHeight + 2 + devPanelRows
  // The chat ends above an approval, which waits on the reader, and above a quick question, which is read beside the work.
  const endsAbovePanel = composerPanel?.kind === 'permission' || composerPanel?.kind === 'question'
  const reservedDeckHeight = endsAbovePanel ? expandedCommandDeckHeight : commandDeckHeight
  const coveredRows = Math.max(0, expandedCommandDeckHeight - reservedDeckHeight)
  // The dock stays up after a configuration turn ends, until the next prompt starts a turn.
  const configurationTurn = (snapshot.activeTurn ?? snapshot.completedTurns.at(-1))?.entries.some(
    (entry) =>
      entry.type === 'tool' &&
      isConfigurationTool(entry.name) &&
      isRecord(entry.input) &&
      (entry.input.action === 'update' || entry.input.action === 'apply')
  )
  const configurationPanel = snapshot.panel?.kind === 'config' ? snapshot.panel : undefined
  const liveConfiguration = snapshot.configuration ?? configurationPanel?.configuration
  const topHeight = Math.max(1, terminalHeight - commandDeckHeight)
  const explicitConfiguration = configurationPanel !== undefined
  // The dock ends above a risen composer panel so its frame stays whole; the passive dock also
  // shrinks to its content, capped at half the available rows, so it stops dominating the screen.
  const dockAvailableHeight = Math.max(1, terminalHeight - expandedCommandDeckHeight)
  const dockHeight =
    explicitConfiguration || liveConfiguration === undefined
      ? dockAvailableHeight
      : passiveConfigurationDockHeight(
          dockAvailableHeight,
          liveConfiguration,
          snapshot.configurationDiffs,
          dockLanguage,
          configurationDockWidth(terminalWidth, false)
        )
  const showDockedDevPanel = dockedDevPanel !== undefined
  const showConfigurationDock =
    !showDockedDevPanel &&
    liveConfiguration !== undefined &&
    (explicitConfiguration || configurationTurn) &&
    (explicitConfiguration || terminalWidth >= CONFIG_DOCK_MIN_TERMINAL_WIDTH) &&
    topHeight + turnRows >= (explicitConfiguration ? CONFIG_DOCK_CHROME_HEIGHT : CONFIG_DOCK_MIN_HEIGHT)
  const wideConfigurationDock =
    (showConfigurationDock || showDockedDevPanel) && terminalWidth >= CONFIG_DOCK_MIN_TERMINAL_WIDTH
  const configDockWidth =
    showConfigurationDock || showDockedDevPanel
      ? configurationDockWidth(terminalWidth, explicitConfiguration && showConfigurationDock, showDockedDevPanel)
      : 0
  const configDockLeft = wideConfigurationDock ? Math.max(0, terminalWidth - 2 - configDockWidth) : 0
  const startupReservedRightWidth = wideConfigurationDock ? configDockWidth + CONFIG_DOCK_GAP : 0
  // The transcript reflows into the space left of the dock instead of running underneath it.
  const transcriptReservedRightWidth = hasActivity ? startupReservedRightWidth : 0
  const startupRows = terminalHeight - commandDeckHeight + turnRows
  const startupAvailableHeight = startupRows + devPanelRows
  const startupHeader = startupHeaderLayout(
    terminalWidth,
    startupAvailableHeight,
    startupReservedRightWidth,
    startupContent ? Math.min(startupRows, terminalHeight - STARTUP_CARD_MIN_ROWS) : startupRows
  )
  const startupCard = startupCardLayout(terminalHeight, startupHeader)
  // The turn line ends beside the frog, which therefore stays put when a turn starts.
  const voiceFrogTop = terminalHeight - expandedCommandDeckHeight + turnRows - VOICE_FROG_HEIGHT
  const voiceFrogCoversLogo =
    !hasActivity &&
    voiceFrogTop <= startupHeader.paddingTop + startupHeader.lockupHeight &&
    terminalWidth + startupHeader.lockupWidth > 2 * (terminalWidth - VOICE_FROG_WIDTH)
  const showVoiceFrog =
    showVoiceStatus && snapshot.voice?.status !== 'error' && !frog && voiceFrogTop >= 0 && !voiceFrogCoversLogo
  const introPlaying = useIntroPlaying(introStartedAt, snapshot.settings.animations)
  // The rows under the logo are for the intro's hopping frog; a conversation takes them back.
  const conversationLogoRows =
    (snapshot.completedTurns.length > 0 || snapshot.activeTurn) && !introPlaying
      ? startupHeader.paddingTop + startupHeader.lockupHeight + 1
      : Infinity
  const startupLogoRows = Math.min(
    startupContent ? startupCard.top + startupCard.padding : conversationLogoRows,
    startupRows
  )
  const shownTurns = useMemo(
    () => (snapshot.status === 'interrupting' ? withLastTurnRunning(snapshot.completedTurns) : snapshot.completedTurns),
    [snapshot.status, snapshot.completedTurns]
  )
  // A stable header element keeps the memoized transcript from re-rendering on spinner ticks.
  const { settings } = snapshot
  const frogBrandElapsedMs = useBrandAnimation(frogBrandAnimationId, settings.animations)
  const startupView = useMemo(
    () => (
      <StartupView
        terminalWidth={terminalWidth}
        availableHeight={startupAvailableHeight}
        animate={settings.animations}
        reservedRightWidth={startupReservedRightWidth}
        {...(Number.isFinite(startupLogoRows) ? { maxHeight: startupLogoRows } : {})}
        {...(introStartedAt !== undefined ? { introStartedAt } : {})}
        theme={settings.frogTheme}
        partyElapsedMs={partyFrame * PARTY_FRAME_INTERVAL_MS}
        {...(frogBrandAnimationId !== undefined ? { frogBrandElapsedMs } : {})}
        {...(onFrogElement ? { onFrogElement } : {})}
        party={party}
      />
    ),
    [
      terminalWidth,
      startupAvailableHeight,
      startupLogoRows,
      settings.animations,
      startupReservedRightWidth,
      introStartedAt,
      settings.frogTheme,
      partyFrame,
      frogBrandAnimationId,
      frogBrandElapsedMs,
      onFrogElement,
      party,
    ]
  )
  if (snapshot.panel?.kind === 'agents') {
    const rows = panelRows ?? snapshot.panel.rows
    const { columns, capacity } = agentGridLayout(terminalWidth, terminalHeight)
    const start = clampAgentGridViewport(panelViewportStart, rows.length, capacity, columns)
    return (
      <Box ref={screenRef} width={terminalWidth} height={terminalHeight} overflow="hidden" position="relative">
        <PanelHelpContext value={{ panel: snapshot.panel, hints: keyHints }}>
          <AgentsPanel
            panel={snapshot.panel}
            rows={rows.slice(start, start + capacity)}
            selected={panelSelection}
            start={start}
            width={terminalWidth}
            height={terminalHeight}
            {...(agentNameEditor ? { nameEditor: agentNameEditor } : {})}
            {...(pressedPanelRow !== undefined ? { pressedRow: pressedPanelRow } : {})}
            {...(hoveredPanelRow !== undefined ? { hoveredRow: hoveredPanelRow } : {})}
            {...(onPanelElement ? { onPanelElement } : {})}
            {...(onPanelRowElement ? { onRowElement: onPanelRowElement } : {})}
            {...(onPanelControlElement ? { onControlElement: onPanelControlElement } : {})}
            {...(pressedPanelControl ? { pressedControl: pressedPanelControl } : {})}
            {...(hoveredPanelControl ? { hoveredControl: hoveredPanelControl } : {})}
            {...(clipboardNotice ? { clipboardNotice: clipboardNoticeText(clipboardNotice) } : {})}
          />
        </PanelHelpContext>
        <Box ref={overlayRef} position="absolute" width="100%" height={terminalHeight}>
          <SelectionOverlay segments={selection} />
        </Box>
      </Box>
    )
  }
  const panelView =
    snapshot.panel && snapshot.panel.kind !== 'config' && snapshot.panel.kind !== 'dev' ? (
      <PanelHelpContext value={{ panel: snapshot.panel, hints: keyHints }}>
        <ResourcePanel
          panel={snapshot.panel}
          context={snapshot.context}
          settings={snapshot.settings}
          selected={panelSelection}
          viewportStart={panelViewportStart}
          terminalWidth={terminalWidth}
          terminalHeight={terminalHeight}
          {...(composerPanel
            ? {
                composer: promptContentSize(editorWidth, editorHeight, composerPanelOutlined),
              }
            : {})}
          query={panelQuery}
          filter={panelFilter}
          modelPanelFocus={modelPanelFocus}
          modelProfileSelection={modelProfileSelection}
          detailScroll={detailScroll}
          {...(permissionNotice ? { permissionNotice } : {})}
          rows={panelRows ?? snapshot.panel.rows}
          energyFrame={partyFrame}
          {...(pressedPanelFilter ? { pressedFilter: pressedPanelFilter } : {})}
          {...(hoveredPanelFilter !== undefined ? { hoveredFilter: hoveredPanelFilter } : {})}
          {...(pressedPanelRow !== undefined ? { pressedRow: pressedPanelRow } : {})}
          {...(hoveredPanelRow !== undefined ? { hoveredRow: hoveredPanelRow } : {})}
          {...(pressedPanelControl ? { pressedControl: pressedPanelControl } : {})}
          {...(hoveredPanelControl ? { hoveredControl: hoveredPanelControl } : {})}
          {...(onPanelElement ? { onPanelElement } : {})}
          {...(onPanelRowElement ? { onRowElement: onPanelRowElement } : {})}
          {...(onPanelControlElement ? { onControlElement: onPanelControlElement } : {})}
          {...(onPanelFilterElement ? { onFilterElement: onPanelFilterElement } : {})}
          {...(onPanelSearchElement ? { onSearchElement: onPanelSearchElement } : {})}
          {...(onPanelSliderElement ? { onSliderElement: onPanelSliderElement } : {})}
        />
      </PanelHelpContext>
    ) : null
  return (
    <Box
      ref={screenRef}
      flexDirection="column"
      width={Math.max(1, terminalWidth)}
      height={Math.max(1, terminalHeight)}
      paddingX={1}
      overflow="hidden"
      position="relative"
    >
      <Box flexGrow={1} overflowY="hidden" position="relative">
        {!showConfigurationDock || wideConfigurationDock ? (
          <Box
            width="100%"
            flexGrow={1}
            flexDirection="column"
            overflowY="hidden"
            paddingRight={transcriptReservedRightWidth}
          >
            {hasActivity ? (
              <MarkdownWidthContext value={Math.max(1, terminalWidth - 2 - transcriptReservedRightWidth)}>
                <TranscriptViewport
                  header={startupView}
                  turns={shownTurns}
                  {...(snapshot.panel?.kind === 'permission'
                    ? { approvalToolName: snapshot.panel.request.toolName }
                    : {})}
                  notices={snapshot.notices}
                  settings={snapshot.settings}
                  {...(transcriptTop !== undefined ? { top: transcriptTop } : {})}
                  held={transcriptHeld}
                  {...(transcriptSelection ? { selection: transcriptSelection } : {})}
                  layoutKey={`${terminalWidth}:${transcriptReservedRightWidth}`}
                  rows={terminalHeight - reservedDeckHeight}
                  {...(snapshot.runtime.devWorkspace
                    ? {
                        noticesAboveTurns: true,
                        coveredBottomRows: coveredRows,
                      }
                    : {})}
                  {...(expandedToolGroups ? { expandedToolGroups } : {})}
                  {...(onToolGroupElement ? { onToolGroupElement } : {})}
                  {...(onTranscriptElement ? { onElement: onTranscriptElement } : {})}
                  {...(onTranscriptMeasure ? { onMeasure: onTranscriptMeasure } : {})}
                  {...(snapshot.activeTurn ? { activeTurn: snapshot.activeTurn } : {})}
                />
              </MarkdownWidthContext>
            ) : (
              startupView
            )}
          </Box>
        ) : null}
        {showDockedDevPanel && dockedDevPanel ? (
          <Box
            position="absolute"
            marginLeft={configDockLeft}
            width={configDockWidth}
            height={dockAvailableHeight}
            flexShrink={0}
          >
            <DevPanelFrame
              panel={dockedDevPanel}
              width={configDockWidth}
              height={dockAvailableHeight}
              {...devPanelFrame}
            />
          </Box>
        ) : null}
        {showConfigurationDock && liveConfiguration ? (
          <Box
            position="absolute"
            marginLeft={configDockLeft}
            width={configDockWidth}
            height={dockHeight}
            flexShrink={0}
          >
            <ConfigurationDock
              configuration={liveConfiguration}
              explicit={explicitConfiguration}
              {...(configurationTurn ? { configurationDiffs: snapshot.configurationDiffs } : {})}
              {...(configurationPanel
                ? { language: panelFilter, scroll: detailScroll }
                : {
                    ...(dockLanguage ? { language: dockLanguage } : {}),
                    ...(dockScroll !== undefined ? { scroll: dockScroll } : {}),
                  })}
              width={configDockWidth}
              height={dockHeight}
              {...(pressedPanelFilter ? { pressedFilter: pressedPanelFilter } : {})}
              {...(hoveredPanelFilter ? { hoveredFilter: hoveredPanelFilter } : {})}
              pressedOpen={pressedPanelControl === CONFIGURATION_OPEN_CONTROL}
              hoveredOpen={hoveredPanelControl === CONFIGURATION_OPEN_CONTROL}
              onElement={(element: DOMElement | null): void => {
                onDockElement?.(element)
                if (explicitConfiguration) onPanelElement?.(element)
              }}
              {...(onPanelFilterElement ? { onFilterElement: onPanelFilterElement } : {})}
              {...(onPanelControlElement
                ? {
                    onOpenElement: (element: DOMElement | null) =>
                      onPanelControlElement(CONFIGURATION_OPEN_CONTROL, element),
                  }
                : {})}
            />
          </Box>
        ) : null}
      </Box>
      <Box height={reservedDeckHeight} flexShrink={0} />
      <FadeIn animate={settings.animations && entranceFade} background={canvas}>
        <Box
          {...(onDeckElement ? { ref: onDeckElement } : {})}
          position="absolute"
          display={startupContent ? 'none' : 'flex'}
          marginTop={Math.max(0, terminalHeight - expandedCommandDeckHeight)}
          width={editorWidth}
          height={expandedCommandDeckHeight}
          flexDirection="column"
          // Painted only over text it covers, because every update of a painted row writes the row to its end.
          {...(coveredRows > 0 ? { backgroundColor: canvas } : {})}
        >
          <Box width="100%" flexShrink={0} flexDirection="column">
            {turnRows > 0 ? (
              <TurnStatusLine
                snapshot={snapshot}
                inQueue={focusedQueuedPrompt !== undefined || editingQueuedPromptId !== undefined}
                width={Math.max(1, editorWidth - (showVoiceFrog ? VOICE_FROG_WIDTH : 0))}
                rows={turnRows}
              />
            ) : null}
            {devPanel ? (
              <DevPanelFrame panel={devPanel} width={editorWidth} height={devPanelRows} {...devPanelFrame} />
            ) : null}
            {statusLayout.maxScroll > 0 ? (
              <Box height={1} paddingX={1} flexShrink={0}>
                <Text dimColor wrap="truncate-end">
                  ↑ {statusOffset} hidden · ↓ {statusLayout.maxScroll - statusOffset} hidden · Scroll
                </Text>
              </Box>
            ) : null}
            <Box
              ref={onStatusElement}
              height={statusLayout.viewportHeight}
              flexShrink={0}
              flexDirection="column"
              justifyContent="flex-end"
              overflow="hidden"
            >
              <Box
                flexDirection="column"
                width="100%"
                flexShrink={0}
                marginBottom={statusOffset - statusLayout.maxScroll}
              >
                {snapshot.pendingSteering.length > 0 ? <SteeringSummary prompts={snapshot.pendingSteering} /> : null}
                <QueuedPromptSummary
                  prompts={snapshot.queuedPrompts}
                  narrow={terminalWidth < NARROW_QUEUE_WIDTH}
                  editable={!snapshot.panel}
                  {...(pressedQueuedPrompt ? { pressed: pressedQueuedPrompt } : {})}
                  {...(editingQueuedPromptId ? { editingId: editingQueuedPromptId } : {})}
                  {...(focusedQueuedPrompt ? { focused: focusedQueuedPrompt } : {})}
                  {...(onQueuedPromptElement ? { onActionElement: onQueuedPromptElement } : {})}
                />
                {snapshot.voice?.status === 'error' ? (
                  <VoiceError lines={voiceErrorLines(snapshot, terminalWidth)} />
                ) : showVoiceStatus ? (
                  <VoiceStatus snapshot={snapshot.voice!} {...(voice ? { voice } : {})} />
                ) : null}
                {snapshot.mcpStartup ? (
                  <McpStartupStatus startup={snapshot.mcpStartup} spinner={mcpStartupSpinner} />
                ) : null}
              </Box>
            </Box>
            {showConfigurationHint ? (
              <Box height={1} flexShrink={0} paddingX={1} overflow="hidden">
                <Text dimColor wrap="truncate-end">
                  Ask your agent to change its instructions, tools, or model.
                </Text>
              </Box>
            ) : null}
            {showCommandPicker ? (
              <CommandPalette
                commands={resolvedSuggestions}
                assistance={resolvedCommandAssistance}
                selected={suggestionSelection}
                width={editorWidth}
                capacity={suggestionCapacity}
                {...(pressedSuggestion !== undefined ? { pressed: pressedSuggestion } : {})}
                {...(hoveredSuggestion !== undefined ? { hovered: hoveredSuggestion } : {})}
                {...(onSuggestionElement ? { onRowElement: onSuggestionElement } : {})}
              />
            ) : null}
            <PromptEditor
              input={input}
              cursor={cursor}
              width={editorWidth}
              height={editorHeight}
              maxRows={editorMaxRows}
              maxHeight={editorMaxHeight}
              {...(snapshot.status === 'running' || snapshot.status === 'interrupting' || snapshot.composerStatus
                ? {
                    placeholder: openDevPanel?.sticky
                      ? 'Enter to send • ↑ back to the question'
                      : queuePlaceholder(snapshot, terminalWidth),
                  }
                : snapshot.queueHeld
                  ? { placeholder: 'Enter to send the waiting message • / for commands' }
                  : {})}
              {...(snapshot.starting ? { busyStatus: `${startSpinner} ${snapshot.composerStatus}` } : {})}
              commandTokens={commandTokens}
              {...(snapshot.panel && !composerPanel && !openDevPanel?.sticky
                ? { panelStatus: panelEditorStatus(snapshot.panel, keyHints, editorWidth - 4) }
                : {})}
              {...(focusedQueuedPrompt ? { panelStatus: queueKeys(focusedQueuedPrompt) } : {})}
              {...(focusedBackgroundTask || focusedDevJob ? { panelStatus: '←→ choose · Enter view · Esc back' } : {})}
              party={party}
              partyFrame={partyFrame}
              energy={maxEffort}
              energyFrame={partyFrame}
              transparent={composerPanel !== undefined && !composerPanelOutlined}
              attachments={attachments}
              {...(attachmentRemoval ? { attachmentRemoval } : {})}
            >
              {composerPanel ? panelView : null}
            </PromptEditor>
            {snapshot.parentAgent ? (
              <Box height={1} flexShrink={0} paddingX={1} justifyContent="space-between">
                <Box ref={(element) => onActionElement?.('parent', element)} flexShrink={1} marginRight={1}>
                  <Box flexShrink={1} overflow="hidden">
                    <Text color={hoveredAction === 'parent' ? accent : foreground} wrap="truncate-end">
                      ← {snapshot.parentAgent.name}
                    </Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text color={hoveredAction === 'parent' ? accent : foreground}> · Esc back</Text>
                  </Box>
                </Box>
                <Box flexShrink={0}>
                  <Text dimColor>
                    {terminalWidth >= 90 ? 'Temporary chat · closes on setup or exit' : 'Temporary chat'}
                  </Text>
                </Box>
              </Box>
            ) : null}
            {backgroundTask ? (
              <BackgroundTaskStatus
                task={backgroundTask}
                index={backgroundTaskIndex}
                total={activeBackgroundTasks.length}
                focused={focusedBackgroundTask !== undefined}
                hovered={hoveredBackgroundTask === true}
                hint={statusHint}
                {...(onBackgroundTaskElement ? { onElement: onBackgroundTaskElement } : {})}
              />
            ) : null}
            {snapshot.devJobs?.length ? (
              <DevJobsStatus
                groups={snapshot.devJobs}
                {...(focusedDevJob ? { focused: focusedDevJob } : {})}
                hovered={hoveredDevJobs === true}
                hint={statusHint}
                {...(onDevJobsElement ? { onElement: onDevJobsElement } : {})}
              />
            ) : null}
          </Box>
          {snapshot.runtime.model ? (
            <ComposerFooter
              snapshot={snapshot}
              width={editorWidth}
              {...(hoveredAction !== undefined ? { hoveredAction } : {})}
              {...(availableUpdate ? { availableUpdate } : {})}
              {...(pressedMetadata ? { pressed: pressedMetadata } : {})}
              {...(hoveredMetadata ? { hovered: hoveredMetadata } : {})}
              {...(onMetadataElement ? { onMetadataElement } : {})}
              {...(onActionElement ? { onActionElement } : {})}
            />
          ) : (
            <Box height={1} marginTop={1} flexShrink={0} />
          )}
        </Box>
      </FadeIn>
      {startupContent ? (
        <RisingStartupCard
          introStartedAt={introStartedAt}
          animate={settings.animations && startupHeader.fullLockup}
          width={editorWidth}
          height={terminalHeight}
          rise={terminalHeight - startupCard.top}
        >
          <Box flexBasis={startupCard.top} flexShrink={1} />
          <Box
            flexGrow={1}
            flexShrink={0}
            flexDirection="column"
            justifyContent="center"
            paddingX={1}
            paddingY={startupCard.padding}
          >
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor={accent}
              paddingX={1}
              paddingY={startupCard.padding}
            >
              <StartupContentRows value={startupCard.contentRows}>{startupContent}</StartupContentRows>
            </Box>
          </Box>
        </RisingStartupCard>
      ) : null}
      {snapshot.panel && snapshot.panel.kind !== 'config' && !openDevPanel && !composerPanel ? (
        <FadeIn key={snapshot.panel.kind} animate={settings.animations} background={canvas}>
          {panelView}
        </FadeIn>
      ) : null}
      {showVoiceFrog ? (
        <VoiceFrog
          snapshot={snapshot.voice!}
          {...(voice ? { voice } : {})}
          width={Math.max(1, terminalWidth - 2)}
          top={voiceFrogTop}
          animate={snapshot.settings.animations}
          theme={snapshot.settings.frogTheme}
        />
      ) : null}
      {hasActivity && transcriptTop !== undefined && !transcriptHeld && !snapshot.panel ? (
        <Box
          position="absolute"
          width="100%"
          marginTop={Math.max(0, terminalHeight - expandedCommandDeckHeight - 1)}
          justifyContent="center"
        >
          <Box
            {...(onJumpToBottomElement ? { ref: onJumpToBottomElement } : {})}
            paddingX={1}
            flexShrink={0}
            backgroundColor={hoveredJumpToBottom ? selectionBackground : panel}
          >
            <Text color={hoveredJumpToBottom ? accent : foreground}>Jump to bottom ↓</Text>
          </Box>
        </Box>
      ) : null}
      <Box ref={overlayRef} position="absolute" width="100%" height={terminalHeight}>
        {frog && onFrogComplete ? (
          <FrogEasterEgg
            key={frog.id}
            animationId={frog.id}
            variant={frog.variant}
            width={terminalWidth - 2}
            top={terminalHeight - commandDeckHeight - FROG_ANIMATION_HEIGHT}
            animate={snapshot.settings.animations}
            theme={snapshot.settings.frogTheme}
            onComplete={onFrogComplete}
          />
        ) : null}
        <SelectionOverlay segments={selection} offset={-1} />
        {clipboardNotice ? (
          <Box
            position="absolute"
            width="100%"
            marginTop={Math.max(0, terminalHeight - expandedCommandDeckHeight - 1)}
            paddingRight={1}
            justifyContent="flex-end"
          >
            <Text dimColor>{clipboardNoticeText(clipboardNotice)}</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

/** Until an interruption is over, the line above the message box says so, and the turn must not say that it ended. */
function withLastTurnRunning(turns: readonly ChatTurn[]): readonly ChatTurn[] {
  const last = turns.at(-1)
  return last?.status === 'cancelled' ? [...turns.slice(0, -1), { ...last, status: 'running' }] : turns
}

function McpStartupStatus({ startup, spinner }: { startup: ChatMcpStartup; spinner: string }): ReactElement {
  const { foreground, error } = useTheme()
  if (startup.settled) {
    const plural = startup.failed === 1 ? 'server' : 'servers'
    return (
      <Box height={1} flexShrink={0} paddingX={1}>
        <Text color={error} wrap="truncate-end">
          ✗ {startup.failed} MCP {plural} failed to connect (see /mcp)
        </Text>
      </Box>
    )
  }
  const done = startup.connected + startup.failed
  return (
    <Box height={1} flexShrink={0} paddingX={1}>
      <Text wrap="truncate-end">
        <Text color={foreground} dimColor>
          {spinner} MCP servers connecting… ({done}/{startup.total})
        </Text>
        {startup.failed > 0 ? <Text color={error}> · {startup.failed} failed</Text> : null}
      </Text>
    </Box>
  )
}

export const stackedDevJobs = (groups: readonly DevChatJobGroup[]): { command: string; job: DevChatJob }[] =>
  groups.flatMap(({ command, jobs }) => jobs.map((job) => ({ command, job })))

function DevJobsStatus({
  groups,
  focused,
  hovered,
  hint,
  onElement,
}: {
  groups: readonly DevChatJobGroup[]
  focused?: DevJobTarget
  hovered: boolean
  hint: string
  onElement?: (element: DOMElement | null) => void
}): ReactElement {
  const { accent, selection } = useTheme()
  const stacked = stackedDevJobs(groups)
  const index = Math.max(
    0,
    stacked.findIndex(({ command, job }) => command === focused?.command && job.id === focused.id)
  )
  const shown = stacked[index]!
  return (
    <Box
      ref={onElement}
      height={1}
      flexShrink={0}
      paddingX={1}
      backgroundColor={focused || hovered ? selection : undefined}
    >
      <Box flexShrink={0}>
        <Text dimColor>
          /{shown.command}
          {stacked.length > 1 ? ` ${index + 1}/${stacked.length}` : ''} ·{' '}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text color={accent}>●</Text> {devJobText(shown.job)}
        </Text>
      </Box>
      <Box marginLeft={1} flexShrink={0}>
        <Text dimColor>{focused ? '←→ Enter Esc' : hint}</Text>
      </Box>
    </Box>
  )
}

function devJobText({ label, done, total }: DevChatJob): string {
  return total === undefined ? label : `${label} ${done ?? 0}/${total}`
}

function BackgroundTaskStatus({
  task,
  index,
  total,
  focused,
  hovered,
  hint,
  onElement,
}: {
  task: ChatTask
  index: number
  total: number
  focused: boolean
  hovered: boolean
  hint: string
  onElement?: (element: DOMElement | null) => void
}): ReactElement {
  const { accent, warning, selection } = useTheme()
  const status =
    task.status === 'paused' ? 'waiting' : task.status === 'queued' || task.status === 'pending' ? 'queued' : 'running'
  return (
    <Box
      ref={onElement}
      height={1}
      flexShrink={0}
      paddingX={1}
      backgroundColor={focused || hovered ? selection : undefined}
    >
      <Box flexShrink={0}>
        <Text dimColor>Background{total > 1 ? ` ${index + 1}/${total}` : ''} · </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text color={status === 'running' ? accent : warning}>●</Text> {task.label}
          <Text dimColor> · {status}</Text>
        </Text>
      </Box>
      <Box marginLeft={1} flexShrink={0}>
        <Text dimColor>{focused ? '←→ Enter Esc' : hint}</Text>
      </Box>
    </Box>
  )
}

function VoiceError({ lines }: { lines: readonly string[] }): ReactElement {
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      {lines.map((line, index) => {
        const label = index === 0 ? 'Voice error' : ''
        return (
          <Text key={index} wrap="truncate-end">
            <Text color="red">{index === 0 ? `× ${label}` : '  '}</Text>
            <Text dimColor>{line.slice(label.length)}</Text>
          </Text>
        )
      })}
    </Box>
  )
}

function VoiceStatus({
  snapshot: fallbackSnapshot,
  voice,
}: {
  snapshot: NonNullable<ChatSnapshot['voice']>
  voice?: ChatVoiceStore
}): ReactElement {
  const { warning, accent } = useTheme()
  const getSnapshot = voice?.getSnapshot ?? ((): NonNullable<ChatSnapshot['voice']> => fallbackSnapshot)
  const snapshot = useSyncExternalStore(voice?.subscribe ?? emptySubscribe, getSnapshot, getSnapshot)
  const presentation = {
    connecting: { marker: '◐', label: 'Voice connecting', color: warning },
    listening: { marker: '●', label: 'Voice', color: accent },
    hearing: { marker: '◉', label: 'Voice', color: accent },
    speaking: { marker: '▶', label: 'Voice speaking', color: accent },
    muted: { marker: '○', label: 'Voice muted', color: 'gray' },
    error: { marker: '×', label: 'Voice error', color: 'red' },
    off: { marker: '○', label: 'Voice off', color: 'gray' },
  }[snapshot.status]
  const showsMeter = snapshot.status === 'listening' || snapshot.status === 'hearing'
  const filled = voiceMeterFill(snapshot.inputLevel)
  const shortcut =
    snapshot.status === 'muted'
      ? 'Tap Space to unmute'
      : snapshot.status === 'connecting' || snapshot.status === 'error' || snapshot.status === 'off'
        ? undefined
        : 'Tap Space to mute'
  const note = snapshot.notice ?? shortcut
  return (
    <Box height={1} flexShrink={0} paddingX={1}>
      <Text wrap="truncate-end">
        <Text color={presentation.color}>
          {presentation.marker} {presentation.label}
        </Text>
        {showsMeter ? (
          <>
            <Text color={accent}> {'▮'.repeat(filled)}</Text>
            <Text dimColor>{'·'.repeat(VOICE_METER_WIDTH - filled)}</Text>
          </>
        ) : null}
        {note ? <Text dimColor> · {note}</Text> : null}
      </Text>
    </Box>
  )
}

function emptySubscribe(): () => void {
  return () => {}
}

/** Names the keys of the queue only while they have a message to act on. */
function queuePlaceholder({ queuedPrompts }: ChatSnapshot, terminalWidth: number): string {
  if (queuedPrompts.every((prompt) => prompt.source === 'peer')) return 'Enter to queue'
  const keys = 'Enter to queue • Tab queue actions'
  return terminalWidth < NARROW_QUEUE_WIDTH ? keys : `${keys} • Alt+↑ edit queue`
}

function queueKeys(focused: QueuedPromptTarget): string {
  const enter = QUEUED_PROMPT_ACTIONS.find(({ action }) => focused.endsWith(`:${action}`))?.enter
  return `Enter ${enter} • ←→ action • ↑↓ message`
}

function SteeringSummary({ prompts }: { prompts: ChatSnapshot['pendingSteering'] }): ReactElement {
  const { warning } = useTheme()
  return (
    <Box flexDirection="column" flexShrink={0}>
      {prompts.map((prompt, index) => (
        <Box key={index} height={1} flexShrink={0} paddingX={1}>
          <Text wrap="truncate-end">
            <Text color={warning}>↳ Steering{prompts.length > 1 ? ` ${index + 1}/${prompts.length}` : ''}</Text>
            <Text dimColor> · {sanitizeTerminalText(prompt).replaceAll('\n', ' ')}</Text>
          </Text>
        </Box>
      ))}
    </Box>
  )
}

/** The messages of the user and of other agents, in the order in which the agent gets them. */
function QueuedPromptSummary({
  prompts,
  narrow,
  editable,
  pressed,
  editingId,
  focused,
  onActionElement,
}: {
  prompts: ChatSnapshot['queuedPrompts']
  narrow: boolean
  /** An open question has the keys, so the text of a message cannot be edited then. */
  editable: boolean
  pressed?: QueuedPromptTarget
  editingId?: string
  focused?: QueuedPromptTarget
  onActionElement?: (target: QueuedPromptTarget, element: DOMElement | null) => void
}): ReactElement {
  const { accent } = useTheme()
  const userPrompts = prompts.filter((prompt) => prompt.source !== 'peer')
  return (
    <Box flexDirection="column" flexShrink={0}>
      {prompts.map((prompt, index) => {
        const fromUser = prompt.source !== 'peer'
        const title = prompts.length === 1 ? 'Queued' : `${narrow ? '' : 'Queued '}${index + 1}/${prompts.length}`
        const note = !fromUser
          ? `Message from ${prompt.from ?? 'agent'}: `
          : editingId === prompt.id
            ? 'editing · Ctrl+D delete · '
            : ''
        const text = fromUser ? readableText(prompt.prompt) : prompt.prompt
        const actions = queuedPromptActions(userPrompts.indexOf(prompt), userPrompts.length)
        return (
          <Box key={prompt.id} height={1} flexShrink={0} paddingX={1}>
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text wrap="truncate-end">
                <Text color={accent}>
                  {index === 0 ? '◇' : ' '} {title}
                </Text>
                <Text dimColor> · {sanitizeTerminalText(note)}</Text>
                <SkillText text={sanitizeTerminalText(text).replaceAll('\n', ' ')} skills={prompt.skills} dimColor />
              </Text>
            </Box>
            {fromUser
              ? QUEUED_PROMPT_ACTIONS.map(({ action, label }) => (
                  <QueueButton
                    key={action}
                    target={`${prompt.id}:${action}`}
                    label={label}
                    disabled={!actions.includes(action) || (action === 'edit' && !editable)}
                    active={action === 'edit' && editingId === prompt.id}
                    {...(pressed ? { pressed } : {})}
                    {...(focused ? { focused } : {})}
                    {...(onActionElement ? { onElement: onActionElement } : {})}
                  />
                ))
              : null}
          </Box>
        )
      })}
    </Box>
  )
}

function QueueButton({
  target,
  label,
  disabled,
  active,
  pressed,
  focused,
  onElement,
}: {
  target: QueuedPromptTarget
  label: string
  disabled: boolean
  active: boolean
  pressed?: QueuedPromptTarget
  focused?: QueuedPromptTarget
  onElement?: (target: QueuedPromptTarget, element: DOMElement | null) => void
}): ReactElement {
  const { warning, accent, panel, selection, background, foreground } = useTheme()
  const registerElement = useCallback(
    (element: DOMElement | null): void => onElement?.(target, element),
    [onElement, target]
  )
  return (
    <Box
      {...(disabled ? {} : { ref: registerElement })}
      flexShrink={0}
      marginLeft={1}
      backgroundColor={
        focused === target ? selection : disabled ? panel : pressed === target ? selection : active ? warning : accent
      }
    >
      <Text
        {...(focused === target ? { color: foreground } : disabled ? {} : { color: background })}
        dimColor={disabled}
        bold={!disabled}
      >
        {focused === target ? '›' : ' '}
        {label}{' '}
      </Text>
    </Box>
  )
}

/** Names the panel shown above the prompt, and its keys when it has no hint line of its own. */
function panelEditorStatus(panel: ChatPanel, hints: readonly PanelHint[], width: number): string {
  const title = `Viewing ${panel.title}`
  if (panel.kind !== 'config') return title
  const full = `${title} · ${panelHintLine(hints, Infinity)}`
  return stringWidth(full) <= width ? full : panelHintLine(hints, width)
}
