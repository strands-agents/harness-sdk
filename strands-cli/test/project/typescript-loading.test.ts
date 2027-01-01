import { execFile } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import { ImageBlock, Message } from '@strands-agents/sdk'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatConversations } from '../../src/agent/types.js'
import { parseArgs } from '../../src/cli/arguments.js'
import { CliConfigStore } from '../../src/config/store.js'
import { AgentMessaging, InputKeptError, readPeerMessageMetadata } from '../../src/agent/messaging.js'
import { importAgentProject } from '../../src/project/import.js'
import { TypescriptBackend, type TypescriptInit } from '../../src/project/typescript-backend.js'
import { createTypescriptChat } from '../../src/ui/chat/runtime.js'
import { bindExistingAgent } from '../../src/dev/create.js'

import { projectOptions } from '../../src/project/typescript.js'
import { attachedCopies, attachedImage } from '../fixtures/attached-image.js'

const run = promisify(execFile)
const loaderUrl = new URL('../../src/project/typescript.ts', import.meta.url).href
const defaults = {
  model: 'bedrock/anthropic.claude-haiku-4-5-20251001-v1:0',
  effort: 'off',
  caching: false,
  builtinTools: [],
  builtinPlugins: [],
  memory: false,
  session: false,
  skills: false,
  contextManager: false,
  agentConfig: { backgroundTasks: false, printer: false },
}
let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'strands-source-reload-')))
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  vi.stubEnv('PYTHON', join(root, 'no-python'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function factorySource(name: string): string {
  return `import { createHarness } from '@strands-agents/harness'
import { value } from './value.js'

const authored = { ...${JSON.stringify(defaults)}, name: ${JSON.stringify(name)}, description: value }

export async function createAgent(overrides = {}) {
  return createHarness({ ...authored, ...overrides })
}

export const agent = await createAgent()
`
}

function project() {
  return { root, entrypoint: join(root, 'agent.ts'), language: 'typescript' as const }
}

async function loadAgents(overrides: Record<string, unknown>[]): Promise<{
  options: Record<string, unknown>
  agents: { name?: string; description?: string }[]
}> {
  const script = `
const { loadTypescriptProject } = await import(${JSON.stringify(loaderUrl)})
const loaded = await loadTypescriptProject(${JSON.stringify(project())})
const agents = []
for (const overrides of ${JSON.stringify(overrides)}) {
  const agent = await loaded.createAgent(overrides)
  agents.push({name: agent.name, description: agent.description})
}
console.log(JSON.stringify({options: loaded.options, agents}))
`
  const { stdout } = await run(
    process.execPath,
    ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
    { cwd: root }
  )
  return JSON.parse(stdout) as {
    options: Record<string, unknown>
    agents: { name?: string; description?: string }[]
  }
}

// Each test starts a tsx subprocess that takes 2-5 s on a busy runner, so the 5 s default is too tight.
const SCRIPTED_MODEL = JSON.stringify(new URL('../fixtures/scripted-tool-model.ts', import.meta.url).href)

describe('TypeScript source loading', { timeout: 30_000 }, () => {
  it.each([
    {
      session: '{ id: "authored", dir: "custom-sessions" }',
      argv: ['--session-id', 'chosen'],
      expected: { id: 'chosen', dir: 'custom-sessions' },
    },
    { session: 'false', argv: ['--session-id', 'chosen'], expected: false },
    {
      session: '{ id: "authored", dir: "custom-sessions" }',
      argv: ['--session', 'on', '--set', 'session.id="chosen"'],
      expected: { id: 'chosen', dir: 'custom-sessions' },
    },
    { session: 'manager', argv: ['--session', 'on', '--session-id', 'chosen'], expected: 'manager' },
  ])('preserves authored storage with $argv and session=$session', async ({ session, argv, expected }) => {
    await writeFile(
      join(root, 'agent.ts'),
      `import { createHarness } from '@strands-agents/harness'
import { SessionManager, MemoryManager } from '@strands-agents/sdk'
import { LocalFileStorage } from '@strands-agents/sdk/storage'
import { FileMemoryStore } from '@strands-agents/sdk/vended-memory-stores/file-memory-store'
const manager = new SessionManager({ sessionId: 'managed', storage: new LocalFileStorage('custom-sessions') })
const memory = new MemoryManager({ stores: [new FileMemoryStore({ name: 'memory', storage: new LocalFileStorage('custom-memory'), extraction: false })], injection: false, searchToolConfig: false })
export const agent = createHarness({ ...${JSON.stringify(defaults)}, session: ${session}, memory })
`
    )
    const invocationUrl = new URL('../../src/cli/invocation.ts', import.meta.url).href
    const argumentsUrl = new URL('../../src/cli/arguments.ts', import.meta.url).href
    const storeUrl = new URL('../../src/config/store.ts', import.meta.url).href
    const script = `
const { invocationAgentForRun } = await import(${JSON.stringify(invocationUrl)})
const { parseArgs } = await import(${JSON.stringify(argumentsUrl)})
const { CliConfigStore } = await import(${JSON.stringify(storeUrl)})
const { SessionManager, MemoryManager } = await import(${JSON.stringify(import.meta.resolve('@strands-agents/sdk'))})
const invocation = await invocationAgentForRun(parseArgs(['--agent', ${JSON.stringify(join(root, 'agent.ts'))}, '--memory', 'on', ...${JSON.stringify(argv)}]), CliConfigStore.memory())
console.log(JSON.stringify({ session: invocation.options.session instanceof SessionManager ? 'manager' : invocation.options.session, memory: invocation.options.memory instanceof MemoryManager }))
`
    const { stdout } = await run(
      process.execPath,
      ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
      { cwd: root }
    )
    expect(JSON.parse(stdout)).toEqual({
      session: expected,
      memory: true,
    })
  })

  it.each([
    'builtinTools={"*":false,"web_fetch":{"model":{"kind":"model","module":"./model.mjs","export":"model"}}}',
    'builtinTools.web_fetch.transport="direct"',
    'builtinTools.web_fetch.model={"kind":"model","module":"./model.mjs","export":"model"}',
    'builtinTools.read.media=false',
  ])('preserves authored tools and models with --set %s', async (assignment) => {
    await writeFile(
      join(root, 'agent.ts'),
      `import { createHarness } from '@strands-agents/harness'
import { model } from './model.mjs'
export const agent = createHarness({ ...${JSON.stringify(defaults)}, builtinTools: ${assignment.includes('.read.') ? "['read']" : "{ '*': false, web_fetch: { model } }"} })
`
    )
    await writeFile(
      join(root, 'model.mjs'),
      `import { BedrockModel } from '@strands-agents/sdk'
export const model = new BedrockModel({ modelId: 'fixture', region: 'us-east-1' })
`
    )
    const script = `
const { invocationAgentForRun } = await import(${JSON.stringify(new URL('../../src/cli/invocation.ts', import.meta.url).href)})
const { parseArgs } = await import(${JSON.stringify(new URL('../../src/cli/arguments.ts', import.meta.url).href)})
const { CliConfigStore } = await import(${JSON.stringify(new URL('../../src/config/store.ts', import.meta.url).href)})
const args = parseArgs(['--agent', ${JSON.stringify(join(root, 'agent.ts'))}, '--set', ${JSON.stringify(assignment)}])
const invocation = await invocationAgentForRun(args, CliConfigStore.memory())
const agent = await invocation.buildAgent(invocation.options)
console.log(JSON.stringify(agent.tools.map(tool => tool.name)))
await agent.shutdown()
`
    const { stdout } = await run(
      process.execPath,
      ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
      { cwd: root }
    )
    expect(JSON.parse(stdout)).toEqual([assignment.includes('.read.') ? 'read' : 'web_fetch', 'manage_background_task'])
  })

  // Authored project options preserve HTTPS skill sources (#4574).
  it('preserves HTTPS skills while resolving authored project paths', () => {
    const url = 'https://example.com/SKILL.md'
    expect(projectOptions({ skills: url }, root).skills).toBe(url)
    expect(projectOptions({ skills: [url, './local-skills'] }, root).skills).toEqual([url, join(root, 'local-skills')])
  })

  it('captures an authored constructor helper without changing source', async () => {
    const source = `import { createHarness } from '@strands-agents/harness'
const build = async (overrides = {}) => createHarness({ ...${JSON.stringify(defaults)}, name: 'Authored', ...overrides })
export const agent = await build()
`
    await writeFile(join(root, 'agent.ts'), source)

    const loaded = await loadAgents([{}, { name: 'Changed' }])

    expect(loaded.agents[0]!.name).toBe('Authored')
    expect(loaded.options).toEqual({})
    expect(loaded.agents[1]!.name).toBe('Changed')
    expect(await readFile(join(root, 'agent.ts'), 'utf8')).toBe(source)
  })

  it('uses an authored factory for explicit reconstruction controls', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'v1'\n")
    await writeFile(join(root, 'agent.ts'), factorySource('Original'))

    const loaded = await loadAgents([{}, { name: 'Override' }])

    expect(loaded.agents[0]!.name).toBe('Original')
    expect(loaded.agents[1]!.name).toBe('Override')
    expect(loaded.agents[1]!.description).toBe('v1')
  })

  it('reloads the complete project-local dependency graph', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'v1'\n")
    await writeFile(join(root, 'agent.ts'), factorySource('Original'))
    const script = `
import { writeFile } from 'node:fs/promises'
const { loadTypescriptProject } = await import(${JSON.stringify(loaderUrl)})
const project = ${JSON.stringify(project())}
const firstLoad = await loadTypescriptProject(project)
const first = await firstLoad.createAgent({})
await writeFile(${JSON.stringify(join(root, 'value.ts'))}, "export const value = 'v2'\\n")
await writeFile(${JSON.stringify(join(root, 'agent.ts'))}, ${JSON.stringify(factorySource('Reloaded'))})
const secondLoad = await loadTypescriptProject(project)
const second = await secondLoad.createAgent({})
console.log(JSON.stringify({
  first: { name: first.name, description: first.description },
  second: { name: second.name, description: second.description },
}))
`
    const { stdout } = await run(
      process.execPath,
      ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
      { cwd: root }
    )

    expect(JSON.parse(stdout)).toEqual({
      first: { name: 'Original', description: 'v1' },
      second: { name: 'Reloaded', description: 'v2' },
    })
  })

  it.each(['skills', 'plugins'])(
    'keeps %s paired with the active authored agent across rebuilds',
    async (field) => {
      const source = (name: string, fail = false): string => `
import { createHarness } from '@strands-agents/harness'
import { AgentSkills, Skill } from '@strands-agents/sdk/vended-plugins/skills'
const skills = new AgentSkills({ skills: [new Skill({name: '${name}', description: '${name}', instructions: 'Review.'})] })
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, ${field}: ${field === 'plugins' ? '[skills]' : 'skills'} })
${fail ? "throw new Error('Rejected rebuilt source')" : ''}
`
      await writeFile(project().entrypoint, source('first'))
      const script = `
import { writeFile } from 'node:fs/promises'
const { loadTypescriptProject } = await import(${JSON.stringify(loaderUrl)})
const { createInteractiveChat } = await import(${JSON.stringify(new URL('../../src/ui/chat/runtime.ts', import.meta.url).href)})
const { CliConfigStore } = await import(${JSON.stringify(new URL('../../src/config/store.ts', import.meta.url).href)})
const project = ${JSON.stringify(project())}
const loaded = await loadTypescriptProject(project)
const chat = await createInteractiveChat({
  cwd: project.root,
  project,
  agentOptions: loaded.options,
  buildAgent: loaded.createAgent,
  sessionRoot: project.root + '/catalog',
  config: CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false }),
})
const catalogs = []
try {
  await chat.submit('/skills')
  catalogs.push(chat.getSnapshot().panel.rows.map(row => row.label))
  await writeFile(project.entrypoint, ${JSON.stringify(source('second'))})
  await chat.backend.restartModel('bedrock/anthropic.claude-haiku-4-5-20251001-v1:0')
  await chat.submit('/skills')
  catalogs.push(chat.getSnapshot().panel.rows.map(row => row.label))
  await writeFile(project.entrypoint, ${JSON.stringify(source('failed', true))})
  let error
  try { await chat.backend.restartModel('bedrock/anthropic.claude-haiku-4-5-20251001-v1:0') }
  catch (failure) { error = failure.message }
  await chat.submit('/skills')
  catalogs.push(chat.getSnapshot().panel.rows.map(row => row.label))
  console.log(JSON.stringify({ catalogs, error }))
} finally { await chat.dispose() }
`
      const { stdout } = await run(
        process.execPath,
        ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
        { cwd: root }
      )
      expect(JSON.parse(stdout)).toEqual({
        catalogs: [['first'], ['second'], ['second']],
        error: 'Rejected rebuilt source',
      })
    },
    15_000
  )

  it.each([
    { phase: 'evaluation', cleanupFails: false },
    { phase: 'initialization', cleanupFails: false },
    { phase: 'initialization', cleanupFails: true },
    { phase: 'replacement initialization', cleanupFails: false },
  ])(
    'flushes unpublished agents after $phase failure (cleanupFails=$cleanupFails)',
    async ({ phase, cleanupFails }) => {
      const source = `
import { createHarness } from '@strands-agents/harness'
import { Model, MemoryManager, IntervalTrigger } from '@strands-agents/sdk'
class LocalModel extends Model {
  getConfig() { return { modelId: 'fixture' } }
  updateConfig() {}
  async *stream() {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'startup reply' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}
const failure = new Error('Authored startup failed')
const observed = globalThis.__sourceCleanup = { failure, records: [] }
async function build() {
  const record = { saved: [], cancels: 0, flushes: 0 }
  const memory = new MemoryManager({ injection: false, searchToolConfig: false, stores: [{
    name: 'buffered', writable: true, extraction: { trigger: new IntervalTrigger({ turns: 100 }) },
    async search() { return [] },
    async addMessages(messages) { record.saved.push(...messages) },
  }] })
  const candidate = await createHarness({
    ...${JSON.stringify(defaults)}, model: new LocalModel(), memory, printer: false, backgroundTasks: false,
  })
  await candidate.invoke('startup request')
  const cancel = candidate.cancel.bind(candidate)
  const flush = memory.flush.bind(memory)
  candidate.cancel = () => {
    record.cancels++
    if (${cleanupFails}) throw new Error('Cancel failed')
    cancel()
  }
  memory.flush = async () => {
    record.flushes++
    await flush()
    if (${cleanupFails}) throw new Error('Flush failed')
  }
  observed.records.push(record)
  return candidate
}
export let agent = await build()
${phase === 'replacement initialization' ? 'agent = await build()' : ''}
${phase === 'evaluation' ? 'throw failure' : 'agent.initialize = async () => { throw failure }'}
`
      await writeFile(project().entrypoint, source)
      const script = `
const { loadTypescriptProject } = await import(${JSON.stringify(loaderUrl)})
const loaded = await loadTypescriptProject(${JSON.stringify(project())})
let failure
try { await loaded.createAgent(loaded.options) } catch (error) { failure = error }
const observed = globalThis.__sourceCleanup
console.log(JSON.stringify({
  originalError: failure === observed.failure,
  records: observed.records.map(record => ({
    cancels: record.cancels,
    flushes: record.flushes,
    messages: record.saved.map(message => ({ role: message.role, text: message.content[0].text })),
  })),
}))
`
      const { stdout } = await run(
        process.execPath,
        ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
        { cwd: root }
      )
      expect(JSON.parse(stdout)).toEqual({
        originalError: true,
        records: Array.from({ length: phase === 'replacement initialization' ? 2 : 1 }, () => ({
          cancels: 1,
          flushes: 1,
          messages: [
            { role: 'user', text: 'startup request' },
            { role: 'assistant', text: 'startup reply' },
          ],
        })),
      })
    }
  )

  it('keeps entrypoints in the same project independently reloadable', async () => {
    for (const name of ['first', 'second']) {
      await writeFile(
        join(root, `${name}.ts`),
        `import { createHarness } from '@strands-agents/harness'
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, name: '${name}' })
`
      )
    }
    const script = `
const { loadTypescriptProject } = await import(${JSON.stringify(loaderUrl)})
const names = []
for (const name of ['first', 'second', 'first']) {
  const loaded = await loadTypescriptProject({
    ...${JSON.stringify(project())},
    entrypoint: ${JSON.stringify(root)} + '/' + name + '.ts',
  })
  names.push((await loaded.createAgent({})).name)
}
console.log(JSON.stringify(names))
`
    const { stdout } = await run(
      process.execPath,
      ['--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', script],
      { cwd: root }
    )

    expect(JSON.parse(stdout)).toEqual(['first', 'second', 'first'])
  })

  it('supports an imported factory while construction remains in the entrypoint', async () => {
    await mkdir(join(root, 'definition'))
    await writeFile(join(root, 'value.ts'), "export const value = 're-exported'\n")
    await writeFile(
      join(root, 'definition/index.ts'),
      factorySource('Re-exported').replace("'./value.js'", "'../value.js'")
    )
    await writeFile(
      join(root, 'agent.ts'),
      "import { createAgent } from './definition/index.js'\nexport { createAgent }\nexport const agent = await createAgent()\n"
    )

    const loaded = await loadAgents([{}, { name: 'Rebuilt' }])

    expect(loaded.agents[0]!.name).toBe('Re-exported')
    expect(loaded.agents[1]!.name).toBe('Rebuilt')
  })

  it.each([
    ['Folder', () => mkdir(join(root, '.config'))],
    [
      'LinkToAFolder',
      async () => {
        await mkdir(join(root, 'dotfiles'))
        await symlink(join(root, 'dotfiles'), join(root, '.config'))
      },
    ],
  ])('shouldLoadThePlainAgentWhenTheProjectHasAConfig%s', async (_kind, arrange) => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness({ ...${JSON.stringify(defaults)}, name: 'Beside config' })\n`
    )
    await arrange()

    const loaded = await loadAgents([{}])

    expect(loaded.agents[0]!.name).toBe('Beside config')
  })

  it('uses the host harness without changing source', async () => {
    const packageRoot = join(root, 'node_modules/@strands-agents/harness')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(
      join(packageRoot, 'package.json'),
      '{"name":"@strands-agents/harness","type":"module","exports":"./index.js"}'
    )
    await writeFile(
      join(packageRoot, 'index.js'),
      "export async function createHarness() { return { marker: 'PROJECT_FACTORY', initialize: async () => {}, async *stream() {} } }\n"
    )
    const entrypoint = project().entrypoint
    await writeFile(
      entrypoint,
      `import { createHarness } from '@strands-agents/harness'
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, name: 'Host harness' })
`
    )
    const authored = await readFile(entrypoint)

    const loaded = await loadAgents([{}])

    expect(loaded.agents[0]!.name).toBe('Host harness')
    expect(await readFile(entrypoint)).toEqual(authored)
  })
})

describe('TypeScript process runtime', () => {
  const backends: TypescriptBackend[] = []

  afterEach(async () => {
    await Promise.all(backends.splice(0).map((backend) => backend.dispose()))
  })

  function source(gate?: string, session = false): string {
    return `
import { appendFileSync } from 'node:fs'
import { createHarness } from '@strands-agents/harness'
import { Model } from '@strands-agents/sdk'
import { value } from './value.js'
appendFileSync(${JSON.stringify(join(root, 'pids'))}, String(process.pid) + String.fromCharCode(10))
console.log('authored stdout is not the protocol')
class LocalModel extends Model {
  getConfig() { return { modelId: ${JSON.stringify(defaults.model.slice('bedrock/'.length))}, contextWindowLimit: 10000 } }
  updateConfig() {}
  async *stream(messages, options) {
    const text = messages.filter(message => message.role === 'user')
      .flatMap(message => message.content.filter(block => block.type === 'textBlock').map(block => block.text)).join('|')
    if (${JSON.stringify(gate ?? '')} && text.startsWith('blocked') && !text.includes('redirect')) {
      await fetch(${JSON.stringify(gate ?? '')}, { signal: options?.cancelSignal })
    }
    if (${session} && text.startsWith('primary history')) await agent.contextManager.stash.loadSnapshot({ fixture: { marker: 'from primary' } })
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'PID=' + process.pid + ';' + value + ';' + text } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, name: 'Process fixture', description: value, contextManager: ${JSON.stringify(session ? 'auto' : false)}, session: ${JSON.stringify(session ? { dir: join(root, 'sessions') } : false)} })
agent.model = new LocalModel()
`
  }

  async function open(overrides: Partial<Omit<TypescriptInit, 'config'>> = {}): Promise<TypescriptBackend> {
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const { backend } = await TypescriptBackend.open(
      {
        project: importAgentProject(project().entrypoint),
        args: parseArgs([]),
        cwd: root,
        initialWorkspace: root,
        peerEndpointId: 'agent-1',
        mcpPaths: [],
        mcpStrictPaths: [],
        ...overrides,
      },
      config,
      new AgentMessaging(),
      AbortSignal.timeout(15000)
    )
    backends.push(backend)
    return backend
  }

  async function pids(): Promise<number[]> {
    return (await readFile(join(root, 'pids'), 'utf8')).trim().split('\n').map(Number)
  }

  async function stopped(pid: number): Promise<void> {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 })
  }

  async function answer(backend: TypescriptBackend, prompt: string): Promise<string> {
    let text = ''
    for await (const event of backend.stream(prompt)) {
      if (event.type === 'textDelta') text += event.text
    }
    return text
  }

  // https://github.com/strands-agents/harness-sdk/actions/runs/42844610170/job/129928784311
  it('lets archive installation finish before starting the source-loading deadline', async () => {
    const archive = join(root, 'agent.zip')
    const installing = join(root, 'installing')
    const release = join(root, 'release')
    await writeFile(
      archive,
      zipSync({
        'agent.ts': strToU8(source()),
        'value.ts': strToU8("export const value = 'installed'\n"),
        'package.json': strToU8(
          JSON.stringify({ private: true, type: 'module', scripts: { postinstall: 'node install.cjs' } })
        ),
        'install.cjs': strToU8(`
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(installing)}, '')
const deadline = Date.now() + 30000
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) {
    fs.mkdirSync('node_modules', { recursive: true })
    clearInterval(timer)
  } else if (Date.now() > deadline) process.exit(1)
}, 25)
`),
      })
    )
    const cancellation = new AbortController()
    let settled = false
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const opening = TypescriptBackend.open(
      {
        project: importAgentProject(archive),
        args: parseArgs([]),
        cwd: root,
        initialWorkspace: root,
        peerEndpointId: 'agent-1',
        mcpPaths: [],
        mcpStrictPaths: [],
      },
      CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false }),
      new AgentMessaging(),
      cancellation.signal
    )
      .then((result) => {
        backends.push(result.backend)
        return result
      })
      .finally(() => {
        settled = true
      })
    void opening.catch(() => {})
    try {
      await vi.waitFor(() => expect(existsSync(installing)).toBe(true), { timeout: 15000 })
      await vi.advanceTimersByTimeAsync(60_001)
      expect(settled).toBe(false)
      vi.useRealTimers()
      await writeFile(release, '')
      const { backend } = await opening
      expect(await answer(backend, 'ready')).toContain('installed;ready')
    } finally {
      vi.useRealTimers()
      await writeFile(release, '')
      cancellation.abort()
      await opening.catch(() => {})
    }
  }, 30000)

  it('shows and saves an appearance change of an authored agent', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { ScriptedToolModel } from ${SCRIPTED_MODEL}
export const agent = await createHarness(${JSON.stringify({ ...defaults, name: 'Configuring' })})
agent.model = new ScriptedToolModel()
`
    )
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const chat = await createTypescriptChat(
      project().entrypoint,
      config,
      { args: parseArgs([]), cwd: root, initialWorkspace: root, mcpPaths: [], mcpStrictPaths: [] },
      AbortSignal.timeout(30000),
      vi.fn()
    )
    const input = { action: 'appearance', appearance: { frogTheme: 'oak' } }
    try {
      await chat.submit(JSON.stringify([{ tool: 'strands_config', input }]))
      expect(chat.getSnapshot().settings.frogTheme).toBe('oak')
      expect(config.snapshot().settings.frogTheme).toBe('oak')
    } finally {
      await chat.dispose()
    }
  }, 60_000)

  it('reloads and clears an agent whose process has stopped', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'ready'\n")
    await writeFile(project().entrypoint, source(undefined, true))
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = { args: parseArgs([]), cwd: root, initialWorkspace: root, mcpPaths: [], mcpStrictPaths: [] }
    const openChat = (conversations?: ChatConversations): ReturnType<typeof createTypescriptChat> =>
      createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30_000), vi.fn(), conversations)
    const stopAgent = async (chat: Awaited<ReturnType<typeof openChat>>): Promise<void> => {
      const pid = (await pids()).at(-1)!
      process.kill(pid, 'SIGKILL')
      await stopped(pid)
      await vi.waitFor(() => expect(chat.getSnapshot().notices.at(-1)?.text).toContain('TypeScript agent'))
    }
    const lastTurn = (chat: Awaited<ReturnType<typeof openChat>>): string =>
      JSON.stringify(chat.getSnapshot().completedTurns.at(-1)?.entries)
    const chat = await openChat()
    let reloaded: typeof chat | undefined
    try {
      const attachments = [attachedImage(), ...attachedCopies()]
      await chat.submit({ text: attachments.map(({ marker }) => marker).join(''), attachments })
      await chat.submit('first')
      const conversation = await chat.captureConversations()
      await stopAgent(chat)

      const kept = await chat.captureConversations()
      expect(kept.entries[0]!.conversation.snapshot.data).toEqual(conversation.entries[0]!.conversation.snapshot.data)
      reloaded = await openChat(kept)
      await reloaded.submit('second')
      expect(lastTurn(reloaded)).toContain('first|second')

      await stopAgent(reloaded)
      await reloaded.submit('/clear')
      expect(reloaded.getSnapshot().completedTurns).toEqual([])
      await reloaded.submit('third')
      expect(lastTurn(reloaded)).toContain(';ready;third')
    } finally {
      await chat.dispose()
      await reloaded?.dispose()
    }
  }, 60_000)

  it('refuses to clear the session of a custom manager after the process has stopped', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { FileStorage, SessionManager } from '@strands-agents/sdk'
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(root, 'pids'))}, process.pid + '\\n')
const sessionManager = new SessionManager({ sessionId: 'own', storage: { snapshot: new FileStorage(${JSON.stringify(join(root, 'own'))}) } })
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, sessionManager })
`
    )
    const backend = await open()
    const pid = (await pids()).at(-1)!
    process.kill(pid, 'SIGKILL')
    await stopped(pid)

    await vi.waitFor(() => expect(backend.clear()).rejects.toThrow('The custom session manager owns this session.'))
  })

  it.each([
    ['restarts for a model without the chosen effort', "'bedrock/us.openai.gpt-6.1-sol'", 'high', 'max', 'restart'],
    ['keeps an own model object', "new BedrockModel({ modelId: 'us.openai.gpt-6.3-astra' })", 'off', undefined, 'live'],
  ])('%s', async (_, model, effort, chosen, mode) => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { BedrockModel } from '@strands-agents/sdk'
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, model: ${model}, effort: '${effort}' })
`
    )
    const backend = await open()
    if (chosen) await backend.setEffort(chosen)
    expect(backend.modelChangeMode('bedrock/us.openai.gpt-5.5')).toBe(mode)
  })

  it('keeps an own model object after /clear, in a fork and in an opened session', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { ScriptedToolModel } from ${SCRIPTED_MODEL}
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, effort: 'high', model: new ScriptedToolModel() })
`
    )
    const cleared = await open()
    await cleared.clear()
    const forked = await open({ freshSession: true, seed: await cleared.captureFork() })
    const opened = await open({ selection: cleared.modelSelection(), restoreSeedMessages: false })
    for (const backend of [cleared, forked, opened]) expect(await answer(backend, 'hello')).toContain('hello')
  }, 30_000)

  it('replaces complete source generations and preserves binary messages without loading them in the parent', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'v0'\n")
    const authored = source()
    await writeFile(project().entrypoint, authored)
    const bytes = new Uint8Array(1024 * 1024).fill(91)
    const message = new Message({ role: 'user', content: [new ImageBlock({ format: 'png', source: { bytes } })] })
    const backend = await open({ seed: { model: defaults.model, thinking: 'off', messages: [message.toJSON()] } })
    let previous = (await pids()).at(-1)!
    expect(previous).not.toBe(process.pid)
    for (let generation = 1; generation <= 5; generation++) {
      await writeFile(join(root, 'value.ts'), `export const value = 'v${generation}'\n`)
      await backend.restartModel(defaults.model)
      await stopped(previous)
      const observed = await pids()
      previous = observed.at(-1)!
      expect(new Set(observed).size).toBe(generation + 1)
      expect(backend.info().description).toBe(`v${generation}`)
      expect((await backend.captureFork()).messages).toEqual([message.toJSON()])
    }
    expect(await readFile(project().entrypoint, 'utf8')).toBe(authored)
    await backend.dispose()
    await stopped(previous)
  }, 60_000)

  it('answers a quick question while a turn runs', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'v0'\n")
    const waiting: ServerResponse[] = []
    const server = createServer((_request, response) => waiting.push(response))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      await writeFile(project().entrypoint, source(`http://127.0.0.1:${port}`))
      const backend = await open()
      const turn = answer(backend, 'blocked')
      await vi.waitFor(() => expect(waiting).toHaveLength(1))
      const seen: string[] = []

      const reply = await backend.answerQuickQuestion('redirect?', new AbortController().signal, (text) =>
        seen.push(text)
      )

      expect(reply).toMatch(/;v0;blocked[^]*\|redirect\?$/)
      expect(seen.at(-1)).toBe(reply)
      const stopped = new AbortController()
      const asked = backend.answerQuickQuestion('wait', stopped.signal, () => {})
      await vi.waitFor(() => expect(waiting).toHaveLength(2))
      stopped.abort()
      await expect(asked).rejects.toThrow()
      waiting[0]!.end()
      const answered = await turn
      expect(answered).toContain(';v0;blocked')
      expect(answered).not.toContain('redirect?')
      expect((await backend.captureConversation()).data.messages).toHaveLength(2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }, 30_000)

  it('says why the agent stopped', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { ScriptedToolModel } from ${SCRIPTED_MODEL}
console.error('loaded 3 frogs')
const model = new ScriptedToolModel(() => {
  console.error('missing DATABASE_URL')
  process.exit(3)
})
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, effort: 'auto', model })
`
    )
    const backend = await open()
    await expect(answer(backend, 'hello')).rejects.toThrow('TypeScript agent exited (3). missing DATABASE_URL')
  })

  it('shouldLeaveTheDevWorkspaceOutOfExportsWhenItIsInsideTheProject', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'exported'\n")
    await writeFile(project().entrypoint, source())
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, project().entrypoint)
    await writeFile(join(directory, 'tmp', 'sentinel.txt'), 'WORKSPACE SENTINEL')
    const archiveDirectory = await mkdtemp(join(tmpdir(), 'strands-dev-export-'))
    const archive = join(archiveDirectory, 'agent.zip')
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = {
      args: parseArgs(['dev', '--workspace', directory]),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    }
    const chat = await createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), vi.fn())
    try {
      await chat.submit(`/export typescript "${archive}"`)

      const names = Object.keys(unzipSync(await readFile(archive)))
      expect(names.some((name) => name.endsWith('value.ts'))).toBe(true)
      expect(names.filter((name) => name.includes('strands-dev'))).toEqual([])
    } finally {
      await chat.dispose()
      await rm(archiveDirectory, { recursive: true, force: true })
    }
  }, 30000)

  it.each([
    ['TheBoundEntrypoint', 'agent.ts', false],
    ['AnotherEntrypoint', 'other.ts', true],
  ])(
    'shouldResumeTheDevSessionInItsWorkspaceWhenItRuns%s',
    async (_case, file, keepsAgent) => {
      const agentSource = `import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness(${JSON.stringify({ ...defaults, session: true, name: 'Dev' })})\n`
      await writeFile(project().entrypoint, agentSource)
      await writeFile(join(root, 'other.ts'), agentSource)
      const directory = join(root, 'strands-dev')
      await bindExistingAgent(directory, project().entrypoint)
      const entrypoint = join(root, file)
      const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
      const options = {
        args: parseArgs(['dev', '--workspace', directory, '--agent', entrypoint]),
        cwd: root,
        initialWorkspace: root,
        mcpPaths: [],
        mcpStrictPaths: [],
      }

      const chat = await createTypescriptChat(entrypoint, config, options, AbortSignal.timeout(30000), vi.fn())

      try {
        expect(chat.resumeSession?.devWorkspace).toBe(await realpath(directory))
        expect(chat.resumeSession?.agentProject).toBe(keepsAgent ? await realpath(entrypoint) : undefined)
      } finally {
        await chat.dispose()
      }
    },
    30000
  )

  it('shouldOfferOnlyTheDevCommandsAndNotTheDevSkillsWhenADevChatListsSlashCommands', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness(${JSON.stringify({ ...defaults, name: 'Dev' })})\n`
    )
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, project().entrypoint)
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = {
      args: parseArgs(['dev', '--workspace', directory, '--agent', project().entrypoint]),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    }
    const devSkills = ['background-evals', 'strands-evals']

    const chat = await createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), vi.fn())
    const listed = (input: string): string[] => chat.commandAssistance(input)?.completions.map(({ name }) => name) ?? []

    try {
      await chat.submit('/skills')
      await vi.waitFor(() => expect(chat.getSnapshot().panel?.title).toMatch(/^Skills \(\d+\)$/))
      expect(chat.getSnapshot().panel?.rows.map(({ label }) => label)).toEqual(expect.arrayContaining(devSkills))
      expect(listed('/')).toEqual(expect.arrayContaining(['experiment', 'optimize']))
      expect(listed('/')).not.toContain('evaluate')
      expect(listed('/').filter((name) => devSkills.includes(name))).toEqual([])
      expect(listed('/opt')).toEqual(['optimize'])
      expect(chat.commandTokens('/background-evals')[0]?.token).toBeUndefined()
    } finally {
      await chat.dispose()
    }
  }, 30000)

  it('shouldOfferTheStrandsDevWorkspaceInSettingsWhenADevChatOpensThem', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'\nexport const agent = await createHarness(${JSON.stringify({ ...defaults, name: 'Dev' })})\n`
    )
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, project().entrypoint)
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = {
      args: parseArgs(['dev', '--workspace', directory, '--agent', project().entrypoint]),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    }

    const chat = await createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), vi.fn())

    try {
      await chat.submit('/settings')
      expect(chat.getSnapshot().panel?.kind).toBe('settings')
      expect(chat.getSnapshot().panel?.filters?.map(({ id }) => id)).toContain('settings:Workspace')
      expect(await chat.activatePanelRow({ label: '', description: '', value: 'settings:Workspace' })).toBe(true)
      expect(chat.getSnapshot().panel?.rows.map(({ value }) => value)).toEqual(
        expect.arrayContaining(['workspace:edit', 'autoOptimize', 'autoAcceptOptimizationResults'])
      )
    } finally {
      await chat.dispose()
    }
  }, 30000)

  it('shouldTurnOffTheCustomSessionManagerWhenADevChatOpensTheAgent', async () => {
    const ownSessions = join(root, 'own-sessions')
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { FileStorage, Model, SessionManager } from '@strands-agents/sdk'
class LocalModel extends Model {
  getConfig() { return { modelId: 'local', contextWindowLimit: 10000 } }
  updateConfig() {}
  async *stream() {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'local answer' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}
const sessionManager = new SessionManager({ sessionId: 'own', storage: { snapshot: new FileStorage(${JSON.stringify(ownSessions)}) }, saveLatestOn: 'message' })
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, name: 'Dev', sessionManager })
agent.model = new LocalModel()
`
    )
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, project().entrypoint)
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = {
      args: parseArgs(['dev', '--workspace', directory, '--agent', project().entrypoint]),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    }
    const chat = await createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), vi.fn())

    try {
      await chat.submit('hello')

      expect(chat.getSnapshot().notices.map(({ text }) => text)).toContain(
        'Dev deactivated the custom session manager of this agent in this chat. Thus the chat cannot write into the stores of the agent. Dev does not save this chat.'
      )
      expect(JSON.stringify(chat.getSnapshot().completedTurns)).toContain('local answer')
      expect(existsSync(ownSessions)).toBe(false)
    } finally {
      await chat.dispose()
    }
  }, 30000)

  it('shouldShowTheFailedMessageAgainWhenADevChatResumesItsSession', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { Model } from '@strands-agents/sdk'
class ExpiredModel extends Model {
  getConfig() { return { modelId: 'local', contextWindowLimit: 10000 } }
  updateConfig() {}
  async *stream() {
    throw new Error('The security token included in the request is expired')
  }
}
export const agent = await createHarness(${JSON.stringify({ ...defaults, name: 'Dev', session: true })})
agent.model = new ExpiredModel()
`
    )
    const directory = join(root, 'strands-dev')
    await bindExistingAgent(directory, project().entrypoint)
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = (...extra: string[]) => ({
      args: parseArgs(['dev', '--workspace', directory, '--agent', project().entrypoint, ...extra]),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    })
    const first = await createTypescriptChat(
      project().entrypoint,
      config,
      options(),
      AbortSignal.timeout(30000),
      vi.fn()
    )
    const session = await (async (): Promise<string> => {
      try {
        await first.submit('refund my order')
        expect(first.getSnapshot().completedTurns.at(-1)).toMatchObject({ prompt: 'refund my order', status: 'error' })
        return first.getSnapshot().runtime.session
      } finally {
        await first.dispose()
      }
    })()

    const resumed = await createTypescriptChat(
      project().entrypoint,
      config,
      options('--session-id', session),
      AbortSignal.timeout(30000),
      vi.fn()
    )

    try {
      expect(resumed.getSnapshot().completedTurns).toContainEqual(
        expect.objectContaining({
          prompt: 'refund my order',
          status: 'error',
          recoveryHint: 'The conversation does not include this message. Send it again to retry.',
        })
      )
    } finally {
      await resumed.dispose()
    }
  }, 60000)

  it('keeps the old process usable after a replacement evaluates and fails', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'original'\n")
    const authored = source()
    await writeFile(project().entrypoint, authored)
    const backend = await open()
    const original = (await pids())[0]!
    expect(await answer(backend, 'first')).toContain(`PID=${original};original;first`)
    await writeFile(join(root, 'value.ts'), "export const value = 'rejected'\n")
    await writeFile(project().entrypoint, authored + "\nthrow new Error('replacement rejected')\n")
    await expect(backend.restartModel(defaults.model)).rejects.toThrow('replacement rejected')
    const failed = (await pids()).at(-1)!
    expect(failed).not.toBe(original)
    await stopped(failed)
    expect(() => process.kill(original, 0)).not.toThrow()
    expect(backend.info().description).toBe('original')
    expect(await answer(backend, 'second')).toContain(`PID=${original};original;first|second`)
  }, 15000)

  it.each(['idle', 'blocked'] as const)(
    'flushes buffered memory before %s child disposal completes',
    async (state) => {
      const flushed = join(root, 'flushed.json')
      const blocked = join(root, 'blocked')
      await writeFile(
        project().entrypoint,
        `
import { writeFileSync } from 'node:fs'
import { createHarness } from '@strands-agents/harness'
import { Model, MemoryManager, IntervalTrigger } from '@strands-agents/sdk'
writeFileSync(${JSON.stringify(join(root, 'pids'))}, String(process.pid))
class LocalModel extends Model {
  getConfig() { return { modelId: ${JSON.stringify(defaults.model.slice('bedrock/'.length))}, contextWindowLimit: 10000 } }
  updateConfig() {}
  async *stream(messages) {
    if (messages.some(message => message.content.some(block => block.text === 'blocked'))) {
      writeFileSync(${JSON.stringify(blocked)}, 'started')
      await new Promise(() => {})
    }
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'startup reply' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}
const memory = new MemoryManager({ injection: false, searchToolConfig: false, stores: [{
  name: 'buffered', writable: true, extraction: { trigger: new IntervalTrigger({ turns: 100 }) },
  async search() { return [] },
  async addMessages(messages) {
    await new Promise(resolve => setTimeout(resolve, 1800))
    writeFileSync(${JSON.stringify(flushed)}, JSON.stringify(messages.map(message => ({
      role: message.role, text: message.content[0].text
    }))))
  }
}] })
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, model: new LocalModel(), memory })
await agent.invoke('startup request')
`
      )
      const backend = await open()
      const pid = (await pids())[0]!
      let running: Promise<unknown> | undefined
      if (state === 'blocked') {
        running = answer(backend, 'blocked').catch((error: unknown) => error)
        await vi.waitFor(async () => expect(await readFile(blocked, 'utf8')).toBe('started'))
      }
      await backend.dispose()
      await running
      expect(JSON.parse(await readFile(flushed, 'utf8'))).toEqual([
        { role: 'user', text: 'startup request' },
        { role: 'assistant', text: 'startup reply' },
        ...(state === 'blocked' ? [{ role: 'user', text: 'blocked' }] : []),
      ])
      await stopped(pid)
    },
    15000
  )

  it('shouldKeepTheContinuedConversationWhenAForkIsNewerAtReload', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'roster'\n")
    await writeFile(project().entrypoint, source(undefined, true))
    const saved = await open()
    await answer(saved, 'earlier')
    const savedSession = saved.sessionId!
    await saved.dispose()
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = {
      args: parseArgs(['--continue']),
      cwd: root,
      initialWorkspace: root,
      mcpPaths: [],
      mcpStrictPaths: [],
    }
    const openChat = (captured?: ChatConversations): ReturnType<typeof createTypescriptChat> =>
      createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), vi.fn(), captured)
    const chat = await openChat()
    let reloaded: Awaited<ReturnType<typeof createTypescriptChat>> | undefined
    try {
      expect(chat.backend.info?.().sessionId).toBe(savedSession)
      await chat.submit('/fork')
      await chat.submit('newer')
      const captured = await chat.captureConversations()
      reloaded = await openChat(captured)
      const sessions = (await reloaded.captureConversations()).entries.map(({ conversation }) => conversation.session)
      expect(sessions[0]?.sessionId).toBe(savedSession)
      expect(sessions[1]?.sessionId).toBe(captured.entries[1]!.conversation.session!.sessionId)
    } finally {
      await Promise.all([chat.dispose(), reloaded?.dispose()])
    }
  }, 60_000)

  it('forks, resumes and reloads a real process roster with session provenance', async () => {
    await writeFile(join(root, 'value.ts'), "export const value = 'roster'\n")
    await writeFile(project().entrypoint, source(undefined, true))
    const saved = await open()
    await answer(saved, 'target only')
    const savedSession = saved.sessionId!
    await saved.dispose()
    const config = CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false })
    const options = { args: parseArgs([]), cwd: root, initialWorkspace: root, mcpPaths: [], mcpStrictPaths: [] }
    const setup = vi.fn()
    const first = await createTypescriptChat(project().entrypoint, config, options, AbortSignal.timeout(30000), setup)
    let reloaded: Awaited<ReturnType<typeof createTypescriptChat>> | undefined
    try {
      const primary = first.backend as TypescriptBackend
      await first.submit('primary history')
      expect(first.getSnapshot().completedTurns.at(-1)?.status).toBe('complete')
      const primarySeed = await primary.captureFork()
      expect(primarySeed.stash).toMatchObject({ fixture: { marker: 'from primary' } })
      await first.submit('/fork')
      const fork = first.backend as TypescriptBackend
      expect(fork).not.toBe(primary)
      expect(fork.sessionId).not.toBe(primary.sessionId)
      expect(await fork.captureFork()).toMatchObject({ messages: primarySeed.messages, stash: primarySeed.stash })
      expect(fork.modelSelection()).toEqual(primary.modelSelection())
      await first.submit('fork history')
      await first.submit('/sessions')
      const row = first.getSnapshot().panel?.rows.find((candidate) => candidate.label === savedSession)
      expect(row).toBeDefined()
      expect(await first.activatePanelRow(row!)).toBe(true)
      const resumed = first.backend as TypescriptBackend
      expect(resumed.sessionId).toBe(savedSession)
      const resumedMessages = JSON.stringify((await resumed.captureFork()).messages)
      expect(resumedMessages).toContain('target only')
      expect(resumedMessages).not.toContain('fork history')
      expect(resumed.modelSelection()).toEqual(fork.modelSelection())
      const captured = await first.captureConversations()
      expect(captured.entries).toHaveLength(3)
      const oldPids = (await pids()).slice(1)
      await writeFile(join(root, 'value.ts'), "export const value = 'reloaded'\n")
      reloaded = await createTypescriptChat(
        project().entrypoint,
        config,
        options,
        AbortSignal.timeout(30000),
        setup,
        captured
      )
      const restored = await reloaded.captureConversations()
      expect(restored.activeId).toBe(captured.activeId)
      expect(
        restored.entries.map(({ id, title, conversation }) => ({
          id,
          title,
          session: conversation.session,
          selection: conversation.sourceSelection,
        }))
      ).toEqual(
        captured.entries.map(({ id, title, conversation }) => ({
          id,
          title,
          session: conversation.session,
          selection: conversation.sourceSelection,
        }))
      )
      expect(reloaded.backend.info?.().description).toBe('reloaded')
      await first.dispose()
      await Promise.all(oldPids.map(stopped))
      await reloaded.submit('after reload')
      expect(reloaded.getSnapshot().completedTurns.at(-1)?.status).toBe('complete')
    } finally {
      await Promise.all([first.dispose(), reloaded?.dispose()])
    }
  }, 60_000)

  it.each(['cancel', 'dispose'] as const)(
    'stops a pending replacement before its first model invocation on %s',
    async (ending) => {
      let reached!: () => void
      const requested = new Promise<void>((resolve) => {
        reached = resolve
      })
      const server = createServer(() => reached())
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected local server address')
      let backend: TypescriptBackend | undefined
      try {
        await writeFile(join(root, 'value.ts'), "export const value = 'replacement'\n")
        const authored = source()
        await writeFile(project().entrypoint, authored)
        backend = await open()
        const original = (await pids())[0]!
        await writeFile(
          project().entrypoint,
          authored.replace('export const agent', `await fetch('http://127.0.0.1:${address.port}');\nexport const agent`)
        )
        await backend.setEffort('high')
        const pending = answer(backend, 'must not invoke').catch((error: unknown) => error)
        await Promise.race([
          requested,
          pending.then((result) => {
            throw new Error(`Replacement did not reach gate: ${String(result)}`)
          }),
        ])
        const candidate = (await pids()).at(-1)!
        expect(candidate).not.toBe(original)
        if (ending === 'cancel') backend.cancel()
        else await backend.dispose()
        expect(await pending).toBeInstanceOf(Error)
        await stopped(candidate)
        if (ending === 'cancel') {
          expect(() => process.kill(original, 0)).not.toThrow()
          expect(JSON.stringify((await backend.captureFork()).messages)).not.toContain('must not invoke')
        } else await stopped(original)
      } finally {
        await backend?.dispose()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    },
    15000
  )

  it.each(['consumed', 'drained', 'disposed'] as const)(
    'settles real steering and pending stream work when %s',
    async (ending) => {
      let reached!: (response: ServerResponse) => void
      const requested = new Promise<ServerResponse>((resolve) => {
        reached = resolve
      })
      const server = createServer((_request, response) => reached(response))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected local server address')
      let backend: TypescriptBackend | undefined
      try {
        await writeFile(join(root, 'value.ts'), "export const value = 'steering'\n")
        await writeFile(project().entrypoint, source(`http://127.0.0.1:${address.port}`))
        backend = await open()
        const pid = (await pids())[0]!
        const running = answer(backend, 'blocked').catch((error: unknown) => error)
        const response = await Promise.race([
          requested,
          running.then((result) => {
            throw new Error(`Model did not reach gate: ${String(result)}`)
          }),
        ])
        const consumed = vi.fn()
        const peerMessage = { from: { id: 'agent-2', name: 'Reviewer' }, body: 'Tests pass.' }
        // Text of the user cuts the answer off, so only the message of another agent waits.
        expect(backend.queueSteering(ending === 'drained' ? peerMessage : 'redirect', consumed)).toBe(true)
        if (ending === 'consumed') {
          expect(backend.queueSteering(peerMessage, consumed)).toBe(true)
          response.end('ready')
          await running
          expect(consumed).toHaveBeenCalledTimes(2)
          expect(await backend.drainSteering()).toEqual([])
          const { messages } = await backend.captureFork()
          expect(messages.flatMap(({ metadata }) => readPeerMessageMetadata(metadata?.custom))).toEqual([peerMessage])
        } else if (ending === 'drained') {
          expect(await backend.drainSteering()).toEqual([peerMessage])
          backend.cancel()
          response.end('ready')
          await running
          expect(consumed).not.toHaveBeenCalled()
          expect(await backend.drainSteering()).toEqual([])
          expect(await answer(backend, 'redirect')).toContain('redirect')
        } else {
          await backend.dispose()
          await running
          await stopped(pid)
          expect(consumed).not.toHaveBeenCalled()
        }
      } finally {
        await backend?.dispose()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    },
    15000
  )

  it('says that an authored agent kept the input of a failed turn', async () => {
    await writeFile(
      project().entrypoint,
      `import { createHarness } from '@strands-agents/harness'
import { tool } from '@strands-agents/sdk'
import { ScriptedToolModel } from ${SCRIPTED_MODEL}
let calls = 0
class LocalModel extends ScriptedToolModel {
  async *stream(messages) {
    if (++calls === 3) throw new Error('provider unavailable')
    yield* super.stream(messages)
  }
}
const slow = tool({ name: 'slow', description: 'slow', inputSchema: { type: 'object', properties: {} }, callback: () => new Promise(() => {}) })
export const agent = await createHarness({ ...${JSON.stringify(defaults)}, model: new LocalModel(), tools: [slow], retryStrategy: null, backgroundTasks: { always: ['slow'] } })
`
    )
    const backend = await open()
    try {
      await backend.setPermissionMode('bypassPermissions')
      for await (const _event of backend.stream('[{"tool":"slow"}]')) void _event
      const from = { id: 'agent-2', name: 'Reviewer' }
      const waiting = ['Parser is ready.', 'Tests pass.'].map((body) => ({ from, body }))
      const error: unknown = await backend
        .streamPeer(...waiting)
        .next()
        .catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(InputKeptError)
      const { messages } = await backend.captureFork()
      expect(messages.flatMap((item) => readPeerMessageMetadata(item.metadata?.custom))).toEqual(waiting)
    } finally {
      await backend.dispose()
    }
  }, 15000)
})

describe('interventions', () => {
  const run = promisify(execFile)
  const source = (path: string): string => JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href)

  const authored = (interventions: string): string => `
  import { createHarness } from '@strands-agents/harness'
  import { tool } from '@strands-agents/sdk'
  import { ScriptedToolModel } from ${JSON.stringify(new URL('../fixtures/scripted-tool-model.ts', import.meta.url).href)}

  const status = tool({
    name: 'status',
    description: 'Record a call.',
    inputSchema: { type: 'object', properties: {} },
    callback: () => { globalThis.ran.push('status'); return 'ran' },
  })
  export const agent = await createHarness({
    model: new ScriptedToolModel(), effort: 'off', caching: false, builtinTools: [], builtinPlugins: [], memory: false,
    session: { dir: './sessions' }, skills: false, contextManager: false, backgroundTasks: false, printer: false, tools: [status],
    interventions: '${interventions}',
  })
  `

  /** Opens a session, edits the file, and opens a second session. Each one reports its questions and whether it ran. */
  const CLIENTS = {
    acp: `
  const { AcpService } = await import(${source('cli/acp.ts')})
  const service = new AcpService(options, { buildAgent })
  const client = {
    notify: async () => {},
    request: async () => { asked++; return { outcome: { outcome: 'selected', optionId: 'deny' } } },
  }
  dispose = () => service.dispose()
  send = async (text) => {
    const { sessionId } = await service.newSession({ cwd: project.root, mcpServers: [] }, client)
    await service.prompt({ sessionId, prompt: [{ type: 'text', text }] }, client)
  }
  `,
    chat: `
  const { createInteractiveRuntime } = await import(${source('agent/runtime.ts')})
  const { CliConfigStore } = await import(${source('config/store.ts')})
  const runtime = await createInteractiveRuntime({
    cwd: project.root,
    project,
    agentOptions: options,
    // A rebuild names its model, which would replace the scripted one.
    buildAgent: (built, prepare) => buildAgent({ ...built, model: options.model }, prepare),
    sessionRoot: project.root + '/catalog',
    config: CliConfigStore.memory(
      { mode: 'bypassPermissions' }, { mcpDiscovery: false, skillDiscovery: false, agentMessaging: false }
    ),
  })
  dispose = () => runtime.dispose()
  send = async (text) => {
    const { backend } = await runtime.createBackend({
      workspace: project.root, sessionDirectory: project.root + '/sessions', peerEndpointId: 'chat',
    })
    backend.watchPermissions((request) => {
      if (!request) return
      asked++
      backend.respondPermission(request.id, 'deny')
    })
    for await (const _event of backend.stream(text)) void _event
  }
  `,
  }

  describe('interventions of an authored TypeScript file that is edited', { timeout: 30_000 }, () => {
    let root: string

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'strands-source-interventions-')))
      await writeFile(join(root, 'package.json'), '{"type":"module"}')
    })

    afterEach(() => rm(root, { recursive: true, force: true }))

    async function edit(
      client: keyof typeof CLIENTS,
      before: string,
      after: string,
      flags: string[] = []
    ): Promise<{ asked: number; ran: number }[]> {
      const entrypoint = join(root, 'agent.ts')
      await writeFile(entrypoint, authored(before))
      const { stdout } = await run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx/esm'),
          '--input-type=module',
          '--eval',
          `
  import { writeFile } from 'node:fs/promises'
  const { invocationAgentForRun } = await import(${source('cli/invocation.ts')})
  const { parseArgs } = await import(${source('cli/arguments.ts')})
  const { CliConfigStore: Store } = await import(${source('config/store.ts')})
  const project = ${JSON.stringify({ root, entrypoint, language: 'typescript' })}
  const args = parseArgs(${JSON.stringify(['--agent', entrypoint, ...flags])})
  const { options, buildAgent } = await invocationAgentForRun(args, Store.memory())
  let asked = 0
  let send, dispose
  globalThis.ran = []
  ${CLIENTS[client]}
  const turn = async () => {
    asked = 0
    globalThis.ran = []
    await send(JSON.stringify([{ tool: 'status' }]))
    return { asked, ran: globalThis.ran.length }
  }
  const turns = [await turn()]
  await writeFile(project.entrypoint, ${JSON.stringify(authored(after))})
  turns.push(await turn())
  console.log(JSON.stringify(turns))
  await dispose()
  process.exit(0)
  `,
        ],
        { cwd: root, env: { ...process.env, DO_NOT_TRACK: '1' } }
      )
      return JSON.parse(stdout.trim().split('\n').at(-1)!) as { asked: number; ran: number }[]
    }

    it.each(Object.keys(CLIENTS) as (keyof typeof CLIENTS)[])('asks once the file says so: %s', async (client) => {
      expect(await edit(client, 'off', 'ask')).toEqual([
        { asked: 0, ran: 1 },
        { asked: 1, ran: 0 },
      ])
    })

    it('keeps the policy of the command line, also when the file had the same one', async () => {
      expect(await edit('chat', 'ask', 'off', ['--interventions', 'ask'])).toEqual([
        { asked: 1, ran: 0 },
        { asked: 1, ran: 0 },
      ])
    })
  })
})
