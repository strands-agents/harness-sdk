import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { strToU8, zipSync } from 'fflate'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/arguments.js'
import { strandsUserPath } from '../../src/paths.js'
import { CliConfigStore } from '../../src/config/store.js'
import { bindExistingAgent, createDevWorkspace } from '../../src/dev/create.js'
import { DevFailure, WorkspaceFolderInUse } from '../../src/dev/errors.js'
import type { FolderSuggestion, HarnessChoice } from '../../src/dev/picker.js'
import {
  baseHarnessSelection,
  discoverLocalHarnesses,
  openWorkspaceConfiguration,
  prepareDevRun,
} from '../../src/dev/prepare.js'
import * as search from '../../src/dev/search.js'
import type { DiscoveredHarness } from '../../src/dev/search.js'
import * as picker from '../../src/dev/picker.js'
import { bindWorkspace, type DevWorkspaceConfig, type WorkspaceBinding } from '../../src/dev/workspace.js'
import * as installer from '../../src/project/archive.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const legacyWorkspace = async (root: string, overrides: Partial<DevWorkspaceConfig> = {}): Promise<void> => {
  const config = {
    version: 1,
    name: 'Local',
    language: 'typescript',
    entrypoint: 'agent.ts',
    origin: { kind: 'discovered' },
  }
  await mkdir(join(root, '.strands'), { recursive: true })
  await writeFile(join(root, '.strands/config.json'), JSON.stringify({ ...config, ...overrides }))
}

const bind = async (folder: string, root: string, origin: WorkspaceBinding['origin'], name = 'Saved CLI') => {
  await mkdir(folder, { recursive: true })
  await bindWorkspace(folder, {
    version: 1,
    name,
    agent: { path: root, entrypoint: 'agent.ts', language: 'typescript' },
    origin,
  })
}

const terminalScreen = () => ({ signal: new AbortController().signal, show: vi.fn() })

/** Runs `strands dev` without a terminal. */
const dev = (...flags: string[]): ReturnType<typeof prepareDevRun> =>
  prepareDevRun(parseArgs(['dev', ...flags]), { deferPreparation: true })

/** Runs `strands dev` in a terminal, where the harness picker can open. */
const devInTerminal = (...flags: string[]): ReturnType<typeof prepareDevRun> =>
  prepareDevRun(parseArgs(['dev', ...flags]), { screen: terminalScreen(), deferPreparation: true })

const fixture = async (parent?: string): Promise<string> => {
  const root = parent ? join(parent, 'project') : await temporaryDirectory()
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  await writeFile(
    join(root, 'agent.ts'),
    "import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness({ name: 'Local' })\n"
  )
  return root
}

const config = (): CliConfigStore => CliConfigStore.memory({}, {}, { profile: { name: 'Saved CLI', skills: false } })

beforeEach(async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(await temporaryDirectory())
  const home = await temporaryDirectory()
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  vi.spyOn(CliConfigStore, 'load').mockResolvedValue(config())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('prepareDevRun', () => {
  it('shouldUpgradeTheLegacyBaseSelectionWithoutChangingItsSource', async () => {
    const launch = process.cwd()
    const root = join(launch, 'strands-dev/base-cli')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(join(root, 'src/agent.ts'), 'export const agent = {}')
    await writeFile(join(root, '.strands-entrypoint'), './src/agent.ts\n')
    await legacyWorkspace(root, { name: 'Legacy base', entrypoint: 'src/agent.ts', origin: { kind: 'cli' } })
    vi.spyOn(picker, 'chooseHarness').mockImplementation(async (_options, screen, open) =>
      open({ kind: 'cli' }, screen.signal, join(launch, 'strands-dev'))
    )
    const screen = terminalScreen()

    const prepared = await prepareDevRun(parseArgs(['dev', 'init']), { screen })

    expect(prepared?.workspace.root).toBe(root)
    expect(prepared?.workspace.directory).toBe(join(launch, 'strands-dev'))
    expect(JSON.parse(await readFile(join(launch, 'strands-dev/.config'), 'utf8')).agent.path).toBe('base-cli')
    expect(await readFile(join(root, 'src/agent.ts'), 'utf8')).toBe('export const agent = {}')
    expect(await readdir(join(launch, 'strands-dev/tmp'))).toEqual([])
  })

  it('shouldWriteTheBaseCliViewFromCliTomlWhenTheWorkspaceOpens', async () => {
    vi.mocked(CliConfigStore.load).mockRestore()
    const path = strandsUserPath('cli.toml')
    const profile = (instructions: string): string =>
      `[profile]\nname = "Base"\ninstructions = "${instructions}"\nskills = false\nsession = false\nmemory = false\n`
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, profile('Answer briefly.'))
    const created = await createDevWorkspace({
      cwd: process.cwd(),
      destination: strandsUserPath('strands-dev'),
      kind: 'cli',
      snapshot: (await CliConfigStore.load(path, { persist: false })).snapshot(),
    })
    await writeFile(path, profile('Answer in full sentences.'))

    const prepared = await dev('--workspace', dirname(path))

    expect(prepared?.workspace.entrypoint).toBe(created.entrypoint)
    expect(await readFile(created.entrypoint, 'utf8')).toContain("instructions: 'Answer in full sentences.'")
  })

  it('shouldLeaveTheManifestUnchangedWhenAgentOverridesOneLaunch', async () => {
    const root = await fixture()
    await writeFile(join(root, 'other.ts'), 'export const agent = null')
    await legacyWorkspace(root)
    const before = await readFile(join(root, '.strands/config.json'), 'utf8')

    const prepared = await prepareDevRun(parseArgs(['dev', '--agent', join(root, 'other.ts')]))

    expect(prepared?.args.agent).toBe(join(root, 'other.ts'))
    expect(await readFile(join(root, '.strands/config.json'), 'utf8')).toBe(before)
  })

  it('shouldKeepTheBindingWhenAgentRunsAnotherEntrypointOfTheBoundProject', async () => {
    const root = await fixture()
    await writeFile(join(root, 'other.ts'), 'export const agent = null')
    const folder = join(root, 'strands-dev')
    await bindExistingAgent(folder, join(root, 'agent.ts'))
    const before = await readFile(join(folder, '.config'), 'utf8')

    const prepared = await dev('--agent', join(root, 'other.ts'))

    expect(prepared?.args.agent).toBe(join(root, 'other.ts'))
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(before)
  })

  it('shouldRequireSelectionWhenNoTerminalOrWorkspaceExists', async () => {
    const cwd = await temporaryDirectory()
    vi.spyOn(process, 'cwd').mockReturnValue(cwd)

    await expect(prepareDevRun(parseArgs(['dev']))).rejects.toThrow('Run strands dev init')
  })

  it('shouldNameTheMissingFlagsWhenInitRunsWithoutATerminal', async () => {
    const failure: unknown = await prepareDevRun(parseArgs(['dev', 'init'])).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DevFailure)
    expect(String(failure)).toContain('Next: Pass --agent <path> for an existing agent, or --create <language>')
    expect(String(failure)).not.toContain('Run strands dev init')
  })

  it('shouldShowTheBaseCliBeforeDiscoveredHarnessesWhenThePickerOpens', async () => {
    const cwd = await temporaryDirectory()
    const root = await fixture()
    vi.spyOn(process, 'cwd').mockReturnValue(cwd)
    const harness = { name: 'Found', entrypoint: join(root, 'agent.ts'), root, language: 'typescript' as const }
    vi.spyOn(search, 'discoverHarnesses').mockResolvedValue({
      harnesses: [{ ...harness, preparationStatus: 'Needs setup' }],
      warnings: ['Workspace config version must be 1.'],
    })
    const reported: DiscoveredHarness[] = []
    vi.spyOn(picker, 'chooseHarness').mockImplementation(async (options, _screen, open) => {
      await options.search?.((found) => reported.push(found), _screen.signal)
      return open({ kind: 'discovered', harness }, _screen.signal)
    })
    const screen = terminalScreen()

    const prepared = await prepareDevRun(parseArgs(['dev', '--search-root', '../other']), { screen })

    expect(picker.chooseHarness).toHaveBeenCalledWith(
      {
        cli: { name: 'Saved CLI', path: 'in-memory' },
        harnesses: [],
        search: expect.any(Function),
        folderFor: expect.any(Function),
        newProject: join(cwd, 'strands-workspace'),
        modelNotice: expect.any(Function),
      },
      screen,
      expect.any(Function)
    )
    expect(reported).toEqual([{ ...harness, preparationStatus: 'Needs setup' }])
    expect(prepared?.workspace.root).toBe(root)
    expect(prepared?.workspace.directory).toBe(join(root, 'strands-dev'))
    expect(JSON.stringify(vi.mocked(picker.chooseHarness).mock.calls ?? [])).not.toContain(
      'Workspace config version must be 1.'
    )
    expect(search.discoverHarnesses).toHaveBeenCalledWith(
      [cwd, join(cwd, '../other')],
      expect.objectContaining({ found: expect.any(Function) })
    )
  })
})

describe('default workspace placement', () => {
  const pickerOptions = async (
    harnesses: DiscoveredHarness[],
    flags: string[] = []
  ): Promise<Parameters<typeof picker.chooseHarness>[0]> => {
    vi.spyOn(search, 'discoverHarnesses').mockResolvedValue({ harnesses, warnings: [] })
    vi.spyOn(picker, 'chooseHarness').mockResolvedValue(undefined)
    await devInTerminal(...flags)
    const options = vi.mocked(picker.chooseHarness).mock.calls[0]![0]
    await options.search?.(() => {}, new AbortController().signal)
    return options
  }
  const found = (root: string): DiscoveredHarness => ({
    name: 'Found',
    entrypoint: join(root, 'agent.ts'),
    root,
    language: 'typescript',
  })
  const createChoice: HarnessChoice = { kind: 'create', language: 'typescript', name: 'fresh' }

  it('shouldSuggestAStrandsDevFolderNextToEachFoundHarnessWhenThePickerOpens', async () => {
    const plain = await fixture()
    const taken = await fixture()
    await bindExistingAgent(join(taken, 'strands-dev'), join(await fixture(), 'agent.ts'))
    const bound = await fixture()
    const workspace = await bindExistingAgent(join(bound, 'strands-dev'), join(bound, 'agent.ts'))
    const moved = await fixture()
    const elsewhere = await bindExistingAgent(join(process.cwd(), 'elsewhere'), join(moved, 'agent.ts'))

    const options = await pickerOptions([
      found(plain),
      found(taken),
      { ...found(bound), workspace },
      { ...found(moved), workspace: elsewhere },
    ])

    const folder = (root: string): FolderSuggestion | undefined =>
      options.folderFor?.({ kind: 'discovered', harness: found(root) })
    expect(folder(plain)).toEqual({ path: join(plain, 'strands-dev'), detected: false })
    expect(folder(taken)).toEqual({
      path: join(taken, 'strands-dev'),
      detected: false,
      occupiedBy: expect.stringContaining('agent.ts'),
    })
    expect(folder(bound)).toEqual({ path: join(bound, 'strands-dev'), detected: true })
    expect(folder(moved)).toEqual({ path: join(moved, 'strands-dev'), detected: false })
    expect(options.folderFor?.(createChoice)).toBeUndefined()
  })

  it('shouldAskBeforeReplacingStrandsWorkspaceWhenItHoldsAnotherNewHarness', async () => {
    const launch = process.cwd()
    const other: HarnessChoice = { kind: 'create', language: 'typescript', name: 'other' }
    vi.spyOn(picker, 'chooseHarness')
      .mockImplementationOnce(async (_options, screen, open) => open(createChoice, screen.signal))
      .mockImplementationOnce(async (_options, screen, open) => open(other, screen.signal))
      .mockImplementationOnce(async (_options, screen, open) => open(other, screen.signal, undefined, true))

    await devInTerminal()
    await expect(devInTerminal()).rejects.toThrow('Workspace folder is in use.')
    const replaced = await devInTerminal()
    await replaced!.keep()

    expect(replaced?.workspace.root).toBe(join(launch, 'strands-workspace'))
    expect(replaced?.workspace.config.name).toBe('other')
    expect(await readdir(launch)).toEqual(['strands-workspace'])
  })

  it('shouldSuggestTheFolderOfTheHarnessFileWhenDiscoveryFindsIt', async () => {
    const launch = process.cwd()
    const harness = 'from strands_harness import create_harness\n\nagent = create_harness(name="Desk")\n'
    const typescript =
      "import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness({ name: 'Desk' })\n"
    await mkdir(join(launch, 'arielnab'))
    await writeFile(join(launch, 'arielnab/agent.py'), harness)
    await mkdir(join(launch, 'repo/src'), { recursive: true })
    await writeFile(join(launch, 'repo/pyproject.toml'), '[project]\nname = "repo"\n')
    await writeFile(join(launch, 'repo/src/agent.py'), harness)
    await mkdir(join(launch, 'web/src'), { recursive: true })
    await writeFile(join(launch, 'web/package.json'), '{"type":"module"}')
    await writeFile(join(launch, 'web/src/agent.ts'), typescript)
    await mkdir(join(launch, 'exported/agent'), { recursive: true })
    await writeFile(join(launch, 'exported/agent/agent.py'), harness)
    vi.spyOn(picker, 'chooseHarness').mockResolvedValue(undefined)

    await devInTerminal()

    const options = vi.mocked(picker.chooseHarness).mock.calls[0]![0]
    const harnesses = (await options.search?.(() => {}, new AbortController().signal))?.harnesses ?? []
    const folders = Object.fromEntries(
      harnesses.map((harness) => [harness.entrypoint, options.folderFor?.({ kind: 'discovered', harness })?.path])
    )
    expect(folders).toEqual({
      [join(launch, 'arielnab/agent.py')]: join(launch, 'arielnab/strands-dev'),
      [join(launch, 'exported/agent/agent.py')]: join(launch, 'exported/agent/strands-dev'),
      [join(launch, 'repo/src/agent.py')]: join(launch, 'repo/src/strands-dev'),
      [join(launch, 'web/src/agent.ts')]: join(launch, 'web/src/strands-dev'),
    })
  })

  it('shouldRefuseTheFolderOfAnotherAgentWhenAgentIsGivenWithoutAWorkspace', async () => {
    const root = await fixture()
    await bindExistingAgent(join(root, 'strands-dev'), join(await fixture(), 'agent.ts'))
    const before = await readFile(join(root, 'strands-dev/.config'), 'utf8')

    await expect(dev('init', '--agent', join(root, 'agent.ts'))).rejects.toThrow(
      /Workspace folder is in use[\s\S]+--workspace <path>/u
    )
    expect(await readFile(join(root, 'strands-dev/.config'), 'utf8')).toBe(before)
    expect(await readdir(root)).not.toContain('strands-dev-2')
  })

  it('shouldPutTheWorkspaceNextToTheArchiveWhenAgentIsAZip', async () => {
    const folder = await temporaryDirectory()
    const archive = join(folder, 'agent.zip')
    await writeFile(
      archive,
      zipSync({
        'package.json': strToU8('{"type":"module"}'),
        'agent.ts': strToU8("import { createHarness } from '@strands-agents/harness'\nexport const agent = {}\n"),
      })
    )

    const prepared = await dev('init', '--agent', archive)

    expect(prepared?.workspace.directory).toBe(join(folder, 'strands-dev'))
  })

  it('shouldBindALegacyStrandsDevRootInPlaceWhenItIsReopened', async () => {
    const launch = process.cwd()
    const root = join(launch, 'strands-dev')
    await mkdir(root)
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(join(root, 'agent.ts'), 'export const agent = {}')
    await legacyWorkspace(root, { name: 'Legacy' })

    const prepared = await dev('init')

    expect(prepared?.workspace.directory).toBe(root)
    await expect(readdir(join(root, 'strands-dev'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['typescript', 'python'])(
    'shouldCreateTheProjectInTheLaunchFolderAndReopenItWhenTheSame%sHarnessIsCreatedAgain',
    async (language) => {
      const launch = process.cwd()

      const prepared = await dev('init', '--create', language)
      const again = await dev('init', '--create', language)

      expect(prepared?.workspace.root).toBe(join(launch, 'strands-workspace'))
      expect(prepared?.workspace.directory).toBe(join(launch, 'strands-workspace', 'strands-dev'))
      expect(prepared?.workspace.config.language).toBe(language)
      expect(again?.workspace.root).toBe(prepared?.workspace.root)
      expect(await readdir(launch)).toEqual(['strands-workspace'])
    }
  )
})

describe('workspace folder selection', () => {
  const selectInFolder = async (
    choice: (root: string) => HarnessChoice,
    folder: string,
    root?: string,
    replace?: boolean
  ) => {
    const harnessRoot = root ?? (await fixture())
    vi.spyOn(picker, 'chooseHarness').mockImplementation(async (_options, screen, open) =>
      open(choice(harnessRoot), screen.signal, folder, replace)
    )
    return devInTerminal()
  }
  const discovered = (root: string): HarnessChoice => ({
    kind: 'discovered',
    harness: { name: 'Local', entrypoint: join(root, 'agent.ts'), root, language: 'typescript' },
  })

  it('shouldCreateANewHarnessInPlaceWhenTheChosenFolderIsAnEmptyStrandsDevFolder', async () => {
    const folder = join(process.cwd(), 'strands-dev')
    await mkdir(folder)

    const prepared = await selectInFolder(() => ({ kind: 'create', language: 'typescript', name: 'fresh' }), folder)

    expect(prepared?.workspace.directory).toBe(folder)
  })

  it('shouldReuseTheFolderWhenItAlreadyHoldsTheSelectedAgent', async () => {
    const root = await fixture()
    const folder = join(process.cwd(), 'existing')
    await bindExistingAgent(folder, join(root, 'agent.ts'))
    const before = await readFile(join(folder, '.config'), 'utf8')

    const prepared = await selectInFolder(discovered, folder, root)

    expect(prepared?.workspace.directory).toBe(folder)
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(before)
  })

  const backups = async (folder: string): Promise<string[]> =>
    (await readdir(dirname(folder))).filter((name) => name.startsWith(`.${basename(folder)}-`))

  it.each<[string, (root: string) => HarnessChoice, string]>([
    ['a local project', discovered, 'discovered'],
    ['the Base CLI', () => ({ kind: 'cli' }), 'cli'],
    ['a new harness', () => ({ kind: 'create', language: 'python', name: 'fresh' }), 'created'],
  ])('shouldReplaceTheFolderAndKeepABackupUntilSetupSucceedsWhenTheChoiceIs%s', async (_case, choice, kind) => {
    const folder = join(process.cwd(), 'taken')
    await bindExistingAgent(folder, join(await fixture(), 'agent.ts'))

    const prepared = await selectInFolder(choice, folder, undefined, true)

    expect(prepared?.workspace.directory).toBe(folder)
    expect(JSON.parse(await readFile(join(folder, '.config'), 'utf8')).origin.kind).toBe(kind)
    expect(await backups(folder)).toHaveLength(1)
    await prepared!.keep()
    expect(await backups(folder)).toEqual([])
  })

  it('shouldListenForExitOnlyWhileAReplacedFolderCanBeRestored', async () => {
    const folder = join(process.cwd(), 'taken')
    await bindExistingAgent(folder, join(await fixture(), 'agent.ts'))
    const before = await readFile(join(folder, '.config'), 'utf8')
    const listeners = process.listenerCount('exit')

    const prepared = await selectInFolder(discovered, folder, undefined, true)
    expect(process.listenerCount('exit')).toBe(listeners + 1)
    const restore = process.listeners('exit').at(-1) as () => void
    restore()

    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(before)
    expect(await backups(folder)).toEqual([])
    await prepared!.discard()
    expect(process.listenerCount('exit')).toBe(listeners)
  })

  it.each<[string, 'cli' | 'created', HarnessChoice]>([
    ['the Base CLI', 'cli', { kind: 'cli' }],
    ['the same new harness', 'created', { kind: 'create', language: 'typescript', name: 'fresh' }],
  ])('shouldReuseTheFolderWhenItHoldsAWorkspaceFor%s', async (_case, kind, choice) => {
    const root = await fixture()
    const folder = join(process.cwd(), 'existing')
    await bind(folder, root, { kind }, 'fresh')
    const before = await readFile(join(folder, '.config'), 'utf8')

    const prepared = await selectInFolder(() => choice, folder)

    expect(prepared?.workspace.directory).toBe(folder)
    expect(prepared?.workspace.root).toBe(root)
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(before)
  })

  it('shouldExpandTheHomeFolderInTheChosenPath', async () => {
    const prepared = await selectInFolder(discovered, '~/dev-workspace')

    expect(prepared?.workspace.directory).toBe(join(homedir(), 'dev-workspace', 'strands-dev'))
  })

  it('shouldReportABrokenBindingInTheChosenFolderWithoutReplacingIt', async () => {
    const folder = join(process.cwd(), 'broken')
    await mkdir(folder)
    await writeFile(join(folder, '.config'), '{')

    await expect(selectInFolder(discovered, folder)).rejects.toThrow('Invalid JSON in workspace binding')
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe('{')
  })

  it.each<[string, () => Promise<unknown>, Record<string, unknown>]>([
    ['its own workspace', () => dev('init', '--create', 'cli'), { detected: true }],
    [
      'the workspace of another agent',
      async () => bindExistingAgent(strandsUserPath('strands-dev'), join(await fixture(), 'agent.ts')),
      { detected: false, occupiedBy: expect.stringContaining('agent.ts') },
    ],
    [
      'a Base CLI workspace made from another agent',
      async () => {
        const other = await fixture()
        await bind(
          strandsUserPath('strands-dev'),
          other,
          { kind: 'cli', source: join(other, 'agent.ts') },
          'Strands harness'
        )
      },
      { detected: false, occupiedBy: expect.stringContaining('Strands harness') },
    ],
  ])('shouldReportWhetherTheBaseCliFolderHolds%s', async (_case, arrange, expected) => {
    await arrange()
    vi.spyOn(picker, 'chooseHarness').mockResolvedValue(undefined)

    await devInTerminal()

    expect(vi.mocked(picker.chooseHarness).mock.calls[0]?.[0].folderFor?.({ kind: 'cli' })).toEqual({
      path: strandsUserPath('strands-dev'),
      ...expected,
    })
  })

  it.each([
    ['is a strands-dev folder with other files', 'The folder already contains files.'],
    ['is a file', 'The path is a file, not a folder.'],
  ])('shouldRefuseAPathThat%s', async (kind, message) => {
    const folder = join(process.cwd(), kind === 'is a file' ? 'used' : 'strands-dev')
    if (kind === 'is a file') await writeFile(folder, 'notes')
    else {
      await mkdir(folder)
      await writeFile(join(folder, 'notes.txt'), 'notes')
    }

    await expect(selectInFolder(discovered, folder)).rejects.toThrow(message)
    await expect(readFile(join(folder, '.config'))).rejects.toMatchObject({
      code: expect.stringMatching(/ENOENT|ENOTDIR/),
    })
  })
})

describe('new harness model', () => {
  it('shouldTellTheCreateFormWhichLanguageCannotLoadTheSavedModelModule', async () => {
    const store = CliConfigStore.memory(
      {},
      {},
      {
        profile: {
          name: 'Saved CLI',
          skills: false,
          model: 'bedrock/us.example.model',
          modelModule: { kind: 'model', module: './models/custom.mjs', files: ['./models/custom.mjs'] },
        },
      }
    )
    vi.spyOn(CliConfigStore, 'load').mockResolvedValue(store)
    vi.spyOn(picker, 'chooseHarness').mockResolvedValue(undefined)

    await devInTerminal()

    const options = vi.mocked(picker.chooseHarness).mock.calls[0]![0]
    expect(options.modelNotice?.('python')).toBe(
      'Python cannot load the model module custom.mjs. The new harness uses bedrock/us.example.model.'
    )
    expect(options.modelNotice?.('typescript')).toBeUndefined()
  })
})

describe('selection after the user goes back', () => {
  const failedHarness = async (): Promise<DiscoveredHarness> => {
    const root = await fixture()
    return { name: 'Failed', entrypoint: join(root, 'agent.ts'), root, language: 'typescript' }
  }
  interface Reselection {
    first: HarnessChoice
    second?: HarnessChoice
    flags?: string[]
    folder?: string
  }
  const selectTwice = async (
    store: CliConfigStore,
    failed: DiscoveredHarness,
    { first, second, flags = [], folder }: Reselection
  ) => {
    const savedConfig = store.snapshot()
    vi.spyOn(search, 'discoverHarnesses').mockResolvedValue({ harnesses: [failed], warnings: [] })
    vi.spyOn(picker, 'chooseHarness')
      .mockImplementationOnce(async (_options, screen, open) => open(first, screen.signal, folder))
      .mockImplementationOnce(async (_options, screen, open) => (second ? open(second, screen.signal) : undefined))
    const args = parseArgs(['dev', ...flags])
    const options = { config: store, savedConfig, screen: terminalScreen(), deferPreparation: true }
    const rejected = (await prepareDevRun(args, options))!
    const prepared = await prepareDevRun(args, { ...options, rejected })
    const picked = vi.mocked(picker.chooseHarness).mock.calls[1]![0]
    const listed = (await picked.search?.(() => {}, new AbortController().signal))?.harnesses ?? []
    return { rejected, prepared, picked, listed: listed.map(({ entrypoint }) => entrypoint) }
  }

  it.each<[string, (failed: DiscoveredHarness) => HarnessChoice, string[]]>([
    ['TheFailedHarness', (harness) => ({ kind: 'discovered', harness }), []],
    [
      'TheFailedHarnessInTheWorkspaceFolder',
      (harness) => ({ kind: 'discovered', harness }),
      ['init', '--workspace', 'chosen'],
    ],
    ['ANewHarness', () => ({ kind: 'create', language: 'typescript', name: 'fresh' }), []],
  ])('shouldOfferTheSavedBaseCliAndListEveryHarnessAfter%s', async (_case, first, flags) => {
    const failed = await failedHarness()

    const { picked, listed } = await selectTwice(config(), failed, { first: first(failed), flags })

    expect(picked.cli).toEqual({ name: 'Saved CLI', path: 'in-memory' })
    expect(listed).toEqual([failed.entrypoint])
  })

  it('shouldKeepAFolderThatTheRejectedRunMadeWhenItGotOtherFiles', async () => {
    const store = config()
    vi.spyOn(picker, 'chooseHarness')
      .mockImplementationOnce(async (_options, screen, open) => open({ kind: 'cli' }, screen.signal))
      .mockResolvedValueOnce(undefined)
    const options = { config: store, savedConfig: store.snapshot(), screen: terminalScreen(), deferPreparation: true }
    const rejected = (await prepareDevRun(parseArgs(['dev']), options))!
    await writeFile(strandsUserPath('cli.toml'), '[profile]\n')

    await prepareDevRun(parseArgs(['dev']), { ...options, rejected })

    expect(rejected.workspace.directory).toBe(strandsUserPath('strands-dev'))
    expect(await readdir(strandsUserPath())).toEqual(['cli.toml'])
  })

  it('shouldWarnInThePickerWhenTheRejectedFoldersCannotBeDeleted', async () => {
    const failed = await failedHarness()
    const store = config()
    vi.spyOn(picker, 'chooseHarness')
      .mockImplementationOnce(async (_options, screen, open) =>
        open({ kind: 'discovered', harness: failed }, screen.signal)
      )
      .mockResolvedValueOnce(undefined)
    const options = { config: store, savedConfig: store.snapshot(), screen: terminalScreen(), deferPreparation: true }
    const rejected = (await prepareDevRun(parseArgs(['dev']), options))!

    await prepareDevRun(parseArgs(['dev']), {
      ...options,
      rejected: { ...rejected, discard: vi.fn().mockRejectedValue(new Error('EBUSY: resource busy')) },
    })

    expect(vi.mocked(picker.chooseHarness).mock.calls[1]![0].warning).toBe(
      'Could not delete the folders of the failed setup: EBUSY: resource busy'
    )
  })
})

describe('workspace with a missing agent', () => {
  const missingAgentWorkspace = async (): Promise<{ root: string; folder: string; binding: string }> => {
    const root = await fixture()
    const folder = join(root, 'strands-dev')
    await bindExistingAgent(folder, join(root, 'agent.ts'))
    await rename(join(root, 'agent.ts'), join(root, 'main.ts'))
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    return { root, folder, binding: await readFile(join(folder, '.config'), 'utf8') }
  }

  it.each<[string, string[], boolean]>([
    ['DevInATerminal', ['dev'], true],
    ['DevInitWithoutATerminal', ['dev', 'init'], false],
    ['TheAgentFlag', ['dev', '--agent', 'main.ts'], false],
    ['DevInitWithTheAgentFlag', ['dev', 'init', '--agent', 'main.ts'], true],
  ])('shouldStopAndNameTheRebindCommandWhenTheRunIs%s', async (_case, argv, inTerminal) => {
    const { folder, binding } = await missingAgentWorkspace()
    const choose = vi.spyOn(picker, 'chooseHarness')

    const failure: unknown = await prepareDevRun(parseArgs(argv), {
      ...(inTerminal ? { screen: terminalScreen() } : {}),
      deferPreparation: true,
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DevFailure)
    expect(String(failure)).toContain('run strands dev init in a terminal and select another agent')
    expect(String(failure)).not.toContain('strands dev --agent')
    expect(choose).not.toHaveBeenCalled()
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(binding)
  })

  it('shouldOfferTheBaseCliFolderForReplacementWhenItsAgentIsMissing', async () => {
    const project = await fixture()
    const folder = strandsUserPath('strands-dev')
    await bind(folder, project, { kind: 'cli' })
    const binding = await readFile(join(folder, '.config'), 'utf8')
    await rm(project, { recursive: true, force: true })
    vi.spyOn(picker, 'chooseHarness').mockImplementation(async (_options, screen, open) => {
      await expect(open({ kind: 'cli' }, screen.signal)).rejects.toBeInstanceOf(WorkspaceFolderInUse)
      return undefined
    })

    await devInTerminal()

    const options = vi.mocked(picker.chooseHarness).mock.calls[0]![0]
    expect(options.cli).toEqual({ name: 'Saved CLI', path: 'in-memory' })
    expect(options.folderFor?.({ kind: 'cli' })).toEqual({
      path: folder,
      detected: false,
      occupiedBy: `a missing agent (${project})`,
    })
    expect(await readFile(join(folder, '.config'), 'utf8')).toBe(binding)
  })

  it('shouldReplaceTheWorkspaceOnlyAfterConfirmationWhenInitOpensThePicker', async () => {
    const { root, folder, binding } = await missingAgentWorkspace()
    const holder = `a missing agent (${join(root, 'agent.ts')})`
    const main = { name: 'Main', entrypoint: join(root, 'main.ts'), root, language: 'typescript' as const }
    const choice = { kind: 'discovered', harness: main } as const
    vi.spyOn(search, 'discoverHarnesses').mockResolvedValue({ harnesses: [main], warnings: [] })
    vi.spyOn(picker, 'chooseHarness').mockImplementation(async (options, screen, open) => {
      await options.search?.(() => {}, screen.signal)
      await expect(open(choice, screen.signal, root)).rejects.toBeInstanceOf(WorkspaceFolderInUse)
      expect(await readFile(join(folder, '.config'), 'utf8')).toBe(binding)
      return open(choice, screen.signal, root, true)
    })

    const prepared = await devInTerminal('init')
    await prepared!.keep()

    const options = vi.mocked(picker.chooseHarness).mock.calls[0]![0]
    expect(options.warning).toBe(`${folder} holds the workspace of ${holder}. Select an agent to replace it.`)
    expect(options.folderFor?.(choice)).toEqual({ path: folder, detected: false, occupiedBy: holder })
    expect(prepared?.workspace.entrypoint).toBe(join(root, 'main.ts'))
    expect(JSON.parse(await readFile(join(folder, '.config'), 'utf8')).agent.entrypoint).toBe('main.ts')
  })
})

describe('workspace configuration from Settings', () => {
  it('shouldOpenTheConfigOfTheActiveWorkspaceWhenEditIsChosen', async () => {
    const launch = await temporaryDirectory()
    const directory = join(launch, 'strands-dev')
    await mkdir(directory)
    await bindExistingAgent(directory, join(await fixture(launch), 'agent.ts'))
    const openProject = vi.fn(async () => undefined)

    await openWorkspaceConfiguration(parseArgs(['dev', '--workspace', directory]), { ...terminalScreen(), openProject })

    expect(openProject).toHaveBeenCalledExactlyOnceWith({ root: directory, entrypoint: join(directory, '.config') })
  })

  it('shouldRefuseToEditWhenNoDevWorkspaceIsActive', async () => {
    await expect(openWorkspaceConfiguration(parseArgs(['dev']), terminalScreen())).rejects.toThrow(
      'No dev workspace is active.'
    )
  })
})

describe('base harness selection', () => {
  const project = async (root: string) => {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(join(root, 'agent.ts'), 'export const agent = {}')
    return { root, entrypoint: join(root, 'agent.ts'), language: 'typescript' as const, name: 'Same name' }
  }

  it('shouldExcludeTheDefaultSourceAndReopenedCopyWhenTheyAreDiscoveredAgain', async () => {
    const root = await temporaryDirectory()
    const original = await project(join(root, 'original'))
    const copy = await project(strandsUserPath('strands-dev'))
    await mkdir(join(copy.root, '.strands'))
    await writeFile(
      join(copy.root, '.strands/config.json'),
      JSON.stringify({
        version: 1,
        name: 'CLI copy',
        language: 'typescript',
        entrypoint: 'agent.ts',
        origin: { kind: 'cli' },
      })
    )
    const snapshot = CliConfigStore.memory().snapshot()
    snapshot.agentProject = original.root

    const base = await baseHarnessSelection(snapshot, root)

    expect(base.source).toBe(original.entrypoint)
    expect(base.name).toBe('CLI copy')
    expect(base.workspace).toBe(strandsUserPath('strands-dev'))
    expect(base.excludedEntrypoints).toEqual([original.entrypoint, copy.entrypoint])
  })
})

describe('local harness search', () => {
  const harnessProject = async (root: string): Promise<string> => {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(
      join(root, 'agent.ts'),
      "import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness({ name: 'Agent' })\n"
    )
    return join(root, 'agent.ts')
  }

  it('shouldReportOnlyKeptHarnessesWithTheirSetupStatusAsTheyAreFound', async () => {
    const launch = await temporaryDirectory()
    const kept = await harnessProject(join(launch, 'kept'))
    const excluded = await harnessProject(join(launch, 'excluded'))
    const reported: string[] = []

    const result = await discoverLocalHarnesses(launch, [], [excluded], {
      found: ({ entrypoint, preparationStatus }) => {
        reported.push(`${entrypoint} ${preparationStatus}`)
      },
    })

    expect(reported).toEqual([`${kept} Needs setup`])
    expect(result.harnesses.map(({ entrypoint }) => entrypoint)).toEqual([kept])
  })
})
