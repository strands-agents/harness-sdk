import { afterEach, describe, expect, it, vi } from 'vitest'

import { openAgentProject } from '../../src/terminal/open-editor.js'

afterEach(() => vi.unstubAllEnvs())

const project = {
  root: '/work/agent',
  entrypoint: '/work/agent/agent.ts',
}

describe('agent project editor', () => {
  it('waits for the configured editor and reports a failed exit', async () => {
    vi.stubEnv('STRANDS_EDITOR', `"${process.execPath}" -e "process.exit(17)"`)
    await expect(openAgentProject(project)).rejects.toThrow('Editor exited with status 17')
  })
})
