import * as acp from '@agentclientprotocol/sdk'
import type { HarnessAgentOptions } from '@strands-agents/harness'
import {
  InterventionActions,
  McpClient,
  type Agent,
  type BeforeToolCallEvent,
  type McpServerConfig,
  type Usage,
} from '@strands-agents/sdk'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'

import { hasReadyBackgroundResults, interactiveBackgroundTasks, readBackgroundTasks } from '../agent/background.js'
import { projectAgentEvent, projectAgentResult } from '../agent/events.js'
import {
  buildWithApprovals,
  dropPendingInterrupt,
  type ToolCallApprover,
  type ToolCallDecision,
} from '../agent/interventions.js'
import { loadMcp, MCP_START_TIMEOUT_MS } from '../agent/mcp.js'
import type { AgentFactory } from '../project/typescript.js'
import { followAwsCredentialFiles, requireBedrockRegion } from '../model/aws-config.js'
import { buildWithContextWindowLimit } from '../model/context-window.js'
import { HARNESS_VERSION, readCliVersion } from '../package-version.js'
import {
  AGENT_DEFINITION_META_KEY,
  initializeAgentDefinition,
  sessionAgentDefinitionFromMeta,
} from '../session/agent-definition.js'
import { upgradeDesktopAgentProfileMessages } from '../session/desktop-profile.js'
import {
  DEFAULT_SESSION_DIR,
  hasSavedSession,
  recordSessionFolder,
  sessionDir,
  sessionSettings,
  withSession,
} from '../session/sessions.js'
import { modelErrorMessage } from '../model/credential-failure.js'
import { errorMessage, escapePermissionText, sanitizeTerminalText } from '../terminal/text.js'
import { latestRootModelUsage, RunUsage } from '../usage.js'
import {
  backgroundTaskUpdate,
  finishAcpPrompt,
  projectPrompt,
  replaySessionHistory,
  sendChatEvent,
} from './acp-events.js'

const SESSION_SHUTDOWN_TIMEOUT_MS = 1_000
const BACKGROUND_TASKS_META_KEY = 'strands/backgroundTasks'

interface AcpSession {
  agent: Agent
  /** The connection that prompts this session, which also answers its approvals until the prompt is cancelled. */
  client: { current: acp.AgentContext | undefined; cancel: AbortController }
  mcpClients: readonly McpClient[]
  activePrompt?: Promise<void>
  background?: { publish: () => Promise<void>; dispose: () => void }
}

export class AcpService {
  private readonly _agentOptions: HarnessAgentOptions
  private readonly _buildAgent: AgentFactory | undefined
  private readonly _sharedMcpClients: readonly McpClient[]
  private readonly _sessions = new Map<string, AcpSession>()
  private readonly _openingSessions = new Set<string>()

  private _workspace: string | undefined
  private _disposed = false

  constructor(
    agentOptions: HarnessAgentOptions = {},
    options: {
      buildAgent?: AgentFactory
      sharedMcpClients?: readonly McpClient[]
    } = {}
  ) {
    this._agentOptions = { ...agentOptions, printer: false }
    this._buildAgent = options.buildAgent
    this._sharedMcpClients = options.sharedMcpClients ?? []
  }

  initialize(params: acp.InitializeRequest): acp.InitializeResponse {
    return {
      protocolVersion: params.protocolVersion <= acp.PROTOCOL_VERSION ? params.protocolVersion : acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: this._supportsSessionLoading,
        promptCapabilities: { image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
      },
      agentInfo: {
        name: '@strands-agents/cli',
        title: 'Strands harness',
        version: readCliVersion(),
      },
      _meta: {
        [AGENT_DEFINITION_META_KEY]: true,
        [BACKGROUND_TASKS_META_KEY]: { version: 1 },
      },
    }
  }

  async newSession(params: acp.NewSessionRequest, client?: acp.AgentContext): Promise<acp.NewSessionResponse> {
    this._setWorkspace(params.cwd)
    const sessionId = randomUUID()
    const backgroundUpdates = client !== undefined && backgroundUpdatesRequested(params._meta)
    const session = await this._openSession(
      sessionId,
      params.mcpServers,
      sessionAgentDefinitionFromMeta(params._meta),
      { backgroundUpdates }
    )
    if (backgroundUpdates && client) this._watchBackgroundTasks(sessionId, session, client)
    return { sessionId }
  }

  async loadSession(params: acp.LoadSessionRequest, client: acp.AgentContext): Promise<acp.LoadSessionResponse> {
    if (!this._supportsSessionLoading) {
      throw acp.RequestError.invalidParams(
        { sessionId: params.sessionId },
        'This agent does not support loading CLI-managed file sessions.'
      )
    }
    this._setWorkspace(params.cwd)
    const sessionId = validateSessionId(params.sessionId)
    const sessionDirectory = resolve(sessionDir(this._agentOptions) ?? DEFAULT_SESSION_DIR)
    if (!(await hasSavedSession(sessionDirectory, sessionId))) {
      throw acp.RequestError.resourceNotFound(sessionId)
    }
    const backgroundUpdates = backgroundUpdatesRequested(params._meta)
    const session = await this._openSession(
      sessionId,
      params.mcpServers,
      sessionAgentDefinitionFromMeta(params._meta),
      { resume: true, backgroundUpdates }
    )
    try {
      await replaySessionHistory(
        session.agent,
        sessionId,
        client,
        backgroundUpdates
          ? new Set(readBackgroundTasks(session.agent).flatMap((task) => (task.toolUseId ? [task.toolUseId] : [])))
          : undefined
      )
    } catch (error) {
      this._sessions.delete(sessionId)
      await disposeSession(session)
      throw error
    }
    if (backgroundUpdates) this._watchBackgroundTasks(sessionId, session, client)
    return {}
  }

  async prompt(params: acp.PromptRequest, client: acp.AgentContext): Promise<acp.PromptResponse> {
    const session = this._sessions.get(params.sessionId)
    if (!session) {
      throw acp.RequestError.resourceNotFound(params.sessionId)
    }
    if (session.activePrompt) {
      throw new Error(`Session ${params.sessionId} is already processing a prompt.`)
    }
    if (session.background && params.prompt.length === 0 && !hasReadyBackgroundResults(session.agent)) {
      return { stopReason: 'end_turn' }
    }
    session.client.current = client
    // An open question of a background agent keeps the signal it has.
    if (session.client.cancel.signal.aborted) session.client.cancel = new AbortController()
    const dropped = dropPendingInterrupt(session.agent)
    const stream = session.agent.stream(projectPrompt(params.prompt))
    let settlePrompt: () => void
    session.activePrompt = new Promise<void>((resolve) => {
      settlePrompt = resolve
    })
    try {
      if (dropped) await sendChatEvent(client, params.sessionId, { type: 'notice', text: dropped })
      const runUsage = RunUsage.start(session.agent)
      let latestModelUsage: Usage | undefined
      const announcedCalls = new Set<string>()
      let next = await stream.next()
      while (!next.done) {
        // The SDK removes delivered tasks from state after these events.
        if (next.value.type === 'beforeModelCallEvent' || next.value.type === 'afterInvocationEvent') {
          await session.background?.publish()
        }
        latestModelUsage = latestRootModelUsage(session.agent, next.value) ?? latestModelUsage
        for (const event of projectAgentEvent(next.value)) {
          // A call comes with the answer of the model and again when it runs.
          if (event.type === 'toolStart') {
            if (announcedCalls.has(event.toolUseId)) continue
            announcedCalls.add(event.toolUseId)
          }
          if (
            session.background &&
            event.type === 'toolResult' &&
            readBackgroundTasks(session.agent).some((task) => task.toolUseId === event.toolUseId)
          ) {
            await session.background.publish()
            continue
          }
          await sendChatEvent(client, params.sessionId, event)
        }
        next = await stream.next()
      }
      const result = projectAgentResult(session.agent, next.value, latestModelUsage, runUsage.total())
      return await finishAcpPrompt(client, params.sessionId, result)
    } catch (error) {
      const iterator: AsyncIterator<unknown, unknown> = stream
      await iterator.return?.().catch(() => undefined)
      const message = modelErrorMessage(error)
      throw message === errorMessage(error) ? error : new Error(message, { cause: error })
    } finally {
      settlePrompt!()
      delete session.activePrompt
    }
  }

  cancel(sessionId: string): void {
    const session = this._sessions.get(sessionId)
    session?.agent.cancel()
    session?.client.cancel.abort()
  }

  async dispose(): Promise<void> {
    this._disposed = true
    await Promise.allSettled([...this._sessions.values()].map(disposeSession))
    this._sessions.clear()
  }

  private async _openSession(
    sessionId: string,
    mcpServers: readonly acp.McpServer[],
    sessionAgentDefinition?: Pick<HarnessAgentOptions, 'name' | 'description' | 'instructions'>,
    options: { resume?: boolean; backgroundUpdates?: boolean } = {}
  ): Promise<AcpSession> {
    this._assertOpen()
    if (this._sessions.has(sessionId) || this._openingSessions.has(sessionId)) {
      throw acp.RequestError.invalidParams({ sessionId }, `Session ${sessionId} is already loaded.`)
    }
    this._openingSessions.add(sessionId)
    let mcpClients: McpClient[] = []
    let agent: Agent | undefined
    try {
      mcpClients = await loadAcpMcpClients(mcpServers)
      this._assertOpen()
      const agentOptions = {
        ...withSession(this._agentOptions, { id: sessionId }),
        ...sessionAgentDefinition,
        tools: [...(this._agentOptions.tools ?? []), ...this._sharedMcpClients, ...mcpClients],
        printer: false,
        ...(options.backgroundUpdates ? { backgroundTasks: interactiveBackgroundTasks(this._agentOptions) } : {}),
      }
      requireBedrockRegion(agentOptions.model)
      const client: AcpSession['client'] = { current: undefined, cancel: new AbortController() }
      agent = await buildWithContextWindowLimit(agentOptions, (configured) =>
        buildWithApprovals(configured, acpApprover(sessionId, client), this._buildAgent)
      )
      this._assertOpen()
      if (options.resume && agent.sessionManager?.sessionId !== sessionId) {
        throw acp.RequestError.resourceNotFound(sessionId)
      }
      recordSessionFolder(agent, agentOptions, process.cwd())
      await initializeAgentDefinition(agent)
      agent.messages = upgradeDesktopAgentProfileMessages(agent.messages)
      this._assertOpen()
      const session = { agent, client, mcpClients }
      this._sessions.set(sessionId, session)
      return session
    } catch (error) {
      if (agent) {
        await disposeSession({ agent, mcpClients })
      } else {
        await disconnectMcpClients(mcpClients)
      }
      throw error
    } finally {
      this._openingSessions.delete(sessionId)
    }
  }

  private _watchBackgroundTasks(sessionId: string, session: AcpSession, client: acp.AgentContext): void {
    this._assertOpen()
    const statuses = new Map<string, string>()
    let pending = Promise.resolve()
    let stopped = false
    let timer: NodeJS.Timeout
    const publish = (): Promise<void> => {
      const tasks = readBackgroundTasks(session.agent).reverse()
      const sent = pending.then(async () => {
        for (const task of tasks) {
          if (stopped) return
          if (!task.toolUseId || statuses.get(task.id) === task.status) continue
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: backgroundTaskUpdate(task, task.toolUseId),
          })
          statuses.set(task.id, task.status)
        }
        for (const id of statuses.keys()) {
          if (!tasks.some((task) => task.id === id)) statuses.delete(id)
        }
      })
      pending = sent.catch(() => undefined)
      return sent
    }
    const poll = (): void => {
      void publish()
        .catch(() => undefined)
        .finally(() => {
          if (!stopped) timer = setTimeout(poll, 200).unref()
        })
    }
    timer = setTimeout(poll, 200).unref()
    session.background = {
      publish,
      dispose: (): void => {
        stopped = true
        clearTimeout(timer)
      },
    }
  }

  private _assertOpen(): void {
    if (this._disposed) throw new Error('ACP service is closed.')
  }

  private get _supportsSessionLoading(): boolean {
    const session = sessionSettings(this._agentOptions.session)
    return session.enabled && session.manager === undefined && this._agentOptions.sessionManager === undefined
  }

  private _setWorkspace(cwd: string): void {
    const workspace = resolve(cwd)
    if (this._workspace && this._workspace !== workspace) {
      throw new Error(
        `This ACP process is already serving ${this._workspace}; start a separate process for ${workspace}.`
      )
    }
    if (!this._workspace) {
      process.chdir(workspace)
      this._workspace = workspace
    }
  }
}

export function createAcpApp(
  service: Pick<AcpService, 'initialize' | 'newSession' | 'loadSession' | 'prompt' | 'cancel'>
): acp.AgentApp {
  return acp
    .agent({ name: 'strands' })
    .onRequest(acp.methods.agent.initialize, (context) => service.initialize(context.params))
    .onRequest(acp.methods.agent.session.new, (context) => service.newSession(context.params, context.client))
    .onRequest(acp.methods.agent.session.load, (context) => service.loadSession(context.params, context.client))
    .onRequest(acp.methods.agent.authenticate, () => ({}))
    .onRequest(acp.methods.agent.session.prompt, (context) => service.prompt(context.params, context.client))
    .onNotification(acp.methods.agent.session.cancel, (context) => {
      service.cancel(context.params.sessionId)
    })
}

export async function runAcpServer(
  agentOptions: HarnessAgentOptions = {},
  options: {
    buildAgent?: AgentFactory
    mcpPaths?: readonly string[]
    mcpStrictPaths?: readonly string[]
    mcpDigests?: Readonly<Record<string, string>>
  } = {}
): Promise<void> {
  followAwsCredentialFiles()
  const sharedMcp = options.mcpPaths?.length
    ? await loadMcp({
        paths: options.mcpPaths,
        ...(options.mcpStrictPaths ? { strictPaths: options.mcpStrictPaths } : {}),
        ...(options.mcpDigests ? { expectedDigests: options.mcpDigests } : {}),
      })
    : undefined
  const service = new AcpService(agentOptions, {
    sharedMcpClients: sharedMcp?.clients ?? [],
    ...(options.buildAgent ? { buildAgent: options.buildAgent } : {}),
  })
  try {
    const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
    const connection = createAcpApp(service).connect(stream)
    await connection.closed
  } finally {
    try {
      await service.dispose()
    } finally {
      await sharedMcp?.dispose()
    }
  }
}

async function loadAcpMcpClients(servers: readonly acp.McpServer[]): Promise<McpClient[]> {
  if (servers.length === 0) {
    return []
  }
  const definitions: Record<string, McpServerConfig> = Object.create(null)
  for (const server of servers) {
    if ('command' in server) {
      definitions[server.name] = {
        command: server.command,
        args: [...server.args],
        env: Object.fromEntries(server.env.map((item) => [item.name, item.value])),
        startupTimeout: MCP_START_TIMEOUT_MS.local,
      }
    } else if (server.type === 'http' || server.type === 'sse') {
      definitions[server.name] = {
        url: server.url,
        transport: server.type === 'sse' ? 'sse' : 'streamable-http',
        headers: Object.fromEntries(server.headers.map((item) => [item.name, item.value])),
        startupTimeout: MCP_START_TIMEOUT_MS.remote,
      }
    } else {
      throw new Error(`ACP-transport MCP servers are not supported: MCP server ${server.name}.`)
    }
  }
  return McpClient.loadServers(definitions, { applicationVersion: HARNESS_VERSION }, { prefixWithServerName: true })
}

function acpApprover(sessionId: string, client: AcpSession['client']): ToolCallApprover {
  return {
    confirm: async ({ agent, toolUse }: BeforeToolCallEvent, reason): Promise<ToolCallDecision> => {
      // A subagent has a signal of its own, which does not end with the prompt.
      const signal = AbortSignal.any([agent.cancelSignal, client.cancel.signal])
      const cancelled = InterventionActions.deny('The turn was cancelled.')
      if (signal.aborted) return cancelled
      if (!client.current) return InterventionActions.deny('No client can answer.')
      const optionId = await requestApproval(
        client.current,
        {
          sessionId,
          toolCall: { toolCallId: toolUse.toolUseId, title: toolUse.name, rawInput: toolUse.input },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny once', kind: 'reject_once' },
          ],
        },
        reason,
        signal
      )
      if (optionId === 'allow-once') return InterventionActions.proceed()
      return signal.aborted ? cancelled : InterventionActions.deny(`Tool call denied by the user: ${toolUse.name}`)
    },
  }
}

/** Asks the client about a tool call. Anything but a chosen option, and any answer after a cancel, gives `undefined`. */
export async function requestApproval(
  client: acp.AgentContext,
  { toolCall, ...request }: acp.RequestPermissionRequest,
  reason: string | undefined,
  signal: AbortSignal
): Promise<string | undefined> {
  if (signal.aborted) return undefined
  const text = reason && escapePermissionText(sanitizeTerminalText(reason))
  const answer = client.request(acp.methods.client.session.requestPermission, {
    ...request,
    toolCall: {
      ...toolCall,
      status: 'pending',
      ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
    },
  })
  let stop = (): void => {}
  const cancelled = new Promise<undefined>((resolve) => {
    stop = (): void => resolve(undefined)
  })
  signal.addEventListener('abort', stop, { once: true })
  const response: Partial<acp.RequestPermissionResponse> | null | undefined = await Promise.race([
    answer.catch(() => undefined),
    cancelled,
  ]).finally(() => signal.removeEventListener('abort', stop))
  // The connection can hand over an answer before it has handled a cancel that came first.
  await setImmediate()
  const outcome = response?.outcome
  return !signal.aborted && outcome?.outcome === 'selected' ? outcome.optionId : undefined
}

async function disconnectMcpClients(clients: readonly McpClient[]): Promise<void> {
  await Promise.allSettled(clients.map((client) => client.disconnect()))
}

async function disposeSession(session: Omit<AcpSession, 'client'>): Promise<void> {
  session.background?.dispose()
  session.agent.cancel()
  await settleWithin(Promise.resolve(session.activePrompt).then(() => session.agent.shutdown())).catch(() => undefined)
  await disconnectMcpClients(session.mcpClients)
}

function backgroundUpdatesRequested(meta: Record<string, unknown> | null | undefined): boolean {
  const requested = meta?.[BACKGROUND_TASKS_META_KEY]
  return (
    typeof requested === 'object' &&
    requested !== null &&
    (requested as { waitForCompletion?: unknown }).waitForCompletion === false
  )
}

async function settleWithin(promise: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SESSION_SHUTDOWN_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function validateSessionId(sessionId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,511}$/.test(sessionId)) {
    throw acp.RequestError.invalidParams(
      { sessionId },
      'Session IDs may contain lowercase letters, numbers, hyphens, and underscores.'
    )
  }
  return sessionId
}
