import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, SandboxAbortError, SandboxPathNotFoundError } from '@strands-agents/sdk'
import { makeShell } from '@strands-agents/sdk/vended-tools/shell'
import { describe, expect, it, vi } from 'vitest'

import { SshSandbox } from '@strands-agents/sdk/sandbox/ssh'

import { sandboxFromUrl, WorkspaceSandbox } from '../../src/agent/sandbox.js'

describe('sandboxFromUrl', () => {
  it.each([
    ['ssh://dev-box', ['22', 'dev-box', "cd '.' && true"]],
    ['ssh://me@dev-box:2222/srv/app', ['2222', 'me@dev-box', "cd '/srv/app' && true"]],
    ['ssh://dev-box/', ['22', 'dev-box', "cd '/' && true"]],
    ['ssh://a%40b@dev-box/~/my%20repo', ['22', 'a@b@dev-box', "cd 'my repo' && true"]],
    ['ssh://me@dev-box/~', ['22', 'me@dev-box', "cd '.' && true"]],
    ['ssh://[::1]:2200', ['2200', '::1', "cd '.' && true"]],
  ])('runs %s commands through ssh', async (url, expected) => {
    const bin = await mkdtemp(join(tmpdir(), 'strands-fake-ssh-'))
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    try {
      const sandbox = sandboxFromUrl(url)
      expect(sandbox).toBeInstanceOf(SshSandbox)
      const args = (await sandbox.execute('true')).stdout.trimEnd().split('\n')
      expect([args[args.indexOf('-p') + 1], ...args.slice(args.indexOf('--') + 1)]).toEqual(expected)
    } finally {
      vi.unstubAllEnvs()
      await rm(bin, { recursive: true, force: true })
    }
  })

  it.each([
    ['dev-box', 'expects a URL'],
    ['ssh://dev-box/100%', 'expects a URL'],
    ['ssh://dev-box/a%00b', 'expects a URL'],
    ['ssh://dev-box?identity=key', 'expects a URL'],
    ['docker://abc', 'supports ssh:// URLs'],
    ['ssh://me:secret@dev-box', 'does not accept SSH passwords'],
    ['ssh://dev-box:0', 'port must be between 1 and 65535'],
    ['ssh://dev-box/~other/repo', 'login user only'],
  ])('rejects %s', (url, message) => {
    expect(() => sandboxFromUrl(url)).toThrow(message)
  })
})

describe('WorkspaceSandbox', () => {
  it('uses native filesystem operations for reads, listings, writes, and removes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-workspace-sandbox-'))
    const sandbox = new WorkspaceSandbox(directory)
    sandbox.executeStreaming = async function* () {
      yield* []
      throw new Error('filesystem operations must not execute a shell')
    }

    try {
      await mkdir(join(directory, 'nested'))
      await writeFile(join(directory, 'skill.md'), 'hello')

      await expect(sandbox.readText(join(directory, 'skill.md'))).resolves.toBe('hello')
      await expect(sandbox.listFiles('.')).resolves.toEqual([
        { name: 'nested', isDir: true, size: expect.any(Number) },
        { name: 'skill.md', isDir: false, size: 5 },
      ])
      await expect(sandbox.listFiles('skill.md')).rejects.toBeInstanceOf(SandboxPathNotFoundError)
      await expect(sandbox.listFiles('missing')).rejects.toBeInstanceOf(SandboxPathNotFoundError)
      await expect(sandbox.readText('missing')).rejects.toBeInstanceOf(SandboxPathNotFoundError)
      await expect(sandbox.readText('skill.md/child')).rejects.toBeInstanceOf(SandboxPathNotFoundError)

      // File operations must work without a POSIX shell.
      await sandbox.writeText(join(directory, 'out', 'novel.json'), '{"a":1}')
      await expect(readFile(join(directory, 'out', 'novel.json'), 'utf8')).resolves.toBe('{"a":1}')
      await sandbox.writeText('chapter.md', '# One')
      await expect(sandbox.readText(join(directory, 'chapter.md'))).resolves.toBe('# One')
      await sandbox.removeFile('chapter.md')
      await expect(stat(join(directory, 'chapter.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('uses sh on POSIX and PowerShell on Windows', () => {
    expect(new WorkspaceSandbox('/work', { platform: 'linux' }).shellInvocation('echo hi')).toEqual({
      command: 'sh',
      args: ['-c', 'echo hi'],
    })
    const windows = new WorkspaceSandbox('/work', { platform: 'win32' }).shellInvocation('Get-ChildItem "a b"')
    expect(windows.command).toBe('powershell.exe')
    expect(windows.args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'])
    expect(windows.script).toContain('Get-ChildItem "a b"')
    expect(windows.script).toContain('exit $LASTEXITCODE')
  })

  it('feeds code directly to the interpreter', async () => {
    const sandbox = new WorkspaceSandbox(process.cwd())
    sandbox.shellInvocation = () => {
      throw new Error('executeCode must not use a shell')
    }
    await expect(sandbox.executeCode('process.stdout.write("ok")', 'node')).resolves.toMatchObject({
      exitCode: 0,
      stdout: 'ok',
    })
    await expect(sandbox.executeCode('x', 'python; rm -rf /')).rejects.toThrow('invalid characters')
    await expect(sandbox.executeCode('x', 'strands-missing-interpreter')).resolves.toMatchObject({
      exitCode: 127,
      stderr: expect.stringContaining('strands-missing-interpreter'),
    })
  })

  it('includes partial output in the shell tool timeout error', async () => {
    const sandbox = new WorkspaceSandbox(process.cwd())
    const command =
      process.platform === 'win32'
        ? '[Console]::Out.Write("progress`n"); [Console]::Error.Write("warning`n"); Start-Sleep 10'
        : 'printf "progress\\n"; printf "warning\\n" >&2; exec sleep 10'
    const input = { command, timeout: 2 }
    await expect(
      makeShell(sandbox).invoke(input, {
        agent: new Agent({ sandbox }),
        toolUse: { name: 'shell', toolUseId: 'timeout', input },
        invocationState: {},
        cancelSignal: new AbortController().signal,
        interrupt: vi.fn(),
      })
    ).rejects.toThrow(JSON.stringify({ output: 'progress\n', error: 'warning\n', exit_code: 124 }))
  })

  it('replaces Windows environment names regardless of case', async () => {
    vi.stubEnv('STRANDS_ENV_TEST', 'inherited')
    try {
      const sandbox = new WorkspaceSandbox(process.cwd(), { platform: 'win32' })
      const result = await sandbox.executeCode(
        'process.stdout.write(JSON.stringify(Object.entries(process.env).filter(([key]) => key.toLowerCase() === "strands_env_test")))',
        'node',
        { env: { strands_env_test: 'override' } }
      )
      expect(JSON.parse(result.stdout)).toEqual([['strands_env_test', 'override']])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('decodes UTF-8 characters split across stdout and stderr chunks', async () => {
    const script = [
      'process.stdout.write(Buffer.from([0xe2]))',
      'process.stderr.write(Buffer.from([0xc2]))',
      'setTimeout(() => {',
      '  process.stdout.write(Buffer.from([0x82, 0xac]))',
      '  process.stderr.write(Buffer.from([0xa3]))',
      '}, 20)',
    ].join(';')
    const command =
      process.platform === 'win32'
        ? '& $env:STRANDS_TEST_NODE -e $env:STRANDS_TEST_SCRIPT'
        : '"$STRANDS_TEST_NODE" -e "$STRANDS_TEST_SCRIPT"'
    const sandbox = new WorkspaceSandbox(process.cwd())
    const streamed = { stdout: '', stderr: '' }
    let result

    for await (const event of sandbox.executeStreaming(command, {
      env: { STRANDS_TEST_NODE: process.execPath, STRANDS_TEST_SCRIPT: script },
    })) {
      if (event.type === 'streamChunk') {
        streamed[event.streamType] += event.data
      } else {
        result = event
      }
    }

    expect(streamed).toEqual({ stdout: '€', stderr: '£' })
    expect(result).toMatchObject({ exitCode: 0, stdout: '€', stderr: '£' })
  })

  it.skipIf(process.platform === 'win32')(
    'terminates descendants that keep output pipes open after cancellation',
    async () => {
      const descendantScript = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"
      const parentScript = [
        "const { spawn } = require('node:child_process')",
        `const child = spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(descendantScript)}], { stdio: ['ignore', 'inherit', 'inherit'] })`,
        "process.stdout.write(String(child.pid) + '\\n')",
        'setInterval(() => {}, 1_000)',
      ].join(';')
      const command = '"$STRANDS_TEST_NODE" -e "$STRANDS_TEST_SCRIPT"'
      const sandbox = new WorkspaceSandbox(process.cwd())
      const abort = new AbortController()
      let descendantPid: number | undefined
      let cleanup: NodeJS.Timeout | undefined

      try {
        await expect(
          (async () => {
            for await (const event of sandbox.executeStreaming(command, {
              signal: abort.signal,
              env: { STRANDS_TEST_NODE: process.execPath, STRANDS_TEST_SCRIPT: parentScript },
            })) {
              if (event.type === 'streamChunk' && event.streamType === 'stdout') {
                const pid = Number(event.data.trim())
                expect(pid).toBeGreaterThan(0)
                descendantPid = pid
                cleanup = setTimeout(() => {
                  try {
                    process.kill(pid, 'SIGKILL')
                  } catch {
                    // The process tree terminator should have already removed it.
                  }
                }, 3_000)
                abort.abort()
              }
            }
          })()
        ).rejects.toBeInstanceOf(SandboxAbortError)
      } finally {
        if (cleanup) {
          clearTimeout(cleanup)
        }
        if (descendantPid) {
          const pid = descendantPid
          expect(() => process.kill(pid, 0)).toThrow()
        }
      }
    },
    6_000
  )
})
