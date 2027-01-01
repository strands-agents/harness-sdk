import { createElement, type ComponentProps, type ReactElement } from 'react'
import { render, type Instance, type Key } from '#ink'
import { useTerminalInput } from './input.js'
import { isDeepStrictEqual } from 'node:util'
import { ChatRoot, type ChatLaunch, type ProviderSetup, type SetupBridge, type McpTrustRequest } from './app.js'
import { ComposerMemory } from './chat/composer-memory.js'
import type {
  ChatConversations,
  ChatConfigurationProject,
  ChatInput,
  ChatInputWithAttachments,
} from '../agent/types.js'
import type { CliConfigStore } from '../config/store.js'
import { configurationFromStore, type RequestSetup, type WorkspaceAction } from '../agent/configuration.js'
import { LoadedSources } from '../project/watch.js'
import { hardExitProcessTree } from '../terminal/process-tree.js'
import { openAgentProject } from '../terminal/open-editor.js'
import {
  runTerminalCommand,
  createInkOutputs,
  enterAlternateScreen,
  restoreTerminalModes,
  saveTerminalTitle,
  setTerminalTabTitle,
  setTerminalTitle,
  setTerminalMouseMotion,
} from '../terminal/terminal.js'
import { observeTerminalColorMode } from '../terminal/theme-detection.js'
import { sessionResumeCommand } from '../session/sessions.js'
import { sanitizeTerminalText } from '../terminal/text.js'
import { randomUUID } from 'node:crypto'
import { resolveModelTarget } from '../model/selection.js'
import { readCliVersion } from '../package-version.js'
import type { CommandAssistance, CommandToken } from './chat/commands.js'
import { EXIT_WORDS, normalizeChatInput, type ChatControllerApi, type ChatSnapshot } from './chat/controller.js'
import { makePanel } from './chat/panel-state.js'
import { DEFAULT_CHAT_SETTINGS, type ChatPanel, type ChatSettings, type QueuedMessage } from './chat/types.js'

const nothing = (): false => false

/**
 * The chat on screen before its first agent. `config` tells the model, where the agent does not choose its own, and
 * `preparation` names a step before it is known which agent opens.
 */
export function startingSnapshot(
  settings: ChatSettings = DEFAULT_CHAT_SETTINGS,
  config?: CliConfigStore,
  preparation?: string
): ChatSnapshot {
  return {
    completedTurns: [],
    pendingSteering: [],
    queuedPrompts: [],
    notices: [],
    tasks: [],
    context: {},
    status: 'idle',
    composerStatus: preparation ?? 'Starting agent…',
    starting: true,
    runtime: {
      agent: 'Strands harness',
      version: readCliVersion(),
      backendId: 'strands',
      protocol: 'strands',
      model: preparation ? '' : (configuredModelName(config) ?? 'Loading…'),
      session: 'in-memory',
      cwd: process.cwd(),
      tools: [],
    },
    settings,
  }
}

function configuredModelName(config?: CliConfigStore): string | undefined {
  const snapshot = config?.snapshot()
  if (!snapshot || snapshot.agentProject || snapshot.profile.modelModule) return undefined
  try {
    return resolveModelTarget(snapshot.profile.model).modelId
  } catch {
    return undefined
  }
}

/** The chat of `previous` on screen while its agent or its workspace changes. */
export function changingSnapshot(previous: ChatControllerApi, status: string): ChatSnapshot {
  const { panel, ...chat } = previous.getSnapshot()
  const snapshot = { ...chat, composerStatus: status }
  // The next agent opens only these again. Another panel would cover the message box until then.
  if (panel?.kind === 'dev') return { ...snapshot, panel }
  return panel?.kind === 'models' && panel.focusModels ? { ...snapshot, panel: { ...panel, loading: true } } : snapshot
}

/**
 * Stands in for a chat whose agent is not ready, because it starts or reloads. What the user sends waits here: no
 * previous agent may get it.
 */
export class WaitingChat implements ChatControllerApi {
  readonly hardExitCode = undefined
  private readonly _listeners = new Set<() => void>()
  private _waiting: readonly QueuedMessage[] = []
  /** The error on screen, which the next chat shows again, because it can come just before that chat opens. */
  error: { title: string; message: string } | undefined
  private _snapshot: ChatSnapshot

  constructor(
    private _chat: ChatSnapshot,
    readonly close: (exitCode: number) => void,
    private readonly _previous?: ChatControllerApi
  ) {
    this._snapshot = _chat
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener)
    return () => {
      this._listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): ChatSnapshot => this._snapshot

  get busy(): boolean {
    return this._waiting.length > 0
  }

  /** Changes what is on screen beside the messages that wait. */
  show(chat: ChatSnapshot): void {
    this._chat = chat
    this._emit()
  }

  /** Ends the wait of the messages, and returns them. */
  takeUnsent(): readonly QueuedMessage[] {
    const waiting = this._waiting
    this._wait([])
    return waiting
  }

  commandTokens(input: string): readonly CommandToken[] {
    return this._previous?.commandTokens(input) ?? []
  }

  commandAssistance(input: string, cursor?: number): CommandAssistance | undefined {
    return this._previous?.commandAssistance?.(input, cursor)
  }

  async submit(input: ChatInput): Promise<undefined> {
    const message = normalizeChatInput(input)
    if (message.attachments.length === 0) {
      if (!message.text) return
      if (EXIT_WORDS.has(message.text.toLowerCase())) {
        this.close(0)
        return
      }
    }
    this.queueMessages([{ id: `waiting-${randomUUID()}`, input: message }])
  }

  queueMessages(messages: readonly QueuedMessage[]): void {
    this._wait([...this._waiting, ...messages])
  }

  toggleVoiceMute(): boolean {
    if (!this._previous?.toggleVoiceMute?.()) return false
    const { voice } = this._previous.getSnapshot()
    this.show({ ...this._chat, ...(voice ? { voice } : {}) })
    return true
  }

  steer(input: string): Promise<undefined> {
    return this.submit(input)
  }

  steerQueued(id: string): boolean {
    const message = this._waiting.find((waiting) => waiting.id === id)
    if (!message) return false
    this._wait([message, ...this._waiting.filter((waiting) => waiting !== message)])
    return true
  }

  updateQueuedPrompt(id: string, input: ChatInput): boolean {
    const edited = normalizeChatInput(input)
    if (!this._waiting.some((waiting) => waiting.id === id)) return false
    if (!edited.text) return this.removeQueuedPrompt(id)
    this._wait(this._waiting.map((waiting) => (waiting.id === id ? { id, input: edited } : waiting)))
    return true
  }

  removeQueuedPrompt(id: string): boolean {
    const remaining = this._waiting.filter((waiting) => waiting.id !== id)
    if (remaining.length === this._waiting.length) return false
    this._wait(remaining)
    return true
  }

  moveQueuedPrompt(id: string, direction: -1 | 1): boolean {
    const from = this._waiting.findIndex((waiting) => waiting.id === id)
    const to = from + direction
    if (from < 0 || !this._waiting[to]) return false
    const moved = [...this._waiting]
    moved.splice(to, 0, ...moved.splice(from, 1))
    this._wait(moved)
    return true
  }

  cancelAndRecall(): ChatInputWithAttachments | undefined {
    const last = this._waiting.at(-1)
    if (last) this._wait(this._waiting.slice(0, -1))
    return last?.input
  }

  showError(title: string, message: string): void {
    this.error = { title, message }
    this._emit()
  }

  dismissPanel(): boolean {
    if (!this.error) return false
    this.error = undefined
    this._emit()
    return true
  }

  // The rest needs an agent.
  readonly cancel = nothing
  readonly openTask = nothing
  readonly openSkillDetail = nothing
  readonly openMcpDetail = nothing
  readonly openContextPanel = nothing
  readonly activatePanelRow = async (): Promise<boolean> => false
  readonly retryMcpServer = async (): Promise<boolean> => false
  readonly openModelPanel = async (): Promise<void> => {}
  readonly start = async (): Promise<void> => {}
  readonly dispose = async (): Promise<void> => {}

  private _wait(waiting: readonly QueuedMessage[]): void {
    this._waiting = waiting
    this._emit()
  }

  private _emit(): void {
    const queuedPrompts = this._waiting.map(({ id, input }) => ({ id, prompt: input.text }))
    this._snapshot = {
      ...this._chat,
      ...(this.error ? { panel: errorPanel(this.error) } : {}),
      queuedPrompts: [...queuedPrompts, ...this._chat.queuedPrompts],
    }
    for (const listener of this._listeners) listener()
  }
}

function errorPanel({ title, message }: { title: string; message: string }): ChatPanel {
  const rows = [{ label: '', description: message, tone: 'danger' }] as const
  return makePanel('waiting-error', { kind: 'error', title, rows })
}

const STARTUP_STATUS_DELAY_MS = 300

export interface StartupScreen {
  signal: AbortSignal
  show(content: ReactElement | undefined, status?: string): void
  openProject?(project: ChatConfigurationProject): Promise<void>
  chooseModelProvider?(): Promise<boolean>
}

interface RunInkChatOptions {
  exitAfterInitialization?: boolean
  onWorkspaceAction?: (action: WorkspaceAction, screen: StartupScreen) => Promise<void>
  prepare?: (screen: StartupScreen) => Promise<boolean>
  recoverStartup?: (error: unknown, screen: StartupScreen) => Promise<'retry' | 'back' | 'exit'>
  firstRequest?: string
  input?: NodeJS.ReadStream
  output?: NodeJS.WriteStream
  errorOutput?: NodeJS.WriteStream
  alternateScreen?: boolean
  intro?: boolean
  setup?: boolean
  /** The user named the agent that opens. */
  agentGiven?: boolean
  providerSetup?: ProviderSetup
  config?: CliConfigStore
  renderApp?: typeof render
  checkForUpdate?: () => Promise<string | undefined>
  onUpdateRequested?: () => void
}

type ChatControllerFactory = (
  signal: AbortSignal,
  requestSetup: RequestSetup,
  conversations: ChatConversations | undefined,
  launch: ChatLaunch | undefined,
  confirmMcp: SetupBridge['confirmMcp']
) => Promise<ChatControllerApi>

type ChatControllerSource = ChatControllerApi | ChatControllerFactory

function ChatSession({
  onCancelStartup,
  ...props
}: ComponentProps<typeof ChatRoot> & { onCancelStartup(): void }): ReactElement {
  useTerminalInput(
    (input, key) => {
      if (key.ctrl && input === 'c') onCancelStartup()
    },
    { isActive: props.starting || props.trustRequest !== undefined || props.startupContent !== undefined }
  )
  return createElement(ChatRoot, props)
}

export async function runInkChat(source: ChatControllerSource, options: RunInkChatOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const errorOutput = options.errorOutput ?? process.stderr
  const terminalTheme = observeTerminalColorMode(input, output)
  const alternateScreen = options.alternateScreen !== false
  const inkOutputs = createInkOutputs(output, errorOutput, alternateScreen)
  let leaveTerminalMode = (): void => {}
  let restoreTerminalTitle = (): void => {}
  let stopWatchingTitle = (): void => {}
  let terminalTitle: string | undefined
  let terminalTabTitle: string | undefined
  const watchTerminalTitle = (active: ChatControllerApi): void => {
    stopWatchingTitle()
    const update = (): void => {
      const { runtime } = active.getSnapshot()
      const tabTitle = runtime.devWorkspace ? 'strands dev' : 'strands'
      if (tabTitle !== terminalTabTitle) {
        terminalTabTitle = tabTitle
        setTerminalTabTitle(tabTitle, output)
      }
      const title = runtime.sessionName ?? 'Strands'
      if (title === terminalTitle) return
      terminalTitle = title
      setTerminalTitle(title, output)
    }
    stopWatchingTitle = active.subscribe(update)
    update()
  }
  const renderApp = options.renderApp ?? render
  const hardExit = (exitCode: number): never => {
    cleanup()
    return hardExitProcessTree(exitCode)
  }
  let controller: ChatControllerApi | undefined
  const composer = new ComposerMemory()
  const loadedSources = new LoadedSources()
  let controllerFactory: ChatControllerFactory | undefined
  let started = false
  let instance: Instance | undefined
  const startTasks: Promise<void>[] = []
  let pendingExitCode: number | undefined
  let replacementTask: Promise<void> | undefined
  let launchOptions: ChatLaunch | undefined
  let trustRequest: McpTrustRequest | undefined
  let startupContent: ReactElement | undefined
  let startupStatusReveal: ReturnType<typeof setTimeout> | undefined
  let modelProviderChosen: ((saved: boolean) => void) | undefined
  const setupBridge: SetupBridge = {
    request: (): void => {},
    confirmMcp: (workspace, paths): Promise<boolean> =>
      new Promise((resolve) => {
        trustRequest = {
          workspace,
          paths,
          resolve: (trusted): void => {
            trustRequest = undefined
            renderChat()
            resolve(trusted)
          },
        }
        renderChat()
      }),
  }
  let resolveSetup: (exitCode: 0 | 130) => void = () => {}
  let exitAfterSetup = false
  const setupTask = options.setup
    ? new Promise<0 | 130>((resolve) => {
        resolveSetup = resolve
      })
    : Promise.resolve<0 | 130>(0)
  const changeWorkspace = async (action: WorkspaceAction): Promise<void> => {
    const previous = controller
    if (!previous || !options.onWorkspaceAction) return
    const resumeVoice = previous.pauseVoiceInput?.()
    previous.holdReload?.()
    const waiting = waitFor(previous, 'Changing workspace…')
    stopWatchingTitle()
    renderChat()
    try {
      await options.onWorkspaceAction(action, {
        signal: startupAbort.signal,
        show: (content, status): void => {
          startupContent = content
          if (status) waiting.show(changingSnapshot(previous, status))
          renderChat()
        },
        openProject: (project) => lendTerminal(() => openAgentProject(project)),
      })
    } catch (error) {
      previous.showError?.('Workspace unchanged', error instanceof Error ? error.message : String(error))
    } finally {
      controller = previous
      startupContent = undefined
      replacementTask = undefined
      resumeVoice?.()
      if (!cleanedUp) handOver(waiting, previous)
      if (pendingExitCode !== undefined) await previous.dispose()
    }
  }
  const completeSetup = (exitCode: 0 | 130, changed: boolean, launch?: ChatLaunch): void => {
    if (modelProviderChosen) {
      const chosen = modelProviderChosen
      modelProviderChosen = undefined
      const saved = exitCode === 0 && changed && launch !== undefined
      if (saved) launchOptions = launch
      chosen(saved)
      if (exitCode === 130) closeForExit(130)
      return
    }
    if (launch && 'workspaceAction' in launch) {
      if (options.onWorkspaceAction && !replacementTask) replacementTask = changeWorkspace(launch.workspaceAction)
      return
    }
    if (changed && !started) launchOptions = launch
    if (!started) waiting.show(startingChat())
    resolveSetup(exitCode)
    if (exitCode === 0 && changed && controller && controllerFactory && instance && !replacementTask) {
      const previousController = controller
      previousController.clearReloadStatus?.()
      previousController.holdReload?.()
      const resumeVoiceInput = previousController.pauseVoiceInput?.(
        launch?.configuration !== undefined || launch?.providerEnvironment !== undefined
      )
      const unsent = previousController.takeUnsent?.() ?? []
      const waiting = waitFor(previousController, 'Reloading agent...')
      waiting.queueMessages(unsent)
      renderChat()
      replacementTask = (async (): Promise<void> => {
        const conversations = await previousController.captureConversations?.()
        // They would be lost with the previous chat, and the agent on screen is not the one they are for.
        composer.giveBack(previousController.takeHiddenUnsent?.() ?? [])
        const { panel } = previousController.getSnapshot()
        const replacement = await initializeController(launch, conversations)
        replacement.adopt?.(previousController)
        if (launch?.reloadedFiles && conversations) replacement.markReloaded?.(launch.reloadedFiles)
        if (panel?.kind === 'dev') replacement.openDevCommand?.(panel.command, { restore: true })
        if (panel?.kind === 'models' && panel.focusModels) void replacement.openModelPanel(panel.focusModels)
        await Promise.allSettled([previousController.dispose()])
        if (pendingExitCode !== undefined) {
          replacement.close(pendingExitCode)
          await replacement.dispose()
          return
        }
        controller = replacement
      })()
        .catch(async (error: unknown) => {
          let message = error instanceof Error ? error.message : String(error)
          try {
            await launch?.onFailure?.(message)
          } catch (recordingError) {
            message += `\nCould not save the setup failure: ${recordingError instanceof Error ? recordingError.message : String(recordingError)}`
          }
          const { devWorkspace: workspace, cwd } = previousController.getSnapshot().runtime
          if (workspace) {
            const { devFailure } = await import('../dev/errors.js')
            const failure = devFailure(error, { operation: 'reload', path: workspace.entrypoint })
            previousController.showError?.('Agent reload failed', failure.message, { fixDirectory: cwd })
          } else {
            // On the alternate screen this would scroll and cover the chat, which shows the error itself.
            if (!alternateScreen) {
              inkOutputs.stderr.write(`error: Failed to apply setup: ${sanitizeTerminalText(message)}\n`)
            }
            previousController.showError?.('Setup failed', message)
          }
          controller = previousController
          if (pendingExitCode !== undefined) {
            await previousController.dispose()
          }
        })
        .finally(() => {
          replacementTask = undefined
          resumeVoiceInput?.()
          if (pendingExitCode === undefined && controller) {
            const next = controller
            handOver(waiting, next, previousController)
            if (next !== previousController) startTasks.push(next.start())
          }
        })
    }
  }
  const startupAbort = new AbortController()
  const initializeController = async (
    launch?: ChatLaunch,
    conversations?: ChatConversations
  ): Promise<ChatControllerApi> => {
    const config = options.config
    const previous = config?.snapshot()
    const environment = launch?.providerEnvironment
    const previousConfiguration =
      config && (launch?.configuration || environment) ? configurationFromStore(config) : undefined
    let replacement: ChatControllerApi | undefined
    try {
      startupAbort.signal.throwIfAborted()
      if (launch?.configuration) {
        if (!config) throw new Error('Configuration is unavailable.')
        // The factory reads this store; keep the saved definition intact until it succeeds.
        await config.saveSetup(launch.configuration, { agentProject: launch.agentProject, persist: false })
      }
      const awsProfileChosen = launch?.awsProfileChosen ?? false
      if (environment) await config!.saveProviderEnvironment(environment, { persist: false, awsProfileChosen })
      replacement = await controllerFactory!(
        startupAbort.signal,
        (change) => setupBridge.request(change),
        conversations,
        launch,
        (workspace, paths) => setupBridge.confirmMcp(workspace, paths)
      )
      startupAbort.signal.throwIfAborted()
      if (launch?.configuration) {
        await config!.saveSetup(launch.configuration, { agentProject: launch.agentProject })
      } else if (environment) {
        // Only the environment files can have changed, and then there is nothing to save.
        if (awsProfileChosen || !isDeepStrictEqual(environment, previousConfiguration?.providerEnvironment)) {
          await config!.saveProviderEnvironment(environment, { awsProfileChosen })
        }
      } else if (launch?.profile) {
        if (!config) throw new Error('Configuration is unavailable.')
        await config.saveProfile(launch.profile)
      }
      return replacement
    } catch (error) {
      await Promise.allSettled([replacement?.dispose()])
      if (previousConfiguration) {
        await config!.saveSetup(previousConfiguration, {
          onboardingVersion: previous!.onboarding.version,
          agentProject: previous!.agentProject,
          persist: false,
        })
        config!.applyProviderEnvironment()
      }
      throw error
    }
  }
  let resolveStartupExit: (exitCode: number) => void
  const startupExitTask = new Promise<number>((resolve) => {
    resolveStartupExit = resolve
  })
  /** What was typed before the first screen, while nothing else reads the keyboard. */
  let earlyInput: string | undefined = ''
  const readEarlyInput = (chunk: Buffer | string): void => {
    earlyInput += chunk.toString()
    if (earlyInput?.includes('\u0003')) closeForExit(130)
  }
  /** Moves the early input to the message box. It is never sent, because it can be meant for the shell. */
  const keepEarlyInput = (): void => {
    if (earlyInput === undefined) return
    terminalTheme.input.off('data', readEarlyInput)
    terminalTheme.input.pause()
    const text = earlyInput.replace(/[\r\n]+$/u, '')
    earlyInput = undefined
    composer.type(text, {} as Key)
    if (text) composer.guard.typed()
  }
  const closeForExit = (exitCode: number): void => {
    pendingExitCode ??= exitCode
    if (!startupAbort.signal.aborted) {
      startupAbort.abort(new Error(`Startup cancelled with exit code ${pendingExitCode}.`))
      resolveStartupExit(pendingExitCode)
    }
    trustRequest?.resolve(false)
    controller?.close(pendingExitCode)
    instance?.unmount()
  }
  // An agent that the user names or that `prepare` opens chooses its own model.
  const startingChat = (preparation?: string): ChatSnapshot =>
    startingSnapshot(
      options.config?.snapshot().settings,
      options.prepare || options.agentGiven ? undefined : options.config,
      preparation
    )
  let waiting = new WaitingChat(startingChat(), closeForExit)
  const shownChat = (): ChatControllerApi => controller ?? waiting
  const waitFor = (previous: ChatControllerApi, status: string): WaitingChat => {
    controller = undefined
    waiting = new WaitingChat(changingSnapshot(previous, status), closeForExit, previous)
    return waiting
  }
  /** Shows `next` in place of the chat that waited for it, and sends what waits there unless `next` is `failed`. */
  const handOver = (waited: WaitingChat, next: ChatControllerApi, failed?: ChatControllerApi): void => {
    const { conversationId } = waited.getSnapshot()
    const messages = waited.takeUnsent()
    // This starts another reload if files changed during the wait, and then the messages wait for that one.
    next.allowReload?.(loadedSources)
    const target = shownChat()
    // Only the agent of the conversation in which the user wrote a message may get it.
    const sameConversation = !conversationId || target.getSnapshot().conversationId === conversationId
    if (target !== failed && sameConversation) target.queueMessages(messages, composer.editing?.id)
    else composer.giveBack(messages)
    if (waited.error && target !== failed) target.showError?.(waited.error.title, waited.error.message)
    watchTerminalTitle(next)
    renderChat()
  }
  const chatRoot = (): ReactElement =>
    createElement(ChatSession, {
      controller: shownChat(),
      starting: !started,
      intro: options.intro !== false,
      setup: options.setup === true,
      ...(options.providerSetup ? { providerSetup: options.providerSetup } : {}),
      ...(options.config ? { config: options.config } : {}),
      ...(trustRequest ? { trustRequest } : {}),
      ...(startupContent ? { startupContent } : {}),
      setupBridge,
      composer,
      onSetupComplete: completeSetup,
      ...(options.checkForUpdate ? { checkForUpdate: options.checkForUpdate } : {}),
      promptForUpdate: options.firstRequest === undefined,
      onExitSetup: (exitCode) => {
        exitAfterSetup = true
        resolveSetup(exitCode)
        closeForExit(exitCode)
      },
      onUpdateRequested: () => {
        options.onUpdateRequested?.()
        resolveSetup(130)
        closeForExit(0)
      },
      onCancelStartup: () => closeForExit(130),
      openProject: (project) => lendTerminal(() => openAgentProject(project)),
      runCommand: (command) => lendTerminal(() => runTerminalCommand(command)),
    })
  const lendTerminal = async (run: () => Promise<void>): Promise<void> => {
    leaveTerminalMode()
    restoreTerminalModes(output)
    const wasRaw = input.isRaw
    try {
      if (input.isTTY) input.setRawMode(false)
      await run()
    } finally {
      if (input.isTTY && wasRaw) input.setRawMode(true)
      if (!cleanedUp) {
        if (alternateScreen) leaveTerminalMode = enterAlternateScreen(output)
        setTerminalMouseMotion(true, output)
      }
    }
  }
  const renderChat = (): void => {
    if (instance) {
      instance.rerender(chatRoot())
      return
    }
    keepEarlyInput()
    if (alternateScreen) leaveTerminalMode = enterAlternateScreen(output)
    instance = renderApp(chatRoot(), {
      stdin: terminalTheme.input,
      ...inkOutputs,
      exitOnCtrlC: false,
      patchConsole: true,
      // Full-frame repaints flash on terminals that ignore or lack synchronized output.
      incrementalRendering: true,
      maxFps: 30,
    })
  }

  const onSigint = (): void => closeForExit(130)
  const onSigterm = (): void => closeForExit(143)
  const onSighup = (): void => closeForExit(129)
  let cleanedUp = false
  const cleanup = (): void => {
    if (cleanedUp) return
    cleanedUp = true
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    process.off('exit', onProcessExit)
    process.off('uncaughtExceptionMonitor', onProcessExit)
    clearTimeout(startupStatusReveal)
    keepEarlyInput()
    for (const restore of [
      (): void => instance?.unmount(),
      (): void => instance?.cleanup(),
      stopWatchingTitle,
      leaveTerminalMode,
      restoreTerminalTitle,
      terminalTheme.dispose,
      (): void => restoreTerminalModes(output),
    ]) {
      try {
        restore()
      } catch {
        // Try every restoration step without replacing the original crash or exit status.
      }
    }
  }
  const onProcessExit = (reason: number | Error): void => {
    // The SDK's signal handler can call process.exit(0) before our shutdown completes.
    if (reason === 0 && pendingExitCode) process.exitCode = pendingExitCode
    cleanup()
  }
  process.prependListener('SIGINT', onSigint)
  process.prependListener('SIGTERM', onSigterm)
  process.prependListener('SIGHUP', onSighup)
  process.on('exit', onProcessExit)
  // Restore the primary screen before Node prints an uncaught exception.
  process.on('uncaughtExceptionMonitor', onProcessExit)

  try {
    terminalTheme.input.on('data', readEarlyInput)
    await terminalTheme.ready
    if (pendingExitCode !== undefined) return pendingExitCode
    restoreTerminalTitle = saveTerminalTitle(output)
    if (typeof source === 'function') {
      controllerFactory = source
    } else {
      controller = source
      started = true
      watchTerminalTitle(controller)
    }
    if (!options.prepare && (controller || controllerFactory || options.setup)) renderChat()
    const showStartup = (): void => {
      clearTimeout(startupStatusReveal)
      startupStatusReveal = undefined
      renderChat()
    }
    const screen: StartupScreen = {
      signal: startupAbort.signal,
      show: (content, status): void => {
        if (startupAbort.signal.aborted) return
        startupContent = content
        if (status) waiting.show(startingChat(status))
        if (instance || content) return showStartup()
        if (status) startupStatusReveal ??= setTimeout(showStartup, STARTUP_STATUS_DELAY_MS)
      },
      ...(options.providerSetup
        ? {
            chooseModelProvider: (): Promise<boolean> =>
              new Promise<boolean>((resolve) => {
                modelProviderChosen = resolve
                setupBridge.request()
              }),
          }
        : {}),
    }
    const prepareStartup = async (): Promise<boolean> => {
      if (!options.prepare) return true
      const prepared = await Promise.race([
        options.prepare(screen).then((ready) => ({ ready })),
        startupExitTask.then((exitCode) => ({ exitCode })),
      ])
      return !('exitCode' in prepared) && prepared.ready
    }
    if (options.prepare) {
      if (!(await prepareStartup())) return pendingExitCode ?? 0
      startupContent = undefined
      waiting.show(startingChat())
      showStartup()
    }
    const setupExit = await Promise.race([setupTask, startupExitTask])
    if (setupExit !== 0 || exitAfterSetup) {
      instance?.unmount()
      return setupExit
    }
    if (controllerFactory) {
      const initializeWithRecovery = async (): Promise<ChatControllerApi | undefined> => {
        let initialized: ChatControllerApi | undefined
        while (!initialized) {
          try {
            initialized = await initializeController(launchOptions)
          } catch (error) {
            if (!options.recoverStartup || startupAbort.signal.aborted) throw error
            const action = await options.recoverStartup(error, screen)
            if (action === 'exit') return undefined
            if (action === 'back' && !(await prepareStartup())) return undefined
          }
        }
        return initialized
      }
      const controllerTask = initializeWithRecovery()
      const startupResult = await Promise.race([
        controllerTask.then((initializedController) => ({ controller: initializedController })),
        startupExitTask.then((exitCode) => ({ exitCode })),
      ])
      if ('exitCode' in startupResult) {
        void controllerTask.then(
          async (lateController) => {
            lateController?.close(startupResult.exitCode)
            await lateController?.dispose()
          },
          () => {}
        )
        return hardExit(startupResult.exitCode)
      }
      controller = startupResult.controller
      if (!controller) return pendingExitCode ?? 0
      startupContent = undefined
      if (pendingExitCode !== undefined) {
        controller.close(pendingExitCode)
        return pendingExitCode
      }
      started = true
    }
    if (!controller) {
      throw new Error('Controller initialization did not return a controller.')
    }
    if (options.exitAfterInitialization) return 0
    // Before the messages that wait, because the first request runs only in a chat that does nothing yet.
    startTasks.push(controller.start(options.firstRequest))
    handOver(waiting, controller)
    await instance!.waitUntilExit()
    return pendingExitCode ?? controller?.getSnapshot().exitCode ?? 0
  } finally {
    cleanup()

    const unsent =
      started || pendingExitCode !== undefined
        ? []
        : [...waiting.takeUnsent().map(({ input }) => input.text), composer.editor.input]
    for (const text of unsent.filter(Boolean)) output.write(`Not sent: ${sanitizeTerminalText(text)}\n`)

    const resumeSession = controller?.resumeSession
    if (resumeSession && controller?.getSnapshot().status === 'closed') {
      await new Promise<void>((resolve) => {
        output.write(`\nResume with: ${sessionResumeCommand(resumeSession)}\n`, () => resolve())
      })
    }

    const hardExitCode = controller?.hardExitCode
    if (hardExitCode !== undefined) {
      void controller?.dispose()
      hardExit(hardExitCode)
    }
    await Promise.allSettled([...startTasks, replacementTask, controller?.dispose()])
  }
}
