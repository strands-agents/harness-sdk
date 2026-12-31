import type { Agent, Model } from '@strands-agents/sdk'

import type { ChatEffortOption, ChatContextWindow } from '../agent/types.js'
import { PROVIDER_IDS, type ProfileEffort, type ProviderId } from '../config/store.js'
import { sanitizeTerminalText } from '../terminal/text.js'
import { defaultBedrockClient, listBedrockModels, type BedrockCatalogClientFactory } from './bedrock.js'
import { applyContextWindowLimit, modelContextWindow, type ContextWindowSetting } from './context-window.js'
import type { discoverContextWindow } from './discovery.js'
import type { DetectedProviderEnvironment } from './environment.js'
import { contextWindowLimit, effectiveContextWindow, modelDisplayName } from './metadata.js'
import {
  effortForModel,
  effortOptions,
  effortValue,
  ModelControlError,
  OWN_MODEL_EFFORT,
  profileEffort,
  resolveModelTarget,
  supportsUltrafast,
  validateEffortSelection,
  validateModelSelection,
  type EffortInput,
  type ModelTarget,
  type ProviderModelDiscoveryFunction,
  type SelectableModel,
} from './selection.js'

/** @internal */
export interface AgentBuildRequest {
  /** Left out to keep the agent on the model object that the user built. */
  model?: string
  thinking: EffortInput
  sessionId?: string | null
  sessionDir?: string
  preserveConversation: boolean
  preserveReasoning?: boolean
}

/** The last Ultrafast choice, for conversations that do not carry their own. */
export interface UltrafastPreference {
  enabled: boolean
  save(enabled: boolean): Promise<void>
}

type AgentModelFactory = (request: AgentBuildRequest, previousAgent: Agent) => Promise<Agent>

interface AgentModelRuntimeOptions {
  createBedrockClient?: BedrockCatalogClientFactory
  discoverProviderModels?: ProviderModelDiscoveryFunction
  discoverContextWindow?: typeof discoverContextWindow
  providers?: readonly ProviderId[]
  providerEnvironment?: DetectedProviderEnvironment
  initialModel?: string | undefined
  thinking?: EffortInput
  /** The saved limit, or null for the model's own window. Omitted when the CLI does not control the window. */
  contextWindowLimit?: number | null
  sessionId?: string
  sessionDir?: string
  restartAgent?: AgentModelFactory
  /** Whether another conversation runs on the same model object, which a live switch would change for both. */
  modelShared?: () => boolean
  newSessionId?: () => string
  onModelChange?: (change: { model: string; effort: ProfileEffort }) => Promise<void> | void
  ultrafast?: UltrafastPreference
  /** The conversation's own choice, from before a fork or a reload. */
  ultrafastEnabled?: boolean
}

function reasoningProvider(modelId: string): string | undefined {
  return withoutRegionPrefix(modelId).split('.')[0]
}

export class AgentModelRuntime {
  private _sessionId: string | undefined
  private _sessionDirectory: string
  /** Unset while the agent runs on the user's own model object as they built it. */
  private _target: ModelTarget | undefined
  private _thinking: Exclude<EffortInput, undefined>
  private _appliedThinking: Exclude<EffortInput, undefined>
  private readonly _bedrockCatalogs = new Map<string | undefined, Promise<readonly SelectableModel[]>>()
  private readonly _providerCatalogs = new Map<ProviderId, Promise<readonly SelectableModel[]>>()
  private readonly _contextWindows = new Map<string, Promise<number | undefined>>()
  private readonly _reportedWindows = new Map<string, number>()
  private _contextWindowLimit: number | null | undefined
  private readonly _createBedrockClient: BedrockCatalogClientFactory
  private readonly _discoverProviderModels: ProviderModelDiscoveryFunction | undefined
  private readonly _discoverContextWindow: typeof discoverContextWindow | undefined
  private readonly _providers: readonly ProviderId[]
  private readonly _providerEnvironment: DetectedProviderEnvironment
  private readonly _restartAgent: AgentModelFactory | undefined
  private readonly _modelShared: AgentModelRuntimeOptions['modelShared']
  private readonly _newSessionId: (() => string) | undefined
  private readonly _onModelChange: AgentModelRuntimeOptions['onModelChange']
  private readonly _ultrafastPreference: UltrafastPreference | undefined
  private _ultrafastEnabled: boolean
  /** A model object that the user built. A live switch keeps it. */
  private readonly _ownModel: Model | undefined

  constructor(
    private _agent: Agent,
    options: AgentModelRuntimeOptions = {}
  ) {
    this._sessionId = options.sessionId
    this._sessionDirectory = options.sessionDir ?? './.agent/sessions'
    this._thinking = options.thinking === undefined ? 'auto' : options.thinking
    this._appliedThinking = this._thinking
    this._createBedrockClient = options.createBedrockClient ?? defaultBedrockClient
    this._discoverProviderModels = options.discoverProviderModels
    this._discoverContextWindow = options.discoverContextWindow
    this._providers = options.providers ?? []
    this._providerEnvironment = options.providerEnvironment ?? {}
    this._restartAgent = options.restartAgent
    this._modelShared = options.modelShared
    this._newSessionId = options.newSessionId
    this._onModelChange = options.onModelChange
    this._ultrafastPreference = options.ultrafast
    this._ultrafastEnabled = options.ultrafastEnabled ?? options.ultrafast?.enabled ?? false
    if (options.initialModel) {
      this._target = resolveModelTarget(options.initialModel)
    } else {
      this._ownModel = _agent.model
      // Ultrafast is not offered on the user's own model, so replacing it must not start the higher price.
      this._ultrafastEnabled = false
    }
    this._contextWindowLimit = options.contextWindowLimit
    this._applyModelSettings()
  }

  get provider(): string {
    return this._target?.provider ?? modelProvider(this._agent.model)
  }

  get agent(): Agent {
    return this._agent
  }

  get sessionId(): string | undefined {
    return this._sessionId
  }

  get sessionDirectory(): string {
    return this._sessionDirectory
  }

  get current(): string {
    return this._agent.model.modelId || this._agent.model.constructor.name
  }

  get thinking(): Exclude<EffortInput, undefined> {
    return this._thinking
  }

  async contextWindow(): Promise<number | undefined> {
    return (await this.contextWindowInfo())?.tokens
  }

  async contextWindowInfo(): Promise<ChatContextWindow | undefined> {
    const reported = await this._providerContextWindow()
    const setting = this.contextWindowSetting()
    if (setting) return effectiveContextWindow(setting.window, setting.limit ?? undefined)
    const configured = contextWindowLimit(this._agent.model)
    const own = modelContextWindow(this.current)
    // Without a limit set in code, the model reports the window that the SDK knows for it.
    return effectiveContextWindow(reported ?? own, configured === own ? undefined : configured)
  }

  /** The limit and the model's own window, or undefined when the CLI does not control the window. */
  contextWindowSetting(): ContextWindowSetting | undefined {
    // The user's own model carries the window set in its code.
    if (this._contextWindowLimit === undefined || this._agent.model === this._ownModel) return undefined
    const window = this._reportedWindows.get(`${this.provider}/${this.current}`) ?? modelContextWindow(this.current)
    return { limit: this._contextWindowLimit, ...(window !== undefined ? { window } : {}) }
  }

  /** Takes effect on the next model call. */
  setContextWindowLimit(limit: number | null): void {
    if (this._contextWindowLimit === undefined) return
    this._contextWindowLimit = limit
    this._applyContextWindowLimit()
  }

  private _applyContextWindowLimit(): void {
    const setting = this.contextWindowSetting()
    if (setting) applyContextWindowLimit(this._agent.model, setting.limit, setting.window)
  }

  /** Runs whenever the agent is replaced, as each one has a model object of its own, and when its model id changes. */
  private _applyModelSettings(): void {
    this._applyUltrafast()
    this._applyContextWindowLimit()
  }

  private async _providerContextWindow(): Promise<number | undefined> {
    if (!this._discoverContextWindow) return undefined
    const provider = this.provider
    const key = `${provider}/${this.current}`
    let pending = this._contextWindows.get(key)
    if (!pending) {
      pending = this._discoverContextWindow(provider, this.current, this._providerEnvironment).then((limit) => {
        if (limit === undefined || provider === 'ollama') {
          this._contextWindows.delete(key)
        }
        if (limit !== undefined) {
          this._reportedWindows.set(key, limit)
          this._applyContextWindowLimit()
        }
        return limit
      })
      this._contextWindows.set(key, pending)
    }
    return pending
  }

  async *stream(...args: Parameters<Agent['stream']>): ReturnType<Agent['stream']> {
    await this.prepareInvocation()
    return yield* this._agent.stream(...args)
  }

  cancel(): void {
    this._agent.cancel()
  }

  async list(): Promise<readonly SelectableModel[]> {
    const configuredProviders =
      this._providers.length > 0
        ? this._providers
        : PROVIDER_IDS.includes(this.provider as ProviderId)
          ? [this.provider as ProviderId]
          : []
    const discovered = await Promise.all(
      configuredProviders.map((provider) => this._listProviderModels(provider).catch(() => []))
    )
    const models = discovered.flat()
    if (!models.some((model) => this._isActive(model.value ?? model.id))) {
      models.push(currentModel(this.current, this._target?.specifier, this.provider))
    }
    return models
      .map((model) => ({
        ...model,
        ...(model.active || this._isActive(model.value ?? model.id) ? { active: true } : {}),
      }))
      .sort((left, right) => {
        if (left.active) {
          return -1
        }
        if (right.active) {
          return 1
        }
        return left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
      })
  }

  listEfforts(): readonly ChatEffortOption[] {
    return effortOptions(this._target?.specifier ?? this.current, this._thinking)
  }

  changeMode(modelId: string): 'live' | 'restart' {
    if (this._modelShared?.() && resolveModelTarget(modelId).modelId !== this.current) return 'restart'
    return modelChangeMode(this.current, this.provider, modelId, this.keptEfforts)
  }

  /** The efforts that a live switch keeps. The CLI does not set the effort of the user's own model. */
  get keptEfforts(): readonly EffortInput[] {
    // The model object has the applied effort until the next message rebuilds the agent with a new choice.
    return this._agent.model === this._ownModel ? [] : [this._appliedThinking, this._thinking]
  }

  async switch(modelId: string): Promise<string> {
    const target = resolveModelTarget(modelId)
    if (this.changeMode(modelId) === 'restart') {
      throw new Error(`Changing from ${this.current} to ${target.modelId} requires restarting the agent.`)
    }
    if (target.modelId !== this.current) {
      await validateModelSelection(modelId, this._discoverProviderModels, this._providerEnvironment)
      this._agent.model.updateConfig({ modelId: target.modelId })
    }
    this._target = target
    this._applyModelSettings()
    await this._notifyModelChange()
    return this.current
  }

  async restart(modelId: string): Promise<string> {
    if (!this._restartAgent) {
      throw new Error('This runtime cannot rebuild the agent.')
    }
    const request = await this.prepareRestart(modelId)
    this._agent = await this._restartAgent(request, this._agent)
    this._thinking = request.thinking === undefined ? 'auto' : request.thinking
    this._appliedThinking = this._thinking
    this._target = resolveModelTarget(request.model)
    this._applyModelSettings()
    await this._notifyModelChange()
    return this.current
  }

  async prepareRestart(modelId: string): Promise<AgentBuildRequest & { model: string }> {
    const target = resolveModelTarget(modelId)
    if (!this._isActive(modelId)) {
      await validateModelSelection(modelId, this._discoverProviderModels, this._providerEnvironment)
    }
    const thinking = effortForModel(target.specifier, this._thinking)
    const currentModelId = this._target?.modelId ?? this.current
    return {
      model: target.specifier,
      thinking,
      ...(this._sessionId ? { sessionId: this._sessionId } : {}),
      sessionDir: this._sessionDirectory,
      preserveConversation: true,
      preserveReasoning: reasoningProvider(currentModelId) === reasoningProvider(target.modelId),
    }
  }

  async setEffort(effort: string): Promise<string> {
    validateEffortSelection(effort, this.listEfforts())
    if (this._thinking === effort) {
      return effort
    }
    if (!this._restartAgent && effortValue(this._appliedThinking, this.current) !== effortValue(effort, this.current)) {
      throw new Error('This runtime cannot rebuild the agent.')
    }
    if (!this._target) throw new ModelControlError(OWN_MODEL_EFFORT)
    this._thinking = effort
    await this._notifyModelChange()
    return effort
  }

  /** Whether requests ask for Ultrafast, or `undefined` when the model does not have it. */
  get ultrafast(): boolean | undefined {
    if (!this._ultrafastPreference || !this._target || this._agent.model === this._ownModel) return undefined
    // The harness builds Mantle models without a region, so the SDK takes it from these variables.
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION
    return supportsUltrafast(this._target, region) ? this._ultrafastEnabled : undefined
  }

  async setUltrafast(enabled: boolean): Promise<void> {
    if (!this._ultrafastPreference || this.ultrafast === undefined) {
      throw new ModelControlError(`${this.current} does not have Ultrafast.`)
    }
    await this._ultrafastPreference.save(enabled)
    this._ultrafastPreference.enabled = enabled
    this._ultrafastEnabled = enabled
    this._applyUltrafast()
  }

  private _applyUltrafast(): void {
    const model = this._agent.model
    // A tier on the user's own model is theirs.
    if (!this._ultrafastPreference || !this._target || model === this._ownModel) return
    // Converse rejects "ultrafast" in its own `serviceTier`, but passes these fields on to the model.
    const key = this._target.provider === 'bedrock' ? 'additionalRequestFields' : 'params'
    const fields = (model.getConfig() as Record<string, unknown>)[key] as Record<string, unknown> | undefined
    const enabled = this.ultrafast === true
    if ((fields?.service_tier === 'ultrafast') === enabled) return
    const { service_tier: _tier, ...standard } = fields ?? {}
    model.updateConfig({ [key]: enabled ? { ...standard, service_tier: 'ultrafast' } : standard } as never)
  }

  async clear(): Promise<void> {
    if (!this._restartAgent) {
      throw new Error('This runtime cannot rebuild the agent.')
    }
    const sessionId = this._newSessionId?.()
    this._agent = await this._restartAgent(
      {
        ...(this._target ? { model: this._target.specifier } : {}),
        thinking: this._thinking,
        sessionId: sessionId ?? null,
        sessionDir: this._sessionDirectory,
        preserveConversation: false,
      },
      this._agent
    )
    this._appliedThinking = this._thinking
    this._sessionId = sessionId
    this._applyModelSettings()
  }

  forkConfiguration(): {
    model?: string
    thinking: Exclude<EffortInput, undefined>
    ultrafast?: boolean
  } {
    return {
      ...(this._target ? { model: this._target.specifier } : {}),
      thinking: this._thinking,
      ...(this._ultrafastPreference ? { ultrafast: this._ultrafastEnabled } : {}),
    }
  }

  private async _notifyModelChange(): Promise<void> {
    await this._onModelChange?.({
      model: this._target?.specifier ?? this.current,
      effort: profileEffort(this._thinking),
    })
  }

  async prepareInvocation(): Promise<void> {
    if (effortValue(this._appliedThinking, this.current) === effortValue(this._thinking, this.current)) {
      return
    }
    if (!this._restartAgent) {
      throw new Error('This runtime cannot rebuild the agent.')
    }
    this._agent = await this._restartAgent(
      {
        ...(this._target ? { model: this._target.specifier } : {}),
        thinking: this._thinking,
        ...(this._sessionId ? { sessionId: this._sessionId } : {}),
        sessionDir: this._sessionDirectory,
        preserveConversation: true,
      },
      this._agent
    )
    this._appliedThinking = this._thinking
    this._applyModelSettings()
  }

  private _listBedrockModels(region: string | undefined): Promise<readonly SelectableModel[]> {
    const cached = this._bedrockCatalogs.get(region)
    if (cached) {
      return cached
    }
    const pending = listBedrockModels(this._createBedrockClient(region)).then(({ models }) =>
      models.map((model) => ({
        ...model,
        value: `bedrock/${model.id}`,
        catalog: 'bedrock' as const,
      }))
    )
    this._bedrockCatalogs.set(region, pending)
    void pending.catch(() => {
      if (this._bedrockCatalogs.get(region) === pending) {
        this._bedrockCatalogs.delete(region)
      }
    })
    return pending
  }

  private _listProviderModels(provider: ProviderId): Promise<readonly SelectableModel[]> {
    if (provider === 'bedrock') {
      const config = this._agent.model.getConfig() as { region?: unknown }
      const clientRegion = anthropicClient(this._agent.model)?.awsRegion
      const region =
        (typeof config.region === 'string' ? config.region : undefined) ??
        (typeof clientRegion === 'string' ? clientRegion : undefined) ??
        this._providerEnvironment.AWS_REGION?.value ??
        this._providerEnvironment.AWS_DEFAULT_REGION?.value
      return this._listBedrockModels(region)
    }
    if (!this._discoverProviderModels) {
      return Promise.resolve([])
    }
    const cached = this._providerCatalogs.get(provider)
    if (cached) {
      return cached
    }
    const pending = this._discoverProviderModels(provider, this._providerEnvironment).then((discovery) => {
      if (!discovery.available) {
        this._providerCatalogs.delete(provider)
        return []
      }
      return discovery.models.map((model) => ({
        id: model.id,
        name: model.name,
        description: '',
        value: `${provider}/${model.id}`,
        catalog: provider,
      }))
    })
    this._providerCatalogs.set(provider, pending)
    void pending.catch(() => {
      if (this._providerCatalogs.get(provider) === pending) {
        this._providerCatalogs.delete(provider)
      }
    })
    return pending
  }

  private _isActive(specifier: string): boolean {
    const target = resolveModelTarget(specifier)
    const provider = this.provider
    const modelId = this._target?.modelId ?? this.current
    return target.provider === provider && target.modelId === modelId
  }
}

/** @internal */
export function modelChangeMode(
  current: string,
  provider: string,
  modelId: string,
  efforts: readonly EffortInput[]
): 'live' | 'restart' {
  const target = resolveModelTarget(modelId)
  if (target.provider !== provider || !efforts.every((effort) => canKeepEffort(current, modelId, effort))) {
    return 'restart'
  }
  if (target.modelId === current) return 'live'
  if (provider === 'bedrock' && bedrockLiveSwitchKey(target.modelId) === bedrockLiveSwitchKey(current)) {
    return 'live'
  }
  return 'restart'
}

/** A live switch keeps the effort fields of the model before, and Bedrock rejects a level the new one does not have. */
function canKeepEffort(current: string, modelId: string, thinking: EffortInput): boolean {
  const effort = effortValue(thinking, current)
  // Off is "none" on some models and no field at all on others.
  if (effort === 'off' || effort === 'none') return withoutRegionPrefix(modelId) === withoutRegionPrefix(current)
  const accepts = (id: string): boolean => effortOptions(id, effort).some((option) => option.active)
  return accepts(modelId) || !accepts(current)
}

function anthropicClient(model: Model): { baseURL?: unknown; awsRegion?: unknown } | undefined {
  return (model as unknown as { _client?: { baseURL?: unknown; awsRegion?: unknown } })._client
}

function modelProvider(model: Model): string {
  switch (model.constructor.name) {
    case 'BedrockModel':
      return 'bedrock'
    case 'AnthropicModel': {
      // The harness builds Claude on Bedrock as an AnthropicModel on Anthropic's Bedrock clients.
      const baseURL = anthropicClient(model)?.baseURL
      const host = typeof baseURL === 'string' ? /\bbedrock-(runtime|mantle)(?:-fips)?\./.exec(baseURL)?.[1] : undefined
      return host === 'runtime' ? 'bedrock' : host === 'mantle' ? 'bedrock-mantle' : 'anthropic'
    }
    case 'OpenAIModel':
      return 'openai'
    case 'GoogleModel':
      return 'google'
    default:
      return model.constructor.name
  }
}

function withoutRegionPrefix(modelId: string): string {
  return modelId.slice(modelId.lastIndexOf('/') + 1).replace(/^(?:global|apac|us-gov|us|eu|au|jp)\./, '')
}

function bedrockLiveSwitchKey(modelId: string): string {
  const withoutRegion = withoutRegionPrefix(modelId)
  const claude = withoutRegion.match(/^anthropic\.claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?/)
  if (claude) {
    return `anthropic.claude-${claude[1]}-${claude[2]}-${claude[3] ?? '0'}`
  }
  return withoutRegion.replace(/(?:[-.]v?\d[\w.:-]*)$/, '')
}

function currentModel(id: string, value: string | undefined, provider: string): SelectableModel {
  const catalog: SelectableModel['catalog'] = PROVIDER_IDS.includes(provider as ProviderId)
    ? (provider as ProviderId)
    : 'current'
  const cleanId = sanitizeTerminalText(id)
  return {
    id: cleanId,
    name: modelDisplayName(cleanId),
    description: '',
    catalog,
    ...(provider !== 'bedrock' ? { active: true } : {}),
    ...(value ? { value: sanitizeTerminalText(value) } : {}),
  }
}
