import { resolve } from 'node:path'
import { containsPath } from '../../paths.js'
import { type HarnessAgentConfig } from '@strands-agents/harness'

import { createBuiltinToolsRuntime, type RequestSetup } from '../../agent/configuration.js'
import { configurationSource } from '../../config/source.js'
import { agentPrivatePaths, exportAgentProject, exportSourceProject } from '../../project/export.js'
import { type ChatConfigurationSource, type ChatConversation, type ChatConversations } from '../../agent/types.js'
import { appearanceUnavailable, type ChatSettings } from '../../config/settings.js'
import { ChatController, type ChatControllerOptions } from './controller.js'
import type { ChatContextWindowControl, ChatRuntimeInfo, FailedTurnRecord } from './types.js'
import { isUnresolvedBackgroundTask } from './state.js'
import { ConversationManager, type InitialConversations } from './conversations.js'
import type { ConversationManagerOptions } from './conversations.js'
import { CliConfigStore, type ProviderEnvironment } from '../../config/store.js'
import { AgentMessaging } from '../../agent/messaging.js'
import { AgentModelRuntime } from '../../model/runtime.js'
import { discoverAwsConfiguration } from '../../model/aws-config.js'
import {
  sessionSettings,
  DEFAULT_SESSION_DIR,
  FileSessionRuntime,
  lastUsedSession,
  SessionRootCatalog,
  type SessionTarget,
} from '../../session/sessions.js'
import { HARNESS_VERSION } from '../../package-version.js'
import { resolveSkillPaths } from '../../agent/skills.js'
import { DEFAULT_STREAM_PRESENTATION } from './stream-presentation.js'
import { errorMessage } from '../../terminal/text.js'
import { PythonVoiceSession } from '../../agent/voice.js'
import { importAgentProject, type ImportedAgentProject } from '../../project/import.js'
import { PythonBackend, type PythonOptions } from '../../project/python.js'
import { TypescriptBackend, type TypescriptInit } from '../../project/typescript-backend.js'
import type { ProjectWatch } from '../../project/watch.js'
import type { AgentExtensionHost } from '../../agent/extension.js'
import type { profileBaseCliChat } from '../../dev/base-cli.js'
import type { EvalsAgentFacts } from '../../dev/evals/host.js'
import type { DevWorkspace } from '../../dev/workspace.js'
import type { DevStateManager } from '../../dev/runtime.js'
import {
  createInteractiveRuntime,
  type CreateInteractiveRuntimeOptions,
  type RuntimeBackendRequest,
} from '../../agent/runtime.js'

async function restoreSessionNames(
  sessions: FileSessionRuntime,
  conversation?: ChatConversation
): Promise<Pick<SessionTarget, 'name' | 'agentName'>> {
  const names: Pick<SessionTarget, 'name' | 'agentName'> = sessions.current
    ? await sessions.resolve(sessions.current)
    : {}
  if (!conversation?.agentName) return names
  const previous = conversation.session
  const current = sessions.currentTarget
  if (
    current &&
    conversation.agentName !== names.agentName &&
    (!previous ||
      previous.sessionId !== current.sessionId ||
      resolve(previous.sessionDirectory) !== current.sessionDirectory)
  ) {
    await sessions.renameAgent(conversation.agentName)
  }
  return { ...names, agentName: conversation.agentName }
}

/** A dev workspace's chat, and what it adds to the runtime line, each controller, and the conversation manager. */
interface DevChat {
  readonly workspace: DevWorkspace
  readonly baseCli: Awaited<ReturnType<typeof profileBaseCliChat>>
  readonly extension: AgentExtensionHost
  readonly runtime: Pick<ChatRuntimeInfo, 'devWorkspace'>
  controller(agent: () => EvalsAgentFacts, turnedOff: readonly DevStateManager[]): Partial<ChatControllerOptions>
  readonly manager: Partial<ConversationManagerOptions>
  failedTurns(sessionId: string): Promise<FailedTurnRecord>
}

const loadDevChat = async (
  path: string,
  project: ImportedAgentProject,
  config: CliConfigStore,
  requestSetup: RequestSetup,
  agent: () => EvalsAgentFacts
): Promise<DevChat | undefined> => {
  const [
    { readDevWorkspace },
    { profileBaseCliChat },
    { devChatExtension },
    { saveAgentChoices },
    telemetry,
    { devStateNotice: stateNotice },
    { evalsDevChatPart, evalsDevCommands },
    { devFailedTurnRecord },
  ] = await Promise.all([
    import('../../dev/workspace.js'),
    import('../../dev/base-cli.js'),
    import('../../dev/chat-extension.js'),
    import('../../dev/agent-choices.js'),
    import('../../dev/telemetry.js'),
    import('../../dev/runtime.js'),
    import('../../dev/evals/chat/command.js'),
    import('../../dev/failed-turns.js'),
  ])
  const workspace = await readDevWorkspace(path)
  if (!workspace) return undefined
  const baseCli = await profileBaseCliChat(workspace)
  telemetry.configureDevTelemetry({
    enabled: await telemetry.savedTelemetryChoice(config),
    harness: baseCli ? 'base-cli' : project.language,
  })
  telemetry.recordDevEvent('dev_launch')
  const extension = devChatExtension(workspace, project, [evalsDevChatPart(workspace, project, agent)])
  return {
    workspace,
    baseCli,
    extension,
    runtime: {
      devWorkspace: {
        root: workspace.directory ?? workspace.root,
        entrypoint: project.entrypoint,
        boundEntrypoint: workspace.entrypoint,
        origin: workspace.config.origin.kind,
      },
    },
    controller: (info, turnedOff): Partial<ChatControllerOptions> => {
      const devStateNotice = stateNotice(turnedOff)
      return {
        ...(devStateNotice ? { devStateNotice } : {}),
        workspaceAction: (action): void => requestSetup({ workspaceAction: action }),
        devCommands: evalsDevCommands(workspace, project, info, () => config.snapshot().settings),
        skillsWithoutCommands: extension.extension.skills.map(({ name }) => name),
        saveAgentOptions: (change) =>
          baseCli ? baseCli.saveAgentOptions(change) : saveAgentChoices(workspace, change),
      }
    },
    manager: {
      reloadProject: (conversationId, paths): void =>
        requestSetup({ agentProject: project.entrypoint, conversationId, reloadedFiles: paths }),
      ...(baseCli
        ? {
            configWatch: {
              ...baseCli.configWatch,
              // A dev chat's settings sit under the workspace layer, so the watch takes in what cli.toml shares.
              changed: (): Promise<boolean> => baseCli.configWatch.changed(config),
              settings: (): ChatSettings => config.snapshot().settings,
            },
          }
        : {}),
    },
    failedTurns: (sessionId) => devFailedTurnRecord(workspace.directory ?? workspace.root, sessionId),
  }
}

const devFailedTurnsOption = async (
  dev: DevChat | undefined,
  { sessionId, sessionIdentity }: { readonly sessionId?: string | undefined; readonly sessionIdentity?: unknown }
): Promise<{ failedTurns?: FailedTurnRecord }> =>
  dev && sessionIdentity !== undefined && sessionId ? { failedTurns: await dev.failedTurns(sessionId) } : {}

const nestedWorkspace = (project: ImportedAgentProject, workspace: DevWorkspace | undefined): string[] =>
  workspace?.directory && workspace.directory !== project.root && containsPath(project.root, workspace.directory)
    ? [workspace.directory]
    : []

export async function createTypescriptChat(
  path: string,
  config: CliConfigStore,
  options: Omit<TypescriptInit, 'project' | 'config' | 'peerEndpointId'>,
  signal: AbortSignal,
  requestSetup: RequestSetup,
  conversations?: ChatConversations,
  conversationId = conversations?.activeId,
  projectWatch?: ProjectWatch
): Promise<ConversationManager> {
  const project = importAgentProject(path)
  let devAgent = (): EvalsAgentFacts => ({})
  const dev = options.args.dev?.workspace
    ? await loadDevChat(options.args.dev.workspace, project, config, requestSetup, () => devAgent())
    : undefined
  const devWorkspace = dev?.workspace
  const baseCli = dev?.baseCli
  const extension = dev?.extension
  const messaging = new AgentMessaging()
  const catalog = await SessionRootCatalog.load(
    options.args.dev?.workspace ? resolve(options.args.dev.workspace, '.strands/state/catalog') : undefined
  ).catch(() => undefined)
  let nextEndpoint = 1
  for (const entry of conversations?.entries ?? []) {
    nextEndpoint = Math.max(nextEndpoint, Number(entry.id.slice('agent-'.length)) + 1)
  }
  let disposed = false
  const openController = async (
    initialOptions: typeof options,
    peerEndpointId = `agent-${nextEndpoint++}`,
    settings?: Partial<ChatSettings>
  ): Promise<ChatController> => {
    if (disposed) throw new Error('Runtime is disposed.')
    const { backend, messages } = await TypescriptBackend.open(
      { ...initialOptions, project, peerEndpointId },
      config,
      messaging,
      signal,
      extension
    )
    devAgent = (): EvalsAgentFacts => ({ ...backend.info?.(), sessionDirectory: backend.sessionDirectory })
    try {
      signal.throwIfAborted()
      if (disposed) throw new Error('Runtime was disposed while building an agent.')
      const sessions = new FileSessionRuntime(backend, backend.sessionDirectory, {
        ...(catalog ? { catalog } : {}),
        workspace: backend.cwd,
        currentSessionResumable: backend.sessionIdentity !== undefined,
      })
      const conversation = initialOptions.conversation
      const { name: sessionName, agentName } = await restoreSessionNames(sessions, conversation)
      const failedTurns = await devFailedTurnsOption(dev, backend)
      if (disposed) throw new Error('Runtime was disposed while building an agent.')
      const controller = new ChatController(backend, {
        runtime: {
          version: HARNESS_VERSION,
          ...dev?.runtime,
          cwd: backend.cwd,
          session: sessionName ?? backend.sessionId ?? (backend.state.managedSession ? 'managed' : 'in-memory'),
          ...(sessionName ? { sessionName } : {}),
          ...(agentName ? { agent: agentName } : {}),
        },
        settings: { ...config.snapshot().settings, ...settings },
        initialMessages: messages,
        ...(conversation ? { initialTurns: conversation.completedTurns } : {}),
        ...(conversation?.peerMessages ? { initialPeerMessages: conversation.peerMessages } : {}),
        ...failedTurns,
        ...(conversation?.configurationBaseline
          ? { initialConfigurationBaseline: conversation.configurationBaseline }
          : {}),
        sessions,
        skills: backend.skills,
        mcp: backend.mcp,
        streamPresentation: DEFAULT_STREAM_PRESENTATION,
        setSettings: async (next): Promise<void> => {
          await (baseCli ? baseCli.saveSettings(config, next) : config.setSettings(next))
          await backend.syncConfiguration()
        },
        requestSetup,
        ...dev?.controller(() => backend.info?.() ?? {}, backend.state.turnedOffState),
        ...providerAccess(config, requestSetup, () => ({ agentProject: project.entrypoint }), peerEndpointId),
        project,
        exportAgentProject: (language, destination, output): Promise<string | undefined> =>
          exportSourceProject(
            project,
            backend.name,
            language,
            backend.privatePaths === null
              ? null
              : [backend.sessionDirectory, ...backend.privatePaths, ...nestedWorkspace(project, devWorkspace)],
            destination,
            output
          ),
        configurationSource: (): ChatConfigurationSource =>
          configurationSource(
            backend.state.profile,
            project,
            config.snapshot().profileBaseDir ?? options.initialWorkspace
          ),
        useExportedProject: (agentProject): void => requestSetup({ agentProject, conversationId: peerEndpointId }),
        peerEndpointId,
      })
      backend.onAppearance = (input): Promise<string> => controller.changeAppearance(input)
      const stopController = controller.subscribe(() => {
        if (controller.busy) return
        const snapshot = controller.getSnapshot()
        const complete = snapshot.completedTurns.at(-1)?.status === 'complete'
        if (complete && snapshot.tasks.some(isUnresolvedBackgroundTask)) return
        const change = backend.takeConfigurationChange()
        if (!change) return
        if (complete) {
          requestSetup({ ...change, conversationId: peerEndpointId })
        } else {
          const message =
            'The turn did not complete, so the configuration was not applied. The previous agent remains active. ' +
            'Ask the agent to apply the draft again when ready.'
          controller.showError('Setup not applied', message)
          void change.onFailure?.(message).catch((error: unknown) => {
            controller.showError('Setup not applied', `${message}\nCould not save this notice: ${errorMessage(error)}`)
          })
        }
      })
      const stopConfiguration = backend.subscribeConfiguration(() => controller.refreshConfiguration())
      backend.onDispose(() => {
        stopController()
        stopConfiguration()
        messaging.unregister(peerEndpointId)
      })
      messaging.register({
        id: peerEndpointId,
        name: peerEndpointId,
        status: () => (controller.busy ? 'working' : 'idle'),
        enqueue: (message) => controller.enqueuePeerMessage(message, true),
      })
      return controller
    } catch (error) {
      await backend.dispose()
      throw error
    }
  }
  const entries: InitialConversations['entries'][number][] = []
  try {
    if (conversations) {
      for (const entry of conversations.entries) {
        const controller = await openController(
          {
            ...options,
            cwd: entry.conversation.workspace,
            conversation: entry.conversation,
            preserveSession: entry.id !== conversationId,
          },
          entry.id
        )
        entries.push({
          id: entry.id,
          title: controller.name,
          description: entry.description,
          controller,
        })
      }
    } else {
      const controller = await openController(options)
      entries.push({
        id: 'agent-1',
        title: controller.name,
        description: controller.backend.info?.().description || 'Primary agent',
        controller,
      })
    }
    return new ConversationManager(
      { activeId: conversations?.activeId ?? 'agent-1', entries },
      {
        fork: async (source): Promise<ChatController> => {
          if (!(source.backend instanceof TypescriptBackend)) throw new Error('Expected a TypeScript conversation.')
          const seed = await source.backend.captureFork()
          return openController(
            {
              ...options,
              cwd: source.backend.cwd,
              sessionDirectory: source.backend.sessionDirectory,
              freshSession: true,
              seed,
            },
            undefined,
            source.getSnapshot().settings
          )
        },
        resume: async (source, target): Promise<ChatController> => {
          if (!(source.backend instanceof TypescriptBackend)) throw new Error('Expected a TypeScript conversation.')
          await source.backend.flush()
          return openController(
            {
              ...options,
              cwd: target.workspace,
              sessionId: target.sessionId,
              sessionDirectory: target.sessionDirectory,
              selection: source.backend.modelSelection(),
              restoreSeedMessages: false,
            },
            undefined,
            source.getSnapshot().settings
          )
        },
        dispose: (): void => {
          disposed = true
        },
        agentMessaging: messaging,
        voice: new PythonVoiceSession({ cwd: options.initialWorkspace }),
        project,
        projectPrivatePaths: entries.some(
          ({ controller }) => (controller.backend as TypescriptBackend).privatePaths === null
        )
          ? null
          : entries.flatMap(({ controller }) => {
              const backend = controller.backend as TypescriptBackend
              return [
                backend.sessionDirectory,
                ...(backend.privatePaths ?? []),
                ...nestedWorkspace(project, devWorkspace),
              ].map((path) => resolve(backend.cwd, path))
            }),
        ...(projectWatch ? { projectWatch } : {}),
        reloadProject: (conversationId): void => requestSetup({ agentProject: project.entrypoint, conversationId }),
        ...dev?.manager,
      }
    )
  } catch (error) {
    disposed = true
    await Promise.allSettled(entries.map(({ controller }) => controller.dispose()))
    throw error
  }
}

export async function createPythonChat(
  path: string,
  config: CliConfigStore,
  options: PythonOptions,
  signal: AbortSignal,
  requestSetup: RequestSetup,
  conversations?: ChatConversations,
  conversationId = conversations?.activeId,
  projectWatch?: ProjectWatch
): Promise<ConversationManager> {
  const project = importAgentProject(path)
  let devAgent = (): EvalsAgentFacts => ({})
  const dev = options.devWorkspace
    ? await loadDevChat(options.devWorkspace, project, config, requestSetup, () => devAgent())
    : undefined
  const devWorkspace = dev?.workspace
  const baseCli = dev?.baseCli
  const extension = dev?.extension
  const createController = async (backend: PythonBackend, conversation?: ChatConversation): Promise<ChatController> => {
    devAgent = (): EvalsAgentFacts => ({ ...backend.info?.(), sessionDirectory: backend.sessionDirectory })
    const snapshot = config.snapshot()
    const sessions = new FileSessionRuntime(backend, backend.sessionDirectory, {
      workspace: backend.cwd,
      currentSessionResumable: backend.sessionIdentity !== undefined,
    })
    const { name: sessionName, agentName } = await restoreSessionNames(sessions, conversation)
    const failedTurns = await devFailedTurnsOption(dev, backend)
    const controller: ChatController = new ChatController(backend, {
      runtime: {
        cwd: backend.cwd,
        version: HARNESS_VERSION,
        ...dev?.runtime,
        session: sessionName ?? backend.sessionId ?? 'managed',
        ...(sessionName ? { sessionName } : {}),
        ...(agentName ? { agent: agentName } : {}),
      },
      settings: snapshot.settings,
      initialMessages: backend.messages,
      ...(conversation ? { initialTurns: conversation.completedTurns } : {}),
      ...failedTurns,
      ...(conversation?.configurationBaseline
        ? { initialConfigurationBaseline: conversation.configurationBaseline }
        : {}),
      sessions,
      skills: { list: () => Promise.resolve(backend.skills), activate: (name) => backend.activateSkill(name) },
      skillNames: backend.skills.map((skill) => skill.name),
      setSettings: (settings) => (baseCli ? baseCli.saveSettings(config, settings) : config.setSettings(settings)),
      requestSetup,
      ...dev?.controller(() => backend.info?.() ?? {}, backend.turnedOffState),
      ...providerAccess(config, requestSetup, () => ({ agentProject: project.entrypoint })),
      project,
      exportAgentProject: (language, destination, output): Promise<string | undefined> => {
        const privatePaths = backend.privatePaths
        return exportSourceProject(
          project,
          backend.name,
          language,
          privatePaths === null ? null : [...privatePaths, ...nestedWorkspace(project, devWorkspace)],
          destination,
          output
        )
      },
      configurationSource: () => configurationSource(config.snapshot().profile, project),
    })
    backend.onAppearance = (input): Promise<string> => controller.changeAppearance(input)
    for (const text of backend.missingServers) controller.notify('error', text)
    controller.subscribe(() => {
      const change = controller.busy ? undefined : backend.takeReloadRequest()
      if (change) requestSetup(change)
    })
    return controller
  }
  const openController = async (
    initialOptions: PythonOptions,
    conversation?: ChatConversation
  ): Promise<ChatController> => {
    const backend = await PythonBackend.open(project, config, initialOptions, signal, extension)
    try {
      if (conversation) await backend.restoreConversation(conversation)
      return await createController(backend, conversation)
    } catch (error) {
      await backend.dispose()
      throw error
    }
  }
  const entries: InitialConversations['entries'][number][] = []
  try {
    if (conversations) {
      for (const entry of conversations.entries) {
        const conversation = entry.conversation
        const controller = await openController(
          {
            ...options,
            interactive: true,
            cwd: conversation.workspace,
            ...(conversation.sourceSelection ? { sourceSelection: conversation.sourceSelection } : {}),
            ...(conversation.session
              ? { restoreSession: { identity: conversation.session, preserve: entry.id !== conversationId } }
              : {}),
          },
          conversation
        )
        entries.push({
          id: entry.id,
          title: controller.name,
          description: entry.description,
          controller,
        })
      }
    } else {
      const controller = await openController({ ...options, interactive: true })
      entries.push({
        id: 'agent-1',
        title: controller.name,
        description: controller.backend.info?.().description || 'Primary agent',
        controller,
      })
    }
    let privatePaths: string[] | null = []
    for (const { controller } of entries) {
      const paths = (controller.backend as PythonBackend).privatePaths
      if (paths === null) {
        privatePaths = null
        break
      }
      privatePaths.push(...paths)
    }
    return new ConversationManager(
      { activeId: conversations?.activeId ?? 'agent-1', entries },
      {
        fork: async (source): Promise<ChatController> => {
          if (!(source.backend instanceof PythonBackend)) throw new Error('Expected a Python conversation.')
          return createController(await source.backend.fork({ ...options, interactive: true }, signal))
        },
        resume: async (_source, target): Promise<ChatController> =>
          openController({
            ...options,
            interactive: true,
            sessionId: target.sessionId,
            sessionDir: target.sessionDirectory,
            cwd: target.workspace,
            resume: true,
          }),
        voice: new PythonVoiceSession({ cwd: options.cwd ?? process.cwd() }),
        project,
        projectPrivatePaths:
          privatePaths === null ? null : [...privatePaths, ...nestedWorkspace(project, devWorkspace)],
        ...(projectWatch ? { projectWatch } : {}),
        reloadProject: (conversationId): void => requestSetup({ agentProject: project.entrypoint, conversationId }),
        ...dev?.manager,
      }
    )
  } catch (error) {
    await Promise.allSettled(entries.map(({ controller }) => controller.dispose()))
    throw error
  }
}

interface CreateInteractiveChatOptions extends Omit<
  CreateInteractiveRuntimeOptions,
  'config' | 'agentMessaging' | 'peerMessageRouter' | 'configurationEnabled' | 'allowRebuild' | 'onModelChange'
> {
  persistModelChanges?: boolean
  persistContextWindowLimit?: boolean
  /** Opens the conversation of the workspace that was used last. */
  continueSession?: boolean
  configPath?: string
  config?: CliConfigStore
  requestSetup?: RequestSetup
}

interface ControllerRequest extends Omit<RuntimeBackendRequest, 'peerEndpointId'> {
  peerEndpointId?: string
  settings?: Partial<ChatSettings>
}

export async function createInteractiveChat(
  options: CreateInteractiveChatOptions = {},
  conversations?: ChatConversations,
  conversationId = conversations?.activeId
): Promise<ConversationManager> {
  const initialWorkspace = resolve(options.cwd ?? process.cwd())
  const configuredSessionSettings = sessionSettings(options.agentOptions?.session)
  const initialSessionDirectory = resolve(initialWorkspace, configuredSessionSettings.dir ?? DEFAULT_SESSION_DIR)
  const configuredSessionId = configuredSessionSettings.id
  // A `SessionManager` instance on `session` is honored like the SDK's `sessionManager`.
  const configuredSessionManager = options.agentOptions?.sessionManager ?? configuredSessionSettings.manager
  const config = options.config ?? (await CliConfigStore.load(options.configPath))
  const agentMessaging = new AgentMessaging()
  const owner = await createInteractiveRuntime({
    ...options,
    config,
    agentMessaging,
    configurationEnabled: options.requestSetup !== undefined,
    ultrafast: {
      enabled: config.snapshot().settings.ultrafast === true,
      save: async (ultrafast): Promise<void> => {
        if (options.persistModelChanges !== false) await config.setSettings({ ultrafast })
      },
    },
    onModelChange: async (change): Promise<void> => {
      if (options.persistModelChanges !== false) await config.setProfileModel(change.model, change.effort)
    },
  })
  const controllerContexts = new WeakMap<ChatController, { workspace: string; sessionDirectory: string }>()
  const runtimes = new Set<AgentModelRuntime>()
  const controllers = new Set<ChatController>()
  const saveContextWindowLimit = async (limit: number | null): Promise<void> => {
    owner.setContextWindowLimit(limit)
    for (const controller of controllers) controller.refreshContextWindow()
    if (options.persistContextWindowLimit !== false) await config.setProfileContextWindowLimit(limit)
  }
  let nextPeerEndpoint = 1
  for (const entry of conversations?.entries ?? []) {
    nextPeerEndpoint = Math.max(nextPeerEndpoint, Number(entry.id.slice('agent-'.length)) + 1)
  }

  const createController = async (
    request: ControllerRequest,
    conversation?: ChatConversation
  ): Promise<ChatController> => {
    const peerEndpointId = request.peerEndpointId ?? `agent-${nextPeerEndpoint++}`
    const workspace = resolve(request.workspace)
    const sessionDirectory = resolve(request.sessionDirectory)
    const configSnapshot = config.snapshot()
    let resetConfigurationPreview: (() => void) | undefined
    let changeAppearance = appearanceUnavailable
    let stopConfigurationWatch: (() => void) | undefined
    const {
      runtime,
      backend,
      mcp,
      skills,
      sessions,
      configuration,
      profile: currentProfile,
    } = await owner.createBackend(
      {
        ...request,
        peerEndpointId,
        onConfigurationDiscard: (): void => resetConfigurationPreview?.(),
        changeAppearance: (input): Promise<string> => changeAppearance(input),
        onDispose: (): void => stopConfigurationWatch?.(),
      },
      conversation
    )
    try {
      const { name: sessionName, agentName } = await restoreSessionNames(sessions, conversation)
      const controller = new ChatController(backend, {
        runtime: {
          version: HARNESS_VERSION,
          session: sessionName ?? runtime.sessionId ?? (request.sessionManager !== undefined ? 'managed' : 'in-memory'),
          ...(sessionName ? { sessionName } : {}),
          ...(agentName ? { agent: agentName } : {}),
          cwd: workspace,
        },
        settings: { ...configSnapshot.settings, ...request.settings },
        sessions,
        skills,
        mcp,
        streamPresentation: DEFAULT_STREAM_PRESENTATION,
        initialMessages: runtime.agent.messages,
        ...(conversation ? { initialTurns: conversation.completedTurns } : {}),
        ...(conversation?.peerMessages ? { initialPeerMessages: conversation.peerMessages } : {}),
        ...(conversation?.configurationBaseline
          ? { initialConfigurationBaseline: conversation.configurationBaseline }
          : {}),
        setSettings: (settings): Promise<void> => config.setSettings(settings),
        ...(options.project
          ? { project: options.project }
          : {
              contextWindow: {
                read: (): ReturnType<ChatContextWindowControl['read']> =>
                  runtime.contextWindowSetting() ?? {
                    unavailable:
                      currentProfile().contextManager === false ? 'Context strategy is off' : 'Set by the custom model',
                  },
                save: saveContextWindowLimit,
              },
            }),
        exportAgentProject: (language, destination, output): Promise<string | undefined> => {
          if (options.project) {
            const privatePaths = agentPrivatePaths(runtime.agent)
            return exportSourceProject(
              options.project,
              runtime.agent.name,
              language,
              privatePaths === null ? null : [sessionDirectory, ...privatePaths],
              destination,
              output
            )
          }
          const profile = configuration?.profile() ?? currentProfile()
          const baseDir = configSnapshot.profileBaseDir ?? initialWorkspace
          return exportAgentProject(
            profile,
            language,
            resolveSkillPaths(
              typeof profile.skills === 'object' ? [...profile.skills] : profile.skills,
              baseDir,
              false
            ),
            baseDir,
            destination,
            output
          )
        },
        ...(configuration
          ? {
              configurationSource: (): ChatConfigurationSource =>
                configurationSource(
                  configuration.profile(),
                  options.project,
                  configSnapshot.profileBaseDir ?? initialWorkspace
                ),
            }
          : {}),
        ...(options.requestSetup
          ? {
              requestSetup: options.requestSetup,
              ...providerAccess(
                config,
                options.requestSetup,
                () => (options.project ? { agentProject: options.project.entrypoint } : { profile: currentProfile() }),
                peerEndpointId
              ),
              useExportedProject: (path: string): void =>
                options.requestSetup?.({ agentProject: path, conversationId: peerEndpointId }),
            }
          : {}),
        ...(options.requestSetup && !options.project
          ? {
              builtinTools: createBuiltinToolsRuntime(currentProfile, options.requestSetup, peerEndpointId),
            }
          : {}),
        peerEndpointId,
      })
      resetConfigurationPreview = (): void => controller.refreshConfiguration(true)
      changeAppearance = (input): Promise<string> => controller.changeAppearance(input)
      if (configuration) {
        stopConfigurationWatch = controller.subscribe(() => {
          if (controller.busy) return
          const snapshot = controller.getSnapshot()
          const complete = snapshot.completedTurns.at(-1)?.status === 'complete'
          if (complete && snapshot.tasks.some(isUnresolvedBackgroundTask)) return
          const change = configuration.takePending()
          if (!change) return
          if (complete) {
            options.requestSetup?.({ ...change, conversationId: peerEndpointId })
          } else {
            const message =
              'The turn did not complete, so the configuration was not applied. The previous agent remains active. ' +
              'Ask the agent to apply the draft again when ready.'
            controller.showError('Setup not applied', message)
            void change.onFailure?.(message).catch((error: unknown) => {
              controller.showError(
                'Setup not applied',
                `${message}\nCould not save this notice: ${errorMessage(error)}`
              )
            })
          }
        })
      }
      agentMessaging.register({
        id: peerEndpointId,
        name: peerEndpointId,
        status: () => (controller.backend.streamPeer === undefined ? undefined : controller.busy ? 'working' : 'idle'),
        enqueue: (message): boolean => controller.enqueuePeerMessage(message, true),
      })
      controllerContexts.set(controller, { workspace, sessionDirectory })
      runtimes.add(runtime)
      controllers.add(controller)
      return controller
    } catch (error) {
      await backend.dispose()
      throw error
    }
  }

  const entries: InitialConversations['entries'][number][] = []
  try {
    if (conversations) {
      for (const entry of conversations.entries) {
        const session = entry.conversation.session
        const preserveSession =
          session &&
          (entry.id !== conversationId ||
            (session.configured.sessionId === (configuredSessionId ?? null) &&
              session.configured.sessionDir === initialSessionDirectory))
        const controller = await createController(
          {
            peerEndpointId: entry.id,
            workspace: entry.conversation.workspace,
            sessionDirectory: preserveSession ? session.sessionDirectory : initialSessionDirectory,
            ...(preserveSession
              ? { sessionId: session.sessionId }
              : configuredSessionId
                ? { sessionId: configuredSessionId }
                : {}),
            ...(entry.id === 'agent-1' && configuredSessionManager !== undefined
              ? { sessionManager: configuredSessionManager }
              : {}),
            ...(!options.project && entry.id !== conversationId && entry.conversation.selection
              ? { selection: entry.conversation.selection }
              : {}),
          },
          entry.conversation
        )
        entries.push({
          id: entry.id,
          title: controller.name,
          description: entry.description,
          controller,
        })
      }
    } else {
      const continued = options.continueSession
        ? await lastUsedSession(initialSessionDirectory, initialWorkspace)
        : undefined
      const sessionId = continued ?? configuredSessionId
      const primary = await createController({
        workspace: initialWorkspace,
        sessionDirectory: initialSessionDirectory,
        ...(sessionId ? { sessionId } : {}),
        ...(configuredSessionManager !== undefined ? { sessionManager: configuredSessionManager } : {}),
      })
      entries.push({
        id: 'agent-1',
        title: primary.name,
        description: primary.backend.info?.().description || 'Primary agent',
        controller: primary,
      })
    }
    const project = options.project
    return new ConversationManager(
      { activeId: conversations?.activeId ?? 'agent-1', entries },
      {
        fork: async (source): Promise<ChatController> => {
          const seed = source.backend.forkState?.()
          const context = controllerContexts.get(source)
          if (!seed || !context) {
            throw new Error('Only Strands-backed conversations can be forked.')
          }
          const stash = await source.backend.forkStash?.()
          return createController({
            workspace: context.workspace,
            sessionDirectory: context.sessionDirectory,
            seed: { ...seed, ...(stash && { stash }) },
            settings: source.getSnapshot().settings,
          })
        },
        resume: async (source, target: SessionTarget): Promise<ChatController> => {
          const seed = source.backend.forkState?.()
          if (!seed) {
            throw new Error('Only Strands-backed conversations can open saved sessions.')
          }
          return createController({
            workspace: target.workspace,
            sessionDirectory: target.sessionDirectory,
            sessionId: target.sessionId,
            seed,
            restoreSeedMessages: false,
            settings: source.getSnapshot().settings,
          })
        },
        dispose: owner.dispose,
        agentMessaging,
        voice: new PythonVoiceSession({ cwd: initialWorkspace }),
        ...(project && options.requestSetup
          ? {
              project,
              projectPrivatePaths: [...runtimes].some((runtime) => agentPrivatePaths(runtime.agent) === null)
                ? null
                : [
                    initialSessionDirectory,
                    ...[...runtimes].flatMap((runtime) =>
                      (agentPrivatePaths(runtime.agent) ?? []).map((path) => resolve(initialWorkspace, path))
                    ),
                  ],
              reloadProject: (conversationId: string): void =>
                options.requestSetup?.({ agentProject: project.entrypoint, conversationId }),
            }
          : {}),
      }
    )
  } catch (error) {
    await Promise.allSettled(entries.map(({ controller }) => controller.dispose()))
    await owner.dispose()
    throw error
  }
}

function providerAccess(
  config: CliConfigStore,
  requestSetup: RequestSetup,
  /** What runs now, because the chat reloads it with the new values. */
  agent: () => { profile: HarnessAgentConfig } | { agentProject: string },
  conversationId?: string
): Required<Pick<ChatControllerOptions, 'awsProfile' | 'credentials'>> {
  const reload = (providerEnvironment: ProviderEnvironment, awsProfileChosen = false): void =>
    requestSetup({ ...agent(), providerEnvironment, awsProfileChosen, ...(conversationId ? { conversationId } : {}) })
  const credentials = {
    awsFromShell: (): boolean => {
      const { AWS_ACCESS_KEY_ID, AWS_BEARER_TOKEN_BEDROCK } = config.providerEnvironment()
      return AWS_ACCESS_KEY_ID?.source === 'process' || AWS_BEARER_TOKEN_BEDROCK?.source === 'process'
    },
    reloadChanged: (): boolean => {
      const changed = config.environmentChanged()
      if (changed) reload(config.configuredProviderEnvironment())
      return changed
    },
  }
  const awsProfile: ReturnType<typeof providerAccess>['awsProfile'] = {
    get: (): ReturnType<NonNullable<ChatControllerOptions['awsProfile']>['get']> => {
      const environment = config.providerEnvironment()
      const keysInUse = config.keepsAccessKeys() && environment.AWS_ACCESS_KEY_ID !== undefined
      const value = keysInUse ? '' : (config.configuredProviderEnvironment().AWS_PROFILE ?? '')
      const aws = discoverAwsConfiguration({
        AWS_CONFIG_FILE: environment.AWS_CONFIG_FILE?.value,
        AWS_SHARED_CREDENTIALS_FILE: environment.AWS_SHARED_CREDENTIALS_FILE?.value,
      })
      return {
        value,
        options: [
          { value: '', label: 'Environment/default' },
          ...[...new Set([...aws.profiles, ...(environment.AWS_PROFILE ? [environment.AWS_PROFILE.value] : [])])].map(
            (profile) => ({
              value: profile,
              label: profile,
            })
          ),
        ],
      }
    },
    select: (profile): void => {
      const providerEnvironment = config.configuredProviderEnvironment()
      if (profile) providerEnvironment.AWS_PROFILE = profile
      else delete providerEnvironment.AWS_PROFILE
      reload(providerEnvironment, true)
    },
  }
  return { awsProfile, credentials }
}
