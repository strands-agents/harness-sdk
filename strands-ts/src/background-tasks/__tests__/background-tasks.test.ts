import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { Agent } from '../../agent/agent.js'
import { ToolValidationError } from '../../errors.js'
import type { InvocationContext } from '../../agent/invocation-context.js'
import {
  AfterInvocationEvent,
  AfterToolCallEvent,
  AfterToolsEvent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  InitializedEvent,
} from '../../hooks/events.js'
import { Interrupt } from '../../interrupt.js'
import type { Plugin } from '../../plugins/plugin.js'
import { ExecuteToolStage, InvokeModelStage } from '../../middleware/index.js'
import { tool } from '../../tools/tool-factory.js'
import { InterruptResponseContent } from '../../types/interrupt.js'
import { ImageBlock } from '../../types/media.js'
import { JsonBlock, TextBlock } from '../../types/messages.js'
import type { ToolUseBlock } from '../../types/messages.js'
import type { ToolSpec } from '../../tools/types.js'
import type { BackgroundTask, BackgroundTasksConfig } from '../types.js'

const BACKGROUND_TASKS_STATE_KEY = 'strands.backgroundTasks'

function deliveries(agent: Agent, toolName = 'strands_manage_background_task'): ToolUseBlock[] {
  const blocks = agent.messages.flatMap((message) => message.content)
  return blocks.filter((block): block is ToolUseBlock => block.type === 'toolUseBlock' && block.name === toolName)
}

function persistedTasks(agent: Agent): BackgroundTask[] | undefined {
  return agent.appState.get(BACKGROUND_TASKS_STATE_KEY) as unknown as BackgroundTask[] | undefined
}

describe('BackgroundTasks', () => {
  it('registers the custom management tool name and runs its calls in the foreground', async () => {
    const toolName = 'manage_background_task'
    const model = new MockMessageModel()
      .addTurn({ type: 'toolUseBlock', name: toolName, toolUseId: 'management-use', input: { mode: 'list' } })
      .addTurn({ type: 'textBlock', text: 'Listed.' })
    const agent = new Agent({
      model,
      backgroundTasks: { manageToolName: toolName, always: ['*'] },
      printer: false,
    })

    await agent.invoke('List tasks.')

    expect(agent.tools.map((tool) => tool.name)).toEqual([toolName])
    expect(agent.messages.flatMap((message) => message.content)).toContainEqual({
      type: 'toolResultBlock',
      toolUseId: 'management-use',
      status: 'success',
      content: [{ type: 'jsonBlock', json: { tasks: [] } }],
    })
  })

  it('dispatches selected calls through the normal tool pipeline and delivers their results', async () => {
    const toolName = 'task_admin'
    const work = tool({
      name: 'work',
      description: 'Perform work.',
      inputSchema: z.object({ value: z.string() }),
      callback: ({ value }) => `done:${value}`,
    })
    const model = new MockMessageModel()
      .addTurn({
        type: 'toolUseBlock',
        name: 'work',
        toolUseId: 'work-use',
        input: { value: 'background', _background_execution: true },
      })
      .addTurn({ type: 'textBlock', text: 'Tasks admitted.' })
      .addTurn({ type: 'textBlock', text: 'Result received.' })
    const agent = new Agent({
      model,
      tools: [work],
      backgroundTasks: { manageToolName: toolName, agentic: [work] },
      printer: false,
    })
    let toolSpecs: readonly ToolSpec[] | undefined
    let middlewareCalls = 0
    let retried = false
    agent.addMiddleware(InvokeModelStage, async function* (context, next) {
      toolSpecs ??= context.toolSpecs
      return yield* next(context)
    })
    agent.addHook(AfterToolCallEvent, (event) => {
      if (!retried) {
        retried = true
        event.retry = true
      }
    })
    agent.addMiddleware(ExecuteToolStage, async function* (context, next) {
      middlewareCalls++
      return yield* next(context)
    })

    await agent.invoke('Run work.')

    expect(middlewareCalls).toBe(2)
    expect(toolSpecs?.find((spec) => spec.name === 'work')?.inputSchema?.properties).toHaveProperty(
      '_background_execution'
    )
    const [delivery] = deliveries(agent, toolName)
    expect(delivery).toEqual({
      type: 'toolUseBlock',
      name: toolName,
      toolUseId: expect.any(String),
      input: { mode: 'get', taskId: delivery!.toolUseId },
    })
    expect(toolSpecs?.map((spec) => spec.name)).toContain(delivery!.name)
    expect(agent.messages.flatMap((message) => message.content)).toContainEqual({
      type: 'toolResultBlock',
      toolUseId: delivery!.toolUseId,
      status: 'success',
      content: [
        {
          type: 'jsonBlock',
          json: {
            taskId: delivery!.toolUseId,
            toolUseId: 'work-use',
            toolName: 'work',
            status: 'completed',
            createdAt: expect.any(String),
            lastUpdatedAt: expect.any(String),
          },
        },
        { type: 'textBlock', text: 'done:background' },
      ],
    })
  })

  describe('background tool cancellation', () => {
    // AbortError from a tool is delivered as cancellation (#5426).
    it.each(['DOMException', 'Error'])('delivers %s AbortError and finishes the invocation', async (errorForm) => {
      const work = tool({
        name: 'work',
        description: 'Await an aborted operation.',
        inputSchema: z.object({}),
        callback: async () => {
          const controller = new AbortController()
          if (errorForm === 'Error') controller.abort(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          else controller.abort()
          controller.signal.throwIfAborted()
          return 'unreachable'
        },
      })
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'work',
          toolUseId: 'work-use',
          input: { _background_execution: true },
        })
        .addTurn({ type: 'textBlock', text: 'Task admitted.' })
        .addTurn({ type: 'textBlock', text: 'Cancellation received.' })
      const agent = new Agent({ model, tools: [work], backgroundTasks: { agentic: [work] }, printer: false })

      const result = await agent.invoke('Run work.')

      expect(result.stopReason).toBe('endTurn')
      const [delivery] = deliveries(agent)
      expect(deliveries(agent)).toHaveLength(1)
      expect(agent.messages.flatMap((message) => message.content)).toContainEqual({
        type: 'toolResultBlock',
        toolUseId: delivery!.toolUseId,
        status: 'success',
        content: [
          {
            type: 'jsonBlock',
            json: {
              taskId: delivery!.toolUseId,
              toolUseId: 'work-use',
              toolName: 'work',
              status: 'cancelled',
              createdAt: expect.any(String),
              lastUpdatedAt: expect.any(String),
            },
          },
        ],
      })
      expect(persistedTasks(agent)).toBeUndefined()
    })
  })

  it('applies always and never policies per tool', async () => {
    const executions: string[] = []
    const seenInputs: unknown[] = []
    const background = tool({
      name: 'background',
      description: 'Run in the background.',
      inputSchema: z.object({}).passthrough(),
      callback: (input) => {
        seenInputs.push(input)
        executions.push('background')
      },
    })
    const foreground = tool({
      name: 'foreground',
      description: 'Run in the foreground.',
      inputSchema: z.object({}).passthrough(),
      callback: (input) => {
        seenInputs.push(input)
        executions.push('foreground')
      },
    })
    const incompatible = tool({
      name: 'summarize_context',
      description: 'Cannot run in the background.',
      inputSchema: z.object({}),
      callback: () => executions.push('incompatible'),
    })
    const model = new MockMessageModel()
      .addTurn([
        {
          type: 'toolUseBlock',
          name: 'foreground',
          toolUseId: 'background-use',
          input: { _background_execution: false },
        },
        {
          type: 'toolUseBlock',
          name: 'foreground',
          toolUseId: 'foreground-use',
          input: { _background_execution: true },
        },
        { type: 'toolUseBlock', name: 'foreground', toolUseId: 'incompatible-use', input: {} },
      ])
      .addTurn({ type: 'textBlock', text: 'Task admitted.' })
      .addTurn({ type: 'textBlock', text: 'Result received.' })
    const agent = new Agent({
      model,
      tools: [background, foreground],
      backgroundTasks: { always: [background, incompatible], never: ['*'] },
      printer: false,
    })
    let toolSpecs: readonly ToolSpec[] | undefined
    agent.addMiddleware(InvokeModelStage, async function* (context, next) {
      toolSpecs ??= context.toolSpecs
      return yield* next(context)
    })
    agent.addHook(BeforeToolCallEvent, (event) => {
      if (event.toolUse.toolUseId === 'background-use') event.toolUse.name = 'background'
      if (event.toolUse.toolUseId === 'incompatible-use') event.selectedTool = incompatible
    })

    await agent.invoke('Run both.')

    expect(executions.sort()).toEqual(['background', 'foreground'])
    expect(seenInputs).toEqual([{}, {}])
    expect(executions).not.toContain('incompatible')
    expect(deliveries(agent)).toEqual([
      {
        type: 'toolUseBlock',
        name: 'strands_manage_background_task',
        toolUseId: expect.any(String),
        input: { mode: 'get', taskId: expect.any(String) },
      },
    ])
    for (const name of ['background', 'foreground']) {
      expect(toolSpecs?.find((spec) => spec.name === name)?.inputSchema?.properties).not.toHaveProperty(
        '_background_execution'
      )
    }
  })

  it.each([
    { backgroundTasks: true, toolName: 'strands_manage_background_task' },
    { backgroundTasks: { manageToolName: 'lookup' }, toolName: 'lookup' },
  ])('rejects the management tool name $toolName when another tool has it', async ({ backgroundTasks, toolName }) => {
    const existing = tool({
      name: toolName,
      description: 'Already registered.',
      inputSchema: z.object({}),
      callback: () => 'original',
    })
    const agent = new Agent({ model: new MockMessageModel(), tools: [existing], backgroundTasks, printer: false })

    await expect(agent.initialize()).rejects.toThrow(
      new ToolValidationError(`manageToolName=<${toolName}> | tool already registered`)
    )
  })

  it('lets a user tool named load_tools run in the background', async () => {
    const loadTools = tool({
      name: 'load_tools',
      description: 'Load data.',
      inputSchema: z.object({}),
      callback: () => 'done',
    })
    const agent = new Agent({
      model: new MockMessageModel(),
      tools: [loadTools],
      backgroundTasks: { always: [loadTools] },
      printer: false,
    })

    await expect(agent.initialize()).resolves.toBeUndefined()
  })

  it('rejects conflicting tool policies', () => {
    const work = tool({
      name: 'work',
      description: 'Perform work.',
      inputSchema: z.object({}),
      callback: () => 'done',
    })

    expect(
      () =>
        new Agent({
          model: new MockMessageModel(),
          tools: [work],
          backgroundTasks: { always: [work], never: [work] },
        })
    ).toThrow("Tool 'work' cannot be configured as both 'always' and 'never'")
  })

  it('runs queued work under the request that submitted it, even after that request returned', async () => {
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocker = tool({
      name: 'blocker',
      description: 'Hold the only execution slot.',
      inputSchema: z.object({}),
      callback: async () => {
        await released
        return 'unblocked'
      },
    })
    let probeRan = false
    let probeInvocationContext: InvocationContext | undefined
    const probe = tool({
      name: 'probe',
      description: 'Record the request it runs under.',
      inputSchema: z.object({}),
      callback: (_input, context) => {
        probeRan = true
        probeInvocationContext = context?.invocationContext
        return 'probed'
      },
    })
    const model = new MockMessageModel()
      .addTurn([
        { type: 'toolUseBlock', name: 'blocker', toolUseId: 'blocker-use', input: { _background_execution: true } },
        { type: 'toolUseBlock', name: 'probe', toolUseId: 'probe-use', input: { _background_execution: true } },
      ])
      .addTurn({ type: 'textBlock', text: 'Tasks admitted.' })
    const agent = new Agent({
      model,
      tools: [blocker, probe],
      backgroundTasks: { waitForCompletion: false, maxConcurrency: 1 },
      printer: false,
    })
    let submittingInvocationContext: InvocationContext | undefined
    agent.addHook(BeforeModelCallEvent, (event) => {
      submittingInvocationContext ??= event?.invocationContext
    })

    await agent.invoke('Run both.')
    expect(probeRan).toBe(false)

    release()
    await expect.poll(() => probeRan).toBe(true)
    expect(submittingInvocationContext).toBeDefined()
    expect(probeInvocationContext).toBe(submittingInvocationContext)
  })

  // https://github.com/strands-agents/harness-sdk/issues/5083
  it('rejects a bare string where a selector array is expected', () => {
    expect(
      () =>
        new Agent({
          model: new MockMessageModel(),
          backgroundTasks: { never: 'shell' } as unknown as BackgroundTasksConfig,
        })
    ).toThrow("'never' must be an array of tools or tool names, got the string 'shell'")
  })

  it('delivers work that finishes between invocations', async () => {
    const image = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1, 2, 3]) } })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const work = tool({
      name: 'work',
      description: 'Perform deferred work.',
      inputSchema: z.object({}),
      callback: async () => {
        await released
        return [new TextBlock('done'), image]
      },
    })
    const model = new MockMessageModel()
      .addTurn({
        type: 'toolUseBlock',
        name: 'work',
        toolUseId: 'work-use',
        input: { _background_execution: true },
      })
      .addTurn({ type: 'textBlock', text: 'Task admitted.' })
    const agent = new Agent({
      model,
      tools: [work],
      backgroundTasks: { waitForCompletion: false },
      printer: false,
    })

    await agent.invoke('Run work.')
    expect(deliveries(agent)).toEqual([])
    expect(() => agent.loadSnapshot(agent.takeSnapshot({ include: ['state'] }))).toThrow(
      'Cannot load a snapshot while background tasks are still tracked'
    )

    release()
    await expect
      .poll(() => persistedTasks(agent))
      .toEqual([
        {
          taskId: expect.any(String),
          toolUseId: 'work-use',
          toolName: 'work',
          status: 'completed',
          createdAt: expect.any(String),
          lastUpdatedAt: expect.any(String),
          result: { content: [{ text: 'done' }, image.toJSON()] },
        },
      ])
    const taskId = persistedTasks(agent)![0]!.taskId
    const inspected = await agent.tool.strands_manage_background_task!.invoke(
      { mode: 'get', taskId },
      { recordDirectToolCall: false }
    )
    expect(inspected.content.slice(1)).toEqual([new TextBlock('done'), image])
    const snapshot = agent.takeSnapshot({ preset: 'session' })
    const restored = new Agent({
      model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Result received.' }),
      tools: [],
      backgroundTasks: {},
      printer: false,
    })
    restored.loadSnapshot(snapshot)
    await restored.invoke('Continue.')

    expect(deliveries(restored)).toHaveLength(1)
    // Recovered from a snapshot: the delivering invocation is not the one that
    // dispatched the task, so the metadata carries provenance.
    const [inspectedMetadata, ...inspectedResult] = inspected.content
    expect(restored.messages.flatMap((message) => message.content)).toContainEqual({
      type: 'toolResultBlock',
      toolUseId: taskId,
      status: 'success',
      content: [
        new JsonBlock({
          json: {
            ...((inspectedMetadata as JsonBlock).json as object),
            startedBy: 'an earlier request in this conversation',
          },
        }),
        ...inspectedResult,
      ],
    })
    expect(persistedTasks(restored)).toBeUndefined()
  })

  it('stops waiting for running tasks when the invocation is cancelled', async () => {
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const work = tool({
      name: 'work',
      description: 'Perform deferred work.',
      inputSchema: z.object({}),
      callback: async () => {
        await released
        return 'done'
      },
    })
    const abort = tool({
      name: 'abort',
      description: 'Cancel the invocation.',
      inputSchema: z.object({}),
      callback: (_input, context) => {
        context!.agent.cancel()
        return 'aborting'
      },
    })
    const model = new MockMessageModel()
      .addTurn([
        { type: 'toolUseBlock', name: 'work', toolUseId: 'work-use', input: { _background_execution: true } },
        { type: 'toolUseBlock', name: 'abort', toolUseId: 'abort-use', input: {} },
      ])
      .addTurn({ type: 'textBlock', text: 'unreachable' })
    const agent = new Agent({ model, tools: [work, abort], backgroundTasks: {}, printer: false })

    const result = await agent.invoke('Run work.')

    expect(result.stopReason).toBe('cancelled')
    expect(persistedTasks(agent)![0]!.status).toBe('working')
    release()
    await expect.poll(() => persistedTasks(agent)![0]!.status).toBe('completed')
  })

  it('keeps a result for the next invocation when a hook cancels after it was queued for delivery', async () => {
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const work = tool({
      name: 'work',
      description: 'Perform deferred work.',
      inputSchema: z.object({}),
      callback: async () => {
        await released
        return 'done'
      },
    })
    const model = new MockMessageModel()
      .addTurn({ type: 'toolUseBlock', name: 'work', toolUseId: 'work-use', input: { _background_execution: true } })
      .addTurn({ type: 'textBlock', text: 'Task admitted.' })
      .addTurn({ type: 'textBlock', text: 'Result received.' })
    // Plugins register before BackgroundTasks, so this AfterInvocationEvent callback runs after its delivery.
    const cancelOnce: Plugin = {
      name: 'cancel-once',
      initAgent: (agent) => {
        let armed = true
        agent.addHook(AfterInvocationEvent, () => {
          if (armed) agent.cancel()
          armed = false
        })
      },
    }
    const agent = new Agent({ model, tools: [work], backgroundTasks: {}, plugins: [cancelOnce], printer: false })

    const pending = agent.invoke('Run work.')
    await expect.poll(() => agent.messages.at(-1)?.content[0]).toMatchObject({ text: 'Task admitted.' })
    release()
    const result = await pending

    expect(result.stopReason).toBe('endTurn')
    expect(deliveries(agent)).toHaveLength(0)
    expect(model.callCount).toBe(2)

    await agent.invoke('Continue.')

    expect(deliveries(agent)).toHaveLength(1)
    expect(persistedTasks(agent)).toBeUndefined()
  })

  describe('cancelBackgroundTasks', () => {
    function idleAgent(): Agent {
      const work = tool({
        name: 'work',
        description: 'Wait until cancelled.',
        inputSchema: z.object({}),
        callback: () => new Promise<string>(() => {}),
      })
      const model = new MockMessageModel()
        .addTurn(
          [0, 1].map((index) => ({
            type: 'toolUseBlock' as const,
            name: 'work',
            toolUseId: `work-${index}`,
            input: { _background_execution: true },
          }))
        )
        .addTurn({ type: 'textBlock', text: 'Tasks admitted.' })
      return new Agent({
        model,
        tools: [work],
        backgroundTasks: { waitForCompletion: false, maxConcurrency: 1 },
        printer: false,
      })
    }

    it('cancels queued and working tasks of an idle agent only when requested', async () => {
      const agent = idleAgent()
      await agent.invoke('Run work.')
      await expect.poll(() => persistedTasks(agent)?.map((task) => task.status)).toEqual(['working', 'queued'])

      agent.cancel()
      expect(persistedTasks(agent)?.map((task) => task.status)).toEqual(['working', 'queued'])

      agent.cancel({ cancelBackgroundTasks: true })
      await expect.poll(() => persistedTasks(agent)?.map((task) => task.status)).toEqual(['cancelled', 'cancelled'])
    })

    it('cancels background tasks from a tool on the agent loop', async () => {
      const work = tool({
        name: 'work',
        description: 'Wait until cancelled.',
        inputSchema: z.object({}),
        callback: () => new Promise<string>(() => {}),
      })
      const stopAll = tool({
        name: 'stop_all',
        description: 'Stop the agent and its background work.',
        inputSchema: z.object({}),
        callback: (_input, context) => {
          context!.agent.cancel({ cancelBackgroundTasks: true })
          return 'stopped'
        },
      })
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'work', toolUseId: 'work-use', input: { _background_execution: true } },
          { type: 'toolUseBlock', name: 'stop_all', toolUseId: 'stop-use', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'unreachable' })
      const agent = new Agent({ model, tools: [work, stopAll], backgroundTasks: {}, printer: false })

      const result = await agent.invoke('Run work, then stop.')

      expect(result.stopReason).toBe('cancelled')
      await expect.poll(() => persistedTasks(agent)?.[0]?.status).toBe('cancelled')
    })

    function approvalAgent(approvals = 1): Agent {
      const approval = tool({
        name: 'approval',
        description: 'Wait for approval.',
        inputSchema: z.object({}),
        callback: () => 'approved',
      })
      const model = new MockMessageModel()
        .addTurn(
          Array.from({ length: approvals }, (_, index) => ({
            type: 'toolUseBlock' as const,
            name: 'approval',
            toolUseId: `approval-use-${index}`,
            input: { _background_execution: true },
          }))
        )
        .addTurn({ type: 'textBlock', text: 'Task admitted.' })
        .addTurn({ type: 'textBlock', text: 'Continued.' })
        .addTurn({ type: 'textBlock', text: 'Done.' })
      const agent = new Agent({ model, tools: [approval], backgroundTasks: {}, printer: false })
      agent.addMiddleware(ExecuteToolStage, async function* (context, next) {
        context.interrupt<string>({ name: `approve-${context.toolUse.toolUseId}`, reason: 'Approve work?' })
        return yield* next(context)
      })
      return agent
    }

    it('cancels an input-required task so the next invoke does not re-raise its interrupt', async () => {
      const agent = approvalAgent()
      const interrupted = await agent.invoke('Run approval.')
      expect(interrupted.stopReason).toBe('interrupt')

      agent.cancel({ cancelBackgroundTasks: true })
      expect(persistedTasks(agent)?.map((task) => task.status)).toEqual(['cancelled'])
      const resumed = await agent.invoke('Continue.')

      expect(resumed.stopReason).toBe('endTurn')
      expect(agent._interruptState.activated).toBe(false)
      const [delivery] = deliveries(agent)
      const delivered = agent.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === 'toolResultBlock' && block.toolUseId === delivery!.toolUseId)
      expect(delivered).toMatchObject({ content: [{ type: 'jsonBlock', json: { status: 'cancelled' } }] })
    })

    it('finishes as cancelled whenever cancel lands while interrupt responses are applied', async () => {
      const stopReasons = new Set<string>()
      // Each round lands the cancel one microtask later, to cover every await on the resume path.
      for (let ticks = 1; ticks <= 40; ticks++) {
        const agent = approvalAgent()
        const interrupted = await agent.invoke('Run approval.')
        const resuming = agent.invoke([
          new InterruptResponseContent({ interruptId: interrupted.interrupts![0]!.id, response: 'yes' }),
        ])
        for (let tick = 0; tick < ticks; tick++) await Promise.resolve()
        agent.cancel({ cancelBackgroundTasks: true })
        stopReasons.add((await resuming).stopReason)
      }

      expect([...stopReasons]).toEqual(['cancelled'])
    })

    it('delivers each result once when cancel lands after a task interrupt is raised', async () => {
      const agent = approvalAgent(2)
      const interrupted = await agent.invoke('Run approvals.')
      let armed = true
      // Registered after the plugin, so it runs before the plugin's AfterInvocationEvent callback.
      agent.addHook(AfterInvocationEvent, () => {
        if (armed) agent.cancel({ cancelBackgroundTasks: true })
        armed = false
      })

      // Answering one of the two approvals makes the plugin raise the other one again.
      await agent.invoke([
        new InterruptResponseContent({ interruptId: interrupted.interrupts![0]!.id, response: 'yes' }),
      ])
      const continued = await agent.invoke('Continue.')

      expect(continued.stopReason).toBe('endTurn')
      expect(agent._interruptState.activated).toBe(false)
      expect(deliveries(agent)).toHaveLength(2)
    })

    it('ends the invocation when the caller cancelSignal aborts while a task waits for input', async () => {
      const agent = approvalAgent()
      const controller = new AbortController()
      agent.addHook(AfterToolsEvent, async () => {
        await expect.poll(() => persistedTasks(agent)?.[0]?.status).toBe('input_required')
        controller.abort()
      })
      let passes = 0
      agent.addHook(AfterInvocationEvent, () => {
        // Without this, a regression resumes forever instead of failing.
        if (++passes > 3) agent.cancel({ cancelBackgroundTasks: true })
      })

      const result = await agent.invoke('Run approval.', { cancelSignal: controller.signal })

      expect(result.stopReason).toBe('cancelled')
      expect(passes).toBe(1)
      expect((await agent.invoke('Continue.')).stopReason).toBe('interrupt')
    })

    it('cancels background tasks immediately while afterCurrentTools lets the tool batch finish', async () => {
      const work = tool({
        name: 'work',
        description: 'Wait until cancelled.',
        inputSchema: z.object({}),
        callback: () => new Promise<string>(() => {}),
      })
      const statusesAtStop: (string | undefined)[] = []
      const stopAll = tool({
        name: 'stop_all',
        description: 'Stop after this batch, and stop background work now.',
        inputSchema: z.object({}),
        callback: async (_input, context) => {
          context!.agent.cancel({ afterCurrentTools: true, cancelBackgroundTasks: true })
          await Promise.resolve()
          statusesAtStop.push(...(persistedTasks(agent)?.map((task) => task.status) ?? []))
          return 'stopped'
        },
      })
      const after = tool({
        name: 'after',
        description: 'Run after stop_all in the same batch.',
        inputSchema: z.object({}),
        callback: () => 'ran',
      })
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'work', toolUseId: 'work-use', input: { _background_execution: true } },
          { type: 'toolUseBlock', name: 'stop_all', toolUseId: 'stop-use', input: {} },
          { type: 'toolUseBlock', name: 'after', toolUseId: 'after-use', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'unreachable' })
      const agent = new Agent({
        model,
        tools: [work, stopAll, after],
        backgroundTasks: {},
        toolExecutor: 'sequential',
        printer: false,
      })

      const result = await agent.invoke('Run work, then stop.')

      expect(result.stopReason).toBe('cancelled')
      expect(statusesAtStop).toEqual(['cancelled'])
      const toolResults = agent.messages
        .flatMap((message) => message.content)
        .filter((block) => block.type === 'toolResultBlock')
        .map((block) => block.toolUseId)
      expect(toolResults).toEqual(expect.arrayContaining(['stop-use', 'after-use']))
    })

    it.each([false, true])(
      'returns without another model call when cancel lands while it waits for background completion (afterCurrentTools: %s)',
      async (afterCurrentTools) => {
        const work = tool({
          name: 'work',
          description: 'Wait until cancelled.',
          inputSchema: z.object({}),
          callback: () => new Promise<string>(() => {}),
        })
        const model = new MockMessageModel()
          .addTurn({
            type: 'toolUseBlock',
            name: 'work',
            toolUseId: 'work-use',
            input: { _background_execution: true },
          })
          .addTurn({ type: 'textBlock', text: 'Task admitted.' })
          .addTurn({ type: 'textBlock', text: 'Result received.' })
        const agent = new Agent({ model, tools: [work], backgroundTasks: {}, printer: false })

        const pending = agent.invoke('Run work.')
        await expect.poll(() => agent.messages.at(-1)?.content[0]).toMatchObject({ text: 'Task admitted.' })
        agent.cancel({ afterCurrentTools, cancelBackgroundTasks: true })
        const result = await pending

        expect(result.stopReason).toBe('endTurn')
        expect(result.lastMessage.content).toMatchObject([{ text: 'Task admitted.' }])
        expect(deliveries(agent)).toHaveLength(0)
        expect(model.callCount).toBe(2)

        const continued = await agent.invoke('Continue.')

        expect(continued.stopReason).toBe('endTurn')
        expect(deliveries(agent)).toHaveLength(1)
        expect(persistedTasks(agent)).toBeUndefined()
      }
    )

    it('ignores cancelBackgroundTasks before the agent has initialized', () => {
      const agent = new Agent({ model: new MockMessageModel(), tools: [], backgroundTasks: {}, printer: false })

      expect(() => agent.cancel({ cancelBackgroundTasks: true })).not.toThrow()
    })

    it('only cancels the invocation when background tasks are disabled', async () => {
      const stop = tool({
        name: 'stop',
        description: 'Stop the agent.',
        inputSchema: z.object({}),
        callback: (_input, context) => {
          context!.agent.cancel({ cancelBackgroundTasks: true })
          return 'stopped'
        },
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'stop', toolUseId: 'stop-use', input: {} })
        .addTurn({ type: 'textBlock', text: 'unreachable' })
      const agent = new Agent({ model, tools: [stop], printer: false })

      const result = await agent.invoke('Stop.')

      expect(result.stopReason).toBe('cancelled')
      expect(() => agent.cancel({ cancelBackgroundTasks: true })).not.toThrow()
    })
  })

  it('fails interrupted work restored from appState', async () => {
    const createdAt = '2026-08-27T12:00:00.000Z'
    const source = new Agent({ model: new MockMessageModel(), tools: [], printer: false })
    const interrupt = new Interrupt({
      id: 'tool:working:approve',
      name: 'approve',
      reason: 'Approve restored work?',
      source: 'tool',
    })
    source.appState.set(BACKGROUND_TASKS_STATE_KEY, [
      {
        taskId: 'working',
        toolUseId: 'working-use',
        toolName: 'working-work',
        status: 'input_required',
        createdAt,
        lastUpdatedAt: createdAt,
        interrupts: [interrupt],
      },
    ])
    source._interruptState.registerInterrupt(interrupt)
    source._interruptState.activate()
    const snapshot = source.takeSnapshot({ preset: 'session' })
    const agent = new Agent({
      model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Results received.' }),
      tools: [],
      backgroundTasks: {},
      printer: false,
    })
    agent.addHook(InitializedEvent, () => agent.loadSnapshot(snapshot))

    await agent.initialize()

    expect(persistedTasks(agent)?.find((task) => task.taskId === 'working')).toEqual({
      taskId: 'working',
      toolUseId: 'working-use',
      toolName: 'working-work',
      status: 'failed',
      createdAt,
      lastUpdatedAt: expect.any(String),
      error: { type: 'executionError', message: expect.any(String) },
    })
    await expect(
      agent.tool.strands_manage_background_task!.invoke(
        { mode: 'cancel', taskId: 'working' },
        { recordDirectToolCall: false }
      )
    ).resolves.toEqual({
      type: 'toolResultBlock',
      toolUseId: expect.any(String),
      status: 'success',
      content: [{ type: 'jsonBlock', json: { taskId: 'working', status: 'failed' } }],
    })

    await agent.invoke('Continue.')

    expect(deliveries(agent)).toEqual([
      {
        type: 'toolUseBlock',
        name: 'strands_manage_background_task',
        toolUseId: 'working',
        input: { mode: 'get', taskId: 'working' },
      },
    ])
  })

  it('surfaces and resumes interrupts from detached tools', async () => {
    let blockedStarted!: () => void
    const blockedToolStarted = new Promise<void>((resolve) => {
      blockedStarted = resolve
    })
    const approval = tool({
      name: 'approval',
      description: 'Wait for approval.',
      inputSchema: z.object({}),
      callback: () => 'approved',
    })
    const blocked = tool({
      name: 'blocked',
      description: 'Wait for release.',
      inputSchema: z.object({}),
      callback: async (_input, context) => {
        blockedStarted()
        await new Promise<void>((resolve) => {
          context!.cancelSignal.addEventListener('abort', () => resolve(), { once: true })
        })
        return 'cancelled'
      },
    })
    const model = new MockMessageModel()
      .addTurn([
        {
          type: 'toolUseBlock',
          name: 'approval',
          toolUseId: 'approval-use',
          input: { _background_execution: true },
        },
        {
          type: 'toolUseBlock',
          name: 'blocked',
          toolUseId: 'blocked-use',
          input: { _background_execution: true },
        },
      ])
      .addTurn({ type: 'textBlock', text: 'Task admitted.' })
      .addTurn({ type: 'textBlock', text: 'Task resumed.' })
      .addTurn({ type: 'textBlock', text: 'Result received.' })
    const agent = new Agent({ model, tools: [approval, blocked], backgroundTasks: {}, printer: false })
    let toolSpecs: readonly ToolSpec[] | undefined
    let response: string | undefined
    agent.addMiddleware(InvokeModelStage, async function* (context, next) {
      toolSpecs ??= context.toolSpecs
      return yield* next(context)
    })
    agent.addMiddleware(ExecuteToolStage, async function* (context, next) {
      if (context.toolUse.name === 'approval') {
        response = context.interrupt<string>({ name: 'approve', reason: 'Approve work?' }).response
      }
      return yield* next(context)
    })

    const interrupted = await agent.invoke('Run approval.')
    expect(interrupted.stopReason).toBe('interrupt')
    expect(interrupted.interrupts).toEqual([
      {
        id: expect.any(String),
        name: 'approve',
        reason: 'Approve work?',
        source: 'middleware',
      },
    ])

    await blockedToolStarted
    expect(
      toolSpecs?.find((spec) => spec.name === 'strands_manage_background_task')?.inputSchema?.properties
    ).not.toHaveProperty('_background_execution')
    const blockedTask = persistedTasks(agent)?.find((task) => task.toolName === 'blocked')
    expect(blockedTask).toBeDefined()
    await expect(
      agent.tool.strands_manage_background_task!.invoke(
        { mode: 'get', taskId: blockedTask!.taskId },
        { recordDirectToolCall: false }
      )
    ).resolves.toEqual({
      type: 'toolResultBlock',
      toolUseId: expect.any(String),
      status: 'success',
      content: [
        {
          type: 'jsonBlock',
          json: {
            taskId: blockedTask!.taskId,
            toolUseId: 'blocked-use',
            toolName: 'blocked',
            status: 'working',
            createdAt: expect.any(String),
            lastUpdatedAt: expect.any(String),
          },
        },
      ],
    })
    await expect(
      agent.tool.strands_manage_background_task!.invoke(
        { mode: 'cancel', taskId: blockedTask!.taskId },
        { recordDirectToolCall: false }
      )
    ).resolves.toEqual({
      type: 'toolResultBlock',
      toolUseId: expect.any(String),
      status: 'success',
      content: [{ type: 'jsonBlock', json: { taskId: blockedTask!.taskId, status: 'cancelled' } }],
    })

    await agent.invoke([
      new InterruptResponseContent({
        interruptId: interrupted.interrupts![0]!.id,
        response: 'yes',
      }),
    ])

    expect(response).toBe('yes')
    expect(deliveries(agent)).toHaveLength(2)
  })
})
