import { existsSync } from 'node:fs'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { STRANDS_EVALS_VERSION } from '../../../../src/dev/evals/package.js'
import {
  installedEvalsSkill,
  prepareEvalsOptimizerEnvironment,
  evalsVenvPython,
  type EvalsCommandRequest,
} from '../../../../src/dev/evals/runs/environment.js'
import { writeFileAt } from '../../../fixtures/optimizer-run.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

interface Layout {
  projectRoot: string
  workspaceDirectory: string
  projectPaths: string[]
}

interface FakePython {
  version?: string
  pipConfig?: string
}

const DAY_MS = 24 * 60 * 60 * 1000
const MARKER_FILE = 'evals.json'

const writeExecutable = async (path: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'fixture interpreter')
}

const layout = async (): Promise<Layout> => {
  const projectRoot = await temporaryDirectory()
  await writeExecutable(evalsVenvPython(join(projectRoot, '.venv')))
  return {
    projectRoot,
    workspaceDirectory: join(projectRoot, 'strands-dev'),
    projectPaths: [join(projectRoot, '.venv/lib/python3.12/site-packages')],
  }
}

const pythonTag = (version: string): string => `cpython-${version.split('.').slice(0, 2).join('')}-linux-x86_64`

const sharedFolder = (version = '3.12.4', release: string = STRANDS_EVALS_VERSION): string =>
  join(homedir(), '.strands', 'evals', `${release}-${pythonTag(version)}`)

const sitePackagesOf = (venv: string): string => join(venv, 'lib', 'site-packages')

const usedDaysAgo = async (folder: string, days: number): Promise<void> => {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, MARKER_FILE), '{}')
  const used = new Date(Date.now() - days * DAY_MS)
  await utimes(join(folder, MARKER_FILE), used, used)
}

const fakeRunner = ({ projectPaths }: Layout, { version = '3.12.4', pipConfig = '' }: FakePython = {}) =>
  vi.fn(async ({ command, args }: EvalsCommandRequest): Promise<string> => {
    if (args[1]?.includes('platform.python_version'))
      return JSON.stringify({ version, tag: pythonTag(version), paths: projectPaths })
    if (args[0] === '-m' && args[1] === 'venv') {
      await writeExecutable(evalsVenvPython(args[3]!))
      await mkdir(sitePackagesOf(args[3]!), { recursive: true })
      return ''
    }
    if (args[1]?.includes('site.getsitepackages()[0]')) return `${sitePackagesOf(dirname(dirname(command)))}\n`
    if (args.join(' ') === '-m pip config list') return pipConfig
    return ''
  })

describe('optimizer environment', () => {
  beforeEach(async () => {
    const home = await temporaryDirectory()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    { language: 'python' as const, hint: 'Recreate the project .venv with a newer Python.' },
    { language: 'typescript' as const, hint: 'Set PYTHON to a newer interpreter.' },
  ])('shouldAskForANewerPythonWhenTheBaseInterpreterIsTooOld ($language)', async ({ language, hint }) => {
    const paths = await layout()

    await expect(
      prepareEvalsOptimizerEnvironment({ ...paths, language }, { run: fakeRunner(paths, { version: '3.9.6' }) })
    ).rejects.toThrow(`needs Python 3.10 or later, but`)
    await expect(
      prepareEvalsOptimizerEnvironment({ ...paths, language }, { run: fakeRunner(paths, { version: '3.9.6' }) })
    ).rejects.toThrow(hint)
  })

  it.each([
    {
      failing: 'install',
      message:
        /Could not install strands-agents-evals .+:\nERROR: No matching distribution\nCheck your network connection and your pip index settings, then try again\./u,
    },
    {
      failing: 'venv',
      message:
        /Could not create the optimizer environment in .+\nERROR: No matching distribution\nCheck that .+ -m venv works/u,
    },
  ])('shouldSayWhatFailedAndWhatToDoNextWhenAStepFails ($failing)', async ({ failing, message }) => {
    const paths = await layout()
    const succeeding = fakeRunner(paths)
    const run = vi.fn(async (request: EvalsCommandRequest): Promise<string> => {
      if (request.args.includes(failing))
        throw Object.assign(new Error('Command failed'), { stderr: 'ERROR: No matching distribution\n' })
      return succeeding(request)
    })

    await expect(prepareEvalsOptimizerEnvironment(paths, { run })).rejects.toThrow(message)
  })

  it('shouldDeleteTheSharedEnvironmentOfAnotherVersionWhenNothingUsedItForMoreThanSevenDays', async () => {
    const stale = sharedFolder('3.12.4', '1.10.0')
    const recent = sharedFolder('3.12.4', '1.11.0')
    await usedDaysAgo(stale, 8)
    await usedDaysAgo(recent, 6)
    const paths = await layout()

    await prepareEvalsOptimizerEnvironment(paths, { run: fakeRunner(paths) })

    expect(existsSync(stale)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(sharedFolder())).toBe(true)
  })
})

describe('installed evals skills', () => {
  const installedPackage = async (skill?: string): Promise<string> => {
    const folder = join(await temporaryDirectory(), 'site-packages', 'strands_evals')
    if (skill) await writeFileAt(join(folder, '.agents', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`)
    else await mkdir(folder, { recursive: true })
    return folder
  }

  it('shouldFindTheSkillFolderInTheInstalledPackageWhenTheWheelShipsIt', async () => {
    const folder = await installedPackage('session-converter')
    const run = vi.fn(async (_request: EvalsCommandRequest): Promise<string> => `${folder}\n`)

    const skill = await installedEvalsSkill('/env/bin/python', 'session-converter', run)

    expect(skill).toBe(join(folder, '.agents', 'skills', 'session-converter'))
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '/env/bin/python',
        args: ['-c', expect.stringContaining("find_spec('strands_evals')")],
      })
    )
  })

  it('shouldNameTheVersionAndANextStepWhenTheInstalledPackageHasNoSuchSkill', async () => {
    const folder = await installedPackage()
    const run = vi.fn(async (_request: EvalsCommandRequest): Promise<string> => `${folder}\n`)

    await expect(installedEvalsSkill('/env/bin/python', 'session-converter', run)).rejects.toThrow(
      `The installed strands-agents-evals ${STRANDS_EVALS_VERSION} has no session-converter skill in ${join(folder, '.agents', 'skills', 'session-converter')}. Restart strands dev, then try again.`
    )
  })
})
