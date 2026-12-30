import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react'
import { renderToString, useApp, usePaste, useStdout, type DOMElement, type Key } from '#ink'
import { useTerminalInput } from '../input.js'

import type {
  ChatAttachment,
  ChatInputWithAttachments,
  ChatConfigurationProject,
  ChatConfigurationLanguage,
  ChatConfigurationSource,
  ChatDiffPreview,
} from '../../agent/types.js'
import type { ChatControllerApi, ChatSnapshot, DevJobTarget } from './controller.js'
import { commandAssistance, parseCommandInvocation } from './commands.js'
import { isConfigurationTool, listedBackgroundTasks } from './state.js'
import { filePathsFromPaste, loadAttachments, mergeAttachments } from './attachments.js'
import { splitArguments } from '../../terminal/arguments.js'
import {
  SETTINGS_UPDATE_ACTION,
  permissionEscapeRow,
  settingsUpdateRow,
  type SettingsUpdateStatus,
} from './panel-state.js'
import { readCliVersion } from '../../package-version.js'
import { errorMessage, graphemes, normalizeLineBreaks, sanitizeTerminalText } from '../../terminal/text.js'
import { useTerminalSize } from '../terminal-size.js'
import {
  browsingHistory,
  completeSuggestion,
  emptyEditor,
  reduceInputSequence,
  restorePrompt,
  submitEditor,
  type EditorState,
} from '../../terminal/composer.js'
import { isNewlineKey } from '../../terminal/keyboard.js'
import {
  parseMouseInput,
  selectScreenText,
  shouldProcessMouseInput,
  type MouseInput,
  type MouseMoveState,
  type ScreenSelectionSegment,
} from '../../terminal/mouse-input.js'
import { setTerminalMouseMotion } from '../../terminal/terminal.js'
import { isCopyShortcut, useClipboard } from '../clipboard.js'
import { openExternalUrl } from '../../terminal/open-url.js'
import { openAgentProject } from '../../terminal/open-editor.js'
import { canUseNativePicker, chooseFiles } from '../../terminal/directory-picker.js'
import {
  ChatView,
  QUEUED_PROMPT_ACTIONS,
  stackedDevJobs,
  type QueuedPromptAction,
  type QueuedPromptTarget,
} from './view.js'
import { useTranscriptScroll } from './transcript-scroll.js'
import {
  agentGridLayout,
  moveAgentGridSelection,
  revealAgentGridSelection,
  scrollAgentGridViewport,
} from '../panels/agents.js'
import { panelModelId, type FooterAction } from '../footer.js'
import {
  errorPanelLayout,
  errorPanelText,
  activateMetadataTarget,
  adjacentSliderOption,
  awsProfileItems,
  composerPanelContentHeight,
  composerPanelHeight,
  composerStatusLayout,
  configurationDockCodeSize,
  configurationDockHeight,
  configurationDockWidth,
  cycleModelPanelFocus,
  cycleMultiColumnPanelSelection,
  cyclePanelFilter,
  detailPageSize,
  elementAtMouse,
  elementContainsMouse,
  filterPanelRows,
  initialPanelFilter,
  isComposerPanel,
  mouseScrollDirection,
  moveMultiColumnPanelSelection,
  movePermissionSelection,
  moveSelection,
  panelRowCapacity,
  parsePanelControlTarget,
  permissionPanelLayout,
  registerElement,
  revealPanelSelection,
  scrollDetail,
  scrollPanelViewport,
  settingArrowValue,
  shouldToggleVoiceMute,
  sliderOptionAtMouse,
  type MetadataTarget,
  type ModelPanelFocus,
  type SettingsPanelFocus,
} from '../interaction.js'
import { parseFrogCommand, type FrogVariant } from '../frog.js'
import { maxDetailScroll, maxPermissionScroll } from '../presentation.js'
import {
  CONFIGURATION_OPEN_CONTROL,
  configurationDocument,
  maxConfigurationScroll,
  passiveConfigurationDockHeight,
} from '../panels/configuration.js'
import type { ChatPanel, ChatPanelRow, ChatPanelSlider } from './types.js'
import { ThemeProvider } from '../theme.js'
import { DevPanelClicks } from '../panels/dev.js'
import { UpdatePrompt } from '../update.js'

type PendingInput = { kind: 'key'; text: string; key: Key } | { kind: 'paste'; text: string }

interface InputQueue {
  events: PendingInput[]
  controller: ChatControllerApi
  conversationId: string | undefined
  panelId: string | undefined
}

export function ChatApp({
  controller,
  introStartedAt,
  entranceFade,
  openUrl = openExternalUrl,
  openProject = openAgentProject,
  availableUpdate,
  updateStatus,
  promptForUpdate = false,
  developmentCheckout = readCliVersion().includes('development'),
  onRequestUpdate = (): void => {},
  onDismissUpdate = (): void => {},
}: {
  controller: ChatControllerApi
  introStartedAt?: number
  entranceFade?: boolean
  openUrl?: (url: string) => void
  openProject?: (project: ChatConfigurationProject) => Promise<void>
  availableUpdate?: string
  updateStatus?: SettingsUpdateStatus
  promptForUpdate?: boolean
  developmentCheckout?: boolean
  onRequestUpdate?: () => void
  onDismissUpdate?: () => void
}): ReactElement {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const cliVersion = readCliVersion()
  const [footerElements, registerFooterElement] = useElementMap<FooterAction>()
  const { exit, suspendTerminal, waitUntilRenderFlush } = useApp()
  const { stdout } = useStdout()
  const { columns: width, rows: height } = useTerminalSize()
  const [editor, setEditorState] = useState<EditorState>(emptyEditor)
  const [inputRevision, setInputRevision] = useState(0)
  const [attachments, setAttachmentState] = useState<readonly ChatAttachment[]>([])
  const [suggestionSelection, setSuggestionSelection] = useState(0)
  const [dismissedSuggestions, setDismissedSuggestions] = useState<string>()
  const [panelSelection, setPanelSelection] = useState(0)
  // A sticky panel stays open when the developer clicks away; the keyboard goes to the chat input instead.
  const [panelKeyboard, setPanelKeyboard] = useState(true)
  const panelId = snapshot.panel?.id
  const panelStartsIdle = snapshot.panel?.kind === 'dev' && snapshot.panel.sticky === true
  // A question opens beside the chat, not in front of it: the input keeps the keyboard until ↑ moves into it.
  useEffect(() => setPanelKeyboard(!panelStartsIdle), [panelId, panelStartsIdle])
  const [panelQuery, setPanelQuery] = useState('')
  const [agentNameEditor, setAgentNameEditor] = useState<EditorState>(emptyEditor)
  const [panelFilter, setPanelFilter] = useState('all')
  const [dockLanguage, setDockLanguage] = useState<ChatConfigurationLanguage | undefined>(undefined)
  const [dockScroll, setDockScroll] = useState<number | undefined>(undefined)
  const [modelPanelFocus, setModelPanelFocus] = useState<ModelPanelFocus>('providers')
  const [modelProfileSelection, setModelProfileSelection] = useState(0)
  const [settingsPanelFocus, setSettingsPanelFocus] = useState<SettingsPanelFocus>('categories')
  // The digits typed into a number setting and not saved yet, with the setting they belong to.
  // The input handler reads the ref, because it outlives the render that set the state.
  const [settingDraft, setSettingDraftState] = useState<{ key: string; text: string }>()
  const settingDraftRef = useRef(settingDraft)
  const setSettingDraft = useCallback((draft: { key: string; text: string } | undefined) => {
    settingDraftRef.current = draft
    setSettingDraftState(draft)
  }, [])
  const [panelViewportStart, setPanelViewportStart] = useState(0)
  const [detailScroll, setDetailScroll] = useState(0)
  const [statusScroll, setStatusScroll] = useState(0)
  const [pressedMetadata, setPressedMetadata] = useState<MetadataTarget>()
  const [hoveredMetadata, setHoveredMetadata] = useState<MetadataTarget>()
  const [pressedPanelFilter, setPressedPanelFilter] = useState<string>()
  const [pressedPanelRow, setPressedPanelRow] = useState<number>()
  const [pressedPanelControl, setPressedPanelControl] = useState<string>()
  const [pressedSuggestion, setPressedSuggestion] = useState<number>()
  const [hoveredPanelRow, setHoveredPanelRow] = useState<number>()
  const [hoveredPanelControl, setHoveredPanelControl] = useState<string>()
  const [hoveredPanelFilter, setHoveredPanelFilter] = useState<string>()
  const [hoveredSuggestion, setHoveredSuggestion] = useState<number>()
  const [hoveredAction, setHoveredAction] = useState<FooterAction>()
  const [hoveredJumpToBottom, setHoveredJumpToBottom] = useState(false)
  const [updatePromptVersion, setUpdatePromptVersion] = useState<string>()
  const [pressedQueuedPrompt, setPressedQueuedPrompt] = useState<QueuedPromptTarget>()
  const [focusedQueuedPrompt, setFocusedQueuedPrompt] = useState<QueuedPromptTarget>()
  const [focusedStatus, setFocusedStatus] = useState<StatusFocus>()
  const [hoveredBackgroundTask, setHoveredBackgroundTask] = useState(false)
  const [hoveredDevJobs, setHoveredDevJobs] = useState(false)
  const focusedBackgroundTask = focusedStatus?.kind === 'background' ? focusedStatus.id : undefined
  const focusedDevJob = focusedStatus?.kind === 'dev' ? focusedStatus.job : undefined
  const [focusedAttachment, setFocusedAttachment] = useState<string>()
  const [hoveredAttachment, setHoveredAttachment] = useState<string>()
  const attachmentPressRef = useRef<string | undefined>(undefined)
  const [editingQueuedPromptId, setEditingQueuedPromptId] = useState<string>()
  const [screenSelection, setScreenSelection] = useState<readonly ScreenSelectionSegment[]>([])
  const { copyText, clipboardNotice } = useClipboard()
  const [transcript, transcriptState] = useTranscriptScroll(
    copyText,
    [width, height, snapshot.conversationId, snapshot.panel?.id],
    [snapshot.activeTurn, snapshot.completedTurns.length, snapshot.notices.length]
  )
  const [frog, setFrog] = useState<{ id: number; variant: FrogVariant }>()
  const [frogBrandAnimationId, setFrogBrandAnimationId] = useState<number>()
  const [party, setParty] = useState(false)
  const [expandedToolGroups, setExpandedToolGroups] = useState<ReadonlySet<string>>(new Set())
  const editorRef = useRef(editor)
  const attachmentsRef = useRef(attachments)
  const conversationDrafts = useRef(
    new Map<string | undefined, { editor: EditorState; attachments: readonly ChatAttachment[] }>()
  )
  const editorConversation = useRef(snapshot.conversationId)
  const attachmentWorkRef = useRef({ pending: Promise.resolve() })
  const pendingInputRef = useRef<InputQueue | undefined>(undefined)
  const inputCommitRef = useRef<{ revision: number; resolve: (() => void) | undefined }>({
    revision: 0,
    resolve: undefined,
  })
  const queuedPromptDraftRef = useRef<EditorState | undefined>(undefined)
  const nextFrogId = useRef(0)
  const nextFrogBrandAnimationId = useRef(0)
  const previousFrogVariant = useRef<FrogVariant | undefined>(undefined)
  const leftMouseDownRef = useRef(false)
  const selectionDragRef = useRef<{ anchor: Pick<MouseInput, 'column' | 'row'>; lines: readonly string[] } | undefined>(
    undefined
  )
  const panelSliderDraggingRef = useRef(false)
  const panelSliderValueRef = useRef<string | undefined>(undefined)
  const mouseMoveStateRef = useRef<MouseMoveState>({
    column: -1,
    row: -1,
    acceptedAt: Number.NEGATIVE_INFINITY,
  })
  const suggestionSelectionRef = useRef(0)
  const panelSelectionRef = useRef(0)
  const panelViewportStartRef = useRef(0)
  const detailReturnRef = useRef<
    | {
        id: string
        query: string
        filter: string
        selection: number
        viewport: number
      }
    | undefined
  >(undefined)
  const [metadataElements, registerMetadataElement] = useElementMap<MetadataTarget>()
  const panelElement = useRef<DOMElement | undefined>(undefined)
  const dockElement = useRef<DOMElement | undefined>(undefined)
  const [panelRowElements, registerPanelRowElement] = useElementMap<number>()
  const [panelControlElements, registerPanelControlElement] = useElementMap<string>()
  const [panelFilterElements, registerPanelFilterElement] = useElementMap<string>()
  const panelSearchElement = useRef<DOMElement | undefined>(undefined)
  const panelSliderElement = useRef<DOMElement | undefined>(undefined)
  const [suggestionElements, registerSuggestionElement] = useElementMap<number>()
  const [attachmentElements, registerAttachmentElement] = useElementMap<string>()
  const [queuedPromptElements, registerQueuedPromptElement] = useElementMap<QueuedPromptTarget>()
  const statusElement = useRef<DOMElement | undefined>(undefined)
  const backgroundTaskElement = useRef<DOMElement | undefined>(undefined)
  const devJobsElement = useRef<DOMElement | undefined>(undefined)
  const [devPanelClicks] = useState(() => new DevPanelClicks())
  const [toolGroupElements, registerToolGroupElement] = useElementMap<string>()
  const frogElement = useRef<DOMElement | undefined>(undefined)
  const jumpToBottomElement = useRef<DOMElement | undefined>(undefined)
  const frogPressRef = useRef<Pick<MouseInput, 'column' | 'row'> | undefined>(undefined)
  const toolGroupPressRef = useRef<string | undefined>(undefined)
  const consideredStartupUpdate = useRef<string | undefined>(undefined)
  const startupUpdatePrompt = useRef(false)
  const restartedIntroAt = useRef<number | undefined>(undefined)
  const installableUpdate = developmentCheckout ? undefined : availableUpdate
  const settingsUpdateStatus: SettingsUpdateStatus =
    updateStatus ?? (developmentCheckout ? 'development' : installableUpdate ? 'available' : 'checking')
  const setEditor = useCallback(
    (next: EditorState): void => {
      editorRef.current = next
      setEditorState(next)
      // Echo input before the next throttled transcript frame.
      void waitUntilRenderFlush()
    },
    [waitUntilRenderFlush]
  )
  const setAttachments = useCallback((next: readonly ChatAttachment[]): void => {
    attachmentsRef.current = next
    setAttachmentState(next)
  }, [])
  useLayoutEffect(() => {
    if (editorConversation.current === snapshot.conversationId) return
    conversationDrafts.current.set(editorConversation.current, {
      editor: editorRef.current,
      attachments: attachmentsRef.current,
    })
    editorConversation.current = snapshot.conversationId
    const draft = conversationDrafts.current.get(snapshot.conversationId)
    setEditor(draft?.editor ?? emptyEditor())
    setAttachments(draft?.attachments ?? [])
    transcript.follow()
  }, [snapshot.conversationId, setEditor, setAttachments, transcript])
  const clearAttachments = useCallback((): void => {
    attachmentWorkRef.current = { pending: Promise.resolve() }
    setAttachments([])
  }, [setAttachments])
  const cancelPendingInput = useCallback((): void => {
    pendingInputRef.current?.events.splice(0)
    pendingInputRef.current = undefined
    attachmentWorkRef.current = { pending: Promise.resolve() }
    inputCommitRef.current.resolve?.()
    inputCommitRef.current.resolve = undefined
  }, [])
  const handleExit = useCallback(
    (exitCode: 0 | 130): void => {
      cancelPendingInput()
      if (!controller.busy || !controller.cancel()) {
        controller.close(exitCode)
      }
    },
    [cancelPendingInput, controller]
  )
  const currentInputQueue = useCallback((): InputQueue | undefined => {
    const pending = pendingInputRef.current
    const current = controller.getSnapshot()
    if (
      pending &&
      (pending.controller !== controller ||
        pending.conversationId !== current.conversationId ||
        pending.panelId !== current.panel?.id ||
        current.panel?.kind === 'permission' ||
        updatePromptVersion !== undefined ||
        current.status === 'closed')
    ) {
      cancelPendingInput()
      return undefined
    }
    return pending
  }, [cancelPendingInput, controller, updatePromptVersion])
  const rememberDetailParent = useCallback((): void => {
    const current = viewPropsRef.current
    detailReturnRef.current = {
      id: current.snapshot.panel!.id,
      query: current.panelQuery,
      filter: current.panelFilter,
      selection: panelSelectionRef.current,
      viewport: panelViewportStartRef.current,
    }
  }, [])
  const resetPanelPosition = useCallback((): void => {
    panelSelectionRef.current = 0
    panelViewportStartRef.current = 0
    setPanelSelection(0)
    setPanelViewportStart(0)
  }, [])
  const activateRow = useCallback(
    (row: ChatPanelRow): Promise<boolean> => {
      if (row.value === SETTINGS_UPDATE_ACTION) {
        if (installableUpdate) {
          setUpdatePromptVersion(installableUpdate)
        }
        return Promise.resolve(true)
      }
      const panelKind = controller.getSnapshot().panel?.kind
      if (
        (panelKind === 'help' && row.value?.startsWith('help:detail:')) ||
        (panelKind === 'tasks' && row.value?.startsWith('task:')) ||
        (panelKind === 'agents' && row.value?.startsWith('delegate:'))
      ) {
        rememberDetailParent()
      }
      if (panelKind === 'skills' && row.value) {
        const input = `/${decodeURIComponent(row.value)}`
        const current = editorRef.current
        setEditor({
          ...current,
          input,
          cursor: graphemes(input).length,
          historyIndex: current.history.length,
          draft: input,
        })
        controller.dismissPanel()
        return Promise.resolve(true)
      }
      if (panelKind === 'agents' && row.value === 'rename:save') {
        row = { ...row, value: `rename:save:${encodeURIComponent(agentNameEditor.input)}` }
      }
      return controller.activatePanelRow(row).then((activated) => {
        if (
          panelKind === 'models' &&
          !row.value?.startsWith('aws-profile:') &&
          activated &&
          controller.getSnapshot().panel?.kind === 'models'
        ) {
          controller.dismissPanel()
        }
        if (activated && row.value?.startsWith('aws-profile:')) {
          setModelPanelFocus('profiles')
          setModelProfileSelection(0)
        }
        return activated
      })
    },
    [agentNameEditor.input, controller, installableUpdate, rememberDetailParent, setEditor]
  )
  const finishQueuedPromptEdit = useCallback((): void => {
    const draft = queuedPromptDraftRef.current
    queuedPromptDraftRef.current = undefined
    setEditingQueuedPromptId(undefined)
    if (draft) {
      setEditor(draft)
    }
  }, [setEditor])
  const editQueuedPrompt = useCallback(
    (id: string): void => {
      const prompt = snapshot.queuedPrompts.find((candidate) => candidate.id === id && candidate.source !== 'peer')
      if (!prompt) return
      setFocusedQueuedPrompt(undefined)
      const currentEditor = editorRef.current
      queuedPromptDraftRef.current ??= currentEditor
      setEditingQueuedPromptId(id)
      setEditor({
        ...currentEditor,
        input: prompt.prompt,
        cursor: graphemes(prompt.prompt).length,
        historyIndex: currentEditor.history.length,
        draft: prompt.prompt,
      })
    },
    [setEditor, snapshot.queuedPrompts]
  )
  const activateQueuedPrompt = useCallback(
    (value: QueuedPromptTarget): void => {
      const target = parseQueuedPromptTarget(value)
      if (!target) return
      if (target.action === 'up' || target.action === 'down') {
        controller.moveQueuedPrompt(target.id, target.action === 'up' ? -1 : 1)
      } else if (target.action === 'delete') {
        controller.removeQueuedPrompt(target.id)
      } else if (target.action === 'steer') {
        if (editingQueuedPromptId === target.id) {
          controller.updateQueuedPrompt(target.id, editorRef.current.input)
          finishQueuedPromptEdit()
        }
        controller.steerQueued(target.id)
      } else {
        setFocusedQueuedPrompt(undefined)
        if (editingQueuedPromptId === target.id) finishQueuedPromptEdit()
        else editQueuedPrompt(target.id)
      }
    },
    [controller, editingQueuedPromptId, editQueuedPrompt, finishQueuedPromptEdit]
  )
  const selectPanelRow = useCallback((selection: number, capacity: number, rowCount: number): void => {
    panelSelectionRef.current = selection
    setPanelSelection(selection)
    const start = revealPanelSelection(selection, panelViewportStartRef.current, capacity, rowCount)
    panelViewportStartRef.current = start
    setPanelViewportStart(start)
  }, [])
  const resetHover = useCallback((): void => {
    setHoveredPanelRow(undefined)
    setHoveredPanelControl(undefined)
    setHoveredPanelFilter(undefined)
    setHoveredSuggestion(undefined)
    setHoveredAction(undefined)
    setHoveredJumpToBottom(false)
    setHoveredMetadata(undefined)
    setHoveredBackgroundTask(false)
    setHoveredDevJobs(false)
    setHoveredAttachment(undefined)
  }, [])
  const resetPressed = useCallback((): void => {
    setPressedMetadata(undefined)
    setPressedPanelFilter(undefined)
    setPressedPanelRow(undefined)
    setPressedPanelControl(undefined)
    setPressedSuggestion(undefined)
    setPressedQueuedPrompt(undefined)
  }, [])
  const actionableCommandToken = controller.actionableCommandToken(editor.input)
  // An unedited recalled `/command` keeps the arrow keys on history instead of opening the palette.
  const recalledEntry = browsingHistory(editor) && editor.input === editor.history[editor.historyIndex]
  const rawAssistance =
    snapshot.panel || dismissedSuggestions === editor.input || recalledEntry
      ? undefined
      : controller.commandAssistance
        ? controller.commandAssistance(editor.input)
        : commandAssistance(editor.input, actionableCommandToken)
  const assistance =
    rawAssistance &&
    (rawAssistance.message !== undefined || rawAssistance.completions.length > 0 || /^\/[^\s]+\s$/.test(editor.input))
      ? rawAssistance
      : undefined
  const suggestions = assistance?.completions ?? []
  const shownPanel = (settingDraft ? withSettingDraft(snapshot, settingDraft) : snapshot).panel
  const sourcePanelRows =
    snapshot.panel?.kind === 'settings' && snapshot.panel.settingsCategory === 'Updates'
      ? [settingsUpdateRow(cliVersion, settingsUpdateStatus), ...snapshot.panel.rows]
      : shownPanel?.rows
  const panelRows = snapshot.panel
    ? filterPanelRows(
        sourcePanelRows ?? [],
        panelQuery,
        snapshot.panel.kind === 'settings' && snapshot.panel.settingsCategory ? 'all' : panelFilter,
        snapshot.panel.kind === 'models'
      )
    : undefined
  const composerHeight = isComposerPanel(snapshot.panel?.kind)
    ? composerPanelHeight(snapshot, height, party, width)
    : undefined
  const statusLayout = composerStatusLayout(snapshot, height)
  useEffect(() => {
    setStatusScroll((value) => Math.min(value, statusLayout.maxScroll))
  }, [statusLayout.maxScroll])
  useEffect(() => {
    setStatusScroll(0)
    setFocusedQueuedPrompt(undefined)
    setFocusedStatus(undefined)
  }, [controller, snapshot.conversationId])
  useEffect(() => {
    if (focusedStatus && !statusTargets(snapshot).some((target) => sameStatus(target, focusedStatus))) {
      setFocusedStatus(undefined)
    }
  }, [focusedStatus, snapshot.tasks, snapshot.devJobs])
  useEffect(() => {
    if (!focusedQueuedPrompt) return
    const target = parseQueuedPromptTarget(focusedQueuedPrompt)
    const index = snapshot.queuedPrompts.findIndex((prompt) => prompt.id === target?.id && prompt.source !== 'peer')
    if (index < 0) {
      setFocusedQueuedPrompt(undefined)
      return
    }
    setStatusScroll((value) =>
      revealPanelSelection(
        snapshot.pendingSteering.length + index,
        value,
        statusLayout.viewportHeight,
        statusLayout.maxScroll + statusLayout.viewportHeight
      )
    )
  }, [
    focusedQueuedPrompt,
    snapshot.queuedPrompts,
    snapshot.pendingSteering.length,
    statusLayout.viewportHeight,
    statusLayout.maxScroll,
  ])
  // A draft belongs to the row it was typed in: leaving the row, the category, or the panel drops it.
  const settingsCategory = snapshot.panel?.kind === 'settings' ? snapshot.panel.settingsCategory : undefined
  useEffect(() => {
    setSettingDraft(undefined)
  }, [snapshot.panel?.id, settingsCategory, panelSelection, settingsPanelFocus, setSettingDraft])
  const viewProps = {
    agentNameEditor,
    snapshot: shownPanel && shownPanel !== snapshot.panel ? { ...snapshot, panel: shownPanel } : snapshot,
    input: editor.input,
    cursor: editor.cursor,
    terminalWidth: width,
    terminalHeight: height,
    suggestions,
    ...(panelRows ? { panelRows } : {}),
    panelQuery,
    panelFilter,
    modelPanelFocus,
    modelProfileSelection,
    settingsPanelFocus,
    panelViewportStart,
    suggestionSelection,
    panelSelection,
    detailScroll,
    ...(dockLanguage ? { dockLanguage } : {}),
    ...(dockScroll !== undefined ? { dockScroll } : {}),
    ...(transcriptState.top !== undefined ? { transcriptTop: transcriptState.top } : {}),
    transcriptHeld: transcriptState.held,
    transcriptSelection: transcriptState.selection,
    statusScroll,
    ...(actionableCommandToken ? { actionableCommandToken } : {}),
    ...(assistance ? { commandAssistance: assistance } : {}),
    ...(composerHeight !== undefined ? { composerHeight } : {}),
    party,
    expandedToolGroups,
    attachments,
    attachmentRemoval: {
      ...(focusedAttachment ? { focused: focusedAttachment } : {}),
      ...(hoveredAttachment ? { hovered: hoveredAttachment } : {}),
    },
    ...(focusedBackgroundTask ? { focusedBackgroundTask } : {}),
    hoveredBackgroundTask,
    ...(focusedDevJob ? { focusedDevJob } : {}),
    hoveredDevJobs,
  }
  const viewPropsRef = useRef(viewProps)
  viewPropsRef.current = viewProps
  const registerPanelElement = useCallback((element: DOMElement | null): void => {
    panelElement.current = element ?? undefined
  }, [])
  const registerDockElement = useCallback((element: DOMElement | null): void => {
    dockElement.current = element ?? undefined
  }, [])
  const registerStatusElement = useCallback((element: DOMElement | null): void => {
    statusElement.current = element ?? undefined
  }, [])
  const registerBackgroundTaskElement = useCallback((element: DOMElement | null): void => {
    backgroundTaskElement.current = element ?? undefined
  }, [])
  const registerDevJobsElement = useCallback((element: DOMElement | null): void => {
    devJobsElement.current = element ?? undefined
  }, [])
  const registerPanelSearchElement = useCallback((element: DOMElement | null): void => {
    panelSearchElement.current = element ?? undefined
  }, [])
  const registerPanelSliderElement = useCallback((element: DOMElement | null): void => {
    panelSliderElement.current = element ?? undefined
  }, [])
  const registerFrogElement = useCallback((element: DOMElement | null): void => {
    frogElement.current = element ?? undefined
  }, [])
  const registerJumpToBottomElement = useCallback((element: DOMElement | null): void => {
    jumpToBottomElement.current = element ?? undefined
  }, [])
  const removeAttachment = useCallback(
    (path: string): void => {
      setFocusedAttachment(undefined)
      setHoveredAttachment(undefined)
      setAttachments(attachmentsRef.current.filter((attachment) => attachment.path !== path))
    },
    [setAttachments]
  )
  const attachPaths = useCallback(
    (paths: readonly string[], work = attachmentWorkRef.current): Promise<void> => {
      if (work !== attachmentWorkRef.current) return Promise.resolve()
      work.pending = work.pending.then(async () => {
        if (work !== attachmentWorkRef.current) return
        try {
          const loaded = await loadAttachments(paths, controller.getSnapshot().runtime.cwd)
          if (work !== attachmentWorkRef.current) return
          setAttachments(mergeAttachments(attachmentsRef.current, loaded))
        } catch (cause) {
          if (work === attachmentWorkRef.current) controller.showError?.('attachment failed', errorMessage(cause))
        }
      })
      return work.pending
    },
    [controller, setAttachments]
  )
  const restoreMessage = useCallback(
    ({ text, attachments: sent }: ChatInputWithAttachments): void => {
      setEditor(restorePrompt(editorRef.current, text))
      if (sent.length === 0) return
      // Restored at once, so an Enter in the same read sends them too.
      try {
        setAttachments(mergeAttachments(sent, attachmentsRef.current))
      } catch (cause) {
        controller.showError?.('attachments not restored', errorMessage(cause))
      }
    },
    [controller, setAttachments, setEditor]
  )
  const handleFileCommand = useCallback(
    async (argument: string): Promise<void> => {
      if (argument.trim().toLowerCase() === 'clear') {
        clearAttachments()
        return
      }
      if (argument.trim()) {
        try {
          await attachPaths(splitArguments(argument))
        } catch (cause) {
          controller.showError?.('attachment failed', errorMessage(cause))
        }
        return
      }
      if (!canUseNativePicker()) {
        controller.showError?.('file picker unavailable', 'Use /file <path> to attach one or more files.')
        return
      }
      const work = attachmentWorkRef.current
      try {
        const paths = await chooseFiles()
        if (paths.length > 0) {
          await attachPaths(paths, work)
        }
      } catch (cause) {
        if (work === attachmentWorkRef.current) controller.showError?.('file picker failed', errorMessage(cause))
      }
    },
    [attachPaths, clearAttachments, controller]
  )
  const dispatchPrompt = useCallback(
    (prompt: string): void => {
      // A message drops the question that holds the turn open; a command leaves it waiting.
      const panel = controller.getSnapshot().panel
      // A question no turn waits on (a finished run's review) stays, and then there is no turn to steer into.
      const message = prompt.trim() !== '' && !/^[!/$]/.test(prompt.trimStart())
      const droppedQuestion = message && panel?.kind === 'dev' && panel.dropPending?.() === true
      if (editingQueuedPromptId && controller.updateQueuedPrompt(editingQueuedPromptId, prompt)) {
        finishQueuedPromptEdit()
        return
      }
      const command = prompt.trim().toLowerCase()
      const invocation = parseCommandInvocation(prompt.trim())
      if (invocation?.prefix === '/' && invocation.name.toLowerCase() === 'file') {
        void handleFileCommand(invocation.argument)
        return
      }
      if (command === '/party') {
        setParty((enabled) => !enabled)
        return
      }
      if (command === '/strands') {
        openUrl('https://strandsagents.com')
        return
      }
      const variant = parseFrogCommand(prompt, previousFrogVariant.current)
      if (variant) {
        nextFrogId.current += 1
        previousFrogVariant.current = variant
        setFrog({ id: nextFrogId.current, variant })
        return
      }
      if (!/^[!/$]/.test(prompt.trimStart())) {
        const pendingAttachments = attachmentsRef.current
        clearAttachments()
        if (pendingAttachments.length > 0) {
          void controller.submit({ text: prompt, attachments: pendingAttachments })
          return
        }
        // Steering joins the turn still draining the dropped question, so the message is not shown as Queued.
        if (droppedQuestion) {
          void controller.steer(prompt)
          return
        }
      }
      void controller.submit(prompt)
    },
    [clearAttachments, controller, editingQueuedPromptId, finishQueuedPromptEdit, handleFileCommand, openUrl]
  )
  const finishFrog = useCallback((id: number): void => {
    setFrog((current) => (current?.id === id ? undefined : current))
  }, [])
  useEffect(
    () => controller.attachFileOpener?.((path) => suspendTerminal(() => openProject({ root: path, entrypoint: path }))),
    [controller, openProject, suspendTerminal]
  )
  const openConfigurationProject = useCallback((): void => {
    const project = controller.getSnapshot().configuration?.project
    if (!project) return
    void suspendTerminal(() => openProject(project)).catch((cause: unknown) => {
      controller.showError?.('could not open project', `${project.root}\n${errorMessage(cause)}`)
    })
  }, [controller, openProject, suspendTerminal])
  const fixErrorInNewTab = useCallback(
    (report: string, directory: string): void => {
      const retry = controller.getSnapshot().runtime.sourceWatching ? 'reload' : 'restart'
      controller.dismissPanel()
      void import('../../dev/fix-in-new-tab.js')
        .then(({ fixInNewTab }) => fixInNewTab({ report, directory, retry }, stdout))
        .then(({ status, text }) => controller.notify?.(status, text))
    },
    [controller, stdout]
  )

  useLayoutEffect(() => {
    const { snapshot, terminalWidth, terminalHeight, panelRows, composerHeight } = viewPropsRef.current
    if (snapshot.panel && panelRows) {
      if (snapshot.panel.kind === 'agents') {
        const { capacity, columns } = agentGridLayout(terminalWidth, terminalHeight)
        const start = revealAgentGridSelection(
          panelSelectionRef.current,
          panelViewportStartRef.current,
          capacity,
          panelRows.length,
          columns
        )
        panelViewportStartRef.current = start
        setPanelViewportStart(start)
        return
      }
      const capacity = panelRowCapacity(
        snapshot.panel.kind,
        composerHeight === undefined ? terminalHeight : composerPanelContentHeight(snapshot.panel, composerHeight)
      )
      const start = revealPanelSelection(
        panelSelectionRef.current,
        panelViewportStartRef.current,
        capacity,
        panelRows.length
      )
      panelViewportStartRef.current = start
      setPanelViewportStart(start)
    }
  }, [width, height, composerHeight])

  useEffect(() => {
    if (snapshot.status === 'closed') {
      cancelPendingInput()
      exit()
    }
  }, [cancelPendingInput, exit, snapshot.status])

  useLayoutEffect(
    () => cancelPendingInput,
    [cancelPendingInput, controller, snapshot.conversationId, updatePromptVersion]
  )

  useLayoutEffect(() => {
    const commit = inputCommitRef.current
    if (commit.revision === inputRevision) {
      commit.resolve?.()
      commit.resolve = undefined
    }
  }, [inputRevision])

  useEffect(() => {
    suggestionSelectionRef.current = 0
    setSuggestionSelection(0)
    setDismissedSuggestions(undefined)
  }, [editor.input])

  useLayoutEffect(() => {
    resetPanelPosition()
    if (snapshot.panel?.kind === 'agents' && snapshot.panel.renameInput) {
      const { id, defaultName } = snapshot.panel.renameInput
      setAgentNameEditor({ ...emptyEditor(), input: defaultName, cursor: graphemes(defaultName).length })
      const selected = snapshot.panel.rows.findIndex((row) => row.value === `conversation:${encodeURIComponent(id)}`)
      panelSelectionRef.current = Math.max(0, selected)
      setPanelSelection(panelSelectionRef.current)
      const { capacity, columns } = agentGridLayout(width, height)
      const start = revealAgentGridSelection(selected, 0, capacity, snapshot.panel.rows.length, columns)
      panelViewportStartRef.current = start
      setPanelViewportStart(start)
    }
    if (snapshot.panel?.kind === 'permission' && snapshot.panel.selected !== undefined) {
      panelSelectionRef.current = snapshot.panel.selected
      setPanelSelection(snapshot.panel.selected)
    }
    setPanelQuery('')
    setModelProfileSelection(0)
    setPanelFilter(initialPanelFilter(snapshot.panel))
    setModelPanelFocus(
      snapshot.panel?.kind === 'permissions'
        ? 'providers'
        : (snapshot.panel?.kind === 'models' ||
              snapshot.panel?.kind === 'sessions' ||
              snapshot.panel?.kind === 'help') &&
            snapshot.panel.filters?.length
          ? 'providers'
          : 'models'
    )
    const detailReturn = detailReturnRef.current
    if (snapshot.panel && snapshot.panel.id === detailReturn?.id) {
      const rows = filterPanelRows(snapshot.panel.rows, detailReturn.query, detailReturn.filter)
      const selected = Math.max(0, Math.min(detailReturn.selection, rows.length - 1))
      const capacity = panelRowCapacity(snapshot.panel.kind, composerPanelHeight(snapshot, height, party, width))
      const start = revealPanelSelection(selected, detailReturn.viewport, capacity, rows.length)
      setPanelQuery(detailReturn.query)
      setPanelFilter(detailReturn.filter)
      setModelPanelFocus('models')
      panelSelectionRef.current = selected
      setPanelSelection(selected)
      panelViewportStartRef.current = start
      setPanelViewportStart(start)
    }
    if (snapshot.panel?.kind !== 'help-detail' && snapshot.panel?.kind !== 'detail') {
      detailReturnRef.current = undefined
    }
    setSettingsPanelFocus('categories')
    setPressedPanelFilter(undefined)
    setPressedPanelRow(undefined)
    setPressedPanelControl(undefined)
    resetHover()
    setPressedQueuedPrompt(undefined)
    setFocusedQueuedPrompt(undefined)
    setFocusedStatus(undefined)
    setDetailScroll(0)
    panelSliderDraggingRef.current = false
    panelSliderValueRef.current = activeSliderOption(snapshot.panel)
  }, [snapshot.panel?.id, resetPanelPosition, resetHover])

  useEffect(() => {
    if (!snapshot.activeTurn && snapshot.completedTurns.length === 0) {
      setExpandedToolGroups((current) => (current.size > 0 ? new Set() : current))
    }
  }, [snapshot.activeTurn, snapshot.completedTurns.length])

  const activeTurnId = snapshot.activeTurn?.id
  useEffect(() => {
    if (activeTurnId !== undefined) {
      setDockScroll(undefined)
    }
  }, [activeTurnId])

  useEffect(() => {
    if (
      editingQueuedPromptId &&
      !snapshot.queuedPrompts.some((prompt) => prompt.id === editingQueuedPromptId && prompt.source !== 'peer')
    ) {
      finishQueuedPromptEdit()
    }
  }, [editingQueuedPromptId, finishQueuedPromptEdit, snapshot.queuedPrompts])

  const activeSliderValue = activeSliderOption(snapshot.panel)
  useEffect(() => {
    panelSliderValueRef.current = activeSliderValue
  }, [activeSliderValue])

  // A turn that the user starts comes into view. A queued message, a peer, or a background result does not move them.
  const wasIdleRef = useRef(true)
  useEffect(() => {
    if (snapshot.activeTurn && snapshot.activeTurn.source === undefined && wasIdleRef.current) transcript.follow()
  }, [snapshot.activeTurn?.id, transcript])
  useEffect(() => {
    wasIdleRef.current = snapshot.activeTurn === undefined && snapshot.queuedPrompts.length === 0
  }, [snapshot.activeTurn, snapshot.queuedPrompts.length])

  useEffect(() => {
    if (!installableUpdate || consideredStartupUpdate.current === installableUpdate) return
    consideredStartupUpdate.current = installableUpdate
    if (
      promptForUpdate &&
      !controller.busy &&
      !snapshot.activeTurn &&
      snapshot.completedTurns.length === 0 &&
      editorRef.current.input.length === 0
    ) {
      startupUpdatePrompt.current = true
      setUpdatePromptVersion(installableUpdate)
    }
  }, [controller.busy, installableUpdate, promptForUpdate, snapshot.activeTurn, snapshot.completedTurns.length])

  const dismissUpdatePrompt = useCallback((): void => {
    setUpdatePromptVersion(undefined)
    if (startupUpdatePrompt.current) {
      restartedIntroAt.current = Date.now()
    }
    startupUpdatePrompt.current = false
    onDismissUpdate()
  }, [onDismissUpdate])

  useEffect(() => {
    setTerminalMouseMotion(true, stdout)
    return (): void => {
      setTerminalMouseMotion(false, stdout)
    }
  }, [stdout])

  const handleMouse = useCallback(
    (mouse: MouseInput): void => {
      if (transcript.handleMouse(mouse)) {
        if (mouse.action !== 'press') resetPressed()
        if (!transcript.dragging) leftMouseDownRef.current = false
        return
      }
      if (!shouldProcessMouseInput(mouse, mouseMoveStateRef.current)) {
        return
      }
      const { snapshot, terminalWidth, terminalHeight, suggestions, panelRows, composerHeight, party, dockLanguage } =
        viewPropsRef.current
      const currentEditor = editorRef.current
      const button = mouse.button & 3
      const scroll = mouseScrollDirection(mouse)
      if (scroll !== undefined) {
        setFocusedQueuedPrompt(undefined)
        resetHover()
        leftMouseDownRef.current = false
        frogPressRef.current = undefined
        toolGroupPressRef.current = undefined
        selectionDragRef.current = undefined
        setScreenSelection([])
        transcript.clearSelection()
        panelSliderDraggingRef.current = false
        setPressedPanelRow(undefined)
        setPressedPanelControl(undefined)
        setPressedSuggestion(undefined)
        const statusRows = composerStatusLayout(snapshot, terminalHeight).maxScroll
        const overPanel = panelElement.current !== undefined && elementContainsMouse(panelElement.current, mouse)
        if (statusRows > 0 && statusElement.current && elementContainsMouse(statusElement.current, mouse)) {
          setStatusScroll((value) => scrollDetail(value, scroll, statusRows, false, 3))
        } else if (snapshot.panel?.kind === 'permission' && !overPanel && transcript.contains(mouse)) {
          // An approval sits under the chat that explains it, and the agent waits on it.
          transcript.scroll(scroll)
        } else if (
          snapshot.panel?.kind === 'detail' ||
          snapshot.panel?.kind === 'help-detail' ||
          snapshot.panel?.kind === 'error'
        ) {
          const maxScroll =
            snapshot.panel.kind === 'detail' || snapshot.panel.kind === 'help-detail'
              ? maxDetailScroll(snapshot.panel, terminalWidth, composerHeight)
              : errorPanelLayout(snapshot.panel, Math.max(1, terminalWidth - 2), composerHeight).maxScroll
          const followTail = 'followTail' in snapshot.panel && snapshot.panel.followTail === true
          setDetailScroll((value) => scrollDetail(value, scroll, maxScroll, followTail, 3))
        } else if (snapshot.panel?.kind === 'config') {
          const { maxScroll } = configurationScrollBounds(
            snapshot.panel.configuration,
            viewPropsRef.current.panelFilter,
            configurationDockWidth(terminalWidth, true),
            configurationDockHeight(snapshot, terminalHeight, party),
            (language) => activeConfigurationDiff(snapshot, language)
          )
          setDetailScroll((value) => scrollDetail(value, scroll, maxScroll, false, 3))
        } else if (snapshot.panel?.kind === 'permission') {
          const maxScroll = maxPermissionScroll(
            snapshot.panel,
            terminalHeight,
            terminalWidth,
            composerHeight,
            panelSelectionRef.current
          )
          const previewHeight = permissionPanelLayout(
            Math.max(1, terminalWidth - 2),
            composerHeight ?? terminalHeight,
            snapshot.panel.rows.length
          ).previewHeight
          setDetailScroll((value) =>
            scrollDetail(value, scroll, maxScroll, false, Math.min(3, Math.max(1, previewHeight - 1)))
          )
        } else if (snapshot.panel?.kind === 'agents') {
          if (snapshot.panel.renameInput) return
          const { capacity, columns } = agentGridLayout(terminalWidth, terminalHeight)
          const nextStart = scrollAgentGridViewport(
            panelViewportStartRef.current,
            scroll,
            panelRows?.length ?? 0,
            capacity,
            columns
          )
          panelViewportStartRef.current = nextStart
          setPanelViewportStart(nextStart)
        } else if (snapshot.panel?.kind === 'voice') {
          const rows = panelRows ?? []
          const hoveredIndex = elementAtMouse(panelRowElements, mouse)
          const speakerSection = (index: number): boolean =>
            rows[index]?.section === 'Voice' || rows[index]?.section === 'Model'
          const current = panelSelectionRef.current
          const selected =
            hoveredIndex !== undefined && speakerSection(hoveredIndex) !== speakerSection(current)
              ? hoveredIndex
              : current
          const nextSelection = moveMultiColumnPanelSelection(
            'voice',
            rows,
            selected,
            scroll < 0 ? { upArrow: true } : { downArrow: true },
            1
          )
          if (nextSelection !== undefined) {
            panelSelectionRef.current = nextSelection
            setPanelSelection(nextSelection)
          }
        } else if (
          snapshot.panel?.kind === 'models' &&
          snapshot.panel.awsProfile?.open &&
          elementAtMouse(panelFilterElements, mouse)?.startsWith('aws-profile:')
        ) {
          const total = awsProfileItems(snapshot.panel, viewPropsRef.current.panelFilter).length
          setModelPanelFocus('profiles')
          setModelProfileSelection((selected) => Math.max(0, Math.min(total - 1, selected + scroll)))
        } else if (snapshot.panel?.kind === 'dev' && snapshot.panel.sticky) {
          // A question sits beside the chat: the wheel scrolls what is under it, the question's own text or the chat.
          if (overPanel) devPanelClicks.wheelAt(mouse)?.(scroll)
          else transcript.scroll(scroll)
        } else if (snapshot.panel) {
          const rows = panelRows ?? []
          const capacity = panelRowCapacity(
            snapshot.panel.kind,
            composerHeight === undefined ? terminalHeight : composerPanelContentHeight(snapshot.panel, composerHeight)
          )
          const nextStart = scrollPanelViewport(panelViewportStartRef.current, scroll, rows.length, capacity)
          panelViewportStartRef.current = nextStart
          setPanelViewportStart(nextStart)
        } else if (snapshot.configuration && dockElement.current && elementContainsMouse(dockElement.current, mouse)) {
          const configuration = snapshot.configuration
          const dockWidth = configurationDockWidth(terminalWidth, false)
          const dockHeight = passiveConfigurationDockHeight(
            configurationDockHeight(snapshot, terminalHeight, party),
            configuration,
            snapshot.configurationDiffs,
            dockLanguage,
            dockWidth
          )
          const { maxScroll } = configurationScrollBounds(
            configuration,
            dockLanguage ?? configuration.preferredLanguage,
            dockWidth,
            dockHeight,
            (language) => snapshot.configurationDiffs?.[language]
          )
          setDockScroll((value) => scrollDetail(value ?? 0, scroll, maxScroll, false, 3))
        } else if (suggestions.length > 0) {
          const nextSelection = moveSelection(
            suggestionSelectionRef.current,
            scroll < 0 ? { upArrow: true } : { downArrow: true },
            suggestions.length,
            suggestions.length
          )
          if (nextSelection !== undefined) {
            suggestionSelectionRef.current = nextSelection
            setSuggestionSelection(nextSelection)
          }
        } else {
          transcript.scroll(scroll)
        }
        return
      }

      const panelHit = panelElement.current ? elementContainsMouse(panelElement.current, mouse) : false
      const metadataTarget = panelHit ? undefined : elementAtMouse(metadataElements, mouse)
      const footerTarget = panelHit ? undefined : elementAtMouse(footerElements, mouse)
      const footerAction =
        !snapshot.panel || footerTarget === 'settings' || footerTarget === 'setup' ? footerTarget : undefined
      const jumpToBottomHit =
        !snapshot.panel && viewPropsRef.current.transcriptTop !== undefined && jumpToBottomElement.current
          ? elementContainsMouse(jumpToBottomElement.current, mouse)
          : false
      const panelRowIndex = snapshot.panel ? elementAtMouse(panelRowElements, mouse) : undefined
      const panelControlTarget =
        snapshot.panel?.kind === 'agents' ||
        snapshot.panel?.kind === 'settings' ||
        snapshot.panel?.kind === 'voice' ||
        snapshot.panel?.kind === 'config' ||
        snapshot.panel?.kind === 'permissions'
          ? elementAtMouse(panelControlElements, mouse)
          : undefined
      const panelFilterId =
        snapshot.panel || snapshot.configuration ? elementAtMouse(panelFilterElements, mouse) : undefined
      const suggestionIndex =
        !snapshot.panel && suggestions.length > 0 ? elementAtMouse(suggestionElements, mouse) : undefined
      const queuedPromptTarget =
        !snapshot.panel && statusElement.current && elementContainsMouse(statusElement.current, mouse)
          ? elementAtMouse(queuedPromptElements, mouse)
          : undefined
      const attachmentTarget = !snapshot.panel ? elementAtMouse(attachmentElements, mouse) : undefined
      const backgroundTaskHit =
        !snapshot.panel && backgroundTaskElement.current
          ? elementContainsMouse(backgroundTaskElement.current, mouse)
          : false
      const toolGroupTarget = !snapshot.panel ? elementAtMouse(toolGroupElements, mouse) : undefined
      const devJobsHit =
        snapshot.devJobs?.length && devJobsElement.current ? elementContainsMouse(devJobsElement.current, mouse) : false
      const devPanelClick = snapshot.panel?.kind === 'dev' ? devPanelClicks.at(mouse) : undefined
      const sliderElement =
        snapshot.panel?.kind === 'effort' || snapshot.panel?.kind === 'permissions' || snapshot.panel?.kind === 'voice'
          ? panelSliderElement.current
          : undefined
      const sliderHit = sliderElement ? elementContainsMouse(sliderElement, mouse) : false
      const searchElement =
        snapshot.panel?.kind === 'models' ||
        snapshot.panel?.kind === 'sessions' ||
        snapshot.panel?.kind === 'help' ||
        snapshot.panel?.kind === 'tasks' ||
        snapshot.panel?.kind === 'permissions'
          ? panelSearchElement.current
          : undefined
      const searchHit = searchElement ? elementContainsMouse(searchElement, mouse) : false
      const frogHit =
        !snapshot.panel && suggestions.length === 0 && frogElement.current
          ? elementContainsMouse(frogElement.current, mouse)
          : false
      if (mouse.action === 'move' && !leftMouseDownRef.current) {
        if (snapshot.panel?.kind === 'dev') devPanelClicks.hoverAt(mouse)?.()
        setHoveredPanelRow(panelRowIndex)
        setHoveredPanelControl(panelControlTarget)
        setHoveredPanelFilter(panelFilterId)
        setHoveredSuggestion(suggestionIndex)
        setHoveredAction(footerAction)
        setHoveredJumpToBottom(jumpToBottomHit)
        setHoveredMetadata(metadataTarget)
        setHoveredBackgroundTask(backgroundTaskHit)
        setHoveredDevJobs(devJobsHit)
        setHoveredAttachment(attachmentTarget)
      }
      if (mouse.action === 'press' && button === 0) {
        resetHover()
        setFrog(undefined)
        leftMouseDownRef.current = true
        frogPressRef.current = frogHit ? { column: mouse.column, row: mouse.row } : undefined
        toolGroupPressRef.current = toolGroupTarget
        attachmentPressRef.current = attachmentTarget
        setFocusedAttachment(undefined)
        setScreenSelection([])
        transcript.clearSelection()
        const overControl =
          sliderHit ||
          panelControlTarget !== undefined ||
          toolGroupTarget !== undefined ||
          queuedPromptTarget !== undefined ||
          attachmentTarget !== undefined ||
          backgroundTaskHit ||
          devJobsHit ||
          jumpToBottomHit
        const transcriptOnScreen =
          !snapshot.panel || snapshot.panel.kind === 'dev' || isComposerPanel(snapshot.panel.kind)
        const overTranscript = !overControl && transcriptOnScreen && !panelHit && transcript.contains(mouse)
        if (overTranscript) transcript.press(mouse)
        selectionDragRef.current =
          overControl || overTranscript
            ? undefined
            : {
                anchor: mouse,
                lines: sanitizeTerminalText(
                  renderToString(
                    createElement(ChatView, {
                      ...viewPropsRef.current,
                      input: currentEditor.input,
                      cursor: currentEditor.cursor,
                    }),
                    { columns: terminalWidth }
                  )
                ).split('\n'),
              }
        setPressedMetadata(metadataTarget)
        setPressedPanelFilter(panelFilterId)
        setPressedPanelRow(panelRowIndex)
        setPressedPanelControl(panelControlTarget)
        setPressedSuggestion(suggestionIndex)
        setPressedQueuedPrompt(queuedPromptTarget)
        setFocusedQueuedPrompt(undefined)
        if (!backgroundTaskHit && !devJobsHit) setFocusedStatus(undefined)
        if (searchHit) {
          setModelPanelFocus('search')
        } else if (sliderHit && snapshot.panel?.kind === 'permissions') {
          setModelPanelFocus('providers')
        } else if (panelFilterId) {
          setModelPanelFocus(panelFilterId.startsWith('aws-profile:') ? 'profiles' : 'providers')
          setSettingsPanelFocus('categories')
        } else if (panelRowIndex !== undefined) {
          setModelPanelFocus('models')
          setSettingsPanelFocus('settings')
        }
      }
      const leftRelease = mouse.action === 'release' && leftMouseDownRef.current
      const frogClicked =
        leftRelease &&
        frogHit &&
        frogPressRef.current?.column === mouse.column &&
        frogPressRef.current?.row === mouse.row
      const toolGroupClicked =
        leftRelease && toolGroupTarget !== undefined && toolGroupPressRef.current === toolGroupTarget
      const completedSelection =
        leftRelease && selectionDragRef.current
          ? selectScreenText(selectionDragRef.current.lines, selectionDragRef.current.anchor, mouse)
          : undefined
      if (mouse.action === 'release') {
        leftMouseDownRef.current = false
        frogPressRef.current = undefined
        toolGroupPressRef.current = undefined
        selectionDragRef.current = undefined
        resetPressed()
      }
      const updateSliderSelection = (): void => {
        const slider = panelSlider(snapshot.panel)
        if (!sliderElement || !slider || slider.disabled) {
          return
        }
        if (snapshot.panel?.kind === 'voice') {
          const index = panelRows?.findIndex((row) => row.value === 'voice:enabled') ?? -1
          if (index >= 0) {
            panelSelectionRef.current = index
            setPanelSelection(index)
          }
        }
        const option = sliderOptionAtMouse(slider, sliderElement, mouse)
        if (!option || option.id === panelSliderValueRef.current) {
          return
        }
        panelSliderValueRef.current = option.id
        void activateRow({
          label: slider.label,
          description: option.label,
          value:
            snapshot.panel?.kind === 'permissions'
              ? `permissions:preset:${option.id}`
              : snapshot.panel?.kind === 'voice'
                ? `voice:enabled=${option.id}`
                : `effort:${option.id}`,
        })
      }

      if (mouse.action === 'move' && panelSliderDraggingRef.current) {
        updateSliderSelection()
        return
      }
      if (mouse.action === 'press' && button === 0 && sliderHit) {
        panelSliderDraggingRef.current = true
        updateSliderSelection()
        return
      }
      if (mouse.action === 'release' && panelSliderDraggingRef.current) {
        panelSliderDraggingRef.current = false
        updateSliderSelection()
        return
      }
      if (completedSelection) {
        setScreenSelection(completedSelection.segments)
        copyText(completedSelection.text)
        return
      }
      if (frogClicked) {
        setFrogBrandAnimationId(++nextFrogBrandAnimationId.current)
        return
      }
      if (toolGroupClicked) {
        setExpandedToolGroups((current) => {
          const next = new Set(current)
          if (next.has(toolGroupTarget)) {
            next.delete(toolGroupTarget)
          } else {
            next.add(toolGroupTarget)
          }
          return next
        })
        return
      }
      if (mouse.action === 'move') {
        const selection = selectionDragRef.current
          ? selectScreenText(selectionDragRef.current.lines, selectionDragRef.current.anchor, mouse)
          : undefined
        if (selection) {
          resetPressed()
          setScreenSelection(selection.segments)
        }
        return
      }

      if (mouse.action !== 'release' || (!leftRelease && button !== 0)) {
        return
      }
      if (devJobsHit) {
        const [first] = stackedDevJobs(snapshot.devJobs ?? [])
        const shown = viewPropsRef.current.focusedDevJob ?? (first && { command: first.command, id: first.job.id })
        if (shown) openStatus(controller, { kind: 'dev', job: shown })
      } else if (devPanelClick) {
        setPanelKeyboard(true)
        devPanelClick()
      } else if (jumpToBottomHit) {
        transcript.follow()
      } else if (panelFilterId) {
        if (snapshot.panel?.kind === 'models' && panelFilterId.startsWith('aws-profile:')) {
          void activateRow({ label: '', description: '', value: panelFilterId })
        } else if (snapshot.panel?.kind === 'settings' && snapshot.panel.settingsCategory) {
          void activateRow({ label: '', description: '', value: panelFilterId })
        } else if (!snapshot.panel && (panelFilterId === 'typescript' || panelFilterId === 'python')) {
          setDockLanguage(panelFilterId)
          setDockScroll(undefined)
        } else {
          if (snapshot.panel?.kind === 'models' && snapshot.panel.awsProfile?.open) {
            void controller.activatePanelRow({ label: '', description: '', value: 'aws-profile:toggle' })
            setModelProfileSelection(0)
          }
          setPanelFilter(panelFilterId)
          setDetailScroll(0)
          resetPanelPosition()
        }
      } else if (panelControlTarget) {
        if (panelControlTarget === CONFIGURATION_OPEN_CONTROL) {
          openConfigurationProject()
          return
        }
        const target = parsePanelControlTarget(panelControlTarget)
        const row = target ? panelRows?.[target.index] : undefined
        if (!row?.value || !target) {
          return
        }
        if (snapshot.panel?.kind === 'voice') {
          panelSelectionRef.current = target.index
          setPanelSelection(target.index)
        }
        void activateRow({
          ...row,
          value:
            snapshot.panel?.kind === 'agents' && snapshot.panel.renameInput
              ? target.value
              : row.control?.kind === 'toggle'
                ? row.value
                : `${row.value}=${target.value}`,
        })
      } else if (panelRowIndex !== undefined) {
        if (snapshot.panel?.kind === 'agents' && snapshot.panel.renameInput) return
        panelSelectionRef.current = panelRowIndex
        setPanelSelection(panelRowIndex)
        const row = panelRows?.[panelRowIndex]
        if (row?.value && (snapshot.panel?.kind !== 'settings' || !row.control)) {
          void activateRow(row)
        }
      } else if (snapshot.panel && !panelHit && !metadataTarget && !footerAction) {
        if (snapshot.panel.kind === 'dev' && snapshot.panel.sticky) setPanelKeyboard(false)
        else controller.dismissPanel()
      } else if (suggestionIndex !== undefined) {
        suggestionSelectionRef.current = suggestionIndex
        setSuggestionSelection(suggestionIndex)
        const suggestion = suggestions[suggestionIndex]
        if (suggestion) {
          if (suggestion.replacement) {
            setEditor(completeSuggestion(currentEditor, suggestion))
          } else {
            const result = submitEditor(currentEditor, `/${suggestion.name}`)
            setEditor(result.state)
            if (result.action === 'submit') {
              dispatchPrompt(result.prompt)
            }
          }
        }
      } else if (attachmentTarget) {
        if (attachmentPressRef.current === attachmentTarget) removeAttachment(attachmentTarget)
      } else if (queuedPromptTarget) {
        activateQueuedPrompt(queuedPromptTarget)
      } else if (backgroundTaskHit) {
        const tasks = listedBackgroundTasks(snapshot)
        const task = tasks.find((candidate) => candidate.id === viewPropsRef.current.focusedBackgroundTask) ?? tasks[0]
        if (task) controller.openTask(task.id)
      } else if (footerAction) {
        if (footerAction === 'parent') {
          controller.returnToParent?.()
        } else if (footerAction === 'update' && availableUpdate) {
          startupUpdatePrompt.current = false
          setUpdatePromptVersion(availableUpdate)
        } else {
          void controller.submit(`/${footerAction}`)
        }
      } else if (metadataTarget) {
        void activateMetadataTarget(controller, metadataTarget)
      }
    },
    [
      activateRow,
      activateQueuedPrompt,
      attachmentElements,
      availableUpdate,
      copyText,
      controller,
      devPanelClicks,
      dispatchPrompt,
      footerElements,
      metadataElements,
      openConfigurationProject,
      panelControlElements,
      panelFilterElements,
      panelRowElements,
      queuedPromptElements,
      resetHover,
      resetPanelPosition,
      removeAttachment,
      resetPressed,
      setEditor,
      suggestionElements,
      toolGroupElements,
      transcript,
    ]
  )

  const handleInput = useCallback(
    (character: string, key: Key): void => {
      const {
        snapshot,
        terminalWidth,
        terminalHeight,
        suggestions,
        panelRows,
        panelQuery,
        panelFilter,
        modelPanelFocus,
        modelProfileSelection,
        settingsPanelFocus,
        composerHeight,
        party,
      } = viewPropsRef.current
      const currentEditor = editorRef.current
      const mouse = parseMouseInput(character)
      if (mouse) {
        handleMouse(mouse)
        return
      }
      const stoppedDrag = transcript.dragging
      transcript.cancel()
      selectionDragRef.current = undefined
      setScreenSelection([])
      resetHover()
      setPressedPanelRow(undefined)
      setPressedPanelControl(undefined)
      setPressedSuggestion(undefined)
      setPressedQueuedPrompt(undefined)
      if (!snapshot.panel && editingQueuedPromptId && key.ctrl && character === 'd') {
        controller.removeQueuedPrompt(editingQueuedPromptId)
        return
      }
      if (key.ctrl && (character === 'c' || character === 'd')) {
        handleExit(character === 'c' ? 130 : 0)
        return
      }
      if (stoppedDrag && key.escape) return
      const scrollPage = Math.max(3, terminalHeight - 8)
      if (snapshot.panel?.kind === 'permission' && key.ctrl && transcript.scrollKey(key, scrollPage)) return
      // A sticky panel can hand the keyboard to the input; Tab takes it back.
      const inputHasKeyboard = snapshot.panel?.kind === 'dev' && snapshot.panel.sticky === true && !panelKeyboard
      if (snapshot.panel?.kind === 'dev') {
        if (!inputHasKeyboard) return
        // ↑ with nothing typed returns to the question; from the status line it comes back to the input first.
        if (key.upArrow && currentEditor.input.length === 0 && !focusedStatus) {
          setPanelKeyboard(true)
          return
        }
      }
      if (frog && key.escape) {
        setFrog(undefined)
        return
      }

      if (snapshot.composerStatus) {
        if (!snapshot.panel) transcript.scrollKey(key, scrollPage, true)
        return
      }

      if (
        snapshot.panel?.kind === 'voice' &&
        shouldToggleVoiceMute(character, key, currentEditor.input, snapshot.voice?.status)
      ) {
        controller.toggleVoiceMute?.()
        return
      }

      if (snapshot.panel && !inputHasKeyboard) {
        if (snapshot.panel.kind === 'agents' && snapshot.panel.renameInput) {
          if (key.escape) {
            controller.dismissPanel()
          } else if (key.return) {
            void activateRow({ label: 'Save', description: '', value: 'rename:save' })
          } else if (!key.tab) {
            setAgentNameEditor(
              (current) => reduceInputSequence(current, character.replace(/\r?\n/g, ' '), key, 'idle').state
            )
          }
          return
        }
        if (
          snapshot.panel.kind === 'detail' ||
          snapshot.panel.kind === 'help-detail' ||
          snapshot.panel.kind === 'error'
        ) {
          if (key.escape || key.return || key.backspace || key.delete || character === '\u007f') {
            controller.dismissPanel()
            return
          }
          if (snapshot.panel.kind === 'error' && snapshot.panel.copyable && isCopyShortcut(character, key)) {
            copyText(errorPanelText(snapshot.panel))
            return
          }
          if (snapshot.panel.kind === 'error' && snapshot.panel.fixDirectory && character.toLowerCase() === 'f') {
            fixErrorInNewTab(errorPanelText(snapshot.panel), snapshot.panel.fixDirectory)
            return
          }
          if (snapshot.panel.kind === 'error' && snapshot.panel.modelSetup && character.toLowerCase() === 's') {
            controller.dismissPanel()
            void controller.submit('/setup')
            return
          }
          const errorLayout =
            snapshot.panel.kind === 'error'
              ? errorPanelLayout(snapshot.panel, Math.max(1, terminalWidth - 2), composerHeight)
              : undefined
          const page = errorLayout?.contentHeight ?? detailPageSize(composerHeight ?? terminalHeight)
          const maxScroll =
            snapshot.panel.kind === 'detail' || snapshot.panel.kind === 'help-detail'
              ? maxDetailScroll(snapshot.panel, terminalWidth, composerHeight)
              : errorLayout!.maxScroll
          const followTail = 'followTail' in snapshot.panel && snapshot.panel.followTail === true
          if (key.upArrow) {
            setDetailScroll((value) => scrollDetail(value, -1, maxScroll, followTail, 1))
          } else if (key.downArrow) {
            setDetailScroll((value) => scrollDetail(value, 1, maxScroll, followTail, 1))
          } else if (key.pageUp) {
            setDetailScroll((value) => scrollDetail(value, -1, maxScroll, followTail, page))
          } else if (key.pageDown) {
            setDetailScroll((value) => scrollDetail(value, 1, maxScroll, followTail, page))
          } else if (key.home) {
            setDetailScroll(followTail ? maxScroll : 0)
          } else if (key.end) {
            setDetailScroll(followTail ? 0 : maxScroll)
          }
          return
        }

        if (snapshot.panel.kind === 'config') {
          if (key.escape) {
            controller.dismissPanel()
            return
          }
          if (character.toLowerCase() === 'e' && snapshot.panel.configuration.project) {
            openConfigurationProject()
            return
          }
          if (key.leftArrow || key.rightArrow || key.tab) {
            setPanelFilter(
              cyclePanelFilter(
                snapshot.panel.filters ?? [],
                panelFilter,
                key.leftArrow || (key.tab && key.shift) ? -1 : 1
              )
            )
            setDetailScroll(0)
            return
          }
          const { maxScroll, codeSize } = configurationScrollBounds(
            snapshot.panel.configuration,
            panelFilter,
            configurationDockWidth(terminalWidth, true),
            configurationDockHeight(snapshot, terminalHeight, party),
            (language) => activeConfigurationDiff(snapshot, language)
          )
          if (key.upArrow) {
            setDetailScroll((value) => scrollDetail(value, -1, maxScroll, false, 1))
          } else if (key.downArrow) {
            setDetailScroll((value) => scrollDetail(value, 1, maxScroll, false, 1))
          } else if (key.pageUp) {
            setDetailScroll((value) => scrollDetail(value, -1, maxScroll, false, codeSize.height))
          } else if (key.pageDown) {
            setDetailScroll((value) => scrollDetail(value, 1, maxScroll, false, codeSize.height))
          } else if (key.home) {
            setDetailScroll(0)
          } else if (key.end) {
            setDetailScroll(maxScroll)
          }
          return
        }

        if (snapshot.panel.kind === 'export' && snapshot.panel.nameInput) {
          if (key.escape) {
            controller.dismissPanel()
          } else if (key.return) {
            const name = panelQuery.trim() || snapshot.panel.nameInput.defaultName
            void activateRow({
              label: 'Continue',
              description: name,
              value: `export:name:${snapshot.panel.nameInput.language}:${encodeURIComponent(name)}`,
            })
          } else {
            const edit = queryEdit(character, key, ' ')
            if (edit) setPanelQuery(edit)
          }
          return
        }

        const rows = panelRows ?? []
        const rowCapacity =
          snapshot.panel.kind === 'agents'
            ? agentGridLayout(terminalWidth, terminalHeight).capacity
            : panelRowCapacity(
                snapshot.panel.kind,
                composerHeight === undefined
                  ? terminalHeight
                  : composerPanelContentHeight(snapshot.panel, composerHeight)
              )
        if (snapshot.panel.kind === 'permission' && key.escape) {
          const escapeRow = permissionEscapeRow(rows, snapshot.panel.stage)
          if (escapeRow) {
            void activateRow(escapeRow)
          }
          return
        }
        if (snapshot.panel.kind === 'permission' && (key.pageUp || key.pageDown || key.home || key.end)) {
          const maximum = maxPermissionScroll(
            snapshot.panel,
            terminalHeight,
            terminalWidth,
            composerHeight,
            panelSelectionRef.current
          )
          const pageSize = Math.max(
            1,
            permissionPanelLayout(
              Math.max(1, terminalWidth - 2),
              composerHeight ?? terminalHeight,
              snapshot.panel.rows.length
            ).previewHeight - 1
          )
          if (key.home) {
            setDetailScroll(0)
          } else if (key.end) {
            setDetailScroll(maximum)
          } else {
            setDetailScroll((value) => scrollDetail(value, key.pageUp ? -1 : 1, maximum, false, pageSize))
          }
          return
        }
        if (key.escape) {
          if (snapshot.panel.kind === 'settings' && settingDraftRef.current) {
            setSettingDraft(undefined)
            return
          }
          if (snapshot.panel.kind === 'models' && snapshot.panel.awsProfile?.open) {
            void activateRow({ label: '', description: '', value: 'aws-profile:toggle' })
            return
          }
          if (
            (snapshot.panel.kind === 'models' ||
              snapshot.panel.kind === 'sessions' ||
              snapshot.panel.kind === 'help' ||
              snapshot.panel.kind === 'tasks' ||
              snapshot.panel.kind === 'permissions' ||
              snapshot.panel.kind === 'mcp') &&
            modelPanelFocus === 'search'
          ) {
            setPanelQuery('')
            setModelPanelFocus('models')
            resetPanelPosition()
          } else if (panelQuery) {
            setPanelQuery('')
          } else {
            controller.dismissPanel()
          }
          return
        }
        const copyableModelId = panelModelId(snapshot.panel, rows[hoveredPanelRow ?? panelSelectionRef.current])
        if (copyableModelId && isCopyShortcut(character, key)) {
          copyText(copyableModelId)
          return
        }
        if (snapshot.panel.kind === 'mcp') {
          if (modelPanelFocus === 'search') {
            if (key.return || key.downArrow) {
              setModelPanelFocus('models')
              return
            }
            const edit = queryEdit(character, key)
            if (edit) {
              setPanelQuery(edit)
              resetPanelPosition()
            }
            return
          }
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          const name = selected?.value?.startsWith('mcp:toggle:')
            ? decodeURIComponent(selected.value.slice('mcp:toggle:'.length))
            : undefined
          if (key.rightArrow) {
            if (name) {
              rememberDetailParent()
              controller.openMcpDetail(name)
            }
            return
          }
          if (character === 'R' && !key.ctrl && !key.meta && !key.super) {
            if (name && snapshot.panel.canRetry) {
              void controller.retryMcpServer(name)
            }
            return
          }
          if (key.return) {
            if (selected?.control) void activateRow(selected)
            return
          }
          if (character === '/') {
            setModelPanelFocus('search')
            return
          }
          const nextSelection = moveSelection(panelSelectionRef.current, key, rows.length, rowCapacity)
          if (nextSelection !== undefined) {
            selectPanelRow(nextSelection, rowCapacity, rows.length)
            return
          }
          const edit = snapshot.panel.searchable ? queryEdit(character, key) : undefined
          if (edit) {
            setModelPanelFocus('search')
            setPanelQuery(edit)
            resetPanelPosition()
          }
          return
        }
        if (snapshot.panel.kind === 'effort') {
          const slider = snapshot.panel.slider
          // Arrow keys already apply the effort, so Enter just closes like Escape.
          if (key.return) {
            controller.dismissPanel()
            return
          }
          if (key.leftArrow || key.rightArrow) {
            const option = slider.disabled ? undefined : adjacentSliderOption(slider, key.leftArrow ? -1 : 1)
            if (option) {
              void activateRow({ label: slider.label, description: option.label, value: `effort:${option.id}` })
            }
            return
          }
          return
        }
        if (snapshot.panel.kind === 'tasks' || snapshot.panel.kind === 'permissions') {
          if (key.tab) {
            setModelPanelFocus(
              snapshot.panel.kind === 'tasks'
                ? modelPanelFocus === 'models'
                  ? 'search'
                  : 'models'
                : modelPanelFocus === 'providers'
                  ? 'models'
                  : 'providers'
            )
            return
          }
          if (snapshot.panel.kind === 'permissions' && modelPanelFocus === 'providers') {
            if (key.leftArrow || key.rightArrow) {
              const option = adjacentSliderOption(snapshot.panel.slider, key.leftArrow ? -1 : 1)
              if (option) {
                void activateRow({
                  label: snapshot.panel.slider.label,
                  description: option.label,
                  value: `permissions:preset:${option.id}`,
                })
              }
            }
            return
          }
          if (modelPanelFocus === 'search' && (key.downArrow || key.return)) {
            setModelPanelFocus('models')
            return
          }
          if (modelPanelFocus === 'models') {
            const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
            const activate = key.return || (snapshot.panel.kind === 'permissions' && character === ' ')
            if (activate && selected?.value) {
              void activateRow(selected)
              return
            }
            const nextSelection = moveSelection(panelSelectionRef.current, key, rows.length, rowCapacity)
            if (nextSelection !== undefined) {
              selectPanelRow(nextSelection, rowCapacity, rows.length)
              return
            }
            if (character === '/') {
              setModelPanelFocus('search')
            }
            return
          }
          const edit = queryEdit(character, key)
          if (edit) {
            setPanelQuery(edit)
            resetPanelPosition()
          }
          return
        }
        if (snapshot.panel.kind === 'models' || snapshot.panel.kind === 'sessions' || snapshot.panel.kind === 'help') {
          if (snapshot.panel.kind === 'models' && snapshot.panel.awsProfile?.open && (key.tab || character === '/')) {
            void controller.activatePanelRow({ label: '', description: '', value: 'aws-profile:toggle' })
            setModelProfileSelection(0)
          }
          if (snapshot.panel.kind === 'help' && character === '/' && modelPanelFocus !== 'search') {
            setModelPanelFocus('search')
            return
          }
          if (key.tab) {
            setModelPanelFocus(
              snapshot.panel.kind === 'models'
                ? cycleModelPanelFocus(modelPanelFocus, snapshot.panel, key.shift ? -1 : 1, panelFilter)
                : modelPanelFocus === 'providers'
                  ? 'models'
                  : modelPanelFocus === 'models'
                    ? 'providers'
                    : 'models'
            )
            return
          }
          if (snapshot.panel.kind === 'models' && modelPanelFocus === 'profiles') {
            const items = awsProfileItems(snapshot.panel, panelFilter)
            if (key.return && items[modelProfileSelection]) {
              void activateRow({ label: '', description: '', value: items[modelProfileSelection]!.id })
            } else if (key.upArrow && modelProfileSelection === 0) {
              setModelPanelFocus('providers')
            } else if (character === '/') {
              setModelPanelFocus('search')
            } else {
              const next = moveSelection(modelProfileSelection, key, items.length, rowCapacity)
              if (next !== undefined) setModelProfileSelection(next)
            }
            return
          }
          if (modelPanelFocus === 'search' && (key.downArrow || key.return)) {
            setModelPanelFocus('models')
            return
          }
          if (snapshot.panel.kind === 'help' && modelPanelFocus === 'providers' && (key.return || key.rightArrow)) {
            setModelPanelFocus('models')
            return
          }
          if (modelPanelFocus === 'providers' && snapshot.panel.filters?.length && (key.upArrow || key.downArrow)) {
            if (snapshot.panel.kind === 'models' && awsProfileItems(snapshot.panel, panelFilter).length) {
              const index = snapshot.panel.filters.findIndex((item) => item.id === panelFilter)
              if ((key.downArrow && index === snapshot.panel.filters.length - 1) || (key.upArrow && index === 0)) {
                setModelPanelFocus('profiles')
                setModelProfileSelection(key.upArrow ? awsProfileItems(snapshot.panel, panelFilter).length - 1 : 0)
                return
              }
              if (snapshot.panel.awsProfile?.open) {
                void controller.activatePanelRow({ label: '', description: '', value: 'aws-profile:toggle' })
                setModelProfileSelection(0)
              }
            }
            setPanelFilter(cyclePanelFilter(snapshot.panel.filters, panelFilter, key.upArrow ? -1 : 1))
            resetPanelPosition()
            return
          }
          if (modelPanelFocus === 'models') {
            const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
            if (key.return && selected?.value) {
              void activateRow(selected)
              return
            }
            const nextSelection = moveSelection(panelSelectionRef.current, key, rows.length, rowCapacity)
            if (nextSelection !== undefined) {
              selectPanelRow(nextSelection, rowCapacity, rows.length)
              return
            }
          }
          if (modelPanelFocus === 'models' && character === '/') {
            setModelPanelFocus('search')
            return
          }
          const edit =
            modelPanelFocus === 'search' || snapshot.panel.kind === 'help' ? queryEdit(character, key) : undefined
          if (edit) {
            if (snapshot.panel.kind === 'help') setModelPanelFocus('search')
            setPanelQuery(edit)
            resetPanelPosition()
          }
          return
        }
        if (snapshot.panel.kind === 'settings') {
          if (key.tab) {
            setSettingsPanelFocus(settingsPanelFocus === 'categories' ? 'settings' : 'categories')
            return
          }
          if (settingsPanelFocus === 'categories') {
            if ((key.upArrow || key.downArrow) && snapshot.panel.filters?.length) {
              const category = cyclePanelFilter(
                snapshot.panel.filters,
                `settings:${snapshot.panel.settingsCategory}`,
                key.upArrow ? -1 : 1
              )
              void activateRow({ label: '', description: '', value: category })
            } else if (key.return || key.rightArrow) {
              setSettingsPanelFocus('settings')
            }
            return
          }
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          if (selected?.value && selected.control?.kind === 'number') {
            const draft = settingDraftRef.current?.key === selected.value ? settingDraftRef.current.text : undefined
            const text = numberSettingEdit(draft ?? selected.control.value, selected.control.max, character, key)
            if (text !== undefined) {
              setSettingDraft({ key: selected.value, text })
              return
            }
            if (key.return) {
              if (draft !== undefined) {
                setSettingDraft(undefined)
                void activateRow({ ...selected, value: `${selected.value}=${draft || '0'}` })
              }
              return
            }
            // Any other printable key is not a digit: the field takes whole numbers only.
            if (character && !key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow) return
          }
          setSettingDraft(undefined)
          if (key.leftArrow || key.rightArrow) {
            const value = selected && settingArrowValue(selected, key.leftArrow ? -1 : 1)
            if (selected && value) {
              void activateRow({ ...selected, value })
            }
            return
          }
          if ((key.return || character === ' ') && selected?.value) {
            void activateRow(selected)
            return
          }
          const nextSelection = moveSelection(panelSelectionRef.current, key, rows.length, rowCapacity)
          if (nextSelection !== undefined) {
            selectPanelRow(nextSelection, rowCapacity, rows.length)
          }
          return
        }
        if (key.tab) {
          const nextSelection = cycleMultiColumnPanelSelection(
            snapshot.panel.kind,
            rows,
            panelSelectionRef.current,
            key.shift ? -1 : 1
          )
          if (nextSelection !== undefined) {
            selectPanelRow(nextSelection, rowCapacity, rows.length)
            return
          }
        }
        if (key.tab && snapshot.panel.filters?.length) {
          setPanelFilter(cyclePanelFilter(snapshot.panel.filters, panelFilter, key.shift ? -1 : 1))
          resetPanelPosition()
          return
        }
        if (snapshot.panel.kind === 'voice') {
          if (key.leftArrow || key.rightArrow) {
            const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
            const value = selected && settingArrowValue(selected, key.leftArrow ? -1 : 1)
            if (selected && value) {
              void activateRow({ ...selected, value })
            }
            return
          }
          const nextSelection = moveMultiColumnPanelSelection(
            snapshot.panel.kind,
            rows,
            panelSelectionRef.current,
            key,
            Math.max(1, Math.floor(rowCapacity / 2))
          )
          if (nextSelection !== undefined) {
            selectPanelRow(nextSelection, rowCapacity, rows.length)
            return
          }
        }
        if (snapshot.panel.kind === 'export' && (key.leftArrow || key.rightArrow)) {
          const nextSelection = Math.max(
            0,
            Math.min(rows.length - 1, panelSelectionRef.current + (key.leftArrow ? -1 : 1))
          )
          selectPanelRow(nextSelection, rowCapacity, rows.length)
          return
        }
        if ((snapshot.panel.kind === 'voice' || snapshot.panel.kind === 'tools') && character === ' ') {
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          if (selected?.value) {
            void activateRow(selected)
          }
          return
        }
        if (snapshot.panel.kind === 'agents') {
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          if (
            character.toLowerCase() === 'r' &&
            !key.ctrl &&
            !key.meta &&
            selected?.value?.startsWith('conversation:')
          ) {
            void activateRow({ ...selected, value: `${selected.value}=rename` })
            return
          }
          if (key.return) {
            if (selected?.value) void activateRow(selected)
            return
          }
          const { columns } = agentGridLayout(terminalWidth, terminalHeight)
          const next =
            key.tab && rows.length > 0
              ? (panelSelectionRef.current + (key.shift ? -1 : 1) + rows.length) % rows.length
              : moveAgentGridSelection(panelSelectionRef.current, key, rows.length, columns, rowCapacity)
          if (next !== undefined) {
            panelSelectionRef.current = next
            setPanelSelection(next)
            const start = revealAgentGridSelection(
              next,
              panelViewportStartRef.current,
              rowCapacity,
              rows.length,
              columns
            )
            panelViewportStartRef.current = start
            setPanelViewportStart(start)
            return
          }
        }
        if (snapshot.panel.kind === 'permission' && (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow)) {
          const layout = permissionPanelLayout(
            Math.max(1, terminalWidth - 2),
            composerHeight ?? terminalHeight,
            rows.length
          )
          const next = movePermissionSelection(panelSelectionRef.current, key, rows.length, layout.optionGrid)
          if (next !== undefined) {
            selectPanelRow(next, layout.optionCapacity, rows.length)
          }
          return
        }
        if (key.rightArrow && snapshot.panel.kind === 'skills') {
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          if (selected?.value) {
            rememberDetailParent()
            controller.openSkillDetail(decodeURIComponent(selected.value))
          }
          return
        }
        if (key.return) {
          const selected = rows[Math.min(panelSelectionRef.current, rows.length - 1)]
          if (selected?.value) {
            void activateRow(selected)
          } else if (!snapshot.panel.searchable) {
            controller.dismissPanel()
          }
          return
        }
        const nextSelection = moveSelection(panelSelectionRef.current, key, rows.length, rowCapacity)
        if (nextSelection !== undefined) {
          selectPanelRow(nextSelection, rowCapacity, rows.length)
          return
        }
        const edit = snapshot.panel.searchable ? queryEdit(character, key) : undefined
        if (edit) {
          setPanelQuery(edit)
          resetPanelPosition()
        }
        return
      }

      if ((key.meta || key.super) && (key.upArrow || key.downArrow)) {
        const prompts = snapshot.queuedPrompts.filter((prompt) => prompt.source !== 'peer')
        const index = prompts.findIndex((prompt) => prompt.id === editingQueuedPromptId)
        const next = index < 0 ? (key.upArrow ? prompts.length - 1 : 0) : index + (key.upArrow ? -1 : 1)
        if (prompts[next]) editQueuedPrompt(prompts[next].id)
        return
      }
      if (
        (suggestions.length === 0 || key.ctrl) &&
        transcript.scrollKey(key, scrollPage, currentEditor.input.length === 0)
      ) {
        return
      }

      const statuses = statusTargets(snapshot)
      if (
        key.tab &&
        (focusedQueuedPrompt ||
          focusedStatus ||
          focusedAttachment ||
          (suggestions.length === 0 &&
            !currentEditor.input.startsWith('/') &&
            (attachmentElements.size > 0 || queuedPromptElements.size > 0 || statuses.length > 0)))
      ) {
        const files = attachmentsRef.current.map(({ path }) => path).filter((path) => attachmentElements.has(path))
        const targets: (QueuedPromptTarget | 'status' | { file: string } | undefined)[] = [
          undefined,
          ...files.map((file) => ({ file })),
          ...snapshot.queuedPrompts.flatMap((prompt) =>
            QUEUED_PROMPT_ACTIONS.map(({ action }): QueuedPromptTarget => `${prompt.id}:${action}`)
          ),
          ...(statuses.length > 0 ? (['status'] as const) : []),
        ]
        let index = focusedAttachment
          ? files.indexOf(focusedAttachment) + 1
          : Math.max(0, targets.indexOf(focusedStatus ? 'status' : focusedQueuedPrompt))
        let selected: (typeof targets)[number]
        do {
          index = (index + (key.shift ? -1 : 1) + targets.length) % targets.length
          selected = targets[index]
        } while (typeof selected === 'string' && selected !== 'status' && !queuedPromptElements.has(selected))
        setFocusedAttachment(typeof selected === 'object' ? selected.file : undefined)
        setFocusedQueuedPrompt(typeof selected === 'object' || selected === 'status' ? undefined : selected)
        setFocusedStatus(selected === 'status' ? statuses[0] : undefined)
        return
      }
      if (focusedAttachment) {
        setFocusedAttachment(undefined)
        const remove = key.return || key.backspace || key.delete || character === '\u007f'
        if (remove && attachmentElements.has(focusedAttachment)) {
          removeAttachment(focusedAttachment)
          return
        }
        if (key.escape) return
      }
      if (focusedStatus) {
        if (key.escape || key.upArrow) {
          setFocusedStatus(undefined)
        } else if (key.return) {
          openStatus(controller, focusedStatus)
          setFocusedStatus(undefined)
        } else if (key.leftArrow || key.rightArrow || key.downArrow) {
          const index = statuses.findIndex((target) => sameStatus(target, focusedStatus))
          const direction = key.leftArrow ? -1 : 1
          setFocusedStatus(statuses[(index + direction + statuses.length) % statuses.length])
        }
        return
      }
      if (focusedQueuedPrompt) {
        if (key.escape) setFocusedQueuedPrompt(undefined)
        else if (key.return) activateQueuedPrompt(focusedQueuedPrompt)
        return
      }
      if (
        statuses.length > 0 &&
        suggestions.length === 0 &&
        !editingQueuedPromptId &&
        !key.ctrl &&
        !key.meta &&
        key.downArrow &&
        currentEditor.input === ''
      ) {
        setFocusedStatus(statuses[0])
        return
      }
      if (editingQueuedPromptId && key.escape) {
        finishQueuedPromptEdit()
        return
      }

      const phase = editingQueuedPromptId ? 'idle' : controller.busy ? 'running' : 'idle'
      // Esc closes the palette before it can cancel a running turn.
      if (viewPropsRef.current.commandAssistance && key.escape) {
        setDismissedSuggestions(currentEditor.input)
        return
      }
      if (key.escape && snapshot.parentAgent && controller.returnToParent?.()) return
      const newline = isNewlineKey(character, key)
      if (suggestions.length > 0) {
        const current = Math.min(suggestionSelectionRef.current, suggestions.length - 1)
        const next = moveSelection(current, key, suggestions.length, suggestions.length)
        if (next !== undefined) {
          suggestionSelectionRef.current = next
          setSuggestionSelection(next)
          return
        }
        const selected = suggestions[current]!
        if (key.tab) {
          setEditor(completeSuggestion(currentEditor, selected))
          return
        }
        if (key.return && !newline) {
          if (selected.replacement && currentEditor.input.trim() !== selected.replacement.trim()) {
            setEditor(completeSuggestion(currentEditor, selected))
            return
          }
          const prompt = selected.replacement ? currentEditor.input : `/${selected.name}`
          const result = submitEditor(currentEditor, prompt)
          setEditor(result.state)
          if (result.action === 'submit') {
            dispatchPrompt(result.prompt)
          }
          return
        }
      }

      if (shouldToggleVoiceMute(character, key, currentEditor.input, snapshot.voice?.status)) {
        controller.toggleVoiceMute?.()
        return
      }

      if (key.return && !newline && !currentEditor.input.trim()) {
        if (editingQueuedPromptId && controller.updateQueuedPrompt(editingQueuedPromptId, '')) {
          finishQueuedPromptEdit()
          return
        }
        if (attachmentsRef.current.length > 0) {
          dispatchPrompt('')
          return
        }
      }

      const result = reduceInputSequence(currentEditor, character, key, phase)
      setEditor(result.state)
      if (result.action === 'submit') {
        dispatchPrompt(result.prompt)
      } else if (result.action === 'cancel') {
        const unanswered = controller.cancelAndRecall()
        if (unanswered) restoreMessage(unanswered)
      }
    },
    [
      activateRow,
      activateQueuedPrompt,
      attachmentElements,
      controller,
      copyText,
      dispatchPrompt,
      editingQueuedPromptId,
      editQueuedPrompt,
      finishQueuedPromptEdit,
      focusedAttachment,
      focusedQueuedPrompt,
      focusedStatus,
      frog,
      handleExit,
      handleMouse,
      openConfigurationProject,
      hoveredPanelRow,
      panelKeyboard,
      rememberDetailParent,
      resetHover,
      removeAttachment,
      resetPanelPosition,
      restoreMessage,
      queuedPromptElements,
      selectPanelRow,
      setEditor,
      transcript,
    ]
  )
  const inputHandlerRef = useRef({ handleInput, editingQueuedPromptId, currentInputQueue })
  inputHandlerRef.current = { handleInput, editingQueuedPromptId, currentInputQueue }
  useTerminalInput(
    (text, key) => {
      const pending = currentInputQueue()
      if (pending && !(key.ctrl && (text === 'c' || text === 'd'))) {
        pending.events.push({ kind: 'key', text, key })
        return
      }
      handleInput(text, key)
    },
    { isActive: updatePromptVersion === undefined }
  )
  usePaste(
    (pasted) => {
      const text = normalizeLineBreaks(pasted)
      const existing = currentInputQueue()
      if (existing) {
        existing.events.push({ kind: 'paste', text })
        return
      }
      const current = controller.getSnapshot()
      if (current.panel?.kind === 'permission') {
        handleInput(text, {} as Key)
        return
      }
      const pending: InputQueue = {
        events: [{ kind: 'paste', text }],
        controller,
        conversationId: current.conversationId,
        panelId: current.panel?.id,
      }
      pendingInputRef.current = pending
      void (async (): Promise<void> => {
        while (inputHandlerRef.current.currentInputQueue() === pending && pending.events.length > 0) {
          const next = pending.events.shift()!
          const currentSnapshot = controller.getSnapshot()
          if (next.kind === 'paste' && !currentSnapshot.panel && !inputHandlerRef.current.editingQueuedPromptId) {
            const work = attachmentWorkRef.current
            // Among other text, a bare name is a word of the message.
            const boxEmpty = editorRef.current.input.trim() === ''
            const paths = await filePathsFromPaste(next.text, currentSnapshot.runtime.cwd, boxEmpty).catch(
              () => undefined
            )
            if (inputHandlerRef.current.currentInputQueue() !== pending) return
            if (paths) {
              await attachPaths(paths, work)
              if (inputHandlerRef.current.currentInputQueue() !== pending) return
            } else {
              inputHandlerRef.current.handleInput(next.text, {} as Key)
            }
          } else {
            inputHandlerRef.current.handleInput(next.text, next.kind === 'key' ? next.key : ({} as Key))
          }
          pending.panelId = controller.getSnapshot().panel?.id
          await new Promise<void>((resolve) => {
            inputCommitRef.current.resolve = resolve
            setInputRevision(++inputCommitRef.current.revision)
          })
        }
        if (pendingInputRef.current === pending) pendingInputRef.current = undefined
      })()
    },
    { isActive: updatePromptVersion === undefined }
  )

  if (updatePromptVersion) {
    return (
      <ThemeProvider settings={snapshot.settings}>
        <UpdatePrompt
          version={updatePromptVersion}
          width={width}
          height={height}
          onUpdate={onRequestUpdate}
          onExit={handleExit}
          onLater={dismissUpdatePrompt}
          onDisable={async () => {
            const disabled = (await controller.setSettings?.({ updatePrompts: false })) ?? false
            if (disabled) {
              dismissUpdatePrompt()
            }
            return disabled
          }}
        />
      </ThemeProvider>
    )
  }

  return (
    <ChatView
      {...viewProps}
      {...(entranceFade !== undefined ? { entranceFade } : {})}
      {...(restartedIntroAt.current !== undefined || introStartedAt !== undefined
        ? { introStartedAt: restartedIntroAt.current ?? introStartedAt }
        : {})}
      snapshot={viewProps.snapshot}
      onActionElement={registerFooterElement}
      {...(hoveredAction !== undefined ? { hoveredAction } : {})}
      {...(installableUpdate ? { availableUpdate: installableUpdate } : {})}
      {...(hoveredMetadata ? { hoveredMetadata } : {})}
      {...(controller.voice ? { voice: controller.voice } : {})}
      onTranscriptElement={transcript.setViewport}
      onTranscriptMeasure={transcript.measured}
      onDeckElement={transcript.setDeck}
      onMetadataElement={registerMetadataElement}
      onPanelElement={registerPanelElement}
      onDockElement={registerDockElement}
      onPanelRowElement={registerPanelRowElement}
      onPanelControlElement={registerPanelControlElement}
      onPanelFilterElement={registerPanelFilterElement}
      onPanelSearchElement={registerPanelSearchElement}
      onPanelSliderElement={registerPanelSliderElement}
      onSuggestionElement={registerSuggestionElement}
      {...(pressedMetadata ? { pressedMetadata } : {})}
      {...(pressedPanelFilter ? { pressedPanelFilter } : {})}
      {...(pressedPanelRow !== undefined ? { pressedPanelRow } : {})}
      {...(pressedPanelControl ? { pressedPanelControl } : {})}
      {...(hoveredPanelControl ? { hoveredPanelControl } : {})}
      {...(pressedSuggestion !== undefined ? { pressedSuggestion } : {})}
      {...(hoveredPanelRow !== undefined ? { hoveredPanelRow } : {})}
      {...(hoveredPanelFilter ? { hoveredPanelFilter } : {})}
      {...(hoveredSuggestion !== undefined ? { hoveredSuggestion } : {})}
      {...(pressedQueuedPrompt ? { pressedQueuedPrompt } : {})}
      {...(focusedQueuedPrompt ? { focusedQueuedPrompt } : {})}
      {...(editingQueuedPromptId ? { editingQueuedPromptId } : {})}
      {...(frog ? { frog, onFrogComplete: finishFrog } : {})}
      {...(frogBrandAnimationId !== undefined ? { frogBrandAnimationId } : {})}
      selection={screenSelection}
      {...(clipboardNotice ? { clipboardNotice } : {})}
      onQueuedPromptElement={registerQueuedPromptElement}
      attachmentRemoval={{ ...viewProps.attachmentRemoval, onElement: registerAttachmentElement }}
      onBackgroundTaskElement={registerBackgroundTaskElement}
      onDevJobsElement={registerDevJobsElement}
      devPanelClicks={devPanelClicks}
      panelKeyboard={panelKeyboard}
      onPanelBlur={() => setPanelKeyboard(false)}
      onStatusElement={registerStatusElement}
      onFrogElement={registerFrogElement}
      onJumpToBottomElement={registerJumpToBottomElement}
      hoveredJumpToBottom={hoveredJumpToBottom}
      onToolGroupElement={registerToolGroupElement}
    />
  )
}

type StatusFocus =
  { readonly kind: 'background'; readonly id: string } | { readonly kind: 'dev'; readonly job: DevJobTarget }

function statusTargets(snapshot: Pick<ChatSnapshot, 'tasks' | 'devJobs'>): StatusFocus[] {
  return [
    ...listedBackgroundTasks(snapshot).map(({ id }): StatusFocus => ({ kind: 'background', id })),
    ...stackedDevJobs(snapshot.devJobs ?? []).map(({ command, job }): StatusFocus => ({
      kind: 'dev',
      job: { command, id: job.id },
    })),
  ]
}

function sameStatus(left: StatusFocus, right: StatusFocus): boolean {
  if (left.kind === 'background') return right.kind === 'background' && left.id === right.id
  return right.kind === 'dev' && left.job.command === right.job.command && left.job.id === right.job.id
}

function openStatus(controller: ChatControllerApi, focus: StatusFocus): void {
  if (focus.kind === 'background') controller.openTask(focus.id)
  else controller.openDevCommand?.(focus.job.command, { job: focus.job.id })
}

function useElementMap<K>(): [Map<K, DOMElement>, (key: K, element: DOMElement | null) => void] {
  const elements = useRef(new Map<K, DOMElement>()).current
  const register = useCallback(
    (key: K, element: DOMElement | null): void => {
      registerElement(elements, key, element)
    },
    [elements]
  )
  return [elements, register]
}

function configurationScrollBounds(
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

function parseQueuedPromptTarget(target: QueuedPromptTarget): { id: string; action: QueuedPromptAction } | undefined {
  const separator = target.lastIndexOf(':')
  const id = target.slice(0, separator)
  const action = target.slice(separator + 1)
  if (!id || (action !== 'edit' && action !== 'steer' && action !== 'delete' && action !== 'up' && action !== 'down')) {
    return undefined
  }
  return { id, action }
}

/** The change a key makes to a single-line panel query, or `undefined` when the key does not edit it. */
function queryEdit(character: string, key: Key, newline = ''): ((query: string) => string) | undefined {
  if (key.backspace || key.delete || character === '\u007f') {
    return (query) => graphemes(query).slice(0, -1).join('')
  }
  if (key.ctrl && character === 'u') return (): string => ''
  if (key.ctrl || key.meta || key.super || !character) return undefined
  const clean = sanitizeTerminalText(character).replaceAll('\n', newline)
  return clean ? (query): string => query + clean : undefined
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

/** The snapshot with the unsaved digits of a number setting shown in its row. */
function withSettingDraft(snapshot: ChatSnapshot, draft: { key: string; text: string }): ChatSnapshot {
  if (snapshot.panel?.kind !== 'settings') return snapshot
  return {
    ...snapshot,
    panel: {
      ...snapshot.panel,
      rows: snapshot.panel.rows.map((row) =>
        row.value === draft.key && row.control?.kind === 'number'
          ? { ...row, control: { ...row.control, value: draft.text, editing: true } }
          : row
      ),
    },
  }
}

function panelSlider(panel: ChatPanel | undefined): ChatPanelSlider | undefined {
  if (panel?.kind === 'effort' || panel?.kind === 'permissions') return panel.slider
  if (panel?.kind === 'voice') {
    const control = panel.rows.find((row) => row.value === 'voice:enabled')?.control
    return control?.kind === 'segmented'
      ? { label: 'Voice', options: control.options.map(({ value: id, ...option }) => ({ id, ...option })) }
      : undefined
  }
  return undefined
}

function activeSliderOption(panel: ChatPanel | undefined): string | undefined {
  return panelSlider(panel)?.options.find((option) => option.active)?.id
}
