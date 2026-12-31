import type { HarnessAgentConfig } from '@strands-agents/harness'
import { Message, type ContentBlockData, type JSONValue, type MessageData } from '@strands-agents/sdk'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath, URL } from 'node:url'

import type { SetupChange } from '../agent/configuration.js'
import { extensionPolicies, type AgentExtension, type AgentExtensionHost } from '../agent/extension.js'
import { createDiffPreview } from '../agent/file-changes.js'
import { InputKeptError } from '../agent/messaging.js'
import { canonicalPath, permissionRuleDecision } from '../agent/permission-rules.js'
import {
  DEFAULT_CEDAR_POLICIES,
  isConfigurationDraft,
  pathIsWithinWorkspace,
  policiesAllow,
  requestToolPermission,
  savePermissionDecision,
  ToolPermissionBroker,
} from '../agent/permissions.js'
import type { SkillActivation, SkillInfo } from '../agent/skills.js'
import type {
  ChatBackend,
  ChatContextUsage,
  ChatConversation,
  ChatEvent,
  ChatContextWindow,
  ChatPermissionMode,
  ChatRunResult,
} from '../agent/types.js'
import { APPEARANCE_SCHEMA, appearanceUnavailable, type AppearanceHandler } from '../config/settings.js'
import { CliConfigStore } from '../config/store.js'
import type { DevStateManager } from '../dev/runtime.js'
import { MODEL_CREDENTIAL_FAILURE } from '../model/credential-failure.js'
import { discoverProviderModels } from '../model/discovery.js'
import {
  effortDisplayLabel,
  effortForModel,
  effortOptions,
  profileEffort,
  validateEffortSelection,
  validateModelSelection,
  type EffortInput,
} from '../model/selection.js'
import { terminateProcessTree } from '../terminal/process-tree.js'
import { errorMessage, lastOutput, sanitizeTerminalText } from '../terminal/text.js'
import { isRecord } from '../values.js'
import { prepareArchiveDependencies } from './archive.js'
import { withMedia } from './conversation-copy.js'
import type { ImportedAgentProject } from './import.js'
import { preparePythonRuntime } from './python-runtime.js'

function decodeBytes(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && '$bytes' in value && typeof value.$bytes === 'string') {
    return Uint8Array.from(Buffer.from(value.$bytes, 'base64'))
  }
  return value
}

interface PythonState {
  name: string
  reconstructable: boolean
  description: string
  model: string
  contextWindowInfo?: ChatContextWindow
  modelSpecifier?: string
  thinking: Exclude<EffortInput, undefined>
  sourceSelection?: ChatConversation['sourceSelection']
  sessionId?: string
  sessionDirectory: string
  session?: ChatConversation['session']
  messages: MessageData[]
  /** The snapshot of the conversation as JSON, unless the agent holds something that cannot be sent. */
  conversation?: string
  /** The media in it, as JSON where the chat did not have it yet. */
  media: Record<string, string | null>
  tools: { name: string; description: string }[]
  skills: SkillInfo[]
  privatePaths: string[] | null
  turnedOffState?: DevStateManager[]
  /** What to tell the user about each MCP server that did not start. */
  missingServers: string[]
}

type WorkerMessage =
  /** An MCP server starts, and can take this long. */
  | { type: 'starting'; seconds: number }
  | { type: 'ready'; state: PythonState }
  | { type: 'event'; event: ChatEvent }
  | {
      type: 'authorize'
      id: string
      name: string
      input: Record<string, JSONValue>
      before?: string
      pathInWorkspace: boolean
      /** Why an intervention asks. The user answers it in every mode. */
      reason?: string
      /** The user approved this same call for an intervention. */
      approved?: boolean
    }
  /** The agent that asked has ended. */
  | { type: 'withdraw'; id: string }
  | { type: 'result'; result: ChatRunResult; state: PythonState; reload?: boolean }
  /** With a `state` if the agent keeps the input and the finished work of the turn. */
  | { type: 'error'; message: string; state?: PythonState }

/** The whole answer so far, or how it ended. */
type QuickAnswer = { type: 'quickAnswer'; id: string; text?: string; done?: true; error?: string }

type ToolMessage = { type: 'tool'; id: string; name: string; input: JSONValue }

export interface PythonOptions {
  devWorkspace?: string
  prepared?: boolean
  sourceSelection?: ChatConversation['sourceSelection']
  restoreSession?: { identity: NonNullable<ChatConversation['session']>; preserve: boolean }
  overrides?: Partial<HarnessAgentConfig>
  assignments?: readonly string[]
  configFlags?: {
    session?: string | undefined
    memory?: string | undefined
    sessionId?: string | undefined
    continueSession?: boolean
  }
  interactive?: boolean
  sessionId?: string
  sessionDir?: string
  sessionStorageDirectory?: string
  mcpServers?: Exclude<HarnessAgentConfig['mcpServers'], string>
  skillPaths?: readonly string[]
  cwd?: string
  resume?: boolean
  extension?: AgentExtension
}

export class PythonBackend implements ChatBackend {
  readonly id = 'python'
  readonly protocol = 'strands'
  /** Changes the look of the chat for the agent; the chat that shows this backend sets it. */
  onAppearance: AppearanceHandler = appearanceUnavailable
  onStop: ChatBackend['onStop']
  private _state!: PythonState
  private readonly _messages: WorkerMessage[] = []
  /** The media of the last conversation, as JSON. */
  private _media: ReadonlyMap<string, string> = new Map()
  private readonly _permissions = new ToolPermissionBroker()
  private readonly _commands: Writable
  private _wake: (() => void) | undefined
  private _failure: Error | undefined
  private _running = false
  private _reloadRequested = false
  private _disposed = false
  /** What the agent printed since it last began or ended some work. Older output does not tell why it stopped. */
  private _diagnostics = ''
  private _loadingTimeout: NodeJS.Timeout | undefined
  private _cancelTimeout: NodeJS.Timeout | undefined
  private readonly _quickAnswers = new Map<
    string,
    { onText(text: string): void; resolve(text: string): void; reject(error: Error): void }
  >()
  /** The open questions of the worker, each of which stands for the agent that asks. */
  private readonly _questions = new Map<string, object>()

  private constructor(
    private readonly _child: ChildProcess,
    private readonly _project: ImportedAgentProject,
    private readonly _config: CliConfigStore,
    readonly cwd: string,
    private readonly _extension: AgentExtensionHost | undefined
  ) {
    this._commands = _child.stdio[4] as Writable
    for (const output of [_child.stdout, _child.stderr]) {
      output?.on('data', (chunk: Buffer) => {
        this._diagnostics = (this._diagnostics + chunk.toString()).slice(-8_192)
      })
    }
    const input = createInterface({ input: _child.stdio[3] as Readable })
    input.on('line', (line) => {
      try {
        const message: unknown = JSON.parse(line, decodeBytes)
        if (
          !message ||
          typeof message !== 'object' ||
          !('type' in message) ||
          !['starting', 'ready', 'event', 'authorize', 'withdraw', 'result', 'error', 'tool', 'quickAnswer'].includes(
            String(message.type)
          )
        ) {
          throw new Error('Unexpected Python message')
        }
        if (message.type === 'tool') {
          void this._callTool(message as ToolMessage)
          return
        }
        if (message.type === 'quickAnswer') {
          this._takeQuickAnswer(message as QuickAnswer)
          return
        }
        const received = message as WorkerMessage
        if (received.type === 'authorize') {
          void this._answer(received)
          return
        }
        if (received.type === 'starting') {
          if (this._loadingTimeout) this._limitLoading(received.seconds)
          return
        }
        if (received.type === 'withdraw') {
          const question = this._questions.get(received.id)
          if (question) this._permissions.cancelAll(question)
          return
        }
        if ('state' in received && received.state) this._keepMedia(received.state.media)
        if (received.type !== 'event') this._diagnostics = ''
        this._messages.push(received)
        this._wake?.()
      } catch {
        this._fail(new Error('The Python agent returned an invalid message.'))
      }
    })
    _child.on('error', (error) => this._fail(error))
    _child.on('close', (code, signal) => {
      this._fail(new Error(`Python agent exited (${signal ?? code}). ${lastOutput(this._diagnostics)}`))
      input.close()
    })
    // An agent that exits breaks this pipe first. Its close event follows and tells why.
    this._commands.on('error', (error) => setTimeout(() => this._fail(error), 1_000).unref())
  }

  static async open(
    project: ImportedAgentProject,
    config: CliConfigStore,
    options: Omit<PythonOptions, 'extension'> = {},
    signal?: AbortSignal,
    extension?: AgentExtensionHost
  ): Promise<PythonBackend> {
    await prepareArchiveDependencies(project.root, project.language)
    const python =
      options.devWorkspace && !options.prepared
        ? await preparePythonRuntime(project.root, { ...(signal ? { signal } : {}) })
        : join(project.root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const projectEnvironment = existsSync(python)
    if (options.prepared && !projectEnvironment)
      throw new Error(`The selected Python environment is missing: ${python}. Prepare the project before validation.`)
    const worker = fileURLToPath(new URL('./worker.py', import.meta.url))
    const cwd = resolve(options.cwd ?? process.cwd())
    config.applyProviderEnvironment()
    const backend = new PythonBackend(
      spawn(
        projectEnvironment ? python : 'python3',
        ['-u', worker, project.entrypoint, project.root, ...(options.devWorkspace ? [options.devWorkspace] : [])],
        {
          cwd,
          env: {
            ...process.env,
            ...(projectEnvironment
              ? { PATH: [dirname(python), process.env.PATH].filter(Boolean).join(delimiter) }
              : {}),
            ...(process.env.AWS_REGION ? { AWS_DEFAULT_REGION: process.env.AWS_REGION } : {}),
          },
          // Shell subprocesses must not inherit the worker's command input.
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        }
      ),
      project,
      config,
      cwd,
      extension
    )
    const cancel = (): void => backend._fail(new Error('Python agent loading cancelled.'))
    signal?.addEventListener('abort', cancel, { once: true })
    // The servers start one after another, each within its own limit.
    let serverSeconds = 0
    for (const server of Object.values(options.mcpServers ?? {})) {
      if (isRecord(server)) serverSeconds += Number(server.startup_timeout ?? 0)
    }
    backend._limitLoading(serverSeconds)
    try {
      signal?.throwIfAborted()
      await backend._request({
        type: 'init',
        ...options,
        appearanceSchema: APPEARANCE_SCHEMA,
        credentialFailure: MODEL_CREDENTIAL_FAILURE.source,
        ...(extension ? { extension: extension.extension } : {}),
      })
      return backend
    } catch (error) {
      await backend.dispose()
      throw error
    } finally {
      clearTimeout(backend._loadingTimeout)
      backend._loadingTimeout = undefined
      signal?.removeEventListener('abort', cancel)
    }
  }

  get name(): string {
    return sanitizeTerminalText(this._state.name)
  }
  reconstructable(): boolean {
    return this._state.reconstructable
  }
  get sessionId(): string | undefined {
    return this._state.sessionId
  }
  get sessionDirectory(): string {
    return this._state.sessionDirectory
  }
  get sessionIdentity(): PythonState['session'] {
    return this._state.session
  }
  get messages(): Message[] {
    return this._state.messages.map((message) => Message.fromJSON(message))
  }
  get skills(): readonly SkillInfo[] {
    return this._state.skills
  }
  get privatePaths(): readonly string[] | null {
    return this._state.privatePaths
  }
  get missingServers(): readonly string[] {
    return this._state.missingServers
  }
  get turnedOffState(): readonly DevStateManager[] {
    return this._state.turnedOffState ?? []
  }

  info(): ReturnType<NonNullable<ChatBackend['info']>> {
    return {
      description: sanitizeTerminalText(this._state.description),
      model: sanitizeTerminalText(this._state.model),
      effort: this.listEfforts().length === 0 ? 'Auto' : effortDisplayLabel(this._state.thinking),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      tools: this._state.tools,
    }
  }

  async *stream(prompt: string | ContentBlockData[]): AsyncGenerator<ChatEvent, ChatRunResult, undefined> {
    if (this._running) throw new Error('The Python agent is busy.')
    this._running = true
    this._diagnostics = ''
    let completed = false
    try {
      this._send({ type: 'prompt', prompt })
      while (true) {
        const message = await this._next()
        if (message.type === 'error') {
          completed = true
          this._reloadRequested = false
          const text = sanitizeTerminalText(message.message)
          if (!message.state) throw new Error(text)
          this._state = message.state
          throw new InputKeptError([], text)
        }
        if (message.type === 'result') {
          this._state = message.state
          this._reloadRequested = message.reload === true
          completed = true
          return message.result
        }
        if (message.type === 'event' && !(this._cancelTimeout && message.event.type === 'permission')) {
          yield message.event
        }
      }
    } finally {
      if (!completed) {
        this.cancel()
        // Do not allow a later prompt to consume a cancelled turn's queued events.
        await this.dispose()
      }
      this._running = false
      clearTimeout(this._cancelTimeout)
      this._cancelTimeout = undefined
    }
  }

  takeReloadRequest(): SetupChange | undefined {
    if (!this._reloadRequested) return undefined
    this._reloadRequested = false
    return {
      agentProject: this._project.entrypoint,
      onFailure: async (message): Promise<void> => {
        await this._request({ type: 'reload-failed', message })
      },
    }
  }

  async listModels(): Promise<Awaited<ReturnType<NonNullable<ChatBackend['listModels']>>>> {
    const environment = this._config.providerEnvironment()
    const catalogs = await Promise.all(
      this._config.snapshot().providers.enabled.map(async (provider) => {
        const result = await discoverProviderModels(provider, environment)
        return result.models.map((model) => ({
          id: `${provider}/${model.id}`,
          name: model.name,
          description: provider,
          catalog: provider,
          active: `${provider}/${model.id}` === this._state.model,
        }))
      })
    )
    const models = catalogs.flat()
    return models.some((model) => model.active)
      ? models
      : [
          { id: this._state.model, name: this._state.model, description: 'Current Python model', active: true },
          ...models,
        ]
  }

  contextWindowInfo(): ChatContextWindow | undefined {
    return this._state.contextWindowInfo
  }

  modelChangeMode(): 'restart' {
    return 'restart'
  }

  async restartModel(model: string): Promise<string> {
    if (model !== (this._state.modelSpecifier ?? this._state.model)) {
      await validateModelSelection(model, discoverProviderModels, this._config.providerEnvironment())
    }
    await this._request({ type: 'reset', model, thinking: effortForModel(model, this._state.thinking) })
    return this._state.model
  }

  listEfforts(): ReturnType<NonNullable<ChatBackend['listEfforts']>> {
    return effortOptions(this._state.model, this._state.thinking)
  }

  async setEffort(thinking: string): Promise<string> {
    validateEffortSelection(thinking, this.listEfforts())
    await this._request({ type: 'reset', thinking: profileEffort(thinking) })
    return effortDisplayLabel(this._state.thinking)
  }

  get stopped(): boolean {
    return this._failure !== undefined
  }

  async clear(): Promise<void> {
    if (this._failure) return this._clearStopped(this._failure)
    await this._request({ type: 'reset', clear: true, sessionId: randomUUID() })
  }

  /** An agent that has stopped cannot start over, so this has it replaced by one that starts empty. */
  private _clearStopped(failure: Error): void {
    const { session } = this._state
    const id = randomUUID()
    this._state = {
      ...this._state,
      messages: [],
      conversation: JSON.stringify({ ...this._savedConversation(failure), data: {} }),
      ...(session ? { sessionId: id, session: { ...session, sessionId: id } } : {}),
    }
    this._reloadRequested = true
  }

  async compact(): Promise<ChatContextUsage | undefined> {
    const result = await this._request({ type: 'compact' })
    return result.stopReason === 'compacted' ? { ...result.context } : undefined
  }

  async activateSkill(name: string): Promise<SkillActivation | undefined> {
    const result = await this._request({ type: 'skill', name })
    const skill = this.skills.find((candidate) => candidate.name === name)
    return skill ? { skill, content: result.finalText ?? skill.instructions } : undefined
  }

  async fork(options: Omit<PythonOptions, 'extension'>, signal?: AbortSignal): Promise<PythonBackend> {
    const target = await PythonBackend.open(
      this._project,
      this._config,
      {
        ...options,
        sessionId: randomUUID(),
        sessionStorageDirectory: this.sessionDirectory,
        cwd: this.cwd,
        overrides: {
          ...options.overrides,
          effort: profileEffort(this._state.thinking),
          ...(this._state.modelSpecifier ? { model: this._state.modelSpecifier } : {}),
        },
      },
      signal,
      this._extension
    )
    try {
      const snapshot = await this._request({ type: 'snapshot' })
      const stash = await this._request({ type: 'stash' })
      await target._request({ type: 'seed', snapshot: snapshot.finalText, stash: stash.finalText })
      return target
    } catch (error) {
      await target.dispose()
      throw error
    }
  }

  async captureConversation(): Promise<ChatConversation['snapshot']> {
    if (this._failure) return this._savedConversation(this._failure)
    const result = await this._request({ type: 'conversation' })
    return JSON.parse(result.finalText!, decodeBytes) as ChatConversation['snapshot']
  }

  /** The conversation as it was when the agent last answered. */
  private _savedConversation(failure: Error): ChatConversation['snapshot'] {
    if (!this._state.conversation) throw failure
    const copy = JSON.parse(this._state.conversation) as ChatConversation['snapshot']
    return withMedia(copy, (id) => {
      const block = this._media.get(id)
      return block ? (JSON.parse(block, decodeBytes) as object) : undefined
    })
  }

  private _keepMedia(media: PythonState['media']): void {
    this._media = new Map(Object.entries(media).map(([id, block]) => [id, block ?? this._media.get(id) ?? '']))
  }

  sourceSelection(): ChatConversation['sourceSelection'] {
    return this._state.sourceSelection
  }

  modelSelection(): NonNullable<ChatConversation['selection']> {
    return { model: this._state.modelSpecifier ?? this._state.model, thinking: this._state.thinking }
  }

  async restoreConversation(conversation: ChatConversation): Promise<void> {
    // Empty after /clear. Loading it would also empty the session of an agent that has its own session manager.
    if (Object.keys(conversation.snapshot.data).length === 0) return
    await this._request({
      type: 'conversation',
      snapshot: conversation.snapshot,
      preserveReasoning: conversation.selection
        ? conversation.selection.model === this.modelSelection().model
        : conversation.model === this.info().model,
    })
  }

  watchPermissions(listener: Parameters<ToolPermissionBroker['subscribe']>[0]): () => void {
    return this._permissions.subscribe(listener)
  }

  permissionStatus(): ReturnType<NonNullable<ChatBackend['permissionStatus']>> {
    const { mode, allow, deny } = this._config.snapshot().permissions
    return { mode, allowedTools: allow, deniedTools: deny, configPath: this._config.snapshot().path }
  }

  async setPermissionMode(mode: ChatPermissionMode): Promise<void> {
    await this._config.setPermissionMode(mode)
    this._permissions.cancelAll()
  }

  allowPermission(name: string): Promise<void> {
    return this._config.allowTool(name)
  }
  removeAllowedPermission(name: string): Promise<void> {
    return this._config.removeAllowedTool(name)
  }
  removeDeniedPermission(rule: string): Promise<void> {
    return this._config.removeDeniedTool(rule)
  }

  respondPermission(requestId: string, optionId?: string, rule?: string): boolean {
    if (this._permissions.respond(requestId, optionId, rule)) return true
    this._send({ type: 'permission', requestId, approved: optionId === 'allow' })
    return true
  }

  cancel(): void {
    this._permissions.cancelAll()
    if (!this._disposed && !this._failure) {
      this._send({ type: 'cancel' })
      if (this._running && !this._cancelTimeout) {
        this._cancelTimeout = setTimeout(() => {
          this._fail(new Error('The Python agent did not stop after cancellation.'))
          void this.dispose()
        }, 3_000)
      }
    }
  }

  async dispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    clearTimeout(this._cancelTimeout)
    this._permissions.dispose()
    this._commands.end(`${JSON.stringify({ type: 'close' })}\n`)
    let timeout: NodeJS.Timeout | undefined
    await Promise.race([
      new Promise<void>((resolve) => {
        if (this._child.exitCode !== null || this._child.signalCode !== null) resolve()
        else this._child.once('close', () => resolve())
      }),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 1_000)
      }),
    ])
    clearTimeout(timeout)
    if (this._child.exitCode === null && this._child.signalCode === null) await terminateProcessTree(this._child)
    this._fail(new Error('Python agent closed.'))
  }

  /** Answers at once, because a background agent also asks while no turn reads the messages. */
  private async _answer(message: Extract<WorkerMessage, { type: 'authorize' }>): Promise<void> {
    this._questions.set(message.id, message)
    const answer = await this._authorize(message).then(
      (approved) => ({ approved }),
      (error: unknown) => ({ approved: false, error: errorMessage(error) })
    )
    this._questions.delete(message.id)
    if (!this._failure) this._send({ type: 'permission', requestId: message.id, ...answer })
  }

  private async _authorize(message: Extract<WorkerMessage, { type: 'authorize' }>): Promise<boolean> {
    if (this._cancelTimeout) return false
    const configured = this._config.snapshot().permissions
    const workspace = canonicalPath(this.cwd)
    const saved = permissionRuleDecision(message.name, message.input, configured, workspace)
    if (saved === 'deny') return false
    if (message.reason === undefined) {
      if (message.approved || configured.mode === 'bypassPermissions' || saved === 'allow') return true
      if (isConfigurationDraft(message.name, message.input)) return true
      if (this._policiesAllow(message)) return true
    }
    const path = message.input.path
    const replacement = message.input.new_str
    const after =
      message.name === 'write'
        ? message.input.content
        : message.name === 'edit' && typeof message.input.old_str === 'string' && typeof replacement === 'string'
          ? message.before?.replace(message.input.old_str, () => replacement)
          : undefined
    const diff =
      typeof path === 'string' && typeof after === 'string' && message.before !== undefined
        ? createDiffPreview(path, message.before, after)
        : undefined
    const decision = await requestToolPermission(this._permissions, message.name, message.input, workspace, {
      agent: message,
      ...(diff ? { diff } : {}),
      ...(message.reason !== undefined ? { reason: message.reason } : {}),
    })
    await savePermissionDecision(this._config, decision)
    return decision.type === 'allow-once' || decision.type === 'allow-always'
  }

  private _policiesAllow({ name, input, pathInWorkspace }: Extract<WorkerMessage, { type: 'authorize' }>): boolean {
    const policies = DEFAULT_CEDAR_POLICIES + (this._extension ? extensionPolicies(this._extension.extension) : '')
    const readsWorkspace = name === 'read' && pathInWorkspace && pathIsWithinWorkspace(input.path, this.cwd)
    return policiesAllow(policies, name, input, readsWorkspace)
  }

  async answerQuickQuestion(prompt: string, signal: AbortSignal, onText: (text: string) => void): Promise<string> {
    signal.throwIfAborted()
    const id = randomUUID()
    const cancel = (): void => {
      if (!this._failure) this._send({ type: 'cancelQuickQuestion', id })
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await new Promise<string>((resolve, reject) => {
        this._quickAnswers.set(id, { onText, resolve, reject })
        this._send({ type: 'quickQuestion', id, prompt })
      })
    } finally {
      this._quickAnswers.delete(id)
      signal.removeEventListener('abort', cancel)
    }
  }

  private _takeQuickAnswer({ id, text = '', done, error }: QuickAnswer): void {
    const waiting = this._quickAnswers.get(id)
    if (error !== undefined) waiting?.reject(new Error(sanitizeTerminalText(error)))
    else if (done) waiting?.resolve(sanitizeTerminalText(text))
    else waiting?.onText(sanitizeTerminalText(text))
  }

  private async _callTool({ id, name, input }: ToolMessage): Promise<void> {
    let reply: { ok: boolean; text: string }
    try {
      reply = { ok: true, text: await this._hostTool(name, input) }
    } catch (error) {
      reply = { ok: false, text: errorMessage(error) }
    }
    if (this._failure) return
    this._send({ type: 'toolResult', id, ...reply })
  }

  private async _hostTool(name: string, input: JSONValue): Promise<string> {
    if (name === 'strands_config') return this.onAppearance(input)
    if (!this._extension) throw new Error(`This agent has no host tool named ${name}.`)
    return this._extension.call(name, input)
  }

  private async _request(command: object): Promise<ChatRunResult> {
    if (this._running) throw new Error('Wait for the Python agent to finish before changing it.')
    this._running = true
    try {
      this._send(command)
      const message = await this._next()
      if (message.type === 'error') throw new Error(sanitizeTerminalText(message.message))
      if (message.type !== 'ready' && message.type !== 'result') throw new Error('Unexpected Python response.')
      this._state = message.state
      return message.type === 'result' ? message.result : { stopReason: 'ready' }
    } finally {
      this._running = false
      clearTimeout(this._cancelTimeout)
      this._cancelTimeout = undefined
    }
  }

  private _send(message: object): void {
    if (this._failure) throw this._failure
    this._commands.write(
      `${JSON.stringify(message, (_key, value: unknown) =>
        value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString('base64') } : value
      )}\n`
    )
  }

  private _limitLoading(serverSeconds: number): void {
    clearTimeout(this._loadingTimeout)
    this._loadingTimeout = setTimeout(
      () => this._fail(new Error('Python agent loading timed out.')),
      60_000 + serverSeconds * 1000
    )
  }

  private _fail(error: Error): void {
    if (!this._failure) {
      this._failure = error
      if (!this._disposed) this.onStop?.(error)
    }
    this._permissions.cancelAll()
    for (const { reject } of this._quickAnswers.values()) reject(this._failure)
    this._wake?.()
  }

  private async _next(): Promise<WorkerMessage> {
    while (this._messages.length === 0) {
      if (this._failure) throw this._failure
      await new Promise<void>((resolve) => {
        this._wake = resolve
      })
      this._wake = undefined
    }
    return this._messages.shift()!
  }
}
