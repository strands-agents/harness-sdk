import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  Agent,
  type BackgroundTasksConfig,
  type BaseModelConfig,
  BeforeModelCallEvent,
  FileStorage as SessionFileStorage,
  type InterventionHandler,
  McpClient,
  MemoryManager,
  Message,
  Model,
  ModelRouter,
  type ModelStreamEvent,
  type Plugin,
  SessionManager,
  TextBlock,
  Tool,
  tool,
  type ToolContext,
} from '@strands-agents/sdk'
// harness-ts installs the SDK from its lockfile, which predates the './context-manager' subpath
// and the archive rename, so these stay on names both versions resolve.
import { ContextManager } from '@strands-agents/sdk/experimental'
import { AgentSpec } from '@strands-agents/sdk/multiagent'
import { InMemoryStorage } from '@strands-agents/sdk/storage'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore'
import { DockerSandbox } from '@strands-agents/sdk/sandbox/docker'
import { makeFileEditor } from '@strands-agents/sdk/vended-tools/file-editor'
import { makeShell } from '@strands-agents/sdk/vended-tools/shell'
import { makeSubagent } from '@strands-agents/sdk/vended-tools/subagent'
import { AgentSkills } from '@strands-agents/sdk/vended-plugins/skills'
import { HumanInTheLoop } from '@strands-agents/sdk/vended-interventions/hitl'
import { z } from 'zod'

import { createHarness } from '../src/agent.js'
import { HARNESS_CONTRACT } from '../src/prompt.js'
import { configureLogging, resetWarnOnce } from '../src/logging.js'
import { makeProgrammaticToolCaller } from '../src/tools/programmatic-tool-caller.js'
import { buildDefaultSubagent } from '../src/builtin-tools.js'
import { DEFAULT_SUBAGENT_MAX_DEPTH } from '../src/defaults.js'
import { exaWebSearch } from '../src/tools/web-search.js'
import type { HarnessAgentOptions } from '../src/agent.js'
import { extractionModel, storeOf } from './memory-internals.js'

// Wrap the configurable built-ins' factories so tests can see the config each was built with.
vi.mock('@strands-agents/sdk/vended-tools/shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@strands-agents/sdk/vended-tools/shell')>()
  return { ...actual, makeShell: vi.fn(actual.makeShell) }
})
vi.mock('../src/tools/programmatic-tool-caller.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/tools/programmatic-tool-caller.js')>()
  return { ...actual, makeProgrammaticToolCaller: vi.fn(actual.makeProgrammaticToolCaller) }
})
vi.mock('@strands-agents/sdk/vended-tools/subagent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@strands-agents/sdk/vended-tools/subagent')>()
  return { ...actual, makeSubagent: vi.fn(actual.makeSubagent) }
})
vi.mock('../src/tools/web-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/tools/web-fetch.js')>()
  return { ...actual, makeWebFetch: vi.fn(actual.makeWebFetch) }
})

const sampleTool = tool({
  name: 'sample_tool',
  description: 'A sample tool.',
  inputSchema: z.object({ x: z.string() }),
  callback: ({ x }) => x,
})

function toolNames(agent: Agent): string[] {
  return agent.tools.map((t) => t.name)
}

function conversationManagerName(agent: Agent): string | undefined {
  return (agent as unknown as { _conversationManager?: object })._conversationManager?.constructor?.name
}

function plugins(agent: Agent): Plugin[] {
  const registry = (agent as unknown as { _pluginRegistry: { _plugins: Map<string, Plugin>; _pending?: Plugin[] } })
    ._pluginRegistry
  return [...registry._plugins.values(), ...(registry._pending ?? [])]
}

function skills(agent: Agent): AgentSkills[] {
  return plugins(agent).filter((p): p is AgentSkills => p instanceof AgentSkills)
}

function backgroundTaskPolicy(agent: Agent): ReadonlyMap<string, string> | undefined {
  return (
    plugins(agent).find((plugin) => plugin.name === 'strands:background-tasks') as
      { _policy: ReadonlyMap<string, string> } | undefined
  )?._policy
}

function interventionHandlers(agent: Agent): InterventionHandler[] {
  return (agent as unknown as { _interventionRegistry: { handlers: InterventionHandler[] } })._interventionRegistry
    .handlers
}

function writeSkill(skillsDir: string, name: string): void {
  const skill = join(skillsDir, name)
  mkdirSync(skill, { recursive: true })
  writeFileSync(
    join(skill, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A ${name} skill.\n---\nDo the ${name} thing.\n`
  )
}

const LARGE_RESULT = Array.from({ length: 400 }, (_, lineIndex) => `Line ${lineIndex}: quarterly budget notes.`).join(
  '\n'
)

const readLargeTool = tool({
  name: 'read_large',
  description: 'Read a large document.',
  inputSchema: z.object({}),
  callback: () => LARGE_RESULT,
})

/** Calls `read_large`, then `retrieve_context` on the archive reference it gets back, recording each tool result. */
class RetrievingModel extends Model {
  readonly seenToolResults: string[] = []
  private _config: BaseModelConfig = { modelId: 'retrieving-model', contextWindowLimit: 1_000_000 }

  updateConfig(modelConfig: BaseModelConfig): void {
    this._config = { ...this._config, ...modelConfig }
  }

  getConfig(): BaseModelConfig {
    return this._config
  }

  async *stream(messages: Message[]): AsyncGenerator<ModelStreamEvent> {
    const toolResult = messages.at(-1)?.content.find((block) => block.type === 'toolResultBlock')
    if (toolResult === undefined) {
      yield* this._toolUse('read_large', {})
      return
    }
    const resultText = toolResult.content
      .map((item) => (item.type === 'textBlock' ? item.text : JSON.stringify(item)))
      .join('\n')
    this.seenToolResults.push(resultText)
    const reference = /\[ref: ([^\]\s]+)\]/.exec(resultText)?.[1]
    if (this.seenToolResults.length === 1 && reference !== undefined) {
      yield* this._toolUse('retrieve_context', { reference })
      return
    }
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'done' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }

  private async *_toolUse(name: string, input: object): AsyncGenerator<ModelStreamEvent> {
    const toolUseId = `tooluse-${this.seenToolResults.length}`
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId } }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(input) } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
  }
}

/** Answers every call with one text block and counts the calls. */
class RecordingModel extends Model {
  calls = 0
  private _config: BaseModelConfig

  constructor(contextWindowLimit: number) {
    super()
    this._config = { modelId: 'recording', contextWindowLimit }
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this._config = { ...this._config, ...modelConfig }
  }

  getConfig(): BaseModelConfig {
    return this._config
  }

  async *stream(): AsyncGenerator<ModelStreamEvent> {
    this.calls += 1
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'summary' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = join(tmpdir(), `strands-test-${tempDirs.length}-${process.pid}`)
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  resetWarnOnce()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('createHarness', () => {
  it('builds an agent with the default configuration', async () => {
    const agent = await createHarness()
    expect(agent).toBeInstanceOf(Agent)
    for (const name of ['shell', 'read', 'write', 'edit', 'web_fetch']) {
      expect(toolNames(agent)).toContain(name)
    }
    expect(agent.systemPrompt).toBe(HARNESS_CONTRACT)
    expect(agent.contextManager).toBeInstanceOf(ContextManager)
  })

  it('attaches a ModelRouter through the model parameter', async () => {
    const defaultModel = new BedrockModel({ modelId: 'fast' })
    const router = new ModelRouter([defaultModel, new BedrockModel({ modelId: 'deep' })])

    const agent = await createHarness({ model: router })

    expect((agent as unknown as { _modelRouter: unknown })._modelRouter).toBe(router)
    expect(agent.model).toBe(defaultModel)
  })

  it('defaults auxModel to the small model of the main provider', async () => {
    const agent = await createHarness()
    expect(agent.auxModel.getConfig().modelId).toBe('global.anthropic.claude-haiku-4-5-20251001-v1:0')
    expect(agent.auxModel).not.toBe(agent.model)
    const anthropic = await createHarness({ model: 'anthropic/claude-opus-4-5-20251101' })
    expect(anthropic.auxModel.getConfig().modelId).toBe('claude-haiku-4-5-20251001')
  })

  it.each(['auto', 'agentic'] as const)('runs %s context summarization on the main model', async (contextManager) => {
    // A small main window so 'auto' compacts on the next turn; 'agentic' summarizes when the model calls the tool.
    const main = new RecordingModel(4_000)
    const aux = new RecordingModel(200_000)
    const agent = await createHarness({
      model: main,
      auxModel: aux,
      contextManager,
      builtinTools: [],
      memory: false,
      session: false,
      printer: false,
    })
    for (let i = 0; i < 16; i++) {
      const text = `turn ${i} ` + 'word '.repeat(200)
      agent.messages.push(new Message({ role: i % 2 === 0 ? 'user' : 'assistant', content: [new TextBlock(text)] }))
    }
    if (contextManager === 'agentic') {
      const result = await agent.tool.summarize_context!.invoke({ keepRecent: 2 }, { recordDirectToolCall: false })
      expect(JSON.stringify(result.content)).toContain('Summarized')
    } else {
      await agent.invoke('next')
    }
    expect(agent.messages.length).toBeLessThan(16)
    expect(main.calls).toBeGreaterThan(0)
    expect(aux.calls).toBe(0)
  })

  it('gives the auxModel only to the harness side calls in agentic mode', async () => {
    const { makeWebFetch } = await import('../src/tools/web-fetch.js')
    const aux = new BedrockModel({ modelId: 'us.amazon.nova-lite-v1:0' })
    const agent = await createHarness({ auxModel: aux, contextManager: 'agentic', memory: { dir: makeTempDir() } })
    expect(agent.auxModel).toBe(agent.model)
    expect(extractionModel(agent.memoryManager as MemoryManager)).toBe(aux)
    expect(vi.mocked(makeWebFetch).mock.lastCall?.[0]?.model).toBe(aux)
  })

  it('still rejects a ModelRouter as auxModel in agentic mode', async () => {
    const router = new ModelRouter([new BedrockModel({ modelId: 'fast' }), new BedrockModel({ modelId: 'deep' })])
    await expect(createHarness({ auxModel: router as unknown as Model, contextManager: 'agentic' })).rejects.toThrow(
      /ModelRouter/
    )
  })

  it('sets no auxModel when null, so side calls follow the main model', async () => {
    const agent = await createHarness({ auxModel: null })
    expect(agent.auxModel).toBe(agent.model)
    const explicit = await createHarness({ auxModel: 'auto' })
    expect(explicit.auxModel.getConfig()).toEqual((await createHarness()).auxModel.getConfig())
  })

  it('accepts auxModel as a provider string or a Model instance', async () => {
    const fromString = await createHarness({ auxModel: 'openai/gpt-5-mini' })
    expect(fromString.auxModel.getConfig().modelId).toBe('gpt-5-mini')
    const aux = new BedrockModel({ modelId: 'us.amazon.nova-lite-v1:0' })
    const fromInstance = await createHarness({ auxModel: aux })
    expect(fromInstance.auxModel).toBe(aux)
  })

  it('leaves memory extraction and the web_fetch summarizer on auxModel unless web_fetch overrides it', async () => {
    const { makeWebFetch } = await import('../src/tools/web-fetch.js')
    const aux = new BedrockModel({ modelId: 'us.amazon.nova-lite-v1:0' })
    const agent = await createHarness({ auxModel: aux, memory: { dir: makeTempDir() } })
    expect(agent.auxModel).toBe(aux)
    expect(extractionModel(agent.memoryManager as MemoryManager)).toBeUndefined()
    expect(vi.mocked(makeWebFetch).mock.lastCall?.[0]?.model).toBeUndefined()

    const overridden = await createHarness({
      auxModel: aux,
      builtinTools: { web_fetch: { model: 'openai/gpt-5-mini' } },
    })
    expect(overridden.auxModel).toBe(aux)
    expect(vi.mocked(makeWebFetch).mock.lastCall?.[0]?.model?.getConfig().modelId).toBe('gpt-5-mini')
  })

  it('rejects a ModelRouter as auxModel like the SDK does', async () => {
    const router = new ModelRouter([new BedrockModel({ modelId: 'fast' }), new BedrockModel({ modelId: 'deep' })])
    await expect(createHarness({ auxModel: router as unknown as Model })).rejects.toThrow(/ModelRouter/)
  })

  it('forwards auxModel to subagent children, and a child with its own model re-resolves it', async () => {
    const aux = new BedrockModel({ modelId: 'us.amazon.nova-lite-v1:0' })
    await createHarness({ auxModel: aux })
    const builder = vi.mocked(makeSubagent).mock.lastCall?.[0].builder
    const child = await builder!(new AgentSpec({ name: 'go' }))
    expect(child.auxModel).toBe(aux)

    await createHarness()
    const rebuilder = vi.mocked(makeSubagent).mock.lastCall?.[0].builder
    const rerouted = await rebuilder!(new AgentSpec({ name: 'go', model: 'openai/gpt-5.6-sol' }))
    expect(rerouted.auxModel.getConfig().modelId).toBe('gpt-5.6-luna')
  })

  it('backgrounds the subagent and leaves other compatible tools agent-selectable', async () => {
    const agent = await createHarness()
    await agent.initialize()

    expect(toolNames(agent)).toContain('manage_background_task')
    expect([...backgroundTaskPolicy(agent)!]).toEqual([
      ['*', 'agentic'],
      ['subagent', 'always'],
    ])
  })

  it('uses the harness management tool name when the supplied name is undefined', async () => {
    const agent = await createHarness({
      // @ts-expect-error JavaScript callers can pass undefined explicitly.
      backgroundTasks: { manageToolName: undefined },
    })
    await agent.initialize()

    expect(toolNames(agent)).toContain('manage_background_task')
  })

  it('treats backgroundTasks true the same as the default', async () => {
    const agent = await createHarness({ backgroundTasks: true })

    expect([...backgroundTaskPolicy(agent)!]).toEqual([
      ['*', 'agentic'],
      ['subagent', 'always'],
    ])
  })

  it('keeps the subagent backgrounded under a custom policy', async () => {
    const agent = await createHarness({
      backgroundTasks: {
        manageToolName: 'task_admin',
        always: ['sample_tool', 'subagent'],
        never: ['*', 'subagent'],
        waitForCompletion: false,
      },
    })
    await agent.initialize()

    expect(toolNames(agent)).toContain('task_admin')
    expect([...backgroundTaskPolicy(agent)!]).toEqual([
      ['sample_tool', 'always'],
      ['subagent', 'always'],
      ['*', 'never'],
    ])
  })

  // https://github.com/strands-agents/harness-sdk/issues/5083
  it.each(['agentic', 'always', 'never'])('rejects a bare string as the %s selector list', async (mode) => {
    await expect(
      createHarness({ backgroundTasks: { [mode]: 'shell' } as unknown as BackgroundTasksConfig })
    ).rejects.toThrow(`'${mode}' must be an array of tools or tool names, got the string 'shell'`)
  })

  it('disables Background Tasks when requested', async () => {
    const agent = await createHarness({ backgroundTasks: false })

    expect(backgroundTaskPolicy(agent)).toBeUndefined()
  })

  it('appends instructions after the contract', async () => {
    const agent = await createHarness({ instructions: 'You are a migration assistant.' })
    const prompt = agent.systemPrompt as string
    expect(prompt.startsWith(HARNESS_CONTRACT)).toBe(true)
    expect(prompt.endsWith('You are a migration assistant.')).toBe(true)
  })

  it('lets an explicit system prompt win over instructions', async () => {
    const agent = await createHarness({ instructions: 'ignored', systemPrompt: 'my own prompt' })
    expect(agent.systemPrompt).toBe('my own prompt')
  })

  it('adds consumer tools alongside the built-ins', async () => {
    const agent = await createHarness({ tools: [sampleTool] })
    const names = new Set(toolNames(agent))
    expect(names.has('shell')).toBe(true)
    expect(names.has('read')).toBe(true)
    expect(names.has('sample_tool')).toBe(true)
  })

  it('enables the subagent delegation tool by default', async () => {
    const agent = await createHarness()
    expect(toolNames(agent)).toContain('subagent')
  })

  it('disables the subagent tool when dropped from builtinTools', async () => {
    const agent = await createHarness({ builtinTools: ['read'] })
    expect(toolNames(agent)).not.toContain('subagent')
  })

  it('selects a subset of built-in tools', async () => {
    const agent = await createHarness({ builtinTools: ['read'] })
    expect(toolNames(agent)).toContain('read')
    expect(toolNames(agent)).not.toContain('shell')
  })

  it('edits the defaults with a builtinTools mapping', async () => {
    const agent = await createHarness({ builtinTools: { subagent: false } })
    expect(toolNames(agent)).not.toContain('subagent')
    for (const name of ['shell', 'read', 'write', 'edit', 'web_fetch']) {
      expect(toolNames(agent)).toContain(name)
    }
  })

  it('starts from nothing when the builtinTools mapping sets "*" to false', async () => {
    const agent = await createHarness({ builtinTools: { '*': false, read: true, web_fetch: {} } })
    expect(toolNames(agent).sort()).toEqual(['read', 'web_fetch'])
  })

  it('rejects an unknown name in a builtinTools mapping', async () => {
    await expect(createHarness({ builtinTools: { grep: true } as never })).rejects.toThrow(
      'Unknown built-in tool "grep"'
    )
  })

  it('rejects a config object on a built-in that takes none', async () => {
    await expect(createHarness({ builtinTools: { write: {} } as never })).rejects.toThrow(
      'Built-in tool "write" takes no config'
    )
  })

  it('rejects an unknown per-tool config key', async () => {
    await expect(createHarness({ builtinTools: { shell: { model: 'x' } } as never })).rejects.toThrow(
      'Unknown shell config keys: model. Allowed: description.'
    )
  })

  it.each([
    ['shell', { description: 'Run a command.' }, makeShell, [{ description: 'Run a command.' }]],
    [
      'programmatic_tool_caller',
      { allowedTools: ['read'], timeout: 60 },
      makeProgrammaticToolCaller,
      [{ allowedTools: ['read'], timeoutMs: 60_000 }],
    ],
    ['programmatic_tool_caller', { timeout: null }, makeProgrammaticToolCaller, [{ timeoutMs: null }]],
    ['subagent', { maxDepth: 1 }, makeSubagent, [expect.objectContaining({ maxDepth: 1 })]],
  ] as const)('builds %s from its factory with its per-tool config', async (name, config, factory, args) => {
    vi.mocked(factory).mockClear()
    const agent = await createHarness({ builtinTools: { [name]: config } })
    expect(toolNames(agent)).toContain(name)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenLastCalledWith(...args)
  })

  it.each([
    ['shell', makeShell, [{}]],
    ['programmatic_tool_caller', makeProgrammaticToolCaller, [{}]],
    ['subagent', makeSubagent, [expect.objectContaining({ maxDepth: DEFAULT_SUBAGENT_MAX_DEPTH })]],
  ] as const)('builds %s from its factory with no config when enabled with true', async (name, factory, args) => {
    vi.mocked(factory).mockClear()
    await createHarness({ builtinTools: { [name]: true } })
    expect(factory).toHaveBeenLastCalledWith(...args)
  })

  it('configures the shell tool description', async () => {
    const agent = await createHarness({ builtinTools: { shell: { description: 'Run a command in the sandbox.' } } })
    expect(agent.tools.find((t) => t.name === 'shell')?.description).toBe('Run a command in the sandbox.')
  })

  class BashSandbox extends DockerSandbox {
    override getTools(): Tool[] {
      return [makeShell(this, { name: 'sandbox_bash' }), makeFileEditor(this, { name: 'sandbox_file_editor' })]
    }
  }

  async function initializedToolNames(options: HarnessAgentOptions): Promise<string[]> {
    const agent = await createHarness(options)
    await agent.initialize()
    return toolNames(agent)
  }

  it('drops sandbox-vended tools', async () => {
    let names = await initializedToolNames({ sandbox: new DockerSandbox({ container: 'c1' }) })
    expect(names).toEqual(expect.arrayContaining(['shell', 'read', 'write', 'edit']))
    expect(names).not.toContain('sandbox_shell')
    expect(names).not.toContain('sandbox_file_editor')

    names = await initializedToolNames({ sandbox: new BashSandbox({ container: 'c1' }) })
    expect(names).not.toContain('sandbox_bash')
    expect(names).not.toContain('sandbox_file_editor')
  })

  it('disables built-in tools with an empty list', async () => {
    const agent = await createHarness({ builtinTools: [], tools: [sampleTool] })
    const names = toolNames(agent)
    expect(names).not.toContain('shell')
    expect(names).not.toContain('read')
    expect(names).toContain('sample_tool')
  })

  it('rejects an unknown built-in tool', async () => {
    await expect(createHarness({ builtinTools: ['grep'] as never })).rejects.toThrow('Unknown built-in tool')
  })

  it('does not register web_search as a tool', async () => {
    const agent = await createHarness({ model: 'openai/gpt-5.6-sol' })
    expect(toolNames(agent)).not.toContain('web_search')
  })

  it('enables web_search on a supported provider from the default set', async () => {
    const agent = await createHarness({ model: 'openai/gpt-5.6-sol' })
    const params = agent.model.getConfig().params as { tools: unknown }
    expect(params.tools).toEqual([{ type: 'web_search' }])
  })

  it('serves web_search on bedrock from the AgentCore tool, by default and when named', async () => {
    // The default Claude model runs on Anthropic's Bedrock client. Search resolves its region from the
    // same environment, with or without an endpoint override on the model.
    vi.stubEnv('AWS_REGION', 'eu-west-1')
    const regions: string[] = []
    vi.spyOn(BedrockAgentCoreClient.prototype, 'send').mockImplementation(async function (
      this: BedrockAgentCoreClient
    ) {
      regions.push(await this.config.region())
      return { results: [] }
    } as never)
    const search = (a: Agent): Promise<string> =>
      (
        a.tools.find((t) => t.name === 'web_search') as unknown as {
          invoke: (input: unknown, context: unknown) => Promise<string>
        }
      ).invoke({ query: 'q' }, {})
    const agent = await createHarness()
    expect(toolNames(agent)).toContain('web_search')
    expect(agent.tools.find((t) => t.name === 'web_search')).not.toBe(exaWebSearch)
    vi.stubEnv('AWS_ENDPOINT_URL_BEDROCK_RUNTIME', 'https://proxy.example')
    expect([await search(agent), await search(await createHarness())]).toEqual(['No results.', 'No results.'])
    expect(regions).toEqual(['eu-west-1', 'eu-west-1'])
    const named = await createHarness({
      model: 'bedrock/us.amazon.nova-2-lite-v1:0',
      builtinTools: ['read', 'web_search'],
    })
    expect(toolNames(named)).toContain('web_search')
  })

  it('serves web_search on an all-Bedrock ModelRouter and names the router when it cannot', async () => {
    const router = new ModelRouter([new BedrockModel({ modelId: 'fast' }), new BedrockModel({ modelId: 'deep' })])
    expect(toolNames(await createHarness({ model: router }))).toContain('web_search')
    const info = vi.fn()
    configureLogging({ debug: () => {}, info, warn: () => {}, error: () => {} })
    const mixed = new ModelRouter([new BedrockModel({ modelId: 'fast' }), new RetrievingModel()])
    expect(toolNames(await createHarness({ model: mixed }))).not.toContain('web_search')
    expect(info).toHaveBeenCalledWith(expect.stringContaining('A pre-built ModelRouter has no built-in web search'))
  })

  it('serves web_search on a BedrockModel instance from AgentCore, taking nothing from the model', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-2')
    const regions: string[] = []
    vi.spyOn(BedrockAgentCoreClient.prototype, 'send').mockImplementation(async function (
      this: BedrockAgentCoreClient
    ) {
      regions.push(await this.config.region())
      return { results: [] }
    } as never)
    const agent = await createHarness({ model: new BedrockModel({ modelId: 'x', region: 'eu-west-1' }) })
    const search = agent.tools.find((t) => t.name === 'web_search') as unknown as {
      invoke: (input: unknown, context: unknown) => Promise<string>
    }
    expect(await search.invoke({ query: 'q' }, {})).toBe('No results.')
    expect(regions).toEqual(['us-east-2'])
  })

  it('collides with a passed web_search tool on bedrock, like any built-in', async () => {
    const mine = tool({
      name: 'web_search',
      description: 'Search.',
      inputSchema: z.object({ query: z.string() }),
      callback: ({ query }) => query,
    })
    await expect(createHarness({ tools: [mine] })).rejects.toThrow('registered more than once')
    const agent = await createHarness({ tools: [mine], builtinTools: { web_search: false } })
    expect(agent.tools.find((t) => t.name === 'web_search')).toBe(mine)
  })

  it('serves an explicit Exa selection on bedrock instead of AgentCore', async () => {
    const agent = await createHarness({ builtinTools: { web_search: 'exa' } })
    expect(agent.tools.find((t) => t.name === 'web_search')).toBe(exaWebSearch)
  })

  it('logs info, not a warning, and builds when default web_search hits a model without search', async () => {
    const warn = vi.fn()
    const info = vi.fn()
    configureLogging({ debug: () => {}, info, warn, error: () => {} })
    const agent = await createHarness({ model: 'ollama/llama3' })
    expect(toolNames(agent)).not.toContain('web_search')
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/has no built-in web search.*web-access\/#web_search/))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('has no built-in web search'))
  })

  it('throws when web_search is explicitly selected on an unsupported provider', async () => {
    await expect(createHarness({ model: 'ollama/llama3', builtinTools: ['read', 'web_search'] })).rejects.toThrow(
      'has no built-in web search'
    )
    await expect(createHarness({ model: new RetrievingModel(), builtinTools: { web_search: true } })).rejects.toThrow(
      'has no built-in web search'
    )
  })

  it('builds the Exa tool for the fallback and warns about the third party', async () => {
    const warn = vi.fn()
    configureLogging({ debug: () => {}, info: () => {}, warn, error: () => {} })
    const agent = await createHarness({ builtinTools: { web_search: 'exa' } })
    expect(toolNames(agent)).toContain('web_search')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Exa (exa.ai), a third-party service'))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('has no built-in web search'))
  })

  it('lets an explicit Exa selection win over native search', async () => {
    // https://github.com/strands-agents/harness-sdk/issues/4480
    const agent = await createHarness({
      model: 'openai/gpt-5.6-sol',
      builtinTools: { web_search: 'exa' },
    })
    expect(toolNames(agent)).toContain('web_search')
    expect(agent.model.getConfig().params).not.toHaveProperty('tools')
  })

  it('serves the Exa fallback on a Model instance', async () => {
    const agent = await createHarness({
      model: new BedrockModel({ modelId: 'x' }),
      builtinTools: { web_search: 'exa' },
    })
    expect(toolNames(agent)).toContain('web_search')
  })

  it('enables Anthropic native web search from the default set', async () => {
    const agent = await createHarness({ model: 'anthropic/claude-opus-4-8' })
    expect(toolNames(agent)).not.toContain('web_search')
    expect(agent.model.getConfig().anthropicTools).toEqual([
      { type: 'web_search_20260318', name: 'web_search', allowed_callers: ['direct'] },
    ])
  })

  it('uses Bedrock Web Search on GPT-5/GPT-6 Mantle models and AgentCore on other Mantle models', async () => {
    let agent = await createHarness({ model: 'bedrock-mantle/openai.gpt-5.6-luna' })
    expect(toolNames(agent)).not.toContain('web_search')
    expect((agent.model.getConfig().params as { tools: unknown }).tools).toEqual([
      { type: 'web_search', external_web_access: true },
    ])
    agent = await createHarness({ model: 'bedrock-mantle/openai.gpt-oss-120b-1:0' })
    expect(toolNames(agent)).toContain('web_search')
    expect(agent.model.getConfig().params).not.toHaveProperty('tools')
  })

  it('serves web_search from AgentCore for an AnthropicModel on a Bedrock client', async () => {
    const { AnthropicModel } = await import('@strands-agents/sdk/models/anthropic')
    vi.stubEnv('AWS_REGION', 'us-east-2')
    const regions: string[] = []
    vi.spyOn(BedrockAgentCoreClient.prototype, 'send').mockImplementation(async function (
      this: BedrockAgentCoreClient
    ) {
      regions.push(await this.config.region())
      return { results: [] }
    } as never)
    // Stands in for `AnthropicBedrock` from @anthropic-ai/bedrock-sdk: what matters is its default Bedrock host.
    const client = { baseURL: 'https://bedrock-runtime.eu-west-1.amazonaws.com', messages: {} } as never
    const agent = await createHarness({ model: new AnthropicModel({ modelId: 'claude', client }) })
    const search = agent.tools.find((t) => t.name === 'web_search') as unknown as {
      invoke: (input: unknown, context: unknown) => Promise<string>
    }
    expect(await search.invoke({ query: 'q' }, {})).toBe('No results.')
    expect(regions).toEqual(['us-east-2'])
  })

  it('enables web_search when explicitly selected on a supported provider', async () => {
    const agent = await createHarness({ model: 'google/gemini-3.5-flash', builtinTools: ['read', 'web_search'] })
    expect(agent.model.getConfig().builtInTools).toEqual([{ googleSearch: {} }])
    expect(toolNames(agent)).not.toContain('web_search')
  })

  it('enables caching by default on bedrock', async () => {
    const agent = await createHarness()
    expect(agent.model.getConfig().cacheConfig).toEqual({ strategy: 'auto' })
  })

  it('enables caching by default on anthropic direct', async () => {
    const agent = await createHarness({ model: 'anthropic/claude-opus-4-8' })
    expect(agent.model.getConfig().cacheConfig).toEqual({ strategy: 'auto' })
  })

  it.each(
    ['openai/gpt-5.6-sol', 'bedrock-mantle/openai.gpt-6-luna'].flatMap((model) =>
      ([undefined, 'auto', true, false, null] as const).map((caching) => ({ model, caching }))
    )
  )('configures $model caching=$caching', async ({ model, caching }) => {
    const agent = await createHarness({
      model,
      ...(caching !== undefined && { caching }),
      session: false,
      memory: false,
      skills: false,
      builtinTools: [],
    })
    expect(agent.model.getConfig().cacheConfig).toEqual(
      caching === false || caching === null ? undefined : { strategy: 'auto' }
    )
  })

  it('builds silently with default caching on a Model instance', async () => {
    const warn = vi.fn()
    configureLogging({ debug: () => {}, info: () => {}, warn, error: () => {} })
    const agent = await createHarness({ model: new BedrockModel({ modelId: 'anything' }) })
    expect(agent).toBeInstanceOf(Agent)
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('prompt caching not applied'))
  })

  it('warns when caching is explicitly requested on a Model instance', async () => {
    const warn = vi.fn()
    configureLogging({ debug: () => {}, info: () => {}, warn, error: () => {} })
    const agent = await createHarness({ model: new BedrockModel({ modelId: 'anything' }), caching: true })
    expect(agent).toBeInstanceOf(Agent)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pre-built Model instance'))
  })

  it('warns instead of throwing when caching is explicitly enabled on a Model instance', async () => {
    const warn = vi.fn()
    configureLogging({ debug: () => {}, info: () => {}, warn, error: () => {} })
    const instance = new BedrockModel({ modelId: 'anything' })
    const agent = await createHarness({ model: instance, caching: 'auto' })
    expect(agent.model).toBe(instance)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pre-built Model instance'))
  })

  it('leaves no cacheConfig when caching is disabled', async () => {
    const agent = await createHarness({ caching: false })
    expect(agent.model.getConfig().cacheConfig).toBeUndefined()
  })

  it('disables context management when falsy', async () => {
    const agent = await createHarness({ contextManager: false })
    expect(conversationManagerName(agent)).toBe('NullConversationManager')
  })

  it('uses the default strategy when contextManager is auto', async () => {
    const agent = await createHarness({ contextManager: 'auto' })
    expect(agent.contextManager).toBeInstanceOf(ContextManager)
  })

  it('disables context management when contextManager is null', async () => {
    const agent = await createHarness({ contextManager: null })
    expect(conversationManagerName(agent)).toBe('NullConversationManager')
  })

  it("uses the default model's vendor default level when effort is auto", async () => {
    const agent = await createHarness({ effort: 'auto' })
    const params = agent.model.getConfig().params as { output_config: { effort: string } }
    expect(params.output_config.effort).toBe('medium')
  })

  it('sends no reasoning fields when effort is off', async () => {
    const agent = await createHarness({ effort: 'off' })
    expect(agent.model.getConfig().params).toBeUndefined()
  })

  it('lets an explicit context manager win', async () => {
    const manager = new ContextManager()
    const agent = await createHarness({ contextManager: manager })
    expect(conversationManagerName(agent)).toBe('NullConversationManager')
    expect(plugins(agent)).toContain(manager)
  })

  it('wires a session manager on by default with a random id', async () => {
    const agent = await createHarness({ session: { dir: makeTempDir() } })
    const sm = agent.sessionManager as unknown as { sessionId?: string; _sessionId?: string }
    expect(sm.sessionId ?? sm._sessionId).toMatch(/^[0-9a-f]{8}$/)
  })

  it('mints distinct ids for two default agents', async () => {
    const first = await createHarness({ session: { dir: makeTempDir() } })
    const second = await createHarness({ session: { dir: makeTempDir() } })
    expect(first.sessionId).not.toBe(second.sessionId)
    const sm = first.sessionManager as unknown as { sessionId?: string; _sessionId?: string }
    expect(first.sessionId).toBe(sm.sessionId ?? sm._sessionId)
  })

  it('builds no session manager when the session is disabled', async () => {
    const agent = await createHarness({ session: false })
    expect(agent.sessionManager).toBeUndefined()
  })

  it('passes a SessionManager instance given as session straight through', async () => {
    const supplied = new SessionManager({
      sessionId: 'mine',
      storage: { snapshot: new SessionFileStorage(makeTempDir()) },
    })
    const agent = await createHarness({ session: supplied })
    expect(agent.sessionManager).toBe(supplied)
  })

  it('prefers an explicitly supplied session manager', async () => {
    const supplied = new SessionManager({
      sessionId: 'mine',
      storage: { snapshot: new SessionFileStorage(makeTempDir()) },
    })
    const agent = await createHarness({ session: { id: 'ignored' }, sessionManager: supplied })
    expect(agent.sessionManager).toBe(supplied)
  })

  it('wires a session manager when a session id is given', async () => {
    const agent = await createHarness({ session: { id: 'user-42', dir: makeTempDir() } })
    const sm = agent.sessionManager as unknown as { sessionId?: string; _sessionId?: string }
    expect(sm.sessionId ?? sm._sessionId).toBe('user-42')
  })

  it('persists messages before the invocation finishes', async () => {
    const options = {
      session: { id: 'checkpoint', dir: makeTempDir() },
      builtinTools: [],
      builtinPlugins: [],
      contextManager: false,
      memory: false,
    } satisfies HarnessAgentOptions
    const agent = await createHarness(options)
    agent.addHook(BeforeModelCallEvent, async () => {
      const restored = await createHarness(options)
      await restored.initialize()
      expect(JSON.stringify(restored.messages)).toContain('Remember the checkpoint')
      throw new Error('Stop before calling the model')
    })
    await expect(agent.invoke('Remember the checkpoint')).rejects.toThrow('Stop before calling the model')
  })

  it('rejects an empty session id', async () => {
    await expect(createHarness({ session: { id: '' } })).rejects.toThrow('session.id must be a non-empty string.')
    await expect(createHarness({ session: { id: '   ' } })).rejects.toThrow('session.id must be a non-empty string.')
  })

  it('sanitizes the session id', async () => {
    const agent = await createHarness({
      session: { id: 'azrn:studio:us-west-2:session/abc', dir: makeTempDir() },
    })
    const sm = agent.sessionManager as unknown as { sessionId?: string; _sessionId?: string }
    expect(sm.sessionId ?? sm._sessionId).toBe('azrn-studio-us-west-2-session-abc')
  })

  it('lowercases the session id', async () => {
    const agent = await createHarness({ session: { id: 'MyProj.v2', dir: makeTempDir() } })
    const sm = agent.sessionManager as unknown as { sessionId?: string; _sessionId?: string }
    expect(sm.sessionId ?? sm._sessionId).toBe('myproj-v2')
  })

  // https://github.com/strands-agents/harness-sdk/issues/4685
  it('returns an offloaded tool result to the model in full on retrieval', async () => {
    const dir = makeTempDir()
    const model = new RetrievingModel()
    const agent = await createHarness({
      model,
      tools: [readLargeTool],
      session: { id: 'retrieval', dir },
      builtinTools: [],
      builtinPlugins: [],
      memory: false,
      skills: false,
      printer: false,
    })
    await agent.invoke('Read the document.', { limits: { turns: 4 } })

    expect(model.seenToolResults).toEqual([expect.stringMatching(/^\[Truncated:/), LARGE_RESULT])
    expect(agent.contextManager?.stashIsDurable).toBe(true)
    const agentScope = join('scopes', 'agent', agent.id)
    const snapshot = JSON.parse(
      readFileSync(join(dir, 'retrieval', agentScope, 'snapshots', 'snapshot_latest.json'), 'utf8')
    )
    expect(snapshot.data.archive ?? snapshot.data.stash).toEqual({
      location: 'external',
      storageType: 'LocalFileStorage',
    })
    expect(existsSync(join(dir, 'retrieval', 'context', 'retrieval', agentScope, 'tooluse-0_0'))).toBe(true)
    // Every folder under the session dir is read as a session, so the archive stays inside this one.
    expect(readdirSync(dir)).toEqual(['retrieval'])
  })

  // https://github.com/strands-agents/harness-sdk/issues/6248
  describe.skipIf(process.platform === 'win32')('session directory', () => {
    it.each([
      ['the stash writes before the first snapshot', {}],
      [
        'initial messages are stashed while plugins initialize',
        {
          messages: [
            { role: 'user' as const, content: [{ text: 'Earlier question' }] },
            { role: 'assistant' as const, content: [{ text: 'Earlier answer' }] },
          ],
        },
      ],
      [
        'a plugin writes to storage while it initializes',
        {
          plugins: [
            {
              name: 'writes-on-init',
              initAgent: async (agent): Promise<void> => {
                await agent.storage?.write('probe', new Uint8Array([1]))
              },
            } satisfies Plugin,
          ],
        },
      ],
    ])('is private when %s', async (_, options: HarnessAgentOptions) => {
      const parent = makeTempDir()
      mkdirSync(parent)
      const dir = join(parent, 'agent', 'sessions')
      // The SDK logs its warnings through the console by default.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const agent = await createHarness({
          ...options,
          model: new RetrievingModel(),
          tools: [readLargeTool],
          session: { id: 'retrieval', dir },
          builtinTools: [],
          builtinPlugins: [],
          memory: false,
          skills: false,
          printer: false,
        })
        expect(existsSync(dir)).toBe(false)
        await agent.invoke('Read the document.', { limits: { turns: 4 } })

        const mode = (path: string): number => statSync(path).mode & 0o777
        expect(mode(dir)).toBe(0o700)
        expect(mode(join(parent, 'agent'))).toBe(mode(parent))
        expect(warn.mock.calls.flat().filter((message) => String(message).includes('accessible by'))).toEqual([])
      } finally {
        warn.mockRestore()
      }
    })

    it('refuses a session folder that is a symbolic link before anything is stashed', async () => {
      const parent = makeTempDir()
      const dir = join(parent, 'sessions')
      const outside = join(parent, 'outside')
      mkdirSync(dir, { recursive: true })
      mkdirSync(outside)
      symlinkSync(outside, join(dir, 'linked'))
      const agent = await createHarness({
        model: new RetrievingModel(),
        messages: [{ role: 'user', content: [{ text: 'Earlier question' }] }],
        session: { id: 'linked', dir },
        builtinTools: [],
        builtinPlugins: [],
        memory: false,
        skills: false,
        printer: false,
      })

      await expect(agent.initialize()).rejects.toThrow(
        `Refusing to use session folder ${join(dir, 'linked')}: it is a symbolic link.`
      )
      expect(readdirSync(outside)).toEqual([])
    })
  })

  it.each([
    ['without a session', (): HarnessAgentOptions => ({ session: false })],
    [
      'with a SessionManager instance as the session',
      (): HarnessAgentOptions => ({
        session: new SessionManager({ storage: { snapshot: new SessionFileStorage(makeTempDir()) } }),
      }),
    ],
    [
      'with an explicit sessionManager',
      (): HarnessAgentOptions => ({
        sessionManager: new SessionManager({ storage: { snapshot: new SessionFileStorage(makeTempDir()) } }),
      }),
    ],
  ])('keeps the archive in memory %s', async (_, buildOptions) => {
    const agent = await createHarness(buildOptions())
    await agent.initialize()
    expect(agent.storage).toBeUndefined()
    expect(agent.contextManager?.stashIsDurable).toBe(false)
  })

  it('backs the archive with an explicit storage', async () => {
    const storage = new InMemoryStorage()
    const agent = await createHarness({ storage, session: { dir: makeTempDir() } })
    await agent.initialize()
    expect(agent.storage).toBe(storage)
    expect(agent.contextManager?.stashIsDurable).toBe(false)
  })

  it('loads skills from the skills directory', async () => {
    const dir = makeTempDir()
    writeSkill(dir, 'hello')
    const agent = await createHarness({ skills: dir })
    expect(skills(agent)).toHaveLength(1)
  })

  it('passes an explicit missing skills path through to the plugin', async () => {
    const absent = join(makeTempDir(), 'absent')
    const agent = await createHarness({ skills: absent })
    const plugins = skills(agent)
    expect(plugins).toHaveLength(1)
    expect((plugins[0] as unknown as { _skillPaths: string[] })._skillPaths).toEqual([absent])
  })

  it('skips the default skills directory when it is absent', async () => {
    // Run from an empty temp dir so the check does not depend on whether this checkout has ./.agent/skills.
    const cwd = process.cwd()
    const dir = makeTempDir()
    mkdirSync(dir, { recursive: true })
    process.chdir(dir)
    try {
      const agent = await createHarness({ skills: true })
      expect(skills(agent)).toHaveLength(0)
    } finally {
      process.chdir(cwd)
    }
  })

  it('disables skills when skills is null', async () => {
    const agent = await createHarness({ skills: null })
    expect(skills(agent)).toHaveLength(0)
  })

  it('loads skills from multiple directories', async () => {
    const a = makeTempDir()
    const b = makeTempDir()
    writeSkill(a, 'hello')
    writeSkill(b, 'world')
    const agent = await createHarness({ skills: [a, b] })
    const plugins = skills(agent)
    expect(plugins).toHaveLength(1)
    expect((plugins[0] as unknown as { _skillPaths: string[] })._skillPaths).toEqual([a, b])
  })

  it('keeps missing directories when multiple are given', async () => {
    const present = makeTempDir()
    const absent = join(makeTempDir(), 'absent')
    writeSkill(present, 'hello')
    const agent = await createHarness({ skills: [present, absent] })
    const plugins = skills(agent)
    expect(plugins).toHaveLength(1)
    expect((plugins[0] as unknown as { _skillPaths: string[] })._skillPaths).toEqual([present, absent])
  })

  it('disables skills when skills is an empty array', async () => {
    const agent = await createHarness({ skills: [] })
    expect(skills(agent)).toHaveLength(0)
  })

  it('does not double-add a skills plugin supplied via plugins', async () => {
    const dir = makeTempDir()
    writeSkill(dir, 'hello')
    const existing = new AgentSkills({ skills: [dir] })
    const agent = await createHarness({ skills: dir, plugins: [existing] })
    expect(skills(agent)).toEqual([existing])
  })

  const readTool = tool({
    name: 'read',
    description: 'A consumer tool that collides with the built-in read.',
    inputSchema: z.object({ path: z.string() }),
    callback: ({ path }) => path,
  })

  const subagentTool = tool({
    name: 'subagent',
    description: 'A consumer tool that collides with the built-in subagent tool.',
    inputSchema: z.object({ task: z.string() }),
    callback: ({ task }) => task,
  })

  const todoWriteTool = tool({
    name: 'todo_write',
    description: "A consumer tool that collides with the todos plugin's built-in tool.",
    inputSchema: z.object({ todos: z.array(z.unknown()) }),
    callback: () => 'ok',
  })

  it('rejects a built-in tool colliding with a consumer tool', async () => {
    await expect(createHarness({ tools: [readTool] })).rejects.toThrow(
      /Tool name "read" is registered more than once \(from a built-in tool and tools\)\. .*drop the built-in via builtinTools \/ builtinPlugins/
    )
  })

  it('rejects a built-in plugin tool colliding with a consumer tool', async () => {
    await expect(createHarness({ builtinPlugins: ['todos'], tools: [todoWriteTool] })).rejects.toThrow(
      /Tool name "todo_write" is registered more than once \(from tools and a built-in plugin\)/
    )
  })

  it('frees a built-in plugin tool name when the plugin is dropped', async () => {
    const agent = await createHarness({ builtinPlugins: [], tools: [todoWriteTool] })
    expect(toolNames(agent)).toContain('todo_write')
  })

  it('leaves the plugin tool name free when the defaults are used', async () => {
    const agent = await createHarness({ tools: [todoWriteTool] })
    expect(toolNames(agent)).toContain('todo_write')
  })

  it('rejects the built-in subagent tool colliding with a consumer tool', async () => {
    await expect(createHarness({ tools: [subagentTool] })).rejects.toThrow(
      /Tool name "subagent" is registered more than once \(from a built-in tool and tools\)/
    )
  })

  it('rejects a consumer tool colliding with the memory search tool', async () => {
    const searchMemoryTool = tool({
      name: 'search_memory',
      description: 'A consumer tool that collides with the memory manager tool.',
      inputSchema: z.object({ query: z.string() }),
      callback: ({ query }) => query,
    })
    await expect(createHarness({ memory: { dir: makeTempDir() }, tools: [searchMemoryTool] })).rejects.toThrow(
      /Tool name "search_memory" is registered more than once \(from tools and memory\)/
    )
  })

  it('rejects the same consumer tool listed twice', async () => {
    await expect(createHarness({ tools: [sampleTool, sampleTool] })).rejects.toThrow(
      /Tool name "sample_tool" is registered more than once \(from tools\)/
    )
  })

  it('does not mention built-ins in a consumer-only collision remedy', async () => {
    await expect(createHarness({ tools: [sampleTool, sampleTool] })).rejects.toThrow(/unique name/)
    await expect(createHarness({ tools: [sampleTool, sampleTool] })).rejects.not.toThrow(/built-in/)
  })

  it('treats a - vs _ near-collision as a collision', async () => {
    const dashFetch = tool({
      name: 'web-fetch',
      description: "Collides with web_fetch by '-' vs '_'.",
      inputSchema: z.object({ url: z.string() }),
      callback: ({ url }) => url,
    })
    await expect(createHarness({ tools: [dashFetch] })).rejects.toThrow(/registered more than once/)
  })

  it('frees the name for a consumer tool once the built-in is dropped', async () => {
    const agent = await createHarness({ builtinTools: ['shell', 'write', 'edit'], tools: [readTool] })
    expect(toolNames(agent)).toContain('read')
    const read = agent.tools.find((t) => t instanceof Tool && t.name === 'read') as Tool
    expect(read.toolSpec.description).toContain('consumer tool that collides')
  })

  it('does not name-check non-Tool entries in tools', async () => {
    // ToolList also holds Agents/McpClients/nested lists that resolve later; the collision
    // pre-flight must skip them (matching Python) rather than reach for a name they lack.
    const agent = await createHarness({ tools: [[sampleTool]] })
    expect(toolNames(agent)).toContain('sample_tool')
  })

  it('registers no interventions by default', async () => {
    const agent = await createHarness()
    expect(interventionHandlers(agent)).toEqual([])
  })

  it('wires an interventions preset', async () => {
    const agent = await createHarness({ interventions: 'ask' })
    const handlers = interventionHandlers(agent)
    expect(handlers).toHaveLength(1)
    expect(handlers[0]).toBeInstanceOf(HumanInTheLoop)
  })

  it('passes an intervention handler instance through', async () => {
    const handler = new HumanInTheLoop({ ask: 'stdio' })
    const agent = await createHarness({ interventions: handler })
    expect(interventionHandlers(agent)).toEqual([handler])
  })

  it('has a subagent delegate inherit the parent interventions and Background Tasks policy', async () => {
    const captured: HarnessAgentOptions[] = []
    const fakeFactory = async (options: HarnessAgentOptions): Promise<Agent> => {
      captured.push(options)
      return {
        appState: { set: () => undefined },
        stream: async function* () {
          yield* []
          return { stopReason: 'endTurn', interrupts: [], toString: () => 'done' }
        },
      } as unknown as Agent
    }
    const subagent = buildDefaultSubagent(fakeFactory, { interventions: 'smart', backgroundTasks: false })
    const gen = subagent.stream({
      toolUse: { name: 'subagent', toolUseId: 't1', input: { task: 'go' } },
      agent: { appState: { get: () => undefined } },
      invocationState: {},
      cancelSignal: new globalThis.AbortController().signal,
      interrupt: () => undefined,
    } as unknown as ToolContext)
    let next = await gen.next()
    while (!next.done) {
      next = await gen.next()
    }
    expect(captured[0]?.interventions).toBe('smart')
    expect(captured[0]?.backgroundTasks).toBe(false)
  })

  it('forwards a per-tool web_fetch config to the delegate as a pinned mapping', async () => {
    const captured: HarnessAgentOptions[] = []
    const fakeFactory = async (options: HarnessAgentOptions): Promise<Agent> => {
      captured.push(options)
      return {
        appState: { set: () => undefined },
        stream: async function* () {
          yield* []
          return { stopReason: 'endTurn', interrupts: [], toString: () => 'done' }
        },
      } as unknown as Agent
    }
    const subagent = buildDefaultSubagent(fakeFactory, {
      builtinTools: { web_fetch: { model: 'openai/gpt-5-mini' }, shell: { description: 'Run it.' } },
    })
    const gen = subagent.stream({
      toolUse: { name: 'subagent', toolUseId: 't1', input: { task: 'go', tools: ['web_fetch', 'read', 'shell'] } },
      agent: { appState: { get: () => undefined } },
      invocationState: {},
      cancelSignal: new globalThis.AbortController().signal,
      interrupt: () => undefined,
    } as unknown as ToolContext)
    let next = await gen.next()
    while (!next.done) {
      next = await gen.next()
    }
    // Every name is pinned except web_search, which the parent left to the defaults.
    expect(captured[0]?.builtinTools).toEqual({
      shell: { description: 'Run it.' },
      read: true,
      write: false,
      edit: false,
      web_fetch: { model: 'openai/gpt-5-mini' },
      programmatic_tool_caller: false,
      subagent: false,
    })
  })

  it('loads MCP servers through the SDK, resilient and prefixed by server name', async () => {
    // The SDK owns file reading, `mcpServers` unwrapping, and the per-server defaults; the harness only
    // passes the config through.
    const loadServers = vi.spyOn(McpClient, 'loadServers').mockResolvedValue([])
    await createHarness({ mcpServers: '~/mcp.json' })
    expect(loadServers).toHaveBeenCalledWith('~/mcp.json', { continueOnError: true }, { prefixWithServerName: true })
    loadServers.mockRestore()
  })

  it('does not touch MCP when no servers are given', async () => {
    const loadServers = vi.spyOn(McpClient, 'loadServers').mockResolvedValue([])
    await createHarness()
    expect(loadServers).not.toHaveBeenCalled()
    loadServers.mockRestore()
  })
})

describe('subagent delegate (built child)', () => {
  // Build a real delegate through the default builder — the SDK's subagent tool holds it as `_builder` —
  // and assert the guarantees on the constructed child, mirroring the Python child tests.
  function buildChildFrom(parent: Agent, spec: AgentSpec): Promise<Agent> {
    const subagentTool = parent.tools.find((t) => t.name === 'subagent') as unknown as {
      _builder: (spec: AgentSpec) => Promise<Agent>
    }
    return subagentTool._builder(spec)
  }

  async function buildChild(options: HarnessAgentOptions, spec: AgentSpec): Promise<Agent> {
    return buildChildFrom(await createHarness(options), spec)
  }

  it('narrows the built child to the requested subset, dropping the rest', async () => {
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    const child = await buildChild({ builtinTools: ['read', 'shell', 'subagent'] }, spec)
    expect(toolNames(child)).toContain('read')
    expect(toolNames(child)).not.toContain('shell')
  })

  it('hands the built child every consumer tool when the model does not narrow', async () => {
    const child = await buildChild({ tools: [sampleTool] }, new AgentSpec({ name: 'x' }))
    expect(toolNames(child)).toContain('sample_tool')
  })

  it('gives the built child a recall-only (non-writable) memory view', async () => {
    const child = await buildChild({ memory: { dir: makeTempDir() } }, new AgentSpec({ name: 'x' }))
    expect(child.memoryManager).toBeInstanceOf(MemoryManager)
    expect(storeOf(child.memoryManager as MemoryManager).writable).toBe(false)
  })

  it('builds the child with sessions forced off', async () => {
    const child = await buildChild({ session: { dir: makeTempDir() } }, new AgentSpec({ name: 'x' }))
    expect(child.sessionManager).toBeUndefined()
  })

  it('registers the inherited interventions gate on the built child', async () => {
    const child = await buildChild({ interventions: 'ask' }, new AgentSpec({ name: 'x' }))
    expect(interventionHandlers(child)).toHaveLength(1)
    expect(interventionHandlers(child)[0]).toBeInstanceOf(HumanInTheLoop)
  })

  it('keeps its own subagent tool so a delegate can sub-delegate', async () => {
    const child = await buildChild({}, new AgentSpec({ name: 'x' }))
    expect(toolNames(child)).toContain('subagent')
  })

  it('carries explicit web_search onto a narrowed delegate', async () => {
    // web_search is never in the tools enum; a narrowed selection drops it, but the builder carries
    // the parent's setting onto the delegate, which resolves it for its own model.
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    const child = await buildChild(
      { model: 'openai/gpt-5.6-sol', builtinTools: ['read', 'web_search', 'subagent'] },
      spec
    )
    expect((child.model.getConfig().params as { tools: unknown }).tools).toEqual([{ type: 'web_search' }])
  })

  it('keeps native search on a narrowed delegate of a default-configured parent', async () => {
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    const child = await buildChild({ model: 'openai/gpt-5.6-sol' }, spec)
    expect((child.model.getConfig().params as { tools: unknown }).tools).toEqual([{ type: 'web_search' }])
  })

  it('gives delegates of a default bedrock parent AgentCore web search', async () => {
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    for (const child of [await buildChild({}, spec), await buildChild({}, new AgentSpec({ name: 'x' }))]) {
      expect(toolNames(child)).toContain('web_search')
      expect(child.tools.find((t) => t.name === 'web_search')).not.toBe(exaWebSearch)
    }
  })

  it("hands delegates the caller's web_search when the built-in is off", async () => {
    const mine = tool({
      name: 'web_search',
      description: 'Search.',
      inputSchema: z.object({ query: z.string() }),
      callback: ({ query }) => query,
    })
    const parent = await createHarness({ tools: [mine], builtinTools: { web_search: false } })
    expect(
      (await buildChildFrom(parent, new AgentSpec({ name: 'x' }))).tools.find((t) => t.name === 'web_search')
    ).toBe(mine)
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    expect(toolNames(await buildChildFrom(parent, spec))).not.toContain('web_search')
  })

  it('carries the Exa fallback onto a narrowed delegate', async () => {
    const spec = new AgentSpec({ name: 'x' })
    spec.tools = ['read']
    const child = await buildChild({ builtinTools: { web_search: 'exa' } }, spec)
    expect(toolNames(child)).toContain('web_search')
  })

  it('inherits every parent MCP server, also on a narrowed delegate', async () => {
    const server = fileURLToPath(new URL('./tools/echo-mcp-server.mjs', import.meta.url))
    const parent = await createHarness({ mcpServers: { srv: { command: 'node', args: [server] } } })
    try {
      await parent.initialize()
      expect(toolNames(parent)).toContain('srv_echo')
      const subagentTool = parent.tools.find((t) => t.name === 'subagent')!
      expect(subagentTool.toolSpec.inputSchema!.properties).not.toHaveProperty('mcp_servers')

      const inheritAll = await buildChildFrom(parent, new AgentSpec({ name: 'x' }))
      await inheritAll.initialize()
      expect(toolNames(inheritAll)).toContain('srv_echo')

      const narrowed = await buildChildFrom(parent, new AgentSpec({ name: 'x', tools: ['read'] }))
      await narrowed.initialize()
      expect(toolNames(narrowed)).toEqual(expect.arrayContaining(['read', 'srv_echo']))
    } finally {
      const clients = (parent as unknown as { _mcpClients: McpClient[] })._mcpClients
      await Promise.all(clients.map((client) => client.disconnect()))
    }
  })

  it('hands MCP clients passed in `tools` to a narrowed delegate without offering them as tools', async () => {
    // Connected clients handed in via `tools` (how the CLI passes servers), named or not.
    const server = fileURLToPath(new URL('./tools/echo-mcp-server.mjs', import.meta.url))
    const clients = [
      ...(await McpClient.loadServers({ alpha: { command: 'node', args: [server] } }, undefined, {
        prefixWithServerName: true,
      })),
      new McpClient({ transport: new StdioClientTransport({ command: 'node', args: [server] }), prefix: 'bare' }),
    ]
    const parent = await createHarness({ tools: clients })
    try {
      await parent.initialize()
      const subagentTool = parent.tools.find((t) => t.name === 'subagent')!
      const toolsAxis = (subagentTool.toolSpec.inputSchema as { properties: { tools: { items: { enum: string[] } } } })
        .properties.tools.items.enum
      expect(toolsAxis).not.toEqual(expect.arrayContaining(['alpha']))

      const child = await buildChildFrom(parent, new AgentSpec({ name: 'x', tools: ['read'] }))
      await child.initialize()
      expect(toolNames(child)).toEqual(expect.arrayContaining(['read', 'alpha_echo', 'bare_echo']))
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()))
    }
  })

  it('forwards inherited MCP servers to a grandchild', async () => {
    // A delegate of a delegate keeps the parent's MCP tools: the child forwards its shared clients on.
    const server = fileURLToPath(new URL('./tools/echo-mcp-server.mjs', import.meta.url))
    const parent = await createHarness({ mcpServers: { srv: { command: 'node', args: [server] } } })
    try {
      await parent.initialize()
      const child = await buildChildFrom(parent, new AgentSpec({ name: 'x' }))
      await child.initialize()
      expect(toolNames(child)).toContain('srv_echo')

      const grandchild = await buildChildFrom(child, new AgentSpec({ name: 'x' }))
      await grandchild.initialize()
      expect(toolNames(grandchild)).toContain('srv_echo')
    } finally {
      const clients = (parent as unknown as { _mcpClients: McpClient[] })._mcpClients
      await Promise.all(clients.map((client) => client.disconnect()))
    }
  })
})

describe('subagent selectable set', () => {
  it('keeps subagent (for sub-delegation) and drops web_search (resolved per model, not selected)', async () => {
    const agent = await createHarness()
    const subagentTool = agent.tools.find((t) => t.name === 'subagent')!
    const enumValues = (subagentTool.toolSpec.inputSchema as { properties: { tools: { items: { enum: string[] } } } })
      .properties.tools.items.enum as string[]
    expect(enumValues).toContain('subagent')
    expect(enumValues).not.toContain('web_search')
  })
})
