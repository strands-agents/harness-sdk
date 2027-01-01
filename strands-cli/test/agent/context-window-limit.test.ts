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
