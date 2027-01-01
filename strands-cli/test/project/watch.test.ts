import { execFileSync } from 'node:child_process'
import { watch, type FSWatcher } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { isAgentSourceFile, LoadedSources, ProjectWatch, watchAgentProject } from '../../src/project/watch.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch: vi.fn(),
}))

it('ignores custom session and memory paths while reloading neighboring source files', () => {
  vi.useFakeTimers()
  const watcher = { on: vi.fn(), close: vi.fn() }
  vi.mocked(watch).mockReturnValue(watcher as unknown as FSWatcher)
  const root = resolve('project')
  const changed = vi.fn()
  const failed = vi.fn()
  const stop = watchAgentProject(
    { root, entrypoint: join(root, 'agent.ts'), language: 'typescript' },
    changed,
    failed,
    ['state/sessions', join(root, 'state', 'memory')]
  )
  try {
    const notify = vi.mocked(watch).mock.calls[0]!.at(-1) as (event: string, filename: string) => void
    notify('change', join('state', 'sessions', 'snapshot.json'))
    notify('change', join('state', 'memory', 'record.json'))
    vi.advanceTimersByTime(250)
    expect(changed).not.toHaveBeenCalled()

    notify('change', join('state', 'sessions-helper.ts'))
    vi.advanceTimersByTime(250)
    expect(changed).toHaveBeenCalledOnce()
    expect(failed).not.toHaveBeenCalled()
  } finally {
    stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('shouldCollectUniqueChangedFilesWhenSavesShareTheDebounceWindow', () => {
  vi.useFakeTimers()
  const watcher = { on: vi.fn(), close: vi.fn() }
  vi.mocked(watch).mockReturnValue(watcher as unknown as FSWatcher)
  const changed = vi.fn()
  const root = resolve('project')
  const stop = watchAgentProject({ root, entrypoint: join(root, 'agent.ts'), language: 'typescript' }, changed, vi.fn())
  try {
    const notify = vi.mocked(watch).mock.calls.at(-1)!.at(-1) as (event: string, filename: string) => void
    notify('change', 'tools.ts')
    notify('change', 'agent.ts')
    notify('change', 'agent.ts')
    vi.advanceTimersByTime(250)
    expect(changed).toHaveBeenCalledExactlyOnceWith(['agent.ts', 'tools.ts'])
    notify('change', 'package.json')
    vi.advanceTimersByTime(250)
    expect(changed).toHaveBeenLastCalledWith(['package.json'])
  } finally {
    stop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('reloads for every file that the agent is started from, also when it changed before the agent had loaded', () => {
  vi.useFakeTimers()
  vi.mocked(watch).mockReturnValue({ on: vi.fn(), close: vi.fn() } as unknown as FSWatcher)
  const root = resolve('project')
  const project = { root, entrypoint: join(root, 'dist', 'agent.js'), language: 'typescript' } as const
  const changed = vi.fn()
  try {
    const started = new ProjectWatch(project, [join(root, 'servers.json')])
    const notify = vi.mocked(watch).mock.calls.at(-1)!.at(-1) as (event: string, filename: string) => void
    const sources = [join('dist', 'agent.js'), 'servers.json']
    for (const path of [...sources, join('dist', 'other.js'), 'results.json', join('state', 'memory.md')]) {
      notify('rename', path)
    }
    watchAgentProject(project, changed, vi.fn(), ['state'], started)
    vi.advanceTimersByTime(250)
    expect(changed).toHaveBeenCalledExactlyOnceWith(sources)
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('does not reload for the lockfile that the first install creates, but for each later change of it', async () => {
  vi.mocked(watch).mockReturnValue({ on: vi.fn(), close: vi.fn() } as unknown as FSWatcher)
  const root = await temporaryDirectory('strands-install-')
  const started = new ProjectWatch({ root, entrypoint: join(root, 'agent.ts'), language: 'typescript' })
  const notify = vi.mocked(watch).mock.calls.at(-1)!.at(-1) as (event: string, filename: string) => void
  await writeFile(join(root, 'package-lock.json'), '{}')
  await writeFile(join(root, '.strands-dependencies'), '')
  notify('rename', 'package-lock.json')
  notify('change', 'agent.ts')
  expect(started.take()).toEqual(['agent.ts'])
  notify('change', 'package-lock.json')
  expect(started.take()).toEqual(['package-lock.json'])
})

it.skipIf(process.platform === 'win32')('does not read a named pipe that changed, which would block', async () => {
  const pipe = join(await temporaryDirectory('strands-loaded-'), '.env')
  execFileSync('mkfifo', [pipe])
  const loaded = new LoadedSources()
  loaded.remember([pipe])
  expect(loaded.check([pipe])).toBe('current')
})

describe('isAgentSourceFile', () => {
  it.each([
    'agent.ts',
    join('agent', 'tools', 'search.mjs'),
    'agent.py',
    join('src', 'refund_desk', '__init__.py'),
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'pyproject.toml',
    'requirements.txt',
    'uv.lock',
    join('skills', 'review', 'SKILL.md'),
    join('skills', 'review', 'scripts', 'check.sh'),
    join('.agent', 'skills', 'review', 'SKILL.md'),
    join('tools', 'research', 'skill.md'),
    'mcp.json',
    '.mcp.json',
    join('.kiro', 'settings', 'mcp.json'),
    join('policies', 'deny.cedar'),
    'AGENTS.md',
    'instructions.md',
    join('prompts', 'system.txt'),
    'config.yaml',
  ])('shouldReloadWhenTheChangedFileIs %s', (path) => {
    expect(isAgentSourceFile(path)).toBe(true)
  })

  it.each([
    'agent.log',
    join('logs', 'run.jsonl'),
    'results.json',
    join('data', 'table.csv'),
    'cache.sqlite',
    join('.agent', 'sessions', 'one', 'snapshot_latest.json'),
    join('.agent', 'memory', 'facts.md'),
    join('.strands', 'state', 'sessions', 'snapshot.json'),
    join('node_modules', 'left-pad', 'index.js'),
    join('__pycache__', 'agent.cpython-312.pyc'),
    join('dist', 'agent.js'),
    join('.git', 'index'),
  ])('shouldNotReloadWhenTheChangedFileIs %s', (path) => {
    expect(isAgentSourceFile(path)).toBe(false)
  })
})
