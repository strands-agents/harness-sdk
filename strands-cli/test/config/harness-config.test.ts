import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import * as filesystem from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { parse } from 'smol-toml'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { configurationFromStore } from '../../src/agent/configuration.js'
import { CliConfigStore, savedHarnessPath } from '../../src/config/store.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

vi.mock('node:fs/promises', { spy: true })

const PROFILE = `[profile]
name = "Release Helper"
description = ""
instructions = """
Draft release notes from merged PRs.
Never push tags."""
model = "bedrock/us.anthropic.claude-opus-4-8"
effort = "high"
builtinTools = [ "read", "web_fetch" ]
caching = true
contextManager = "auto"
skills = [ "./skills", "~/shared/skills" ]
memory = false
notes = "kept by hand"

[profile.mcpServers.github]
command = "github-mcp"
args = [ "--read-only" ]

[profile.mcpServers.github.env]
GITHUB_TOKEN = "\${env:GITHUB_TOKEN}"

[profile.agentConfig]
maxParallelTools = 2
backgroundTasks = true
`

const CLI_TOML = `# my notes about this file
profileBaseDir = "/work/agents/release"
__strands_null_paths = [ [ "profile", "modelModule" ], [ "profile", "sandbox" ] ]

[onboarding]
version = 1

[providers]
enabled = [ "bedrock", "openai" ]

[providers.environment]
AWS_PROFILE = "release"
AWS_REGION = "us-west-2"

${PROFILE}
[permissions]
mode = "default"
allow = [ "shell(git *)" ]
deny = [ "shell(rm *)" ]

[settings]
frogTheme = "spectre"
futureSetting = true
`

afterEach(() => {
  vi.restoreAllMocks()
})

const home = async (toml?: string) => {
  const root = await temporaryDirectory()
  const path = join(root, 'cli.toml')
  if (toml !== undefined) await writeFile(path, toml)
  const harness = (name = 'default'): string => join(root, 'harnesses', name, 'harness.json')
  return {
    root,
    path,
    harness,
    backup: (name = 'default'): string => `${path}.${name}.bak`,
    definition: async (name?: string): Promise<Record<string, unknown>> =>
      JSON.parse(await readFile(harness(name), 'utf8')) as Record<string, unknown>,
    cli: async (): Promise<Record<string, unknown>> => parse(await readFile(path, 'utf8')),
  }
}

const files = async (root: string): Promise<Record<string, string>> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
  return Object.fromEntries(
    await Promise.all(paths.sort().map(async (path) => [path, await readFile(path, 'utf8')] as const))
  )
}

const withoutPlace = (config: CliConfigStore): Record<string, unknown> => ({
  ...config.snapshot(),
  harnessPath: undefined,
})

describe('moving the profile out of cli.toml', () => {
  it('shouldCopyTheProfileToItsOwnHarnessAndKeepTheOriginalFileAsABackup', async () => {
    const { root, path, definition, cli, backup } = await home(CLI_TOML)
    const before = await CliConfigStore.load(path, { persist: false })
    expect(before.snapshot().harnessPath).toBeUndefined()

    const config = await CliConfigStore.load(path)

    expect(withoutPlace(config)).toEqual(withoutPlace(before))
    expect(await readFile(backup(), 'utf8')).toBe(CLI_TOML)
    expect(await definition()).toEqual({
      name: 'Release Helper',
      description: '',
      instructions: 'Draft release notes from merged PRs.\nNever push tags.',
      model: 'bedrock/us.anthropic.claude-opus-4-8',
      modelModule: null,
      sandbox: null,
      effort: 'high',
      builtinTools: ['read', 'web_fetch'],
      caching: true,
      contextManager: 'auto',
      skills: ['./skills', '~/shared/skills'],
      memory: false,
      notes: 'kept by hand',
      mcpServers: {
        github: { command: 'github-mcp', args: ['--read-only'], env: { GITHUB_TOKEN: '${env:GITHUB_TOKEN}' } },
      },
      agentConfig: { maxParallelTools: 2, backgroundTasks: true },
      baseDir: '/work/agents/release',
    })
    expect(await cli()).toEqual({
      harness: 'default',
      onboarding: { version: 1 },
      providers: {
        enabled: ['bedrock', 'openai'],
        environment: { AWS_PROFILE: 'release', AWS_REGION: 'us-west-2' },
      },
      permissions: { mode: 'default', allow: ['shell(git *)'], deny: ['shell(rm *)'] },
      settings: { frogTheme: 'spectre', futureSetting: true },
    })

    const saved = await files(root)
    expect((await CliConfigStore.load(path)).snapshot()).toEqual(config.snapshot())
    expect(await files(root)).toEqual(saved)
  })

  it.each([
    ['agents', 'agents'],
    ['~/agents', join(homedir(), 'agents')],
  ])('shouldMoveTheBaseFolder %s as %s and load it again', async (written, moved) => {
    const { path, definition } = await home(CLI_TOML.replace('/work/agents/release', written))
    await CliConfigStore.load(path)

    expect((await definition()).baseDir).toBe(moved)
    expect((await CliConfigStore.load(path)).snapshot().profileBaseDir).toBe(moved)
  })

  it.skipIf(process.platform === 'win32')('shouldKeepEveryFileReadableOnlyByTheUser', async () => {
    const { root, path, harness } = await home(CLI_TOML)
    await chmod(path, 0o644)
    const config = await CliConfigStore.load(path)
    await config.setProfileModel('openai/gpt-5', 'low')

    for (const file of Object.keys(await files(root)))
      expect([file, (await stat(file)).mode & 0o777]).toEqual([file, 0o600])
    expect((await stat(dirname(harness()))).mode & 0o777).toBe(0o700)
  })

  it('shouldLoseNothingWhenItStopsAtAnyStepAndFinishOnTheNextRun', async () => {
    const expected = await home(CLI_TOML)
    const finished = (await CliConfigStore.load(expected.path)).snapshot()
    const names = (root: string, saved: Record<string, string>): Record<string, string> =>
      Object.fromEntries(Object.entries(saved).map(([path, text]) => [path.slice(root.length), text]))
    const wanted = names(expected.root, await files(expected.root))

    let step = 0
    for (let stopped = true; stopped; step++) {
      const { root, path } = await home(CLI_TOML)
      let calls = 0
      const stop = (): void => {
        if (calls++ >= step) throw new Error('killed')
      }
      const real = await vi.importActual<typeof filesystem>('node:fs/promises')
      const spies = (['mkdir', 'writeFile', 'rename'] as const).map((name) =>
        vi.spyOn(filesystem, name).mockImplementation((async (...args: never[]) => {
          // The lock is a folder beside cli.toml, and it does not hold user data.
          if (!args.some((argument) => String(argument).includes('.lock'))) stop()
          return (real[name] as (...values: never[]) => Promise<unknown>)(...args)
        }) as never)
      )
      stopped = await CliConfigStore.load(path).then(
        () => false,
        (error: Error) => error.message === 'killed'
      )
      spies.forEach((spy) => spy.mockRestore())

      const seen = (await CliConfigStore.load(path, { persist: false })).snapshot()
      expect(seen.profile, `step ${step}`).toEqual(finished.profile)
      expect(seen.profileBaseDir).toBe('/work/agents/release')
      await CliConfigStore.load(path)
      expect(names(root, await files(root)), `step ${step}`).toEqual(wanted)
    }
    expect(step).toBeGreaterThan(8)
  })

  it('shouldKeepLaterEditsWhenAnOlderCliWritesTheOldFileBack', async () => {
    const { path, harness } = await home(CLI_TOML)
    await (await CliConfigStore.load(path)).setProfileModel('openai/gpt-5', 'low')
    const edited = await readFile(harness(), 'utf8')
    await writeFile(path, CLI_TOML.replace('spectre', 'oak'))

    const readOnly = await CliConfigStore.load(path, { persist: false })
    const config = await CliConfigStore.load(path)

    for (const { profile, settings } of [readOnly.snapshot(), config.snapshot()]) {
      expect([profile.model, settings.frogTheme]).toEqual(['openai/gpt-5', 'oak'])
    }
    expect(await readFile(harness(), 'utf8')).toBe(edited)
    expect(await savedHarnessPath(path)).toBe(harness())
  })

  it('shouldKeepBothProfilesWhenAnOlderCliSavesADifferentOne', async () => {
    const { path, harness, backup, definition } = await home(CLI_TOML)
    const running = await CliConfigStore.load(path)
    const first = await definition()
    const newer = CLI_TOML.replace('Release Helper', 'Triage Helper')
    await writeFile(path, newer)

    await running.setProfileModel('openai/gpt-5', 'low')

    const config = await CliConfigStore.load(path)
    expect(config.snapshot()).toMatchObject({
      harnessPath: harness('default-2'),
      profile: { name: 'Triage Helper', model: 'bedrock/us.anthropic.claude-opus-4-8' },
    })
    expect(await definition()).toEqual({ ...first, model: 'openai/gpt-5', effort: 'low' })
    expect([await readFile(backup(), 'utf8'), await readFile(backup('default-2'), 'utf8')]).toEqual([CLI_TOML, newer])
  })

  it('shouldIgnoreAndKeepAProfileThatAnOlderCliAddsBesideTheHarness', async () => {
    const { path, cli } = await home(CLI_TOML)
    await CliConfigStore.load(path)
    await writeFile(path, `${await readFile(path, 'utf8')}\n[profile]\nmodel = "ollama/old"\neffort = "low"\n`)

    const config = await CliConfigStore.load(path)
    await config.setSettings({ frogTheme: 'oak' })
    await config.setProfileModel('openai/gpt-5', 'high')

    expect((await CliConfigStore.load(path)).snapshot().profile).toMatchObject({
      name: 'Release Helper',
      model: 'openai/gpt-5',
    })
    expect(await cli()).toMatchObject({ harness: 'default', profile: { model: 'ollama/old', effort: 'low' } })
  })

  it('shouldKeepAHarnessThatAlreadyHasTheNameAndMoveTheProfileBesideIt', async () => {
    const { path, harness, definition } = await home(CLI_TOML)
    await mkdir(dirname(harness()), { recursive: true })
    await writeFile(harness(), '{"name": "Mine"}')

    await CliConfigStore.load(path)

    expect(await definition()).toEqual({ name: 'Mine' })
    expect(await definition('default-2')).toMatchObject({ name: 'Release Helper', notes: 'kept by hand' })
  })

  it('shouldNotCopyProviderCredentialsAnywhere', async () => {
    const { root, path, backup } = await home(
      CLI_TOML.replace('AWS_REGION =', 'OPENAI_API_KEY = "sk-secret"\nAWS_REGION =')
    )

    await CliConfigStore.load(path)

    expect(Object.values(await files(root)).join('')).not.toContain('sk-secret')
    expect(parse(await readFile(backup(), 'utf8'))).toMatchObject({
      profile: { name: 'Release Helper', notes: 'kept by hand' },
      providers: { environment: { AWS_PROFILE: 'release' } },
    })
  })

  it('shouldMoveTheProfileOfAJsonConfigAndKeepTheJsonFile', async () => {
    const { root, path, definition, cli } = await home()
    await mkdir(join(root, 'cli'))
    const json = JSON.stringify({ profile: { name: 'Legacy', modelModule: null }, settings: { animations: false } })
    await writeFile(join(root, 'cli', 'config.json'), json)

    await CliConfigStore.load(path)

    expect(await definition()).toEqual({ name: 'Legacy', modelModule: null })
    expect(await cli()).toEqual({ harness: 'default', settings: { animations: false } })
    expect(await readFile(join(root, 'cli', 'config.json'), 'utf8')).toBe(json)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'shouldUseTheProfileWhereItIsWhenTheHomeCannotBeWritten',
    async () => {
      const { root, path } = await home(CLI_TOML)
      await chmod(root, 0o500)
      try {
        const config = await CliConfigStore.load(path)

        expect(config.snapshot().profile.name).toBe('Release Helper')
        expect(await files(root)).toEqual({ [path]: CLI_TOML })
        await expect(config.setProfileModel('openai/gpt-5', 'low')).rejects.toMatchObject({ code: 'EACCES' })
        expect(config.snapshot().profile.model).toBe('bedrock/us.anthropic.claude-opus-4-8')
      } finally {
        await chmod(root, 0o700)
      }
      await CliConfigStore.load(path)
      expect(await savedHarnessPath(path)).toBeDefined()
    }
  )

  it('shouldMoveTheProfileOnceAndKeepEveryChangeWhenManyRunTogether', async () => {
    const { root, path, harness, backup } = await home(CLI_TOML)

    const loaded = await Promise.all(Array.from({ length: 8 }, () => CliConfigStore.load(path)))

    expect(new Set(loaded.map((config) => config.snapshot().harnessPath))).toEqual(new Set([harness()]))
    expect(Object.keys(await files(root))).toEqual([path, backup(), harness()].sort())

    const rules = loaded.map((_, index) => `shell(tool-${index})`)
    await Promise.all(loaded.map((config, index) => config.denyTool(rules[index]!)))
    expect((await CliConfigStore.load(path)).snapshot().permissions.deny).toEqual(expect.arrayContaining(rules))
  })
})

describe('a saved harness', () => {
  const saved = async () => {
    const place = await home(CLI_TOML)
    return { ...place, config: await CliConfigStore.load(place.path) }
  }

  it('shouldSaveAChoiceThatThisProcessAlreadyHadWhenAnotherProcessSavedADifferentOne', async () => {
    const { path, config } = await saved()
    const agentProject = '/project/agent.ts'
    const { model, effort } = config.snapshot().profile
    await config.setProfileContextWindowLimit(100_000)
    const change = async (): Promise<void> => {
      const other = await CliConfigStore.load(path)
      await other.setPermissionMode('bypassPermissions')
      await other.setProfileModel('openai/gpt-5', 'low')
      await other.setSettings({ frogTheme: 'oak' })
      await other.setProfileContextWindowLimit(50_000)
      await other.useAgentProject(agentProject)
    }
    const onDisk = async (): Promise<unknown[]> => {
      const { profile, permissions, settings, ...rest } = (await CliConfigStore.load(path)).snapshot()
      return [permissions.mode, profile.model, profile.effort, settings.frogTheme, rest.agentProject]
    }
    await change()

    await config.setPermissionMode('default')
    expect(await onDisk()).toEqual(['default', 'openai/gpt-5', 'low', 'oak', agentProject])
    await config.setProfileModel(model, effort)
    await config.setSettings({ frogTheme: 'spectre' })
    await config.setProfileContextWindowLimit(100_000)
    expect(await onDisk()).toEqual(['default', model, effort, 'spectre', agentProject])
    expect((await CliConfigStore.load(path)).snapshot().profile.agentConfig?.contextWindowLimit).toBe(100_000)
    await config.saveProfile(config.snapshot().profile)
    expect(await onDisk()).toEqual(['default', model, effort, 'spectre', undefined])

    await change()
    await config.saveSetup(configurationFromStore(config))
    expect(await onDisk()).toEqual(['default', model, effort, 'oak', undefined])
  })

  it('shouldKeepTheRulesServersAndProviderValuesThatTwoProcessesAdd', async () => {
    const { path } = await home()
    const first = await CliConfigStore.load(path)
    await first.saveSetup({ ...configurationFromStore(first), providerEnvironment: { AWS_REGION: 'us-west-2' } })
    const other = await CliConfigStore.load(path)
    const withServer = (config: CliConfigStore, name: string) => ({
      ...config.snapshot().profile,
      mcpServers: { [name]: { command: name } },
    })

    await other.denyTool('shell(rm *)')
    await other.allowTool('edit')
    await first.allowTool('shell(git *)')
    await other.saveProfile(withServer(other, 'docs'))
    await first.saveProfile(withServer(first, 'github'))
    await other.saveSetup({
      ...configurationFromStore(other),
      providerEnvironment: { AWS_REGION: 'us-west-2', AWS_PROFILE: 'release' },
    })
    await first.saveSetup(configurationFromStore(first))

    const config = await CliConfigStore.load(path)
    expect(config.snapshot().permissions).toEqual({
      mode: 'default',
      allow: ['edit', 'shell(git *)'],
      deny: ['shell(rm *)'],
    })
    expect(config.snapshot().profile.mcpServers).toEqual({ docs: { command: 'docs' }, github: { command: 'github' } })
    expect(config.configuredProviderEnvironment()).toEqual({ AWS_REGION: 'us-west-2', AWS_PROFILE: 'release' })
  })

  it('shouldKeepADenyRuleAddedByHandBeforeAnyPermissionWasSaved', async () => {
    const { path } = await home('[settings]\nanimations = false\n')
    const config = await CliConfigStore.load(path)
    await writeFile(path, '[permissions]\nmode = "bypassPermissions"\ndeny = ["shell"]\n')

    await config.saveSetup({ ...configurationFromStore(config), permissionMode: 'bypassPermissions' })
    await config.allowTool('edit')

    expect((await CliConfigStore.load(path)).snapshot().permissions).toEqual({
      mode: 'bypassPermissions',
      allow: ['edit'],
      deny: ['shell'],
    })
  })

  it('shouldNotLoseASetupThatAnotherProcessFinishedFirst', async () => {
    const { path } = await home()
    const [setup, idle] = [await CliConfigStore.load(path), await CliConfigStore.load(path)]
    await setup.saveSetup({ ...configurationFromStore(setup), profile: { ...setup.snapshot().profile, name: 'Mine' } })

    await idle.setSettings({ animations: false })
    await idle.saveProfile({ ...idle.snapshot().profile, instructions: 'Be brief.' })

    const { profile, onboarding, settings } = (await CliConfigStore.load(path)).snapshot()
    expect([profile.name, profile.instructions, onboarding.version]).toEqual(['Mine', 'Be brief.', 1])
    expect(settings.animations).toBe(false)
  })

  it('shouldStayTheOneThatARunningCliSavesToWhenCliTomlSelectsAnother', async () => {
    const { root, path, config, harness, definition } = await saved()
    await mkdir(join(root, 'harnesses', 'other'))
    await writeFile(harness('other'), '{"name": "Other"}')
    await writeFile(path, (await readFile(path, 'utf8')).replace('"default"', '"other"'))

    await config.setProfileModel('openai/gpt-5', 'low')

    expect(await definition()).toMatchObject({ model: 'openai/gpt-5' })
    expect(await definition('other')).toEqual({ name: 'Other' })
    expect((await CliConfigStore.load(path)).snapshot().profile.name).toBe('Other')
  })

  it.each([
    ['{"name": "Rel', 'Invalid harness at'],
    ['{"baseDir": ""}', 'baseDir must be a path'],
  ])('shouldNotReplaceTheUnreadableHarness %s', async (text, message) => {
    const { config, path, harness } = await saved()
    await writeFile(harness(), text)

    await expect(CliConfigStore.load(path)).rejects.toThrow(message)
    await expect(config.setProfileModel('openai/gpt-5', 'low')).rejects.toThrow(harness())

    expect(await readFile(harness(), 'utf8')).toBe(text)
  })
})
