import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bindWorkspace,
  readDevWorkspace,
  readWorkspaceBinding,
  updateWorkspaceCli,
  workspaceFolder,
  type DevWorkspaceConfig,
  type WorkspaceBinding,
} from '../../src/dev/workspace.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, lstat: vi.fn(fs.lstat) }
})

function config(overrides: Partial<DevWorkspaceConfig> = {}): DevWorkspaceConfig {
  return {
    version: 1,
    name: 'My harness',
    language: 'typescript',
    entrypoint: 'agent.ts',
    origin: { kind: 'discovered' },
    ...overrides,
  }
}

async function project(entrypoint = 'agent.ts') {
  const root = await realpath(await temporaryDirectory())
  await writeFile(join(root, entrypoint), 'unexecuted source')
  return root
}

async function manifest(root: string, document: unknown) {
  await mkdir(join(root, '.strands'), { recursive: true })
  await writeFile(join(root, '.strands', 'config.json'), JSON.stringify(document))
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(lstat).mockReset()
})

describe('readDevWorkspace', () => {
  it.each(['cli', 'created', 'discovered'] as const)(
    'should retain origin fields When the kind is %s',
    async (kind) => {
      const root = await project()
      const origin = { kind, source: '@strands-agents/harness', version: '0.3.4' }
      await manifest(root, config({ origin }))

      expect((await readDevWorkspace(root))?.config.origin).toEqual(origin)
    }
  )

  it.each([
    ['version', { version: 2 }],
    ['language', { language: 'ruby' }],
    ['language extension', { language: 'python' }],
    ['name', { name: '' }],
    ['blank name', { name: '   ' }],
    ['control characters', { name: 'a\nb' }],
    ['non-string name', { name: 1 }],
    ['origin', { origin: null }],
    ['origin kind', { origin: { kind: 'other' } }],
    ['origin kind array', { origin: { kind: ['cli'] } }],
    ['origin source', { origin: { kind: 'cli', source: false } }],
    ['origin version', { origin: { kind: 'cli', version: '' } }],
    ['harness', { harness: [] }],
    ['harness version', { harness: { path: 'vendor', version: 1 } }],
    ['harness path', { harness: { path: '../vendor', version: '1' } }],
  ])('should reject malformed metadata When %s is invalid', async (_field, overrides) => {
    const root = await project()
    await manifest(root, { ...config(), ...overrides })

    await expect(readDevWorkspace(root)).rejects.toThrow()
  })

  it.each([
    '../agent.ts',
    '/agent.ts',
    'C:\\agent.ts',
    './agent.ts',
    'nested/../agent.ts',
    'a//agent.ts',
    '.git/agent.ts',
    'NUL.ts',
  ])('should reject unsafe entrypoints When the path is %j', async (entrypoint) => {
    const root = await project()
    await manifest(root, config({ entrypoint }))

    await expect(readDevWorkspace(root)).rejects.toThrow()
  })

  it.each(['entrypoint', 'parent', 'harness'] as const)(
    'should reject symlinked paths When the link is the %s',
    async (kind) => {
      const root = await project()
      const outside = await project()
      if (kind === 'entrypoint') {
        await symlink(join(outside, 'agent.ts'), join(root, 'linked.ts'), 'file')
        await manifest(root, config({ entrypoint: 'linked.ts' }))
      } else {
        await symlink(outside, join(root, 'linked'), 'dir')
        await manifest(
          root,
          kind === 'parent'
            ? config({ entrypoint: 'linked/agent.ts' })
            : config({ harness: { path: 'linked', version: '1' } })
        )
      }

      await expect(readDevWorkspace(root)).rejects.toThrow('symbolic link')

      expect(await readdir(outside)).toEqual(['agent.ts'])
    }
  )

  it.each([null, [], {}, { version: 2 }, { agent: 'agent.ts' }, { model: 'example', tools: [] }])(
    'shouldIgnoreUnrelatedProjectConfigWhenTheDocumentIs%j',
    async (document) => {
      const root = await project()
      await manifest(root, document)
      const path = join(root, '.strands/config.json')
      const before = await readFile(path)

      expect(await readDevWorkspace(root)).toBeUndefined()
      expect(await readFile(path)).toEqual(before)
    }
  )

  it('should reject oversized metadata When the manifest exceeds its size bound', async () => {
    const root = await project()
    await manifest(root, { ...config(), name: 'x'.repeat(65536) })

    await expect(readDevWorkspace(root)).rejects.toThrow('exceeds')
  })
})

describe('workspaceFolder', () => {
  it.each<[string, (path: string) => Promise<unknown>, (path: string) => string]>([
    ['is missing', async () => undefined, (path) => join(path, 'strands-dev')],
    ['is an empty folder', (path) => mkdir(path), (path) => join(path, 'strands-dev')],
    [
      'holds other files',
      async (path) => {
        await mkdir(path)
        await writeFile(join(path, 'notes.txt'), 'notes')
      },
      (path) => join(path, 'strands-dev'),
    ],
    [
      'holds an unrelated .config folder',
      (path) => mkdir(join(path, '.config'), { recursive: true }),
      (path) => join(path, 'strands-dev'),
    ],
    [
      'holds a workspace binding',
      async (path) => {
        await mkdir(path)
        await writeFile(join(path, '.config'), '{}')
      },
      (path) => path,
    ],
    ['is a file', (path) => writeFile(path, 'notes'), (path) => path],
  ])('shouldResolveTheWorkspaceFolderWhenThePath%s', async (_case, arrange, expected) => {
    const path = join(await temporaryDirectory(), 'chosen')
    await arrange(path)

    expect(await workspaceFolder(path)).toBe(expected(path))
  })

  it('shouldReturnThePathAsItIsWhenAFileSitsAboveIt', async () => {
    const file = join(await temporaryDirectory(), 'notes.txt')
    await writeFile(file, 'notes')

    expect(await workspaceFolder(join(file, 'child'))).toBe(join(file, 'child'))
  })
})

describe('workspace binding file', () => {
  let sandbox: string
  let directory: string
  let agentRoot: string
  let binding: WorkspaceBinding

  beforeEach(async () => {
    sandbox = await temporaryDirectory()
    directory = join(sandbox, 'workspace')
    agentRoot = join(directory, 'agent')
    await mkdir(agentRoot, { recursive: true })
    await writeFile(join(agentRoot, 'agent.ts'), 'export const agent = {}\n')
    binding = {
      version: 1,
      name: 'My agent',
      agent: { path: 'agent', entrypoint: 'agent.ts', language: 'typescript' },
      origin: { kind: 'created' },
    }
  })

  async function store(document: unknown): Promise<void> {
    await writeFile(join(directory, '.config'), JSON.stringify(document))
  }

  async function expectUnbound(): Promise<void> {
    expect(await readdir(directory)).toEqual(['agent'])
    expect(await readFile(join(agentRoot, 'agent.ts'), 'utf8')).toBe('export const agent = {}\n')
  }

  describe('workspace bindings', () => {
    it('binds an internal project with a private temporary directory and stable schema', async () => {
      binding.origin = { kind: 'cli', source: 'selected-agent', version: '1.2.3' }
      binding.harness = { path: '../harness', version: '2.3.4' }
      const result = await bindWorkspace(directory, binding)
      expect(result).toEqual({ directory, agentRoot, entrypoint: join(agentRoot, 'agent.ts'), binding })
      expect(await readWorkspaceBinding(directory)).toEqual(result)
      expect(JSON.parse(await readFile(join(directory, '.config'), 'utf8'))).toEqual(binding)
      if (process.platform !== 'win32') {
        expect((await stat(join(directory, '.config'))).mode & 0o777).toBe(0o600)
        expect((await stat(join(directory, 'tmp'))).mode & 0o777).toBe(0o700)
      }
      expect(await readFile(join(directory, '.gitignore'), 'utf8')).toBe('/tmp/\n/.config\n/.strands/state/\n')
      expect(await readdir(directory)).toEqual(['.config', '.gitignore', 'agent', 'tmp'])
      expect(await readdir(agentRoot)).toEqual(['agent.ts'])
    })

    it.runIf(process.platform === 'win32')(
      'shouldBindTheAgentFolderAsItIsOnDiskWhenThePathUsesOtherLetterCase',
      async () => {
        const external = join(sandbox, 'external')
        await mkdir(external)
        await writeFile(join(external, 'agent.py'), 'agent = object()\n')
        binding.agent = { path: external.toUpperCase(), entrypoint: 'agent.py', language: 'python' }

        const bound = await bindWorkspace(directory, binding)

        expect(bound.agentRoot).toBe(external)
        expect(bound.entrypoint).toBe(join(external, 'agent.py'))
        expect(await readWorkspaceBinding(directory)).toEqual(bound)
      }
    )

    it.each([
      ['logs/', 'logs/\n/tmp/\n/.config\n/.strands/state/\n'],
      ['logs/\n', 'logs/\n/tmp/\n/.config\n/.strands/state/\n'],
      ['logs/\r\n', 'logs/\r\n/tmp/\r\n/.config\r\n/.strands/state/\r\n'],
      ['/tmp/\nlogs/\n', '/tmp/\nlogs/\n/.config\n/.strands/state/\n'],
      ['/tmp/\n/.config\n/.strands/state/\n', '/tmp/\n/.config\n/.strands/state/\n'],
    ])('preserves ignore contents %j and appends only when needed', async (contents, expected) => {
      await writeFile(join(directory, '.gitignore'), contents)
      await bindWorkspace(directory, binding)
      expect(await readFile(join(directory, '.gitignore'), 'utf8')).toBe(expected)
      await bindWorkspace(directory, binding)
      expect(await readFile(join(directory, '.gitignore'), 'utf8')).toBe(expected)
    })

    it('publishes only one complete binding when different targets race', async () => {
      await writeFile(join(agentRoot, 'other.ts'), 'other')
      const other = { ...binding, agent: { ...binding.agent, entrypoint: 'other.ts' } }
      const results = await Promise.allSettled([bindWorkspace(directory, binding), bindWorkspace(directory, other)])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
      const winner = results.find((result) => result.status === 'fulfilled')
      expect(await readWorkspaceBinding(directory)).toEqual(winner?.status === 'fulfilled' ? winner.value : undefined)
      expect(await readdir(directory)).toEqual(['.config', '.gitignore', 'agent', 'tmp'])
    })
  })

  describe('invalid workspace bindings', () => {
    it.each([
      ['null', null],
      ['array', []],
      ['unknown version', { version: 2 }],
      ['missing version', {}],
      ['empty name', { name: ' ' }],
      ['control in name', { name: 'agent\nname' }],
      ['missing agent', { agent: undefined }],
      ['empty agent path', { agent: { path: '', entrypoint: 'agent.ts', language: 'typescript' } }],
      ['unknown language', { agent: { path: 'agent', entrypoint: 'agent.ts', language: 'ruby' } }],
      ['wrong extension', { agent: { path: 'agent', entrypoint: 'agent.py', language: 'typescript' } }],
      ['unsupported extension', { agent: { path: 'agent', entrypoint: 'agent.txt', language: 'typescript' } }],
      ['absolute entrypoint', { agent: { path: 'agent', entrypoint: '/agent.ts', language: 'typescript' } }],
      ['windows entrypoint', { agent: { path: 'agent', entrypoint: 'C:\\agent.ts', language: 'typescript' } }],
      ['unknown origin', { origin: { kind: 'other' } }],
      ['non-string origin', { origin: { kind: ['cli'] } }],
      ['invalid source', { origin: { kind: 'cli', source: 42 } }],
      ['invalid origin version', { origin: { kind: 'cli', version: '' } }],
      ['invalid harness', { harness: null }],
      ['missing harness version', { harness: { path: '../harness' } }],
    ])('rejects %s in reads and writes without changing files', async (_name, patch) => {
      const invalid = patch === null || Array.isArray(patch) ? patch : { ...binding, ...patch }
      if (_name === 'missing version' && invalid && !Array.isArray(invalid))
        delete (invalid as { version?: number }).version
      await expect(bindWorkspace(directory, invalid as WorkspaceBinding)).rejects.toThrow(join(directory, '.config'))
      await expectUnbound()
      await store(invalid)
      const before = await readFile(join(directory, '.config'))
      await expect(readWorkspaceBinding(directory)).rejects.toThrow(join(directory, '.config'))
      await expect(bindWorkspace(directory, binding)).rejects.toThrow(join(directory, '.config'))
      expect(await readFile(join(directory, '.config'))).toEqual(before)
      expect(await readdir(directory)).toEqual(['.config', 'agent'])
    })

    it('rejects oversized bindings before creating files', async () => {
      binding.name = 'x'.repeat(65536)
      await expect(bindWorkspace(directory, binding)).rejects.toThrow('65536 bytes')
      await expectUnbound()
    })

    it.each(['../outside.ts', 'missing.ts', 'folder.ts'])(
      'rejects an escaping, missing or non-file entrypoint %s',
      async (entrypoint) => {
        await writeFile(join(directory, 'outside.ts'), 'outside')
        await mkdir(join(agentRoot, 'folder.ts'))
        binding.agent.entrypoint = entrypoint
        await expect(bindWorkspace(directory, binding)).rejects.toThrow()
        expect(await readdir(directory)).toEqual(['agent', 'outside.ts'])
        await store(binding)
        await expect(readWorkspaceBinding(directory)).rejects.toThrow()
      }
    )

    it.each(['project', 'entrypoint'])('rejects a %s inside workspace tmp', async (target) => {
      await mkdir(join(directory, 'tmp'))
      await writeFile(join(directory, 'tmp', 'agent.ts'), 'temporary')
      binding.agent =
        target === 'project'
          ? { ...binding.agent, path: 'tmp' }
          : { ...binding.agent, path: '.', entrypoint: 'tmp/agent.ts' }
      await expect(bindWorkspace(directory, binding)).rejects.toThrow('cannot target temporary files')
      await store(binding)
      await expect(readWorkspaceBinding(directory)).rejects.toThrow('cannot target temporary files')
    })

    it.each(['.config', 'tmp', '.gitignore'])('rejects a symlink at %s without changing its target', async (name) => {
      const target = join(sandbox, 'untouched')
      if (name === 'tmp') await mkdir(target)
      else await writeFile(target, name === '.config' ? JSON.stringify(binding) : 'keep\n')
      await symlink(target, join(directory, name))
      await expect(bindWorkspace(directory, binding)).rejects.toThrow(join(directory, name))
      if (name === '.config') await expect(readWorkspaceBinding(directory)).rejects.toThrow(join(directory, name))
      if (name === 'tmp') {
        expect(await readWorkspaceBinding(directory)).toBeUndefined()
        await store(binding)
        await expect(readWorkspaceBinding(directory)).rejects.toThrow(join(directory, name))
        await rm(join(directory, '.config'))
      }
      expect((await lstat(join(directory, name))).isSymbolicLink()).toBe(true)
      if (name === 'tmp') expect(await readdir(target)).toEqual([])
      else expect(await readFile(target, 'utf8')).toBe(name === '.config' ? JSON.stringify(binding) : 'keep\n')
      expect((await readdir(directory)).sort()).toEqual([name, 'agent'].sort())
    })

    it.each(['.config', 'tmp', '.gitignore'])('rejects the wrong metadata type at %s', async (name) => {
      if (name === 'tmp') await writeFile(join(directory, name), 'keep')
      else await mkdir(join(directory, name))
      await expect(bindWorkspace(directory, binding)).rejects.toThrow(join(directory, name))
      expect((await readdir(directory)).sort()).toEqual([name, 'agent'].sort())
    })

    it('removes published metadata and staging files when an ignore append fails', async () => {
      const ignore = join(directory, '.gitignore')
      await writeFile(ignore, 'preserved\n')
      await chmod(ignore, 0o444)
      try {
        await expect(bindWorkspace(directory, binding)).rejects.toThrow()
        expect(await readFile(ignore, 'utf8')).toBe('preserved\n')
        expect(await readdir(directory)).toEqual(['.gitignore', 'agent'])
        expect(await readWorkspaceBinding(directory)).toBeUndefined()
      } finally {
        await chmod(ignore, 0o644)
      }
    })
  })

  describe('workspace CLI settings', () => {
    it('shouldRemoveTheCliSectionWhenNothingIsLeftToSave', async () => {
      await bindWorkspace(directory, binding)
      await updateWorkspaceCli(directory, { settings: { frogTheme: 'merlin' } })

      await updateWorkspaceCli(directory, {})

      expect(JSON.parse(await readFile(join(directory, '.config'), 'utf8'))).toEqual(binding)
    })

    it('shouldRejectACliSectionThatIsNotAnObject', async () => {
      await store({ ...binding, cli: 'theme=blue' })

      await expect(readWorkspaceBinding(directory)).rejects.toThrow('cli must be an object.')
    })
  })
})
