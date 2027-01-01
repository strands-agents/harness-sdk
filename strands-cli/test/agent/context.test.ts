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
} from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import type { ChatContextBreakdown, ChatRunResult } from '../../src/agent/types.js'
import { AgentModelRuntime } from '../../src/model/runtime.js'
import { storeContext, storedTurnUsage } from '../../src/session/context.js'
import { StrandsChatBackend } from '../../src/agent/backend.js'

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
