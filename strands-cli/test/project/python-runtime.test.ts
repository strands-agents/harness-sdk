import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  preparePythonRuntime,
  pythonInstallEnvironment,
  type PythonRuntimeCommand,
} from '../../src/project/python-runtime.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const runtimePath = (root: string): string =>
  join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const missing = (): Error => Object.assign(new Error('Missing Python module'), { code: 42 })
const createEnvironment = async (root: string): Promise<string> => {
  const python = runtimePath(root)
  await mkdir(dirname(python), { recursive: true })
  await writeFile(python, 'fixture interpreter')
  return python
}

const stoppedProcessId = async (): Promise<number> => {
  const child = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => child.once('exit', resolve))
  return child.pid!
}

const commands = (run: ReturnType<typeof vi.fn<(request: PythonRuntimeCommand) => Promise<void>>>): string[][] =>
  run.mock.calls.map(([request]) => request.args)

const stateEntries = async (root: string): Promise<string[]> => readdir(join(root, '.strands', 'state'))

describe('dev Python runtime preparation', () => {
  it('shouldRejectGlobalInterpreterPathsBeforeAnyPackageInstall', async () => {
    const root = await temporaryDirectory()
    await createEnvironment(root)
    const run = vi.fn(async ({ args }: PythonRuntimeCommand): Promise<void> => {
      if (args[1]?.includes('strands_harness')) throw missing()
      if (args.includes('-I') && args.includes('-c'))
        throw Object.assign(new Error('prefix outside project'), { code: 44 })
    })

    await expect(preparePythonRuntime(root, { run })).rejects.toThrow('installation paths must stay inside')

    expect(commands(run).some((args) => args.includes('install') || args.includes('ensurepip'))).toBe(false)
    expect(await stateEntries(root)).toEqual(['.gitignore'])
  })

  it.each(['requirements.txt', 'pyproject.toml', 'none'])(
    'shouldInstallTheMissingRuntimeAndDeclaredDependenciesWhenManifestIs%s',
    async (manifest) => {
      const root = await temporaryDirectory()
      const original = 'project dependency fixture'
      if (manifest !== 'none') await writeFile(join(root, manifest), original)
      let installed = false
      const run = vi.fn(async ({ args }: PythonRuntimeCommand): Promise<void> => {
        if (args.includes('venv')) await createEnvironment(root)
        if (args.includes('install')) installed = true
        if (args[0] === '-c' && args[1]?.includes('strands_harness') && !installed) throw missing()
      })

      const python = await preparePythonRuntime(root, { run, interpreter: '/python/3.12' })

      expect(run.mock.calls[0]?.[0].command).toBe('/python/3.12')
      expect(commands(run)).toContainEqual(['-I', '-m', 'venv', '.venv'])
      const installation = run.mock.calls.find(([request]) => request.args.includes('install'))![0]
      expect(installation.command).toBe(python)
      expect(installation.args).toEqual([
        '-I',
        '-m',
        'pip',
        'install',
        '--disable-pip-version-check',
        ...(manifest === 'requirements.txt' ? ['-r', manifest] : manifest === 'pyproject.toml' ? ['.'] : []),
        expect.stringMatching(/^strands-harness~=\d+\.\d+\.0$/),
      ])
      expect(installation.args).not.toContain('--user')
      if (manifest !== 'none') expect(await readFile(join(root, manifest), 'utf8')).toBe(original)
      expect(await stateEntries(root)).toEqual(['.gitignore'])
    }
  )

  it('shouldBootstrapPipWhenAnExistingProjectEnvironmentHasNoPip', async () => {
    const root = await temporaryDirectory()
    const python = await createEnvironment(root)
    let installed = false
    const run = vi.fn(async ({ command, args }: PythonRuntimeCommand): Promise<void> => {
      expect(command).toBe(python)
      if (args.includes('install')) installed = true
      if (
        args[0] === '-c' &&
        (args[1]?.includes('find_spec("pip")') || (args[1]?.includes('strands_harness') && !installed))
      )
        throw missing()
    })

    await preparePythonRuntime(root, { run })

    expect(commands(run)).toContainEqual(['-I', '-m', 'ensurepip'])
    expect(commands(run)).not.toContainEqual(['-I', '-m', 'venv', '.venv'])
  })

  it('shouldRefuseToInstallIntoALinkedEnvironmentWhenTheRuntimeIsMissing', async () => {
    const root = await temporaryDirectory()
    const other = await temporaryDirectory()
    await createEnvironment(other)
    await symlink(join(other, '.venv'), join(root, '.venv'), 'junction')
    const run = vi.fn(async (_request: PythonRuntimeCommand): Promise<void> => {
      throw missing()
    })

    await expect(preparePythonRuntime(root, { run })).rejects.toThrow('Cannot install into a linked')

    expect(run).toHaveBeenCalledOnce()
    expect(await readdir(other)).toEqual(['.venv'])
  })

  it('shouldNotInstallWhenTheExistingHarnessImportFailsForAnotherReason', async () => {
    const root = await temporaryDirectory()
    await createEnvironment(root)
    const run = vi.fn(async (_request: PythonRuntimeCommand): Promise<void> => {
      throw Object.assign(new Error('ImportError: broken runtime'), { code: 1 })
    })

    await expect(preparePythonRuntime(root, { run })).rejects.toThrow('ImportError: broken runtime')

    expect(run).toHaveBeenCalledOnce()
    expect(await readdir(root)).toEqual(['.venv'])
  })

  it.each([
    [
      'AStoppedProcess',
      async (lock: string) => {
        await mkdir(lock, { recursive: true })
        await writeFile(join(lock, `${await stoppedProcessId()}-${randomUUID()}`), '')
      },
    ],
    ['AnOlderStrandsVersion', (lock: string) => mkdir(lock, { recursive: true })],
  ])('shouldTakeOverThePythonSetupLockWhenItWasLeftBy%s', async (_case, leave) => {
    const root = await temporaryDirectory()
    const python = await createEnvironment(root)
    await leave(join(root, '.strands', 'state', 'python-runtime.lock'))
    const run = vi.fn(async (_request: PythonRuntimeCommand): Promise<void> => undefined)

    expect(await preparePythonRuntime(root, { run, validateEnvironment: true })).toBe(python)

    expect(await stateEntries(root)).toEqual(['.gitignore'])
  })

  it.each([
    ['AFolder', '.'],
    ['AMissingTarget', 'missing'],
  ])('shouldRefuseAPythonSetupLockThatLinksTo%s', async (_case, target) => {
    const root = await temporaryDirectory()
    await createEnvironment(root)
    const outside = await temporaryDirectory()
    await writeFile(join(outside, 'id_ed25519'), 'key')
    const lock = join(root, '.strands', 'state', 'python-runtime.lock')
    await mkdir(dirname(lock), { recursive: true })
    await symlink(join(outside, target), lock, 'dir')
    const run = vi.fn(async (_request: PythonRuntimeCommand): Promise<void> => undefined)

    await expect(preparePythonRuntime(root, { run, validateEnvironment: true })).rejects.toThrow(
      `Lock folder must not be a symbolic link: ${lock}`
    )

    expect(await readdir(outside)).toEqual(['id_ed25519'])
  })
})

describe('dev Python runtime pip index settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    [
      'the install section comes last',
      ["global.index-url='https://global.example/simple'", "install.index-url='https://install.example/simple'"],
    ],
    [
      'the install section comes first',
      ["install.index-url='https://install.example/simple'", "global.index-url='https://global.example/simple'"],
    ],
  ])('shouldUseTheInstallSectionOverTheGlobalSectionWhen %s', (_case, lines) => {
    const result = pythonInstallEnvironment({}, lines.join('\n'))

    expect(result.PIP_INDEX_URL).toBe('https://install.example/simple')
  })

  it.each([
    ['single-quoted', "'https://packages.example/simple'", 'https://packages.example/simple'],
    [
      'double-quoted around a quote',
      `"https://user:it's@packages.example/simple"`,
      "https://user:it's@packages.example/simple",
    ],
    ['an escaped quote', `'https://packages.example/it\\'s "here"'`, `https://packages.example/it's "here"`],
    ['escaped backslashes', "'C:\\\\wheels\\\\cache'", 'C:\\wheels\\cache'],
    [
      'escaped control characters',
      "'https://a.example/simple\\nhttps://b.example/simple\\t\\x0b\\u2028'",
      'https://a.example/simple\nhttps://b.example/simple\t\x0b\u2028',
    ],
  ])('shouldReadTheValueAsPythonWroteItWhenTheValueIs %s', (_case, literal, value) => {
    const result = pythonInstallEnvironment({}, `global.find-links=${literal}`)

    expect(result.PIP_FIND_LINKS).toBe(value)
  })

  it('shouldPassTheIndexSettingsOfThePipConfigurationWhenItInstallsTheRuntime', async () => {
    vi.stubEnv('PIP_INDEX_URL', undefined)
    const root = await temporaryDirectory()
    await createEnvironment(root)
    let installed = false
    const run = vi.fn(async ({ args }: PythonRuntimeCommand): Promise<string | void> => {
      if (args.join(' ') === '-m pip config list') return "global.index-url='https://packages.example/simple'\n"
      if (args.includes('install')) installed = true
      if (args[0] === '-c' && args[1]?.includes('strands_harness') && !installed) throw missing()
    })

    const python = await preparePythonRuntime(root, { run })

    const listing = run.mock.calls.find(([request]) => request.args.includes('config'))?.[0]
    const installation = run.mock.calls.find(([request]) => request.args.includes('install'))?.[0]
    expect(listing).toMatchObject({ command: python, args: ['-m', 'pip', 'config', 'list'] })
    expect(installation?.env?.PIP_INDEX_URL).toBe('https://packages.example/simple')
  })
})
