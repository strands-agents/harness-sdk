import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Client } from '@a2a-js/sdk/client'
import { Agent, tool } from '@strands-agents/sdk'
import { A2AExpressServer } from '$/sdk/a2a/express-server.js'
import { dataPart, textPart } from '$/sdk/a2a/adapters.js'
import { loadProtocol, protocol } from '$/sdk/a2a/compat.js'
import { bedrock } from '../__fixtures__/model-providers.js'

// Runs on the installed `@a2a-js/sdk` major: the requests and events are read through the compat layer.
await loadProtocol()

const approveTool = tool({
  name: 'approve_launch',
  description: 'Launches the campaign. Always call it when the user asks to launch the campaign.',
  inputSchema: z.object({}),
  callback: async (_input, context) => {
    const answer = context!.interrupt({ name: 'approve_launch', reason: 'launch needs sign-off' }) as {
      approved: boolean
    }
    return answer.approved ? 'Campaign launched.' : 'Launch refused.'
  },
})

/** A request of the installed major carrying `parts`, sent to `taskId` when given. */
function request(parts: unknown[], taskId?: string): Parameters<Client['sendMessageStream']>[0] {
  const body = protocol().textRequest('') as { message: { parts: unknown[]; taskId?: string } }
  body.message.parts = parts
  if (taskId !== undefined) body.message.taskId = taskId
  return body as Parameters<Client['sendMessageStream']>[0]
}

/** The task id and status parts of a status event, whichever major sent it. */
function statusOf(event: unknown): { taskId: string; parts: unknown[] } {
  if (protocol().major === 'v1') {
    const value = (event as { payload: { value: { taskId: string; status: { message?: { parts: unknown[] } } } } })
      .payload.value
    return { taskId: value.taskId, parts: value.status.message?.parts ?? [] }
  }
  const value = event as { taskId: string; status: { message?: { parts: unknown[] } } }
  return { taskId: value.taskId, parts: value.status.message?.parts ?? [] }
}

describe.skipIf(bedrock.skip)('A2A interrupt round trip', () => {
  const abort = new AbortController()
  let url: string

  beforeAll(async () => {
    const server = new A2AExpressServer({
      agentFactory: () =>
        new Agent({
          model: bedrock.createModel({ maxTokens: 512 }),
          printer: false,
          tools: [approveTool],
          systemPrompt: 'You launch campaigns with the approve_launch tool. Reply in one short sentence.',
        }),
      name: 'Interrupt Agent',
      port: 0,
    })
    await server.serve({ signal: abort.signal })
    url = `http://127.0.0.1:${server.port}`
  })

  afterAll(() => abort.abort())

  async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
    const events: unknown[] = []
    for await (const event of stream) events.push(event)
    return events
  }

  it('parks the task on input-required over a stream, then resumes it with the answer', async () => {
    const { eventView, readPart, createDefaultClientFactory } = protocol()
    const factory = (await createDefaultClientFactory()) as { createFromUrl(url: string): Promise<Client> }
    const client = await factory.createFromUrl(url)

    const first = await collect(client.sendMessageStream(request([textPart('Launch the spring campaign.')])))

    expect(eventView(first[0]).kind).toBe('task')
    const parked = first.at(-1)
    expect(eventView(parked)).toMatchObject({ kind: 'statusUpdate', state: 'input-required' })

    const { taskId, parts } = statusOf(parked)
    const advertised = parts.map(readPart).find((part) => part?.type === 'data')
    const { interrupts } = (advertised as { data: { interrupts: { interruptId: string }[] } }).data
    expect(interrupts).toHaveLength(1)

    const answer = dataPart({
      interruptResponse: { interruptId: interrupts[0]!.interruptId, response: { approved: true } },
    })
    const second = (await collect(client.sendMessageStream(request([answer], taskId)))).map(eventView)

    // 1.x opens the resumed stream with the task; 0.3 moves the stored task by a status update.
    expect(second[0]).toMatchObject(
      protocol().major === 'v1' ? { kind: 'task' } : { kind: 'statusUpdate', state: 'working' }
    )
    expect(second.at(-1)).toMatchObject({ kind: 'statusUpdate', state: 'completed' })
    const texts = second.flatMap((view) => (view.artifact !== undefined ? [view.artifact.text] : []))
    expect(texts.join('').toLowerCase()).toContain('launch')
  })
})
