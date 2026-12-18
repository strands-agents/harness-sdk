import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Role, TaskState } from '@a2a-js/sdk'
import type { Message, Part, SendMessageRequest, StreamResponse } from '@a2a-js/sdk'
import { ClientFactory } from '@a2a-js/sdk/client'
import { Agent, tool } from '@strands-agents/sdk'
import { A2AExpressServer } from '$/sdk/a2a/express-server.js'
import { dataPart, textFromParts, textPart } from '$/sdk/a2a/adapters.js'
import { bedrock } from '../__fixtures__/model-providers.js'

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

function request(parts: Part[], taskId = ''): SendMessageRequest {
  const message: Message = {
    messageId: globalThis.crypto.randomUUID(),
    contextId: '',
    taskId,
    role: Role.ROLE_USER,
    parts,
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  }
  return { tenant: '', message, configuration: undefined, metadata: undefined }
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

  async function collect(stream: AsyncIterable<StreamResponse>): Promise<StreamResponse[]> {
    const events: StreamResponse[] = []
    for await (const event of stream) events.push(event)
    return events
  }

  it('parks the task on input-required over a stream, then resumes it with the answer', async () => {
    const client = await new ClientFactory().createFromUrl(url)

    const first = await collect(client.sendMessageStream(request([textPart('Launch the spring campaign.')])))

    expect(first[0]?.payload?.$case).toBe('task')
    const parked = first.at(-1)?.payload
    expect(parked?.$case).toBe('statusUpdate')
    if (parked?.$case !== 'statusUpdate') return
    expect(parked.value.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED)

    const advertised = parked.value.status?.message?.parts.find((part) => part.content?.$case === 'data')
    const { interrupts } = advertised?.content?.value as { interrupts: { interruptId: string }[] }
    expect(interrupts).toHaveLength(1)

    const answer = dataPart({
      interruptResponse: { interruptId: interrupts[0]!.interruptId, response: { approved: true } },
    })
    const second = await collect(client.sendMessageStream(request([answer], parked.value.taskId)))

    expect(second[0]?.payload?.$case).toBe('task')
    const done = second.at(-1)?.payload
    expect(done?.$case === 'statusUpdate' && done.value.status?.state).toBe(TaskState.TASK_STATE_COMPLETED)
    const texts = second.flatMap((event) =>
      event.payload?.$case === 'artifactUpdate' ? [textFromParts(event.payload.value.artifact?.parts ?? [])] : []
    )
    expect(texts.join('').toLowerCase()).toContain('launch')
  })
})
