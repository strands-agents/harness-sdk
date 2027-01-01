import { DEFAULT_HARNESS_AGENT_CONFIG } from '@strands-agents/harness'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'smol-toml'

import { applyProviderEnvironmentValues, SETUP_VERSION, CliConfigStore } from '../../src/config/store.js'
import { readProjectArchive } from '../../src/project/archive.js'
import { exportAgentProject } from '../../src/project/export.js'
import { configurationFromStore } from '../../src/agent/configuration.js'
import type { ConfigLayer } from '../../src/config/store.js'

import { temporaryDirectory } from '../fixtures/tempdir.js'

afterEach(() => {
  applyProviderEnvironmentValues({})
  vi.unstubAllEnvs()
})

describe('CliConfigStore', () => {
  it.each([
    ['unavailable-theme', 'green'],
    ['solar', 'scarlet'],
    ['crimson', 'scarlet'],
  ])('loads saved theme %s as %s without losing other settings', async (savedTheme, expectedTheme) => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(
      path,
      stringify({
        settings: {
          frogTheme: savedTheme,
          transcriptSpacing: 'unavailable-spacing',
          toolOutput: 'unavailable-output',
          contextOffloadThreshold: 2_000,
          animations: false,
          telemetry: false,
        },
      })
    )

    const config = await CliConfigStore.load(path)

    expect(config.snapshot().settings).toMatchObject({
      frogTheme: expectedTheme,
      animations: false,
      transcriptSpacing: 'comfortable',
      toolOutput: 'compact',
      contextOffloadThreshold: 'default',
      telemetry: false,
    })
    await config.setSettings({ toolOutput: 'full' })
    expect((await CliConfigStore.load(path)).snapshot().settings).toMatchObject({
      frogTheme: expectedTheme,
      animations: false,
      toolOutput: 'full',
      telemetry: false,
    })
  })

  it('persists permission mode and tool grants while preserving unrelated settings', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(
      path,
      stringify({
        theme: 'custom',
        permissions: { mode: 'default', allow: ['write'], futureSetting: true },
      })
    )
    const config = await CliConfigStore.load(path)

    await Promise.all([config.allowTool('bash'), config.allowTool('edit'), config.allowTool('shell(git *)')])
    await Promise.all([config.denyTool('shell(rm *)'), config.denyTool('web_fetch(*)')])
    await config.removeAllowedTool('write')
    await config.removeDeniedTool('shell(rm *)')
    await config.setPermissionMode('bypassPermissions')

    expect(config.snapshot().permissions).toEqual({
      mode: 'bypassPermissions',
      allow: ['bash', 'edit', 'shell(git *)'],
      deny: ['web_fetch'],
    })
    expect(parse(await readFile(path, 'utf8'))).toEqual({
      theme: 'custom',
      permissions: {
        mode: 'bypassPermissions',
        allow: ['bash', 'edit', 'shell(git *)'],
        deny: ['web_fetch'],
        futureSetting: true,
      },
    })
  })

  it('saves an agent profile without changing CLI preferences, providers, permissions, or its module base', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'cli.toml')
    await writeFile(
      path,
      stringify({
        onboarding: { version: 0 },
        agentProject: join(directory, 'agent.ts'),
        profileBaseDir: directory,
        providers: { enabled: ['bedrock'], environment: { AWS_REGION: 'us-west-2' } },
        permissions: { mode: 'bypassPermissions', allow: ['write'], deny: ['shell'] },
        settings: { frogTheme: 'oak', skillDiscovery: true },
      })
    )
    const config = await CliConfigStore.load(path)
    const before = config.snapshot()
    const profile = { ...before.profile, name: 'Updated', model: 'ollama/local' }

    await config.saveProfile(profile)

    expect(config.snapshot()).toEqual({ ...before, agentProject: undefined, profile })
    const reloaded = await CliConfigStore.load(path)
    expect(reloaded.snapshot()).toEqual(config.snapshot())
    expect(reloaded.configuredProviderEnvironment()).toEqual({ AWS_REGION: 'us-west-2' })
  })

  it.each([
    [{ mode: 'always', allow: [] }, 'permissions.mode must be "default" or "bypassPermissions"'],
    [{ mode: 'default', allow: 'bash' }, 'permissions.allow must be an array of permission rules'],
    [{ mode: 'default', deny: [1] }, 'permissions.deny must be an array of permission rules'],
  ])('rejects malformed permission settings with the config path', async (permissions, message) => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, stringify({ permissions }))

    await expect(CliConfigStore.load(path)).rejects.toThrow(`Invalid CLI config at ${path}: ${message}`)
  })

  it('persists the selected model and effort while preserving the rest of the profile', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    const modelModule = { kind: 'model', module: './model.mjs', export: 'model' }
    await writeFile(
      path,
      stringify({
        theme: 'custom',
        profile: {
          name: 'Custom Strands harness',
          model: 'bedrock/anthropic.claude-old',
          effort: 'medium',
          modelModule,
        },
      })
    )
    const config = await CliConfigStore.load(path)

    await config.setProfileModel('bedrock/anthropic.claude-old', 'low')
    expect((await CliConfigStore.load(path)).snapshot().profile).toMatchObject({ modelModule, effort: 'low' })

    await config.setProfileModel('anthropic/claude-opus-4-8', 'high')

    expect(config.snapshot().profile).toMatchObject({
      name: 'Custom Strands harness',
      model: 'anthropic/claude-opus-4-8',
      modelModule: null,
      effort: 'high',
    })
    expect((await CliConfigStore.load(path)).snapshot().profile).toEqual(config.snapshot().profile)
    expect(parse(await readFile(path, 'utf8'))).toEqual({ theme: 'custom', harness: 'default' })
    expect(JSON.parse(await readFile(config.snapshot().harnessPath!, 'utf8'))).toEqual({
      name: 'Custom Strands harness',
      model: 'anthropic/claude-opus-4-8',
      effort: 'high',
      modelModule: null,
    })
  })

  it('ignores obsolete preference values while preserving valid settings and permission rules', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(
      path,
      stringify({
        permissions: { mode: 'default', allow: ['read'], deny: ['shell'] },
        settings: {
          animations: false,
          showReasoning: 'obsolete',
          mcpDiscovery: 'yes',
          telemetry: false,
          disabledMcpServers: ['disabled-server', 42],
          futureSetting: true,
        },
      })
    )
    const config = await CliConfigStore.load(path)

    expect(config.snapshot()).toMatchObject({
      permissions: { mode: 'default', allow: ['read'], deny: ['shell'] },
      settings: {
        animations: false,
        showReasoning: true,
        mcpDiscovery: false,
        telemetry: false,
        disabledMcpServers: ['disabled-server'],
      },
    })
    await config.setSettings({ toolOutput: 'full' })
    expect((await CliConfigStore.load(path)).snapshot()).toEqual(config.snapshot())
    expect(parse(await readFile(path, 'utf8')).settings).toMatchObject({ futureSetting: true })
  })

  it('persists setup while preserving unrelated settings', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, stringify({ theme: 'custom', profile: { futureSetting: true } }))
    const config = await CliConfigStore.load(path)
    const profile = {
      ...DEFAULT_HARNESS_AGENT_CONFIG,
      name: 'Reviewer',
      instructions: 'Review changes carefully.',
      model: 'openai/gpt-5.6-sol',
      builtinTools: ['read', 'web_search'] as const,
      skills: false,
      memory: false,
    }

    await config.saveSetup({
      providers: ['openai', 'anthropic'],
      profile,
      settings: { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false },
      permissionMode: 'bypassPermissions',
      allowedTools: ['shell', 'edit', 'shell'],
      providerEnvironment: {
        AWS_ACCESS_KEY_ID: 'credential-access-key',
        AWS_SECRET_ACCESS_KEY: 'credential-secret-key',
        AWS_SESSION_TOKEN: 'credential-session-token',
        AWS_BEARER_TOKEN_BEDROCK: 'credential-bedrock-token',
        ANTHROPIC_API_KEY: 'credential-anthropic-key',
        OPENAI_API_KEY: 'credential-openai-key',
        GEMINI_API_KEY: 'credential-gemini-key',
        LITELLM_API_KEY: 'credential-litellm-key',
        LITELLM_BASE_URL: 'http://localhost:4000',
      },
    })

    expect(config.needsSetup()).toBe(false)
    expect(config.snapshot()).toMatchObject({
      onboarding: { version: SETUP_VERSION },
      providers: { enabled: ['openai', 'anthropic'] },
      profile,
      permissions: { mode: 'bypassPermissions', allow: ['edit', 'shell'] },
      settings: { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false },
    })
    expect(parse(await readFile(path, 'utf8'))).toMatchObject({
      theme: 'custom',
      providers: { environment: { LITELLM_BASE_URL: 'http://localhost:4000' } },
    })
    const harness = await readFile(config.snapshot().harnessPath!, 'utf8')
    expect(JSON.parse(harness)).toMatchObject({ futureSetting: true, name: 'Reviewer', model: 'openai/gpt-5.6-sol' })
    expect((await readFile(path, 'utf8')) + harness).not.toContain('credential-')
    expect((await CliConfigStore.load(path)).snapshot().settings).toMatchObject({
      mcpDiscovery: false,
      skillDiscovery: false,
      agentMessaging: false,
      animations: true,
    })
    expect(config.configuredProviderEnvironment()).toEqual({ LITELLM_BASE_URL: 'http://localhost:4000' })
  })

  it('rejects invalid setup input through the promise instead of throwing synchronously', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, '')
    const config = await CliConfigStore.load(path)

    await expect(
      config.saveSetup({
        providers: [],
        profile: DEFAULT_HARNESS_AGENT_CONFIG,
        permissionMode: 'bypassPermissions',
        providerEnvironment: {},
      })
    ).rejects.toThrow('At least one provider must be enabled.')
  })

  it.each(['workspace', ...(process.platform === 'win32' ? [] : [' workspace \u0007 '])])(
    'reloads the imported project root %j and preserves it through manual profile edits and export',
    async (directoryName) => {
      const directory = await temporaryDirectory()
      const projectDirectory = join(directory, directoryName)
      await mkdir(join(projectDirectory, 'skills', 'review'), { recursive: true })
      const skill = '---\nname: review\ndescription: Review\n---\nReview carefully.\n'
      await writeFile(join(projectDirectory, 'skills', 'review', 'SKILL.md'), skill)
      const path = join(directory, 'cli.toml')
      const config = await CliConfigStore.load(path)
      const setup = {
        providers: ['bedrock'] as const,
        profile: { ...DEFAULT_HARNESS_AGENT_CONFIG, skills: ['./skills'] },
        permissionMode: 'default' as const,
        providerEnvironment: {},
      }
      await config.saveSetup({ ...setup, profileBaseDir: projectDirectory })

      const reloaded = await CliConfigStore.load(path)
      expect(reloaded.snapshot().profileBaseDir).toBe(projectDirectory)
      await reloaded.saveSetup({ ...setup, profile: { ...setup.profile, instructions: 'Review carefully.' } })
      await reloaded.setProfileModel('bedrock/updated-model', 'low')

      const edited = await CliConfigStore.load(path)
      expect(edited.snapshot()).toMatchObject({
        profileBaseDir: projectDirectory,
        profile: { instructions: 'Review carefully.', model: 'bedrock/updated-model', effort: 'low' },
      })
      expect(edited.snapshot().profile).not.toHaveProperty('profileBaseDir')
      const { profile, profileBaseDir } = edited.snapshot()
      const exported = await exportAgentProject(
        profile,
        'typescript',
        profile.skills as string[],
        profileBaseDir!,
        join(directory, 'agent.zip')
      )
      const files = readProjectArchive(await readFile(exported!))
      expect(Buffer.from(files.get('agent/skills/review/SKILL.md')!).toString()).toBe(skill)
    }
  )

  it.each([1, '', 'root\0path'])('rejects invalid profile base directory %j', async (profileBaseDir) => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, stringify({ profileBaseDir }))
    await expect(CliConfigStore.load(path)).rejects.toThrow('profileBaseDir')
    await expect(
      CliConfigStore.memory().saveSetup({
        providers: ['bedrock'],
        profile: DEFAULT_HARNESS_AGENT_CONFIG,
        profileBaseDir: profileBaseDir as string,
        permissionMode: 'default',
        providerEnvironment: {},
      })
    ).rejects.toThrow('profileBaseDir')
  })

  it('detects project provider credentials after reload without persisting them', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'cli.toml')
    const config = await CliConfigStore.load(path)
    await config.saveSetup({
      providers: ['openai', 'anthropic'],
      profile: DEFAULT_HARNESS_AGENT_CONFIG,
      profileBaseDir: directory,
      permissionMode: 'default',
      providerEnvironment: {},
    })
    await writeFile(join(directory, '.env'), 'OPENAI_API_KEY=project-key\nANTHROPIC_API_KEY=project-key')
    await writeFile(join(directory, '.env.local'), 'ANTHROPIC_API_KEY=local-key')
    vi.stubEnv('OPENAI_API_KEY', 'process-key')
    vi.stubEnv('ANTHROPIC_API_KEY', undefined)

    const reloaded = await CliConfigStore.load(path)
    reloaded.useEnvironmentFiles([join(directory, '.env'), join(directory, '.env.local')])
    expect(reloaded.providerEnvironment()).toMatchObject({
      OPENAI_API_KEY: { value: 'process-key', source: 'process' },
      ANTHROPIC_API_KEY: { value: 'local-key', source: '.env.local' },
    })
    reloaded.applyProviderEnvironment()

    expect(process.env.OPENAI_API_KEY).toBe('process-key')
    expect(process.env.ANTHROPIC_API_KEY).toBe('local-key')
    expect(await readFile(path, 'utf8')).not.toMatch(/project-key|local-key|process-key/u)
  })

  it('lets direct TOML edits replace values previously saved as null', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(
      path,
      stringify({
        __strands_null_paths: [['profile', 'builtinTools', 'programmatic_tool_caller', 'timeout']],
        profile: { builtinTools: { programmatic_tool_caller: { timeout: 60 } } },
      })
    )

    const config = await CliConfigStore.load(path)
    expect(config.snapshot().profile.builtinTools).toEqual({ programmatic_tool_caller: { timeout: 60 } })
    await config.setSettings({ animations: false })
    expect(parse(await readFile(path, 'utf8'))).not.toHaveProperty('__strands_null_paths')
  })

  it.each(
    [
      'not paths',
      [[]],
      [['profile', 'missing', 'child']],
      [['profile', 'agentConfig', 'values', -1]],
      [['profile', 'agentConfig', 'values', '0']],
      [['__proto__', 'polluted']],
    ].map((paths) => ({ paths }))
  )('rejects invalid TOML null metadata $paths', async ({ paths }) => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, stringify({ __strands_null_paths: paths, profile: { agentConfig: { values: [{}] } } }))
    await expect(CliConfigStore.load(path)).rejects.toThrow(`Invalid CLI config at ${path}`)
    expect({}).not.toHaveProperty('polluted')
  })

  it.each(['{ invalid json', 'null', '[]'])(
    'reports an unreadable JSON config without replacing it: %s',
    async (text) => {
      const directory = await temporaryDirectory()
      const path = join(directory, 'cli.toml')
      const legacyPath = join(directory, 'cli', 'config.json')
      await mkdir(join(directory, 'cli'))
      await writeFile(legacyPath, text)

      await expect(CliConfigStore.load(path)).rejects.toThrow(`Invalid CLI config at ${legacyPath}`)
      expect(await readFile(legacyPath, 'utf8')).toBe(text)
      await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it('removes credentials already stored in the CLI config', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(
      path,
      stringify({
        providers: {
          enabled: ['openai'],
          environment: {
            OPENAI_API_KEY: 'legacy-key',
            AWS_SESSION_TOKEN: 'legacy-token',
            AWS_PROFILE: 'development',
          },
        },
      })
    )

    const config = await CliConfigStore.load(path)

    expect(config.configuredProviderEnvironment()).toEqual({ AWS_PROFILE: 'development' })
    expect(parse(await readFile(path, 'utf8'))).toMatchObject({
      providers: {
        environment: { AWS_PROFILE: 'development' },
      },
    })
    expect(await readFile(path, 'utf8')).not.toMatch(/legacy-(?:key|token)/u)
  })

  it('applies a credential entered for this session without persisting it', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    vi.stubEnv('OPENAI_API_KEY', undefined)
    const config = await CliConfigStore.load(path)

    config.setSessionProviderCredential('OPENAI_API_KEY', 'session-key')
    expect(config.providerEnvironment().OPENAI_API_KEY).toEqual({ value: 'session-key', source: 'session' })
    config.applyProviderEnvironment()

    expect(process.env.OPENAI_API_KEY).toBe('session-key')
    await config.saveSetup({
      providers: ['openai'],
      profile: { ...DEFAULT_HARNESS_AGENT_CONFIG, model: 'openai/gpt-5.6-sol' },
      permissionMode: 'default',
      providerEnvironment: {},
    })
    expect(await readFile(path, 'utf8')).not.toContain('session-key')
  })

  it('refreshes selected env files without overwriting shell values or keeping deleted values', async () => {
    const path = join(await temporaryDirectory(), 'provider.env')
    vi.stubEnv('OPENAI_API_KEY', undefined)
    vi.stubEnv('ANTHROPIC_API_KEY', 'shell-key')
    await writeFile(path, 'OPENAI_API_KEY=first\nANTHROPIC_API_KEY=file-key')
    const config = CliConfigStore.memory()
    config.useEnvironmentFiles([path])
    config.applyProviderEnvironment()
    expect(process.env.OPENAI_API_KEY).toBe('first')
    expect(config.environmentChanged()).toBe(false)
    await writeFile(path, 'OPENAI_API_KEY=second')
    expect(config.environmentChanged()).toBe(true)
    expect(config.providerEnvironment().OPENAI_API_KEY).toEqual({ value: 'second', source: 'env-file' })
    config.applyProviderEnvironment()
    expect(process.env.OPENAI_API_KEY).toBe('second')
    expect(process.env.ANTHROPIC_API_KEY).toBe('shell-key')
    await writeFile(path, '')
    config.applyProviderEnvironment()
    expect(process.env.OPENAI_API_KEY).toBeUndefined()
  })

  it('resolves a provider draft without replacing saved values or session credentials', async () => {
    const path = join(await temporaryDirectory(), 'provider.env')
    vi.stubEnv('AWS_PROFILE', undefined)
    vi.stubEnv('OPENAI_API_KEY', undefined)
    await writeFile(path, 'AWS_PROFILE=fallback\nOPENAI_API_KEY=file-key')
    const config = CliConfigStore.memory({}, {}, { providerEnvironment: { AWS_PROFILE: 'saved' } })
    config.useEnvironmentFiles([path])
    config.setSessionProviderCredential('OPENAI_API_KEY', 'session-key')
    expect(config.providerEnvironment({})).toMatchObject({
      AWS_PROFILE: { value: 'fallback', source: 'env-file' },
      OPENAI_API_KEY: { value: 'session-key', source: 'session' },
    })
    vi.stubEnv('OPENAI_API_KEY', 'shell-key')
    expect(config.providerEnvironment({ AWS_PROFILE: 'draft' })).toMatchObject({
      AWS_PROFILE: { value: 'draft', source: 'config' },
      OPENAI_API_KEY: { value: 'session-key', source: 'session' },
    })
    expect(config.providerEnvironment().AWS_PROFILE?.value).toBe('saved')
  })

  it('persists an explicit AWS profile and restores shell credentials when cleared', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'cli.toml')
    const awsConfig = join(directory, 'config')
    const credentials = join(directory, 'credentials')
    await writeFile(
      awsConfig,
      '[default]\nregion=us-east-2\n[profile shell]\nregion=us-east-1\n[profile selected]\nregion=us-west-2\n'
    )
    await writeFile(credentials, '')
    vi.stubEnv('AWS_CONFIG_FILE', awsConfig)
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentials)
    vi.stubEnv('AWS_PROFILE', 'shell')
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'shell-token')
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'made-up-id')
    vi.stubEnv('AWS_REGION', undefined)
    vi.stubEnv('AWS_DEFAULT_REGION', undefined)
    vi.stubEnv('OPENAI_API_KEY', 'shell-key')
    const config = await CliConfigStore.load(path)
    config.setSessionProviderCredential('OPENAI_API_KEY', 'session-key')
    config.applyProviderEnvironment()
    expect(process.env.AWS_REGION).toBe('us-east-1')
    expect(config.providerEnvironment().AWS_BEARER_TOKEN_BEDROCK?.value).toBe('shell-token')

    const setup = {
      providers: ['bedrock'],
      profile: DEFAULT_HARNESS_AGENT_CONFIG,
      permissionMode: 'default',
      providerEnvironment: { AWS_PROFILE: ' selected ' },
    } as const
    await config.saveSetup(setup)
    expect(config.providerEnvironment()).toMatchObject({
      AWS_PROFILE: { value: 'selected', source: 'config' },
      AWS_REGION: { value: 'us-west-2', source: 'aws-profile' },
      OPENAI_API_KEY: { value: 'session-key', source: 'session' },
    })
    expect(config.providerEnvironment()).not.toHaveProperty('AWS_BEARER_TOKEN_BEDROCK')
    expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe('shell-token')
    config.applyProviderEnvironment()
    expect(process.env.AWS_PROFILE).toBe('selected')
    expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined()
    expect(process.env.AWS_ACCESS_KEY_ID).toBeUndefined()
    expect(process.env.AWS_REGION).toBe('us-west-2')
    expect(process.env.OPENAI_API_KEY).toBe('session-key')
    vi.stubEnv('OPENAI_API_KEY', undefined)
    expect(config.providerEnvironment({})).toMatchObject({
      AWS_PROFILE: { value: 'shell', source: 'process' },
      AWS_REGION: { value: 'us-east-1', source: 'aws-profile' },
      AWS_BEARER_TOKEN_BEDROCK: { value: 'shell-token', source: 'process' },
      OPENAI_API_KEY: { value: 'session-key', source: 'session' },
    })
    expect(config.providerEnvironment().AWS_PROFILE).toEqual({ value: 'selected', source: 'config' })
    vi.stubEnv('OPENAI_API_KEY', 'shell-key')

    applyProviderEnvironmentValues({})
    expect(process.env.AWS_PROFILE).toBe('shell')
    expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe('shell-token')
    const reloaded = await CliConfigStore.load(path)
    expect(reloaded.configuredProviderEnvironment().AWS_PROFILE).toBe('selected')
    expect(reloaded.providerEnvironment()).toMatchObject({
      AWS_PROFILE: { value: 'selected', source: 'config' },
      AWS_REGION: { value: 'us-west-2', source: 'aws-profile' },
    })
    expect(reloaded.providerEnvironment()).not.toHaveProperty('AWS_BEARER_TOKEN_BEDROCK')
    reloaded.applyProviderEnvironment()
    expect(process.env.AWS_PROFILE).toBe('selected')
    expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined()
    for (const profile of ['shell', 'default']) {
      await config.saveSetup({ ...setup, providerEnvironment: { AWS_PROFILE: profile } })
      config.applyProviderEnvironment()
      expect(process.env.AWS_PROFILE).toBe(profile)
      expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined()
    }
    await config.saveSetup({ ...setup, providerEnvironment: {} })
    config.applyProviderEnvironment()
    expect(config.providerEnvironment().AWS_PROFILE).toEqual({ value: 'shell', source: 'process' })
    expect(process.env.AWS_PROFILE).toBe('shell')
    expect(process.env.AWS_REGION).toBe('us-east-1')
    expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe('shell-token')
    expect(process.env.AWS_ACCESS_KEY_ID).toBe('made-up-id')
    expect(await readFile(path, 'utf8')).not.toContain('shell-token')
  })

  it('shouldKeepTheExportedKeysBesideAProfileOfAnEarlierVersionUntilTheUserChoosesIt', async () => {
    const path = join(await temporaryDirectory(), 'cli.toml')
    await writeFile(path, stringify({ providers: { enabled: ['bedrock'], environment: { AWS_PROFILE: 'work' } } }))
    vi.stubEnv('AWS_PROFILE', undefined)
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'made-up-id')
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'shell-token')
    const applied = (config: CliConfigStore): unknown[] => {
      config.applyProviderEnvironment()
      const { AWS_PROFILE, AWS_ACCESS_KEY_ID, AWS_BEARER_TOKEN_BEDROCK } = process.env
      const values = [AWS_PROFILE, AWS_ACCESS_KEY_ID, AWS_BEARER_TOKEN_BEDROCK]
      applyProviderEnvironmentValues({})
      return values
    }
    const config = await CliConfigStore.load(path)
    expect(applied(config)).toEqual(['work', 'made-up-id', undefined])
    expect(config.providerEnvironment().AWS_ACCESS_KEY_ID?.source).toBe('process')

    const before = configurationFromStore(config)
    await config.saveSetup({ ...before, permissionMode: 'bypassPermissions' })
    await config.saveProviderEnvironment({ AWS_PROFILE: 'other' }, { persist: false })
    await config.saveSetup(before)
    expect(applied(await CliConfigStore.load(path))).toEqual(['work', 'made-up-id', undefined])

    await config.saveProviderEnvironment({ AWS_PROFILE: 'work' }, { awsProfileChosen: true })
    expect(applied(config)).toEqual(['work', undefined, undefined])
    expect(applied(await CliConfigStore.load(path))).toEqual(['work', undefined, undefined])
  })

  it('loads arbitrary literal variable names without inheriting object properties', async () => {
    const directory = await temporaryDirectory()
    const path = join(directory, 'custom.env')
    for (const key of ['constructor', '__proto__']) vi.stubEnv(key, undefined)
    await writeFile(path, 'constructor=ctor-value\n__proto__=proto-value')
    const config = CliConfigStore.memory()
    config.useEnvironmentFiles([path])
    config.applyProviderEnvironment()
    expect(process.env.constructor).toBe('ctor-value')
    expect(process.env.__proto__).toBe('proto-value')
    await writeFile(path, '')
    config.applyProviderEnvironment()
    expect(Object.hasOwn(process.env, 'constructor')).toBe(false)
    expect(Object.hasOwn(process.env, '__proto__')).toBe(false)
    expect(() => config.useEnvironmentFiles([join(directory, 'missing')])).toThrow('Cannot load environment file')
  })
})

const SOURCE = '/workspace/strands-dev/.config'

const layer = (saved?: unknown): ConfigLayer & { writes: Record<string, unknown>[] } => {
  const writes: Record<string, unknown>[] = []
  return {
    source: SOURCE,
    writes,
    read: async () => saved,
    write: async (sections) => {
      writes.push(sections)
    },
  }
}

const devStore = async (toml = '[settings]\nfrogTheme = "green"\n') => {
  const path = join(await temporaryDirectory(), 'cli.toml')
  await writeFile(path, toml)
  return { path, toml, config: await CliConfigStore.load(path, { persist: false }) }
}

describe('CliConfigStore layer', () => {
  it('shouldApplyTheSavedSettingsPermissionsAndProviderEnvironmentWhenTheLayerIsAttached', async () => {
    const { config } = await devStore()

    await config.useLayer(
      layer({
        settings: { frogTheme: 'merlin', toolOutput: 'full' },
        permissions: { mode: 'bypassPermissions', allow: ['shell'], deny: [] },
        providers: { environment: { AWS_PROFILE: 'work' } },
      })
    )

    const snapshot = config.snapshot()
    expect(snapshot.settings).toMatchObject({ frogTheme: 'merlin', toolOutput: 'full' })
    expect(snapshot.permissions).toEqual({ mode: 'bypassPermissions', allow: ['shell'], deny: [] })
    expect(config.configuredProviderEnvironment()).toEqual({ AWS_PROFILE: 'work' })
  })

  it('shouldSavePermissionChangesInTheLayer', async () => {
    const { config } = await devStore()
    const target = layer()
    await config.useLayer(target)

    await config.setPermissionMode('bypassPermissions')
    await config.allowTool('shell')

    expect(target.writes.at(-1)).toEqual({ permissions: { mode: 'bypassPermissions', allow: ['shell'], deny: [] } })
  })

  it('shouldKeepProviderCredentialsOutOfTheLayer', async () => {
    const { config } = await devStore()
    const target = layer()
    await config.useLayer(target)

    await config.saveSetup({
      ...configurationFromStore(config),
      providerEnvironment: { AWS_PROFILE: 'work', ANTHROPIC_API_KEY: 'secret-key' },
    })

    expect(target.writes.at(-1)).toEqual({ providers: { environment: { AWS_PROFILE: 'work' } } })
    expect(JSON.stringify(target.writes)).not.toContain('secret-key')
  })

  describe('settings that the saved CLI config holds', () => {
    it('shouldTakeThemWithoutALayerToo', async () => {
      const { path, toml, config } = await devStore()

      await config.adoptSavedSettings({ frogTheme: 'spectre' })

      expect(config.snapshot().settings.frogTheme).toBe('spectre')
      expect(await readFile(path, 'utf8')).toBe(toml)
    })
  })

  describe('with autoOptimize saved before it was split in two', () => {
    it('shouldSaveItUnderTheNewNameOnceAnotherSettingChanges', async () => {
      const { config } = await devStore()
      const target = layer({ settings: { autoOptimize: true } })
      await config.useLayer(target)

      await config.setSettings({ autoOptimize: 20 })

      expect(target.writes.at(-1)).toEqual({ settings: { autoAcceptOptimizationResults: true, autoOptimize: 20 } })
    })
  })

  it('shouldRejectALayerThatIsNotValid', async () => {
    const { config } = await devStore()

    await expect(config.useLayer(layer({ settings: 'merlin' }))).rejects.toThrow(SOURCE)
    expect(config.snapshot().settings.frogTheme).toBe('green')
  })
})
