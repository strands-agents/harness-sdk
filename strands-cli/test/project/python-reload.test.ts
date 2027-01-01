import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliConfigStore } from '../../src/config/store.js'
import { PythonBackend } from '../../src/project/python.js'
import { pythonEnvironment, pythonExecutable as python } from '../fixtures/python-runtime.js'

describe.skipIf(!existsSync(python))('Python source reloads', () => {
  let root: string
  let entrypoint: string
  const backends: PythonBackend[] = []

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'strands-python-source-reload-')))
    await symlink(pythonEnvironment, join(root, '.venv'), 'junction')
    await mkdir(join(root, 'agent'))
    await writeFile(join(root, 'agent', '__init__.py'), 'package_marker = "PACKAGE_INIT"\n')
    await copyFile(
      new URL('../fixtures/source-reload-model.py', import.meta.url),
      join(root, 'agent', 'source_reload_model.py')
    )
    await writeFile(join(root, 'agent', 'helper.py'), 'version = "v1"\n')
    entrypoint = join(root, 'agent', 'definition.py')
    await writeFile(
      entrypoint,
      `from strands import tool
from strands_harness import create_harness
from . import package_marker
from .helper import version
from .source_reload_model import SourceReloadModel

@tool
def source_version() -> str:
    """Return the authored helper version."""
    return version

agent = create_harness(
    name=package_marker, description=version, model=SourceReloadModel(), effort="off",
    caching=False, builtin_tools=[], builtin_plugins=[], tools=[source_version],
    memory=False, session=False, skills=False, context_manager=False, background_tasks=False,
)
`
    )
    vi.stubEnv('PYTHONPATH', fileURLToPath(new URL('../../../harness-py/src', import.meta.url)))
    vi.stubEnv('PYTHONPYCACHEPREFIX', join(root, 'bytecode'))
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
  })

  afterEach(async () => {
    await Promise.all(backends.splice(0).map((backend) => backend.dispose()))
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const configure = (backend: PythonBackend, input: object): Promise<string> =>
    toolResults(backend, { tool: 'strands_config', input })

  /** Answers the questions of the chat in turn, and returns the actions that they show. */
  function answer(backend: PythonBackend, ...answers: string[]): (string | undefined)[] {
    const asked: (string | undefined)[] = []
    backend.watchPermissions((request) => {
      if (!request) return
      asked.push(request.action)
      backend.respondPermission(request.id, answers.shift()!)
    })
    return asked
  }

  /** Has the agent make a tool call, and returns its results. */
  async function toolResults(backend: PythonBackend, call: { tool: string; input: object }): Promise<string> {
    const events: unknown[] = []
    for await (const event of backend.stream(JSON.stringify(call))) {
      if (event.type === 'toolResult') events.push(event)
    }
    return JSON.stringify(events)
  }

  async function open(interactive = false, config = CliConfigStore.memory()): Promise<PythonBackend> {
    const backend = await PythonBackend.open(
      { root, entrypoint, language: 'python' },
      config,
      { cwd: root, interactive },
      AbortSignal.timeout(15_000)
    )
    backends.push(backend)
    return backend
  }

  it('uses normal package initialization and does not inject CLI tools outside the TUI', async () => {
    const authored = await readFile(entrypoint)
    const backend = await open()

    expect(backend.name).toBe('PACKAGE_INIT')
    expect(backend.info().description).toBe('v1')
    expect(backend.info().tools?.map((tool) => tool.name)).toEqual(['source_version'])
    expect(backend.reconstructable()).toBe(true)
    expect(await readFile(entrypoint)).toEqual(authored)
  }, 15_000)

  it('reloads project source even when timestamp and file size are unchanged', async () => {
    const first = await open()
    const helper = join(root, 'agent', 'helper.py')
    const before = await stat(helper)

    await writeFile(helper, 'version = "v2"\n')
    await utimes(helper, before.atime, before.mtime)
    const second = await open()

    expect(first.info().description).toBe('v1')
    expect(second.info().description).toBe('v2')
  }, 30_000)

  it('asks before strands_config apply, and surfaces the source reload request', async () => {
    const backend = await open(true)
    const asked = answer(backend, 'deny', 'allow-once')

    expect(await configure(backend, { action: 'inspect' })).toContain('success')
    expect(asked).toEqual([])
    expect(await configure(backend, { action: 'apply', revision: 0 })).toContain('error')
    expect(backend.takeReloadRequest()).toBeUndefined()
    expect(await configure(backend, { action: 'apply', revision: 0 })).toContain('success')
    expect(asked).toEqual(['apply', 'apply'])
    expect(backend.takeReloadRequest()).toMatchObject({ agentProject: entrypoint })
    expect(backend.takeReloadRequest()).toBeUndefined()
  }, 15_000)

  it.skipIf(process.platform === 'win32')(
    'answers a cancel that arrives together with its prompt',
    async () => {
      const backend = await open()
      const pid = (backend as unknown as { _child: { pid: number } })._child.pid
      const turn = async (cancel: boolean): Promise<string> => {
        const stream = backend.stream(JSON.stringify({ tool: 'source_version', input: {} }))
        let next = stream.next()
        if (cancel) backend.cancel()
        while (!(await next).done) next = stream.next()
        return ((await next).value as { stopReason: string }).stopReason
      }

      process.kill(pid, 'SIGSTOP')
      const cancelled = turn(true)
      process.kill(pid, 'SIGCONT')

      expect(await cancelled).toBe('cancelled')
      expect(await turn(false)).toBe('end_turn')
    },
    15_000
  )

  it('gives appearance changes to the chat, and a rejection back to the agent', async () => {
    const backend = await open(true)
    const onAppearance = vi.fn(async () => 'Applied and saved.')
    backend.onAppearance = onAppearance
    const change = { action: 'appearance', appearance: { frogTheme: 'oak' }, revision: null }
    expect(await configure(backend, change)).toContain('Applied and saved.')
    expect(onAppearance).toHaveBeenCalledExactlyOnceWith({ frogTheme: 'oak' })

    onAppearance.mockRejectedValue(new Error('The agent cannot change telemetry'))
    expect(await configure(backend, change)).toContain('The agent cannot change telemetry')
  }, 15_000)
})
