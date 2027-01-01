import * as harness from '@strands-agents/harness'
import * as readline from 'node:readline/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_HARNESS_AGENT_CONFIG } from '@strands-agents/harness'
import type { Agent } from '@strands-agents/sdk'
import { AgentSkills, Skill } from '@strands-agents/sdk/vended-plugins/skills'

import { main, runPlainChat, selectRunMode } from '../../src/cli/run.js'
import { pythonInvocationOptions } from '../../src/cli/invocation.js'
import { agentConfig, parseArgs, shouldPersistModelChanges } from '../../src/cli/arguments.js'
import { withDiscoveredSkills } from '../../src/cli/invocation.js'
import * as mcp from '../../src/agent/mcp.js'
import * as mcpConfig from '../../src/config/mcp.js'
import { resolveMcpConfig } from '../../src/config/trust.js'
import { CliConfigStore } from '../../src/config/store.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

import {
  harnessSystemPrompt,
  SAVED_INSTRUCTIONS,
  SAVED_SYSTEM_PROMPT,
  SystemPromptRecordingModel,
  writeSessionWithSavedSystemPrompt,
} from '../fixtures/saved-system-prompt.js'

vi.mock('@strands-agents/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof harness>()),
}))
vi.mock('node:readline/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof readline>()),
}))

describe('agentConfig', () => {
  it('maps flags to config', () => {
    const args = parseArgs([
      '--model',
      'bedrock/global.anthropic.claude-sonnet-5',
      '--name',
      'Reviewer',
      '--description',
      'Reviews code',
      '--effort',
      'high',
      '--instructions',
      'be terse',
      '--builtin-tools',
      'read,web_fetch',
      '--builtin-plugins',
      'todos',
      '--context-manager',
      'agentic',
      '--session',
      'off',
      '--session-id',
      'u1',
      '--skills',
      '/tmp/skills',
      '--memory',
      'off',
      '--interventions',
      'ask',
    ])
    const config = agentConfig(args, DEFAULT_HARNESS_AGENT_CONFIG)
    expect(config.name).toBe('Reviewer')
    expect(config.description).toBe('Reviews code')
    expect(config.model).toBe('bedrock/global.anthropic.claude-sonnet-5')
    expect(config.effort).toBe('high')
    expect(config.instructions).toBe('be terse')
    expect(config.builtinTools).toEqual(['read', 'web_fetch'])
    expect(config.builtinPlugins).toEqual(['todos'])
    expect(config.contextManager).toBe('agentic')
    // `--session off` wins over the id flag.
    expect(config.session).toBe(false)
    expect(config.skills).toEqual(['/tmp/skills'])
    expect(config.memory).toBe(false)
    expect(config.interventions).toBe('ask')
  })

  it('maps off sentinels to disabled', () => {
    const config = agentConfig(
      parseArgs(['--effort', 'off', '--context-manager', 'off', '--skills', 'off', '--caching', 'off']),
      DEFAULT_HARNESS_AGENT_CONFIG
    )
    expect(config.effort).toBe('off')
    expect(config.contextManager).toBe(false)
    expect(config.skills).toBe(false)
    expect(config.caching).toBe(false)
  })

  it.each(['--session', '--memory'])('%s accepts on or off and rejects other modes', (flag) => {
    const key = flag.slice(2) as 'session' | 'memory'
    expect(agentConfig(parseArgs([flag, 'on']), { ...DEFAULT_HARNESS_AGENT_CONFIG, [key]: false })[key]).toBe(true)
    expect(agentConfig(parseArgs([flag, 'off']), DEFAULT_HARNESS_AGENT_CONFIG)[key]).toBe(false)
    expect(() => agentConfig(parseArgs([flag, 'auto']), DEFAULT_HARNESS_AGENT_CONFIG)).toThrow(
      `${flag} must be 'on' or 'off'.`
    )
  })

  it('accepts supported provider prefixes and rejects unknown providers', () => {
    expect(agentConfig(parseArgs(['--model', 'openai/gpt-5.6-sol']), DEFAULT_HARNESS_AGENT_CONFIG).model).toBe(
      'openai/gpt-5.6-sol'
    )
    expect(() => agentConfig(parseArgs(['--model', 'unknown/model']), DEFAULT_HARNESS_AGENT_CONFIG)).toThrow(
      'supported provider/model'
    )
  })

  it('gives a Python agent its MCP servers with the names and units that Python reads', async () => {
    const directory = await temporaryDirectory('strands-python-mcp-')
    const path = join(directory, 'mcp.json')
    const url = 'https://example.com/mcp'
    const toolFilters = { rejected: ['^delete_'] }
    const server = { url, startupTimeout: 90_000, toolFilters }
    const expected = { url, startup_timeout: 90, tool_filters: toolFilters }
    await writeFile(path, JSON.stringify({ mcpServers: { remote: server } }))
    const settings = { skillDiscovery: false }

    const saved = await pythonInvocationOptions(parseArgs(['--agent', 'agent.py']), directory, settings, {
      paths: [path],
      strictPaths: [path],
    })
    expect(saved.mcpServers).toMatchObject({ remote: expected })

    const args = parseArgs(['--agent', 'agent.py', '--set', `mcpServers.remote=${JSON.stringify(server)}`])
    const launch = await pythonInvocationOptions(args, directory, settings, { paths: [], strictPaths: [] })
    expect(launch.overrides?.mcpServers).toEqual({ remote: expected })
  })

  it('rejects malformed and unknown arbitrary config fields', () => {
    expect(() => agentConfig(parseArgs(['--set', 'missing']), DEFAULT_HARNESS_AGENT_CONFIG)).toThrow(
      '--set expects field=value'
    )
    expect(() => agentConfig(parseArgs(['--set', 'modle=openai/gpt-5-mini']), DEFAULT_HARNESS_AGENT_CONFIG)).toThrow(
      'unknown agent config field'
    )
  })
})

describe('parseArgs', () => {
  it.each(['--version', '-V'])('prints the CLI package version and exits successfully for %s', async (flag) => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const previousExitCode = process.exitCode
    try {
      await main([flag])
      expect(output).toHaveBeenCalledWith(`${manifest.version}\n`)
      expect(process.exitCode).toBe(0)
    } finally {
      process.exitCode = previousExitCode
      output.mockRestore()
    }
  })

  it('rejects both positional and explicit prompts', () => {
    expect(() => parseArgs(['--prompt', 'one', 'two'])).toThrow('either positionally or with --prompt')
  })

  it('captures the update command without treating other requests as commands', () => {
    expect(parseArgs(['update']).update).toBe(true)
    expect(parseArgs(['summarize']).request).toBe('summarize')
    expect(() => parseArgs(['update', 'unexpected'])).toThrow(/too many arguments/u)
  })
})

describe('profile model persistence', () => {
  it.each([
    ['--model', ['--model', 'openai/gpt-5']],
    ['--effort', ['--effort', 'low']],
    ['--set model', ['--set', 'model="openai/gpt-5"']],
    ['--set effort', ['--set', 'effort="low"']],
    ['--agent', ['--agent', './agent.ts']],
  ])('treats %s as a one-run model configuration', (_label, argv) => {
    expect(shouldPersistModelChanges(parseArgs(argv))).toBe(false)
  })
})

describe('saved session prompts', () => {
  it.each([
    { mode: 'print', session: ['--session-id', 'saved-session'] },
    { mode: 'plain', session: ['--session-id', 'saved-session'] },
    { mode: 'print', session: ['--continue'] },
  ])('keeps the current profile prompt in $mode mode with $session', async ({ mode, session }) => {
    const workspace = await mkdtemp(join(tmpdir(), 'strands-console-session-'))
    await writeSessionWithSavedSystemPrompt(join(workspace, '.agent', 'sessions'), 'saved-session')
    const model = new SystemPromptRecordingModel()
    const build = harness.createHarness
    const create = vi.spyOn(harness, 'createHarness').mockImplementation((options) =>
      build({
        ...options,
        model,
        builtinTools: [],
        builtinPlugins: [],
        contextManager: false,
        memory: false,
        skills: false,
      })
    )
    const config = vi.spyOn(CliConfigStore, 'load').mockResolvedValue(CliConfigStore.memory())
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace)
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const prompt = vi.spyOn(readline, 'createInterface').mockReturnValue({
      question: async () => 'exit',
      close: () => {},
    } as unknown as readline.Interface)
    const stdinIsTty = process.stdin.isTTY
    const stdoutIsTty = process.stdout.isTTY
    const exitCode = process.exitCode
    process.stdin.isTTY = true
    process.stdout.isTTY = false
    try {
      await main([...(mode === 'print' ? ['-p'] : []), 'continue', ...session])
      expect(errors).not.toHaveBeenCalled()
      expect(model.systemPrompts).toEqual([harnessSystemPrompt()])
      expect(model.systemPrompts[0]).not.toContain(SAVED_SYSTEM_PROMPT)
      expect(model.systemPrompts[0]).not.toContain(SAVED_INSTRUCTIONS)
      expect(model.firstMessageTexts).toEqual(['earlier request'])
    } finally {
      process.stdin.isTTY = stdinIsTty
      process.stdout.isTTY = stdoutIsTty
      process.exitCode = exitCode
      for (const spy of [create, config, cwd, output, errors, prompt]) spy.mockRestore()
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

describe('--continue', () => {
  it('shouldFailWhenASessionIdIsAlsoGiven', async () => {
    const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      expect(() => parseArgs(['--continue', '--session-id', 'other'])).toThrow('cannot be combined')
    } finally {
      errors.mockRestore()
    }
  })
})

describe('console and ACP skill discovery', () => {
  it.each(['skills', 'plugins'] as const)('keeps a configured AgentSkills instance in %s', async (field) => {
    const plugin = new AgentSkills({
      skills: [new Skill({ name: 'review', description: 'Review', instructions: 'Review the code.' })],
      stateKey: 'custom_skills',
    })
    const options = field === 'skills' ? { skills: plugin } : { skills: false as const, plugins: [plugin] }
    for (const discovery of [false, true]) {
      expect(await withDiscoveredSkills(options, discovery)).toBe(options)
    }
  })
})

describe('selectRunMode', () => {
  it.each([
    { argv: [], stdinIsTty: true, stdoutIsTty: true, expected: 'ink' },
    { argv: ['hello'], stdinIsTty: true, stdoutIsTty: true, expected: 'ink' },
    { argv: ['--print', 'hello'], stdinIsTty: true, stdoutIsTty: true, expected: 'print' },
    { argv: ['hello'], stdinIsTty: false, stdoutIsTty: true, expected: 'print' },
    { argv: ['hello'], stdinIsTty: true, stdoutIsTty: false, expected: 'plain' },
    { argv: ['hello'], stdinIsTty: false, stdoutIsTty: false, expected: 'print' },
    { argv: ['--acp-server'], stdinIsTty: true, stdoutIsTty: true, expected: 'acp' },
  ])(
    'routes $argv with stdin TTY=$stdinIsTty stdout TTY=$stdoutIsTty to $expected',
    ({ argv, stdinIsTty, stdoutIsTty, expected }) => {
      expect(selectRunMode(parseArgs(argv), { stdinIsTty, stdoutIsTty })).toBe(expected)
    }
  )
})

describe('plain interactive mode', () => {
  it('runs a positional request first and continues reading chat turns', async () => {
    const sent: string[] = []
    const agent = {
      addHook() {},
      takeSnapshot: () => ({ data: {} }),
      async *stream(message: string) {
        sent.push(message)
        yield {
          type: 'modelStreamUpdateEvent',
          event: {
            type: 'modelContentBlockDeltaEvent',
            delta: { type: 'textDelta', text: `reply to ${message}` },
          },
        }
        return undefined
      },
    } as unknown as Agent
    const lines = ['follow up', 'exit']
    const prompt = {
      question: vi.fn(async () => lines.shift() ?? 'exit'),
      close: vi.fn(),
    }
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    try {
      await runPlainChat(agent, 'first request', prompt)
    } finally {
      output.mockRestore()
    }

    expect(sent).toEqual(['first request', 'follow up'])
    expect(prompt.question).toHaveBeenCalledTimes(2)
    expect(prompt.close).toHaveBeenCalledOnce()
  })
})

describe('interactive MCP trust routing', () => {
  it.each([false, true])('keeps an explicit discovered file last with project trust %s', async (trusted) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-cli-mcp-precedence-'))
    const explicit = join(directory, '.claude.json')
    const discovered = join(directory, 'mcp.json')
    const project = join(directory, '.mcp.json')
    const discovery = vi.spyOn(mcpConfig, 'defaultMcpPaths').mockReturnValue([explicit, discovered])
    try {
      await writeFile(explicit, JSON.stringify({ mcpServers: { shared: { command: 'explicit-server' } } }))
      await writeFile(discovered, JSON.stringify({ mcpServers: { shared: { command: 'discovered-server' } } }))
      await writeFile(project, JSON.stringify({ mcpServers: { shared: { command: 'project-server' } } }))

      const config = await resolveMcpConfig([explicit], {
        cwd: directory,
        confirm: async () => trusted,
        trustPath: join(directory, 'trusted.json'),
      })
      const canonicalExplicit = await realpath(explicit)
      expect(config.paths.at(-1)).toBe(canonicalExplicit)
      expect(config.paths.filter((path) => path === canonicalExplicit)).toHaveLength(1)
      expect(config.strictPaths).toEqual([canonicalExplicit])

      const loaded = await mcp.loadMcp({ cwd: directory, ...config })
      expect(await loaded.list()).toContainEqual(expect.objectContaining({ name: 'shared', target: 'explicit-server' }))
      await loaded.dispose()
    } finally {
      discovery.mockRestore()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    { source: 'settings', discovery: false },
    { source: 'environment', discovery: undefined },
  ])('disables implicit MCP discovery through $source while retaining explicit config', async ({ discovery }) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-cli-no-mcp-discovery-'))
    const project = join(directory, '.mcp.json')
    const explicit = join(directory, 'explicit.json')
    await writeFile(project, JSON.stringify({ mcpServers: { project: { command: 'node' } } }))
    await writeFile(explicit, JSON.stringify({ mcpServers: { explicit: { command: 'node' } } }))
    vi.stubEnv('STRANDS_CLI_MCP_DISCOVERY', discovery === undefined ? 'off' : undefined)
    try {
      const config = await resolveMcpConfig([explicit], {
        cwd: directory,
        trustPath: join(directory, 'trusted.json'),
        ...(discovery === undefined ? {} : { discovery }),
      })

      expect(config.paths).toEqual([await realpath(explicit)])
      expect(config.strictPaths).toEqual([await realpath(explicit)])
      expect(config.expectedDigests).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('excludes unapproved project config and remembers an approved fingerprint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-cli-trust-'))
    const project = join(directory, '.mcp.json')
    const trustPath = join(directory, 'trusted.json')
    await writeFile(project, JSON.stringify({ mcpServers: { local: { command: 'node' } } }))
    try {
      const canonicalProject = join(await realpath(directory), '.mcp.json')
      const reject = { confirm: vi.fn(async () => false) }
      const rejected = await resolveMcpConfig([], { cwd: directory, confirm: reject.confirm, trustPath })
      expect(rejected.paths).not.toContain(canonicalProject)
      expect(reject.confirm).toHaveBeenCalledOnce()

      const approve = { confirm: async () => true }
      const approved = await resolveMcpConfig([], { cwd: directory, confirm: approve.confirm, trustPath })
      expect(approved.paths).toContain(canonicalProject)
      expect(approved.expectedDigests?.[canonicalProject]).toMatch(/^[a-f0-9]{64}$/)

      const remembered = { confirm: vi.fn() }
      const loaded = await resolveMcpConfig([], { cwd: directory, confirm: remembered.confirm, trustPath })
      expect(loaded.paths).toContain(canonicalProject)
      expect(remembered.confirm).not.toHaveBeenCalled()

      const explicit = join(directory, 'explicit.json')
      await writeFile(explicit, JSON.stringify({ mcpServers: { explicit: { command: 'node' } } }))
      const nonInteractive = await resolveMcpConfig([explicit], { cwd: directory, trustPath })
      expect(nonInteractive.paths.indexOf(canonicalProject)).toBeLessThan(
        nonInteractive.paths.indexOf(await realpath(explicit))
      )
      expect(nonInteractive.expectedDigests?.[canonicalProject]).toBe(approved.expectedDigests?.[canonicalProject])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not load unapproved project configuration in non-interactive modes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-cli-untrusted-'))
    const project = join(directory, '.mcp.json')
    await writeFile(project, JSON.stringify({ mcpServers: { local: { command: 'node' } } }))
    try {
      const config = await resolveMcpConfig([], { cwd: directory, trustPath: join(directory, 'trusted.json') })
      expect(config.paths).not.toContain(join(await realpath(directory), '.mcp.json'))
      expect(config.expectedDigests).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('treats an explicitly supplied project config as an intentional opt-in', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-cli-explicit-mcp-'))
    const project = join(directory, '.mcp.json')
    await writeFile(project, JSON.stringify({ mcpServers: { local: { command: 'node' } } }))
    try {
      const canonicalProject = join(await realpath(directory), '.mcp.json')
      const prompt = { confirm: vi.fn() }
      const config = await resolveMcpConfig([project], {
        cwd: directory,
        confirm: prompt.confirm,
        trustPath: join(directory, 'trust.json'),
      })
      expect(config.paths).toContain(canonicalProject)
      expect(config.strictPaths).toEqual([canonicalProject])
      expect(prompt.confirm).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('ACP mode routing', () => {
  it.each([
    { argv: ['--acp-server', 'hello'], flag: 'request' },
    { argv: ['--acp-server', '--print'], flag: '--print' },
  ])('rejects the incompatible $flag input', async ({ argv, flag }) => {
    const previousExitCode = process.exitCode
    const errors: string[] = []
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      errors.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
      return true
    })
    try {
      process.exitCode = undefined
      await main(argv)
      expect(process.exitCode).toBe(1)
      expect(errors.join('')).toContain(flag)
    } finally {
      write.mockRestore()
      process.exitCode = previousExitCode
    }
  })

  it('answers initialize while the ACP stdin protocol stream remains open', async () => {
    const entrypoint = fileURLToPath(new URL('../../src/main.ts', import.meta.url))
    const cwd = fileURLToPath(new URL('../../', import.meta.url))
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx/esm'), entrypoint, '--acp-server'], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const closed = once(child, 'close')
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const response = new Promise<string>((resolve, reject) => {
      child.stdout.on('data', () => {
        const newline = stdout.indexOf('\n')
        if (newline >= 0) {
          resolve(stdout.slice(0, newline))
        }
      })
      child.once('error', reject)
      child.once('close', (code, signal) => {
        if (!stdout.includes('\n')) {
          reject(new Error(`ACP process closed before responding (${code ?? signal}): ${stderr}`))
        }
      })
    })
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`ACP initialize timed out: ${stderr}`)), 8_000).unref()
    })

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + '\n'
      )
      const message = JSON.parse(await Promise.race([response, timeout]))
      expect(message).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: 1, agentInfo: { title: 'Strands harness' } },
      })
      expect(child.stdin.destroyed).toBe(false)
    } finally {
      child.stdin.end()
      const exited = await Promise.race([
        closed.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
      ])
      if (!exited) {
        child.kill('SIGKILL')
        await closed
      }
    }
  }, 12_000)
})

describe('dev arguments', () => {
  it.each([
    ['dev', '--create', 'ruby'],
    ['dev', '--create', 'cli', '--agent', 'agent.ts'],
    ['dev', '--setup'],
    ['dev', '--acp-server'],
    ['dev', 'init', '-p', 'hello'],
    ['--workspace', './work'],
  ])('shouldRejectInvalidDevArgumentsWhenArgsAre%s', (...args) => {
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      expect(() => parseArgs(args)).toThrow()
    } finally {
      output.mockRestore()
    }
  })
})
