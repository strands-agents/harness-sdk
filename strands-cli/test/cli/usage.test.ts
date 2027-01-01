import { createElement } from 'react'
import { renderToString } from '#ink'
import { describe, expect, it, vi } from 'vitest'
import { Agent, Model, type JSONValue, type ModelStreamEvent } from '@strands-agents/sdk'

import { normalizeUsage, RunUsage } from '../../src/usage.js'
import { projectAgentResult } from '../../src/agent/events.js'
import { StrandsChatBackend } from '../../src/agent/backend.js'
import { AgentModelRuntime } from '../../src/model/runtime.js'
import { AcpService } from '../../src/cli/acp.js'
import { runTurn, TurnRenderer } from '../../src/cli/run.js'
import { createHarness, makeSubagent } from '@strands-agents/harness'
import { readBackgroundTasks } from '../../src/agent/background.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { ChatView } from '../../src/ui/chat/view.js'
import { LiveSteering } from '../../src/agent/messaging.js'

describe('usage normalization', () => {
  it('does not double-count cache tokens already included in provider input', () => {
    class OpenAIModel {}
    const usage = normalizeUsage(new OpenAIModel() as unknown as Model, {
      inputTokens: 1_000,
      outputTokens: 20,
      totalTokens: 1_020,
      cacheReadInputTokens: 900,
    })

    expect(usage).toEqual({
      inputTokens: 1_000,
      outputTokens: 20,
      totalTokens: 1_020,
      cacheReadInputTokens: 900,
    })
  })
})

describe('delegated run usage', () => {
  class MeteredModel extends Model {
    private turn = 0
    constructor(
      private readonly input: number,
      private readonly output: number,
      private readonly child?: string,
      private readonly toolInput: JSONValue = { input: 'work' }
    ) {
      super()
    }
    getConfig() {
      return { modelId: 'metered', contextWindowLimit: 1000 }
    }
    updateConfig() {}
    async *stream(): AsyncIterable<ModelStreamEvent> {
      const delegate = this.turn++ === 0 ? this.child : undefined
      yield { type: 'modelMessageStartEvent', role: 'assistant' }
      if (delegate) {
        yield {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: delegate, toolUseId: `use-${delegate}` },
        }
        yield {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'toolUseInputDelta', input: JSON.stringify(this.toolInput) },
        }
      } else {
        yield { type: 'modelContentBlockStartEvent' }
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'done' } }
      }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: delegate ? 'toolUse' : 'endTurn' }
      yield { type: 'modelMetadataEvent', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
      yield {
        type: 'modelMetadataEvent',
        usage: { inputTokens: this.input, outputTokens: this.output, totalTokens: this.input + this.output },
      }
    }
  }

  it.each(['backend', 'effort rebuild', 'failed effort rebuild', 'acp', 'plain'] as const)(
    'includes subagent and background grandchild usage through %s without using their context size',
    async (mode) => {
      const grandchild = new Agent({ name: 'grandchild', model: new MeteredModel(90, 10), printer: false })
      const child = new Agent({
        name: 'child',
        model: new MeteredModel(20, 5, 'grandchild'),
        tools: [grandchild.asTool()],
        backgroundTasks: { always: ['grandchild'], waitForCompletion: true },
        printer: false,
      })
      const root = new Agent({
        model: new MeteredModel(5, 3, 'subagent', { task: 'work' }),
        tools: [makeSubagent({ builder: () => child })],
        printer: false,
      })
      // Two root calls, three child calls (including background delivery), one grandchild call.
      const expected = 2 * 8 + 3 * 25 + 100
      if (mode === 'backend' || mode === 'effort rebuild' || mode === 'failed effort rebuild') {
        const previous = new Agent({ model: new MeteredModel(5, 3), printer: false })
        const restartAgent = vi.fn(async () => root)
        const runtime = new AgentModelRuntime(mode === 'backend' ? root : previous, {
          initialModel: 'bedrock/anthropic.claude-sonnet-4-6',
          thinking: 'high',
          restartAgent,
        })
        const backend = new StrandsChatBackend(runtime)
        try {
          if (mode !== 'backend') {
            await runtime.setEffort('low')
          }
          if (mode === 'failed effort rebuild') {
            restartAgent.mockRejectedValueOnce(new Error('replacement failed'))
            const snapshot = vi.spyOn(previous, 'takeSnapshot')
            await expect(backend.stream('work').next()).rejects.toThrow('replacement failed')
            expect(runtime.agent).toBe(previous)
            expect(snapshot).not.toHaveBeenCalled()
            expect((await previous.invoke('still usable')).stopReason).toBe('endTurn')
            snapshot.mockRestore()
          }
          const stream = backend.stream('work')
          let next = await stream.next()
          while (!next.done) {
            next = await stream.next()
          }
          expect(next.value.usage?.totalTokens).toBe(expected)
          expect(next.value.context).toMatchObject({ currentTokens: 5, projectedTokens: 8 })
        } finally {
          await backend.dispose()
        }
      } else if (mode === 'acp') {
        const service = new AcpService({ session: false }, { buildAgent: async () => root })
        const notify = vi.fn(async () => {})
        try {
          const session = await service.newSession({ cwd: process.cwd(), mcpServers: [] })
          const result = await service.prompt(
            { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'work' }] },
            { notify } as unknown as Parameters<AcpService['prompt']>[1]
          )
          expect(result.usage?.totalTokens).toBe(expected)
          expect(notify).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ update: { sessionUpdate: 'usage_update', used: 8, size: 1000 } })
          )
        } finally {
          await service.dispose()
        }
      } else {
        const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
        try {
          await runTurn(root, 'work')
          expect(write.mock.calls.map(([text]) => String(text)).join('')).toContain(`${expected} tokens`)
        } finally {
          write.mockRestore()
        }
      }
    }
  )

  async function detachedAgents(steering?: LiveSteering): Promise<{ root: Agent; child: Agent; release: () => void }> {
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    class DeferredModel extends MeteredModel {
      override async *stream(): AsyncIterable<ModelStreamEvent> {
        await ready
        yield* super.stream()
      }
    }
    const child = new Agent({ name: 'child', model: new DeferredModel(90, 10), printer: false })
    const root = await createHarness({
      model: new MeteredModel(5, 3, 'subagent', { task: 'work' }),
      tools: [makeSubagent({ builder: () => child })],
      builtinTools: [],
      builtinPlugins: [],
      backgroundTasks: { waitForCompletion: false },
      ...(steering ? { interventions: [steering] } : {}),
      session: false,
      memory: false,
      caching: false,
      contextManager: false,
      skills: false,
      printer: false,
    })
    return { root, child, release }
  }

  it.each([
    ['after turn', false],
    ['before subscription', false],
    ['after turn', true],
    ['before subscription', true],
  ] as const)(
    'displays completed detached spend on the originating TUI turn when it finishes %s (effort rebuild: %s)',
    async (timing, rebuild) => {
      const { root, release } = await detachedAgents()
      let finishContext!: () => void
      let contextStarted!: () => void
      const contextGate = new Promise<void>((resolve) => {
        finishContext = resolve
      })
      const contextReady = new Promise<void>((resolve) => {
        contextStarted = resolve
      })
      const runtime = new AgentModelRuntime(
        rebuild ? new Agent({ model: new MeteredModel(5, 3), printer: false }) : root,
        {
          initialModel: 'bedrock/anthropic.claude-sonnet-4-6',
          thinking: 'high',
          restartAgent: async () => root,
        }
      )
      if (rebuild) {
        await runtime.setEffort('low')
      }
      const backend = new StrandsChatBackend(runtime, {
        contextWindow: async () => {
          contextStarted()
          await contextGate
          return 1000
        },
      })
      const controller = new ChatController(backend)
      const finalizedContext = vi.fn()
      const stopWatching = controller.subscribe(() => {
        const snapshot = controller.getSnapshot()
        if (snapshot.context.totalTokens === 116) {
          finalizedContext(snapshot.context)
        }
      })
      try {
        const submitting = controller.submit('work')
        await contextReady
        if (timing === 'before subscription') {
          release()
          await vi.waitFor(() => {
            expect(readBackgroundTasks(root)).toEqual([expect.objectContaining({ status: 'completed' })])
          })
        }
        finishContext()
        await submitting
        const initial = controller.getSnapshot()
        if (timing === 'after turn') {
          expect(initial.completedTurns[0]?.usage).toBeUndefined()
          release()
        }
        await vi.waitFor(() => {
          expect(controller.getSnapshot().completedTurns[0]?.usage?.totalTokens).toBe(116)
        })
        expect(finalizedContext).toHaveBeenCalledWith(
          expect.objectContaining({
            currentTokens: 5,
            projectedTokens: 8,
            contextWindow: 1000,
            inputTokens: 100,
            outputTokens: 16,
            totalTokens: 116,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
          })
        )
        await vi.waitFor(() => {
          expect(controller.getSnapshot().completedTurns[1]).toMatchObject({
            source: 'background',
            usage: { totalTokens: 8 },
          })
        })
        const snapshot = controller.getSnapshot()
        expect(snapshot.completedTurns.map((turn) => turn.usage?.totalTokens)).toEqual([116, 8])
        expect(snapshot.context).toMatchObject({ currentTokens: 5, projectedTokens: 8, totalTokens: 8 })
        expect(
          renderToString(
            createElement(ChatView, { snapshot, input: '', cursor: 0, terminalWidth: 100, terminalHeight: 40 })
          )
        ).toContain('116 tokens')
        if (timing === 'after turn') {
          expect(initial.completedTurns[0]?.usage).toBeUndefined()
        }
      } finally {
        stopWatching()
        release()
        finishContext()
        await controller.dispose()
      }
    }
  )

  it('keeps detached subagent spend with its originating run', async () => {
    const { root, child, release } = await detachedAgents()
    await root.initialize()
    await child.initialize()
    const usage = RunUsage.start(root)
    try {
      const result = await root.invoke('work')
      expect(readBackgroundTasks(root)).toEqual([expect.objectContaining({ label: 'subagent' })])
      const reported = usage.total()
      expect(reported).toMatchObject({ totalTokens: 16, incomplete: true })
      const projected = projectAgentResult(root, result, undefined, reported)
      expect(projected.usage).toBeUndefined()
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
      try {
        new TurnRenderer(root.model).finish(undefined, reported)
        expect(write.mock.calls.map(([text]) => String(text)).join('')).toContain(
          '16 tokens so far; background usage incomplete'
        )
      } finally {
        write.mockRestore()
      }
      const nextUsage = RunUsage.start(root)
      release()
      await vi.waitFor(() => {
        expect(readBackgroundTasks(root)).toEqual([expect.objectContaining({ status: 'completed' })])
      })
      expect(usage.total()).toMatchObject({ totalTokens: 116 })
      expect(usage.total()).not.toHaveProperty('incomplete')
      expect(reported).toMatchObject({ totalTokens: 16, incomplete: true })
      expect(projected.usage).toBeUndefined()
      expect(nextUsage.total()).toBeUndefined()
      await root.invoke('continue')
      expect(nextUsage.total()?.totalTokens).toBe(8)
      expect(usage.total()?.totalTokens).toBe(116)
      await child.invoke('unrelated invocation')
      expect(usage.total()?.totalTokens).toBe(116)
    } finally {
      release()
      root.cancel()
    }
  })
})
