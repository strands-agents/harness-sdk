import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineHarnessAgentConfig } from '@strands-agents/harness'
import { CliConfigStore } from '../../src/config/store.js'
import { createDevProject, createDevWorkspace, folderClaims, withDevModuleFiles } from '../../src/dev/create.js'
import { devFailure } from '../../src/dev/errors.js'
import * as installer from '../../src/project/archive.js'
import { pythonExecutable } from '../fixtures/python-runtime.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const snapshot = () =>
  CliConfigStore.memory(
    {},
    {},
    { profile: { name: 'Test harness', instructions: 'Say hello.', session: false, memory: false, skills: false } }
  ).snapshot()

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('createDevWorkspace', () => {
  it('shouldCopyLocalModelSourcesWithoutMutatingTheSavedProfile', async () => {
    const cwd = await temporaryDirectory()
    vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
    await mkdir(join(cwd, 'models'))
    const modelPath = join(cwd, 'models/custom.mjs')
    await writeFile(modelPath, "import { value } from './helper.mjs'\nexport const model = {value}\n")
    await writeFile(join(cwd, 'models/helper.mjs'), 'export const value = 1\n')
    await writeFile(join(cwd, 'models/.env'), 'PRIVATE=not-exported\n')
    const saved = snapshot()
    saved.profile.modelModule = { kind: 'model', module: modelPath, export: 'model' }
    const original = globalThis.structuredClone(saved)

    const workspace = await createDevWorkspace({ cwd, destination: 'workspace', kind: 'typescript', snapshot: saved })

    expect(saved).toEqual(original)
    expect(await readFile(join(workspace.root, 'agent/extensions/model/helper.mjs'), 'utf8')).toContain('value')
    await expect(readFile(join(workspace.root, 'agent/extensions/model/.env'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('shouldBindAnExistingDefaultWithoutCopyingItsProject', async () => {
    const cwd = await temporaryDirectory()
    await mkdir(join(cwd, 'existing'))
    await writeFile(join(cwd, 'existing/package.json'), '{"type":"module"}')
    const agent = join(cwd, 'existing/agent.ts')
    await writeFile(agent, 'original source')
    const saved = snapshot()
    saved.agentProject = agent
    const install = vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()

    const workspace = await createDevWorkspace({ cwd, destination: 'workspace', kind: 'cli', snapshot: saved })

    expect(workspace.entrypoint).toBe(agent)
    expect(await readFile(agent, 'utf8')).toBe('original source')
    expect(install).not.toHaveBeenCalled()
    expect(await readdir(workspace.directory!)).toEqual(expect.arrayContaining(['.config', 'tmp']))
    await expect(readFile(join(workspace.directory!, 'agent/package.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('shouldPreserveExistingWorkspacesWhenCreationIsRepeated', async () => {
    const cwd = await temporaryDirectory()
    const install = vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
    const options = { cwd, destination: 'workspace', kind: 'typescript' as const, snapshot: snapshot() }
    const first = await createDevWorkspace(options)
    await writeFile(first.entrypoint, 'edited')

    expect(await createDevWorkspace(options)).toEqual(first)
    expect(await readFile(first.entrypoint, 'utf8')).toBe('edited')
    expect(install).toHaveBeenCalledOnce()
  })

  it('shouldKeepAnExistingEmptyFolderWhenInstallationFails', async () => {
    const cwd = await temporaryDirectory()
    const folder = join(cwd, 'workspace')
    await mkdir(folder)
    const { ino } = await lstat(folder)
    vi.spyOn(installer, 'prepareWorkspaceDependencies').mockRejectedValue(new Error('install failed'))

    await expect(
      createDevWorkspace({ cwd, destination: 'workspace', kind: 'typescript', snapshot: snapshot() })
    ).rejects.toThrow('install failed')
    expect((await lstat(folder)).ino).toBe(ino)
    expect(await readdir(folder)).toEqual([])
  })

  it('shouldRefuseADestinationThatContainsFiles', async () => {
    const cwd = await temporaryDirectory()
    await mkdir(join(cwd, 'workspace'))
    await writeFile(join(cwd, 'workspace/keep.txt'), 'keep')

    await expect(
      createDevWorkspace({ cwd, destination: 'workspace', kind: 'typescript', snapshot: snapshot() })
    ).rejects.toThrow('The destination already exists')
    expect(await readdir(join(cwd, 'workspace'))).toEqual(['keep.txt'])
  })
})

describe('createDevProject', () => {
  it.each([
    ['APythonHarnessFromATypeScriptModelModule', 'python', 'custom.mjs'],
    ['ATypeScriptHarnessFromAPythonModelModule', 'typescript', 'custom.py'],
  ] as const)('shouldUseTheProfileModelWhenCreating%s', async (_case, language, file) => {
    const cwd = await temporaryDirectory()
    const base = await temporaryDirectory()
    await mkdir(join(base, 'models'))
    await writeFile(join(base, 'models', file), language === 'python' ? 'export default {}\n' : 'model = None\n')
    vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
    const profile = CliConfigStore.memory(
      {},
      {},
      {
        profile: {
          name: 'Test harness',
          model: 'bedrock/us.example.model',
          modelModule: { kind: 'model', module: `./models/${file}`, files: [`./models/${file}`] },
          session: false,
          memory: false,
          skills: false,
        },
        profileBaseDir: base,
      }
    ).snapshot()

    const workspace = await createDevProject({ cwd, language, snapshot: profile, deferDependencies: true })

    const source = await readFile(workspace.entrypoint, 'utf8')
    expect(source).toContain('bedrock/us.example.model')
    expect(source).not.toContain(file)
    expect(profile.profile.modelModule?.module).toBe(`./models/${file}`)
  })

  const discoverySnapshot = (skills: true | string[]) =>
    CliConfigStore.memory(
      {},
      { skillDiscovery: true },
      { profile: { name: 'Test harness', instructions: 'Say hello.', session: false, memory: false, skills } }
    ).snapshot()

  const writeSkill = async (folder: string, rules: string): Promise<void> => {
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'SKILL.md'),
      `---\nname: ${basename(folder)}\ndescription: Review code.\n---\n${rules}\n`
    )
  }

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'shouldRefuseASkillFolderThatExistsButCannotBeRead',
    async () => {
      const cwd = await temporaryDirectory()
      const locked = join(cwd, 'locked')
      await writeSkill(join(locked, 'skills', 'lint'), 'Use the lint rules.')
      vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
      await chmod(locked, 0o000)

      try {
        const creation = createDevProject({
          cwd,
          language: 'typescript',
          snapshot: discoverySnapshot(['./locked/skills']),
        })

        await expect(creation).rejects.toThrow(`Configured skill source "${join(locked, 'skills')}" cannot be read.`)
        expect(devFailure(await creation.catch((error: unknown) => error), { operation: 'open' }).message).toMatch(
          /^Workspace could not open\./u
        )
      } finally {
        await chmod(locked, 0o755)
      }
    }
  )

  it('shouldRemoveOnlyTheNewProjectWhenInstallationFails', async () => {
    const cwd = await temporaryDirectory()
    await writeFile(join(cwd, 'keep.txt'), 'keep')
    vi.spyOn(installer, 'prepareWorkspaceDependencies').mockRejectedValue(new Error('install failed'))

    await expect(createDevProject({ cwd, language: 'typescript', snapshot: snapshot() })).rejects.toThrow(
      'install failed'
    )
    expect(await readdir(cwd)).toEqual(['keep.txt'])
    expect(await readFile(join(cwd, 'keep.txt'), 'utf8')).toBe('keep')
  })
})

describe('folderClaims', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'shouldDeleteTheOtherClaimedFoldersWhenOneDeleteFails',
    async () => {
      const root = await temporaryDirectory()
      const locked = join(root, 'locked')
      await mkdir(locked)
      const claims = folderClaims()
      await claims.claim(join(root, 'strands-dev'))
      await claims.claim(join(locked, 'strands-dev'))
      await mkdir(join(root, 'strands-dev'))
      await mkdir(join(locked, 'strands-dev'))
      await chmod(locked, 0o500)

      try {
        await expect(claims.release()).rejects.toThrow('EACCES')
      } finally {
        await chmod(locked, 0o700)
      }

      expect(await readdir(root)).toEqual(['locked'])
      expect(await readdir(locked)).toEqual(['strands-dev'])
    }
  )

  it('shouldRefuseToReplaceAFolderThatHoldsTheAgentOfPlainStrands', async () => {
    const home = await temporaryDirectory()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    const folder = join(home, '.strands', 'strands-dev')
    await mkdir(join(folder, 'agent'), { recursive: true })
    await writeFile(
      join(home, '.strands', 'cli.toml'),
      `agentProject = ${JSON.stringify(join(folder, 'agent', 'agent.ts'))}\n`
    )
    const claims = folderClaims()

    await expect(claims.replace(folder)).rejects.toThrow(
      `Plain strands uses the agent ${join(folder, 'agent', 'agent.ts')}`
    )

    expect(await readdir(folder)).toEqual(['agent'])
  })
})

const fixture = async (source: string) => {
  const root = await temporaryDirectory()
  await writeFile(join(root, 'model.mjs'), source)
  const profile = defineHarnessAgentConfig({ modelModule: { kind: 'model', module: './model.mjs', export: 'model' } })
  return { root, profile }
}

describe('withDevModuleFiles', () => {
  it('shouldPinAResolvedDependencyWhenTheLocalModelImportsAPackage', async () => {
    const { root, profile } = await fixture(
      "import { createHarness } from '@strands-agents/harness'\nexport const model = createHarness\n"
    )

    const result = await withDevModuleFiles(profile, root, 'typescript')

    expect(result.dependencies.typescript['@strands-agents/harness']).toMatch(/^\d+\.\d+\.\d+/)
    expect(profile.dependencies.typescript).toEqual({})
  })

  it('shouldLeaveExplicitFilesUntouchedWhenTheUserAlreadyDeclaredThem', async () => {
    const { root, profile } = await fixture('export const model = 1\n')
    profile.modelModule!.files = ['./model.mjs']

    expect(await withDevModuleFiles(profile, root, 'typescript')).toEqual(profile)
  })

  it.each(['import(name)', 'require(name)'])('shouldRejectDynamicImportsWhenSourceContains%s', async (expression) => {
    const { root, profile } = await fixture(`export const model = ${expression}\n`)

    await expect(withDevModuleFiles(profile, root, 'typescript')).rejects.toThrow('Declare its files explicitly')
  })

  it('shouldRejectLinkedSourceWhenTheReferencedFileIsASymlink', async () => {
    const { root, profile } = await fixture("import './helper.mjs'\n")
    await writeFile(join(root, 'actual.mjs'), 'export const value = 1')
    await symlink(join(root, 'actual.mjs'), join(root, 'helper.mjs'))

    await expect(withDevModuleFiles(profile, root, 'typescript')).rejects.toThrow('symbolic link')
  })

  it('shouldKeepPackagesSeparateWhenTheyUseDifferentMetadata', async () => {
    const { root, profile } = await fixture("import { model } from 'model-package'\nexport { model }\n")
    await mkdir(join(root, 'node_modules/model-package'), { recursive: true })
    await writeFile(
      join(root, 'node_modules/model-package/package.json'),
      JSON.stringify({ name: 'model-package', version: '2.3.4', main: './index.js' })
    )
    await writeFile(join(root, 'node_modules/model-package/index.js'), 'exports.model = {}')

    const result = await withDevModuleFiles(profile, root, 'typescript')

    expect(result.dependencies.typescript['model-package']).toBe('2.3.4')
    expect(result.modelModule?.files).toEqual([join(root, 'model.mjs')])
    expect(await readFile(join(root, 'model.mjs'), 'utf8')).toContain('model-package')
  })
})

describe('withDevModuleFiles for Python', () => {
  const pythonFixture = async (sources: Record<string, string>) => {
    const root = await temporaryDirectory()
    for (const [path, source] of Object.entries(sources)) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), source)
    }
    const profile = defineHarnessAgentConfig({ modelModule: { kind: 'model', module: './model.py', export: 'model' } })
    return { root, profile }
  }
  const copied = async (sources: Record<string, string>): Promise<string[]> => {
    const { root, profile } = await pythonFixture({ 'unrelated.py': '', ...sources })
    const { modelModule } = await withDevModuleFiles(profile, root, 'python')
    return modelModule!.files!.map((path) => relative(root, path).replaceAll('\\', '/')).sort()
  }

  it.each([
    ['import os, helper as h', ['helper.py']],
    ['def load():\n    import helper', ['helper.py']],
    ['from helper import VALUE', ['helper.py']],
    ['from . import (\n    helper,\n)', ['helper.py']],
    ['import pkg.mod', ['pkg/__init__.py', 'pkg/mod.py', 'pkg/value.py']],
    ['from pkg import mod', ['pkg/__init__.py', 'pkg/mod.py', 'pkg/value.py']],
    ['from .pkg import NAME', ['pkg/__init__.py']],
    ['from .pkg.mod import *', ['pkg/__init__.py', 'pkg/mod.py', 'pkg/value.py']],
    ['from .plain import mod', ['plain/mod.py']],
    ['from .pkg import shadowed', ['helper.py', 'pkg/__init__.py', 'pkg/shadowed.py']],
    ['"""\nfrom helper import VALUE\n"""', []],
    ['import missing, numpy.random\nfrom openai import OpenAI', []],
  ])('shouldCopyOnlyTheLocalFilesWhenTheSourceSays %j', async (statement, files) => {
    const sources = {
      'model.py': `${statement}\nmodel = None\n`,
      'helper.py': 'VALUE = 1\n',
      helper: 'a program with the name of the module\n',
      'pkg/__init__.py': 'NAME = 1\n',
      'pkg/mod.py': 'from pkg.value import VALUE\n',
      'pkg/value.py': 'VALUE = 1\n',
      'pkg/helper.py': '',
      'pkg/shadowed.py': 'import helper\n',
      'plain/mod.py': '',
    }

    expect(await copied(sources)).toEqual([...files, 'model.py'].sort())
  })

  it.each(['from . import missing', 'from .missing import VALUE', 'from .pkg.missing import VALUE'])(
    'shouldAskForTheFilesWhenItCannotFind %j',
    async (statement) => {
      const sources = { 'model.py': `${statement}\n`, 'pkg/__init__.py': '' }

      await expect(copied(sources)).rejects.toThrow(`needs explicit files for ${statement}.`)
    }
  )

  it.each([
    ['from helper import VALUE', ['helper.py', 'model.py']],
    ['from . import helper', ['model.py']],
  ])('shouldStillCopyTheModuleWhenThereIsNoPythonToRead %j', async (statement, files) => {
    vi.stubEnv('PYTHON', join(await temporaryDirectory(), 'no-python'))

    expect(await copied({ 'model.py': `${statement}\n`, 'helper.py': 'VALUE = 1\n' })).toEqual(files)
  })

  it.skipIf(!existsSync(pythonExecutable))('shouldLoadTheCopiedModelWhenTheOriginalFolderIsGone', async () => {
    vi.spyOn(installer, 'prepareWorkspaceDependencies').mockResolvedValue()
    const model = await readFile(new URL('../fixtures/source-reload-model.py', import.meta.url), 'utf8')
    const { root, profile } = await pythonFixture({
      '__init__.py': '',
      'model.py': `${model}
from . import helper
from .pkg import mod
model = SourceReloadModel()
model.total = helper.VALUE + mod.VALUE
`,
      'helper.py': 'VALUE = 1\n',
      'pkg/__init__.py': '',
      'pkg/mod.py': 'from ..helper import VALUE\n',
    })
    const saved = snapshot()
    saved.profile.modelModule = { ...profile.modelModule!, module: join(root, 'model.py') }
    const cwd = await temporaryDirectory()
    const workspace = await createDevWorkspace({ cwd, destination: 'workspace', kind: 'python', snapshot: saved })
    await rm(root, { recursive: true })
    expect(await readFile(workspace.entrypoint, 'utf8')).toContain('harness_agent_kwargs_from_config(')

    const load = 'import runpy, sys; print(runpy.run_path(sys.argv[1])["agent"].model.total)'
    const output = execFileSync(pythonExecutable, ['-c', load, workspace.entrypoint], {
      cwd: workspace.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        AWS_EC2_METADATA_DISABLED: 'true',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONPATH: fileURLToPath(new URL('../../../harness-py/src', import.meta.url)),
      },
    })
    expect(output.trim()).toBe('2')
  })
})
