import { defineHarnessAgentConfig } from '@strands-agents/harness'
import type { Agent } from '@strands-agents/sdk'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'

import { buildWithApprovals } from '../../src/agent/interventions.js'
import { createInteractiveRuntime } from '../../src/agent/runtime.js'
import { CliConfigStore } from '../../src/config/store.js'
import { agentProjectSource } from '../../src/project/source.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const NOVA = 'us.amazon.nova-2-lite-v1:0'
const options = { model: NOVA, session: false, memory: false, skills: false, builtinPlugins: [] } as const

const requestFields = (agent: Agent): unknown =>
  (agent.model.getConfig() as { additionalRequestFields?: unknown }).additionalRequestFields

beforeEach(() => {
  vi.stubEnv('AWS_REGION', 'us-west-2')
})

it('leaves reasoning off on Nova 2 in the chat until the user turns it on', async () => {
  const workspace = await temporaryDirectory('nova-effort')
  const owner = await createInteractiveRuntime({
    config: CliConfigStore.memory({}, { mcpDiscovery: false, skillDiscovery: false }),
    cwd: workspace,
    sessionRoot: join(workspace, 'catalog'),
    agentOptions: options,
  })
  try {
    const { runtime, backend } = await owner.createBackend({
      workspace,
      sessionDirectory: join(workspace, 'sessions'),
      peerEndpointId: 'a',
    })
    expect(requestFields(runtime.agent)).toBeUndefined()
    expect(backend.info().effort).toBe('Off')

    await runtime.setEffort('high')
    await runtime.prepareInvocation()
    expect(requestFields(runtime.agent)).toEqual({ reasoningConfig: { type: 'enabled', maxReasoningEffort: 'high' } })
  } finally {
    await owner.dispose()
  }
})

it('leaves reasoning off on Nova 2 outside the chat', async () => {
  const agent = await buildWithApprovals(options, { confirm: vi.fn() })
  expect(requestFields(agent)).toBeUndefined()
})

it.each(['typescript', 'python'] as const)('exports a Nova 2 agent that does not reason to %s', (language) => {
  expect(agentProjectSource(defineHarnessAgentConfig({ model: NOVA }), language)).toMatch(/effort[:=] ?['"]off['"]/)
})
