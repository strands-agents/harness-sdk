import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers'
import {
  effortSlider,
  permissionChoosesScope,
  permissionRequestRows,
  type PermissionStage,
  formatPermissionPanelBody,
  formatTaskActivity,
  modelFilters,
  taskDetailRows,
  taskDetailTitle,
  settingsCategoryFilters,
  settingsRows,
  contextWindowRow,
  taskRows,
  sanitizeRows,
  makePanel,
  modelRows,
  sessionFilters,
  sessionRows,
  skillRows,
  skillDetailRows,
  permissionPreset,
  permissionSettingsRows,
  permissionSettingsSlider,
  builtinToolRows,
  mcpRows,
  mcpOptions,
  CONTEXT_WINDOW_SETTING,
  SETTINGS_SETUP_ACTION,
  AWS_PROFILE_TOGGLE,
  AWS_PROFILE_VALUE,
  awsProfileValue,
  EFFORT_VALUE,
  SPEED_STANDARD,
  SPEED_ULTRAFAST,
} from './panel-state.js'
import {
  commandAssistance as resolveCommandAssistance,
  isCommand,
  LOCAL_COMMAND_NAMES,
  parseCommandInvocation,
  skillTokens,
  unquote,
  type CommandAssistance,
  type CommandToken,
  type LocalCommandSpec,
} from './commands.js'
import { helpRows } from './help.js'
import {
  DEFAULT_CHAT_SETTINGS,
  DEFAULT_SETTINGS_CATEGORY,
  SETTINGS_CATEGORIES,
  appearanceValues,
  parseAppearanceUpdate,
  parseSettingUpdate,
  type SettingsCategory,
} from '../../config/settings.js'
import type { ProfileEffort } from '../../config/store.js'
import { agentLaunchCommand } from '../../project/import.js'
import { exportDirectoryName, type AgentProjectOutput } from '../../project/export.js'
import {
  type ChatSessionRuntime,
  type SessionTarget,
  sessionResumeCommand,
  type ResumeSession,
} from '../../session/sessions.js'
import type { ChatSkillsRuntime, SkillActivation, SkillInfo } from '../../agent/skills.js'
import type { McpServerInfo } from '../../agent/mcp.js'
import { quickQuestionPrompt } from '../../agent/quick-question.js'
import { mcpFailure } from '../mcp-diagnostics.js'
import { InputKeptError, peerBatchSize, type PeerMessage, type SteeringInput } from '../../agent/messaging.js'
import { contextWindowStopLimit } from '../../model/context-window.js'
import { formatContextWindow, modelDisplayName } from '../../model/metadata.js'
import { modelControlErrorMessage, profileEffort } from '../../model/selection.js'
import { isExpiredModelCredential, isRejectedApiKey, isModelCredentialFailure } from '../../model/credential-failure.js'
import { presentChatStream, type RunInOrder, type StreamPresentationOptions } from './stream-presentation.js'
import { SCREEN_CONTEXT_CLOSE, SCREEN_CONTEXT_OPEN, skillActivation } from '../../session/desktop-profile.js'
import { readableText, skillCompletions } from '../../terminal/composer.js'
import { errorMessage, oneLine, sanitizeTerminalText } from '../../terminal/text.js'
import { canUseNativePicker, chooseDirectory } from '../../terminal/directory-picker.js'
import { copyTerminalText } from '../../terminal/terminal.js'
import { openExternalUrl } from '../../terminal/open-url.js'
import { expandHome, strandsUserPath } from '../../paths.js'
import { addedFiles, attachmentContent } from './attachments.js'
import { configurationDiffs, sanitizeConfigurationSource } from '../../config/source.js'
import {
  cloneRuntime,
  cloneTask,
  isConfigurationTool,
  isUnresolvedBackgroundTask,
  readTaskValue,
  readyBackgroundGeneration,
} from './state.js'
import { TurnProjector, projectFailedTurns, projectMessages } from './projector.js'
import {
  type ChatBackend,
  type ChatInput,
  type ChatContextWindow,
  type ChatInputWithAttachments,
  type ChatContextUsage,
  type ChatConversation,
  type ChatConfigurationBaseline,
  type ChatConfigurationDiffs,
  type ChatConfigurationLanguage,
  type ChatConfigurationSource,
  type ChatEvent,
  type ChatPermissionMode,
  type ChatPermissionRequest,
  type ChatRunResult,
  type ChatTask,
  type ChatTurn,
  type ChatPermissionPreset,
} from '../../agent/types.js'
import {
  type ChatControllerApi,
  type ChatControllerOptions,
  type ChatDetailPanel,
  type ChatNotice,
  type ChatErrorOptions,
  type ChatPanel,
  type ChatPanelRow,
  type ChatMcpStartup,
  type ChatRuntimeInfo,
  type ChatSettings,
  type ChatSnapshot,
  type DevChatCommand,
  type DevChatCommandContext,
  type DevChatJobGroup,
  type DevChatNotice,
  type DevPanelOpening,
  type FailedTurn,
  type FailedTurnRecord,
  type NewChatPanel,
  type QueuedMessage,
} from './types.js'

/** What the line above the message box calls plain work, one word for each turn. Add words here. */
export const WORKING_WORDS: readonly string[] = [
  'Working',
  'Thinking',
  'Pondering',
  'Ruminating',
  'Spinning',
  'Cooking',
  'Zooming',
  'Processing',
  'Crunching',
  'Harnessing',
  'Whizzing',
  'Grinding',
  'Brewing',
  'Tinkering',
  'Weaving',
  'Hopping',
]

let lastWord: string | undefined

/** A random word, never the last one, whichever chat showed that. */
export function nextWorkingWord(): string {
  const words = WORKING_WORDS.filter((word) => word !== lastWord)
  lastWord = words[Math.floor(Math.random() * words.length)]!
  return lastWord
}

export * from './types.js'

export const EXIT_WORDS = new Set(['exit', 'quit', '/exit'])
const LIVE_LOCAL_COMMAND_NAMES = new Set([
  'help',
  'docs',
  'settings',
  'context',
  'model',
  'config',
  'permissions',
  'qq',
])
const MAX_PENDING_PEER_MESSAGES = 32
const MAX_PEER_DELIVERY_ATTEMPTS = 3
const PEER_RETRY_HINT = 'The agent messages stay queued. They are sent again after your next message.'
const TOOL_OUTPUT_EMIT_INTERVAL_MS = 32
const RESPONSE_DELAY_NOTICE_MS = 30_000
const STOPPED_GUIDANCE = 'Save the source of the agent to reload it, or use /clear to start over.'
const HARNESS_DOCS_URL = 'https://strandsagents.com/docs/user-guide/harness/'

const EXPORT_PYTHON = 'export:python'
const EXPORT_TYPESCRIPT = 'export:typescript'
const EXPORT_NAME_PREFIX = 'export:name:'
const EXPORT_SAVE_DEFAULT_PREFIX = 'export:save-default:'
const EXPORT_SAVE_CUSTOM_PREFIX = 'export:save-custom:'

type SessionList = Awaited<ReturnType<ChatSessionRuntime['list']>>

/** A panel that is covered comes back without the profile list open, so the next Enter cannot choose from it. */
function closedProfileList(panel: ChatPanel): ChatPanel {
  return panel.kind === 'models' && panel.awsProfile?.open
    ? { ...panel, awsProfile: { ...panel.awsProfile, open: false } }
    : panel
}

// Bedrock errors carry no status code: "Too many tokens, please wait …" and "User … is not authorized to perform …".
const ULTRAFAST_REJECTION =
  /service.?tier|ultrafast|\b(?:403|429)\b|rate limit|too many (?:requests|tokens, please wait)|not authorized/i
const NOT_ULTRAFAST_REJECTION = /quota|credentials?|security token|marketplace/i
const ULTRAFAST_REJECTED_GUIDANCE =
  'This request asked for Ultrafast, which can need access on your account and can have its own rate limits. ' +
  'It was not sent again at the standard speed. Turn Ultrafast off in /effort to go on without it, then resend your message.'

type TurnFailure = 'credentials' | 'modelSetup' | 'shellCredentials' | 'apiKey' | 'other'

const TURN_FAILURE_GUIDANCE: Record<Exclude<TurnFailure, 'other'>, string> = {
  credentials: 'Refresh your credentials in another terminal',
  modelSetup: 'Press Ctrl+S to choose a model provider',
  shellCredentials:
    'Your AWS credentials come from the shell that started Strands, so they cannot be refreshed. ' +
    'Choose an AWS profile in /model',
  apiKey: 'Set a working API key in /setup or in your --env-file',
}

/** Goes out again instead of the message of a failed turn whose finished work the agent keeps. */
const CONTINUE: ChatInputWithAttachments = { text: 'Continue', attachments: [] }

interface PendingUserSubmission {
  kind: 'user'
  id: string
  input: ChatInputWithAttachments
  resolve: (turn: ChatTurn | undefined) => void
  /** Goes before the messages that wait for their turn. */
  steered?: boolean
}

interface PendingPeerSubmission {
  kind: 'peer'
  id: string
  message: PeerMessage
  /** Failed deliveries. One outage counts once, because a failure right after another is not counted. */
  failures: number
}

interface TurnOrigin {
  source?: ChatTurn['source']
  peers?: readonly PendingPeerSubmission[]
  behind?: PendingPeerSubmission | undefined
  sent?: ChatInputWithAttachments
  skills?: readonly string[]
  /** The turn of another caller: a failure leaves what it received in the history. */
  followed?: boolean
}

type PendingSubmission = PendingUserSubmission | PendingPeerSubmission
type PendingSteering = { input: SteeringInput }
type SteeringDrain = { projector: TurnProjector; pending?: Promise<void> }

interface TurnExecution {
  phase: 'running' | 'interrupting'
  mode: 'model' | 'shell'
  projector: TurnProjector
  presentationAbort: AbortController
  sent?: ChatInputWithAttachments
  /** Another message cut the turn off, so its own input goes out again if the agent did not take it. */
  steered?: boolean
  /** The peer messages given to the model in this turn. */
  peers: PendingPeerSubmission[]
  /** The older message that they went ahead of. */
  behind?: PendingPeerSubmission | undefined
  workingWord?: string
  runInOrder?: RunInOrder
}

/** These count for all chats, so that a notice or a waiting message keeps its id in the chat that takes it over. */
let nextNotice = 1
let nextSubmission = 1

export class ChatController implements ChatControllerApi {
  readonly peerEndpointId: string | undefined
  private readonly _listeners = new Set<() => void>()
  private _completedTurns: ChatTurn[] = []
  private _failedTurns: readonly FailedTurn[]
  private readonly _failedTurnRecord: FailedTurnRecord | undefined
  private readonly _panelStack: ChatPanel[] = []
  private readonly _skillDetails = new Map<string, SkillInfo>()
  private readonly _sessions: ChatSessionRuntime | undefined
  private readonly _nextWorkingWord: () => string

  private _sessionCache: SessionList | undefined
  private _sessionRefresh: Promise<SessionList> | undefined
  private _sessionGeneration = 0
  private _sessionNaming: AbortController | undefined
  /** The question of `/qq` that waits for its answer, and the panel that shows it. */
  private _quickQuestion: { panel: string; request: AbortController } | undefined
  private _sessionRename: Promise<unknown> = Promise.resolve()
  private readonly _skills: ChatSkillsRuntime | undefined
  private _skillRefresh: Promise<readonly SkillInfo[]> | undefined
  private readonly _skillNames = new Set<string>()
  private _skillsListed = false
  private readonly _skillsWithoutCommands: ReadonlySet<string>
  private readonly _mcp: ChatControllerOptions['mcp']
  private readonly _mcpDetails = new Map<string, McpServerInfo>()
  private _mcpStartup: ChatMcpStartup | undefined
  private _stopWatchingMcpStartup: (() => void) | undefined
  /** Replaced when a setting changes, never mutated, because every snapshot shares it. */
  private _settings: ChatSettings
  private readonly _streamPresentation: StreamPresentationOptions | undefined
  private readonly _setSettings: ((settings: Partial<ChatSettings>) => Promise<void>) | undefined
  private readonly _requestSetup: ChatControllerOptions['requestSetup']
  private readonly _workspaceAction: ChatControllerOptions['workspaceAction']
  private readonly _devCommands: readonly DevChatCommand[]
  private _fileOpener: ((path: string) => Promise<void>) | undefined
  private _stopWatchingDevJobs: readonly (() => void)[] = []
  private readonly _awsProfile: ChatControllerOptions['awsProfile']
  private readonly _credentials: ChatControllerOptions['credentials']
  private readonly _builtinTools: ChatControllerOptions['builtinTools']
  private _builtinToolSelection = new Set<string>()
  private readonly _exportAgentProject: ChatControllerOptions['exportAgentProject']
  private readonly _useExportedProject: ChatControllerOptions['useExportedProject']
  private readonly _saveAgentOptions: ChatControllerOptions['saveAgentOptions']
  private readonly _configurationSource: ChatControllerOptions['configurationSource']
  private readonly _contextWindow: ChatControllerOptions['contextWindow']
  private readonly _project: ChatControllerOptions['project']
  private readonly _copyText: (text: string) => Promise<boolean>
  private readonly _openUrl: (url: string) => void
  private _exportedPath: string | undefined
  private _configuration: ChatConfigurationSource | undefined
  private _configurationDiffs: ChatConfigurationDiffs | undefined
  /** The configuration before the first change of a turn; diffs accumulate against it for the rest of that turn. */
  private _configurationBaseline: ChatConfigurationBaseline | undefined

  private readonly _backend: ChatBackend
  private _execution: TurnExecution | undefined
  private readonly _pendingSubmissions: PendingSubmission[] = []
  private readonly _pendingSteering: PendingSteering[] = []
  private _steeringDrain: SteeringDrain | undefined
  private readonly _pendingPermissionReplies = new Set<string>()
  private _pendingSubmissionRun: Promise<void> | undefined
  private _stopWatchingTasks: (() => void) | undefined
  private _stopWatchingPermissions: (() => void) | undefined
  private _stopWatchingTaskActivity: (() => void) | undefined
  private readonly _usageSubscriptions = new Set<() => void>()
  private _usageGeneration = 0
  private _taskDetailRefreshTimer: ReturnType<typeof setTimeout> | undefined
  private _tasks: ChatTask[] = []
  private _taskBaselineReady = false
  private _backgroundContinuationPending = false
  private _backgroundContinuationRun: Promise<void> | undefined
  private readonly _deliveredBackgroundTaskIds = new Set<string>()
  private _openTaskDetailId: string | undefined
  private _notices: ChatNotice[] = []
  /** The chat that replaced this one and shows its notices. */
  private _successor: ChatController | undefined
  private _context: ChatContextUsage
  private _attemptedBackgroundGeneration: string | undefined
  private _panel: ChatPanel | undefined
  private _deferredModelRestart: string | undefined
  private _deferredModelNoticeId: string | undefined
  private _resourceChanging = false
  private _composerStatus: string | undefined
  private _unsent: readonly QueuedMessage[] = []
  private _closed = false
  private _exitCode: number | undefined
  private _hardExitCode: number | undefined
  private _nextTurn: number
  private _nextPanel = 1
  private _editedPromptId: string | undefined
  /** Whether the open panel comes from a command that waited. */
  private _queuedPanelOpen = false
  /** The peer messages wait for a newer one or for a turn that works, because their last turn failed. */
  private _peersHeld = false
  /** The deliveries that follow a failed one, so that a message that is always rejected does not hold the others. */
  private _peerGroups: PendingPeerSubmission[][] = []
  /** The credentials failed. The failed message and those behind it wait until the user sends them. */
  private _queueHeld = false
  private _runtime: ChatRuntimeInfo
  /** The choice in the open `/permissions`, which can be Custom before any tool is allowed. */
  private _permissionPreset: ChatPermissionPreset | undefined
  private _snapshot: ChatSnapshot

  constructor(backend: ChatBackend, options: ChatControllerOptions = {}) {
    this.peerEndpointId = options.peerEndpointId
    this._backend = backend
    this._sessions = options.sessions
    this._nextWorkingWord = options.nextWorkingWord ?? nextWorkingWord
    this._skills = options.skills
    for (const name of options.skillNames ?? []) {
      this._skillNames.add(name.toLowerCase())
    }
    this._skillsWithoutCommands = new Set(options.skillsWithoutCommands?.map((name) => name.toLowerCase()))
    this._mcp = options.mcp
    this._watchMcpStartup()
    this._settings = globalThis.structuredClone({ ...DEFAULT_CHAT_SETTINGS, ...options.settings })
    this._streamPresentation = options.streamPresentation
    this._setSettings = options.setSettings
    this._requestSetup = options.requestSetup
    this._workspaceAction = options.workspaceAction
    this._devCommands = options.devCommands ?? []
    this._awsProfile = options.awsProfile
    this._credentials = options.credentials
    this._builtinTools = options.builtinTools
    this._exportAgentProject = options.exportAgentProject
    this._useExportedProject = options.useExportedProject
    this._saveAgentOptions = options.saveAgentOptions
    this._configurationSource = options.configurationSource
    this._contextWindow = options.contextWindow
    this._project = options.project
    this._copyText = options.copyText ?? copyTerminalText
    this._openUrl = options.openUrl ?? openExternalUrl
    const info = backend.info?.()
    this._runtime = {
      agent: backend.name,
      version: 'development',
      backendId: backend.id,
      protocol: backend.protocol,
      model: info?.model ?? 'unknown',
      ...(info?.effort !== undefined ? { effort: info.effort } : {}),
      ...(backend.ultrafast?.() ? { ultrafast: true } : {}),
      session: 'in-memory',
      cwd: process.cwd(),
      tools: info?.tools ?? [],
      ...options.runtime,
    }
    this._failedTurnRecord = options.failedTurns
    this._failedTurns = options.failedTurns?.saved ?? []
    if (options.initialTurns) {
      this._completedTurns = [...options.initialTurns]
    } else if (options.initialMessages || this._failedTurns.length > 0) {
      this._completedTurns.push(
        ...projectMessages(options.initialMessages ?? [], this.name),
        ...projectFailedTurns(this._failedTurns, this.name)
      )
    }
    for (const message of options.initialPeerMessages ?? []) {
      this._pendingSubmissions.push(this._peerSubmission(message))
      this._peersHeld = true
    }
    this._nextTurn = this._completedTurns.length + 1
    this._context = { ...(backend.contextUsage?.() ?? {}) }
    this._refreshConfiguration()
    if (options.initialConfigurationBaseline && this._configuration) {
      this._configurationBaseline = options.initialConfigurationBaseline
      this._configurationDiffs = configurationDiffs(options.initialConfigurationBaseline.source, this._configuration)
    }
    if (this._runtime.devWorkspace) {
      const { root, entrypoint, origin } = this._runtime.devWorkspace
      this._notices.push({
        id: 'dev-workspace',
        status: 'success',
        text: `strands dev · ${backend.name}\nWorkspace: ${root}\nHarness: ${entrypoint} (${origin})\nModel, tools, and instructions come from this workspace.`,
      })
      if (options.devStateNotice) this._notices.push({ id: 'dev-state', status: 'error', text: options.devStateNotice })
    }
    this._snapshot = this._createSnapshot()
    // A resumed session can carry the window of an earlier limit.
    if (this._context.contextWindow !== undefined) this.refreshContextWindow()
    for (const command of this._devCommands) command.attach?.(this._devCommandContext())
    this._stopWatchingDevJobs = this._devCommands.flatMap(({ jobs }) =>
      jobs
        ? [
            jobs.subscribe(() => {
              if (!this._closed) this._emit()
            }),
          ]
        : []
    )
    this._stopWatchingTasks = this._backend.watchTasks?.((tasks) => {
      if (this._closed) {
        return
      }
      this._setTasks(tasks)
      this._emit()
    })
    if (!this._stopWatchingTasks) {
      this._taskBaselineReady = true
    }
    this._backend.onStop = (error): void => {
      // A running turn tells it itself.
      if (this._closed || this._activeProjector) return
      this._addNotice('error', `${errorMessage(error)}\n${STOPPED_GUIDANCE}`)
      this._emit()
    }
    this._stopWatchingPermissions = this._backend.watchPermissions?.((request) => {
      if (this._closed || this._backend.protocol !== 'strands') {
        return
      }
      if (request) {
        this._openPermissionPanel(request)
      } else {
        this._closePermissionPanel()
      }
    })
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener)
    return () => {
      this._listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): ChatSnapshot => this._snapshot

  get name(): string {
    return this._runtime.agent
  }

  setAgentName(name: string): void {
    this._runtime.agent = sanitizeTerminalText(name)
    this._emit()
  }

  async renameAgent(name: string): Promise<void> {
    const normalized = oneLine(name)
    if (!normalized) throw new Error('Agent names cannot be empty.')
    if (this._resourceChanging) throw new Error('Wait for the current change to finish before renaming the agent.')
    this._resourceChanging = true
    try {
      if (this._sessions?.current) await this._sessions.renameAgent?.(normalized)
      this._activeProjector?.setAgentName(normalized)
      this._completedTurns = this._completedTurns.map((turn) => ({ ...turn, agentName: normalized }))
      this.setAgentName(normalized)
    } finally {
      this._finishResourceChange()
    }
  }

  async captureConversation(): Promise<ChatConversation> {
    if (!this._backend.captureConversation) {
      throw new Error('This agent cannot transfer its conversation.')
    }
    if (this.busy || this._hasUnresolvedBackgroundTasks()) {
      throw new Error('Finish or cancel running work before applying setup changes.')
    }
    const session = this._backend.sessionIdentity
    const sourceSelection = this._backend.sourceSelection?.()
    const selection = this._backend.modelSelection?.() ?? sourceSelection?.selected
    const peerMessages = this._pendingPeers().map(({ message }) => message)
    return {
      snapshot: await this._backend.captureConversation(),
      completedTurns: [...this._completedTurns],
      ...(peerMessages.length > 0 ? { peerMessages } : {}),
      ...(this.name !== this._backend.name ? { agentName: this.name } : {}),
      ...(this._configurationBaseline ? { configurationBaseline: this._configurationBaseline } : {}),
      model: this._runtime.model,
      workspace: this._runtime.cwd,
      ...(selection ? { selection } : {}),
      ...(session ? { session } : {}),
      ...(sourceSelection ? { sourceSelection } : {}),
    }
  }

  clearReloadStatus(): void {
    if (this._runtime.reloadStatus === undefined) return
    delete this._runtime.reloadStatus
    this._emit()
  }

  attachFileOpener(open: (path: string) => Promise<void>): () => void {
    this._fileOpener = open
    return () => {
      if (this._fileOpener === open) this._fileOpener = undefined
    }
  }

  markReloaded(paths: readonly string[]): void {
    const changed = [...new Set(paths)]
    const label = changed.length > 1 ? `${changed.length} files` : changed[0]?.split(/[\\/]/u).at(-1) || 'agent source'
    const status = `↻ ${sanitizeTerminalText(label)} reloaded · session kept`
    this._runtime.reloadStatus = status
    this._addNotice('success', status).id = 'dev-reloaded'
    this._emit()
  }

  /** Takes over the notices of the chat that this one replaces, except the ones that each dev chat has of its own. */
  adoptNotices(previous: ChatController): void {
    this._notices.push(...previous._notices.filter(({ id }) => !id.startsWith('dev-')))
    previous._successor = this
    this._emit()
  }

  showError(title: string, message: string, options: ChatErrorOptions = {}): void {
    this._openError(title, '', message, options.fixDirectory)
  }

  notify(status: ChatNotice['status'], text: string): void {
    this._addNotice(status, text)
    this._emit()
  }

  get backend(): ChatBackend {
    return this._backend
  }

  get busy(): boolean {
    return (
      this._execution !== undefined ||
      this._nextSubmissionToRun() !== undefined ||
      this._pendingSubmissionRun !== undefined ||
      this._resourceChanging ||
      this._deferredModelRestart !== undefined
    )
  }

  private get _activeProjector(): TurnProjector | undefined {
    return this._execution?.phase === 'running' ? this._execution.projector : undefined
  }

  get hardExitCode(): number | undefined {
    return this._hardExitCode
  }

  get resumeSession(): ResumeSession | undefined {
    const session = this._sessions?.currentTarget ?? this._backend.sessionIdentity
    if (!session?.sessionId) return undefined
    const dev = this._runtime.devWorkspace
    const ranBoundAgent = dev !== undefined && dev.entrypoint === dev.boundEntrypoint
    return {
      sessionId: session.sessionId,
      sessionDirectory: session.sessionDirectory,
      workspace: session.workspace,
      ...(dev ? { devWorkspace: dev.root } : {}),
      ...(this._project && !ranBoundAgent ? { agentProject: this._project.entrypoint } : {}),
    }
  }

  commandTokens(input: string): readonly CommandToken[] {
    const text = input.trimStart()
    const start = input.length - text.length
    if (text.startsWith('!')) return [{ token: '!', start, end: start + 1 }]
    const skills = skillTokens(input, (token) => this._isSkill(token))
    const file = addedFiles(input, this._runtime.cwd)
    if (file) return [...skills, { token: '/file', start: file.before.length, end: file.before.length + 5 }]
    if (!isCommand(text) || skills[0]?.start === start) return skills
    // Another command takes the rest of the text as its argument.
    const { prefix, name = '', token = '' } = parseCommandInvocation(text) ?? {}
    return prefix === '/' && this._isCommandName(name) ? [{ token, start, end: start + token.length }] : []
  }

  private _isCommandName(name: string): boolean {
    return LOCAL_COMMAND_NAMES.has(name.toLowerCase()) || this._typedDevCommand(name) !== undefined
  }

  private _isSkill(token: string): boolean {
    const name = token.slice(1)
    return (
      this._backend.protocol === 'strands' &&
      this._skillNames.has(name.toLowerCase()) &&
      (token.startsWith('$') || (this._isSkillCommand(name) && !this._isCommandName(name)))
    )
  }

  private _waitingSkills(text: string): { skills?: readonly string[] } {
    const skills = this._skillsIn(text)
    return skills.length > 0 ? { skills } : {}
  }

  private _skillsIn(text: string): string[] {
    const tokens = this.commandTokens(text).filter(({ token }) => this._isSkill(token))
    return tokens.map(({ token }) => token.slice(1))
  }

  commandAssistance(input: string, cursor?: number): CommandAssistance | undefined {
    // Runs per render; skip the skill-command materialization for the common input without a command.
    if (!input.includes('/')) {
      return undefined
    }
    const tokens = this.commandTokens(input)
    const atStart = resolveCommandAssistance(
      input,
      tokens[0]?.token,
      this._skillCommands(),
      this._devCommands.filter(({ hidden }) => !hidden).map((command) => command.spec)
    )
    if (atStart || cursor === undefined || (isCommand(input) && this._skillsIn(input).length === 0)) return atStart
    const completions = skillCompletions(
      input,
      cursor,
      this._skillCommands().filter(({ name }) => this._isSkill(`/${name}`))
    )
    return completions.length > 0 ? { completions } : undefined
  }

  async start(firstRequest?: string): Promise<void> {
    setImmediate(() => void this._discoverSkillNames())
    if (firstRequest) {
      const prompt = firstRequest.trim()
      if (prompt.startsWith('!')) {
        await this._executeSubmission(prompt)
      } else {
        await this._runPrompt(prompt)
      }
    }
  }

  follow(prompt: string, stream: AsyncGenerator<ChatEvent, ChatRunResult, undefined>): Promise<ChatTurn> {
    return this._runStream(prompt, stream, 'model', { followed: true })
  }

  private async _discoverSkillNames(): Promise<void> {
    if (!this._skills || this._backend.protocol !== 'strands') {
      return
    }
    try {
      this._rememberSkills(await this._listSkills())
      this._emit()
    } catch {
      // /skills reports discovery failures when the user opens it.
    }
  }

  private _listSkills(): Promise<readonly SkillInfo[]> {
    if (this._skillRefresh) {
      return this._skillRefresh
    }
    const refresh = this._skills!.list()
    this._skillRefresh = refresh
    const clearRefresh = (): void => {
      if (this._skillRefresh === refresh) {
        this._skillRefresh = undefined
      }
    }
    void refresh.then(clearRefresh, clearRefresh)
    return refresh
  }

  private _rememberSkills(skills: readonly SkillInfo[]): void {
    this._skillsListed = true
    this._skillDetails.clear()
    for (const skill of skills) {
      this._skillDetails.set(skill.name, skill)
      this._skillNames.add(skill.name.toLowerCase())
    }
  }

  private _skillCommands(): LocalCommandSpec[] {
    return [...this._skillDetails.values()]
      .filter(({ name }) => this._isSkillCommand(name))
      .map((skill) => ({
        name: skill.name,
        usage: `/${sanitizeTerminalText(skill.name)} [request]`,
        description: skill.description,
      }))
  }

  private _isSkillCommand(name: string): boolean {
    return !this._skillsWithoutCommands.has(name.toLowerCase())
  }

  async submit(input: ChatInput): Promise<ChatTurn | undefined> {
    const submission = normalizeChatInput(input)
    const { text: prompt, attachments } = submission
    if ((!prompt && attachments.length === 0) || this._closed) {
      return undefined
    }
    // The failure reminder has been on screen while the user typed; any submission counts as seen.
    if (this._mcpStartup?.settled) {
      this._mcpStartup = undefined
    }
    if (attachments.length === 0 && EXIT_WORDS.has(prompt.toLowerCase())) {
      this.close()
      return undefined
    }
    if (
      attachments.length === 0 &&
      (isLocalCommand(prompt, LIVE_LOCAL_COMMAND_NAMES) || this._isDevCommandPrompt(prompt)) &&
      !this._resourceChanging &&
      (this._panel?.kind !== 'permission' ||
        ['settings', 'permissions'].includes(parseCommandInvocation(prompt)?.name.toLowerCase() ?? ''))
    ) {
      return this._executeSubmission(prompt)
    }
    if (this._queueHeld && !prompt.startsWith('!') && !isLocalCommand(prompt, LOCAL_COMMAND_NAMES)) {
      const turn = this._enqueueSubmission(submission)
      this.sendHeld()
      return turn
    }
    if (this._execution || this._pendingSubmissionRun || this._resourceChanging) {
      return this._enqueueSubmission(submission)
    }
    if (this._backend.stopped) {
      // A command of the chat can replace the agent that the others wait for.
      if (attachments.length === 0 && isLocalCommand(prompt, LOCAL_COMMAND_NAMES)) {
        return this._executeSubmission(submission)
      }
      this._tellStopped()
      return this._enqueueSubmission(submission)
    }
    return this._pendingSubmissions.length > 0 && !this._queueHeld
      ? this._enqueueSubmission(submission)
      : this._executeSubmission(submission)
  }

  /** Sends the messages that wait since the credentials failed. */
  sendHeld(): void {
    if (this._credentials?.reloadChanged()) return
    this._queueHeld = false
    this._emit()
    this._startPendingSubmissions()
  }

  /** Tells what a message waits for, unless the end of the chat still does. */
  private _tellStopped(): void {
    const turn = this._completedTurns.at(-1)
    const notices = this._notices.filter(({ afterTurnId }) => afterTurnId === turn?.id)
    const told = [turn?.recoveryHint, ...notices.map(({ text }) => text)]
    if (told.some((text) => text?.includes(STOPPED_GUIDANCE))) return
    this._addNotice('error', `The agent has stopped.\n${STOPPED_GUIDANCE}`)
  }

  enqueuePeerMessage(message: PeerMessage, steerWhileRunning = false): boolean {
    const waiting = this._pendingPeers().length
    const steering = this._pendingSteering.filter(({ input }) => typeof input !== 'string').length
    if (
      this._closed ||
      this._resourceChanging ||
      !this._backend.streamPeer ||
      waiting + steering >= MAX_PENDING_PEER_MESSAGES
    ) {
      return false
    }
    // A message that joined the turn now would overtake the ones that wait.
    if (steerWhileRunning && waiting === 0 && this._queueLiveSteering(message)) return true
    this._pendingSubmissions.push(this._peerSubmission(message))
    this._peersHeld = false
    this._emit()
    this._startPendingSubmissions()
    return true
  }

  async steer(input: string): Promise<ChatTurn | undefined> {
    const prompt = input.trim()
    if (!prompt || this._closed) {
      return undefined
    }
    if (EXIT_WORDS.has(prompt.toLowerCase())) {
      this.close()
      return undefined
    }
    if (!this.busy) {
      return this.submit(prompt)
    }
    if (prompt.startsWith('!') || this._skillsIn(prompt).length > 0) {
      return this._enqueueSubmission(prompt)
    }
    if (this._queueLiveSteering(prompt)) {
      return undefined
    }
    const pending = this._enqueueSubmission(prompt, true)
    this._cutOff()
    return pending
  }

  /** Ends the turn for a steered message, which starts as soon as the agent has stopped. */
  private _cutOff(): void {
    if (this._steeringDrain) return
    if (this._execution) this._execution.steered = true
    this.cancel()
  }

  steerQueued(id = this._pendingSubmissions.find((pending) => pending.kind === 'user')?.id): boolean {
    const pending = this._queuedPrompt(id)
    if (!pending || this._closed) return false
    const { text, attachments } = pending.input
    const runs = isCommand(text) || this._skillsIn(text).length > 0
    const live = attachments.length === 0 && !runs && this._queueLiveSteering(readableText(text))
    this._removePending([pending])
    if (live) {
      pending.resolve(undefined)
    } else {
      this._insertSteered(pending)
      this._cutOff()
    }
    this._emit()
    if (this._queueHeld) this.sendHeld()
    else this._startPendingSubmissions()
    return true
  }

  queueMessages(messages: readonly QueuedMessage[], editedId?: string): void {
    if (this._closed || messages.length === 0) return
    this._editedPromptId = editedId
    this._insertBeforePeers(messages.map((message) => ({ ...message, kind: 'user', resolve: (): void => {} })))
    this._emit()
    this._startPendingSubmissions()
  }

  takeUnsent(): readonly QueuedMessage[] {
    this._withholdMessages()
    const unsent = this._unsent
    this._unsent = []
    if (unsent.length > 0) this._emit()
    return unsent
  }

  /** What the user wrote for the cleared conversation must not go to the one that could not be cleared. */
  private _clearFailed(title: string, message: string): void {
    this._withholdMessages()
    this._openError(title, 'clear', message)
  }

  private _withholdMessages(): void {
    // Without the user's messages before them, the ones of other agents would go out now.
    this._peersHeld = true
    const waiting = this._pendingSubmissions.filter((pending) => pending.kind === 'user')
    this._removePending(waiting)
    for (const { resolve } of waiting) resolve(undefined)
    this._unsent = [...this._unsent, ...waiting.map(({ id, input }) => ({ id, input }))]
  }

  editQueuedPrompt(id: string | undefined): void {
    this._editedPromptId = id
    this._startPendingSubmissions()
  }

  updateQueuedPrompt(id: string, input: ChatInput): boolean {
    const edited = normalizeChatInput(input)
    const pending = this._queuedPrompt(id)
    if (!pending) return false
    if (!edited.text) return this.removeQueuedPrompt(id)
    pending.input = edited
    this._emit()
    return true
  }

  removeQueuedPrompt(id: string): boolean {
    const pending = this._queuedPrompt(id)
    if (!pending) return false
    this._removePending([pending])
    pending.resolve(undefined)
    this._emit()
    return true
  }

  moveQueuedPrompt(id: string, direction: -1 | 1): boolean {
    const userIndexes = this._pendingSubmissions.flatMap((pending, index) => (pending.kind === 'user' ? [index] : []))
    const position = userIndexes.findIndex((index) => this._pendingSubmissions[index]?.id === id)
    const currentIndex = userIndexes[position]
    const targetIndex = userIndexes[position + direction]
    if (currentIndex === undefined || targetIndex === undefined) {
      return false
    }
    const current = this._pendingSubmissions[currentIndex]!
    this._pendingSubmissions[currentIndex] = this._pendingSubmissions[targetIndex]!
    this._pendingSubmissions[targetIndex] = current
    this._emit()
    this._startPendingSubmissions()
    return true
  }

  private async _executeSubmission(input: ChatInput): Promise<ChatTurn | undefined> {
    const submission = normalizeChatInput(input)
    const { text: prompt } = submission
    if (prompt.startsWith('!')) {
      return this._runShellCommand(readableText(prompt))
    }
    // A message that waited for the agent can run before the skills are known.
    const listed = this._skillsListed || !this._skills || isLocalCommand(prompt, LOCAL_COMMAND_NAMES)
    if (!listed && skillTokens(prompt, () => true).length > 0) {
      this._resourceChanging = true
      await this._discoverSkillNames()
      this._resourceChanging = false
    }
    const skills = this._skillsIn(prompt)
    if (skills.length > 0) {
      const turn = await this._activateSkillsAndRun(skills, submission)
      if (turn !== null) return turn
    }
    const directSkill = prompt.startsWith('$') ? parseCommandInvocation(prompt) : undefined
    if (directSkill) {
      const turn = await this._activateSkillsAndRun([directSkill.name], submission)
      if (turn === null) {
        this._openError('unknown skill', `$${directSkill.name}`, 'Use /skills to list available skills.')
        return undefined
      }
      return turn
    }
    if (prompt.startsWith('/') && isCommand(prompt)) {
      await this._handleCommand(submission)
      return undefined
    }
    return this._runPrompt(submission)
  }

  private async _runShellCommand(prompt: string): Promise<ChatTurn | undefined> {
    const command = prompt.slice(1).trim()
    if (!command) {
      this._openError('shell command required', '!', 'Use !<command> to run a command in the active sandbox.')
      return undefined
    }
    if (!this._backend.streamShell) {
      this._openError(
        'shell unavailable',
        `!${command}`,
        'The active backend does not expose a sandbox. Switch to the built-in Strands connection.'
      )
      return undefined
    }
    return this._runStream(prompt, this._backend.streamShell(command), 'shell')
  }

  private async _runPrompt(
    input: ChatInput,
    displayPrompt?: string,
    skills?: readonly string[]
  ): Promise<ChatTurn | undefined> {
    if (this._closed || this._execution || this._resourceChanging) {
      return undefined
    }
    const submission = normalizeChatInput(input)
    // A message typed beside an open panel may be about what the panel shows. A command or a skill brings its own request.
    const text =
      displayPrompt === undefined ? withScreenContext(submission.text, this._screenContext()) : submission.text
    const { attachments } = submission
    const prompt = attachments.length === 0 ? readableText(text) : attachmentContent({ text, attachments })
    const written = displayPrompt ?? submission.text
    return this._runStream(readableText(written), this._backend.stream(prompt), 'model', {
      sent: { text: written, attachments },
      ...(skills ? { skills } : {}),
    })
  }

  /** What the open dev panel shows, for the agent to read with the message that was typed beside it. */
  private _screenContext(): string | undefined {
    const panel = this._panel
    return panel?.kind === 'dev' ? this._devCommand(panel.command)?.screenContext?.() : undefined
  }

  /** Delivers the waiting peer messages, up to the batch limit, in one turn. */
  private async _runPeerMessages(): Promise<void> {
    const waiting = this._pendingPeers()
    const group = this._peerGroups.shift()?.filter((peer) => waiting.includes(peer)) ?? []
    // One message can be the reason that its batch fails, so a message that failed twice goes alone.
    const suspect = waiting.findIndex(({ failures }) => failures >= 2)
    const together = group.length > 0 ? group : suspect < 0 ? waiting : waiting.slice(0, Math.max(suspect, 1))
    const peers = together.slice(0, peerBatchSize(together.map(({ message }) => message)))
    this._removePending(peers)
    if (peers.length === 0 || !this._backend.streamPeer) return
    const messages = peers.map(({ message }) => message)
    await this._runStream(messages[0]!.body, this._backend.streamPeer(...messages), 'model', {
      source: 'peer',
      peers,
      behind: waiting[waiting.indexOf(peers[0]!) - 1],
    })
  }

  private _pendingPeers(): PendingPeerSubmission[] {
    return this._pendingSubmissions.filter((pending) => pending.kind === 'peer')
  }

  private _peerSubmission(message: PeerMessage): PendingPeerSubmission {
    return { kind: 'peer', id: `queued-${nextSubmission++}`, message, failures: 0 }
  }

  private _queuedPrompt(id: string | undefined): PendingUserSubmission | undefined {
    return this._pendingSubmissions.find(
      (pending): pending is PendingUserSubmission => pending.kind === 'user' && pending.id === id
    )
  }

  private _removePending(submissions: readonly PendingSubmission[]): void {
    const remaining = this._pendingSubmissions.filter((pending) => !submissions.includes(pending))
    this._pendingSubmissions.splice(0, this._pendingSubmissions.length, ...remaining)
  }

  /** Steered messages go out first, in the order in which the user steered them. */
  private _insertSteered(submission: PendingUserSubmission): void {
    submission.steered = true
    const first = this._pendingSubmissions.findIndex((pending) => pending.kind === 'peer' || !pending.steered)
    this._pendingSubmissions.splice(first < 0 ? this._pendingSubmissions.length : first, 0, submission)
  }

  private _insertBeforePeers(submissions: readonly PendingSubmission[], behind?: PendingPeerSubmission): void {
    const older = behind ? this._pendingSubmissions.indexOf(behind) : -1
    const first = older < 0 ? this._pendingSubmissions.findIndex((pending) => pending.kind === 'peer') : older + 1
    this._pendingSubmissions.splice(first < 0 ? this._pendingSubmissions.length : first, 0, ...submissions)
  }

  /** The steered message came before the agent took the input of the turn, so the input goes out again before it. */
  private _sendAgain(turnId: string, input: ChatInputWithAttachments): void {
    this._completedTurns = this._completedTurns.filter((turn) => turn.id !== turnId)
    const id = `queued-${nextSubmission++}`
    this._pendingSubmissions.unshift({ kind: 'user', id, input, steered: true, resolve: () => {} })
  }

  /** Each message of the failed turn alone, then those that were not sent yet. After three failures in a row, all wait. */
  private _groupsAfterFailure(peers: readonly PendingPeerSubmission[], error: unknown): PendingPeerSubmission[][] {
    const last = this._completedTurns.slice(-2)
    const outage = last.length === 2 && last.every(({ status }) => status === 'error')
    if (outage || isModelCredentialFailure(errorMessage(error))) return []
    const unsent = this._pendingPeers().filter(({ failures }) => failures === 0)
    const rest = this._peerGroups.length > 0 ? this._peerGroups : [unsent]
    return [...(peers.length > 1 ? peers.map((peer) => [peer]) : []), ...rest].filter((group) => group.length > 0)
  }

  /** The backend rolled the failed turn back, so the model no longer has the peer messages of that turn. */
  private _returnFailedPeers({ peers, behind }: TurnExecution): void {
    if (peers.length === 0 || this._closed) return
    const dropped = peers.filter(({ failures }) => failures >= MAX_PEER_DELIVERY_ATTEMPTS)
    this._insertBeforePeers(
      peers.filter((peer) => !dropped.includes(peer)),
      behind
    )
    this._peersHeld = dropped.length === 0 && this._peerGroups.length === 0
    if (dropped.length === 0) return
    const senders = [...new Set(dropped.map(({ message }) => message.from.name))].join(', ')
    this._addNotice(
      'error',
      `Could not deliver ${dropped.length} agent message${dropped.length === 1 ? '' : 's'} from ${senders}.`
    )
  }

  private async _runBackgroundContinuation(): Promise<void> {
    if (
      this._closed ||
      this._execution !== undefined ||
      this._pendingSubmissionRun !== undefined ||
      this._resourceChanging ||
      this._pendingSubmissions.some((pending) => pending.kind === 'user') ||
      !this._backend.streamBackgroundResults ||
      !this._backend.hasReadyBackgroundResults?.()
    ) {
      return
    }
    await this._runStream('', this._backend.streamBackgroundResults(), 'model', { source: 'background' })
  }

  private async _runStream(
    prompt: string,
    source: AsyncGenerator<ChatEvent, ChatRunResult, undefined>,
    mode: 'model' | 'shell',
    { source: turnSource, peers = [], behind, sent, skills, followed = false }: TurnOrigin = {}
  ): Promise<ChatTurn> {
    const turnId = `turn-${this._nextTurn++}`
    const [firstPeer, ...laterPeers] = peers
    const projector = new TurnProjector(turnId, prompt, this.name, turnSource, firstPeer?.message.from, skills)
    for (const { message } of laterPeers) projector.appendUserMessage(message.body, message.from)
    const usageGeneration = this._usageGeneration
    const presentationAbort = new AbortController()
    const execution: TurnExecution = {
      phase: 'running',
      mode,
      projector,
      presentationAbort,
      ...(sent ? { sent } : {}),
      peers: [...peers],
      behind,
      // The status line of a turn with a source names the source instead.
      ...(turnSource ? {} : { workingWord: this._nextWorkingWord() }),
    }
    let failed = false
    let unsent: ChatInputWithAttachments | undefined
    let toolOutputEmitTimer: ReturnType<typeof setTimeout> | undefined
    let responseDelayTimer: ReturnType<typeof setTimeout> | undefined
    const runningTools = new Set<string>()
    const resetResponseDelay = (event?: ChatEvent): void => {
      if (event?.type === 'tasks') return
      clearTimeout(responseDelayTimer)
      projector.setResponseDelayed(false)
      if (event?.type === 'toolStart' && !event.background) runningTools.add(event.toolUseId)
      if (event?.type === 'toolResult') runningTools.delete(event.toolUseId)
      if (mode === 'shell' || runningTools.size > 0 || event?.type === 'permission') return
      responseDelayTimer = setTimeout(() => {
        if (this._activeProjector !== projector) return
        projector.setResponseDelayed(true)
        this._emit()
      }, RESPONSE_DELAY_NOTICE_MS)
    }
    const emitStreamEvent = (event: ChatEvent): void => {
      if (event.type !== 'toolOutputDelta') {
        clearTimeout(toolOutputEmitTimer)
        toolOutputEmitTimer = undefined
        this._emit()
        return
      }
      toolOutputEmitTimer ??= setTimeout(() => {
        toolOutputEmitTimer = undefined
        this._emit()
      }, TOOL_OUTPUT_EMIT_INTERVAL_MS)
    }
    this._execution = execution
    resetResponseDelay()
    this._emit()

    const contextBeforeTurn = { ...this._context }
    try {
      const turnContext: ChatContextUsage = {}
      const stream = this._streamPresentation
        ? presentChatStream(source, this._streamPresentation, presentationAbort.signal, (runInOrder) => {
            execution.runInOrder = runInOrder
          })
        : source
      let next = await stream.next()
      while (!next.done) {
        this._handleEvent(projector, next.value, turnContext)
        resetResponseDelay(next.value)
        emitStreamEvent(next.value)
        next = await stream.next()
      }
      projector.finish(next.value)
      if (mode === 'model' && next.value.stopReason !== 'cancelled') this._peersHeld = this._queueHeld = false
      if (next.value.inputDropped) {
        this._insertBeforePeers(execution.peers, behind)
        if (execution.steered && sent) this._sendAgain(turnId, sent)
      }
      if (next.value.context || Object.keys(turnContext).length > 0) {
        this._context = { ...turnContext, ...next.value.context }
      }
      if (next.value.watchUsage && !this._closed && usageGeneration === this._usageGeneration) {
        this._watchTurnUsage(turnId, projector, next.value.watchUsage)
      }
    } catch (error) {
      failed = true
      this._context = contextBeforeTurn
      this.refreshContextWindow()
      const counts = execution.phase === 'running' && this._completedTurns.at(-1)?.status !== 'error'
      const kept = followed || error instanceof InputKeptError
      execution.peers = kept ? [] : execution.peers.map((p) => ({ ...p, failures: p.failures + Number(counts) }))
      if (turnSource === 'peer') this._peerGroups = this._groupsAfterFailure(execution.peers, error)
      const retries =
        this._peerGroups.length === 0 && execution.peers.some(({ failures }) => failures < MAX_PEER_DELIVERY_ATTEMPTS)
      const again = error instanceof InputKeptError ? CONTINUE : sent
      const recovery =
        mode === 'shell' ? undefined : this._failureRecoveryHint(error, again) + (retries ? `\n${PEER_RETRY_HINT}` : '')
      projector.fail(error, recovery)
      const running = execution.phase === 'running' && !this._backend.stopped
      if (running && isModelCredentialFailure(errorMessage(error))) unsent = again
      if (mode === 'model') this._offerDevFix(projector.snapshot())
    } finally {
      clearTimeout(toolOutputEmitTimer)
      clearTimeout(responseDelayTimer)
      const steeringDrain = this._drainSteering(projector)
      if (steeringDrain) {
        await steeringDrain
      }
      if (failed) this._returnFailedPeers(execution)
      if (unsent) {
        this._queueHeld = true
        const id = `queued-${nextSubmission++}`
        this._pendingSubmissions.unshift({ kind: 'user', id, input: unsent, resolve: () => {} })
      }
      const finished = execution.phase === 'running' ? projector.snapshot() : undefined
      if (finished) {
        this._completedTurns.push(finished)
      }
      if (this._execution === execution) {
        this._execution = undefined
      }
      this._steeringDrain = undefined
      this._clearDeliveredBackgroundTaskNotices()
      this._emit()
      if (finished && mode === 'model') await this._updateFailedTurns(finished)
      if (!this._closed) {
        await this._applyDeferredModelRestart()
        this._startBackgroundContinuation()
        this._startPendingSubmissions()
        if (finished && mode === 'model') this._tellDevCommandsOfTurn(finished)
      }
    }

    return projector.snapshot()
  }

  private _offerDevFix(turn: ChatTurn): void {
    if (turn.status !== 'error' || !this._runtime.devWorkspace) return
    const message = turn.error ?? ''
    const failure = this._turnFailure(message)
    if (failure === 'credentials' || failure === 'shellCredentials') return
    if (failure === 'modelSetup') {
      this._openPanel({
        kind: 'error',
        title: 'Model provider needs setup',
        rows: [{ label: '', description: message, tone: 'danger' }],
        modelSetup: true,
        copyable: true,
      })
      return
    }
    this._openError('Agent turn failed', '', message, this._runtime.cwd)
  }

  private _turnFailure(message: string): TurnFailure {
    if (!isModelCredentialFailure(message)) return 'other'
    const apiKey = isRejectedApiKey(message)
    if (!apiKey && this._credentials?.awsFromShell()) return 'shellCredentials'
    if (isExpiredModelCredential(message)) return 'credentials'
    if (this._runtime.devWorkspace && this._requestSetup) return 'modelSetup'
    return apiKey ? 'apiKey' : 'credentials'
  }

  private async _updateFailedTurns(turn: ChatTurn): Promise<void> {
    if (!this._failedTurnRecord) return
    if (turn.status === 'error' && turn.source) return
    if (turn.status !== 'error' && this._failedTurns.length === 0) return
    this._failedTurns =
      turn.status === 'error' ? [...this._failedTurns, { prompt: turn.prompt, error: turn.error ?? '' }] : []
    try {
      await this._failedTurnRecord.save(this._failedTurns)
    } catch (error) {
      this._addNotice('error', `The failed message could not be saved for a resume: ${errorMessage(error)}`)
      this._emit()
    }
  }

  private _failureRecoveryHint(error: unknown, again: ChatInputWithAttachments | undefined): string {
    const message = errorMessage(error)
    const failure = this._turnFailure(message)
    if (!this._backend.stopped && failure !== 'other') {
      const guidance = TURN_FAILURE_GUIDANCE[failure]
      if (again === CONTINUE) return `The finished work is kept. ${guidance}, then press Enter to continue.`
      return again ? `${guidance}, then press Enter to send your message again.` : `${guidance}.`
    }
    const guidance = this._backend.stopped
      ? STOPPED_GUIDANCE
      : this._ultrafastRejected(message)
        ? ULTRAFAST_REJECTED_GUIDANCE
        : 'Check your connection and provider, then resend your message.'
    const session = this.resumeSession
    return session ? `${guidance}\nTo resume after restarting: ${sessionResumeCommand(session)}` : guidance
  }

  private _ultrafastRejected(message: string): boolean {
    return (
      this._backend.ultrafast?.() === true &&
      ULTRAFAST_REJECTION.test(message) &&
      !NOT_ULTRAFAST_REJECTION.test(message)
    )
  }

  private _watchTurnUsage(
    turnId: string,
    projector: TurnProjector,
    watch: NonNullable<ChatRunResult['watchUsage']>
  ): void {
    let active = true
    let unsubscribe = (): void => {}
    const stop = (): void => {
      active = false
      unsubscribe()
      this._usageSubscriptions.delete(stop)
    }
    unsubscribe = watch((usage) => {
      if (!active) {
        return
      }
      stop()
      if (this._closed || !usage) {
        return
      }
      projector.setUsage(usage)
      const index = this._completedTurns.findIndex((turn) => turn.id === turnId)
      if (index >= 0) {
        this._completedTurns[index] = { ...this._completedTurns[index]!, usage: { ...usage } }
      }
      if (
        this._activeProjector === projector ||
        (!this._activeProjector && this._completedTurns.at(-1)?.id === turnId)
      ) {
        const { currentTokens, projectedTokens, contextWindow, breakdown } = this._context
        this._context = {
          ...(currentTokens !== undefined ? { currentTokens } : {}),
          ...(projectedTokens !== undefined ? { projectedTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(breakdown ? { breakdown } : {}),
          ...usage,
        }
      }
      this._emit()
    })
    if (active) {
      this._usageSubscriptions.add(stop)
    } else {
      unsubscribe()
    }
  }

  private _stopWatchingUsage(): void {
    this._usageGeneration++
    for (const stop of this._usageSubscriptions) {
      stop()
    }
  }

  cancel(): boolean {
    const execution = this._execution
    if (!execution) return false
    const running = execution.phase === 'running'
    if (running) {
      execution.projector.markCancelled()
      this._completedTurns.push(execution.projector.snapshot())
      execution.phase = 'interrupting'
      void this._drainSteering(execution.projector)
    }
    execution.presentationAbort.abort()
    this._backend.cancel()
    // A tool of the cancelled turn may wait on screen; the worker cannot cancel it across the process boundary.
    for (const command of this._devCommands) command.abandon?.(this._devCommandContext())
    if (running) this._emit()
    return true
  }

  cancelAndRecall(): ChatInputWithAttachments | undefined {
    const execution = this._execution
    if (execution && !this._queueHeld && this.steerQueued()) return undefined
    if (!execution) {
      const waiting = this._pendingSubmissions.filter((pending) => pending.kind === 'user').at(-1)
      if (waiting) this.removeQueuedPrompt(waiting.id)
      return waiting?.input
    }
    const unanswered =
      execution.phase === 'running' && !execution.projector.hasVisibleEntries(this._settings.showReasoning)
    this.cancel()
    return unanswered ? execution.sent : undefined
  }

  close(exitCode = 0): void {
    if (this._closed) {
      return
    }
    this._closed = true
    this._sessionNaming?.abort()
    this._cancelQuickQuestion()
    this._stopDevJobs()
    this._stopWatchingUsage()
    this._backgroundContinuationPending = false
    const interrupted = this._execution !== undefined
    this._exitCode = interrupted && exitCode === 0 ? 130 : exitCode
    if (this._execution) {
      this._hardExitCode = this._exitCode
      this._activeProjector?.markCancelled()
      this._execution.presentationAbort.abort()
      void this._drainSteering(this._execution.projector)
      this._pendingSteering.length = 0
      this._backend.cancel()
    }
    this._resolvePendingSubmissions()
    this._emit()
  }

  async dispose(): Promise<void> {
    this._closed = true
    this._sessionNaming?.abort()
    this._cancelQuickQuestion()
    this._stopDevJobs()
    this._stopWatchingUsage()
    if (this._execution) {
      this._execution.presentationAbort.abort()
      void this._drainSteering(this._execution.projector)
      this._pendingSteering.length = 0
      this._backend.cancel()
    }
    this._resolvePendingSubmissions()
    this._stopWatchingMcpStartup?.()
    this._stopWatchingMcpStartup = undefined
    this._stopWatchingTasks?.()
    this._stopWatchingTasks = undefined
    this._stopWatchingPermissions?.()
    this._stopWatchingPermissions = undefined
    this._stopTaskActivity()
    this._listeners.clear()
    await Promise.allSettled([Promise.resolve().then(() => this._backend.dispose?.()), this._mcp?.dispose()])
  }

  private _finishResourceChange(): void {
    this._resourceChanging = false
    if (this._deferredModelRestart) {
      void this._applyDeferredModelRestart()
    }
    this._startBackgroundContinuation()
    this._startPendingSubmissions()
    this._emit()
  }

  private _enqueueSubmission(input: ChatInput, priority = false): Promise<ChatTurn | undefined> {
    return new Promise((resolve) => {
      const pending: PendingUserSubmission = {
        kind: 'user',
        id: `queued-${nextSubmission++}`,
        input: normalizeChatInput(input),
        resolve,
      }
      if (priority) {
        this._insertSteered(pending)
      } else {
        this._pendingSubmissions.push(pending)
      }
      this._emit()
      this._startPendingSubmissions()
    })
  }

  private _queueLiveSteering(input: SteeringInput): boolean {
    const execution = this._execution
    if (
      !execution ||
      execution.mode === 'shell' ||
      !this._activeProjector ||
      this._steeringDrain ||
      !this._backend.queueSteering
    ) {
      return false
    }
    const projector = this._activeProjector
    let receipt: PendingSteering | undefined
    let consumed = false
    const received = (): void => {
      if (consumed || this._closed || (receipt && !this._pendingSteering.includes(receipt))) {
        return
      }
      consumed = true
      if (typeof input === 'string') {
        projector.appendUserMessage(input)
      } else {
        projector.appendUserMessage(input.body, input.from)
        execution.peers.push(this._peerSubmission(input))
      }
      const turn = projector.snapshot()
      const completedIndex = this._completedTurns.findIndex((completed) => completed.id === turn.id)
      if (completedIndex >= 0) {
        const completed = this._completedTurns[completedIndex]!
        const received = turn.entries.filter(
          (entry) => entry.type === 'user' && !completed.entries.some((existing) => existing.id === entry.id)
        )
        this._completedTurns[completedIndex] = { ...completed, entries: [...completed.entries, ...received] }
      }
      if (receipt) {
        const index = this._pendingSteering.indexOf(receipt)
        if (index >= 0) {
          this._pendingSteering.splice(index, 1)
        }
      }
      this._emit()
    }
    const queued = this._backend.queueSteering(input, () => {
      if (!execution.runInOrder?.(received)) received()
    })
    if (!queued) {
      return false
    }
    if (consumed) {
      return true
    }
    if (typeof input === 'string') projector.cancelTools()
    receipt = { input }
    this._pendingSteering.push(receipt)
    this._emit()
    return true
  }

  private _drainSteering(projector: TurnProjector): void | Promise<void> {
    if (this._steeringDrain?.projector === projector) {
      return this._steeringDrain.pending
    }
    const drain: SteeringDrain = { projector }
    this._steeringDrain = drain
    const failed = (error: unknown): void => {
      // The model may have these, so they come back only if the turn is rolled back.
      const unconfirmed: string[] = []
      const pending = this._pendingSteering.splice(0)
      for (const { input } of pending) {
        if (typeof input === 'string') unconfirmed.push(input)
        else this._execution?.peers.push(this._peerSubmission(input))
      }
      if (!this._closed && pending.length > 0) {
        // The turn itself tells why its agent has stopped.
        const cause = this._backend.stopped ? '.' : `: ${errorMessage(error)}`
        const reason = `Steering delivery could not be confirmed${cause}`
        this._addNotice('error', [reason, ...unconfirmed].join('\n'))
        this._emit()
      }
    }
    try {
      const inputs = this._backend.drainSteering?.() ?? []
      if (Array.isArray(inputs)) {
        this._queueUndeliveredSteering(inputs)
      } else {
        drain.pending = inputs.then((undelivered) => this._queueUndeliveredSteering(undelivered), failed)
      }
    } catch (error) {
      failed(error)
    }
    return drain.pending
  }

  private _queueUndeliveredSteering(inputs: readonly SteeringInput[]): void {
    if (this._closed) {
      return
    }
    for (const input of inputs) {
      const index = this._pendingSteering.findIndex((pending) => pending.input === input)
      if (index >= 0) {
        this._pendingSteering.splice(index, 1)
      }
    }
    this._insertBeforePeers(inputs.flatMap((input) => (typeof input === 'string' ? [] : [this._peerSubmission(input)])))
    for (const input of inputs) {
      if (typeof input === 'string') void this._enqueueSubmission(input, true)
    }
  }

  private _startPendingSubmissions(): void {
    if (
      this._pendingSubmissionRun ||
      !this._nextSubmissionToRun() ||
      this._closed ||
      this._execution ||
      this._resourceChanging
    ) {
      return
    }
    const run = this._drainPendingSubmissions()
    this._pendingSubmissionRun = run
    void run.finally(() => {
      if (this._pendingSubmissionRun === run) {
        this._pendingSubmissionRun = undefined
      }
      this._startBackgroundContinuation()
      this._startPendingSubmissions()
      this._emit()
    })
  }

  /**
   * The queue stops at the message that the user edits, and while the agent is stopped, so that the next agent gets the
   * rest. Only `/clear` can start a stopped agent. A command also waits until no panel is open, and what comes behind it
   * until the panel of the command closes.
   */
  private _nextSubmissionToRun(): PendingSubmission | undefined {
    const next = this._pendingSubmissions.find((pending) => pending.kind === 'user' || !this._peersHeld)
    if (this._queueHeld || next?.id === this._editedPromptId) return undefined
    const command = next?.kind === 'user' && isCommand(next.input.text) ? next.input.text : undefined
    if (this._panel && this._panel.kind !== 'dev' && (this._queuedPanelOpen || command)) return undefined
    return this._backend.stopped && !/^\/clear\b/iu.test(command ?? '') ? undefined : next
  }

  private async _drainPendingSubmissions(): Promise<void> {
    while (!this._closed && !this._execution && !this._resourceChanging) {
      if (
        !this._pendingSubmissions.some((pending) => pending.kind === 'user') &&
        this._backgroundContinuationPending &&
        this._backend.hasReadyBackgroundResults?.()
      ) {
        return
      }
      const pending = this._nextSubmissionToRun()
      if (!pending) {
        return
      }
      if (pending.kind === 'peer') {
        await this._runPeerMessages()
      } else {
        this._removePending([pending])
        const turn = await this._executeSubmission(pending.input)
        if (!turn && isCommand(pending.input.text)) this._queuedPanelOpen = this._panel !== undefined
        pending.resolve(turn)
      }
    }
  }

  private _resolvePendingSubmissions(): void {
    for (const pending of this._pendingSubmissions.splice(0)) {
      if (pending.kind === 'user') {
        pending.resolve(undefined)
      }
    }
  }

  dismissPanel(): boolean {
    return this._dismissPanel(true)
  }

  private _dismissPanel(abandon: boolean): boolean {
    if (!this._panel || this._resourceChanging || this._panel.kind === 'permission') {
      return false
    }
    if (this._panel.kind === 'tools' && !this._applyBuiltinTools()) {
      return true
    }
    // A dev panel that the developer leaves, rather than one that closes itself, gives up what it waits on.
    if (abandon && this._panel.kind === 'dev')
      this._devCommand(this._panel.command)?.abandon?.(this._devCommandContext())
    this._stopTaskActivity()
    this._panel = this._panelStack.pop()
    this._queuedPanelOpen &&= this._panel !== undefined
    this._emit()
    this._startPendingSubmissions()
    return true
  }

  /** Brings the meter and an open settings panel in line with the current limit. */
  refreshContextWindow(): void {
    if (this._closed || !this._contextWindow) return
    this._refreshSettingsRows()
    this._emit()
    void this._readContextWindow().then((window) => {
      if (this._closed) return
      if (window && this._context.contextWindow !== undefined) {
        this._context = { ...this._context, contextWindow: window.tokens }
      }
      // The provider can report another window than the SDK knows, which moves the slider stops.
      this._refreshSettingsRows()
      this._emit()
    })
  }

  private _refreshSettingsRows(): void {
    // A permission request can cover the settings panel, which must be current when it shows again.
    for (const panel of [this._panel, ...this._panelStack]) {
      if (panel?.kind !== 'settings') continue
      panel.rows = sanitizeRows(this._settingsCategoryRows(panel.settingsCategory ?? DEFAULT_SETTINGS_CATEGORY))
    }
  }

  async setSettings(settings: Partial<ChatSettings>): Promise<boolean> {
    return this._applySettings(settings, 'settings')
  }

  /** Changes the look for the agent. Returns what changed, or the whole look when nothing did. */
  async changeAppearance(input: unknown): Promise<string> {
    const update = parseAppearanceUpdate(input)
    const changed = Object.keys(update).length > 0
    if (changed) {
      await this._setSettings?.(update)
      this.applyExternalSettings({ ...this._settings, ...update })
    }
    const look = Object.entries(appearanceValues(this._settings)).filter(([key]) => !changed || key in update)
    return [...(changed ? ['Applied and saved.'] : []), ...look.map(([key, value]) => `${key}: ${value}`)].join('\n')
  }

  /** Settings already saved outside this chat, applied without writing them back. */
  applyExternalSettings(settings: ChatSettings): void {
    if (this._closed) return
    this._settings = settings
    this._refreshSettingsRows()
    this._emit()
  }

  async activatePanelRow(row: ChatPanelRow): Promise<boolean> {
    if (!this._panel || !row.value || this._resourceChanging) {
      return false
    }
    switch (this._panel.kind) {
      case 'help': {
        const selected = this._panel.rows.find((candidate) => candidate.value === row.value)
        if (!selected) {
          return false
        }
        if (row.value.startsWith('help:command:')) {
          await this.submit(`/${row.value.slice('help:command:'.length)}`)
        } else {
          this._pushPanel({ kind: 'help-detail', title: selected.label, rows: [], body: selected.description })
        }
        return true
      }
      case 'effort':
      case 'models':
        if (row.value.startsWith(AWS_PROFILE_VALUE)) {
          return this._selectAwsProfile(row.value, row.filter)
        }
        if (row.value === SPEED_STANDARD || row.value === SPEED_ULTRAFAST) {
          return this._selectSpeed(row.value === SPEED_ULTRAFAST)
        }
        return row.value.startsWith(EFFORT_VALUE)
          ? this._selectEffort(row.value.slice(EFFORT_VALUE.length))
          : this._selectModel(row.value)
      case 'tasks':
        return this.openTask(readTaskValue(row.value) ?? '')
      case 'permissions':
        return this._updatePermissions(row.value)
      case 'tools':
        return this._toggleBuiltinTool(row.value)
      case 'mcp':
        return row.value.startsWith('mcp:toggle:') ? this._toggleMcpServer(row.value) : false
      case 'settings':
        if (row.value.startsWith('workspace:')) {
          const action = row.value.slice('workspace:'.length)
          if (!this._workspaceAction || !this._runtime.devWorkspace || action !== 'edit') return false
          if (this.busy || this._hasUnresolvedBackgroundTasks()) {
            this._openError('Workspace busy', '', 'Finish or cancel running work before changing this workspace.')
            return false
          }
          this._workspaceAction(action)
          return true
        }
        if (row.value === SETTINGS_SETUP_ACTION) {
          if (!this._requestSetup) {
            return false
          }
          this._requestSetup()
          return true
        }
        return row.value.startsWith('settings:')
          ? this._openSettingsCategory(row.value)
          : this._updateSetting(row.value)
      case 'export':
        if (row.value === 'export:copy-path' || row.value === 'export:copy-command') {
          return this._copyExport(row.value)
        }
        if (row.value === 'export:use-project') {
          return this._useExported()
        }
        if (row.value === EXPORT_TYPESCRIPT || row.value === EXPORT_PYTHON) {
          this._openExportNamePanel(row.value === EXPORT_TYPESCRIPT ? 'typescript' : 'python')
          return true
        }
        if (row.value.startsWith(EXPORT_NAME_PREFIX)) {
          const [language, encodedName = ''] = row.value.slice(EXPORT_NAME_PREFIX.length).split(':')
          if (language !== 'typescript' && language !== 'python') {
            return false
          }
          this._openExportDestinationPanel(language, exportDirectoryName(decodeURIComponent(encodedName)))
          return true
        }
        if (row.value.startsWith(EXPORT_SAVE_DEFAULT_PREFIX) || row.value.startsWith(EXPORT_SAVE_CUSTOM_PREFIX)) {
          const custom = row.value.startsWith(EXPORT_SAVE_CUSTOM_PREFIX)
          const [language, encodedName] = row.value
            .slice((custom ? EXPORT_SAVE_CUSTOM_PREFIX : EXPORT_SAVE_DEFAULT_PREFIX).length)
            .split(':')
          if ((language !== 'typescript' && language !== 'python') || !encodedName) {
            return false
          }
          const name = decodeURIComponent(encodedName)
          if (!custom) {
            return this._exportAgent(language, strandsUserPath('harnesses', name), 'directory')
          }
          const parent = await chooseDirectory(`Choose where to save ${name}`)
          return parent ? this._exportAgent(language, join(parent, name), 'directory') : true
        }
        return false
      case 'permission':
        return this._respondPermission(row.value)
      default:
        return false
    }
  }

  openContextPanel(): void {
    this._openPanel({ kind: 'context', title: 'Context usage', rows: [] })
  }

  refreshConfiguration(resetDiff = false): void {
    if (resetDiff) {
      this._configurationBaseline = undefined
      this._configurationDiffs = undefined
    }
    this._refreshConfiguration(!resetDiff)
    this._emit()
  }

  sessionTarget(reference: string): Promise<SessionTarget | undefined> {
    return this._sessions && this._backend.protocol === 'strands'
      ? this._sessions.resolve(reference)
      : Promise.resolve(undefined)
  }

  sessionResumeBlockReason(): string | undefined {
    if (this.busy) {
      return 'Wait for the current turn and queued work to finish before opening another saved session.'
    }
    if (this._hasUnresolvedBackgroundTasks()) {
      return 'Background work is still running or waiting to be delivered. Finish or cancel it before opening another saved session.'
    }
    return undefined
  }

  private async _rebuildModel(modelId: string): Promise<boolean> {
    if (!this._backend.restartModel) {
      this._openError('model change unavailable', modelId, 'This backend cannot change to this model.')
      return false
    }
    if (this._execution) {
      this._supersedeDeferredModel(modelId)
      this._deferredModelRestart = modelId
      const notice = this._addNotice(
        'running',
        `Model change queued for after the current turn: ${modelDisplayName(modelId)}`
      )
      this._deferredModelNoticeId = notice.id
      this._emit()
      return true
    }
    this._resourceChanging = true
    try {
      const selected = await this._backend.restartModel(modelId)
      this._confirmModelSelection(modelId, selected ?? modelId)
      await this._saveToAgent('model', { model: modelId })
      return true
    } catch (error) {
      // The model can have changed before saving it failed.
      this._refreshRuntime()
      this._openError('model change failed', modelId, modelControlErrorMessage(error, 'model'))
      return false
    } finally {
      this._finishResourceChange()
    }
  }

  private async _saveToAgent(
    option: 'model' | 'effort',
    change: { model?: string; effort?: ProfileEffort }
  ): Promise<void> {
    if (!this._saveAgentOptions) return
    try {
      await this._saveAgentOptions(change)
    } catch (error) {
      this._openError(`${option} kept for this session only`, change[option] ?? option, errorMessage(error))
    }
  }

  private _handleEvent(projector: TurnProjector, event: ChatEvent, turnContext: ChatContextUsage): void {
    if (event.type === 'tasks') {
      this._setTasks(event.tasks)
      return
    }
    if (event.type === 'context') {
      const firstUpdate = Object.keys(turnContext).length === 0
      Object.assign(turnContext, event.usage)
      this._context = firstUpdate ? { ...event.usage } : { ...this._context, ...event.usage }
      return
    }
    if (event.type === 'permission') {
      this._openPermissionPanel(event.request)
      return
    }
    if (event.type === 'notice') {
      this._addNotice('success', event.text, undefined, this._completedTurns.at(-1)?.id)
      return
    }
    projector.handle(event)
    if (event.type === 'toolStart' && isConfigurationTool(event.name)) {
      if (!this._configurationBaseline || this._configurationBaseline.turnId !== this._configurationTurnId()) {
        this._configurationDiffs = undefined
      }
      this._refreshConfiguration()
    } else if (event.type === 'toolResult' && projector.hasTool(isConfigurationTool)) {
      this._refreshConfiguration(true)
    }
  }

  /** Mirrors background MCP connection progress into the snapshot; failures stay visible until /mcp opens. */
  private _watchMcpStartup(): void {
    const startup = this._mcp?.startup
    if (!startup) {
      return
    }
    const refresh = (): void => {
      const progress = startup.progress()
      const settled = progress.connected + progress.failed >= progress.total
      if (!settled) {
        this._mcpStartup = { ...progress, settled: false }
        return
      }
      this._mcpStartup = progress.failed > 0 ? { ...progress, settled: true } : undefined
      this._stopWatchingMcpStartup?.()
      this._stopWatchingMcpStartup = undefined
    }
    refresh()
    if (!this._mcpStartup || this._mcpStartup.settled) {
      return
    }
    this._stopWatchingMcpStartup = startup.subscribe(() => {
      refresh()
      this._emit()
    })
  }

  private _createSnapshot(): ChatSnapshot {
    const activeTurn = this._activeProjector?.snapshot()
    const devJobs = this._devJobs()
    const permissions = this._backend.permissionStatus?.()
    return {
      completedTurns: [...this._completedTurns],
      ...(activeTurn ? { activeTurn } : {}),
      pendingSteering: this._pendingSteering.map(({ input }) =>
        sanitizeTerminalText(typeof input === 'string' ? input : `Message from ${input.from.name}: ${input.body}`)
      ),
      queuedPrompts: this._pendingSubmissions.map((pending) => ({
        id: pending.id,
        prompt: pending.kind === 'peer' ? pending.message.body : pending.input.text,
        ...(pending.kind === 'peer'
          ? {
              source: 'peer' as const,
              from: pending.message.from.name,
            }
          : this._waitingSkills(pending.input.text)),
      })),
      notices: this._notices.map((notice) => ({ ...notice })),
      tasks: this._tasks.map(cloneTask),
      context: { ...this._context },
      status: this._closed ? 'closed' : (this._execution?.phase ?? 'idle'),
      ...(this._execution?.workingWord ? { workingWord: this._execution.workingWord } : {}),
      ...(this._mcpStartup ? { mcpStartup: { ...this._mcpStartup } } : {}),
      ...(this._composerStatus ? { composerStatus: this._composerStatus } : {}),
      ...(this._queueHeld && this._pendingSubmissions.length > 0 ? { queueHeld: true } : {}),
      ...(this._unsent.length > 0 ? { unsent: this._unsent } : {}),
      ...(this._panel ? { panel: makePanel(this._panel.id, this._panel) } : {}),
      ...(this._configuration ? { configuration: this._configuration } : {}),
      ...(this._configurationDiffs ? { configurationDiffs: this._configurationDiffs } : {}),
      runtime: cloneRuntime(this._runtime),
      ...(permissions ? { permissionMode: permissions.mode, permissionPreset: permissionPreset(permissions) } : {}),
      settings: this._settings,
      ...(devJobs.length > 0 ? { devJobs } : {}),
      ...(this._exitCode !== undefined ? { exitCode: this._exitCode } : {}),
    }
  }

  private _emit(): void {
    if (this._quickQuestion && !this._openPanelWithId(this._quickQuestion.panel)) this._cancelQuickQuestion()
    this._snapshot = this._createSnapshot()
    for (const listener of this._listeners) {
      listener()
    }
  }

  private async _handleCommand(input: ChatInputWithAttachments): Promise<void> {
    const prompt = input.text
    const [command = '', ...rest] = prompt.slice(1).trim().split(/\s+/)
    const argument = rest.join(' ')
    switch (command.toLowerCase()) {
      case 'help':
        this._openPanel({
          kind: 'help',
          title: 'Help',
          rows: helpRows(this._backend, {
            sessions: this._sessions !== undefined,
            skills: this._skills !== undefined,
            mcp: this._mcp !== undefined,
            setup: this._requestSetup !== undefined,
            tools: this._builtinTools !== undefined,
            export: this._exportAgentProject !== undefined,
            config: this._configurationSource !== undefined,
            devCommands: this._devCommands.filter(({ hidden }) => !hidden).map((command) => command.spec),
          }),
          searchable: true,
          filters: [
            { id: 'controls', label: 'Controls' },
            { id: 'commands', label: 'Commands' },
            { id: 'tools', label: 'Tools' },
            { id: 'all', label: 'All' },
          ],
        })
        break
      case 'docs': {
        // The opener fails silently without a browser, as over SSH, so the notice carries the link too.
        const notice = this._addNotice('delivered', 'Opening the harness docs:')
        notice.url = HARNESS_DOCS_URL
        this._emit()
        this._openUrl(HARNESS_DOCS_URL)
        break
      }
      case 'qq':
        void this._askQuickQuestion(parseCommandInvocation(prompt)?.argument ?? '')
        break
      case 'context':
        this.openContextPanel()
        break
      case 'compact':
        await this._compactConversation()
        break
      case 'clear':
        await this._clearConversation()
        break
      case 'tasks':
        this._openTasksPanel()
        break
      case 'model':
        await (argument ? this._selectModel(argument) : this.openModelPanel())
        break
      case 'effort':
        if (argument) {
          await this._selectEffort(argument.toLowerCase())
        } else {
          this._openEffortPanel()
        }
        break
      case 'sessions':
        await (argument ? this._handleSessionsCommand(argument) : this._openSessionsPanel())
        break
      case 'rename':
        try {
          await this.renameAgent(argument)
        } catch (error) {
          this._openError('agent rename failed', argument, errorMessage(error))
        }
        break
      case 'skills':
        await this._openSkillsPanel()
        break
      case 'mcp':
        await this._openMcpPanel()
        break
      case 'permissions':
        await this._handlePermissionsCommand(argument)
        break
      case 'settings':
        this._openSettingsCategory(`settings:${DEFAULT_SETTINGS_CATEGORY}`, true)
        break
      case 'config':
        this._openConfigurationPanel(argument)
        break
      case 'setup':
        this._requestSetup?.()
        break
      case 'tools':
        this._openBuiltinToolsPanel()
        break
      case 'export':
        await this._handleExportCommand(parseCommandInvocation(prompt)?.argument ?? '')
        break
      case 'exit':
        this.close()
        break
      default: {
        const devCommand = this._typedDevCommand(command)
        if (devCommand?.skill) {
          const { skill, workflow, unavailable } = devCommand.skill
          const request = skillCommandRequest(devCommand.spec.name, workflow, prompt)
          if ((await this._activateSkillsAndRun([skill], input, request)) === null) {
            this._openError('skill unavailable', `/${devCommand.spec.name}`, unavailable)
          }
          break
        }
        if (devCommand) {
          this._openDevPanel(devCommand)
          break
        }
        const turn = this._isSkillCommand(command) ? await this._activateSkillsAndRun([command], input) : null
        if (turn === null) {
          this._openError('unknown command', `/${command}`, 'Type / to browse commands or use /skills to list skills.')
        }
        break
      }
    }
  }

  private _openBuiltinToolsPanel(): void {
    if (!this._builtinTools) {
      this._openError(
        'tools unavailable',
        '/tools',
        this._project
          ? `This agent is defined in ${this._project.entrypoint}. Edit its tools there.`
          : 'Tool selection is not available in this session.'
      )
      return
    }
    const choices = this._builtinTools.choices()
    this._builtinToolSelection = new Set(choices.filter((choice) => choice.enabled).map((choice) => choice.name))
    this._openPanel({ kind: 'tools', title: 'Tools', rows: builtinToolRows(choices, this._builtinToolSelection) })
  }

  private _openConfigurationPanel(argument: string): void {
    const requested = argument.toLowerCase()
    if (requested && requested !== 'typescript' && requested !== 'python') {
      this._openError('unknown configuration language', argument, 'Use /config, /config typescript, or /config python.')
      return
    }
    this._refreshConfiguration()
    if (!this._configuration) {
      this._openError(
        'configuration unavailable',
        '/config',
        'This connection does not expose editable agent configuration.'
      )
      return
    }
    const language = (requested || this._configuration.preferredLanguage) as ChatConfigurationLanguage
    this._openPanel({
      kind: 'config',
      title: 'Configuration',
      rows: [],
      filters: [
        { id: 'typescript', label: 'TypeScript' },
        { id: 'python', label: 'Python' },
      ],
      configuration: this._configuration,
      language,
    })
  }

  private _toggleBuiltinTool(value: string): boolean {
    if (this._panel?.kind !== 'tools' || !this._builtinTools || !value.startsWith('tools:toggle:')) {
      return false
    }
    const name = decodeURIComponent(value.slice('tools:toggle:'.length))
    if (!this._builtinToolSelection.delete(name)) {
      this._builtinToolSelection.add(name)
    }
    // Keeping the panel id keeps the cursor on the toggled row.
    const rows = builtinToolRows(this._builtinTools.choices(), this._builtinToolSelection)
    this._panel = makePanel(this._panel.id, { kind: 'tools', title: 'Tools', rows })
    this._emit()
    return true
  }

  /** Closing `/tools` applies its selection; returns false when the change is blocked. */
  private _applyBuiltinTools(): boolean {
    const choices = this._builtinTools?.choices() ?? []
    if (choices.every((choice) => choice.enabled === this._builtinToolSelection.has(choice.name))) {
      return true
    }
    if (this.busy || this._hasUnresolvedBackgroundTasks()) {
      this._openError('tools not changed', '/tools', 'Finish or cancel running work, then change tools again.')
      return false
    }
    this._builtinTools?.apply([...this._builtinToolSelection])
    return true
  }

  private _openTasksPanel(): void {
    const tasks = taskRows(this._tasks)
    this._openPanel({
      kind: 'tasks',
      title: `Tasks (${tasks.length})`,
      rows: tasks,
      searchable: true,
    })
  }

  private _openEffortPanel(): void {
    if (this._openEffortPanelIfAvailable()) {
      return
    }
    this._openError('effort unavailable', this._runtime.model, 'This model does not support reasoning effort.')
  }

  private _openEffortPanelIfAvailable(refreshModelNotice?: () => void): boolean {
    const slider = effortSlider(this._backend.listEfforts?.() ?? [])
    if (!slider || slider.disabled) {
      return false
    }
    const ultrafast = this._backend.ultrafast?.()
    this._openPanel({
      kind: 'effort',
      title: 'Effort',
      ...(refreshModelNotice ? { refreshModelNotice } : {}),
      rows: [],
      slider,
      ...(ultrafast === undefined ? {} : { ultrafast }),
      body: `${modelDisplayName(this._runtime.model)}\n${this._runtime.model}`,
    })
    return true
  }

  private _selectAwsProfile(value: string, filter = 'all'): boolean {
    const panel = this._panel
    if (panel?.kind !== 'models' || !panel.awsProfile || !this._awsProfile) return false
    const profile = panel.awsProfile
    if (value === AWS_PROFILE_TOGGLE) {
      this._panel = { ...panel, awsProfile: { ...profile, open: !profile.open } }
      this._emit()
      return true
    }
    const selected = profile.options.find((option) => value === awsProfileValue(option.value))
    if (!selected) return false
    // Choosing can reload the agent, which keeps this panel on screen, so its list closes first.
    this._panel = { ...panel, focusModels: filter, awsProfile: { ...profile, open: false } }
    this._emit()
    if (selected.value !== profile.value) {
      if (this.busy || this._hasUnresolvedBackgroundTasks()) {
        this._openError('AWS profile change blocked', selected.label, 'Finish or cancel running work first.')
        return false
      }
      try {
        this._awsProfile.select(selected.value)
      } catch (error) {
        this._openError('AWS profile change failed', selected.label, errorMessage(error))
        return false
      }
    }
    return true
  }

  async openModelPanel(focusModels?: string): Promise<void> {
    if (!this._backend.listModels) {
      this._openError('models unavailable', this._runtime.model, 'This backend does not expose model selection.')
      return
    }
    const loading = this._openPanel({ kind: 'models', title: 'Models', rows: [], loading: true })
    try {
      const models = await this._backend.listModels()
      if (this._panel?.id !== loading.id) {
        return
      }
      this._openPanel({
        kind: 'models',
        title: `Models (${models.length})`,
        rows: modelRows(models, this._runtime.model),
        searchable: true,
        filters: modelFilters(
          models.map((model) => model.catalog).filter((catalog): catalog is string => !!catalog),
          this._backend.protocol
        ),
        body: `${modelDisplayName(this._runtime.model)}\n${this._runtime.model}`,
        ...(focusModels ? { focusModels } : {}),
        ...(this._awsProfile ? { awsProfile: this._awsProfile.get() } : {}),
      })
    } catch (error) {
      if (this._panel?.id === loading.id) {
        this._openError('model discovery failed', this._runtime.model, errorMessage(error))
      }
    }
  }

  private async _selectModel(modelId: string): Promise<boolean> {
    if (!this._backend.switchModel && !this._backend.restartModel) {
      this._openError('model switch unavailable', modelId, 'This backend does not expose model selection.')
      return false
    }
    let mode: 'live' | 'restart'
    try {
      mode = this._backend.modelChangeMode?.(modelId) ?? (this._backend.switchModel ? 'live' : 'restart')
    } catch (error) {
      this._openError('model change failed', modelId, modelControlErrorMessage(error, 'model'))
      return false
    }
    if (mode === 'restart') {
      if (this._hasUnresolvedBackgroundTasks()) {
        this._openError(
          'model change blocked',
          modelId,
          'Background work is still running or waiting to be delivered. Finish or cancel it before changing models.'
        )
        return false
      }
      return this._rebuildModel(modelId)
    }
    this._resourceChanging = true
    try {
      const selected = await this._backend.switchModel!(modelId)
      this._supersedeDeferredModel(modelId)
      this._confirmModelSelection(modelId, selected ?? modelId)
      await this._saveToAgent('model', { model: modelId })
      return true
    } catch (error) {
      // The model can have changed before saving it failed.
      this._refreshRuntime()
      this._openError('model switch failed', modelId, modelControlErrorMessage(error, 'model'))
      return false
    } finally {
      this._finishResourceChange()
    }
  }

  private _supersedeDeferredModel(modelId: string): void {
    const superseded = this._deferredModelRestart
    const notice = this._notices.find((candidate) => candidate.id === this._deferredModelNoticeId)
    this._deferredModelRestart = undefined
    this._deferredModelNoticeId = undefined
    if (!superseded || !notice) return
    notice.status = 'delivered'
    notice.text = `Model change to ${modelDisplayName(superseded)} superseded by ${modelDisplayName(modelId)}`
  }

  private _confirmModelSelection(modelId: string, selected: string, queued?: ChatNotice): void {
    this._context = {}
    this._refreshRuntime(selected)
    const prefix = this._execution && !queued ? 'For the next model call: ' : ''
    const model = prefix + modelDisplayName(selected)
    const notice = queued ?? this._addNotice('delivered', '')
    notice.status = 'delivered'
    let context = this._backend.contextWindowInfo ? undefined : 'Context window unknown'
    let effort: string | undefined
    let speed: string | undefined
    const render = (): void => {
      notice.text = sanitizeTerminalText([model, effort, speed, context].filter(Boolean).join(' · '))
    }
    const refreshEffort = (): void => {
      effort = this._runtime.effort ? `${this._runtime.effort} effort` : undefined
      speed = this._runtime.ultrafast ? 'Ultrafast' : undefined
      render()
    }
    refreshEffort()
    if (this._backend.contextWindowInfo) {
      void this._readContextWindow().then((window) => {
        if (this._closed) return
        context = window ? formatContextWindow(window) : 'Context window unknown'
        render()
        this._emit()
      })
    }
    this._updateOpenModelPanel(modelId)
    this._openEffortPanelIfAvailable(refreshEffort)
    this._emit()
  }

  private async _readContextWindow(): Promise<ChatContextWindow | undefined> {
    try {
      return await this._backend.contextWindowInfo?.()
    } catch {
      // Model selection has already succeeded if optional provider metadata is unavailable.
      return undefined
    }
  }

  private async _selectSpeed(enabled: boolean): Promise<boolean> {
    // Shown before it is saved, because the next key switches away from the speed on screen.
    if (this._panel?.kind === 'effort') this._panel = { ...this._panel, ultrafast: enabled }
    this._emit()
    try {
      await this._backend.setUltrafast?.(enabled)
    } catch (error) {
      this._openError('speed change failed', '', errorMessage(error))
      return false
    }
    this._refreshRuntime()
    if (this._panel?.kind === 'effort') this._panel.refreshModelNotice?.()
    this._emit()
    return true
  }

  private async _selectEffort(effort: string): Promise<boolean> {
    if (!this._backend.setEffort) {
      this._openError('effort unavailable', effort, 'This backend does not expose reasoning effort.')
      return false
    }
    if (this._hasUnresolvedBackgroundTasks()) {
      this._openError(
        'effort change blocked',
        effort,
        'Background work is still running or waiting to be delivered. Finish or cancel it before rebuilding the agent.'
      )
      return false
    }
    this._resourceChanging = true
    try {
      const selected = await this._backend.setEffort(effort)
      this._context = {}
      this._refreshRuntime()
      if (this._panel?.kind === 'effort') {
        if (selected !== undefined) this._panel.refreshModelNotice?.()
        this._panel = {
          ...this._panel,
          slider: {
            ...this._panel.slider,
            options: this._panel.slider.options.map(({ active: _active, ...option }) => ({
              ...option,
              ...(option.id === effort ? { active: true } : {}),
            })),
          },
        }
      }
      this._emit()
      if (selected !== undefined) await this._saveToAgent('effort', { effort: profileEffort(effort) })
      return selected !== undefined
    } catch (error) {
      this._openError('effort change failed', effort, modelControlErrorMessage(error, 'effort'))
      return false
    } finally {
      this._finishResourceChange()
    }
  }

  private async _openSessionsPanel(): Promise<void> {
    const sessionsRuntime = this._sessions
    if (!sessionsRuntime || this._backend.protocol !== 'strands') {
      this._openError('sessions unavailable', 'sessions', 'Saved sessions are not available for this backend.')
      return
    }
    if (this._sessionCache) {
      const panel = this._showSessionsPanel(this._sessionCache)
      void this._refreshSessionsPanel(sessionsRuntime, panel.id)
      return
    }
    const loading = this._openPanel({
      kind: 'sessions',
      title: 'Sessions',
      rows: [],
      filters: [{ id: 'all', label: 'All' }],
      loading: true,
    })
    await this._refreshSessionsPanel(sessionsRuntime, loading.id)
  }

  private async _refreshSessionsPanel(sessionsRuntime: ChatSessionRuntime, panelId: string): Promise<void> {
    const generation = this._sessionGeneration
    try {
      const sessions = await this._listSessions(sessionsRuntime)
      if (generation !== this._sessionGeneration || this._panel?.id !== panelId) {
        return
      }
      this._showSessionsPanel(sessions, this._panel.loading ? undefined : panelId)
    } catch (error) {
      if (generation === this._sessionGeneration && this._panel?.id === panelId && !this._sessionCache) {
        this._openError('session discovery failed', sessionsRuntime.directory, errorMessage(error))
      }
    }
  }

  private _listSessions(sessionsRuntime: ChatSessionRuntime): Promise<SessionList> {
    if (this._sessionRefresh) {
      return this._sessionRefresh
    }
    const generation = this._sessionGeneration
    const refresh = sessionsRuntime.list().then((sessions) => {
      if (generation === this._sessionGeneration) {
        this._sessionCache = sessions
      }
      return sessions
    })
    this._sessionRefresh = refresh
    const clearRefresh = (): void => {
      if (this._sessionRefresh === refresh) {
        this._sessionRefresh = undefined
      }
    }
    void refresh.then(clearRefresh, clearRefresh)
    return refresh
  }

  private _showSessionsPanel(sessions: SessionList, panelId?: string): ChatPanel {
    const rows = sessionRows(sessions)
    const filters = sessionFilters(sessions)
    if (!panelId) {
      return this._openPanel({
        kind: 'sessions',
        title: `Sessions (${sessions.length})`,
        rows,
        searchable: true,
        filters,
      })
    }
    const panel = this._makePanel({
      kind: 'sessions',
      title: `Sessions (${sessions.length})`,
      rows,
      searchable: true,
      filters,
    })
    this._panel = { ...panel, id: panelId }
    this._emit()
    return this._panel
  }

  private _invalidateSessions(): void {
    this._sessionGeneration++
    this._sessionRefresh = undefined
  }

  private async _handleSessionsCommand(argument: string): Promise<void> {
    const rename = /^rename(?:\s+([\s\S]+))?$/i.exec(argument)
    if (!rename) {
      this._openError('sessions command failed', `/sessions ${argument}`, 'Use /sessions or /sessions rename [name].')
      return
    }
    const name = rename[1] ?? ''
    if (!this._sessions?.renameCurrent || this._backend.protocol !== 'strands') {
      this._openError('session rename unavailable', name, 'The current backend does not expose a file-backed session.')
      return
    }
    this._sessionNaming?.abort()
    if (!name) {
      void this._generateSessionName()
      return
    }
    this._resourceChanging = true
    try {
      const renamed = await this._renameSession(name, this._sessions.current)
      this._runtime.session = renamed.name
      this._runtime.sessionName = renamed.name
      this._invalidateSessions()
      this._sessionCache = this._sessionCache?.map((session) =>
        session.active ? { ...session, name: renamed.name } : session
      )
      await this._openSessionsPanel()
    } catch (error) {
      this._openError('session rename failed', name, errorMessage(error))
    } finally {
      this._finishResourceChange()
    }
  }

  /** The panel, also while a permission request covers it. */
  private _openPanelWithId(id: string): ChatPanel | undefined {
    return [this._panel, ...this._panelStack].find((panel) => panel?.id === id)
  }

  private _cancelQuickQuestion(): void {
    this._quickQuestion?.request.abort()
    this._quickQuestion = undefined
  }

  private async _askQuickQuestion(question: string): Promise<void> {
    if (!question) {
      this._openError(
        'question required',
        '/qq',
        'Write the question behind the command, as in /qq what is left to do?'
      )
      return
    }
    if (!this._backend.answerQuickQuestion) {
      this._openError('quick question unavailable', '/qq', 'This connection cannot answer beside the conversation.')
      return
    }
    const { id } = this._openPanel({ kind: 'question', title: oneLine(question), rows: [], answer: 'pending' })
    const request = new AbortController()
    this._quickQuestion = { panel: id, request }
    const show = (answer: NonNullable<ChatDetailPanel['answer']>, text: string): void => {
      const panel = this._openPanelWithId(id)
      if (request.signal.aborted || panel?.kind !== 'question') return
      Object.assign(panel, { answer, body: sanitizeTerminalText(text) })
      this._emit()
    }
    try {
      const active = this._activeProjector
      const work = active && { turn: active.snapshot(), elapsedMs: active.elapsedMs }
      const prompt = quickQuestionPrompt(question, work)
      const answer = await this._backend.answerQuickQuestion(prompt, request.signal, (text) => show('pending', text))
      show('complete', answer)
    } catch (error) {
      const message = errorMessage(error)
      const failure = this._turnFailure(message)
      show('failed', failure === 'other' ? message : `${message}\n\n${TURN_FAILURE_GUIDANCE[failure]}.`)
    } finally {
      if (this._quickQuestion?.request === request) this._quickQuestion = undefined
    }
  }

  private async _generateSessionName(): Promise<void> {
    if (!this._backend.generateSessionName || !this._sessions?.current) {
      this._openError('session rename unavailable', '/sessions rename', 'Use /sessions rename <name> on this backend.')
      return
    }
    const sessionId = this._sessions.current
    const request = new AbortController()
    this._sessionNaming = request
    const notice = this._addNotice('running', 'Generating session name')
    this._emit()
    try {
      const name = await this._backend.generateSessionName(request.signal)
      request.signal.throwIfAborted()
      const renamed = await this._renameSession(name, sessionId, request.signal)
      request.signal.throwIfAborted()
      this._runtime.session = renamed.name
      this._runtime.sessionName = renamed.name
      this._invalidateSessions()
      this._sessionCache = undefined
      notice.status = 'success'
      notice.text = `Session renamed: ${renamed.name}`
      if (this._panel?.kind === 'sessions') {
        await this._openSessionsPanel()
      }
    } catch (error) {
      notice.status = request.signal.aborted ? 'delivered' : 'error'
      notice.text = request.signal.aborted
        ? 'Session naming cancelled'
        : `Session rename failed: ${errorMessage(error)}`
    } finally {
      if (this._sessionNaming === request) {
        this._sessionNaming = undefined
      }
      this._emit()
    }
  }

  private _renameSession(
    name: string,
    sessionId: string | undefined,
    signal?: AbortSignal
  ): Promise<{ sessionId: string; name: string }> {
    const sessions = this._sessions
    const renameCurrent = sessions?.renameCurrent?.bind(sessions)
    if (!sessions || !renameCurrent) {
      return Promise.reject(new Error('The current backend does not expose a file-backed session.'))
    }
    const renamed = this._sessionRename.then(() => {
      signal?.throwIfAborted()
      if (sessions.current !== sessionId) {
        throw new Error('The active session changed before it could be renamed.')
      }
      return renameCurrent(name)
    })
    this._sessionRename = renamed.catch(() => undefined)
    return renamed
  }

  private async _openSkillsPanel(): Promise<void> {
    if (!this._skills || this._backend.protocol !== 'strands') {
      this._openError('skills unavailable', 'skills', 'No skills runtime is configured for this backend.')
      return
    }
    const loading = this._openPanel({ kind: 'skills', title: 'Skills', rows: [], loading: true })
    try {
      const skills = await this._listSkills()
      if (this._panel?.id !== loading.id) {
        return
      }
      this._rememberSkills(skills)
      this._openPanel({
        kind: 'skills',
        title: `Skills (${skills.length})`,
        rows: skillRows(skills),
        searchable: skills.length > 0,
      })
    } catch (error) {
      if (this._panel?.id === loading.id) {
        this._openError('skill discovery failed', 'skills', errorMessage(error))
      }
    }
  }

  /** Runs the text with the skills it names, or returns null when there is none of them. */
  private async _activateSkillsAndRun(
    names: readonly string[],
    { text, attachments }: ChatInputWithAttachments,
    request?: string
  ): Promise<ChatTurn | null | undefined> {
    if (!this._skills || this._backend.protocol !== 'strands') {
      return null
    }
    this._resourceChanging = true
    const activations = new Map<string, SkillActivation>()
    let current = ''
    try {
      for (current of new Set(names.map((name) => this._skillName(name)))) {
        const activation = await this._skills.activate(current)
        if (!activation) continue
        const { skill } = activation
        this._skillNames.add(skill.name.toLowerCase())
        this._skillDetails.set(skill.name, skill)
        activations.set(skill.name, activation)
      }
      if (activations.size === 0) return null
      const skills = [...activations.values()].map(({ skill, content }) => ({ name: skill.name, content }))
      const message = request ?? (isCommand(text) ? text : withScreenContext(text, this._screenContext()))
      // Start this submission before releasing queued work.
      this._resourceChanging = false
      return this._runPrompt({ text: skillActivation(skills, message), attachments }, text, [...activations.keys()])
    } catch (error) {
      this._openError('skill activation failed', current, errorMessage(error))
      return undefined
    } finally {
      this._finishResourceChange()
    }
  }

  /** The skill as it is listed: a message may write it in another case, which a Python agent does not find. */
  private _skillName(typed: string): string {
    if (this._skillDetails.has(typed)) return typed
    return [...this._skillDetails.keys()].find((name) => name.toLowerCase() === typed.toLowerCase()) ?? typed
  }

  private async _compactConversation(): Promise<void> {
    if (!this._backend.compact) {
      this._openError('compaction unavailable', 'compact', 'This backend cannot compact its conversation.')
      return
    }
    if (this._hasUnresolvedBackgroundTasks()) {
      this._openError(
        'compaction blocked',
        'compact',
        'Background work is still running or waiting to be delivered. Finish or cancel it before compacting.'
      )
      return
    }
    this._resourceChanging = true
    this._composerStatus = 'Compacting context...'
    this._panel = undefined
    this._panelStack.length = 0
    this._emit()
    try {
      const context = await this._backend.compact()
      if (context) {
        this._context = { ...context }
        this._addNotice('success', 'Compacted older conversation context into a summary')
      } else {
        this._addNotice('delivered', 'Nothing to compact yet')
      }
    } catch (error) {
      this._openError('compaction failed', 'compact', errorMessage(error))
    } finally {
      this._composerStatus = undefined
      this._finishResourceChange()
    }
  }

  private async _clearConversation(): Promise<void> {
    if (!this._backend.clear) {
      this._clearFailed('clear unavailable', 'This backend cannot start a fresh conversation.')
      return
    }
    if (this._hasUnresolvedBackgroundTasks()) {
      this._clearFailed(
        'clear blocked',
        'Background work is still running or waiting to be delivered. Finish or cancel it before clearing.'
      )
      return
    }
    this._sessionNaming?.abort()
    this._resourceChanging = true
    this._composerStatus = 'Starting fresh conversation...'
    this._panel = undefined
    this._panelStack.length = 0
    this._emit()
    try {
      await this._backend.clear()
      this._stopWatchingUsage()
      this._completedTurns = []
      this._failedTurns = []
      this._notices = []
      this._tasks = []
      this._context = {}
      this._nextTurn = 1
      this._taskBaselineReady = false
      this._backgroundContinuationPending = false
      this._attemptedBackgroundGeneration = undefined
      this._stopTaskActivity()
      this._runtime.session = this._backend.info?.().sessionId ?? 'in-memory'
      delete this._runtime.sessionName
      this._invalidateSessions()
      this._sessionCache = undefined
      this._refreshRuntime()
      if (this.name !== this._backend.name && this._sessions?.current) {
        try {
          await this._sessions.renameAgent?.(this.name)
        } catch (error) {
          this._addNotice('error', `Conversation cleared; agent name could not be saved: ${errorMessage(error)}`)
        }
      }
      this._panel = undefined
      this._panelStack.length = 0
      this._emit()
    } catch (error) {
      this._clearFailed('clear failed', errorMessage(error))
    } finally {
      this._composerStatus = undefined
      this._finishResourceChange()
    }
  }

  openSkillDetail(name: string): boolean {
    const skill = this._skillDetails.get(name)
    if (!skill) {
      return false
    }
    this._pushPanel({
      kind: 'detail',
      title: `Skill: ${skill.name}`,
      rows: skillDetailRows(skill),
      body: skill.instructions || '(No instructions.)',
    })
    return true
  }

  openMcpDetail(name: string): boolean {
    const server = this._mcpDetails.get(name)
    if (!server || this._resourceChanging || this._closed) {
      return false
    }
    const failure =
      server.state === 'failed'
        ? mcpFailure({ ...server, canRetry: this._mcp?.setEnabled !== undefined && server.canRetry !== false })
        : undefined
    this._pushPanel({
      kind: 'detail',
      title: `MCP: ${server.name}`,
      rows: [
        ...(failure
          ? [
              { label: 'Problem', description: failure.summary },
              { label: 'Next step', description: failure.guidance },
              ...(this._mcp?.setEnabled && server.canRetry !== false
                ? [
                    {
                      label: 'Retry',
                      description:
                        'Esc back, then Ctrl+R retries with the loaded settings. It does not reread configuration.',
                    },
                  ]
                : []),
            ]
          : [{ label: 'Status', description: server.state }]),
        ...(server.source ? [{ label: 'Source', description: server.source }] : []),
        { label: 'Transport', description: server.transport },
        { label: 'Target', description: server.target },
      ],
      body: [
        ...(server.error ? [`Full error\n${server.error}`] : []),
        ...(this._mcp?.warnings.length ? [`Configuration warnings\n${this._mcp.warnings.join('\n')}`] : []),
      ].join('\n\n'),
    })
    return true
  }

  async retryMcpServer(name: string): Promise<boolean> {
    const server = this._mcpDetails.get(name)
    if (
      !server ||
      server.canRetry === false ||
      (server.state !== 'failed' && server.state !== 'disconnected') ||
      this._panel?.kind !== 'mcp'
    ) {
      return false
    }
    return this._setMcpServerEnabled(name, true, false)
  }

  private _mcpPanel(servers: readonly McpServerInfo[]): Extract<NewChatPanel, { kind: 'mcp' }> {
    this._mcpDetails.clear()
    for (const server of servers) {
      this._mcpDetails.set(server.name, server)
    }
    const toggles = this._mcp?.setEnabled !== undefined
    return {
      kind: 'mcp',
      title: `MCP servers (${servers.length})`,
      rows: mcpRows(servers, toggles),
      retryable: toggles
        ? servers
            .filter(
              (server) => server.canRetry !== false && (server.state === 'failed' || server.state === 'disconnected')
            )
            .map(({ name }) => name)
        : [],
      ...mcpOptions(servers, this._mcp?.paths ?? [], this._mcp?.warnings ?? []),
    }
  }

  private async _openMcpPanel(): Promise<void> {
    if (!this._mcp) {
      this._openError('MCP unavailable', 'mcp', 'No MCP runtime is configured.')
      return
    }
    // The panel shows every failure, so the composer reminder is done.
    if (this._mcpStartup?.settled) {
      this._mcpStartup = undefined
    }
    const loading = this._openPanel({ kind: 'mcp', title: 'MCP servers', rows: [], loading: true })
    try {
      const servers = await this._mcp.list(true)
      if (this._panel?.id !== loading.id) {
        return
      }
      this._openPanel(this._mcpPanel(servers))
    } catch (error) {
      if (this._panel?.id === loading.id) {
        this._openError('MCP connection failed', 'mcp', errorMessage(error))
      }
    }
  }

  private async _toggleMcpServer(value: string): Promise<boolean> {
    const name = decodeURIComponent(value.slice('mcp:toggle:'.length))
    const server = this._mcpDetails.get(name)
    if (!server) {
      return false
    }
    return this._setMcpServerEnabled(name, server.state === 'disabled', true)
  }

  private async _setMcpServerEnabled(name: string, enable: boolean, persist: boolean): Promise<boolean> {
    if (!this._mcp?.setEnabled || this.busy || this._closed) {
      return false
    }
    const panelId = this._panel?.id
    this._resourceChanging = true
    this._composerStatus = `${enable ? 'Connecting' : 'Disconnecting'} ${sanitizeTerminalText(name)}...`
    this._emit()
    try {
      const failure = await this._mcp.setEnabled(name, enable)
      if (persist) {
        const disabled = new Set(this._settings.disabledMcpServers)
        if (enable) {
          disabled.delete(name)
        } else {
          disabled.add(name)
        }
        this._settings = { ...this._settings, disabledMcpServers: [...disabled] }
        await this._setSettings?.({ disabledMcpServers: [...disabled] })
      }
      if (failure) {
        this._addNotice('error', `${name}: ${failure}`)
      }
      const servers = await this._mcp.list(true)
      if (this._panel?.kind === 'mcp' && this._panel.id === panelId && !this._closed) {
        this._panel = makePanel(this._panel.id, this._mcpPanel(servers))
      }
    } catch (error) {
      this._addNotice('error', `${name}: ${errorMessage(error)}`)
    } finally {
      this._composerStatus = undefined
      this._finishResourceChange()
    }
    return true
  }

  private async _handlePermissionsCommand(argument: string): Promise<void> {
    if (!argument) {
      this._openPermissionsPanel()
      return
    }
    const normalized = argument.toLowerCase()
    if (normalized === 'default' || normalized === 'bypass' || normalized === 'bypasspermissions') {
      await this._setPermissionMode(normalized === 'default' ? 'default' : 'bypassPermissions')
      return
    }
    this._openError(
      'unknown permission mode',
      argument,
      'Use /permissions, /permissions default, or /permissions bypass.'
    )
  }

  private _openPermissionsPanel(refresh = false): void {
    const status = this._backend.permissionStatus?.()
    if (
      !status ||
      !this._backend.setPermissionMode ||
      !this._backend.allowPermission ||
      !this._backend.removeAllowedPermission
    ) {
      this._openError(
        'permissions unavailable',
        this._backend.name,
        'Permission configuration is available only for the built-in Strands backend.'
      )
      return
    }
    if (!refresh || !this._permissionPreset) {
      this._permissionPreset = permissionPreset(status)
    }
    const panel = {
      kind: 'permissions',
      title: 'Permissions',
      searchable: true,
      rows: permissionSettingsRows(status, this._runtime.tools, this._permissionPreset),
      slider: permissionSettingsSlider(this._permissionPreset),
    } satisfies NewChatPanel
    if (refresh && this._panel?.kind === 'permissions') {
      const currentId = this._panel.id
      this._panel = { ...this._makePanel(panel), id: currentId }
      this._emit()
      return
    }
    this._openPanel(panel)
  }

  private async _updatePermissions(value: string): Promise<boolean> {
    const [prefix, action, encodedValue] = value.split(':')
    if (prefix !== 'permissions' || !action || !encodedValue) {
      return false
    }
    if (action === 'preset' && (encodedValue === 'ask' || encodedValue === 'bypass' || encodedValue === 'custom')) {
      return this._setPermissionPreset(encodedValue)
    }
    if (action === 'deny') {
      return this._removeDeniedPermission(decodeURIComponent(encodedValue))
    }
    if (
      action !== 'tool' ||
      !this._backend.allowPermission ||
      !this._backend.removeAllowedPermission ||
      !this._backend.permissionStatus
    ) {
      return false
    }
    const toolName = decodeURIComponent(encodedValue)
    try {
      const allowed = this._backend.permissionStatus()?.allowedTools.includes(toolName) ?? false
      if (allowed) {
        await this._backend.removeAllowedPermission(toolName)
      } else {
        await this._backend.allowPermission(toolName)
      }
      this._permissionPreset = 'custom'
      this._openPermissionsPanel(true)
      return true
    } catch (error) {
      this._openError('permission update failed', toolName, errorMessage(error))
      return false
    }
  }

  private async _removeDeniedPermission(rule: string): Promise<boolean> {
    if (!this._backend.removeDeniedPermission) {
      return false
    }
    try {
      await this._backend.removeDeniedPermission(rule)
      this._openPermissionsPanel(true)
      return true
    } catch (error) {
      this._openError('permission update failed', rule, errorMessage(error))
      return false
    }
  }

  private async _setPermissionPreset(preset: ChatPermissionPreset): Promise<boolean> {
    const status = this._backend.permissionStatus?.()
    if (!status || !this._backend.setPermissionMode || !this._backend.removeAllowedPermission) {
      this._openError(
        'permissions unavailable',
        this._backend.name,
        'Permission configuration is available only for the built-in Strands backend.'
      )
      return false
    }
    try {
      if (preset === 'ask') {
        for (const toolName of status.allowedTools) {
          await this._backend.removeAllowedPermission(toolName)
        }
      }
      const mode = preset === 'bypass' ? 'bypassPermissions' : 'default'
      await this._backend.setPermissionMode(mode)
      this._permissionPreset = preset
      this._openPermissionsPanel(true)
      return true
    } catch (error) {
      this._openError('permission update failed', preset, errorMessage(error))
      return false
    }
  }

  private async _setPermissionMode(mode: ChatPermissionMode): Promise<boolean> {
    if (!this._backend.setPermissionMode) {
      this._openError(
        'permissions unavailable',
        this._backend.name,
        'Permission configuration is available only for the built-in Strands backend.'
      )
      return false
    }
    try {
      await this._backend.setPermissionMode(mode)
      this._permissionPreset = undefined
      this._openPermissionsPanel(true)
      return true
    } catch (error) {
      this._openError('permission update failed', mode, errorMessage(error))
      return false
    }
  }

  private async _handleExportCommand(argument: string): Promise<void> {
    if (!argument) {
      this._openExportPanel()
      return
    }
    const match = /^(\S+)\s+([\s\S]+)$/u.exec(argument)
    const language = match?.[1]?.toLowerCase()
    const destination = unquote(match?.[2]?.trim() ?? '')
    if ((language !== 'typescript' && language !== 'python') || !destination.trim()) {
      this._openError('Export arguments required', '/export', 'Usage: /export <typescript|python> <path.zip>')
      return
    }
    await this._exportAgent(language, resolve(this._runtime.cwd, expandHome(destination)))
  }

  private _openExportPanel(): void {
    if (!this._exportAgentProject) {
      this._openError('export unavailable', '/export', 'This connection cannot export an agent project.')
      return
    }
    this._exportedPath = undefined
    this._openPanel({
      kind: 'export',
      title: `Export ${this._backend.name}`,
      rows: [
        {
          label: 'Python',
          description: 'strands-harness project',
          value: EXPORT_PYTHON,
        },
        {
          label: 'TypeScript',
          description: '@strands-agents/harness project',
          value: EXPORT_TYPESCRIPT,
        },
      ].filter((row) => !this._project || row.value === `export:${this._project.language}`),
      body: this._project
        ? 'Export a separate copy of these source files.'
        : 'Export a copy, including pending agent changes.',
    })
  }

  private _openExportNamePanel(language: ChatConfigurationLanguage): void {
    const defaultName = exportDirectoryName(this._backend.name)
    this._pushPanel({
      kind: 'export',
      title: 'Name exported folder',
      rows: [],
      searchable: true,
      nameInput: { language, defaultName },
      body: 'Choose a folder name for this copy.',
    })
  }

  private _openExportDestinationPanel(language: ChatConfigurationLanguage, name: string): void {
    const encodedName = encodeURIComponent(name)
    this._pushPanel({
      kind: 'export',
      title: `Save ${language === 'typescript' ? 'TypeScript' : 'Python'} copy`,
      rows: [
        {
          label: 'Default folder',
          description: `~/.strands/harnesses/${name}`,
          value: `${EXPORT_SAVE_DEFAULT_PREFIX}${language}:${encodedName}`,
        },
        {
          label: canUseNativePicker() ? 'Choose parent folder' : 'Custom path',
          description: canUseNativePicker() ? `Browse and save as ${name}` : `/export ${language} <path.zip>`,
          ...(canUseNativePicker() ? { value: `${EXPORT_SAVE_CUSTOM_PREFIX}${language}:${encodedName}` } : {}),
        },
      ],
      body: 'Choose where to save this copy.',
    })
  }

  private async _exportAgent(
    language: ChatConfigurationLanguage,
    destination?: string,
    output: AgentProjectOutput = 'zip'
  ): Promise<boolean> {
    if (!this._exportAgentProject) {
      return false
    }
    if (this._project && language !== this._project.language) {
      this._openError(
        'export failed',
        language,
        `This agent is authored in ${this._project.language}; export it in the same language to preserve its code.`
      )
      return false
    }
    this._resourceChanging = true
    try {
      const path =
        output === 'zip'
          ? await this._exportAgentProject(language, destination)
          : await this._exportAgentProject(language, destination, output)
      if (path) {
        this._exportedPath = path
        const switchable = output === 'directory' && this._useExportedProject !== undefined
        this._openPanel({
          kind: 'export',
          title: 'Export complete',
          rows: [
            ...(switchable
              ? [
                  {
                    label: 'Use for this session',
                    description: 'Edits reload this session',
                    value: 'export:use-project',
                  },
                ]
              : []),
            { label: 'Copy path', description: path, value: 'export:copy-path' },
            { label: 'Copy launch command', description: agentLaunchCommand(path), value: 'export:copy-command' },
          ],
          body: 'Saved a copy. No automatic updates.',
        })
      } else if (destination === undefined && output === 'zip') {
        this._openError('Export path required', '/export', `Use /export ${language} <path.zip> to save this agent.`)
      }
      return path !== undefined
    } catch (error) {
      this._openError('export failed', language, errorMessage(error))
      return false
    } finally {
      this._finishResourceChange()
    }
  }

  private _useExported(): boolean {
    if (!this._exportedPath || !this._useExportedProject || this._panel?.kind !== 'export') {
      return false
    }
    if (this.busy || this._hasUnresolvedBackgroundTasks()) {
      this._openError('switch failed', this._exportedPath, 'Finish or cancel running work before switching projects.')
      return true
    }
    this._useExportedProject(this._exportedPath)
    return true
  }

  private async _copyExport(action: 'export:copy-path' | 'export:copy-command'): Promise<boolean> {
    if (!this._exportedPath || this._panel?.kind !== 'export') {
      return false
    }
    const panel = this._panel
    const text = action === 'export:copy-path' ? this._exportedPath : agentLaunchCommand(this._exportedPath)
    let copied = false
    try {
      copied = await this._copyText(text)
    } catch {
      // Clipboard failures are reflected on the selected row.
    }
    if (this._panel === panel) {
      this._panel = {
        ...panel,
        rows: panel.rows.map((row) =>
          row.value === action
            ? {
                ...row,
                description: `${copied ? 'Copied' : 'Copy failed'} · ${sanitizeTerminalText(text)}`,
                badge: { text: copied ? 'Copied' : 'Copy failed', tone: copied ? 'success' : 'danger' },
              }
            : row
        ),
      }
      this._emit()
    }
    return copied
  }

  private async _updateSetting(setting: string): Promise<boolean> {
    if (this._panel?.kind !== 'settings') {
      return false
    }
    if (setting.startsWith(`${CONTEXT_WINDOW_SETTING}=`)) {
      return this._setContextWindowLimit(setting.slice(CONTEXT_WINDOW_SETTING.length + 1))
    }
    const update = parseSettingUpdate(setting, this._settings)
    if (!update) {
      return false
    }
    return this._applySettings(update, setting.split('=')[0]!)
  }

  private async _applySettings(update: Partial<ChatSettings>, setting: string): Promise<boolean> {
    // A dialog or a dev command can save a setting during another change, which then still has to end itself.
    const alone = !this._resourceChanging
    this._resourceChanging = true
    try {
      await this._setSettings?.(update)
      this._settings = globalThis.structuredClone({ ...this._settings, ...update })
      this._refreshSettingsRows()
      return true
    } catch (error) {
      this._openError('setting update failed', setting, errorMessage(error))
      return false
    } finally {
      if (alone) this._finishResourceChange()
      else this._emit()
    }
  }

  /** The limit applies before it is saved, so a drag across several stops never drops one. */
  private async _setContextWindowLimit(stop: string): Promise<boolean> {
    if (!this._contextWindow) return false
    try {
      await this._contextWindow.save(contextWindowStopLimit(stop))
      return true
    } catch (error) {
      this._openError('setting update failed', 'context window limit', errorMessage(error))
      return false
    }
  }

  private _settingsCategoryRows(category: SettingsCategory): ChatPanelRow[] {
    const rows = settingsRows(this._settings, category, this._requestSetup !== undefined)
    if (category === 'Agent' && (this._contextWindow || this._project)) {
      const setting = this._contextWindow?.read() ?? { unavailable: "Set by the agent's code or --set" }
      const setup = rows.findIndex((row) => row.value === SETTINGS_SETUP_ACTION)
      rows.splice(setup < 0 ? rows.length : setup, 0, contextWindowRow(setting))
    }
    if (category !== 'Workspace') return rows
    return [
      { label: 'Workspace folder', description: this._runtime.devWorkspace!.root },
      { label: 'Current agent', description: this._runtime.devWorkspace!.entrypoint },
      {
        label: 'Edit workspace configuration',
        description: 'Open .config; changes apply on next launch',
        value: 'workspace:edit',
      },
      ...rows,
    ]
  }

  private _openSettingsCategory(value: string, replace = false): boolean {
    const category =
      value === 'settings:Workspace' && this._workspaceAction && this._runtime.devWorkspace
        ? { id: 'Workspace' as const, label: 'Strands dev workspace' }
        : SETTINGS_CATEGORIES.find(({ id }) => value === `settings:${id}`)
    if (!category) {
      return false
    }
    const panel = {
      kind: 'settings',
      title: category.label,
      rows: this._settingsCategoryRows(category.id),
      filters: settingsCategoryFilters(Boolean(this._workspaceAction && this._runtime.devWorkspace)),
      settingsCategory: category.id,
    } satisfies NewChatPanel
    if (replace) {
      this._openPanel(panel)
    } else if (this._panel?.kind === 'settings') {
      this._panel = this._makePanel(panel)
      this._emit()
    } else {
      this._pushPanel(panel)
    }
    if (category.id === 'Agent') this.refreshContextWindow()
    return true
  }

  private async _respondPermission(value: string): Promise<boolean> {
    const [prefix, encodedRequestId, encodedOptionId, encodedRule] = value.split(':')
    if (prefix !== 'permission' || !encodedRequestId || !encodedOptionId || this._panel?.kind !== 'permission') {
      return false
    }
    const request = this._panel.request
    const requestId = decodeURIComponent(encodedRequestId)
    const optionId = decodeURIComponent(encodedOptionId)
    if (this._closed || request.id !== requestId || this._pendingPermissionReplies.has(requestId)) {
      return false
    }
    if (optionId === 'back' && this._panel.stage) {
      const stage = this._panel.stage
      this._showPermissionPanel(
        request,
        undefined,
        request.options.findIndex((option) => option.id === stage)
      )
      return true
    }
    if (encodedRule === undefined && permissionChoosesScope(request, optionId)) {
      this._showPermissionPanel(request, optionId === 'allow-always' ? 'allow-always' : 'deny-always')
      return true
    }
    const rule = encodedRule === undefined ? undefined : decodeURIComponent(encodedRule)
    this._pendingPermissionReplies.add(requestId)
    try {
      const response = this._backend.respondPermission?.(requestId, optionId, rule) ?? false
      const accepted = typeof response === 'boolean' ? response : await response
      if (!accepted || this._closed) {
        return false
      }
      this._closePermissionPanel(requestId)
      return true
    } catch (error) {
      if (!this._closed) {
        this._addNotice('error', `Permission response failed: ${errorMessage(error)}`)
        this._emit()
      }
      return false
    } finally {
      this._pendingPermissionReplies.delete(requestId)
    }
  }

  private _openPermissionPanel(request: ChatPermissionRequest): void {
    this._pushPanel(this._permissionPanel(request))
  }

  private _showPermissionPanel(request: ChatPermissionRequest, stage?: PermissionStage, selected?: number): void {
    this._panel = this._makePanel(this._permissionPanel(request, stage, selected))
    this._emit()
  }

  private _permissionPanel(request: ChatPermissionRequest, stage?: PermissionStage, selected?: number): NewChatPanel {
    return {
      kind: 'permission',
      title:
        stage === 'allow-always'
          ? `Always allow ${request.toolName} for…`
          : stage === 'deny-always'
            ? `Always deny ${request.toolName} for…`
            : 'Allow tool call?',
      rows: permissionRequestRows(request, stage),
      body: formatPermissionPanelBody(request),
      request,
      ...(stage ? { stage } : {}),
      ...(selected !== undefined && selected > 0 ? { selected } : {}),
    }
  }

  private _refreshRuntime(model?: string): void {
    const info = this._backend.info?.()
    const session =
      info?.sessionId && this._sessions?.current === info.sessionId && this._runtime.session !== info.sessionId
        ? this._runtime.session
        : (info?.sessionId ?? (this._backend.protocol === 'strands' ? this._runtime.session : 'not saved'))
    const runtime: ChatRuntimeInfo = {
      ...this._runtime,
      backendId: this._backend.id,
      protocol: this._backend.protocol,
      model: model ?? info?.model ?? this._runtime.model,
      tools: info?.tools ?? [],
      session,
    }
    if (info?.effort !== undefined) {
      runtime.effort = info.effort
    } else {
      delete runtime.effort
    }
    if (this._backend.ultrafast?.()) runtime.ultrafast = true
    else delete runtime.ultrafast
    this._runtime = runtime
    this._refreshConfiguration()
  }

  private _refreshConfiguration(trackChanges = false): void {
    if (!this._configurationSource) {
      return
    }
    try {
      const previous = this._configuration
      const configuration = sanitizeConfigurationSource(this._configurationSource())
      if (trackChanges && previous) {
        const turnId = this._configurationTurnId()
        const current = this._configurationBaseline
        const baseline = current && current.turnId === turnId ? current : { turnId, source: previous }
        this._configurationBaseline = baseline
        this._configurationDiffs = configurationDiffs(baseline.source, configuration)
      }
      this._configuration = configuration
      if (this._panel?.kind === 'config') {
        this._panel = { ...this._panel, configuration: this._configuration }
      }
    } catch {
      // Keep the last readable configuration while the source is being replaced.
    }
  }

  private _configurationTurnId(): string | undefined {
    return this._activeProjector?.snapshot().id ?? this._completedTurns.at(-1)?.id
  }

  private _closePermissionPanel(requestId?: string): void {
    const matches = (panel: ChatPanel): boolean =>
      panel.kind === 'permission' && (requestId === undefined || panel.request.id === requestId)
    const panels = this._panelStack.filter((panel) => !matches(panel))
    const removed = panels.length !== this._panelStack.length
    this._panelStack.splice(0, this._panelStack.length, ...panels)
    if (this._panel && matches(this._panel)) {
      this._panel = this._panelStack.pop()
    } else if (!removed) {
      return
    }
    this._emit()
    this._startPendingSubmissions()
  }

  private _setTasks(tasks: readonly ChatTask[]): void {
    const previous = new Map(this._tasks.map((task) => [task.id, task]))
    this._tasks = tasks.map(cloneTask)
    if (this._taskBaselineReady) {
      this._recordTaskTransitions(previous, this._tasks)
    } else {
      this._taskBaselineReady = true
    }
    if (this._panel?.kind === 'tasks') {
      const rows = taskRows(this._tasks)
      this._panel = {
        ...this._panel,
        title: `Tasks (${rows.length})`,
        rows: sanitizeRows(rows),
      }
    }
    if (this._openTaskDetailId) {
      this._refreshTaskDetail()
    }
    const generation = readyBackgroundGeneration(this._tasks)
    if (generation && this._attemptedBackgroundGeneration !== generation && this._backend.streamBackgroundResults) {
      this._backgroundContinuationPending = true
      this._startBackgroundContinuation()
    } else if (!generation) {
      this._backgroundContinuationPending = false
    }
  }

  private _startBackgroundContinuation(): void {
    if (
      !this._backgroundContinuationPending ||
      this._backgroundContinuationRun ||
      this._closed ||
      this._execution !== undefined ||
      this._pendingSubmissionRun !== undefined ||
      this._resourceChanging ||
      this._pendingSubmissions.some((pending) => pending.kind === 'user') ||
      !this._backend.streamBackgroundResults
    ) {
      return
    }
    if (!this._backend.hasReadyBackgroundResults?.()) {
      this._backgroundContinuationPending = false
      return
    }

    const generation = readyBackgroundGeneration(this._tasks)
    if (!generation || this._attemptedBackgroundGeneration === generation) {
      this._backgroundContinuationPending = false
      return
    }
    this._attemptedBackgroundGeneration = generation
    this._backgroundContinuationPending = false
    const run = this._runBackgroundContinuation()
    this._backgroundContinuationRun = run
    void run.finally(() => {
      if (this._backgroundContinuationRun === run) {
        this._backgroundContinuationRun = undefined
      }
      this._startBackgroundContinuation()
      this._startPendingSubmissions()
    })
  }

  private _hasUnresolvedBackgroundTasks(): boolean {
    return this._tasks.some(isUnresolvedBackgroundTask)
  }

  openTask(taskId: string): boolean {
    const task = this._tasks.find((candidate) => candidate.id === taskId)
    if (!task || this._closed || this._resourceChanging || this._panel?.kind === 'permission') {
      return false
    }

    this._stopTaskActivity()
    this._openTaskDetailId = task.id
    const activity = this._backend.getTaskActivity?.(task.id)
    this._pushPanel({
      kind: 'detail',
      title: taskDetailTitle(task, activity),
      rows: taskDetailRows(task, activity),
      body: activity ? '' : formatTaskActivity(task),
      followTail: true,
      ...(activity ? { activity } : {}),
    })
    this._stopWatchingTaskActivity = this._backend.watchTaskActivity?.(task.id, () => {
      if (this._openTaskDetailId !== task.id || this._taskDetailRefreshTimer) {
        return
      }
      this._taskDetailRefreshTimer = setTimeout(() => {
        this._taskDetailRefreshTimer = undefined
        this._refreshTaskDetail()
        this._emit()
      }, 33)
    })
    return true
  }

  private _refreshTaskDetail(): void {
    const taskId = this._openTaskDetailId
    const task = taskId ? this._tasks.find((candidate) => candidate.id === taskId) : undefined
    if (!task || this._panel?.kind !== 'detail') {
      return
    }
    const activity = this._backend.getTaskActivity?.(task.id)
    const { activity: _previousActivity, ...panel } = this._panel
    this._panel = {
      ...panel,
      title: taskDetailTitle(task, activity),
      rows: sanitizeRows(taskDetailRows(task, activity)),
      body: sanitizeTerminalText(activity ? '' : formatTaskActivity(task)),
      ...(activity ? { activity } : {}),
    }
  }

  private _stopTaskActivity(): void {
    clearTimeout(this._taskDetailRefreshTimer)
    this._taskDetailRefreshTimer = undefined
    this._stopWatchingTaskActivity?.()
    this._stopWatchingTaskActivity = undefined
    this._openTaskDetailId = undefined
  }

  private _recordTaskTransitions(previous: ReadonlyMap<string, ChatTask>, current: readonly ChatTask[]): void {
    const currentIds = new Set(current.map((task) => task.id))
    for (const task of current) {
      if (task.source !== 'background') {
        continue
      }
      const prior = previous.get(task.id)
      if (
        prior?.status !== task.status &&
        (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')
      ) {
        const status = task.status === 'completed' ? 'success' : 'error'
        this._addNotice(status, `Background task ${task.status} (${task.label})`, task.id)
      }

      if (prior?.deliveryState !== 'delivered' && task.deliveryState === 'delivered') {
        this._markBackgroundTaskDelivered(task.id)
      }
    }
    for (const task of previous.values()) {
      if (task.source === 'background' && task.deliveryState === 'ready' && !currentIds.has(task.id)) {
        this._markBackgroundTaskDelivered(task.id)
      }
    }
  }

  private _markBackgroundTaskDelivered(taskId: string): void {
    this._deliveredBackgroundTaskIds.add(taskId)
    if (!this._execution) {
      this._clearDeliveredBackgroundTaskNotices()
    }
  }

  private _clearDeliveredBackgroundTaskNotices(): void {
    if (this._deliveredBackgroundTaskIds.size === 0) {
      return
    }
    this._notices = this._notices.filter(
      (notice) => notice.status !== 'success' || !notice.taskId || !this._deliveredBackgroundTaskIds.has(notice.taskId)
    )
    this._deliveredBackgroundTaskIds.clear()
  }

  private _stopDevJobs(): void {
    for (const stop of this._stopWatchingDevJobs) stop()
    this._stopWatchingDevJobs = []
  }

  openDevCommand(name: string, opening?: DevPanelOpening): boolean {
    const devCommand = this._devCommand(name)
    if (!devCommand || this._closed || this._panel?.kind === 'permission') return false
    if (opening?.job !== undefined && devCommand.openJob?.(this._devCommandContext(), opening.job)) return true
    if (devCommand.skill) {
      // A skill command has no panel to restore; a job click asks the chat about that job.
      if (opening?.restore) return false
      const request = opening?.job ? devCommand.skill.job?.(opening.job) : undefined
      void this.submit(`/${devCommand.spec.name}${request ? ` ${request}` : ''}`)
      return true
    }
    this._openDevPanel(devCommand)
    return true
  }

  /** A tool's panel waits under a pending permission prompt and shows once that prompt is answered. */
  private _openToolPanel(name: string): boolean {
    const devCommand = this._devCommand(name)
    if (!devCommand?.open || this._closed) return false
    const waiting = this._panelStack.at(-1)
    if (this._panel?.kind !== 'permission') this._openDevPanel(devCommand)
    else if (waiting?.kind !== 'dev' || waiting.command !== devCommand.spec.name) this._openDevPanel(devCommand, true)
    return true
  }

  private _openDevPanel(devCommand: DevChatCommand, underPermission = false): void {
    if (!devCommand.open) return
    if (this._panel?.kind === 'dev' && this._panel.command === devCommand.spec.name) return
    const panel: NewChatPanel = {
      kind: 'dev',
      command: devCommand.spec.name,
      title: `/${devCommand.spec.name}`,
      rows: [],
      view: devCommand.open(this._devCommandContext()),
      close: () => {
        if (this._panel?.id === opened.id) this._dismissPanel(false)
      },
      ...(devCommand.sticky ? { sticky: true } : {}),
      ...(devCommand.dock ? { dock: (): boolean => devCommand.dock!() } : {}),
      ...(devCommand.dropPending ? { dropPending: (): boolean => devCommand.dropPending!() } : {}),
      ...(devCommand.contentRows
        ? { contentRows: (width: number): number | undefined => devCommand.contentRows!(width) }
        : {}),
    }
    const opened = underPermission ? this._makePanel(panel) : this._openPanel(panel)
    if (underPermission) this._panelStack.push(opened)
  }

  private _devJobs(): DevChatJobGroup[] {
    return this._devCommands.flatMap(({ spec, jobs, backgroundTools = [] }) => {
      const listed = jobs?.snapshot() ?? []
      if (listed.length === 0) return []
      // Only a job that is running stands for its tool: one that waits on the developer says nothing of a new run.
      const working = listed.some(({ waiting }) => !waiting)
      return [
        {
          command: spec.name,
          jobs: listed.map((job) => ({ ...job, label: oneLine(job.label) })),
          ...(working && backgroundTools.length > 0 ? { covers: backgroundTools } : {}),
        },
      ]
    })
  }

  private _isDevCommandPrompt(prompt: string): boolean {
    const invocation = parseCommandInvocation(prompt)
    // Panels open during a turn; a skill command is a turn of its own, so it queues.
    const devCommand = invocation?.prefix === '/' ? this._typedDevCommand(invocation.name) : undefined
    return devCommand !== undefined && devCommand.skill === undefined
  }

  private _typedDevCommand(name: string): DevChatCommand | undefined {
    const devCommand = this._devCommand(name)
    return devCommand?.hidden ? undefined : devCommand
  }

  private _devCommand(name: string): DevChatCommand | undefined {
    const requested = name.toLowerCase()
    return this._devCommands.find((command) => command.spec.name.toLowerCase() === requested)
  }

  private _devCommandContext(): DevChatCommandContext {
    return {
      report: (status, text): DevChatNotice => {
        const { id } = this._addNotice(status, text)
        this._emit()
        return { update: (nextStatus, nextText): void => this._replaceNotice(id, nextStatus, nextText) }
      },
      openPanel: (name): boolean => this._openToolPanel(name),
      openFile: async (path): Promise<void> => {
        if (!this._fileOpener) throw new Error('This terminal cannot open an editor.')
        await this._fileOpener(path)
      },
      setSettings: (update): Promise<boolean> => this.setSettings(update),
    }
  }

  /** Tells the dev commands that a turn of the developer's ended, after everything that follows a turn has started. */
  private _tellDevCommandsOfTurn(turn: ChatTurn): void {
    if (turn.status !== 'complete' || turn.source) return
    const listening = this._devCommands.filter((command) => command.turnEnded)
    if (listening.length === 0) return
    const context = this._devCommandContext()
    for (const command of listening) {
      try {
        command.turnEnded!(context, { prompt: turn.prompt })
      } catch {
        // A command that fails here must not take the chat with it.
      }
    }
  }

  private _addNotice(
    status: ChatNotice['status'],
    text: string,
    taskId?: string,
    afterTurnId = this._activeProjector?.snapshot().id ?? this._completedTurns.at(-1)?.id
  ): ChatNotice {
    const notice = {
      id: `notice-${nextNotice++}`,
      ...(afterTurnId ? { afterTurnId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      text: sanitizeTerminalText(text),
      status,
    }
    this._notices.push(notice)
    return notice
  }

  private _replaceNotice(id: string, status: ChatNotice['status'], text: string): void {
    if (this._successor) return this._successor._replaceNotice(id, status, text)
    if (this._closed) return
    this._notices = this._notices.filter((notice) => notice.id !== id)
    this._addNotice(status, text).id = id
    this._emit()
  }

  private async _applyDeferredModelRestart(): Promise<void> {
    const modelId = this._deferredModelRestart
    if (!modelId || this._closed || this._execution || this._resourceChanging || !this._backend.restartModel) {
      return
    }
    this._deferredModelRestart = undefined
    const notice = this._notices.find((candidate) => candidate.id === this._deferredModelNoticeId)
    this._deferredModelNoticeId = undefined
    if (this._hasUnresolvedBackgroundTasks()) {
      if (notice) {
        notice.status = 'error'
        notice.text = 'Model change could not run because background work is still active'
      }
      this._emit()
      return
    }
    this._resourceChanging = true
    if (notice) {
      notice.text = `Applying model change: ${modelDisplayName(modelId)}`
    }
    this._emit()
    try {
      const selected = await this._backend.restartModel(modelId)
      this._confirmModelSelection(modelId, selected ?? modelId, notice)
      await this._saveToAgent('model', { model: modelId })
    } catch (error) {
      this._refreshRuntime()
      if (notice) {
        notice.status = 'error'
        notice.text = modelControlErrorMessage(error, 'model')
      }
    } finally {
      this._finishResourceChange()
    }
  }

  private _updateOpenModelPanel(modelId: string): void {
    const panel = this._panel
    if (panel?.kind !== 'models') {
      return
    }
    const rows = panel.rows.map((row) => {
      const next = { ...row }
      if (next.badge?.text === 'current') {
        delete next.badge
        if (next.section === 'Current model') {
          delete next.section
        }
      }
      return row.value === modelId
        ? {
            ...next,
            section: 'Current model',
            badge: { text: 'current', tone: 'success' as const },
          }
        : next
    })
    const updated = this._makePanel({
      kind: 'models',
      title: panel.title,
      rows,
      ...(panel.searchable !== undefined ? { searchable: panel.searchable } : {}),
      ...(panel.filters ? { filters: panel.filters } : {}),
      body: `${modelDisplayName(this._runtime.model)}\n${this._runtime.model}`,
      ...(panel.awsProfile ? { awsProfile: panel.awsProfile } : {}),
    })
    this._panel = { ...updated, id: panel.id }
  }

  private _openPanel(input: NewChatPanel): ChatPanel {
    if (this._panel?.kind === 'permission') {
      return this._pushPanel(input)
    }
    this._panelStack.length = this._panelStack.findIndex((panel) => panel.kind === 'permission') + 1
    const panel = this._makePanel(input)
    this._panel = panel
    this._emit()
    return panel
  }

  private _pushPanel(input: NewChatPanel): ChatPanel {
    if (this._panel) {
      this._panelStack.push(closedProfileList(this._panel))
    }
    const panel = this._makePanel(input)
    this._panel = panel
    this._emit()
    return panel
  }

  private _makePanel(input: NewChatPanel): ChatPanel {
    const shown =
      (input.kind === 'detail' || input.kind === 'help-detail') && this._runtime.devWorkspace
        ? { ...input, wrapWords: true }
        : input
    return makePanel(`panel-${this._nextPanel++}`, shown)
  }

  private _openError(title: string, label: string, description: string, fixDirectory?: string): void {
    this._openPanel({
      kind: 'error',
      title,
      rows: [{ label, description, tone: 'danger' }],
      ...(fixDirectory ? { fixDirectory } : {}),
      ...(this._runtime.devWorkspace ? { copyable: true } : {}),
    })
  }
}

function withScreenContext(prompt: string, context: string | undefined): string {
  return context ? [SCREEN_CONTEXT_OPEN, context, SCREEN_CONTEXT_CLOSE, '', prompt].join('\n') : prompt
}

function skillCommandRequest(command: string, workflow: string, prompt: string): string {
  return [`<strands_dev_command name="${command}">`, workflow, '</strands_dev_command>', '', prompt].join('\n')
}

function isLocalCommand(prompt: string, names: ReadonlySet<string>): boolean {
  const invocation = parseCommandInvocation(prompt)
  return invocation?.prefix === '/' && names.has(invocation.name.toLowerCase())
}

export function normalizeChatInput(input: ChatInput): ChatInputWithAttachments {
  return typeof input === 'string'
    ? { text: input.trim(), attachments: [] }
    : { text: input.text.trim(), attachments: [...input.attachments] }
}
