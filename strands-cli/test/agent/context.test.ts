import {
  AfterModelCallEvent,
  Agent,
  BeforeInvocationEvent,
  FunctionTool,
  InjectedBlock,
  InvokeModelStage,
  Message,
  Model,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  type ModelStreamEvent,
  type StreamOptions,
  type Usage,
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ModelContentBlockStopEvent,
  ModelMessageStartEvent,
  ModelMessageStopEvent,
  ModelMetadataEvent,
} from '@strands-agents/sdk'
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest'

import type { ChatContextBreakdown, ChatRunResult } from '../../src/agent/types.js'
import { AgentModelRuntime } from '../../src/model/runtime.js'
import { storeContext, storedTurnUsage } from '../../src/session/context.js'
import { StrandsChatBackend } from '../../src/agent/backend.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { createInteractiveRuntime, type InteractiveRuntimeBackend } from '../../src/agent/runtime.js'
import { CliConfigStore } from '../../src/config/store.js'
import { contextWindowLimit } from '../../src/model/metadata.js'

class ContextModel extends Model {
  calls = 0
  countCalls = 0
  fail = false
  usage: Usage | undefined = { inputTokens: 1_000, outputTokens: 5, totalTokens: 1_005 }
  received: { messages: Message[]; options: StreamOptions | undefined } | undefined

  getConfig() {
    return { modelId: 'context-test', contextWindowLimit: 10_000 }
  }

  updateConfig() {}

  async countTokens() {
    this.countCalls++
    return 1
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.calls++
    this.received = { messages, options }
    if (this.fail) throw new Error('model unavailable')
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'done' } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
    if (this.usage) yield { type: 'modelMetadataEvent', usage: this.usage }
  }
}

async function run(backend: StrandsChatBackend, prompt = 'go'): Promise<ChatRunResult> {
  const stream = backend.stream(prompt)
  let next = await stream.next()
  while (!next.done) next = await stream.next()
  return next.value
}

function categories(result: ChatRunResult): Record<string, number> {
  expect(result.context?.breakdown).toBeDefined()
  const entries = result.context!.breakdown!.categories
  expect(entries.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(
    result.context!.projectedTokens ?? result.context!.currentTokens
  )
  return Object.fromEntries(entries.map(({ kind, tokens }) => [kind, tokens]))
}

describe('context breakdown', () => {
  it('captures effective prompts, tools, conversation, and ephemeral memory without extra token-count requests', async () => {
    const model = new ContextModel()
    const memorySearch = vi.fn(async () => [{ content: 'saved memory' }])
    const agent = new Agent({
      model,
      printer: false,
      contextManager: false,
      systemPrompt: 'base',
      tools: [new FunctionTool({ name: 'probe', description: 'Check things', callback: () => 'ok' })],
      memoryManager: {
        stores: [{ name: 'memory', writable: false, search: memorySearch }],
        searchToolConfig: false,
        injection: { format: () => 'abcdefgh' },
      },
      messages: [
        new Message({ role: 'user', content: [new TextBlock('old')] }),
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'probe', toolUseId: 'probe-1', input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({ toolUseId: 'probe-1', status: 'success', content: [new TextBlock('abcdefgh')] }),
          ],
        }),
        new Message({ role: 'assistant', content: [new TextBlock('past')] }),
      ],
    })
    await agent.initialize()
    agent.addMiddleware(InvokeModelStage.Wrap, async function* (context, next) {
      return yield* next({ ...context, systemPrompt: 'abcdefgh' })
    })
    const result = await run(new StrandsChatBackend(new AgentModelRuntime(agent)))

    expect(categories(result)).toMatchObject({
      systemPrompt: 2,
      userMessages: 2,
      assistantMessages: 9,
      toolResults: 2,
      injectedContext: 3,
    })
    expect(categories(result).tools).toBeGreaterThan(0)
    expect(categories(result).other).toBeGreaterThan(0)
    expect(model.received?.options?.systemPrompt).toBe('abcdefgh')
    expect(model.received?.messages.at(-1)?.content).toHaveLength(2)
    expect(agent.messages.at(-2)?.content).toEqual([new TextBlock('go')])
    expect(memorySearch).toHaveBeenCalledOnce()
    expect(model.countCalls).toBe(1)
  })

  it('leaves out injected blocks of earlier user messages, which the model does not read', async () => {
    const model = new ContextModel()
    const agent = new Agent({
      model,
      printer: false,
      contextManager: false,
      messages: [
        new Message({
          role: 'user',
          content: [new TextBlock('old'), new InjectedBlock({ text: 'abcdefghabcdefgh', source: 'environment' })],
        }),
        new Message({ role: 'assistant', content: [new TextBlock('past')] }),
      ],
    })
    const result = await run(new StrandsChatBackend(new AgentModelRuntime(agent)))

    expect(categories(result).userMessages).toBe(2)
    expect(categories(result).injectedContext ?? 0).toBe(0)
  })

  it('counts cached prompt tokens once and uses the final call instead of accumulated turn usage', async () => {
    class BedrockModel extends ContextModel {}
    const model = new BedrockModel()
    model.usage = { inputTokens: 2, outputTokens: 5, totalTokens: 107, cacheWriteInputTokens: 100 }
    const agent = new Agent({ model, printer: false, contextManager: false })
    let retry = true
    agent.addHook(AfterModelCallEvent, (event) => {
      if (!retry) return
      retry = false
      event.retry = true
    })
    const result = await run(new StrandsChatBackend(new AgentModelRuntime(agent)))
    expect(result.context).toMatchObject({ currentTokens: 102, projectedTokens: 107 })
    expect(categories(result)).toEqual({ userMessages: 1, assistantMessages: 5, other: 101 })
    expect(result.usage?.totalTokens).toBe(214)
  })

  it('restores valid category counts and rejects malformed breakdowns independently of aggregate usage', async () => {
    const model = new ContextModel()
    const agent = new Agent({ model, printer: false, contextManager: false })
    const runtime = new AgentModelRuntime(agent)
    const backend = new StrandsChatBackend(runtime)
    const result = await run(backend)
    expect(backend.contextUsage()).toEqual(result.context)
    const restored = new Agent({
      model: new ContextModel(),
      printer: false,
      contextManager: false,
      messages: agent.messages.map((message) => message.clone()),
    })
    expect(new StrandsChatBackend(new AgentModelRuntime(restored)).contextUsage()).toEqual(result.context)

    const { breakdown: valid, ...aggregate } = result.context!
    expect(valid).toBeDefined()
    const invalidCategories = [
      [{ kind: 'unknown', tokens: 1_005 }],
      [{ kind: 'other', tokens: -1 }],
      [
        { kind: 'other', tokens: 1_000 },
        { kind: 'other', tokens: 5 },
      ],
      [{ kind: 'other', tokens: 1_004 }],
    ]
    for (const invalid of invalidCategories) {
      storeContext(runtime, undefined, {
        ...aggregate,
        breakdown: { categories: invalid } as ChatContextBreakdown,
      })
      expect(backend.contextUsage()).toEqual(aggregate)
    }
  })

  it('keeps the usage of the last answer when the next message is cancelled before the agent takes it', async () => {
    const agent = new Agent({ model: new ContextModel(), printer: false, contextManager: false })
    const backend = new StrandsChatBackend(new AgentModelRuntime(agent))
    const { usage } = await run(backend)
    expect(usage?.totalTokens).toBeGreaterThan(0)
    agent.addHook(BeforeInvocationEvent, () => agent.cancel())
    expect(await run(backend)).toMatchObject({ inputDropped: true })
    expect(storedTurnUsage(agent.messages.at(-1)!)).toEqual(usage)
  })
})

describe('context window limit', () => {
  const MODEL = 'bedrock/amazon.nova-pro-v1:0'
  const INPUT_TOKENS = 60_000

  let workspace: string
  let requests: Message[][]

  function* reply(text: string): Generator<ModelStreamEvent> {
    yield new ModelMessageStartEvent({ type: 'modelMessageStartEvent', role: 'assistant' })
    yield new ModelContentBlockStartEvent({ type: 'modelContentBlockStartEvent' })
    yield new ModelContentBlockDeltaEvent({
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'textDelta', text },
    })
    yield new ModelContentBlockStopEvent({ type: 'modelContentBlockStopEvent' })
    yield new ModelMessageStopEvent({ type: 'modelMessageStopEvent', stopReason: 'endTurn' })
    yield new ModelMetadataEvent({
      type: 'modelMetadataEvent',
      usage: { inputTokens: INPUT_TOKENS, outputTokens: 10, totalTokens: INPUT_TOKENS + 10 },
    })
  }

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'strands-context-window-'))
    requests = []
    vi.stubEnv('AWS_REGION', 'us-west-2')
    vi.spyOn(BedrockModel.prototype, 'stream').mockImplementation(async function* (messages) {
      requests.push([...messages])
      yield* reply(`reply ${requests.length}`)
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(workspace, { recursive: true, force: true })
  })

  async function open(
    agentOptions: Record<string, unknown>,
    use: (runtime: InteractiveRuntimeBackend, setLimit: (limit: number | null) => void) => Promise<void>
  ): Promise<void> {
    const owner = await createInteractiveRuntime({
      config: CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false }),
      cwd: workspace,
      sessionRoot: join(workspace, 'catalog'),
      agentOptions: { model: MODEL, session: false, memory: false, skills: false, builtinPlugins: [], ...agentOptions },
    })
    try {
      await use(
        await owner.createBackend({ workspace, sessionDirectory: join(workspace, 'sessions'), peerEndpointId: 'a' }),
        owner.setContextWindowLimit
      )
    } finally {
      await owner.dispose()
    }
  }

  describe('context window limit at run time', () => {
    it('keeps the limit for every later agent, bounded by a smaller model', async () => {
      const model = 'bedrock/us.amazon.nova-2-lite-v1:0'
      await open({ model, contextWindowLimit: 200_000 }, async ({ runtime }) => {
        const limits = [contextWindowLimit(runtime.agent.model)]
        const { model: first } = runtime.agent
        await runtime.setEffort('low')
        await runtime.prepareInvocation()
        expect(runtime.agent.model).not.toBe(first)
        limits.push(contextWindowLimit(runtime.agent.model))
        await runtime.restart('bedrock/amazon.nova-micro-v1:0')
        limits.push(contextWindowLimit(runtime.agent.model))
        await runtime.restart(model)
        await runtime.clear()
        limits.push(contextWindowLimit(runtime.agent.model))
        expect(limits).toEqual([200_000, 200_000, 128_000, 200_000])
      })
    })
  })
})
