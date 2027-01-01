import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CliConfigStore } from '../../src/config/store.js'
import { PythonBackend } from '../../src/project/python.js'
import * as runtime from '../../src/project/python-runtime.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('Worker spawn reached')
  }),
}))

afterEach(() => vi.restoreAllMocks())

describe('discovered Python dev startup', () => {
  it('shouldNotRunTheWorkerWhenEnvironmentPreparationFails', async () => {
    const root = await temporaryDirectory()
    vi.spyOn(runtime, 'preparePythonRuntime').mockRejectedValue(new Error('Python setup failed'))
    vi.mocked(spawn).mockClear()

    await expect(
      PythonBackend.open({ root, entrypoint: join(root, 'agent.py'), language: 'python' }, CliConfigStore.memory(), {
        devWorkspace: root,
      })
    ).rejects.toThrow('Python setup failed')

    expect(spawn).not.toHaveBeenCalled()
  })
})
