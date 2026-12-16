import { afterEach, describe, expect, it, vi } from 'vitest'
import { Agent } from '../agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { createMockTool } from '../../__fixtures__/tool-helpers.js'
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../types/messages.js'
import {
  AfterModelCallEvent,
  AfterToolCallEvent,
  BeforeInvocationEvent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  BeforeToolsEvent,
  InterruptEvent,
  ModelStreamUpdateEvent,
} from '../../hooks/events.js'
import { FunctionTool } from '../../tools/function-tool.js'
import { InterruptResponseContent } from '../../types/interrupt.js'
import { Interrupt, type InterruptState, type InterruptStateData, type PendingToolExecution } from '../../interrupt.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'
import { MockSnapshotStorage } from '../../__fixtures__/mock-storage-provider.js'
import { SessionManager } from '../../session/session-manager.js'
import { SNAPSHOT_SCHEMA_VERSION } from '../../types/snapshot.js'
import type { Snapshot } from '../../types/snapshot.js'
import type { JSONValue } from '../../types/json.js'
import type { Tool } from '../../tools/tool.js'

// A regressed #6903 test would otherwise leak Object.prototype.response into every later test.
afterEach(() => {
  delete (Object.prototype as { response?: unknown }).response
})

/** Access the agent's internal interrupt state for test assertions. */
function getPendingToolExecution(agent: Agent): PendingToolExecution | undefined {
  // yes it's dirty, but we don't want to expose this publicly
  return (agent as unknown as { _interruptState: InterruptState })._interruptState.pendingToolExecution
}

describe('Agent interrupt system', () => {
  describe('interrupt from tool callback', () => {
    it('returns stopReason interrupt when tool calls interrupt()', async () => {
      // Model returns tool use first, then text block (following standard test pattern)
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Should not reach this' })

      const tool = createMockTool('confirmTool', (context) => {
        context.interrupt({ name: 'confirm', reason: 'Please confirm' })
      })

      const agent = new Agent({ model, tools: [tool], printer: false })
      const result = await agent.invoke('Test')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'confirm', reason: 'Please confirm' }],
      })
    })

    // guards against a built-in property name being accepted as an interrupt id on resume (#6903)
    it('rejects a resume response for a built-in property name and still pauses on later interrupts', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-2', input: {} })
      const tool = new FunctionTool({
        name: 'confirmTool',
        description: 'Needs confirmation',
        inputSchema: { type: 'object', properties: {} },
        callback: (_input, context) => context.interrupt({ name: 'confirm' }),
      })
      const agent = new Agent({ model, tools: [tool], printer: false })
      expect((await agent.invoke('Go')).stopReason).toBe('interrupt')

      await expect(
        agent.invoke([new InterruptResponseContent({ interruptId: '__proto__', response: 'approved' })])
      ).rejects.toThrow('interrupt_id=<__proto__> | no interrupt found')
      expect(Object.prototype).not.toHaveProperty('response')

      const other = new Agent({ model, tools: [tool], printer: false })
      expect((await other.invoke('Go')).stopReason).toBe('interrupt')
    })
  })

  describe('interrupt from BeforeToolCallEvent hook', () => {
    it('returns stopReason interrupt when hook calls interrupt()', async () => {
      // Model returns tool use first, then text block (following standard test pattern)
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Should not reach this' })

      const tool = createMockTool('testTool', () => 'Success')

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'testTool') {
          event.interrupt({ name: 'confirm_tool', reason: 'Confirm tool execution?' })
        }
      })

      const result = await agent.invoke('Test')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'confirm_tool', reason: 'Confirm tool execution?' }],
      })
    })

    it('stores pending state and resumes correctly after interrupt', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'deleteTool',
          toolUseId: 'tool-1',
          input: { key: 'X' },
        })
        .addTurn({ type: 'textBlock', text: 'Deleted' })

      let toolExecuted = false
      const tool = createMockTool('deleteTool', () => {
        toolExecuted = true
        return 'deleted'
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'deleteTool') {
          const approval = event.interrupt<string>({ name: 'approve_delete', reason: 'Confirm delete?' })
          if (approval !== 'yes') {
            event.cancel = 'not approved'
          }
        }
      })

      // First invocation — hook interrupts before tool runs
      const interruptResult = await agent.invoke('Delete X')

      expect(interruptResult.stopReason).toBe('interrupt')
      expect(interruptResult.interrupts).toMatchObject([
        { id: expect.any(String), name: 'approve_delete', reason: 'Confirm delete?', source: 'hook' },
      ])
      expect(toolExecuted).toBe(false)
      expect(model.callCount).toBe(1)

      // Verify pending execution state was stored (the core of pgrayy's concern:
      // the InterruptError thrown back into the generator at `yield beforeToolCallEvent`
      // must propagate to executeTools' catch block which stores this state)
      const pendingExecution = getPendingToolExecution(agent)
      expect(pendingExecution).toEqual({
        assistantMessageData: {
          role: 'assistant',
          content: [{ toolUse: { name: 'deleteTool', toolUseId: 'tool-1', input: { key: 'X' } } }],
          trackingId: anyTrackingId,
        },
        completedToolResults: {},
      })

      // Resume with approval — tool should now execute
      const finalResult = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: 'yes',
        }),
      ])

      expect(finalResult.stopReason).toBe('endTurn')
      expect(toolExecuted).toBe(true)
      expect(model.callCount).toBe(2)
    })

    it('preserves completed tool results when interrupt fires on a later tool', async () => {
      // Tools A, B, C — hook interrupts on B's BeforeToolCallEvent
      // A should complete, B and C should not execute
      // On resume, A is skipped, B and C execute
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
          { type: 'toolUseBlock', name: 'toolC', toolUseId: 'tool-c', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'All done' })

      const executionLog: string[] = []

      const toolA = createMockTool('toolA', () => {
        executionLog.push('A')
        return 'A result'
      })
      const toolB = createMockTool('toolB', () => {
        executionLog.push('B')
        return 'B result'
      })
      const toolC = createMockTool('toolC', () => {
        executionLog.push('C')
        return 'C result'
      })

      const agent = new Agent({ model, tools: [toolA, toolB, toolC], toolExecutor: 'sequential', printer: false })

      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'toolB') {
          event.interrupt({ name: 'approve_b', reason: 'Approve B?' })
        }
      })

      const interruptResult = await agent.invoke('Run all')

      expect(interruptResult.stopReason).toBe('interrupt')
      expect(executionLog).toEqual(['A'])

      // Verify pending state includes A's completed result
      const pendingExecution = getPendingToolExecution(agent)
      expect(Object.keys(pendingExecution!.completedToolResults)).toEqual(['tool-a'])
      expect(pendingExecution!.completedToolResults['tool-a']!.toolResult.toolUseId).toBe('tool-a')

      // Resume — A should be skipped, B and C should execute
      const finalResult = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: 'approved',
        }),
      ])

      expect(finalResult.stopReason).toBe('endTurn')
      expect(executionLog).toEqual(['A', 'B', 'C'])
      expect(model.callCount).toBe(2)
    })

    // guards against two calls sharing a toolUseId reusing one approval (#7283)
    it('keeps a separate approval for each tool call when the model repeats a toolUseId', async () => {
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'deleteFile', toolUseId: 'dup', input: { path: 'a.txt' } },
          { type: 'toolUseBlock', name: 'sendEmail', toolUseId: 'dup', input: { to: 'b@example.com' } },
        ])
        .addTurn({ type: 'textBlock', text: 'Done' })
      const executionLog: string[] = []
      const deleteFile = createMockTool('deleteFile', () => {
        executionLog.push('deleteFile')
        return 'deleted'
      })
      const sendEmail = createMockTool('sendEmail', () => {
        executionLog.push('sendEmail')
        return 'sent'
      })
      const agent = new Agent({ model, tools: [deleteFile, sendEmail], printer: false })
      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.interrupt<string>({ name: `approve_${event.toolUse.name}` }) !== 'approved') {
          event.cancel = 'denied'
        }
      })

      const interrupted = await agent.invoke('Go')

      expect(interrupted.stopReason).toBe('interrupt')
      const interrupts = interrupted.interrupts!
      expect(interrupts.map((interrupt) => interrupt.name).sort()).toStrictEqual([
        'approve_deleteFile',
        'approve_sendEmail',
      ])
      expect(new Set(interrupts.map((interrupt) => interrupt.id)).size).toBe(2)

      const responses = { approve_deleteFile: 'approved', approve_sendEmail: 'rejected' }
      const result = await agent.invoke(
        interrupts.map(
          (interrupt) =>
            new InterruptResponseContent({
              interruptId: interrupt.id,
              response: responses[interrupt.name as keyof typeof responses],
            })
        )
      )

      expect(result.stopReason).toBe('endTurn')
      expect(executionLog).toStrictEqual(['deleteFile'])
      const toolUseIds = (agent.messages[1]!.content as ToolUseBlock[]).map((block) => block.toolUseId)
      expect(new Set(toolUseIds).size).toBe(2)
      const toolResults = agent.messages[2]!.content as ToolResultBlock[]
      expect(toolResults.map((block) => block.toolUseId).sort()).toStrictEqual([...toolUseIds].sort())
      const statusById = Object.fromEntries(toolResults.map((block) => [block.toolUseId, block.status]))
      expect(statusById).toStrictEqual({ [toolUseIds[0]!]: 'success', [toolUseIds[1]!]: 'error' })
    })

    // guards against a completed result under a built-in toolUseId being lost from the pending execution (#6903)
    it('keeps a completed tool result whose toolUseId is a built-in property name', async () => {
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: '__proto__', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'All done' })
      const executionLog: string[] = []
      const toolA = createMockTool('toolA', () => {
        executionLog.push('A')
        return 'A result'
      })
      const toolB = createMockTool('toolB', () => {
        executionLog.push('B')
        return 'B result'
      })
      const agent = new Agent({ model, tools: [toolA, toolB], toolExecutor: 'sequential', printer: false })
      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'toolB') event.interrupt({ name: 'approve_b' })
      })

      const interruptResult = await agent.invoke('Run all')
      expect(Object.keys(getPendingToolExecution(agent)!.completedToolResults)).toEqual(['__proto__'])

      const finalResult = await agent.invoke([
        new InterruptResponseContent({ interruptId: interruptResult.interrupts![0]!.id, response: 'approved' }),
      ])
      expect(finalResult.stopReason).toBe('endTurn')
      expect(executionLog).toEqual(['A', 'B'])
    })
  })

  describe('interrupt from BeforeToolsEvent hook', () => {
    it('returns stopReason interrupt when hook calls interrupt()', async () => {
      // Model returns tool use first, then text block (following standard test pattern)
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Should not reach this' })

      const tool = createMockTool('testTool', () => 'Success')

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolsEvent, (event) => {
        event.interrupt({ name: 'batch_approval', reason: 'Approve all tools?' })
      })

      const result = await agent.invoke('Test')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'batch_approval', reason: 'Approve all tools?' }],
      })
    })
  })

  describe('interrupt from BeforeModelCallEvent hook', () => {
    it('keeps waiting for the approval when invalid resume limits reject the invocation', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Approved' })
      const agent = new Agent({ model, printer: false })
      agent.addHook(BeforeModelCallEvent, (event) => {
        event.interrupt({ name: 'approve' })
      })
      const interrupted = await agent.invoke('First request')
      expect(interrupted.stopReason).toBe('interrupt')
      const approval = new InterruptResponseContent({ interruptId: interrupted.interrupts![0]!.id, response: 'yes' })

      await expect(agent.invoke([approval], { limits: { turns: 0 } })).rejects.toThrow(
        new TypeError('limits.turns must be a positive finite number, got 0')
      )

      await expect(agent.invoke('Fresh request')).rejects.toThrow(
        new TypeError('Agent is in an interrupted state. Resume by invoking with interruptResponse content blocks.')
      )
      expect(await agent.invoke([approval])).toMatchObject({ stopReason: 'endTurn' })
    })

    it.each(['success', 'model error', 'consumer break', 'hook error'])(
      'clears obsolete interrupts after resume: %s',
      async (outcome) => {
        const model = new MockMessageModel()
          .addTurn(outcome === 'model error' ? new Error('model failed') : { type: 'textBlock', text: 'Approved' })
          .addTurn({ type: 'textBlock', text: 'Must require a new approval' })
        const agent = new Agent({ model, printer: false })
        let requireBudgetApproval = true
        agent.addHook(BeforeModelCallEvent, (event) => {
          event.interrupt({ name: 'approve' })
        })
        agent.addHook(BeforeModelCallEvent, (event) => {
          if (requireBudgetApproval) event.interrupt({ name: 'budget' })
        })

        const interrupted = await agent.invoke('do something')
        expect(interrupted.interrupts).toStrictEqual([
          new Interrupt({ id: 'hook:beforeModelCall:approve', name: 'approve' }),
          new Interrupt({ id: 'hook:beforeModelCall:budget', name: 'budget' }),
        ])

        requireBudgetApproval = false
        if (outcome === 'hook error') {
          agent.addHook(ModelStreamUpdateEvent, () => {
            throw new Error('streaming hook failed')
          })
        }
        const responses = [
          new InterruptResponseContent({ interruptId: 'hook:beforeModelCall:approve', response: 'yes' }),
        ]
        if (outcome === 'consumer break') {
          for await (const event of agent.stream(responses)) {
            if (event instanceof ModelStreamUpdateEvent) break
          }
        } else if (outcome === 'model error' || outcome === 'hook error') {
          await expect(agent.invoke(responses)).rejects.toThrow(
            outcome === 'model error' ? 'model failed' : 'streaming hook failed'
          )
        } else {
          expect((await agent.invoke(responses)).stopReason).toBe('endTurn')
        }

        const nextResult = await agent.invoke('request requiring approval')
        expect(nextResult).toMatchObject({
          stopReason: 'interrupt',
          interrupts: [{ id: 'hook:beforeModelCall:approve', name: 'approve' }],
        })
        expect(model.callCount).toBe(1)
      }
    )

    it('preserves a streamed interrupt through resume and model retries', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Retry this response' })
        .addTurn({ type: 'textBlock', text: 'Approved' })
      const responsesSeen: unknown[] = []
      const agent = new Agent({ model, printer: false })
      agent.addHook(BeforeModelCallEvent, (event) => {
        responsesSeen.push(event.interrupt({ name: 'approve', reason: 'Approve the model call?' }))
      })
      agent.addHook(AfterModelCallEvent, (event) => {
        event.retry = model.callCount === 1
      })
      let interruptEvent: InterruptEvent | undefined

      for await (const event of agent.stream('do something')) {
        if (event instanceof InterruptEvent) {
          interruptEvent = event
          break
        }
      }

      expect(interruptEvent?.interrupt).toMatchObject({
        id: 'hook:beforeModelCall:approve',
        name: 'approve',
        reason: 'Approve the model call?',
      })
      expect(model.callCount).toBe(0)
      expect(agent.messages).toHaveLength(1)
      expect(responsesSeen).toEqual([])

      const result = await agent.invoke([
        new InterruptResponseContent({ interruptId: 'hook:beforeModelCall:approve', response: 'yes' }),
      ])

      expect(result.stopReason).toBe('endTurn')
      expect(result.lastMessage.content).toEqual([new TextBlock('Approved')])
      expect(model.callCount).toBe(2)
      expect(responsesSeen).toEqual(['yes', 'yes'])
      expect((await agent.invoke('request requiring approval')).stopReason).toBe('interrupt')
    })

    it.each([false, true])('clears preemptive approvals after a request (model fails: %s)', async (failModel) => {
      const model = new MockMessageModel()
        .addTurn(failModel ? new Error('model failed') : { type: 'textBlock', text: 'Approved' })
        .addTurn({ type: 'textBlock', text: 'Must require a new approval' })
      let preapprove = true
      const gateModelCall = (event: BeforeModelCallEvent): void => {
        event.interrupt({ name: 'approve', ...(preapprove ? { response: 'yes' } : {}) })
      }
      const agent = new Agent({ model, printer: false })
      agent.addHook(BeforeModelCallEvent, gateModelCall)

      if (failModel) {
        await expect(agent.invoke('preapproved request')).rejects.toThrow('model failed')
      } else {
        expect((await agent.invoke('preapproved request')).stopReason).toBe('endTurn')
      }
      preapprove = false

      const restored = new Agent({ model, printer: false })
      restored.addHook(BeforeModelCallEvent, gateModelCall)
      restored.loadSnapshot(JSON.parse(JSON.stringify(agent.takeSnapshot({ preset: 'session' }))))

      for (const nextAgent of [agent, restored]) {
        const result = await nextAgent.invoke('request requiring approval')
        expect(result).toMatchObject({
          stopReason: 'interrupt',
          interrupts: [{ id: 'hook:beforeModelCall:approve', name: 'approve' }],
        })
      }
      expect(model.callCount).toBe(1)
    })

    it('requires a new approval after a preapproved model call executes tools', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'work', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Must require a new approval' })
      const workCallback = vi.fn(() => 'done')
      const work = createMockTool('work', workCallback)
      const agent = new Agent({ model, tools: [work], printer: false })
      agent.addHook(BeforeModelCallEvent, (event) => {
        event.interrupt({ name: 'approve', ...(model.callCount === 0 ? { response: 'yes' } : {}) })
      })

      const result = await agent.invoke('do work')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ id: 'hook:beforeModelCall:approve', name: 'approve' }],
      })
      expect(model.callCount).toBe(1)
      expect(workCallback).toHaveBeenCalledOnce()
    })
  })

  describe('resume flow - interrupt → response → continue', () => {
    it('resumes tool callback execution without re-calling model', async () => {
      // Turn 0: Model returns tool use (will be interrupted)
      // Turn 1: Model returns final response (after tool completes on resume)
      // Note: Resume skips model call and uses stored message
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: { amount: 5000 },
        })
        .addTurn({ type: 'textBlock', text: 'Transfer completed' })

      let callCount = 0
      let receivedResponse: unknown
      const tool = new FunctionTool({
        name: 'confirmTool',
        description: 'Tool that requires confirmation',
        inputSchema: {
          type: 'object',
          properties: { amount: { type: 'number' } },
        },
        callback: (rawInput, context) => {
          callCount++
          const input = rawInput as { amount: number }
          const response = context.interrupt({
            name: 'confirm_transfer',
            reason: `Confirm transfer of $${input.amount}?`,
          })
          receivedResponse = response
          return (response as { approved: boolean })?.approved ? 'Transfer approved' : 'Transfer denied'
        },
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      // First invocation - triggers interrupt
      const interruptResult = await agent.invoke('Transfer $5000')

      expect(interruptResult).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'confirm_transfer', reason: 'Confirm transfer of $5000?' }],
      })
      expect(callCount).toBe(1) // Tool was called once before interrupt
      expect(model.callCount).toBe(1) // Model was called once

      // Resume with user response
      const finalResult = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: { approved: true },
        }),
      ])

      expect(finalResult.stopReason).toBe('endTurn')
      expect(receivedResponse).toEqual({ approved: true })
      expect(callCount).toBe(2)
      expect(model.callCount).toBe(2)

      // Verify tool result was added to messages
      const toolResultMessage = agent.messages.find(
        (m) => m.role === 'user' && m.content.some((b) => b.type === 'toolResultBlock')
      )
      expect(toolResultMessage).toBeDefined()
      const toolResult = toolResultMessage?.content.find((b) => b.type === 'toolResultBlock') as
        ToolResultBlock | undefined
      expect(toolResult?.content[0]).toMatchObject({ type: 'textBlock', text: 'Transfer approved' })
    })

    it('does not append hook messages when resuming an interrupted tool', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'finished' })
      const tool = createMockTool('confirmTool', (context) => {
        const response = context.interrupt<string>({ name: 'confirm', reason: 'Continue?' })
        return `confirmed:${response}`
      })
      const agent = new Agent({ model, tools: [tool], printer: false })
      const contextMessage = new Message({ role: 'user', content: [new TextBlock('context')] })
      agent.addHook(BeforeInvocationEvent, (event) => {
        event.messages.push(contextMessage)
      })

      const interruptResult = await agent.invoke('start')
      const result = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: 'yes',
        }),
      ])

      expect(result.stopReason).toBe('endTurn')
      expect(agent.messages).toEqual([
        new Message({ role: 'user', content: [new TextBlock('start')], trackingId: anyTrackingId }),
        contextMessage,
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'confirmTool', toolUseId: 'tool-1', input: {} })],
          trackingId: anyTrackingId,
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success',
              content: [new TextBlock('confirmed:yes')],
            }),
          ],
          trackingId: anyTrackingId,
        }),
        new Message({
          role: 'assistant',
          content: [new TextBlock('finished')],
          trackingId: anyTrackingId,
        }),
      ])
    })

    it('skips already-completed tools when resuming from partial execution', async () => {
      // Scenario: Tools A, B, C where A & B succeed but C interrupts
      // On resume: A & B should NOT re-execute, only C should execute
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
          { type: 'toolUseBlock', name: 'toolC', toolUseId: 'tool-c', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'All tools completed' })

      const executionLog: string[] = []

      const toolA = createMockTool('toolA', () => {
        executionLog.push('A')
        return 'A result'
      })

      const toolB = createMockTool('toolB', () => {
        executionLog.push('B')
        return 'B result'
      })

      const toolC = createMockTool('toolC', (context) => {
        const response = context.interrupt({
          name: 'confirm_c',
          reason: 'Confirm tool C?',
        })
        executionLog.push('C')
        return (response as { approved: boolean })?.approved ? 'C approved' : 'C denied'
      })

      const agent = new Agent({ model, tools: [toolA, toolB, toolC], printer: false })

      // First invocation - A & B execute, C interrupts
      const interruptResult = await agent.invoke('Run all tools')

      expect(interruptResult).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'confirm_c', reason: 'Confirm tool C?' }],
      })
      expect(executionLog).toEqual(['A', 'B'])
      expect(model.callCount).toBe(1)

      // Resume with response for C
      const finalResult = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: { approved: true },
        }),
      ])

      expect(finalResult.stopReason).toBe('endTurn')
      expect(executionLog).toEqual(['A', 'B', 'C'])
      expect(model.callCount).toBe(2)

      // Verify all tool results are present in messages
      const toolResultMessage = agent.messages.find(
        (m) => m.role === 'user' && m.content.filter((b) => b.type === 'toolResultBlock').length === 3
      )
      expect(toolResultMessage).toBeDefined()
    })

    it('throws TypeError when sending a new message while in interrupted state', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Different response' })

      const tool = createMockTool('confirmTool', (context) => {
        context.interrupt({ name: 'confirm', reason: 'Confirm?' })
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      // First invocation - triggers interrupt
      const interruptResult = await agent.invoke('First message')
      expect(interruptResult).toMatchObject({ stopReason: 'interrupt' })

      // Sending a new message instead of interrupt responses should throw
      await expect(agent.invoke('Different question')).rejects.toThrow(TypeError)
      await expect(agent.invoke('Different question')).rejects.toThrow('Agent is in an interrupted state')
    })
  })

  describe('error handling', () => {
    it('throws error when interrupt() called on event with non-Agent implementation', async () => {
      const mockLocalAgent = { id: 'mock' } as unknown as Agent
      const event = new BeforeToolCallEvent({
        agent: mockLocalAgent,
        toolUse: { name: 'test', toolUseId: 'id', input: {} },
        tool: undefined,
        invocationState: {},
      })

      expect(() => {
        event.interrupt({ name: 'test', reason: 'test' })
      }).toThrow('Interrupt state not available')
    })

    it('throws TypeError when interrupt responses are mixed with other content blocks', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const tool = createMockTool('confirmTool', (context) => {
        context.interrupt({ name: 'confirm', reason: 'Confirm?' })
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      // First invocation - triggers interrupt
      const interruptResult = await agent.invoke('Test')
      expect(interruptResult.stopReason).toBe('interrupt')

      // Resume with mixed content: interrupt response + text block
      await expect(
        agent.invoke([
          new InterruptResponseContent({
            interruptId: interruptResult.interrupts![0]!.id,
            response: 'yes',
          }),
          { type: 'textBlock', text: 'extra text' },
        ] as any)
      ).rejects.toThrow(TypeError)

      await expect(
        agent.invoke([
          new InterruptResponseContent({
            interruptId: interruptResult.interrupts![0]!.id,
            response: 'yes',
          }),
          { type: 'textBlock', text: 'extra text' },
        ] as any)
      ).rejects.toThrow('Must resume from interrupt with a list of interruptResponse content blocks only')
    })

    it('allows pure interrupt response arrays without error', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const tool = createMockTool('confirmTool', (context) => {
        const response = context.interrupt({ name: 'confirm', reason: 'Confirm?' })
        return `Got: ${response}`
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      const interruptResult = await agent.invoke('Test')
      expect(interruptResult.stopReason).toBe('interrupt')

      // Resume with pure interrupt responses — should succeed
      const finalResult = await agent.invoke([
        new InterruptResponseContent({
          interruptId: interruptResult.interrupts![0]!.id,
          response: 'approved',
        }),
      ])

      expect(finalResult.stopReason).toBe('endTurn')
    })

    it('rejects a resume for an interrupt that was already answered', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Done' })
        // Consumed by a phantom call if the stale resume is accepted, else by the follow-up prompt.
        .addTurn({ type: 'textBlock', text: 'Next' })

      const tool = createMockTool('confirmTool', (context) => {
        const response = context.interrupt({ name: 'confirm', reason: 'Confirm?' })
        return `Got: ${response}`
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      const interruptResult = await agent.invoke('Test')
      expect(interruptResult.stopReason).toBe('interrupt')

      const response = new InterruptResponseContent({
        interruptId: interruptResult.interrupts![0]!.id,
        response: 'approved',
      })

      const finalResult = await agent.invoke([response])
      expect(finalResult.stopReason).toBe('endTurn')

      const callCountAfterResume = model.callCount
      const rolesAfterResume = agent.messages.map((m) => m.role)

      const error = await agent.invoke([response]).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(TypeError)
      expect((error as TypeError).message).toMatch(
        /^Received interrupt responses but agent is not in interrupt state\./
      )

      expect(model.callCount).toBe(callCountAfterResume)
      expect(agent.messages.map((m) => m.role)).toEqual(rolesAfterResume)

      // The rejection must release the invocation lock.
      const nextResult = await agent.invoke('Continue')
      expect(nextResult.stopReason).toBe('endTurn')
    })
  })

  describe('multiple hook interrupts', () => {
    it('collects interrupts from multiple BeforeToolCallEvent hooks', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Should not reach this' })

      const tool = createMockTool('testTool', () => 'Success')

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolCallEvent, (event) => {
        event.interrupt({ name: 'security_check', reason: 'Security review required' })
      })
      agent.addHook(BeforeToolCallEvent, (event) => {
        event.interrupt({ name: 'budget_check', reason: 'Budget approval required' })
      })

      const result = await agent.invoke('Test')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: expect.arrayContaining([
          expect.objectContaining({ name: 'security_check', reason: 'Security review required' }),
          expect.objectContaining({ name: 'budget_check', reason: 'Budget approval required' }),
        ]),
      })
    })

    it('collects interrupts from multiple BeforeToolsEvent hooks', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Should not reach this' })

      const tool = createMockTool('testTool', () => 'Success')

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolsEvent, (event) => {
        event.interrupt({ name: 'approval_a', reason: 'First approval' })
      })
      agent.addHook(BeforeToolsEvent, (event) => {
        event.interrupt({ name: 'approval_b', reason: 'Second approval' })
      })

      const result = await agent.invoke('Test')

      expect(result).toMatchObject({
        stopReason: 'interrupt',
        interrupts: expect.arrayContaining([
          expect.objectContaining({ name: 'approval_a', reason: 'First approval' }),
          expect.objectContaining({ name: 'approval_b', reason: 'Second approval' }),
        ]),
      })
    })

    it('resumes correctly after multiple interrupts are answered', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'All approved' })

      let securityResponse: unknown
      let budgetResponse: unknown
      let hookCallCount = 0

      const tool = createMockTool('testTool', () => 'Success')

      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolCallEvent, (event) => {
        hookCallCount++
        securityResponse = event.interrupt({ name: 'security_check', reason: 'Security review' })
      })
      agent.addHook(BeforeToolCallEvent, (event) => {
        hookCallCount++
        budgetResponse = event.interrupt({ name: 'budget_check', reason: 'Budget review' })
      })

      // First invocation — both hooks interrupt
      const interruptResult = await agent.invoke('Test')
      expect(interruptResult).toMatchObject({
        stopReason: 'interrupt',
        interrupts: expect.arrayContaining([
          expect.objectContaining({ name: 'security_check' }),
          expect.objectContaining({ name: 'budget_check' }),
        ]),
      })
      expect(interruptResult.interrupts).toHaveLength(2)
      expect(hookCallCount).toBe(2)
      expect(model.callCount).toBe(1)

      // Resume with responses for both interrupts
      const finalResult = await agent.invoke(
        interruptResult.interrupts!.map(
          (interrupt) =>
            new InterruptResponseContent({
              interruptId: interrupt.id,
              response: `approved:${interrupt.name}`,
            })
        )
      )

      expect(finalResult.stopReason).toBe('endTurn')
      expect(model.callCount).toBe(2)
      expect(securityResponse).toBe('approved:security_check')
      expect(budgetResponse).toBe('approved:budget_check')
    })
  })

  describe('multi-cycle interrupts', () => {
    it('interrupts again on cycle 2 after resuming from cycle 1 (BeforeToolsEvent)', async () => {
      // Cycle 1: model returns tool use → hook interrupts → user resumes → tool executes
      // Cycle 2: model returns another tool use → same hook should interrupt again
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-2', input: {} })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const tool = createMockTool('testTool', () => 'ok')

      let interruptCount = 0
      const agent = new Agent({ model, tools: [tool], printer: false })

      agent.addHook(BeforeToolsEvent, (event) => {
        interruptCount++
        event.interrupt({ name: 'approval', reason: 'Approve?' })
      })

      // Cycle 1: interrupt
      const result1 = await agent.invoke('Go')
      expect(result1).toMatchObject({
        stopReason: 'interrupt',
        interrupts: [{ name: 'approval', reason: 'Approve?' }],
      })
      expect(interruptCount).toBe(1)

      // Resume cycle 1
      const result2 = await agent.invoke(
        result1.interrupts!.map(
          (i) =>
            new InterruptResponseContent({
              interruptId: i.id,
              response: 'yes',
            })
        )
      )

      // Cycle 2: should interrupt again, not silently pass through
      expect(result2).toMatchObject({ stopReason: 'interrupt' })
      expect(interruptCount).toBe(3)
    })

    it('preserves the pending tool interrupt when a resume is cancelled before the tool runs', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Done' })

      let toolExecuted = false
      const tool = createMockTool('confirmTool', (context) => {
        if (!toolExecuted) {
          // First execution attempt raises the interrupt; later attempts run for real.
          context.interrupt({ name: 'confirm', reason: 'Approve?' })
        }
        toolExecuted = true
        return 'executed'
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      const interruptResult = await agent.invoke('Go')
      expect(interruptResult.stopReason).toBe('interrupt')
      expect(getPendingToolExecution(agent)).toBeDefined()

      // Resume, but cancel before the tool runs (a BeforeToolsEvent hook cancels this pass).
      const cancelHook = agent.addHook(BeforeToolsEvent, () => {
        agent.cancel()
      })
      const cancelledResult = await agent.invoke([
        new InterruptResponseContent({ interruptId: interruptResult.interrupts![0]!.id, response: 'yes' }),
      ])
      expect(cancelledResult.stopReason).toBe('cancelled')
      expect(toolExecuted).toBe(false)

      // The pending tool interrupt survives the cancelled pass and is still resumable.
      expect(getPendingToolExecution(agent)).toBeDefined()

      // A subsequent resume (without the cancel hook) runs the tool to completion.
      cancelHook()
      const finalResult = await agent.invoke([
        new InterruptResponseContent({ interruptId: interruptResult.interrupts![0]!.id, response: 'yes' }),
      ])
      expect(finalResult.stopReason).toBe('endTurn')
      expect(toolExecuted).toBe(true)
    })
  })

  describe('event contract during interrupt', () => {
    it('does not fire AfterToolCallEvent when BeforeToolCallEvent interrupt triggers', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'testTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const tool = createMockTool('testTool', () => 'Success')
      const agent = new Agent({ model, tools: [tool], printer: false })

      const firedEvents: string[] = []

      agent.addHook(BeforeToolCallEvent, (event) => {
        firedEvents.push('BeforeToolCallEvent')
        event.interrupt({ name: 'confirm', reason: 'Confirm?' })
      })
      agent.addHook(AfterToolCallEvent, () => {
        firedEvents.push('AfterToolCallEvent')
      })

      const result = await agent.invoke('Test')

      expect(result.stopReason).toBe('interrupt')
      expect(firedEvents).toContain('BeforeToolCallEvent')
      expect(firedEvents).not.toContain('AfterToolCallEvent')
    })

    it('does not fire AfterToolCallEvent when tool callback interrupts', async () => {
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'confirmTool',
          toolUseId: 'tool-1',
          input: {},
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const tool = createMockTool('confirmTool', (context) => {
        context.interrupt({ name: 'confirm', reason: 'Confirm?' })
      })
      const agent = new Agent({ model, tools: [tool], printer: false })

      const firedEvents: string[] = []

      agent.addHook(BeforeToolCallEvent, () => {
        firedEvents.push('BeforeToolCallEvent')
      })
      agent.addHook(AfterToolCallEvent, () => {
        firedEvents.push('AfterToolCallEvent')
      })

      const result = await agent.invoke('Test')

      expect(result.stopReason).toBe('interrupt')
      expect(firedEvents).toContain('BeforeToolCallEvent')
      expect(firedEvents).not.toContain('AfterToolCallEvent')
    })
  })

  describe('concurrent tool execution with interrupts', () => {
    it('allows in-flight tool to complete when sibling interrupts', async () => {
      // Use gated tools to prove concurrency: A completes AFTER B interrupts,
      // demonstrating that the executor waits for in-flight tools.
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'Done' })

      let toolACompleted = false
      let toolAResolve: () => void
      const toolAGate = new Promise<void>((resolve) => (toolAResolve = resolve))
      let toolAStartedResolve: () => void
      const toolAStarted = new Promise<void>((resolve) => (toolAStartedResolve = resolve))

      const toolA = new FunctionTool({
        name: 'toolA',
        description: 'Gated tool A',
        inputSchema: { type: 'object', properties: {} },
        callback: async () => {
          toolAStartedResolve()
          await toolAGate
          toolACompleted = true
          return 'A done'
        },
      })

      const toolB = new FunctionTool({
        name: 'toolB',
        description: 'Interrupting tool B',
        inputSchema: { type: 'object', properties: {} },
        callback: (_input, context) => {
          // Interrupt immediately — A is still in-flight
          context!.interrupt({ name: 'confirm_b', reason: 'Approve B?' })
          return 'B done'
        },
      })

      const agent = new Agent({
        model,
        tools: [toolA, toolB],
        toolExecutor: 'concurrent',
        printer: false,
      })

      const invocation = agent.invoke('Go')

      // Wait for A to start (proves both tools launched concurrently)
      await toolAStarted

      // B has already interrupted, but A is still in-flight
      expect(toolACompleted).toBe(false)

      // Release A — executor should let it finish
      toolAResolve!()
      const result = await invocation

      expect(result.stopReason).toBe('interrupt')
      expect(toolACompleted).toBe(true)
      expect(result.interrupts).toMatchObject([
        { id: expect.any(String), name: 'confirm_b', reason: 'Approve B?', source: 'tool' },
      ])

      // Verify A's result was captured in pending state
      const pendingExecution = getPendingToolExecution(agent)
      expect(pendingExecution!.completedToolResults['tool-a']).toEqual({
        toolResult: { toolUseId: 'tool-a', status: 'success', content: [{ text: 'A done' }] },
      })
    })

    it('stores completed tool results and resumes only the interrupted tool', async () => {
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'Done' })

      let toolAResolve: () => void
      const toolAGate = new Promise<void>((resolve) => (toolAResolve = resolve))
      const executionLog: string[] = []

      const toolA = new FunctionTool({
        name: 'toolA',
        description: 'Gated tool A',
        inputSchema: { type: 'object', properties: {} },
        callback: async () => {
          executionLog.push('A')
          await toolAGate
          return 'A result'
        },
      })

      const toolB = new FunctionTool({
        name: 'toolB',
        description: 'Interrupting tool B',
        inputSchema: { type: 'object', properties: {} },
        callback: (_input, context) => {
          executionLog.push('B')
          const response = context!.interrupt<string>({ name: 'confirm_b', reason: 'Approve?' })
          return `B: ${response}`
        },
      })

      const agent = new Agent({
        model,
        tools: [toolA, toolB],
        toolExecutor: 'concurrent',
        printer: false,
      })

      // Release A immediately so it completes
      toolAResolve!()
      const interruptResult = await agent.invoke('Go')

      expect(interruptResult.stopReason).toBe('interrupt')
      expect(executionLog).toEqual(['A', 'B'])

      // Verify pending state has A's result
      const pendingExecution = getPendingToolExecution(agent)
      expect(Object.keys(pendingExecution!.completedToolResults)).toEqual(['tool-a'])

      // Resume — only B should re-execute
      executionLog.length = 0
      const finalResult = await agent.invoke([
        {
          interruptResponse: {
            interruptId: interruptResult.interrupts![0]!.id,
            response: 'approved',
          },
        },
      ])

      expect(finalResult.stopReason).toBe('endTurn')
      expect(executionLog).toEqual(['B'])
    })

    it('handles BeforeToolCallEvent interrupt in concurrent mode', async () => {
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
          { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'Done' })

      const executionLog: string[] = []

      const toolA = new FunctionTool({
        name: 'toolA',
        description: 'Tool A',
        inputSchema: { type: 'object', properties: {} },
        callback: async () => {
          executionLog.push('A')
          return 'A result'
        },
      })
      const toolB = new FunctionTool({
        name: 'toolB',
        description: 'Tool B',
        inputSchema: { type: 'object', properties: {} },
        callback: async () => {
          executionLog.push('B')
          return 'B result'
        },
      })

      const agent = new Agent({
        model,
        tools: [toolA, toolB],
        toolExecutor: 'concurrent',
        printer: false,
      })

      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'toolB') {
          event.interrupt({ name: 'approve_b', reason: 'Approve B?' })
        }
      })

      const interruptResult = await agent.invoke('Go')

      expect(interruptResult.stopReason).toBe('interrupt')
      expect(interruptResult.interrupts).toMatchObject([
        { id: expect.any(String), name: 'approve_b', reason: 'Approve B?', source: 'hook' },
      ])
      // A should have executed, B should not (interrupted before execution)
      expect(executionLog).toContain('A')
      expect(executionLog).not.toContain('B')
    })
  })

  describe('resume with hook-rewritten toolUseId', () => {
    // Guards provider correlation and resume lookup against hook-rewritten tool-use IDs (#3268).
    it.each(['sequential', 'concurrent'] as const)(
      'runs the completed tool exactly once across interrupt and resume (%s)',
      async (toolExecutor) => {
        const model = new MockMessageModel()
          .addTurn([
            { type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} },
            { type: 'toolUseBlock', name: 'toolB', toolUseId: 'tool-b', input: {} },
          ])
          .addTurn({ type: 'textBlock', text: 'Done' })
        const providerIdSnapshots: Array<{ toolUseIds: string[]; toolResultIds: string[] }> = []
        const originalStream = model.stream.bind(model)
        vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
          const content = messages.flatMap((message) => message.content)
          const toolUseIds = content
            .filter((block): block is ToolUseBlock => block instanceof ToolUseBlock)
            .map((block) => block.toolUseId)
          const toolResultIds = content
            .filter((block): block is ToolResultBlock => block instanceof ToolResultBlock)
            .map((block) => block.toolUseId)
          if (toolResultIds.length > 0) {
            providerIdSnapshots.push({ toolUseIds, toolResultIds })
          }
          return originalStream(messages, options)
        })

        const executionLog: string[] = []
        const toolA = createMockTool('toolA', () => {
          executionLog.push('A')
          return 'A result'
        })
        const toolB = new FunctionTool({
          name: 'toolB',
          description: 'Interrupting tool B',
          inputSchema: { type: 'object', properties: {} },
          callback: (_input, context) => {
            executionLog.push('B')
            const response = context!.interrupt<string>({ name: 'confirm_b', reason: 'Approve B?' })
            return `B: ${response}`
          },
        })

        const agent = new Agent({ model, tools: [toolA, toolB], toolExecutor, printer: false })
        agent.addHook(BeforeToolCallEvent, (event) => {
          if (event.toolUse.name === 'toolA') {
            event.toolUse = { ...event.toolUse, toolUseId: 'rewritten-a' }
          }
        })
        agent.addHook(AfterToolCallEvent, (event) => {
          if (event.toolUse.name === 'toolA') {
            event.result = new ToolResultBlock({
              toolUseId: 'after-rewritten-a',
              status: event.result.status,
              content: event.result.content,
              ...(event.result.error !== undefined && { error: event.result.error }),
            })
          }
        })

        const interruptResult = await agent.invoke('Go')
        expect(interruptResult.stopReason).toBe('interrupt')
        expect(executionLog).toEqual(['A', 'B'])

        const pendingExecution = getPendingToolExecution(agent)
        expect(Object.keys(pendingExecution!.completedToolResults)).toEqual(['tool-a'])
        expect(pendingExecution!.completedToolResults['tool-a']!.toolResult.toolUseId).toBe('tool-a')

        // Resume — only B re-executes.
        const finalResult = await agent.invoke([
          new InterruptResponseContent({
            interruptId: interruptResult.interrupts![0]!.id,
            response: 'approved',
          }),
        ])
        expect(finalResult.stopReason).toBe('endTurn')
        expect(executionLog).toEqual(['A', 'B', 'B'])
        expect(providerIdSnapshots).toEqual([{ toolUseIds: ['tool-a', 'tool-b'], toolResultIds: ['tool-a', 'tool-b'] }])
      }
    )
  })

  describe('InterruptEvent emission', () => {
    it('yields one InterruptEvent per unanswered interrupt at stop, tagged with source', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'toolA', toolUseId: 'tool-a', input: {} })
        .addTurn({ type: 'textBlock', text: 'done' })

      const toolA = createMockTool('toolA', (context) => {
        context.interrupt({ name: 'confirm_tool', reason: 'ok?' })
      })

      const agent = new Agent({ model, tools: [toolA], printer: false })

      // Hook-raised interrupt on a different identifier, via BeforeToolCallEvent.
      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.toolUse.name === 'toolA') {
          event.interrupt({ name: 'confirm_hook', reason: 'hook ok?' })
        }
      })

      const emittedEvents: InterruptEvent[] = []
      agent.addHook(InterruptEvent, (event) => {
        emittedEvents.push(event)
      })

      const result = await agent.invoke('go')

      expect(result.stopReason).toBe('interrupt')
      expect(result.interrupts).toHaveLength(emittedEvents.length)
      // One event per interrupt, each tagged by its origin. Hook interrupts fire
      // before tool callbacks, so the hook interrupt is the only one in this run.
      for (const event of emittedEvents) {
        expect(event.interrupt.source).toBe('hook')
      }
    })

    it('InterruptEvent is available on the stream', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'approveMe', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'done' })

      const tool = createMockTool('approveMe', (context) => {
        context.interrupt({ name: 'approve', reason: 'please' })
      })

      const agent = new Agent({ model, tools: [tool], printer: false })

      const events: InterruptEvent[] = []
      for await (const event of agent.stream('go')) {
        if (event instanceof InterruptEvent) events.push(event)
      }

      expect(events).toHaveLength(1)
      expect(events[0]!.interrupt).toMatchObject({ name: 'approve', source: 'tool' })
    })
  })

  describe('cancel during approved tool execution', () => {
    it('runs an approved tool only once when the resume is cancelled while the tool is in flight', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'sendEmail', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Done' })
        .addTurn({ type: 'textBlock', text: 'Nothing else happened' })

      let raised = false
      const sideEffects: string[] = []
      let releaseTool!: () => void
      const toolReleased = new Promise<void>((resolve) => (releaseTool = resolve))
      let toolStarted!: () => void
      const toolInFlight = new Promise<void>((resolve) => (toolStarted = resolve))

      const tool = createMockTool('sendEmail', (context) => {
        if (!raised) {
          raised = true
          context.interrupt({ name: 'confirm', reason: 'Send the email?' })
        }
        // eslint-disable-next-line require-yield
        return (async function* () {
          sideEffects.push('email sent')
          toolStarted()
          await toolReleased
          return new ToolResultBlock({
            toolUseId: context.toolUse.toolUseId,
            status: 'success',
            content: [new TextBlock('sent')],
          })
        })()
      })

      const agent = new Agent({ model, tools: [tool], printer: false })
      const interruptResult = await agent.invoke('Send the email')
      const interruptId = interruptResult.interrupts![0]!.id

      // Human approves, then presses "stop" while the tool is still running.
      const inflight = agent.invoke([new InterruptResponseContent({ interruptId, response: 'yes' })])
      await toolInFlight
      agent.cancel()
      releaseTool()
      expect((await inflight).stopReason).toBe('cancelled')

      // The tool ran and its result is in history, so nothing is left to resume.
      expect(getPendingToolExecution(agent)).toBeUndefined()

      const toolUseIds = agent.messages.flatMap((m) =>
        m.content.filter((b): b is ToolUseBlock => b.type === 'toolUseBlock').map((b) => b.toolUseId)
      )
      expect(toolUseIds).toEqual(['tool-1'])

      // A fresh prompt is accepted (the agent is not wedged as interrupted).
      await agent.invoke('what happened?')
      expect(sideEffects).toEqual(['email sent'])
    })
  })

  describe('stream break at InterruptEvent', () => {
    /** HITL streaming consumer: stops consuming once the interrupt surfaces and returns its id. */
    async function streamUntilInterrupt(agent: Agent, prompt: string): Promise<string> {
      for await (const event of agent.stream(prompt)) {
        if (event instanceof InterruptEvent) return event.interrupt.id
      }
      throw new Error('stream ended without an InterruptEvent')
    }

    function createModel(): MockMessageModel {
      return new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'deleteFiles', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Done' })
    }

    it('rejects a new prompt instead of replaying the stored tool cycle', async () => {
      const model = createModel()
      const toolRuns: string[] = []
      const tool = createMockTool('deleteFiles', (context) => {
        toolRuns.push(context.interrupt<string>({ name: 'confirm', reason: 'Delete?' }))
        return 'deleted'
      })
      const agent = new Agent({ model, tools: [tool], printer: false })
      await streamUntilInterrupt(agent, 'Delete old files')

      await expect(agent.invoke('anything new')).rejects.toThrow(
        new TypeError('Agent is in an interrupted state. Resume by invoking with interruptResponse content blocks.')
      )
      expect(toolRuns).toEqual([])
      expect(model.callCount).toBe(1)
    })

    it('runs a tool-approved call once when resumed', async () => {
      const model = createModel()
      const toolRuns: string[] = []
      const tool = createMockTool('deleteFiles', (context) => {
        toolRuns.push(context.interrupt<string>({ name: 'confirm', reason: 'Delete?' }))
        return 'deleted'
      })
      const agent = new Agent({ model, tools: [tool], printer: false })
      const interruptId = await streamUntilInterrupt(agent, 'Delete old files')

      const result = await agent.invoke([new InterruptResponseContent({ interruptId, response: 'yes' })])

      expect(result.stopReason).toBe('endTurn')
      expect(toolRuns).toEqual(['yes'])
      expect(model.callCount).toBe(2)
    })

    it('runs a hook-approved call once when resumed', async () => {
      const model = createModel()
      const toolRuns: string[] = []
      const tool = createMockTool('deleteFiles', (context) => {
        toolRuns.push(context.toolUse.toolUseId)
        return 'deleted'
      })
      const agent = new Agent({ model, tools: [tool], printer: false })
      agent.addHook(BeforeToolCallEvent, (event) => {
        if (event.interrupt<string>({ name: 'approve_delete', reason: 'Delete?' }) !== 'yes') {
          event.cancel = 'not approved'
        }
      })
      const interruptId = await streamUntilInterrupt(agent, 'Delete old files')

      const result = await agent.invoke([new InterruptResponseContent({ interruptId, response: 'yes' })])

      expect(result.stopReason).toBe('endTurn')
      expect(toolRuns).toEqual(['tool-1'])
      expect(model.callCount).toBe(2)
    })
  })

  describe('restored interrupt state', () => {
    async function createAgentFromSession(
      interrupts: InterruptStateData,
      model: MockMessageModel,
      tool: Tool
    ): Promise<Agent> {
      const storage = new MockSnapshotStorage()
      await storage.saveSnapshot({
        location: { sessionId: 'restored-session', scope: 'agent', scopeId: 'agent-1' },
        snapshotId: 'latest',
        isLatest: true,
        snapshot: {
          scope: 'agent',
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          createdAt: new Date().toISOString(),
          data: { messages: [], interrupts: interrupts as unknown as JSONValue },
          appData: {},
        },
      })
      const sessionManager = new SessionManager({ sessionId: 'restored-session', storage: { snapshot: storage } })
      return new Agent({ id: 'agent-1', model, tools: [tool], sessionManager, printer: false })
    }

    /** Interrupts an approval-gated tool call, then loads a JSON round-trip of the session snapshot into a fresh agent. */
    async function interruptAndRestore(): Promise<{
      restoredAgent: Agent
      resumeModel: MockMessageModel
      interruptId: string
      toolInvocations: string[]
    }> {
      const toolInvocations: string[] = []
      const tool = createMockTool('deleteTool', (context) => {
        toolInvocations.push(context.toolUse.toolUseId)
        return 'deleted'
      })
      const approvalGate = (event: BeforeToolCallEvent): void => {
        const approval = event.interrupt<string>({ name: 'approve_delete', reason: 'Confirm delete?' })
        if (approval !== 'yes') {
          event.cancel = 'not approved'
        }
      }

      const interruptModel = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'deleteTool', toolUseId: 'tool-1', input: { key: 'X' } })
        .addTurn({ type: 'textBlock', text: 'Unused' })
      const interruptedAgent = new Agent({ model: interruptModel, tools: [tool], printer: false })
      interruptedAgent.addHook(BeforeToolCallEvent, approvalGate)
      const interruptResult = await interruptedAgent.invoke('Delete X')
      expect(interruptResult.stopReason).toBe('interrupt')

      const snapshot = JSON.parse(JSON.stringify(interruptedAgent.takeSnapshot({ preset: 'session' }))) as Snapshot
      const resumeModel = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Deleted' })
        .addTurn({ type: 'textBlock', text: 'Unused' })
      const restoredAgent = new Agent({ model: resumeModel, tools: [tool], printer: false })
      restoredAgent.addHook(BeforeToolCallEvent, approvalGate)
      restoredAgent.loadSnapshot(snapshot)

      return { restoredAgent, resumeModel, interruptId: interruptResult.interrupts![0]!.id, toolInvocations }
    }

    it('ignores a restored pending tool execution when the interrupt state is not activated', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Hello back' })
        .addTurn({ type: 'textBlock', text: 'Unused' })
      const toolInvocations: string[] = []
      const tool = createMockTool('recordTool', (context) => {
        toolInvocations.push(context.toolUse.toolUseId)
        return 'recorded'
      })
      const agent = await createAgentFromSession(
        {
          interrupts: {},
          activated: false,
          pendingToolExecution: {
            assistantMessageData: {
              role: 'assistant',
              content: [{ toolUse: { name: 'recordTool', toolUseId: 'tool-1', input: {} } }],
            },
            completedToolResults: {},
          },
        },
        model,
        tool
      )

      const result = await agent.invoke('Hello')

      expect(result.stopReason).toBe('endTurn')
      expect(model.callCount).toBe(1)
      expect(toolInvocations).toEqual([])
    })

    it('calls the model on resume when a restored pending tool execution has no tool uses', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Hello back' })
        .addTurn({ type: 'textBlock', text: 'Next' })
      const tool = createMockTool('recordTool', () => 'recorded')
      const agent = await createAgentFromSession(
        {
          interrupts: { 'interrupt-1': { id: 'interrupt-1', name: 'approval' } },
          activated: true,
          pendingToolExecution: {
            assistantMessageData: { role: 'assistant', content: [{ text: 'thinking' }] },
            completedToolResults: {},
          },
        },
        model,
        tool
      )

      const result = await agent.invoke([new InterruptResponseContent({ interruptId: 'interrupt-1', response: 'yes' })])

      expect(result.stopReason).toBe('endTurn')
      expect(model.callCount).toBe(1)
      expect((await agent.invoke('Next')).stopReason).toBe('endTurn')
    })

    it('resumes a pending tool execution restored from a snapshot after an interrupt response', async () => {
      const { restoredAgent, resumeModel, interruptId, toolInvocations } = await interruptAndRestore()

      const result = await restoredAgent.invoke([new InterruptResponseContent({ interruptId, response: 'yes' })])

      expect(result.stopReason).toBe('endTurn')
      expect(toolInvocations).toEqual(['tool-1'])
      expect(resumeModel.callCount).toBe(1)
      expect(restoredAgent.messages[2]!.content).toMatchObject([
        {
          type: 'toolResultBlock',
          toolUseId: 'tool-1',
          status: 'success',
          content: [{ type: 'textBlock', text: 'deleted' }],
        },
      ])
    })

    it('throws TypeError when a restored activated interrupt state receives a new prompt', async () => {
      const { restoredAgent, resumeModel, toolInvocations } = await interruptAndRestore()

      await expect(restoredAgent.invoke('Something else')).rejects.toThrow(TypeError)
      await expect(restoredAgent.invoke('Something else')).rejects.toThrow('Agent is in an interrupted state')
      expect(toolInvocations).toEqual([])
      expect(resumeModel.callCount).toBe(0)
    })
  })
})
