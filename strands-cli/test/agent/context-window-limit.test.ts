import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ModelContentBlockStopEvent,
  ModelMessageStartEvent,
  ModelMessageStopEvent,
  ModelMetadataEvent,
  type Message,
  type ModelStreamEvent,
} from '@strands-agents/sdk'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createInteractiveRuntime, type InteractiveRuntimeBackend } from '../../src/agent/runtime.js'
import { CliConfigStore } from '../../src/config/store.js'
import { contextWindowLimit } from '../../src/model/metadata.js'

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

async function turns({ backend }: InteractiveRuntimeBackend, count: number): Promise<void> {
  for (let turn = 1; turn <= count; turn++) {
    const stream = backend.stream(`question ${turn}`)
    while (!(await stream.next()).done);
  }
}

const transcript = (messages: readonly Message[]): string => JSON.stringify(messages)

describe('context window limit at run time', () => {
  it('compacts an open conversation that nears a limit, and not one without a limit', async () => {
    await open({}, async (runtime, setLimit) => {
      await turns(runtime, 5)
      expect(requests).toHaveLength(5)
      expect(transcript(runtime.runtime.agent.messages)).toContain('question 2')

      setLimit(64_000)
      await turns(runtime, 1)
      expect(requests.length).toBeGreaterThan(6)
      const sent = transcript(requests.at(-1)!)
      expect(sent).toContain('question 5')
      expect(sent).toContain('[Summarized: earlier messages')
      expect(sent).not.toContain('question 2')
    })
  })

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

  it('leaves a model object that the user built alone, and limits the model that /model takes instead', async () => {
    const model = new BedrockModel({ modelId: 'amazon.nova-pro-v1:0' })
    await open({ contextWindowLimit: 64_000, model }, async ({ runtime }) => {
      expect(contextWindowLimit(runtime.agent.model)).toBe(300_000)
      await runtime.restart(MODEL)
      expect(contextWindowLimit(runtime.agent.model)).toBe(64_000)
    })
  })
})
