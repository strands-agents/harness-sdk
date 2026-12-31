import { createHarness, type HarnessAgentConfig, type HarnessAgentOptions } from '@strands-agents/harness'
import { resolveInterventions } from '@strands-agents/harness/internal'
import { Agent, type Message, type Tool } from '@strands-agents/sdk'
// The CLI resolves the SDK from npm, so this stays on the deprecated re-export until a release
// carrying the './context-manager' subpath ships.
import { Offload } from '@strands-agents/sdk/experimental'
import { ContextInjector } from '@strands-agents/sdk/vended-plugins'
import { AgentSkills } from '@strands-agents/sdk/vended-plugins/skills'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { appearanceUnavailable, type AppearanceHandler, type ContextOffloadThreshold } from '../config/settings.js'
import { type ProfileEffort, type RuntimeConfig } from '../config/store.js'
import { inspectWorkspaceMcp, isWorkspaceMcpTrusted } from '../config/trust.js'
import { followAwsCredentialFiles, requireBedrockRegion } from '../model/aws-config.js'
import { takeContextWindowLimit, withContextWindowLimit } from '../model/context-window.js'
import { discoverContextWindow, discoverProviderModels } from '../model/discovery.js'
import { rethrowWithProviderHint } from '../model/packages.js'
import { AgentModelRuntime, type AgentBuildRequest, type UltrafastPreference } from '../model/runtime.js'
import { profileEffort, withDefaultEffort } from '../model/selection.js'
import type { ImportedAgentProject } from '../project/import.js'
import type { AgentFactory } from '../project/typescript.js'
import { initializeAgentDefinition } from '../session/agent-definition.js'
import { upgradeDesktopAgentProfileMessages } from '../session/desktop-profile.js'
import {
  DEFAULT_SESSION_DIR,
  FileSessionRuntime,
  SessionRootCatalog,
  recordSessionFolder,
  sessionSettings,
  withSession,
} from '../session/sessions.js'
import { graphemes } from '../terminal/text.js'
import { contextArchive } from './context.js'
import { StrandsChatBackend } from './backend.js'
import {
  BACKGROUND_TASK_INSTRUCTIONS,
  BackgroundAgentActivityStore,
  interactiveBackgroundTasks,
  observeSubagentActivity,
} from './background.js'
import { CONFIGURATION_INSTRUCTIONS, createConfigurationTool } from './configuration.js'
import {
  addExtensionSkills,
  appendInstructions,
  extensionPolicies,
  extensionSkills,
  extensionTools,
  type AgentExtensionHost,
} from './extension.js'
import { answerPausedAgents, withApprovals } from './interventions.js'
import { loadMcp, type LoadedMcp, type LoadMcpOptions } from './mcp.js'
import { AgentMessaging, BackgroundAgentInbox, LiveSteering, type PeerMessageRouter } from './messaging.js'
import { CedarPermissions, DEFAULT_CEDAR_POLICIES, ToolPermissionBroker } from './permissions.js'
import { WorkspaceSandbox } from './sandbox.js'
import { AgentSkillsRuntime, resolveSkillSources } from './skills.js'
import { type ChatConversation, type ChatDiffPreview, type ChatForkState } from './types.js'

/** @internal */
export interface CreateInteractiveRuntimeOptions {
  agentOptions?: HarnessAgentOptions
  agentProfile?: HarnessAgentConfig
  buildAgent?: AgentFactory
  project?: ImportedAgentProject
  cwd?: string
  mcpPaths?: readonly string[]
  mcpStrictPaths?: readonly string[]
  mcpDigests?: Readonly<Record<string, string>>
  /** Directory holding the session catalog; defaults to `~/.strands/sessions`. */
  sessionRoot?: string
  config: RuntimeConfig
  agentMessaging?: AgentMessaging
  peerMessageRouter?: PeerMessageRouter
  configurationEnabled?: boolean
  extension?: AgentExtensionHost
  allowRebuild?: boolean
  ultrafast?: UltrafastPreference
  onModelChange?: (change: { model: string; effort: ProfileEffort }) => Promise<void> | void
}

/** @internal */
export interface RuntimeBackendRequest {
  workspace: string
  sessionDirectory: string
  sessionId?: string
  sessionManager?: HarnessAgentOptions['sessionManager']
  seed?: ChatForkState
  restoreSeedMessages?: boolean
  peerEndpointId: string
  selection?: ChatConversation['selection']
  onConfigurationDiscard?: () => void
  changeAppearance?: AppearanceHandler
  onDispose?: () => void
}

/** @internal */
export interface InteractiveRuntimeBackend {
  runtime: AgentModelRuntime
  backend: StrandsChatBackend
  mcp: LoadedMcp
  skills: AgentSkillsRuntime
  sessions: FileSessionRuntime
  configuration?: ReturnType<typeof createConfigurationTool>
  profile(): HarnessAgentConfig
}

/** @internal */
export interface InteractiveRuntime {
  createBackend(request: RuntimeBackendRequest, conversation?: ChatConversation): Promise<InteractiveRuntimeBackend>
  /** Limits the context window of every open and later conversation, or removes the limit with null. */
  setContextWindowLimit(limit: number | null): void
  dispose(): Promise<void>
}

/** @internal */
export async function createInteractiveRuntime(options: CreateInteractiveRuntimeOptions): Promise<InteractiveRuntime> {
  followAwsCredentialFiles()
  const initialWorkspace = resolve(options.cwd ?? process.cwd())
  const configuredSessionSettings = sessionSettings(options.agentOptions?.session)
  const initialSessionDirectory = resolve(initialWorkspace, configuredSessionSettings.dir ?? DEFAULT_SESSION_DIR)
  const sessionCatalog = await loadSessionCatalog(options.sessionRoot)
  const config = options.config
  const launchSettings = config.snapshot().settings
  const configuredSessionId = configuredSessionSettings.id
  const { options: harnessOptions, limit: configuredWindowLimit } = takeContextWindowLimit(options.agentOptions ?? {})
  // An authored agent keeps the window set in its code unless this launch overrides it.
  let contextWindowLimit = options.project ? (configuredWindowLimit ?? undefined) : configuredWindowLimit
  const {
    session: _session,
    sessionManager: _sessionManager,
    sandbox: configuredSandbox,
    mcpServers: configuredMcpServers,
    ...portableAgentOptions
  } = harnessOptions
  const sessionManagerCleared =
    options.agentOptions !== undefined &&
    Object.hasOwn(options.agentOptions, 'sessionManager') &&
    options.agentOptions.sessionManager === undefined
  const sourceDefinition =
    options.project && typeof portableAgentOptions.model === 'string'
      ? {
          source: options.project.entrypoint,
          configured: {
            model: portableAgentOptions.model,
            thinking: portableAgentOptions.effort ?? 'auto',
          },
        }
      : undefined
  const agentMessaging = options.agentMessaging ?? new AgentMessaging()
  const subagentToolsByAgent = new Map<Agent, Tool>()
  const stopObservingSubagents = new Map<Tool, () => void>()
  const agents = new Set<Agent>()
  const runtimes = new Set<AgentModelRuntime>()
  const backends = new Set<StrandsChatBackend>()
  const skillsByAgent = new WeakMap<Agent, AgentSkills>()
  let nextBackgroundEndpoint = 1
  let disposed = false
  let disposal: Promise<void> | undefined

  const releaseAgent = (candidate: Agent): void => {
    agentMessaging.unbindAgent(candidate)
    agents.delete(candidate)
    const subagentTool = subagentToolsByAgent.get(candidate)
    subagentToolsByAgent.delete(candidate)
    if (subagentTool && ![...subagentToolsByAgent.values()].includes(subagentTool)) {
      stopObservingSubagents.get(subagentTool)?.()
      stopObservingSubagents.delete(subagentTool)
    }
  }

  const disposeFailedAgent = async (candidate: Agent): Promise<void> => {
    candidate.cancel()
    releaseAgent(candidate)
    await Promise.allSettled([candidate.shutdown()])
  }

  const buildAgent = async (
    controllerOptions: HarnessAgentOptions,
    configuredTools: NonNullable<HarnessAgentOptions['tools']>,
    peerEndpointId: string,
    backgroundActivity: BackgroundAgentActivityStore,
    overrides: Partial<HarnessAgentOptions>,
    workspace: string,
    steering: LiveSteering,
    permissions: CedarPermissions
  ): Promise<Agent> => {
    if (disposed) {
      throw new Error('Runtime is disposed.')
    }
    const agentOptions = { ...controllerOptions, ...overrides }
    const resolvedAgentOptions = options.project
      ? agentOptions
      : withContextOffloadThreshold(agentOptions, launchSettings.contextOffloadThreshold)
    requireBedrockRegion(resolvedAgentOptions.model)
    let skills: AgentSkills | undefined
    let skillsExtended = false
    const prepareOptions = async (authored: HarnessAgentOptions): Promise<HarnessAgentOptions> => {
      // An authored agent can have other interventions each time that it is built, so they are only known here.
      const interventions = await resolveInterventions(authored.interventions)
      const configured: HarnessAgentOptions = {
        ...withDefaultEffort(authored),
        // The chat's own gate is last, so that it judges, and shows the user, the call that runs.
        interventions: [...withApprovals([steering, ...interventions], permissions), permissions],
      }
      skills = configured.plugins?.find((plugin): plugin is AgentSkills => plugin instanceof AgentSkills)
      if (skills) return configured
      if (configured.skills instanceof AgentSkills) {
        skills = configured.skills
      } else {
        const sources = [
          ...resolveSkillSources(configured.skills, workspace, config.snapshot().settings.skillDiscovery),
          ...(options.extension ? extensionSkills(options.extension.extension) : []),
        ]
        skills = sources.length > 0 ? new AgentSkills({ skills: sources }) : undefined
        skillsExtended = true
      }
      return { ...configured, skills: skills ?? false }
    }
    const configured: HarnessAgentOptions = {
      ...resolvedAgentOptions,
      tools: [...configuredTools],
      plugins: [
        ...(agentOptions.plugins ?? []),
        ...(options.configurationEnabled
          ? [
              new ContextInjector({
                name: 'strands:configuration-awareness',
                renderContent: async ({ agent }): Promise<string> =>
                  `Your current configured name is ${JSON.stringify((agent as Agent).name)}. When stating your own name, use this ` +
                  `name instead of names in earlier conversation or memory.\n\n${CONFIGURATION_INSTRUCTIONS}`,
              }),
            ]
          : []),
        ...(config.snapshot().settings.agentMessaging
          ? [agentMessaging.createPlugin(peerEndpointId, options.peerMessageRouter)]
          : []),
      ],
      backgroundTasks: interactiveBackgroundTasks(agentOptions),
      printer: false,
    }
    const agent = await (
      options.buildAgent
        ? options.buildAgent(configured, prepareOptions)
        : prepareOptions(configured).then(createHarness)
    ).catch(rethrowWithProviderHint)
    try {
      if (disposed) throw new Error('Runtime was disposed while building an agent.')
      await initializeAgentDefinition(agent)
      answerPausedAgents(agent, permissions)
      agent.messages = upgradeDesktopAgentProfileMessages(agent.messages)
      if (options.extension) {
        if (skills && !skillsExtended) await addExtensionSkills(skills, agent, options.extension.extension)
        appendInstructions(agent, options.extension.extension.instructions)
      }
      if (['manage_background_task', 'strands_manage_background_task'].some((name) => agent.toolRegistry.get(name))) {
        appendInstructions(agent, BACKGROUND_TASK_INSTRUCTIONS)
      }
      if (disposed) throw new Error('Runtime was disposed while building an agent.')
      agents.add(agent)
      if (skills) skillsByAgent.set(agent, skills)
      const subagentTool = agent.toolRegistry.get('subagent')
      if (subagentTool) {
        subagentToolsByAgent.set(agent, subagentTool)
        if (!stopObservingSubagents.has(subagentTool)) {
          stopObservingSubagents.set(subagentTool, observeSubagentActivity(subagentTool, backgroundActivity))
        }
      }
      return agent
    } catch (error) {
      await disposeFailedAgent(agent)
      throw error
    }
  }

  const dispose = (): Promise<void> => {
    if (disposal) return disposal
    disposed = true
    disposal = (async (): Promise<void> => {
      await Promise.allSettled([...backends].map((backend) => backend.dispose()))
      await Promise.allSettled([...agents].map((agent) => agent.shutdown()))
      for (const stop of stopObservingSubagents.values()) stop()
      stopObservingSubagents.clear()
      agents.clear()
      subagentToolsByAgent.clear()
    })()
    return disposal
  }

  const createBackend = async (
    request: RuntimeBackendRequest,
    conversation?: ChatConversation
  ): Promise<InteractiveRuntimeBackend> => {
    if (disposed) throw new Error('Runtime is disposed.')
    const peerEndpointId = request.peerEndpointId
    const sourceSelection = conversation?.sourceSelection
    const selection =
      sourceDefinition &&
      sourceSelection?.source === sourceDefinition.source &&
      sourceSelection.configured.model === sourceDefinition.configured.model &&
      sourceSelection.configured.thinking === sourceDefinition.configured.thinking
        ? sourceSelection.selected
        : request.selection
    const selectedAgentOptions = selection
      ? { ...portableAgentOptions, ...modelOptions(selection) }
      : portableAgentOptions
    const backgroundInbox = new BackgroundAgentInbox()
    const backgroundActivity = new BackgroundAgentActivityStore(backgroundInbox)
    const backgroundEndpointIds = new Map<string, string>()
    backgroundInbox.subscribe((event) => {
      if (event.type === 'unavailable') {
        const endpointId = backgroundEndpointIds.get(event.taskId)
        if (endpointId) {
          backgroundEndpointIds.delete(event.taskId)
          if (!agentMessaging.getEndpoint(endpointId)?.chat?.attached) agentMessaging.unregister(endpointId)
        }
        return
      }
      const endpoint = event.endpoint
      const endpointId = `task-${nextBackgroundEndpoint++}`
      backgroundEndpointIds.set(endpoint.taskId, endpointId)
      const summary = endpoint.task.replace(/\s+/g, ' ').trim()
      const childBackend = endpoint.agent
        ? new StrandsChatBackend(new AgentModelRuntime(endpoint.agent, { sessionDir: sessionDirectory }), {
            steering: liveSteering,
            permissions: { broker: permissionBroker, policy: cedarPermissions, shared: true },
            contextScope: workspace,
            dispose: (): void => agentMessaging.unregister(endpointId),
          })
        : undefined
      if (childBackend && endpoint.agent) {
        backends.add(childBackend)
        agents.add(endpoint.agent)
        agentMessaging.bindAgent(endpoint.agent, endpointId)
      }
      agentMessaging.register({
        id: endpointId,
        name: endpoint.name,
        description: graphemes(summary).slice(0, 80).join(''),
        backgroundTask: { id: endpoint.taskId, ownerId: peerEndpointId },
        status: () => 'working',
        enqueue: (message): boolean => backgroundInbox.send(endpoint.taskId, message),
        ...(childBackend && endpoint.agent
          ? {
              chat: {
                backend: childBackend,
                prompt: endpoint.task,
                stream: backgroundActivity.follow(endpoint.toolUseId, endpoint.agent),
              },
            }
          : {}),
      })
    })
    const workspace = resolve(request.workspace)
    const sessionDirectory = resolve(request.sessionDirectory)
    // A disabled session (`--session off`) keeps the interactive run ephemeral: no id is minted, so
    // no session state is persisted. `undefined` leaves the default on. Matches the harness's toggle.
    const sessionEnabled = configuredSessionSettings.enabled
    const sessionId = sessionEnabled
      ? (request.sessionId ?? (request.sessionManager === undefined ? createInteractiveSessionId() : undefined))
      : undefined
    if (sessionEnabled) await registerSessionRoot(sessionCatalog, sessionDirectory, workspace)

    const baseAgentOptions: HarnessAgentOptions = sessionEnabled
      ? withSession(selectedAgentOptions, { id: sessionId, dir: sessionDirectory })
      : { ...selectedAgentOptions, session: false }
    const sandbox =
      configuredSandbox === undefined || configuredSandbox === false
        ? new WorkspaceSandbox(workspace)
        : configuredSandbox
    const loadedMcp = await loadMcp({
      ...(await workspaceMcpOptions(options, initialWorkspace, workspace, config.snapshot().settings.mcpDiscovery)),
      ...(configuredMcpServers ? { servers: configuredMcpServers } : {}),
      backgroundConnect: true,
      disabledServers: config.snapshot().settings.disabledMcpServers,
    })
    let mcpDisposal: Promise<void> | undefined
    const mcp: LoadedMcp = {
      ...loadedMcp,
      dispose: (): Promise<void> => (mcpDisposal ??= loadedMcp.dispose()),
    }
    const configuredTools: NonNullable<HarnessAgentOptions['tools']> = [
      ...(baseAgentOptions.tools ?? []),
      ...mcp.clients,
      ...(options.extension ? extensionTools(options.extension) : []),
    ]
    const permissionBroker = new ToolPermissionBroker()
    const cedarPermissions = new CedarPermissions({
      broker: permissionBroker,
      config,
      cwd: workspace,
      ...(options.extension
        ? { policies: DEFAULT_CEDAR_POLICIES + extensionPolicies(options.extension.extension) }
        : {}),
      configurationPreview: (): ChatDiffPreview | undefined => configuration?.preview(),
      configurationRevision: (): number | undefined => configuration?.revision(),
      configurationDenied: (revision): void => {
        if (configuration?.discard(revision)) request.onConfigurationDiscard?.()
      },
    })
    const liveSteering: LiveSteering = new LiveSteering((candidate) => {
      return backgroundInbox.observeAgent(
        (input): boolean => liveSteering.enqueue(candidate, input),
        candidate instanceof Agent ? candidate : undefined
      )
    })
    const controllerOptions: HarnessAgentOptions = {
      ...withSession(baseAgentOptions, { id: sessionId, dir: sessionDirectory }),
      ...(request.seed ? modelOptions(request.seed) : {}),
      ...(request.sessionManager !== undefined ? { sessionManager: request.sessionManager } : {}),
      sandbox,
    }
    // Exported source factories retain authored options unless the override contains the key.
    if (configuredMcpServers) Reflect.set(controllerOptions, 'mcpServers', undefined)
    if (sessionManagerCleared && request.sessionManager === undefined) {
      Reflect.set(controllerOptions, 'sessionManager', undefined)
    }

    const ultrafastEnabled = conversation?.selection?.ultrafast ?? request.seed?.ultrafast
    const configSnapshot = config.snapshot()
    let exportProfile: HarnessAgentConfig = {
      ...(options.agentProfile ?? configSnapshot.profile),
      ...(typeof controllerOptions.model === 'string' ? { model: controllerOptions.model, modelModule: null } : {}),
      effort: controllerOptions.effort ?? 'auto',
    }
    // The limit can have changed since the launch profile was read.
    const currentProfile = (): HarnessAgentConfig =>
      contextWindowLimit === undefined
        ? exportProfile
        : { ...exportProfile, agentConfig: withContextWindowLimit(exportProfile.agentConfig, contextWindowLimit) }
    const build = async (overrides: Partial<HarnessAgentOptions> = {}): Promise<Agent> => {
      const built = await buildAgent(
        controllerOptions,
        configuredTools,
        peerEndpointId,
        backgroundActivity,
        overrides,
        workspace,
        liveSteering,
        cedarPermissions
      )
      recordSessionFolder(built, controllerOptions, workspace)
      return built
    }
    let agent: Agent | undefined
    const configuration = options.configurationEnabled
      ? createConfigurationTool({
          config,
          profile: currentProfile,
          agent: (): Agent | undefined => agent,
          changeAppearance: request.changeAppearance ?? appearanceUnavailable,
          ...(options.project ? { source: options.project.entrypoint } : {}),
        })
      : undefined
    if (configuration) configuredTools.push(configuration.tool)
    try {
      agent = await build()
      if (request.seed && request.restoreSeedMessages !== false) {
        agent.messages = [...request.seed.messages]
        // The fork has its own session id, so the `[ref: …]` in the copied messages resolve only against a
        // copy of the source's stash.
        if (request.seed.stash) await contextArchive(agent)?.loadSnapshot(request.seed.stash)
        await agent.sessionManager?.saveSnapshot({
          target: agent,
          isLatest: true,
        })
      }
      if (conversation) {
        agent.loadSnapshot(conversation.snapshot)
        agent.messages = cloneConversation(agent.messages, conversation.model === agent.model.modelId)
        await agent.sessionManager?.saveSnapshot({ target: agent, isLatest: true })
      }
      if (disposed) throw new Error('Runtime was disposed while building an agent.')

      const runtime = new AgentModelRuntime(agent, {
        ...(typeof controllerOptions.model === 'object'
          ? {}
          : { initialModel: controllerOptions.model ?? agent.model.modelId }),
        providers: configSnapshot.providers.enabled,
        providerEnvironment: config.providerEnvironment(),
        discoverProviderModels,
        discoverContextWindow,
        thinking: controllerOptions.effort,
        // Only the user's own model object: the harness builds one for each agent from a name.
        modelShared: (): boolean =>
          [...runtimes].some((other) => other !== runtime && other.agent.model === runtime.agent.model),
        ...(options.ultrafast && !options.project ? { ultrafast: options.ultrafast } : {}),
        ...(ultrafastEnabled === undefined ? {} : { ultrafastEnabled }),
        ...(contextWindowLimit !== undefined ? { contextWindowLimit } : {}),
        ...(sessionId ? { sessionId: agent.sessionManager?.sessionId ?? sessionId } : {}),
        sessionDir: sessionDirectory,
        ...(options.allowRebuild !== false && sessionEnabled && request.sessionManager === undefined
          ? { newSessionId: createInteractiveSessionId }
          : {}),
        onModelChange: async (change): Promise<void> => {
          exportProfile = {
            ...exportProfile,
            model: change.model,
            effort: change.effort,
            modelModule: change.model === exportProfile.model ? exportProfile.modelModule : null,
          }
          await options.onModelChange?.(change)
        },
        ...(options.allowRebuild === false
          ? {}
          : {
              restartAgent: async (restartRequest, previousAgent): Promise<Agent> => {
                if (!restartRequest.preserveConversation && request.sessionManager !== undefined) {
                  throw new Error(
                    'The custom session manager owns this session. Start a new session in the agent configuration.'
                  )
                }
                let nextAgent: Agent | undefined
                try {
                  await previousAgent.memoryManager?.flush()
                  const overrides: Partial<HarnessAgentOptions> = {
                    ...modelOptions(restartRequest),
                    ...(restartRequest.sessionId !== undefined || restartRequest.sessionDir
                      ? {
                          session: withSession(controllerOptions, {
                            ...(restartRequest.sessionId !== undefined
                              ? { id: restartRequest.sessionId ?? undefined }
                              : {}),
                            ...(restartRequest.sessionDir ? { dir: restartRequest.sessionDir } : {}),
                          }).session,
                        }
                      : {}),
                  }
                  nextAgent = await build(overrides)
                  if (restartRequest.preserveConversation) {
                    nextAgent.messages = cloneConversation(
                      previousAgent.messages,
                      restartRequest.preserveReasoning !== false
                    )
                  }
                } catch (error) {
                  if (nextAgent) {
                    await disposeFailedAgent(nextAgent)
                  }
                  throw error
                }
                releaseAgent(previousAgent)
                // Only now: a tool provider can close when the last agent that uses it leaves.
                await Promise.allSettled([previousAgent.shutdown()])
                agent = nextAgent
                return nextAgent
              },
            }),
      })

      const backend = new StrandsChatBackend(runtime, {
        ...(sourceDefinition ? { sourceDefinition } : {}),
        sessionIdentity: (): ChatConversation['session'] =>
          sessionEnabled && request.sessionManager === undefined && runtime.sessionId
            ? {
                sessionId: runtime.sessionId,
                sessionDirectory: runtime.sessionDirectory,
                workspace,
                configured: { sessionId: configuredSessionId ?? null, sessionDir: initialSessionDirectory },
              }
            : undefined,
        contextWindow: (): Promise<number | undefined> => runtime.contextWindow(),
        taskActivity: backgroundActivity,
        permissions: { broker: permissionBroker, policy: cedarPermissions },
        steering: liveSteering,
        contextScope: workspace,
        dispose: (): void => {
          request.onDispose?.()
          agentMessaging.unregister(peerEndpointId)
          backgroundInbox.dispose()
        },
      })
      const sessions = new FileSessionRuntime(runtime, sessionDirectory, {
        ...(sessionCatalog ? { catalog: sessionCatalog } : {}),
        workspace,
        currentSessionResumable: sessionEnabled && request.sessionManager === undefined,
      })
      const skills = new AgentSkillsRuntime(
        () => runtime.agent,
        (agent) => skillsByAgent.get(agent)
      )
      runtimes.add(runtime)
      const disposeBackend = backend.dispose.bind(backend)
      let backendDisposal: Promise<void> | undefined
      // The controller and owner may both dispose this backend.
      backend.dispose = (): Promise<void> => {
        backendDisposal ??= (async (): Promise<void> => {
          await Promise.allSettled([
            disposeBackend(),
            mcp.dispose(),
            Promise.resolve().then(() => runtime.agent.shutdown()),
          ])
          releaseAgent(runtime.agent)
          backends.delete(backend)
          runtimes.delete(runtime)
        })()
        return backendDisposal
      }
      backends.add(backend)
      return {
        runtime,
        backend,
        mcp,
        skills,
        sessions,
        ...(configuration ? { configuration } : {}),
        profile: currentProfile,
      }
    } catch (error) {
      permissionBroker.dispose()
      if (agent) {
        await disposeFailedAgent(agent)
      }
      backgroundInbox.dispose()
      await mcp.dispose()
      throw error
    }
  }

  const setContextWindowLimit = (limit: number | null): void => {
    if (contextWindowLimit === undefined) return
    contextWindowLimit = limit
    for (const runtime of runtimes) runtime.setContextWindowLimit(limit)
  }

  return { createBackend, setContextWindowLimit, dispose }
}

/** Without a model, the authored one stays. Its key must be absent, as an exported agent takes any key as an override. */
function modelOptions({
  model,
  thinking,
}: Pick<AgentBuildRequest, 'model' | 'thinking'>): Pick<HarnessAgentOptions, 'model' | 'effort'> {
  return { ...(model ? { model } : {}), effort: profileEffort(thinking) }
}

function withContextOffloadThreshold(
  options: HarnessAgentOptions,
  threshold: ContextOffloadThreshold
): HarnessAgentOptions {
  const contextManager = options.contextManager
  // 'agentic' passes through: the SDK installs its agentic context tools only for that literal preset.
  if (threshold === 'default' || (contextManager !== undefined && contextManager !== 'auto')) {
    return options
  }
  return {
    ...options,
    contextManager: {
      strategies: [
        Offload.truncate('toolResults', { previewTokens: 750 }).when({ blockThreshold: threshold }),
        Offload.summarize('*').when({ contextUtilization: '85%', preserveRecent: 4 }),
      ],
    },
  }
}

/** @internal */
export function cloneConversation(messages: readonly Message[], preserveReasoning: boolean): Message[] {
  return messages.flatMap((message) => {
    const clone = message.clone()
    if (!preserveReasoning) {
      for (let index = clone.content.length - 1; index >= 0; index--) {
        if (clone.content[index]!.type === 'reasoningBlock') {
          clone.content.splice(index, 1)
        }
      }
    }
    return clone.content.length > 0 ? [clone] : []
  })
}

function createInteractiveSessionId(): string {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'z')
    .toLowerCase()
  return `${timestamp}-${randomUUID().slice(0, 8)}`
}

async function loadSessionCatalog(root: string | undefined): Promise<SessionRootCatalog | undefined> {
  try {
    return await SessionRootCatalog.load(root)
  } catch {
    return undefined
  }
}

async function registerSessionRoot(
  catalog: SessionRootCatalog | undefined,
  sessionDirectory: string,
  workspace: string
): Promise<void> {
  try {
    await catalog?.register(sessionDirectory, workspace)
  } catch {
    // Session persistence still works when the optional global catalog is unavailable.
  }
}

async function workspaceMcpOptions(
  options: Pick<CreateInteractiveRuntimeOptions, 'mcpPaths' | 'mcpStrictPaths' | 'mcpDigests'>,
  initialWorkspace: string,
  workspace: string,
  discovery: boolean
): Promise<LoadMcpOptions> {
  if (options.mcpPaths === undefined) {
    return { cwd: workspace, ...(discovery ? {} : { paths: [] }) }
  }
  if (workspace === initialWorkspace) {
    return {
      cwd: workspace,
      paths: options.mcpPaths,
      ...(options.mcpStrictPaths ? { strictPaths: options.mcpStrictPaths } : {}),
      ...(options.mcpDigests ? { expectedDigests: options.mcpDigests } : {}),
    }
  }

  const initialProjectPaths = new Set(Object.keys(options.mcpDigests ?? {}))
  const paths = options.mcpPaths.filter((path) => !initialProjectPaths.has(path))
  const strictPaths = options.mcpStrictPaths?.filter((path) => paths.includes(path))
  const inheritedStrictPaths = strictPaths && strictPaths.length > 0 ? { strictPaths } : {}
  if (options.mcpPaths.length === 0) {
    return { cwd: workspace, paths, ...inheritedStrictPaths }
  }

  const inspection = await inspectWorkspaceMcp(workspace)
  if (!inspection || !(await isWorkspaceMcpTrusted(inspection))) {
    return { cwd: workspace, paths, ...inheritedStrictPaths }
  }
  return {
    cwd: workspace,
    paths: [...new Set([...paths, ...inspection.paths])],
    ...inheritedStrictPaths,
    expectedDigests: inspection.digests,
  }
}
