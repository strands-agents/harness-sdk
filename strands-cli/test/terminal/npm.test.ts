import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureNpm, npmInvocation } from '../../src/terminal/npm.js'

const execFile = vi.hoisted(() =>
  vi.fn((_command: string, _args: string[], _options: object, callback: (error: null, result: object) => void) => {
    callback(null, { stdout: '"1.2.0"\n', stderr: '' })
  })
)

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile,
}))

describe('npmInvocation', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(['1.2.0 & calc', '1.2.0|more', '"1.2.0"', '%PATH%', '1.2.0^', 'a b'])(
    'rejects %j before it reaches cmd.exe',
    (argument) => {
      expect(() => npmInvocation(['install', argument], { platform: 'win32' })).toThrow(/unsafe for cmd.exe/u)
    }
  )
})

describe('captureNpm', () => {
  it('passes the Windows invocation, timeout, and hidden console to execFile', async () => {
    expect(
      await captureNpm(['view', '@strands-agents/cli@latest', 'version', '--json'], {
        platform: 'win32',
        commandShell: 'cmd.exe',
        timeout: 3_000,
      })
    ).toBe('"1.2.0"\n')
    expect(execFile).toHaveBeenCalledWith(
      'cmd.exe',
      ['/d', '/s', '/c', 'npm.cmd view @strands-agents/cli@latest version --json'],
      { encoding: 'utf8', timeout: 3_000, windowsHide: true },
      expect.any(Function)
    )
  })
})
