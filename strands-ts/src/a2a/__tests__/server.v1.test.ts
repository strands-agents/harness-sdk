import { beforeEach, describe, expect, it, vi } from 'vitest'
import { InMemoryTaskStore, ServerCallContext } from '@a2a-js/sdk/server'
import type { A2ARequestHandler } from '@a2a-js/sdk/server'
import { TaskState } from '@a2a-js/sdk'
import type { Message as A2AMessage, SendMessageRequest, Task } from '@a2a-js/sdk'
import { A2AServer } from '../server.js'
import { dataPart, newMessage, textPart } from '../__fixtures__/protocol-v1.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import type { JSONValue } from '../../types/json.js'
import type { InvokableAgent } from '../../types/agent.js'
import { AgentResult } from '../../types/agent.js'
import { Message, TextBlock } from '../../types/messages.js'
import { Interrupt } from '../../interrupt.js'

/** Exposes the request handler `A2AServer` serves, so a test can send requests without a socket. */
class HandlerServer extends A2AServer {
  get handler(): A2ARequestHandler {
    return this._requestHandler
  }
}

function request(message: A2AMessage, returnImmediately: boolean): SendMessageRequest {
  return {
    tenant: '',
    message,
    configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately },
    metadata: undefined,
  }
}

function statusText(task: Task): string | undefined {
  const content = task.status?.message?.parts[0]?.content
  return content?.$case === 'text' ? content.value : undefined
}

/** A refused answer: an interrupt response for an interrupt no run is waiting on. */
const REFUSED_PARTS = [dataPart({ interruptResponse: { interruptId: 'guessed-id', response: true } } as JSONValue)]

const FAILURES = [
  {
    desc: 'a failing agent',
    parts: [textPart('hello')],
    expected: 'Agent execution error: model unavailable',
  },
  {
    desc: 'a refused answer',
    parts: REFUSED_PARTS,
    expected: 'Agent execution error: Received interrupt responses but no interrupt is pending',
  },
] as const

const SEND_MODES = ['blocking send', 'non-blocking send', 'stream'] as const

/**
 * `@a2a-js/sdk` 1.x ends the task as failed when `execute()` throws, so the client gets a failed task under the
 * task's own id and not a JSON-RPC error. The executor therefore does not publish a failure of its own on 1.x.
 */
describe('A2AServer behind the 1.x request handler', () => {
  describe('when execute() throws on a new task', () => {
    // The SDK logs the rejected run with console.error.
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    it.each(FAILURES.flatMap((failure) => SEND_MODES.map((mode) => [failure.desc, mode, failure] as const)))(
      'ends %s as failed under the task id (%s)',
      async (_desc, mode, failure) => {
        const taskStore = new InMemoryTaskStore()
        const server = new HandlerServer({
          agentFactory: () =>
            new Agent({ model: new MockMessageModel().addTurn(new Error('model unavailable')), printer: false }),
          name: 'Failing Agent',
          taskStore,
        })
        const context = new ServerCallContext()
        const message = newMessage('msg-1', [...failure.parts], { contextId: 'ctx-1' })

        let taskId: string
        let sent: Task | undefined
        if (mode === 'stream') {
          let opened: string | undefined
          for await (const event of server.handler.sendMessageStream(request(message, false), context)) {
            if (event.payload?.$case === 'task') opened = event.payload.value.id
            if (event.payload?.$case === 'statusUpdate') {
              expect(event.payload.value.taskId).toBe(opened)
            }
          }
          taskId = opened!
        } else {
          const result = (await server.handler.sendMessage(
            request(message, mode === 'non-blocking send'),
            context
          )) as Task
          taskId = result.id
          if (mode === 'blocking send') sent = result
        }

        // A non-blocking send acknowledges the task first; the failure lands in the store.
        await expect
          .poll(async () => (await taskStore.load(taskId, context))?.status?.state, { timeout: 2000 })
          .toBe(TaskState.TASK_STATE_FAILED)
        const failed = (await taskStore.load(taskId, context))!

        expect(failed.id).toBe(taskId)
        expect(statusText(failed)).toStrictEqual(failure.expected)
        if (sent !== undefined) {
          expect(sent.status?.state).toBe(TaskState.TASK_STATE_FAILED)
          expect(statusText(sent)).toStrictEqual(failure.expected)
        }
      }
    )
  })

  describe('a task parked on an interrupt', () => {
    // An agent that stops on an interrupt emits no stream events, only the result.
    const interruptingAgent: InvokableAgent = {
      id: 'test-agent',
      name: 'Test Agent',
      invoke: vi.fn(),
      // eslint-disable-next-line require-yield
      async *stream() {
        return new AgentResult({
          stopReason: 'interrupt',
          lastMessage: new Message({ role: 'assistant', content: [new TextBlock('')] }),
          invocationState: {},
          interrupts: [new Interrupt({ id: 'int-1', name: 'approve', source: 'tool' })],
        })
      },
    }

    it('ends a resubscribe with the stored task, as the 0.3 handler did', async () => {
      const server = new HandlerServer({ agentFactory: () => interruptingAgent, name: 'Parking Agent' })
      const context = new ServerCallContext()
      const parked = (await server.handler.sendMessage(
        request(newMessage('msg-1', [textPart('launch')], { contextId: 'ctx-1' }), false),
        context
      )) as Task
      expect(parked.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED)

      // The SDK keeps the bus of an interrupted task open by default, which makes this loop wait for ever.
      const events: string[] = []
      for await (const event of server.handler.resubscribe({ tenant: '', id: parked.id }, context)) {
        events.push(event.payload?.$case ?? 'empty')
      }
      expect(events).toStrictEqual(['task'])
    })
  })
})
