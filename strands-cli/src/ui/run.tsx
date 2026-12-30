import { createElement, type ComponentProps, type ReactElement } from 'react'
import { render, type Instance } from '#ink'
import { useTerminalInput } from './input.js'

import { ChatRoot, type ChatLaunch, type ProviderSetup, type SetupBridge, type McpTrustRequest } from './app.js'
import type { ChatControllerApi } from './chat/controller.js'
import type { ChatConversations, ChatConfigurationProject } from '../agent/types.js'
import type { CliConfigStore } from '../config/store.js'
import { configurationFromStore, type RequestSetup, type WorkspaceAction } from '../agent/configuration.js'
import { LoadedSources } from '../project/watch.js'
import { hardExitProcessTree } from '../terminal/process-tree.js'
import { openAgentProject } from '../terminal/open-editor.js'
import { runTerminalCommand } from '../terminal/run-command.js'
import {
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

/** Keeps the previous chat on screen, read-only, while its replacement starts. */
function reloadingController(previous: ChatControllerApi, close: (exitCode: number) => void): ChatControllerApi {
  const current = previous.getSnapshot()
  const snapshot = {
    ...current,
    // An AWS profile chosen in `/model` lists that profile's models once the agent is back.
    ...(current.panel?.kind === 'models' && current.panel.focusModels
      ? { panel: { ...current.panel, loading: true } }
      : {}),
    composerStatus: 'Reloading agent...',
  }
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    busy: false,
    hardExitCode: undefined,
    actionableCommandToken: () => undefined,
    start: async (): Promise<void> => {},
    submit: async () => undefined,
    steer: async () => undefined,
    steerQueued: () => false,
    updateQueuedPrompt: () => false,
    removeQueuedPrompt: () => false,
    moveQueuedPrompt: () => false,
    cancel: () => false,
    cancelAndRecall: () => undefined,
    close,
    dispose: async (): Promise<void> => {},
    dismissPanel: () => false,
    activatePanelRow: async () => false,
    openTask: () => false,
    openSkillDetail: () => false,
    openMcpDetail: () => false,
    retryMcpServer: async () => false,
    openModelPanel: async (): Promise<void> => {},
    openContextPanel: (): void => {},
  }
}

function ChatSession({
  onCancelStartup,
  ...props
}: ComponentProps<typeof ChatRoot> & { onCancelStartup(): void }): ReactElement {
  useTerminalInput(
    (input, key) => {
      if (key.ctrl && input === 'c') onCancelStartup()
    },
    { isActive: props.trustRequest !== undefined || (!props.controller && !props.setup) }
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
  let reloading: ChatControllerApi | undefined
  const loadedSources = new LoadedSources()
  let controllerFactory: ChatControllerFactory | undefined
  let instance: Instance | undefined
  const startTasks: Promise<void>[] = []
  let pendingExitCode: number | undefined
  let replacementTask: Promise<void> | undefined
  let launchOptions: ChatLaunch | undefined
  let trustRequest: McpTrustRequest | undefined
  let startupContent: ReactElement | undefined
  let startupStatus: string | undefined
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
    controller = undefined
    stopWatchingTitle()
    renderChat()
    try {
      await options.onWorkspaceAction(action, {
        signal: startupAbort.signal,
        show: (content, status): void => {
          startupContent = content
          startupStatus = status
          renderChat()
        },
        openProject: async (project): Promise<void> => {
          leaveTerminalMode()
          restoreTerminalModes(output)
          const wasRaw = input.isRaw
          try {
            if (input.isTTY) input.setRawMode(false)
            await openAgentProject(project)
          } finally {
            if (input.isTTY && wasRaw) input.setRawMode(true)
            if (!cleanedUp && alternateScreen) leaveTerminalMode = enterAlternateScreen(output)
          }
        },
      })
    } catch (error) {
      previous.showError?.('Workspace unchanged', error instanceof Error ? error.message : String(error))
    } finally {
      controller = previous
      startupContent = undefined
      startupStatus = undefined
      replacementTask = undefined
      resumeVoice?.()
      if (!cleanedUp) {
        watchTerminalTitle(previous)
        renderChat()
        previous.allowReload?.(loadedSources)
      }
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
    if (changed && !controller) launchOptions = launch
    resolveSetup(exitCode)
    if (exitCode === 0 && changed && controller && controllerFactory && instance && !replacementTask) {
      const previousController = controller
      previousController.clearReloadStatus?.()
      previousController.holdReload?.()
      const resumeVoiceInput = previousController.pauseVoiceInput?.(launch?.configuration !== undefined)
      controller = undefined
      reloading = reloadingController(previousController, closeForExit)
      instance.rerender(chatRoot())
      replacementTask = (async (): Promise<void> => {
        const conversations = await previousController.captureConversations?.()
        const { panel } = previousController.getSnapshot()
        const replacement = await initializeController(launch, conversations)
        replacement.adoptVoice?.(previousController)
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
            inkOutputs.stderr.write(`error: Failed to apply setup: ${sanitizeTerminalText(message)}\n`)
            previousController.showError?.('Setup failed', message)
          }
          controller = previousController
          if (pendingExitCode !== undefined) {
            await previousController.dispose()
          }
        })
        .finally(() => {
          replacementTask = undefined
          reloading = undefined
          resumeVoiceInput?.()
          if (pendingExitCode === undefined && controller) {
            watchTerminalTitle(controller)
            instance!.rerender(chatRoot())
            if (controller !== previousController) {
              startTasks.push(controller.start())
            }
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
    const previousConfiguration = config && launch?.configuration ? configurationFromStore(config) : undefined
    let replacement: ChatControllerApi | undefined
    try {
      startupAbort.signal.throwIfAborted()
      if (launch?.configuration) {
        if (!config) throw new Error('Configuration is unavailable.')
        // The factory reads this store; keep the saved definition intact until it succeeds.
        await config.saveSetup(launch.configuration, { agentProject: launch.agentProject, persist: false })
      }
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
      } else if (launch?.profile && !launch.profileSaved) {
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
  const discardInputBeforeFirstFrame = (chunk: Buffer | string): void => {
    if (chunk.toString().includes('\u0003')) closeForExit(130)
  }
  const stopDiscardingInput = (): void => {
    if (!terminalTheme.input.listeners('data').includes(discardInputBeforeFirstFrame)) return
    terminalTheme.input.off('data', discardInputBeforeFirstFrame)
    terminalTheme.input.pause()
  }
  const closeForExit = (exitCode: number): void => {
    pendingExitCode ??= exitCode
    if (!startupAbort.signal.aborted) {
      startupAbort.abort(new Error(`Startup cancelled with exit code ${pendingExitCode}.`))
      resolveStartupExit(pendingExitCode)
    }
    controller?.close(pendingExitCode)
    instance?.unmount()
  }
  const shownChat = (): ChatControllerApi | undefined => controller ?? reloading
  const chatRoot = (): ReactElement => {
    const shown = shownChat()
    return createElement(ChatSession, {
      ...(shown ? { controller: shown } : {}),
      intro: options.intro !== false,
      setup: options.setup === true,
      ...(options.providerSetup ? { providerSetup: options.providerSetup } : {}),
      ...(options.config ? { config: options.config } : {}),
      ...(trustRequest ? { trustRequest } : {}),
      ...(startupContent ? { startupContent } : {}),
      ...(startupStatus ? { startupStatus } : {}),
      setupBridge,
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
  }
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
    stopDiscardingInput()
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
    await terminalTheme.ready
    if (pendingExitCode !== undefined) return pendingExitCode
    restoreTerminalTitle = saveTerminalTitle(output)
    if (typeof source === 'function') {
      controllerFactory = source
    } else {
      controller = source
      watchTerminalTitle(controller)
    }
    if (!options.prepare && (controller || controllerFactory || options.setup)) renderChat()
    if (options.prepare) terminalTheme.input.on('data', discardInputBeforeFirstFrame)
    const showStartup = (): void => {
      clearTimeout(startupStatusReveal)
      startupStatusReveal = undefined
      if (!instance) stopDiscardingInput()
      renderChat()
    }
    const screen: StartupScreen = {
      signal: startupAbort.signal,
      show: (content, status): void => {
        if (startupAbort.signal.aborted) return
        startupContent = content
        startupStatus = status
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
      startupStatus = undefined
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
      startupStatus = undefined
      if (pendingExitCode !== undefined) {
        controller.close(pendingExitCode)
        return pendingExitCode
      }
      watchTerminalTitle(controller)
      renderChat()
    }
    if (!controller) {
      throw new Error('Controller initialization did not return a controller.')
    }
    if (options.exitAfterInitialization) return 0
    startTasks.push(controller.start(options.firstRequest))
    controller.allowReload?.(loadedSources)
    await instance!.waitUntilExit()
    return pendingExitCode ?? controller?.getSnapshot().exitCode ?? 0
  } finally {
    cleanup()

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
