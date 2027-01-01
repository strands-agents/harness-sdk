import type { Message } from '@strands-agents/sdk'
import type { ComponentType } from 'react'
import type {
  ChatBackend,
  ChatBuiltinToolsRuntime,
  ChatConfigurationBaseline,
  ChatConfigurationDiffs,
  ChatConfigurationLanguage,
  ChatConfigurationSource,
  ChatContextUsage,
  ChatConversations,
  ChatEffortOption,
  ChatInput,
  ChatInputWithAttachments,
  ChatPermissionMode,
  ChatPermissionPreset,
  ChatPermissionRequest,
  ChatTask,
  ChatToolInfo,
  ChatTurn,
} from '../../agent/types.js'

import type { BackgroundAgentActivity } from '../../agent/background.js'
import type { WorkspaceAction } from '../../agent/configuration.js'
import type { LoadedMcp } from '../../agent/mcp.js'
import type { PeerMessage } from '../../agent/messaging.js'
import type { ChatSkillsRuntime } from '../../agent/skills.js'
import type { VoiceSessionSnapshot } from '../../agent/voice.js'
import type { ChatSettings, SettingsCategory } from '../../config/settings.js'
import type { ProfileEffort } from '../../config/store.js'
import type { ContextWindowSetting } from '../../model/context-window.js'
import type { AgentProjectOutput } from '../../project/export.js'
import type { ImportedAgentProject } from '../../project/import.js'
import type { LoadedSources } from '../../project/watch.js'
import type { ChatSessionRuntime, ResumeSession } from '../../session/sessions.js'
import type { LocalCommandSpec } from './commands.js'
import type { CommandAssistance, CommandToken } from './commands.js'
import type { StreamPresentationOptions } from './stream-presentation.js'

export {
  CONTEXT_OFFLOAD_THRESHOLD_OPTIONS,
  DEFAULT_CHAT_SETTINGS,
  FROG_THEME_LABELS,
  FROG_THEMES,
  THEME_COLOR_KEYS,
  type ChatSettings,
  type ContextOffloadThreshold,
  type FrogTheme,
  type ResolvedColorMode,
  type SettingsCategory,
  type ThemeColors,
  type ThemeSettings,
} from '../../config/settings.js'

export interface ChatNotice {
  id: string
  afterTurnId?: string
  taskId?: string
  text: string
  /** Shown after the text as a terminal hyperlink. */
  url?: string
  status: 'running' | 'success' | 'error' | 'delivered'
}

export interface DevChatNotice {
  update(status: ChatNotice['status'], text: string): void
}

export interface FailedTurn {
  readonly prompt: string
  readonly error: string
}

export interface FailedTurnRecord {
  readonly saved: readonly FailedTurn[]
  save(turns: readonly FailedTurn[]): Promise<void>
}

export interface DevChatCommandContext {
  report(status: ChatNotice['status'], text: string): DevChatNotice
  /** Opens another dev command's panel, so a tool can put a question on screen. */
  openPanel(name: string): boolean
  /** Opens a file in the developer's editor, as /config opens the agent project. */
  openFile?(path: string): Promise<void>
  /** Changes settings as the settings panel does, for a tool the developer asked to change one. False when it failed. */
  setSettings?(update: Partial<ChatSettings>): Promise<boolean>
}

/** A turn that just ended, as a dev command hears of it. */
export interface DevChatTurnEnd {
  /** What the developer sent, as the chat shows it. */
  readonly prompt: string
}

export interface DevChatPanelProps {
  readonly width: number
  readonly height: number
  readonly close: () => void
  /** False while the chat input holds the keyboard, so a sticky panel stays visible but idle. */
  readonly active?: boolean
  /** Hands the keyboard to the chat input without closing this panel. */
  readonly blur?: () => void
}

export type DevChatPanelView = ComponentType<DevChatPanelProps>

export interface DevChatJob {
  readonly id: string
  readonly label: string
  readonly done?: number
  readonly total?: number
  /** Nothing is running for this job: it waits on the developer, as a finished run waits for its review. */
  readonly waiting?: boolean
}

export interface DevChatJobs {
  subscribe(listener: () => void): () => void
  snapshot(): readonly DevChatJob[]
}

export interface DevChatJobGroup {
  readonly command: string
  readonly jobs: readonly DevChatJob[]
  /** The tools whose background runs this line stands for right now, so they are not listed a second time. */
  readonly covers?: readonly string[]
}

export interface DevJobTarget {
  readonly command: string
  readonly id: string
}

export interface DevPanelOpening {
  readonly restore?: boolean
  readonly job?: string
}

/** Activates a skill and sends the workflow with the developer's request, instead of opening a panel. */
export interface DevChatSkillRun {
  readonly skill: string
  readonly workflow: string
  /** Why the skill cannot load, shown when activation finds no such skill. */
  readonly unavailable: string
  /** The request that a click on one of this command's jobs sends. */
  readonly job?: (id: string) => string
}

export interface DevChatCommand {
  spec: LocalCommandSpec
  open?(context: DevChatCommandContext): DevChatPanelView
  skill?: DevChatSkillRun
  /** Not typed or listed as a slash command; a tool opens its panel. */
  hidden?: boolean
  /** Opening one of its jobs from the status line asks this first; true means it showed the job itself. */
  openJob?(context: DevChatCommandContext, job: string): boolean
  /** The agent tools whose background runs this command's jobs line already shows, so they are not listed twice. */
  backgroundTools?: readonly string[]
  /** Keeps the panel open when the developer clicks away, for a panel something is waiting on. */
  sticky?: boolean
  /** Renders beside the transcript in the wide dock, when it holds lines to read right now. */
  dock?(): boolean
  /** A chat message is sent instead of an answer; says whether it let go of a question a turn was waiting on. */
  dropPending?(): boolean
  /**
   * What the panel shows that a chat message may be about, said for the agent. It goes to the agent with a message
   * sent while the panel is open, and the chat shows the message alone.
   */
  screenContext?(): string | undefined
  /** The rows this panel's content needs right now at `width` columns inside its frame, to shrink the frame to it. */
  contentRows?(width: number): number | undefined
  attach?(context: DevChatCommandContext): void
  /** A turn that the developer started ended with a reply. Not called for a failed or cancelled one. */
  turnEnded?(context: DevChatCommandContext, turn: DevChatTurnEnd): void
  /** The developer left this command's panel or cancelled the turn, so anything it waits on is a no. */
  abandon?(context: DevChatCommandContext): void
  jobs?: DevChatJobs
}

export interface ChatPanelRow {
  label: string
  description: string
  /** What a search looks in, instead of all the text of the row. */
  searchText?: string
  columns?: readonly string[]
  value?: string
  section?: string
  bold?: boolean
  current?: boolean
  filter?: string
  tone?: 'normal' | 'success' | 'warning' | 'danger'
  control?:
    | {
        kind: 'toggle'
        checked: boolean
      }
    | {
        kind: 'segmented'
        /** Draws the options as the stops of a slider. */
        slider?: boolean
        options: readonly {
          label: string
          value: string
          active?: boolean
        }[]
      }
    | {
        /** A field for a whole number: `value` holds its digits, and `editing` marks an unsaved draft. */
        kind: 'number'
        value: string
        max: number
        editing?: boolean
      }
  badge?: {
    text: string
    tone: 'normal' | 'success' | 'warning' | 'danger'
  }
}

export interface ChatPanelFilter {
  id: string
  label: string
}

export interface ChatPanelSlider {
  label: string
  options: readonly ChatEffortOption[]
  disabled?: boolean
}

export interface ChatPanelBase {
  title: string
  rows: readonly ChatPanelRow[]
  searchable?: boolean
  filters?: readonly ChatPanelFilter[]
  body?: string
  /** What the panel lists is still being discovered. */
  loading?: boolean
}

export type NewChatPanel =
  | (ChatPanelBase & {
      kind: 'context' | 'skills' | 'tools' | 'voice' | 'help'
    })
  | (ChatPanelBase & {
      /**
       * What voice needs before it can start, in place of its settings. The body says it in one sentence. The row is
       * drawn as a button, except the one that checks again.
       */
      kind: 'voice-setup'
      detail?: string
      /** What the button runs. */
      command?: string
      note?: { text: string; tone: 'muted' | 'danger' }
    })
  | (ChatPanelBase & {
      kind: 'error'
      fixDirectory?: string
      modelSetup?: boolean
      copyable?: boolean
    })
  | (ChatPanelBase & {
      kind: 'agents'
      renameInput?: { id: string; defaultName: string }
    })
  | (ChatPanelBase & {
      kind: 'mcp'
      /** Names of the servers whose failed connection can be retried. */
      retryable?: readonly string[]
    })
  | (ChatPanelBase & {
      kind: 'export'
      nameInput?: { language: ChatConfigurationLanguage; defaultName: string }
    })
  | (ChatPanelBase & {
      kind: 'sessions'
    })
  | (ChatPanelBase & {
      kind: 'models'
      /** Opens on the models of this provider filter instead of the providers. */
      focusModels?: string
      awsProfile?: {
        value: string
        options: readonly { value: string; label: string }[]
        open?: boolean
      }
    })
  | (ChatPanelBase & {
      kind: 'effort'
      slider: ChatPanelSlider
      /** Whether Ultrafast is on; absent when the model does not have it. */
      ultrafast?: boolean
      refreshModelNotice?: () => void
    })
  | (ChatPanelBase & {
      kind: 'tasks'
    })
  | (ChatPanelBase & {
      kind: 'permissions'
      slider: ChatPanelSlider
    })
  | (ChatPanelBase & {
      kind: 'permission'
      request: ChatPermissionRequest
      /** The forever choice whose scopes are listed; absent on the main choices. */
      stage?: 'allow-always' | 'deny-always'
      /** The row selected when the panel opens. */
      selected?: number
    })
  | (ChatPanelBase & {
      /** A `question` has the question of `/qq` as its title and the answer as its body. */
      kind: 'detail' | 'help-detail' | 'question'
      answer?: 'pending' | 'complete' | 'failed'
      followTail?: boolean
      activity?: BackgroundAgentActivity
      wrapWords?: boolean
    })
  | (ChatPanelBase & {
      kind: 'settings'
      settingsCategory?: SettingsCategory
    })
  | (ChatPanelBase & {
      kind: 'config'
      configuration: ChatConfigurationSource
      language: ChatConfigurationLanguage
    })
  | (ChatPanelBase &
      Pick<DevChatCommand, 'sticky' | 'dock' | 'dropPending' | 'contentRows'> & {
        kind: 'dev'
        command: string
        view: DevChatPanelView
        close: () => void
      })

export type ChatPanel = NewChatPanel & { id: string }
export type ChatModelPanel = Extract<ChatPanel, { kind: 'models' }>
export type ChatEffortPanel = Extract<ChatPanel, { kind: 'effort' }>
export type ChatSessionsPanel = Extract<ChatPanel, { kind: 'sessions' }>
export type ChatTasksPanel = Extract<ChatPanel, { kind: 'tasks' }>
export type ChatPermissionsPanel = Extract<ChatPanel, { kind: 'permissions' }>
export type ChatPermissionPanel = Extract<ChatPanel, { kind: 'permission' }>
export type ChatDetailPanel = Extract<ChatPanel, { kind: 'detail' | 'help-detail' | 'question' }>
export type ChatDevPanel = Extract<ChatPanel, { kind: 'dev' }>

export interface ChatRuntimeInfo {
  agent: string
  version: string
  backendId: string
  protocol: ChatBackend['protocol']
  model: string
  effort?: string
  ultrafast?: boolean
  session: string
  sessionName?: string
  cwd: string
  tools: readonly ChatToolInfo[]
  configuration?: readonly { label: string; value: string }[]
  devWorkspace?: { root: string; entrypoint: string; boundEntrypoint: string; origin: string }
  sourceWatching?: boolean
  reloadStatus?: string
}

export interface ChatVoiceStore {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => VoiceSessionSnapshot
}

/** Progress of the MCP servers connecting in the background after launch. */
export interface ChatMcpStartup {
  total: number
  connected: number
  failed: number
  /** All connections finished; shown only while failures remain unseen. */
  settled: boolean
}

export interface ChatSnapshot {
  conversationId?: string
  parentAgent?: { id: string; name: string }
  completedTurns: readonly ChatTurn[]
  activeTurn?: ChatTurn
  pendingSteering: readonly string[]
  queuedPrompts: readonly {
    id: string
    /** What the user wrote, with its file markers; see `readableText`. */
    prompt: string
    /** The names of the skills that it will run. */
    skills?: readonly string[]
    source?: 'peer'
    from?: string
  }[]
  /** The queue waits for the user, because the credentials failed. */
  queueHeld?: boolean
  notices: readonly ChatNotice[]
  tasks: readonly ChatTask[]
  context: ChatContextUsage
  status: 'idle' | 'running' | 'interrupting' | 'closed'
  /** What the status line calls the plain work of the running turn. */
  workingWord?: string
  /** Present only while MCP servers are still connecting. */
  mcpStartup?: ChatMcpStartup
  /** A change that what the user sends waits for. */
  composerStatus?: string
  /** Whether `composerStatus` is about the first agent, so that the message box shows it and takes no text yet. */
  starting?: boolean
  /** Messages that were not sent because the change they waited for failed. */
  unsent?: readonly QueuedMessage[]
  panel?: ChatPanel
  configuration?: ChatConfigurationSource
  configurationDiffs?: ChatConfigurationDiffs
  runtime: ChatRuntimeInfo
  permissionMode?: ChatPermissionMode
  permissionPreset?: ChatPermissionPreset
  settings: ChatSettings
  voice?: VoiceSessionSnapshot
  devJobs?: readonly DevChatJobGroup[]
  exitCode?: number
}

/** A message of the user that waits to be sent. Its id stays the same when another chat takes it over. */
export interface QueuedMessage {
  id: string
  input: ChatInputWithAttachments
}

export interface ChatContextWindowControl {
  /** The saved limit and the model's window, or why this agent has none to change. */
  read(): ContextWindowSetting | { unavailable: string }
  /** Applies the limit at once and refreshes every open chat, then saves it. */
  save(limit: number | null): Promise<void>
}

export interface ChatControllerOptions {
  project?: ImportedAgentProject
  copyText?: (text: string) => Promise<boolean>
  openUrl?: (url: string) => void
  runtime?: Partial<ChatRuntimeInfo>
  settings?: Partial<ChatSettings>
  streamPresentation?: StreamPresentationOptions
  sessions?: ChatSessionRuntime
  skills?: ChatSkillsRuntime
  skillNames?: readonly string[]
  skillsWithoutCommands?: readonly string[]
  mcp?: Omit<LoadedMcp, 'clients'>
  initialMessages?: readonly Message[]
  initialTurns?: readonly ChatTurn[]
  initialPeerMessages?: readonly PeerMessage[]
  devStateNotice?: string
  failedTurns?: FailedTurnRecord
  initialConfigurationBaseline?: ChatConfigurationBaseline
  setSettings?: (settings: Partial<ChatSettings>) => Promise<void>
  contextWindow?: ChatContextWindowControl
  requestSetup?: () => void
  workspaceAction?: (action: WorkspaceAction) => void
  devCommands?: readonly DevChatCommand[]
  awsProfile?: {
    get(): Omit<NonNullable<ChatModelPanel['awsProfile']>, 'open'>
    select(profile: string): void
  }
  credentials?: {
    /** Whether the AWS keys come from the shell that started the CLI, so that nothing outside can renew them. */
    awsFromShell(): boolean
    /** Reloads the agent if the environment files changed. Returns whether it does. */
    reloadChanged(): boolean
  }
  builtinTools?: ChatBuiltinToolsRuntime
  exportAgentProject?: (
    language: ChatConfigurationLanguage,
    destination?: string,
    output?: AgentProjectOutput
  ) => Promise<string | undefined>
  configurationSource?: () => ChatConfigurationSource
  /** Reload this session from an exported project directory, keeping the conversation. */
  useExportedProject?: (path: string) => void
  saveAgentOptions?: (change: { model?: string; effort?: ProfileEffort }) => Promise<unknown>
  peerEndpointId?: string
  /** Names the plain work of a turn that starts; a random word by default. */
  nextWorkingWord?: () => string
}

export interface ChatErrorOptions {
  fixDirectory?: string
}

export interface ChatControllerApi {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => ChatSnapshot
  readonly voice?: ChatVoiceStore
  readonly busy: boolean
  readonly hardExitCode: number | undefined
  readonly resumeSession?: ResumeSession | undefined
  captureConversations?(): Promise<ChatConversations>
  pauseVoiceInput?(setupChanged?: boolean): () => void
  /** Takes over the notices and the voice session of the chat that this one replaces. */
  adopt?(previous: ChatControllerApi): void
  showError?(title: string, message: string, options?: ChatErrorOptions): void
  notify?(status: ChatNotice['status'], text: string): void
  markReloaded?(paths: readonly string[]): void
  clearReloadStatus?(): void
  /** Collects the edits of the agent's files until `allowReload`, because a reload cannot start now. */
  holdReload?(): void
  /** Reloads now, or as soon as nothing runs, if files changed after the agent read them. */
  allowReload?(loaded: LoadedSources): void
  /** The screen registers how it opens a file in an editor; the returned function removes it. */
  attachFileOpener?(open: (path: string) => Promise<void>): () => void
  /** The screen registers how a command gets the terminal; the returned function removes it. */
  attachCommandRunner?(run: (command: readonly string[]) => Promise<void>): () => void
  setSettings?(settings: Partial<ChatSettings>): Promise<boolean>
  toggleVoiceMute?(): boolean
  /** What Enter runs in the text: the shell or a command at its start, or skills anywhere. The message box colors these. */
  commandTokens(input: string): readonly CommandToken[]
  /** With a cursor, it also completes a skill inside the message. */
  commandAssistance?(input: string, cursor?: number): CommandAssistance | undefined
  start(firstRequest?: string): Promise<void>
  submit(input: ChatInput): Promise<ChatTurn | undefined>
  enqueuePeerMessage?(message: PeerMessage): boolean
  steer(input: string): Promise<ChatTurn | undefined>
  steerQueued(id?: string): boolean
  /** Sends the messages of a queue that is held. */
  sendHeld?(): void
  /** Sends messages in order that were written while this chat was not ready, up to the one that is still edited. */
  queueMessages(messages: readonly QueuedMessage[], editedId?: string): void
  /** Returns the `unsent` messages and those that wait, and forgets them. */
  takeUnsent?(): readonly QueuedMessage[]
  /** The same for the conversations that are not on screen. */
  takeHiddenUnsent?(): readonly QueuedMessage[]
  /** Keeps a waiting message from being sent until the user has finished its edit, which the next call tells. */
  editQueuedPrompt?(id: string | undefined): void
  updateQueuedPrompt(id: string, input: ChatInput): boolean
  removeQueuedPrompt(id: string): boolean
  moveQueuedPrompt(id: string, direction: -1 | 1): boolean
  cancel(): boolean
  /**
   * Cancels the turn, and returns the message the user sent when nothing of its response has appeared. When no turn runs,
   * returns the newest message that waits.
   */
  cancelAndRecall(): ChatInputWithAttachments | undefined
  close(exitCode?: number): void
  dispose(): Promise<void>
  dismissPanel(): boolean
  activatePanelRow(row: ChatPanelRow): Promise<boolean>
  openTask(taskId: string): boolean
  returnToParent?(): boolean
  openSkillDetail(name: string): boolean
  openMcpDetail(name: string): boolean
  retryMcpServer(name: string): Promise<boolean>
  openModelPanel(focusModels?: string): Promise<void>
  openContextPanel(): void
  openDevCommand?(name: string, opening?: DevPanelOpening): boolean
}
