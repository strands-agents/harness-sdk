import { mkdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import {
  DEFAULT_HARNESS_AGENT_CONFIG,
  defineHarnessAgentConfig,
  type Effort,
  type HarnessAgentConfig,
} from '@strands-agents/harness'
import { normalizeHarnessAgentConfig } from '@strands-agents/harness/internal'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'

import { canonicalPermissionRule } from '../agent/permission-rules.js'
import {
  applyProviderEnvironmentValues,
  detectEnvironment,
  PROVIDER_CREDENTIAL_KEYS,
  PROVIDER_ENVIRONMENT_KEYS,
  type DetectedProviderEnvironment,
  type DetectedProviderEnvironmentValue,
  type ProviderEnvironment,
  type ProviderEnvironmentKey,
} from '../model/environment.js'
import { withContextWindowLimit } from '../model/context-window.js'
import { strandsUserPath } from '../paths.js'
import { errorMessage, isControlCharacter } from '../terminal/text.js'
import { ProcessLockBusy, withProcessLock, type LockBusyMessage } from '../process-lock.js'
import { isRecord } from '../values.js'
import {
  findHarnessSlot,
  harnessConfigPath,
  readHarness,
  readOptionalFile,
  writeHarness,
  writePrivateFile,
} from './harness-config.js'
import {
  DEFAULT_CHAT_SETTINGS,
  migrateSavedSettings,
  parseSettings,
  WORKSPACE_SETTING_KEYS,
  type ChatSettings,
} from './settings.js'

export {
  applyProviderEnvironmentValues,
  PROVIDER_CREDENTIAL_KEYS,
  PROVIDER_ENVIRONMENT_KEYS,
  withAwsProfile,
  type DetectedProviderEnvironment,
  type DetectedProviderEnvironmentValue,
  type ProviderEnvironment,
  type ProviderEnvironmentKey,
  type ProviderEnvironmentSource,
} from '../model/environment.js'

export type PermissionMode = 'default' | 'bypassPermissions'
export type ProviderId = 'bedrock' | 'bedrock-mantle' | 'anthropic' | 'openai' | 'google' | 'ollama' | 'litellm'
export type ProfileEffort = Effort

export const SETUP_VERSION = 1

export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
  bedrock: 'Amazon Bedrock',
  'bedrock-mantle': 'Amazon Bedrock (Mantle)',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google Gemini',
  ollama: 'Ollama',
  litellm: 'LiteLLM',
}

export const PROVIDER_IDS: readonly ProviderId[] = Object.keys(PROVIDER_LABELS) as ProviderId[]

interface PermissionConfig {
  mode: PermissionMode
  allow: readonly string[]
  deny: readonly string[]
}

export interface CliConfigSnapshot {
  path: string
  /** The file that holds `profile`, once it has one. */
  harnessPath?: string
  onboarding: { version: number }
  providers: { enabled: readonly ProviderId[] }
  profile: HarnessAgentConfig
  profileBaseDir?: string
  agentProject?: string
  permissions: PermissionConfig
  settings: ChatSettings
}

export interface SetupConfiguration {
  providers: readonly ProviderId[]
  profile: HarnessAgentConfig
  profileBaseDir?: string | null
  permissionMode: PermissionMode
  allowedTools?: readonly string[]
  providerEnvironment: ProviderEnvironment
  /** The AWS profile that replaces access keys of the shell, or null for none. By default, one that is new here. */
  exclusiveAwsProfile?: string | null
  settings?: Partial<ChatSettings>
}

/** @internal */
export type RuntimeConfig = Pick<
  CliConfigStore,
  | 'snapshot'
  | 'providerEnvironment'
  | 'setPermissionMode'
  | 'allowTool'
  | 'denyTool'
  | 'removeAllowedTool'
  | 'removeDeniedTool'
>

type ConfigDocument = Record<string, unknown>
interface LoadedConfig {
  document: ConfigDocument
  text?: string
}
type ConfigNullPath = (string | number)[]
const NULL_PATHS_KEY = '__strands_null_paths'

/** Resolves a path under `~/.strands/cli`, the CLI's internal state and cache directory. */
export function userDirectory(...segments: string[]): string {
  return strandsUserPath('cli', ...segments)
}

/** The user-editable CLI config file, `~/.strands/cli.toml`. */
export function userConfigPath(): string {
  return strandsUserPath('cli.toml')
}

const configBusy: LockBusyMessage = (holders) =>
  `Another strands process (${holders.join(', ')}) is still saving the CLI config. Try again when it finishes.`

/** Compares contents only: tables and dates from the TOML parser have prototypes of their own. */
const sameValue = (left: unknown, right: unknown): boolean =>
  isDeepStrictEqual(globalThis.structuredClone(left), globalThis.structuredClone(right))

const SECTION_DEFAULTS: Record<string, unknown> = {
  onboarding: {},
  profile: DEFAULT_HARNESS_AGENT_CONFIG,
  settings: DEFAULT_CHAT_SETTINGS,
  permissions: { mode: 'default', allow: [], deny: [] },
  providers: { environment: {} },
}
/** Tables whose entries are separate choices, so two processes can each change one. Any other table is one value. */
const MERGED_TABLES = new Set([
  ...Object.keys(SECTION_DEFAULTS),
  'environment',
  'mcpServers',
  'agentConfig',
  'agentConfigModules',
])
const MODEL_FIELDS = ['model', 'modelModule', 'effort'] as const

const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

/**
 * `disk` with what changed from `base` to `ours`, so what another process or a hand edit saved meanwhile stays. A
 * default that `ours` only filled in yields to a saved value.
 */
const withChanges = (
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  disk: Record<string, unknown>,
  defaults: Record<string, unknown> = {}
): Record<string, unknown> => {
  const next = { ...disk }
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (sameValue(base[key], ours[key])) continue
    if (base[key] === undefined && disk[key] !== undefined && sameValue(ours[key], defaults[key])) continue
    if (ours[key] === undefined) delete next[key]
    else if (MERGED_TABLES.has(key) && isRecord(ours[key]) && isRecord(disk[key]))
      next[key] = withChanges(recordOf(base[key]), ours[key], disk[key], recordOf(defaults[key]))
    else next[key] = ours[key]
  }
  return next
}

/** `section` with each value it holds as the CLI reads it, so that reading a value differently is not a change of it. */
const asRead = (section: unknown, values: object): Record<string, unknown> | undefined =>
  isRecord(section)
    ? { ...section, ...Object.fromEntries(Object.entries(values).filter(([key]) => key in section)) }
    : undefined

/** `profile` with the model of `source`. An effort belongs to its model, so they are saved together. */
const withModel = (profile: unknown, source: unknown): Record<string, unknown> => {
  const next = { ...recordOf(profile) }
  for (const key of MODEL_FIELDS) {
    const value = recordOf(source)[key]
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next
}

export const savedAgentProject = async (path = userConfigPath()): Promise<string | undefined> => {
  const { agentProject } = (await readConfigDocument(path)).document
  return typeof agentProject === 'string' ? agentProject : undefined
}

export interface ConfigLayer {
  readonly source: string
  read(): Promise<unknown>
  write(sections: Record<string, unknown>): Promise<void>
}

interface LayeredValues {
  settings: ChatSettings
  permissions: PermissionConfig
  providers: readonly ProviderId[]
  providerEnvironment: ProviderEnvironment
  exclusiveAwsProfile: string | undefined
}

export class CliConfigStore {
  private _profileBaseDir: string | undefined
  private _environmentFiles: readonly string[] = []
  private _sessionProviderEnvironment: ProviderEnvironment = {}
  private _writeQueue = Promise.resolve()
  private _layer: { target: ConfigLayer; base: LayeredValues } | undefined
  private _diskDocument: ConfigDocument
  /** The AWS profile that replaces exported access keys. A profile that an earlier version saved does not. */
  private _exclusiveAwsProfile: string | undefined

  private constructor(
    private readonly _path: string,
    private _document: ConfigDocument,
    private _onboardingVersion: number,
    private _providers: readonly ProviderId[],
    private _providerEnvironment: ProviderEnvironment,
    private _profile: HarnessAgentConfig,
    private _permissions: PermissionConfig,
    private _settings: ChatSettings,
    private readonly _persistent = true
  ) {
    this._document = this._diskDocument = this._documentAsRead()
    this._profileBaseDir =
      _document.profileBaseDir === undefined
        ? undefined
        : requiredPath(_document.profileBaseDir, `Invalid CLI config at ${_path}: profileBaseDir`)
    this._exclusiveAwsProfile = parseExclusiveAwsProfile(_document.providers)
  }

  static async load(path = userConfigPath(), options: { persist?: boolean } = {}): Promise<CliConfigStore> {
    const loaded = await readConfigDocument(path)
    const cli = withoutProviderCredentials(loaded.document)
    const document = await withHarness(path, cli)
    const store = new CliConfigStore(
      path,
      document,
      parseOnboardingVersion(document.onboarding, path),
      parseProviders(document.providers, path),
      parseProviderEnvironment(document.providers, path),
      parseProfile(document.profile, profileSource(path, document)),
      parsePermissions(document.permissions, path),
      parseSettings(document.settings),
      options.persist !== false
    )
    if (options.persist === false) return store
    if (cli !== loaded.document) await store._upgrade()
    // The saved profile works where it is, so a home that cannot be written to only puts the move off.
    else if (holdsUnmovedProfile(cli)) await store._upgrade().catch(ignoreUnwritable)
    return store
  }

  static memory(
    permissions: Partial<PermissionConfig> = {},
    settings: Partial<ChatSettings> = {},
    setup: Partial<{
      onboardingVersion: number
      providers: readonly ProviderId[]
      providerEnvironment: ProviderEnvironment
      profile: Partial<HarnessAgentConfig>
      profileBaseDir: string
    }> = {}
  ): CliConfigStore {
    const onboardingVersion = setup.onboardingVersion ?? SETUP_VERSION
    const providers = uniqueProviders(setup.providers ?? ['bedrock'])
    const providerEnvironment = normalizeStoredProviderEnvironment(setup.providerEnvironment ?? {})
    const profile = defineHarnessAgentConfig(setup.profile ?? {})
    const resolvedPermissions = {
      mode: permissions.mode ?? 'default',
      allow: uniqueSorted((permissions.allow ?? []).map(normalizeToolName)),
      deny: uniqueSorted((permissions.deny ?? []).map(normalizeToolName)),
    }
    const resolvedSettings = { ...DEFAULT_CHAT_SETTINGS, ...settings }
    return new CliConfigStore(
      'in-memory',
      {
        onboarding: { version: onboardingVersion },
        providers: {
          enabled: providers,
          environment: providerEnvironment,
          exclusiveAwsProfile: providerEnvironment.AWS_PROFILE,
        },
        profile,
        profileBaseDir: setup.profileBaseDir,
        permissions: resolvedPermissions,
        settings: resolvedSettings,
      },
      onboardingVersion,
      providers,
      providerEnvironment,
      profile,
      resolvedPermissions,
      resolvedSettings,
      false
    )
  }

  snapshot(): CliConfigSnapshot {
    return {
      path: this._path,
      ...(typeof this._document.harness === 'string'
        ? { harnessPath: harnessConfigPath(this._path, this._document.harness) }
        : {}),
      onboarding: { version: this._onboardingVersion },
      providers: { enabled: [...this._providers] },
      profile: globalThis.structuredClone(this._profile),
      ...(this._profileBaseDir ? { profileBaseDir: this._profileBaseDir } : {}),
      ...(typeof this._document.agentProject === 'string' ? { agentProject: this._document.agentProject } : {}),
      permissions: {
        mode: this._permissions.mode,
        allow: [...this._permissions.allow],
        deny: [...this._permissions.deny],
      },
      settings: globalThis.structuredClone(this._settings),
    }
  }

  needsSetup(): boolean {
    return this._onboardingVersion < SETUP_VERSION
  }

  async useAgentProject(entrypoint: string, settings: Partial<ChatSettings> = {}): Promise<void> {
    return this._enqueueWrite(async () => {
      const nextSettings = parseSettings({ ...this._settings, ...settings })
      const document = {
        ...this._document,
        onboarding: { version: SETUP_VERSION },
        agentProject: entrypoint,
        settings: { ...recordOf(this._document.settings), ...nextSettings },
      }
      await this._save(document, undefined, (saved) => ({ ...saved, agentProject: entrypoint }))
      this._document = document
      this._onboardingVersion = SETUP_VERSION
      this._settings = nextSettings
    })
  }

  updateProfile(update: (profile: HarnessAgentConfig) => HarnessAgentConfig): Promise<void> {
    if (!this._persistent || this._layer) throw new Error('Only a saved CLI config can update its profile.')
    return this._enqueueWrite(async () => {
      const saved = await this._writeLocked((disk) => {
        const before = parseProfile(disk.profile, profileSource(this._path, disk))
        const after = normalizeHarnessAgentConfig(update(before))
        return { ...disk, profile: withChanges({ ...before }, { ...after }, recordOf(disk.profile)) }
      })
      this._adopt(saved)
    })
  }

  providerEnvironment(stored: ProviderEnvironment = this._providerEnvironment): DetectedProviderEnvironment {
    const environment = detectEnvironment(
      this._environmentFiles,
      stored,
      this._sessionProviderEnvironment,
      stored.AWS_PROFILE === this._providerEnvironment.AWS_PROFILE && this.keepsAccessKeys()
    )
    return Object.fromEntries(
      PROVIDER_ENVIRONMENT_KEYS.flatMap((key) => (environment[key] ? [[key, environment[key]]] : []))
    )
  }

  useEnvironmentFiles(paths: readonly string[], cwd = process.cwd()): void {
    this._environmentFiles = paths.map((path) => resolve(cwd, path))
    this.providerEnvironment()
  }

  environmentFiles(): readonly string[] {
    return [...this._environmentFiles]
  }

  exclusiveAwsProfile(): string | undefined {
    return this._exclusiveAwsProfile
  }

  configuredProviderEnvironment(): ProviderEnvironment {
    return { ...this._providerEnvironment }
  }

  /** Whether access keys of the shell stay beside the saved AWS profile, as in the version that saved it. */
  keepsAccessKeys(): boolean {
    const { AWS_PROFILE } = this._providerEnvironment
    return AWS_PROFILE !== undefined && AWS_PROFILE !== this._exclusiveAwsProfile
  }

  setSessionProviderCredential(key: ProviderEnvironmentKey, value: string): void {
    if (!PROVIDER_CREDENTIAL_KEYS.includes(key)) {
      throw new Error(`${key} is not a provider credential`)
    }
    this._sessionProviderEnvironment = {
      ...this._sessionProviderEnvironment,
      [key]: requiredText(value, key),
    }
  }

  applyProviderEnvironment(): void {
    applyProviderEnvironmentValues(
      Object.fromEntries(this._detectedEnvironment().map(([key, { value }]) => [key, value])),
      {
        ...this._sessionProviderEnvironment,
        ...(this._providerEnvironment.AWS_PROFILE ? { AWS_PROFILE: this._providerEnvironment.AWS_PROFILE } : {}),
      },
      this.keepsAccessKeys()
    )
  }

  /** Whether the environment files no longer hold what was applied. A file that cannot be read counts as changed. */
  environmentChanged(): boolean {
    try {
      return this._detectedEnvironment().some(
        ([key, { source, value }]) => source !== 'process' && process.env[key] !== value
      )
    } catch {
      return true
    }
  }

  private _detectedEnvironment(): [string, DetectedProviderEnvironmentValue][] {
    return Object.entries(
      detectEnvironment(
        this._environmentFiles,
        this._providerEnvironment,
        this._sessionProviderEnvironment,
        this.keepsAccessKeys()
      )
    ).flatMap(([key, detected]) => (detected ? [[key, detected]] : []))
  }

  // Validation errors must reject so setup's save handler can leave its saving state.
  async saveSetup(
    configuration: SetupConfiguration,
    options: { onboardingVersion?: number; agentProject?: string | undefined; persist?: boolean } = {}
  ): Promise<void> {
    const onboardingVersion = options.onboardingVersion ?? SETUP_VERSION
    const providers = uniqueProviders(configuration.providers)
    if (providers.length === 0) {
      throw new Error('At least one provider must be enabled.')
    }
    const profile = normalizeHarnessAgentConfig(configuration.profile)
    const profileBaseDir =
      configuration.profileBaseDir === undefined || configuration.profileBaseDir === null
        ? undefined
        : requiredPath(configuration.profileBaseDir, 'profileBaseDir')
    const providerEnvironment = normalizeStoredProviderEnvironment(configuration.providerEnvironment)
    const allowedTools =
      configuration.allowedTools === undefined
        ? this._permissions.allow
        : uniqueSorted(configuration.allowedTools.map(normalizeToolName))
    return this._enqueueWrite(async () => {
      const settings = parseSettings({ ...this._settings, ...configuration.settings })
      const exclusiveAwsProfile =
        configuration.exclusiveAwsProfile === undefined
          ? this._exclusiveAwsProfileWith(providerEnvironment)
          : (configuration.exclusiveAwsProfile ?? undefined)
      const document = {
        ...this._document,
        agentProject: options.agentProject,
        onboarding: { ...recordOf(this._document.onboarding), version: onboardingVersion },
        providers: {
          ...recordOf(this._document.providers),
          enabled: [...providers],
          environment: providerEnvironment,
          exclusiveAwsProfile,
        },
        profile: { ...recordOf(this._document.profile), ...globalThis.structuredClone(profile) },
        profileBaseDir: configuration.profileBaseDir === undefined ? this._profileBaseDir : profileBaseDir,
        permissions: {
          ...recordOf(this._document.permissions),
          mode: configuration.permissionMode,
          allow: [...allowedTools],
        },
        settings: { ...recordOf(this._document.settings), ...settings },
      }
      if (options.persist !== false) {
        await this._save(
          document,
          {
            settings,
            providers,
            providerEnvironment,
            exclusiveAwsProfile,
            permissions: { ...this._permissions, mode: configuration.permissionMode, allow: allowedTools },
          },
          (saved) => ({
            ...saved,
            agentProject: options.agentProject,
            permissions: { ...recordOf(saved.permissions), mode: configuration.permissionMode },
            profile: withModel(saved.profile, document.profile),
          })
        )
      }
      this._document = document
      this._onboardingVersion = onboardingVersion
      this._providers = providers
      this._providerEnvironment = providerEnvironment
      this._exclusiveAwsProfile = exclusiveAwsProfile
      this._profile = profile
      this._profileBaseDir = document.profileBaseDir
      this._permissions = { ...this._permissions, mode: configuration.permissionMode, allow: allowedTools }
      this._settings = settings
    })
  }

  saveProviderEnvironment(
    values: ProviderEnvironment,
    { persist = true, awsProfileChosen = false } = {}
  ): Promise<void> {
    const environment = normalizeStoredProviderEnvironment(values)
    return this._enqueueWrite(async () => {
      const exclusiveAwsProfile = awsProfileChosen
        ? environment.AWS_PROFILE
        : this._exclusiveAwsProfileWith(environment)
      const document = {
        ...this._document,
        providers: { ...recordOf(this._document.providers), environment, exclusiveAwsProfile },
      }
      if (persist) {
        await this._save(document, { providerEnvironment: environment, exclusiveAwsProfile }, (saved) => ({
          ...saved,
          providers: { enabled: [...this._providers], ...recordOf(saved.providers) },
        }))
      }
      this._document = document
      this._providerEnvironment = environment
      this._exclusiveAwsProfile = exclusiveAwsProfile
    })
  }

  private _exclusiveAwsProfileWith({ AWS_PROFILE }: ProviderEnvironment): string | undefined {
    const kept = AWS_PROFILE === this._providerEnvironment.AWS_PROFILE
    return kept && AWS_PROFILE !== this._exclusiveAwsProfile ? undefined : AWS_PROFILE
  }

  async saveProfile(value: HarnessAgentConfig): Promise<void> {
    const profile = normalizeHarnessAgentConfig(value)
    return this._enqueueWrite(async () => {
      const document = {
        ...this._document,
        agentProject: undefined,
        profile: { ...recordOf(this._document.profile), ...globalThis.structuredClone(profile) },
      }
      const sameModel = MODEL_FIELDS.every((key) => sameValue(this._profile[key], profile[key]))
      await this._save(document, undefined, (saved) => ({
        ...saved,
        agentProject: undefined,
        profile: sameModel ? saved.profile : withModel(saved.profile, document.profile),
      }))
      this._document = document
      this._profile = profile
    })
  }

  setPermissionMode(mode: PermissionMode): Promise<void> {
    return this._updatePermissions((permissions) => ({ ...permissions, mode }))
  }

  allowTool(toolName: string): Promise<void> {
    const normalized = normalizeToolName(toolName)
    return this._updatePermissions((permissions) => ({
      ...permissions,
      allow: uniqueSorted([...permissions.allow, normalized]),
    }))
  }

  removeAllowedTool(toolName: string): Promise<void> {
    const normalized = normalizeToolName(toolName)
    return this._updatePermissions((permissions) => ({
      ...permissions,
      allow: permissions.allow.filter((candidate) => candidate !== normalized),
    }))
  }

  denyTool(rule: string): Promise<void> {
    const normalized = normalizeToolName(rule)
    return this._updatePermissions((permissions) => ({
      ...permissions,
      deny: uniqueSorted([...permissions.deny, normalized]),
    }))
  }

  removeDeniedTool(rule: string): Promise<void> {
    const normalized = normalizeToolName(rule)
    return this._updatePermissions((permissions) => ({
      ...permissions,
      deny: permissions.deny.filter((candidate) => candidate !== normalized),
    }))
  }

  setProfileModel(model: string, effort: ProfileEffort): Promise<void> {
    return this._enqueueWrite(async () => {
      const modelModule = model === this._profile.model ? this._profile.modelModule : null
      const profile = normalizeHarnessAgentConfig({ ...this._profile, model, effort, modelModule })
      const document = {
        ...this._document,
        profile: {
          ...recordOf(this._document.profile),
          model: profile.model,
          effort: profile.effort,
          ...(this._profile.modelModule ? { modelModule } : {}),
        },
      }
      await this._save(document, undefined, (saved) => ({
        ...saved,
        profile: withModel(saved.profile, document.profile),
      }))
      this._document = document
      this._profile = profile
    })
  }

  setProfileContextWindowLimit(limit: number | null): Promise<void> {
    return this._enqueueWrite(async () => {
      const agentConfig = withContextWindowLimit(this._profile.agentConfig, limit)
      const document = { ...this._document, profile: { ...recordOf(this._document.profile), agentConfig } }
      await this._save(document, undefined, (saved) => {
        const profile = recordOf(saved.profile)
        return {
          ...saved,
          profile: { ...profile, agentConfig: withContextWindowLimit(recordOf(profile.agentConfig), limit) },
        }
      })
      this._document = document
      this._profile = { ...this._profile, agentConfig }
    })
  }

  setSettings(settings: Partial<ChatSettings>): Promise<void> {
    const requested = globalThis.structuredClone(settings)
    return this._enqueueWrite(async () => {
      const next = parseSettings({ ...this._settings, ...requested })
      const document = {
        ...this._document,
        settings: {
          ...recordOf(this._document.settings),
          ...next,
        },
      }
      await this._save(document, { settings: next }, (saved) => ({
        ...saved,
        settings: { ...recordOf(saved.settings), ...pickRequested(next, requested) },
      }))
      this._document = document
      this._settings = next
    })
  }

  /** Uses settings the saved CLI config holds, saving nothing; a workspace layer drops its own value of them. */
  adoptSavedSettings(saved: Partial<ChatSettings>): Promise<void> {
    const adopted = globalThis.structuredClone(saved)
    return this._enqueueWrite(async () => {
      this._settings = parseSettings({ ...this._settings, ...adopted })
      if (!this._layer) return
      const { target } = this._layer
      const base = { ...this._layer.base, settings: parseSettings({ ...this._layer.base.settings, ...adopted }) }
      this._layer = { target, base }
      const held = await target.read()
      const overridden = isRecord(held) && isRecord(held.settings) ? held.settings : {}
      if (Object.keys(adopted).some((key) => key in overridden)) {
        await target.write(layerSections(this._layeredValues(), base))
      }
    })
  }

  useLayer(target: ConfigLayer | undefined): Promise<void> {
    return this._enqueueWrite(async () => {
      const base = this._layer?.base ?? this._layeredValues()
      const values = target ? layeredValues(base, await target.read(), target.source) : base
      this._settings = values.settings
      this._permissions = values.permissions
      this._providers = values.providers
      this._providerEnvironment = values.providerEnvironment
      this._exclusiveAwsProfile = values.exclusiveAwsProfile
      this._layer = target ? { target, base } : undefined
    })
  }

  private _layeredValues(): LayeredValues {
    return {
      settings: this._settings,
      permissions: this._permissions,
      providers: this._providers,
      providerEnvironment: this._providerEnvironment,
      exclusiveAwsProfile: this._exclusiveAwsProfile,
    }
  }

  /** Saves what changed in `document`; `set` applies what the user chose, even when this process already had it. */
  private async _save(
    document: ConfigDocument,
    changed?: Partial<LayeredValues>,
    set: (saved: ConfigDocument, disk: ConfigDocument) => ConfigDocument = (saved) => saved
  ): Promise<void> {
    if (this._layer) {
      if (changed) {
        await this._layer.target.write(layerSections({ ...this._layeredValues(), ...changed }, this._layer.base))
      }
      return
    }
    if (!this._persistent) return
    if (isRecord(document.settings)) document.settings = withoutWorkspaceSettings(document.settings)
    const base = this._diskDocument
    const { harness } = await this._writeLocked((disk) =>
      set(withChanges(base, document, disk, SECTION_DEFAULTS), disk)
    )
    if (harness !== undefined) document.harness = harness
    this._diskDocument = document
  }

  private async _upgrade(): Promise<void> {
    this._adopt(await this._writeLocked((disk) => disk))
  }

  /** Changes the CLI config and its harness as one document, writing the harness first and only the files that differ. */
  private async _writeLocked(produce: (disk: ConfigDocument) => ConfigDocument): Promise<ConfigDocument> {
    await mkdir(dirname(this._path), { recursive: true, mode: 0o700 })
    return withProcessLock(
      `${this._path}.lock`,
      async () => {
        const loaded = await readConfigDocument(this._path)
        const cli = await moveProfile(this._path, loaded)
        const selected = (this._document.harness ?? cli.harness) as string | undefined
        const held = selected === undefined ? undefined : await readHarness(harnessConfigPath(this._path, selected))
        const { profile, profileBaseDir } = held ?? this._diskDocument
        // A CLI config that was deleted while this process runs comes back as this process last saw it.
        const known = loaded.text === undefined ? this._diskDocument : cli
        const next = produce({ ...known, profile, profileBaseDir })
        let harness = selected
        if (!sameValue([held?.profile, held?.profileBaseDir], [next.profile, next.profileBaseDir])) {
          harness ??= (await findHarnessSlot(this._path, () => false)).name
          await writeHarness(harnessConfigPath(this._path, harness), next)
        }
        // A profile beside `harness` belongs to an older CLI that shares this file.
        const document = Object.fromEntries(
          Object.entries({
            ...next,
            harness: cli.harness ?? harness,
            profile: cli.profile,
            profileBaseDir: cli.profileBaseDir,
          }).filter(([, value]) => value !== undefined)
        )
        if (!sameValue(document, loaded.document)) {
          await writePrivateFile(this._path, configText(document))
        }
        return { ...next, harness }
      },
      configBusy
    )
  }

  private _documentAsRead(): ConfigDocument {
    const { profile, settings, permissions, providers } = this._document
    return {
      ...this._document,
      profile: asRead(profile, this._profile),
      settings: asRead(settings, this._settings),
      permissions: asRead(permissions, this._permissions),
      providers: asRead(providers, { enabled: this._providers, environment: this._providerEnvironment }),
    }
  }

  private _adopt(document: ConfigDocument): void {
    this._document = document
    this._onboardingVersion = parseOnboardingVersion(document.onboarding, this._path)
    this._providers = parseProviders(document.providers, this._path)
    this._providerEnvironment = parseProviderEnvironment(document.providers, this._path)
    this._profile = parseProfile(document.profile, profileSource(this._path, document))
    this._permissions = parsePermissions(document.permissions, this._path)
    this._settings = parseSettings(document.settings)
    this._document = this._diskDocument = this._documentAsRead()
    this._profileBaseDir =
      document.profileBaseDir === undefined
        ? undefined
        : requiredPath(document.profileBaseDir, `Invalid CLI config at ${this._path}: profileBaseDir`)
    this._exclusiveAwsProfile = parseExclusiveAwsProfile(document.providers)
  }

  private _enqueueWrite(write: () => Promise<void>): Promise<void> {
    const operation = this._writeQueue.then(write)
    this._writeQueue = operation.catch(() => {})
    return operation
  }

  private _updatePermissions(update: (permissions: PermissionConfig) => PermissionConfig): Promise<void> {
    return this._enqueueWrite(async () => {
      const next = update(this._permissions)
      const document = {
        ...this._document,
        permissions: {
          ...recordOf(this._document.permissions),
          mode: next.mode,
          allow: [...next.allow],
          deny: [...next.deny],
        },
      }
      await this._save(document, { permissions: next }, (saved, disk) => ({
        ...saved,
        permissions: { ...recordOf(disk.permissions), ...update(parsePermissions(disk.permissions, this._path)) },
      }))
      this._document = document
      this._permissions = next
    })
  }
}

function withoutWorkspaceSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => !WORKSPACE_SETTING_KEYS.has(key)))
}

function layeredValues(base: LayeredValues, saved: unknown, source: string): LayeredValues {
  if (saved === undefined) return base
  if (!isRecord(saved)) throw new Error(`Invalid CLI settings in ${source}: cli must be an object`)
  if (saved.settings !== undefined && !isRecord(saved.settings)) {
    throw new Error(`Invalid CLI settings in ${source}: cli.settings must be an object`)
  }
  const providers = saved.providers
  if (providers !== undefined && !isRecord(providers)) {
    throw new Error(`Invalid CLI settings in ${source}: cli.providers must be an object`)
  }
  return {
    settings: saved.settings
      ? parseSettings({ ...base.settings, ...migrateSavedSettings(saved.settings) })
      : base.settings,
    permissions: saved.permissions === undefined ? base.permissions : parsePermissions(saved.permissions, source),
    providers: providers?.enabled === undefined ? base.providers : parseProviders(providers, source),
    providerEnvironment:
      providers?.environment === undefined ? base.providerEnvironment : parseProviderEnvironment(providers, source),
    exclusiveAwsProfile:
      providers?.environment === undefined ? base.exclusiveAwsProfile : parseExclusiveAwsProfile(providers),
  }
}

function layerSections(current: LayeredValues, base: LayeredValues): Record<string, unknown> {
  const settings = Object.fromEntries(
    Object.entries(current.settings).filter(
      ([key, value]) => !isDeepStrictEqual(value, base.settings[key as keyof ChatSettings])
    )
  )
  const enabled = !isDeepStrictEqual(current.providers, base.providers)
  const { exclusiveAwsProfile } = current
  const environment =
    exclusiveAwsProfile !== base.exclusiveAwsProfile ||
    !isDeepStrictEqual(current.providerEnvironment, base.providerEnvironment)
  const { mode, allow, deny } = current.permissions
  return {
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(isDeepStrictEqual(current.permissions, base.permissions)
      ? {}
      : { permissions: { mode, allow: [...allow], deny: [...deny] } }),
    ...(enabled || environment
      ? {
          providers: {
            ...(enabled ? { enabled: [...current.providers] } : {}),
            ...(environment
              ? {
                  environment: { ...current.providerEnvironment },
                  ...(exclusiveAwsProfile ? { exclusiveAwsProfile } : {}),
                }
              : {}),
          },
        }
      : {}),
  }
}

const profileSource = (path: string, document: ConfigDocument): string =>
  document.harness === undefined ? path : harnessConfigPath(path, document.harness)

const pickRequested = (next: ChatSettings, requested: Partial<ChatSettings>): Record<string, unknown> =>
  withoutWorkspaceSettings(Object.fromEntries(Object.entries(next).filter(([key]) => key in requested)))

const ignoreUnwritable = (error: unknown): void => {
  if (!(error instanceof ProcessLockBusy || (isRecord(error) && typeof error.errno === 'number'))) throw error
}

/** The file of the harness that the CLI config names, or undefined while its profile is still in that config. */
export const savedHarnessPath = async (path = userConfigPath()): Promise<string | undefined> => {
  const { harness } = (await readConfigDocument(path)).document
  return harness === undefined ? undefined : harnessConfigPath(path, harness)
}

const holdsUnmovedProfile = ({ harness, profile, profileBaseDir }: ConfigDocument): boolean =>
  harness === undefined && (profile !== undefined || profileBaseDir !== undefined)

const parseConfigDocument = (path: string, text: string): ConfigDocument =>
  parseConfigText(path, () => restoreConfigNulls(parseToml(text)))

/** The place in `harnesses/` of a profile that the CLI config holds, which an older CLI may write back after the move. */
const harnessSlot = (path: string, { profile, profileBaseDir }: ConfigDocument): ReturnType<typeof findHarnessSlot> =>
  findHarnessSlot(path, (backup) => {
    const saved = parseConfigDocument(`the backup of ${path}`, backup)
    return sameValue([saved.profile, saved.profileBaseDir], [profile, profileBaseDir])
  })

/** The harness that the CLI config names, or that its profile already moved to. */
const selectedHarness = async (path: string, document: ConfigDocument): Promise<unknown> => {
  if (!holdsUnmovedProfile(document)) return document.harness
  const slot = await harnessSlot(path, document)
  return slot.moved ? slot.name : undefined
}

/** The CLI config with the profile of its harness, or with the profile it still holds itself. */
async function withHarness(path: string, document: ConfigDocument): Promise<ConfigDocument> {
  const harness = await selectedHarness(path, document)
  if (harness === undefined) return document
  const file = harnessConfigPath(path, harness)
  const saved = await readHarness(file)
  if (!saved) {
    throw new Error(
      `${path} uses the harness ${JSON.stringify(harness)}, but ${file} does not exist. ` +
        'Restore that file, or remove the harness line to start from the built-in settings.'
    )
  }
  return { ...document, harness, profile: saved.profile, profileBaseDir: saved.profileBaseDir }
}

/** Copies a profile out of the CLI config into its own harness, keeping the config as it was in a backup. */
async function moveProfile(path: string, { document, text }: LoadedConfig): Promise<ConfigDocument> {
  const cli = withoutProviderCredentials(document)
  if (!holdsUnmovedProfile(cli)) return cli
  const { profile, profileBaseDir, ...rest } = cli
  const { name, backupPath, moved } = await harnessSlot(path, cli)
  if (!moved) {
    await writePrivateFile(backupPath, text !== undefined && cli === document ? text : configText(cli))
    await writeHarness(harnessConfigPath(path, name), { profile, profileBaseDir })
  }
  return { ...rest, harness: name }
}

/** Imports a readable JSON config when TOML is absent, retaining the original file. */
async function readConfigDocument(path: string): Promise<LoadedConfig> {
  const text = await readOptionalFile(path)
  if (text !== undefined) {
    return { document: parseConfigDocument(path, text), text }
  }
  if (basename(path) !== 'cli.toml') {
    return { document: {} }
  }
  const legacyPath = join(dirname(path), 'cli', 'config.json')
  const legacyText = await readOptionalFile(legacyPath)
  if (legacyText === undefined) {
    return { document: {} }
  }
  return { document: parseConfigText(legacyPath, () => JSON.parse(legacyText) as unknown) }
}

function parseConfigText(path: string, parse: () => unknown): ConfigDocument {
  try {
    const value = parse()
    if (!isRecord(value)) {
      throw new Error('expected a table of settings')
    }
    return value
  } catch (error) {
    throw new Error(`Invalid CLI config at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

function parseOnboardingVersion(value: unknown, path: string): number {
  if (value === undefined) {
    return 0
  }
  if (!isRecord(value) || !Number.isInteger(value.version) || (value.version as number) < 0) {
    throw new Error(`Invalid CLI config at ${path}: onboarding.version must be a non-negative integer`)
  }
  return value.version as number
}

function parseProviders(value: unknown, path: string): readonly ProviderId[] {
  if (value === undefined) {
    return ['bedrock']
  }
  if (!isRecord(value) || !Array.isArray(value.enabled)) {
    throw new Error(`Invalid CLI config at ${path}: providers.enabled must be an array`)
  }
  try {
    return uniqueProviders(value.enabled)
  } catch (error) {
    throw new Error(`Invalid CLI config at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

const parseExclusiveAwsProfile = (providers: unknown): string | undefined => {
  const { exclusiveAwsProfile } = recordOf(providers)
  return typeof exclusiveAwsProfile === 'string' ? exclusiveAwsProfile : undefined
}

function parseProviderEnvironment(value: unknown, path: string): ProviderEnvironment {
  if (!isRecord(value) || value.environment === undefined) {
    return {}
  }
  if (!isRecord(value.environment)) {
    throw new Error(`Invalid CLI config at ${path}: providers.environment must be an object`)
  }
  try {
    return normalizeStoredProviderEnvironment(value.environment)
  } catch (error) {
    throw new Error(`Invalid CLI config at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

function parseProfile(value: unknown, path: string): HarnessAgentConfig {
  if (value === undefined) {
    return globalThis.structuredClone(DEFAULT_HARNESS_AGENT_CONFIG)
  }
  if (!isRecord(value)) {
    throw new Error(`Invalid CLI config at ${path}: profile must be an object`)
  }
  try {
    return defineHarnessAgentConfig(value)
  } catch (error) {
    throw new Error(`Invalid CLI config at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

function parsePermissions(value: unknown, path: string): PermissionConfig {
  if (value === undefined) {
    return { mode: 'default', allow: [], deny: [] }
  }
  if (!isRecord(value)) {
    throw new Error(`Invalid CLI config at ${path}: permissions must be an object`)
  }

  const mode = value.mode ?? 'default'
  if (mode !== 'default' && mode !== 'bypassPermissions') {
    throw new Error(`Invalid CLI config at ${path}: permissions.mode must be "default" or "bypassPermissions"`)
  }

  const rules = (field: 'allow' | 'deny'): string[] => {
    const entries = value[field] ?? []
    if (!Array.isArray(entries) || entries.some((rule) => typeof rule !== 'string')) {
      throw new Error(`Invalid CLI config at ${path}: permissions.${field} must be an array of permission rules`)
    }
    return entries as string[]
  }
  const allow = rules('allow')
  const deny = rules('deny')
  try {
    return { mode, allow: uniqueSorted(allow.map(normalizeToolName)), deny: uniqueSorted(deny.map(normalizeToolName)) }
  } catch (error) {
    throw new Error(`Invalid CLI config at ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

const configText = (document: ConfigDocument): string =>
  stringifyToml(encodeConfigNulls(withoutProviderCredentials(document)))

/** TOML nulls use explicit paths; array slots keep an empty table so their indices remain stable. */
function encodeConfigNulls(document: ConfigDocument): ConfigDocument {
  if (Object.hasOwn(document, NULL_PATHS_KEY)) {
    throw new Error(`${NULL_PATHS_KEY} is reserved for CLI null-value metadata.`)
  }
  const paths: ConfigNullPath[] = []
  const encode = (value: unknown, path: ConfigNullPath): unknown => {
    if (value === null) {
      paths.push(path)
      return {}
    }
    if (Array.isArray(value)) return value.map((entry, index) => encode(entry, [...path, index]))
    if (!isRecord(value) || value instanceof Date) return value
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) => {
        const encoded = encode(entry, [...path, key])
        return entry === null || entry === undefined ? [] : [[key, encoded]]
      })
    )
  }
  const encoded = encode(document, []) as ConfigDocument
  return paths.length ? { [NULL_PATHS_KEY]: paths, ...encoded } : encoded
}

function restoreConfigNulls(document: ConfigDocument): ConfigDocument {
  if (!Object.hasOwn(document, NULL_PATHS_KEY)) return document
  const { [NULL_PATHS_KEY]: paths, ...restored } = document
  if (!Array.isArray(paths)) throw new Error(`${NULL_PATHS_KEY} must be an array of null paths.`)
  for (const path of paths) {
    if (!Array.isArray(path) || path.length === 0 || path[0] === NULL_PATHS_KEY) {
      throw new Error(`Invalid ${NULL_PATHS_KEY} path.`)
    }
    let parent: unknown = restored
    for (const [index, key] of path.entries()) {
      const array = Array.isArray(parent)
      if (
        !(Array.isArray(parent)
          ? typeof key === 'number' && Number.isSafeInteger(key) && key >= 0 && key < parent.length
          : isRecord(parent) && typeof key === 'string')
      ) {
        throw new Error(`Invalid ${NULL_PATHS_KEY} path: ${JSON.stringify(path)}.`)
      }
      const container = parent as object
      const value: unknown = Object.hasOwn(container, key) ? Reflect.get(container, key) : undefined
      if (index < path.length - 1) {
        parent = value
        continue
      }
      // A value edited directly in TOML takes precedence over its saved null metadata.
      if (value === undefined || (array && isRecord(value) && Object.keys(value).length === 0)) {
        Object.defineProperty(container, key, { value: null, enumerable: true, configurable: true, writable: true })
      }
    }
  }
  return restored
}

/** Validates a permission rule: a tool name, optionally scoped as `tool(pattern)`. */
export function normalizeToolName(toolName: string): string {
  const normalized = toolName.trim()
  if (!normalized || normalized !== toolName || [...normalized].some(isControlCharacter)) {
    throw new Error('permission rules must be non-empty tool names or tool(pattern) without surrounding whitespace')
  }
  return canonicalPermissionRule(normalized)
}

function uniqueProviders(values: readonly unknown[]): ProviderId[] {
  if (values.some((value) => typeof value !== 'string' || !PROVIDER_IDS.includes(value as ProviderId))) {
    throw new Error(`providers.enabled contains an unsupported provider`)
  }
  return [...new Set(values as readonly ProviderId[])]
}

function normalizeStoredProviderEnvironment(value: Readonly<Record<string, unknown>>): ProviderEnvironment {
  const environment: ProviderEnvironment = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!PROVIDER_ENVIRONMENT_KEYS.includes(key as ProviderEnvironmentKey)) {
      throw new Error(`providers.environment contains unsupported key ${JSON.stringify(key)}`)
    }
    environment[key as ProviderEnvironmentKey] =
      key === 'AWS_CONFIG_FILE' || key === 'AWS_SHARED_CREDENTIALS_FILE'
        ? requiredPath(raw, `providers.environment.${key}`)
        : requiredText(raw, `providers.environment.${key}`)
  }
  for (const key of PROVIDER_CREDENTIAL_KEYS) {
    delete environment[key]
  }
  return environment
}

function withoutProviderCredentials(document: ConfigDocument): ConfigDocument {
  if (!isRecord(document.providers) || !isRecord(document.providers.environment)) {
    return document
  }
  const environment = { ...document.providers.environment }
  let changed = false
  for (const key of PROVIDER_CREDENTIAL_KEYS) {
    if (key in environment) {
      delete environment[key]
      changed = true
    }
  }
  return changed
    ? {
        ...document,
        providers: {
          ...document.providers,
          environment,
        },
      }
    : document
}

function requiredPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error(`${field} must be a path without NUL characters`)
  }
  if (!value) {
    throw new Error(`${field} must not be empty`)
  }
  return value
}

function requiredText(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    [...value].some((character) => character !== '\n' && isControlCharacter(character))
  ) {
    throw new Error(`${field} must be text without control characters`)
  }
  const normalized = value.trim()
  if (!normalized) {
    throw new Error(`${field} must not be empty`)
  }
  return normalized
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right))
}
