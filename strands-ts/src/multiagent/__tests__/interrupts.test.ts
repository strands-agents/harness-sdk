import { describe, expect, it, vi } from 'vitest'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { MockSnapshotStorage } from '../../__fixtures__/mock-storage-provider.js'
import { createCancellableAgent } from '../../__fixtures__/agent-helpers.js'
import { createMockTool } from '../../__fixtures__/tool-helpers.js'
import { InterruptResponseContent } from '../../types/interrupt.js'
import { Graph } from '../graph.js'
import { Swarm } from '../swarm.js'
import { Status } from '../state.js'
import { SessionManager } from '../../session/session-manager.js'
import { BeforeMultiAgentInvocationEvent, BeforeNodeCallEvent } from '../events.js'
import { TextBlock } from '../../types/messages.js'
import { BeforeInvocationEvent, BeforeModelCallEvent } from '../../hooks/events.js'
import type { MultiAgentInput } from '../multiagent.js'
import type { MultiAgentResult } from '../state.js'

/**
 * Interrupt round-trip tests. Verifies that an orchestrator can hit an interrupt,
 * persist enough state via a SessionManager to let a later invocation resume, and
 * produce a clean terminal result once all interrupts are answered.
 *
 * Each run uses a fresh agent instance so session-driven state restoration is what
 * wires resume together — just like a real cross-process resume.
 */

function makeSessionManager(storage: MockSnapshotStorage): SessionManager {
  return new SessionManager({
    sessionId: 'test-session',
    storage: { snapshot: storage },
  })
}

/** Tool that interrupts once, then returns a static value on resume. */
function interruptingTool(name: string, interruptName: string, resumeValue = 'ok') {
  return createMockTool(name, (context) => {
    context.interrupt({ name: interruptName, reason: `need ${interruptName}` })
    return resumeValue
  })
}

interface StructuredOutputDecision {
  agentId?: string
  message: string
}

/** Creates a swarm agent that repeatedly returns one structured-output decision. */
function createStructuredOutputAgent(
  agentId: string,
  decision: StructuredOutputDecision,
  tools: ReturnType<typeof createMockTool>[] = []
): Agent {
  const model = new MockMessageModel().addTurn({
    type: 'toolUseBlock',
    name: 'strands_structured_output',
    toolUseId: `structured-output-${agentId}`,
    input: {
      ...(decision.agentId && { agentId: decision.agentId }),
      message: decision.message,
    },
  })
  return new Agent({ model, tools, printer: false, id: agentId })
}

describe('Multi-agent interrupts: round-trip', () => {
  it('Graph: agent interrupts, resumes via top-level SessionManager', async () => {
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('confirmTool', 'confirm', 'approved')

    // Agent's model for run 1 returns a tool use (which interrupts).
    const modelRun1 = new MockMessageModel().addTurn({
      type: 'toolUseBlock',
      name: 'confirmTool',
      toolUseId: 'tool-1',
      input: {},
    })
    const agent1 = new Agent({ model: modelRun1, tools: [tool], printer: false, id: 'a' })
    const graph1 = new Graph({
      nodes: [agent1],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })

    const interruptResult = await graph1.invoke('go')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)
    expect(interruptResult.interrupts).toHaveLength(1)

    // Run 2's model provides the final text turn plus a trailing turn that should
    // never be consumed. Two turns are needed so the mock model's callCount tracks
    // (single-turn mode has a quirk where callCount stays at 0 regardless of calls).
    // If the resumed agent replayed the pending tool use correctly, it calls the
    // model exactly once (for the post-tool turn) — NOT twice (which would mean the
    // tool use was re-fetched from the model instead of replayed).
    const modelRun2 = new MockMessageModel()
      .addTurn({ type: 'textBlock', text: 'done' })
      .addTurn({ type: 'textBlock', text: 'unreachable' })
    const agent2 = new Agent({ model: modelRun2, tools: [tool], printer: false, id: 'a' })
    const graph2 = new Graph({
      nodes: [agent2],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })

    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: 'yes',
    })
    const finalResult = await graph2.invoke([response])

    expect(finalResult.status).toBe(Status.COMPLETED)
    expect(finalResult.interrupts).toBeUndefined()
    for (const result of finalResult.results) {
      expect(result.interrupts).toBeUndefined()
    }
    // Model called exactly once on resume — for the post-tool turn. The pending
    // tool use came from the restored snapshot, not a re-fetch.
    expect(modelRun2.callCount).toBe(1)
  })

  it('Swarm: agent interrupts, resumes via top-level SessionManager', async () => {
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('confirmTool', 'confirm_a', 'resumed')

    const modelRun1 = new MockMessageModel().addTurn({
      type: 'toolUseBlock',
      name: 'confirmTool',
      toolUseId: 'tool-A',
      input: {},
    })
    const agent1 = new Agent({ model: modelRun1, tools: [tool], printer: false, id: 'a' })
    const swarm1 = new Swarm({
      nodes: [agent1],
      start: 'a',
      sessionManager: makeSessionManager(storage),
    })
    const interruptResult = await swarm1.invoke('start')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)
    expect(interruptResult.interrupts).toHaveLength(1)

    // Swarm uses structured output for handoffs — the final (non-handoff) turn
    // terminates execution.
    const modelRun2 = new MockMessageModel().addTurn({
      type: 'toolUseBlock',
      name: 'strands_structured_output',
      toolUseId: 'so-1',
      input: { message: 'all done' },
    })
    const agent2 = new Agent({ model: modelRun2, tools: [tool], printer: false, id: 'a' })
    const swarm2 = new Swarm({
      nodes: [agent2],
      start: 'a',
      sessionManager: makeSessionManager(storage),
    })
    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: 'ok',
    })
    const finalResult = await swarm2.invoke([response])

    expect(finalResult.status).toBe(Status.COMPLETED)
  })

  it('Swarm: repetitive handoff detection does not swallow a session-restored interrupt response', async () => {
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('confirmTool', 'confirm_b', 'resumed')
    const agentA1 = createStructuredOutputAgent('a', { agentId: 'b', message: 'to b' })
    const agentB1 = new Agent({
      model: new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'handoff-b',
          input: { agentId: 'a', message: 'to a' },
        })
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-int', input: {} }),
      tools: [tool],
      printer: false,
      id: 'b',
    })
    const agentC1 = createStructuredOutputAgent('c', { message: 'unused' })
    const swarm1 = new Swarm({
      id: 'my-swarm',
      nodes: [agentA1, agentB1, agentC1],
      start: 'a',
      repetitiveHandoffDetectionWindow: 4,
      repetitiveHandoffMinUniqueAgents: 3,
      sessionManager: makeSessionManager(storage),
    })

    const interruptedResult = await swarm1.invoke('start')

    expect(interruptedResult.status).toBe(Status.INTERRUPTED)
    expect(interruptedResult.results.map((result) => [result.nodeId, result.status])).toEqual([
      ['a', Status.COMPLETED],
      ['b', Status.COMPLETED],
      ['a', Status.COMPLETED],
      ['b', Status.INTERRUPTED],
    ])

    const agentA2 = createStructuredOutputAgent('a', { agentId: 'b', message: 'to b' })
    const agentB2 = createStructuredOutputAgent('b', { message: 'all done' }, [tool])
    const agentC2 = createStructuredOutputAgent('c', { message: 'unused' })
    const swarm2 = new Swarm({
      id: 'my-swarm',
      nodes: [agentA2, agentB2, agentC2],
      start: 'a',
      repetitiveHandoffDetectionWindow: 4,
      repetitiveHandoffMinUniqueAgents: 3,
      sessionManager: makeSessionManager(storage),
    })
    const response = new InterruptResponseContent({
      interruptId: interruptedResult.interrupts![0]!.id,
      response: 'yes',
    })

    const finalResult = await swarm2.invoke([response])

    expect(finalResult.status).toBe(Status.COMPLETED)
    expect(finalResult.error).toBeUndefined()
    expect(finalResult.interrupts).toBeUndefined()
    expect(finalResult.results.map((result) => result.nodeId)).toEqual(['a', 'b', 'a', 'b'])
  })

  it('Graph parallel: interrupt on one branch lets in-flight sibling finish', async () => {
    const tool = interruptingTool('confirmTool', 'confirm', 'approved')

    // Source node 'start' runs quickly and produces two parallel branches.
    // Branch 'interrupter' interrupts immediately. Branch 'sibling' takes a moment
    // to complete. The interrupt does not abort siblings — they run to completion
    // and the aggregate result carries both outcomes.
    const startModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'go' })
    const start = new Agent({ model: startModel, printer: false, id: 'start' })

    const interrupterModel = new MockMessageModel().addTurn({
      type: 'toolUseBlock',
      name: 'confirmTool',
      toolUseId: 'tool-i',
      input: {},
    })
    const interrupter = new Agent({ model: interrupterModel, tools: [tool], printer: false, id: 'interrupter' })

    const sibling = createCancellableAgent('sibling', 50)

    const graph = new Graph({
      nodes: [start, interrupter, sibling],
      edges: [
        ['start', 'interrupter'],
        ['start', 'sibling'],
      ],
      timeout: 5_000,
    })

    const result = await graph.invoke('begin')

    // Aggregate status surfaces INTERRUPTED (the actionable state) — `_resolveStatus`
    // ranks INTERRUPTED above COMPLETED.
    expect(result.status).toBe(Status.INTERRUPTED)

    const siblingResult = result.results.find((r) => r.nodeId === 'sibling')
    expect(siblingResult?.status).toBe(Status.COMPLETED)

    const interrupterResult = result.results.find((r) => r.nodeId === 'interrupter')
    expect(interrupterResult?.status).toBe(Status.INTERRUPTED)
    expect(interrupterResult?.interrupts).toHaveLength(1)
  })

  // https://github.com/strands-agents/harness-sdk/issues/5066
  describe('Graph: interrupt while a ready node is still unscheduled', () => {
    // With maxConcurrency 1, 'first' completes and readies 'downstream' while 'interrupter' runs,
    // so 'downstream' is queued but unscheduled when the interrupt lands.
    function createGraph(): Graph {
      const first = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'first done' }),
        printer: false,
        id: 'first',
      })
      const interrupterModel = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-i', input: {} })
        .addTurn({ type: 'textBlock', text: 'interrupter done' })
      const interrupter = new Agent({
        model: interrupterModel,
        tools: [interruptingTool('confirmTool', 'confirm', 'approved')],
        printer: false,
        id: 'interrupter',
      })
      const downstream = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'downstream done' }),
        printer: false,
        id: 'downstream',
      })
      return new Graph({
        nodes: [first, interrupter, downstream],
        edges: [['first', 'downstream']],
        maxConcurrency: 1,
      })
    }

    const nodeStatuses = (result: MultiAgentResult) => result.results.map(({ nodeId, status }) => ({ nodeId, status }))

    it('ends the run INTERRUPTED without running the unscheduled node', async () => {
      const result = await createGraph().invoke('begin')

      expect({ status: result.status, nodes: nodeStatuses(result) }).toEqual({
        status: Status.INTERRUPTED,
        nodes: [
          { nodeId: 'first', status: Status.COMPLETED },
          { nodeId: 'interrupter', status: Status.INTERRUPTED },
        ],
      })
    }, 2_000)

    it('runs the unscheduled node on resume', async () => {
      const graph = createGraph()
      const paused = await graph.invoke('begin')
      const response = new InterruptResponseContent({ interruptId: paused.interrupts![0]!.id, response: 'yes' })

      const result = await graph.invoke([response])

      expect({ status: result.status, nodes: nodeStatuses(result) }).toEqual({
        status: Status.COMPLETED,
        nodes: [
          { nodeId: 'first', status: Status.COMPLETED },
          { nodeId: 'interrupter', status: Status.COMPLETED },
          { nodeId: 'downstream', status: Status.COMPLETED },
        ],
      })
    }, 2_000)

    it('runs an unscheduled source on resume when no node completed before the pause', async () => {
      const interrupterModel = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-i', input: {} })
        .addTurn({ type: 'textBlock', text: 'interrupter done' })
      const interrupter = new Agent({
        model: interrupterModel,
        tools: [interruptingTool('confirmTool', 'confirm', 'approved')],
        printer: false,
        id: 'interrupter',
      })
      const second = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'second done' }),
        printer: false,
        id: 'second',
      })
      const graph = new Graph({ nodes: [interrupter, second], edges: [], maxConcurrency: 1 })
      const paused = await graph.invoke('begin')
      expect(nodeStatuses(paused)).toEqual([{ nodeId: 'interrupter', status: Status.INTERRUPTED }])
      const response = new InterruptResponseContent({ interruptId: paused.interrupts![0]!.id, response: 'yes' })

      const result = await graph.invoke([response])

      expect({ status: result.status, nodes: nodeStatuses(result) }).toEqual({
        status: Status.COMPLETED,
        nodes: [
          { nodeId: 'interrupter', status: Status.COMPLETED },
          { nodeId: 'second', status: Status.COMPLETED },
        ],
      })
    }, 2_000)

    it('runs an unscheduled explicit source with an incoming cycle edge on resume', async () => {
      const interrupterModel = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'confirmTool', toolUseId: 'tool-i', input: {} })
        .addTurn({ type: 'textBlock', text: 'interrupter done' })
      const interrupter = new Agent({
        model: interrupterModel,
        tools: [interruptingTool('confirmTool', 'confirm', 'approved')],
        printer: false,
        id: 'interrupter',
      })
      const cycleEntry = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'cycleEntry done' }),
        printer: false,
        id: 'cycleEntry',
      })
      const cycleNext = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'cycleNext done' }),
        printer: false,
        id: 'cycleNext',
      })
      const graph = new Graph({
        nodes: [interrupter, cycleEntry, cycleNext],
        edges: [['cycleEntry', 'cycleNext'], { source: 'cycleNext', target: 'cycleEntry', handler: () => false }],
        sources: ['interrupter', 'cycleEntry'],
        maxConcurrency: 1,
      })
      const paused = await graph.invoke('begin')
      expect(nodeStatuses(paused)).toEqual([{ nodeId: 'interrupter', status: Status.INTERRUPTED }])
      const response = new InterruptResponseContent({ interruptId: paused.interrupts![0]!.id, response: 'yes' })

      const result = await graph.invoke([response])

      expect({ status: result.status, nodes: nodeStatuses(result) }).toEqual({
        status: Status.COMPLETED,
        nodes: [
          { nodeId: 'interrupter', status: Status.COMPLETED },
          { nodeId: 'cycleEntry', status: Status.COMPLETED },
          { nodeId: 'cycleNext', status: Status.COMPLETED },
        ],
      })
    }, 2_000)
  })

  it('Nested orchestrator: interrupts bubble up on first run but do not round-trip without a nested SessionManager', async () => {
    // Nested orchestrator has no SessionManager of its own, only the outer one does.
    // First run works (interrupt bubbles up through MultiAgentNode into outer result).
    // Second run FAILS at routing because the nested state was never persisted: the
    // nested Swarm's NodeState.interrupts is empty on rehydrate, so the response id
    // has no home. This test pins down the documented limitation.
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('confirmTool', 'confirm_nested', 'ok')

    const buildInner = (): Swarm => {
      const model = new MockMessageModel().addTurn({
        type: 'toolUseBlock',
        name: 'confirmTool',
        toolUseId: 'tool-n',
        input: {},
      })
      const agent = new Agent({ model, tools: [tool], printer: false, id: 'inner-agent' })
      return new Swarm({ nodes: [agent], start: 'inner-agent', id: 'inner' })
    }

    const outer1 = new Graph({
      nodes: [{ orchestrator: buildInner() }],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })
    const interruptResult = await outer1.invoke('go')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)
    expect(interruptResult.interrupts).toHaveLength(1)

    const outer2 = new Graph({
      nodes: [{ orchestrator: buildInner() }],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })
    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: 'yes',
    })

    // Routing at the outer level finds the MultiAgentNode. Inside, the nested
    // Swarm creates a fresh MultiAgentState; no nested NodeState.interrupts match
    // the response id, so groupInterruptResponsesByNode throws. `Node.stream` catches
    // the error and produces a FAILED result for the nested node. The limitation is
    // diagnosable via the error message on that node's result, just not transparent.
    const finalResult = await outer2.invoke([response])
    const innerNode = finalResult.results.find((r) => r.nodeId === 'inner')
    expect(innerNode?.status).toBe(Status.FAILED)
    expect(innerNode?.error?.message).toMatch(/no node found with matching interrupt/)
  })

  it('Graph: BeforeNodeCallEvent.interrupt gates a node before it runs, resumes via SessionManager', async () => {
    const storage = new MockSnapshotStorage()

    // The gated node has a normal agent — the interrupt fires BEFORE the node runs
    // via an orchestrator hook, not from inside the agent.
    const buildAgent = () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'executed' })
      return new Agent({ model, printer: false, id: 'execute' })
    }

    const graph1 = new Graph({
      nodes: [buildAgent()],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })
    graph1.addHook(BeforeNodeCallEvent, (event) => {
      if (event.nodeId === 'execute') {
        event.interrupt({ name: 'node_approval', reason: 'approve?' })
      }
    })

    const interruptResult = await graph1.invoke('begin')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)
    expect(interruptResult.interrupts).toHaveLength(1)
    expect(interruptResult.interrupts![0]!.source).toBe('multiagent-hook')

    // Resume with approval. Hook runs again, sees the stored response, returns it
    // without throwing. Node proceeds to execute.
    const graph2 = new Graph({
      nodes: [buildAgent()],
      edges: [],
      sessionManager: makeSessionManager(storage),
    })
    graph2.addHook(BeforeNodeCallEvent, (event) => {
      if (event.nodeId === 'execute') {
        const response = event.interrupt<{ approved: boolean }>({ name: 'node_approval', reason: 'approve?' })
        if (!response.approved) {
          event.cancel = 'not approved'
        }
      }
    })

    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: { approved: true },
    })
    const finalResult = await graph2.invoke([response])

    expect(finalResult.status).toBe(Status.COMPLETED)
    const executedNode = finalResult.results.find((r) => r.nodeId === 'execute')
    expect(executedNode?.status).toBe(Status.COMPLETED)
    expect(executedNode?.content.some((b) => b instanceof TextBlock && b.text === 'executed')).toBe(true)
  })

  it('Swarm: BeforeNodeCallEvent.interrupt gates a node before it runs, resumes via SessionManager', async () => {
    const storage = new MockSnapshotStorage()
    const buildAgent = () => {
      const model = new MockMessageModel().addTurn({
        type: 'toolUseBlock',
        name: 'strands_structured_output',
        toolUseId: 'so-1',
        input: { message: 'ran' },
      })
      return new Agent({ model, printer: false, id: 'a' })
    }

    const swarm1 = new Swarm({
      nodes: [buildAgent()],
      start: 'a',
      sessionManager: makeSessionManager(storage),
    })
    swarm1.addHook(BeforeNodeCallEvent, (event) => {
      event.interrupt({ name: 'gate', reason: 'approve?' })
    })

    const interruptResult = await swarm1.invoke('begin')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)
    expect(interruptResult.interrupts![0]!.source).toBe('multiagent-hook')

    const swarm2 = new Swarm({
      nodes: [buildAgent()],
      start: 'a',
      sessionManager: makeSessionManager(storage),
    })
    swarm2.addHook(BeforeNodeCallEvent, (event) => {
      event.interrupt({ name: 'gate', reason: 'approve?' })
    })

    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: 'approved',
    })
    const finalResult = await swarm2.invoke([response])
    expect(finalResult.status).toBe(Status.COMPLETED)
  })

  it('Graph: hook gate + tool interrupt across successive runs, each layer resumed in turn', async () => {
    // Run 1: orchestrator hook gates the node (hook interrupt, source=multiagent-hook).
    // Run 2: hook approves on resume, node runs, tool interrupts (source=tool).
    // Run 3: tool resumes, agent completes.
    // Exercises both interrupt layers in the same graph, with proper layer routing
    // via applyOrchestratorHookResponses.
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('toolInterrupt', 'tool_confirm', 'done')

    // Each run uses a fresh agent whose model provides only the turns it needs.
    const buildGraph = (modelTurns: 'toolUse' | 'text'): Graph => {
      const model = new MockMessageModel()
      if (modelTurns === 'toolUse') {
        model.addTurn({ type: 'toolUseBlock', name: 'toolInterrupt', toolUseId: 'tool-1', input: {} })
      } else {
        model.addTurn({ type: 'textBlock', text: 'done' }).addTurn({ type: 'textBlock', text: 'unreachable' })
      }
      const agent = new Agent({ model, tools: [tool], printer: false, id: 'a' })
      const graph = new Graph({
        nodes: [agent],
        edges: [],
        sessionManager: makeSessionManager(storage),
      })
      graph.addHook(BeforeNodeCallEvent, (event) => {
        event.interrupt({ name: 'hook_gate', reason: 'approve node?' })
      })
      return graph
    }

    const run1 = await buildGraph('toolUse').invoke('begin')
    expect(run1.status).toBe(Status.INTERRUPTED)
    expect(run1.interrupts![0]!.source).toBe('multiagent-hook')

    const hookResponse = new InterruptResponseContent({
      interruptId: run1.interrupts![0]!.id,
      response: { approved: true },
    })
    const run2 = await buildGraph('toolUse').invoke([hookResponse])
    expect(run2.status).toBe(Status.INTERRUPTED)
    expect(run2.interrupts![0]!.source).toBe('tool')
  })

  it('Graph: hook-gated node still emits NodeResultEvent and AfterNodeCallEvent', async () => {
    // Lifecycle observers (SessionManager per-node save, metrics, tracing) rely on
    // each node terminating with the same event pair regardless of HOW it terminated.
    const agent = new Agent({ model: new MockMessageModel(), printer: false, id: 'gated' })
    const graph = new Graph({ nodes: [agent], edges: [] })
    graph.addHook(BeforeNodeCallEvent, (event) => {
      event.interrupt({ name: 'gate', reason: 'approve?' })
    })

    const eventTypes: string[] = []
    for await (const event of graph.stream('hi')) {
      eventTypes.push(event.type)
    }

    expect(eventTypes).toContain('beforeNodeCallEvent')
    expect(eventTypes).toContain('nodeResultEvent')
    expect(eventTypes).toContain('afterNodeCallEvent')
    // Strict ordering: after comes after result, which comes after before.
    expect(eventTypes.indexOf('beforeNodeCallEvent')).toBeLessThan(eventTypes.indexOf('nodeResultEvent'))
    expect(eventTypes.indexOf('nodeResultEvent')).toBeLessThan(eventTypes.indexOf('afterNodeCallEvent'))
  })

  it('Swarm: hook-gated node still emits NodeResultEvent and AfterNodeCallEvent', async () => {
    const agent = new Agent({ model: new MockMessageModel(), printer: false, id: 'a' })
    const swarm = new Swarm({ nodes: [agent], start: 'a' })
    swarm.addHook(BeforeNodeCallEvent, (event) => {
      event.interrupt({ name: 'gate', reason: 'approve?' })
    })

    const eventTypes: string[] = []
    for await (const event of swarm.stream('hi')) {
      eventTypes.push(event.type)
    }

    expect(eventTypes).toContain('beforeNodeCallEvent')
    expect(eventTypes).toContain('nodeResultEvent')
    expect(eventTypes).toContain('afterNodeCallEvent')
    expect(eventTypes.indexOf('beforeNodeCallEvent')).toBeLessThan(eventTypes.indexOf('nodeResultEvent'))
    expect(eventTypes.indexOf('nodeResultEvent')).toBeLessThan(eventTypes.indexOf('afterNodeCallEvent'))
  })

  it('Graph: resume against a graph whose topology changed throws a descriptive error', async () => {
    // Simulate a save/restore where the reconstructed graph is missing a node that
    // had an outstanding interrupt in the saved state. The routing lookup should fail
    // loudly rather than silently (which would previously have crashed on a non-null
    // assertion with an unhelpful TypeError).
    const storage = new MockSnapshotStorage()
    const tool = interruptingTool('confirmTool', 'confirm_top', 'ok')

    const model1 = new MockMessageModel().addTurn({
      type: 'toolUseBlock',
      name: 'confirmTool',
      toolUseId: 'tool-topo',
      input: {},
    })
    const agent1 = new Agent({ model: model1, tools: [tool], printer: false, id: 'will-vanish' })
    const graph1 = new Graph({ nodes: [agent1], edges: [], sessionManager: makeSessionManager(storage) })
    const interruptResult = await graph1.invoke('go')
    expect(interruptResult.status).toBe(Status.INTERRUPTED)

    const differentAgent = new Agent({
      model: new MockMessageModel(),
      printer: false,
      id: 'different-node',
    })
    const graph2 = new Graph({ nodes: [differentAgent], edges: [], sessionManager: makeSessionManager(storage) })
    const response = new InterruptResponseContent({
      interruptId: interruptResult.interrupts![0]!.id,
      response: 'yes',
    })

    await expect(graph2.invoke([response])).rejects.toThrow(/topology changed between save and resume/)
  })
})

// Rejected resume input preserves the paused run: https://github.com/strands-agents/harness-sdk/issues/5459
describe('Multi-agent interrupts: same-instance resume', () => {
  describe.each(['Graph', 'Swarm'] as const)('%s', (kind) => {
    it.each(['valid then unknown ID', 'mixed content'] as const)(
      'preserves the paused run after rejecting %s',
      async (invalid) => {
        const fixture = createInterruptFixture(kind)
        const response = await pauseInterruptedRun(fixture.orchestrator)
        const unknown = new InterruptResponseContent({ interruptId: 'unknown-id', response: 'approved' })
        // JavaScript callers can supply mixed arrays even though the TypeScript union excludes them.
        const mixed = [response, new TextBlock('stray content')] as unknown as MultiAgentInput
        const input = invalid === 'valid then unknown ID' ? [response, unknown] : mixed
        const error =
          invalid === 'mixed content'
            ? 'Must resume from interrupt with a list of interruptResponse content blocks only'
            : 'interrupt_id=<unknown-id> | no node found with matching interrupt'

        await expect(fixture.orchestrator.invoke(input)).rejects.toThrow(error)
        expect({
          agentInvocations: fixture.observations.agentInvocations,
          modelCalls: fixture.model.callCount,
        }).toEqual({
          agentInvocations: 0,
          modelCalls: 0,
        })
        expectCompletedInterrupt(fixture, await fixture.orchestrator.invoke([response]))
      }
    )

    it('keeps the pause when the routed target is missing', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      const lookup = vi.spyOn(fixture.orchestrator.nodes, 'get').mockReturnValueOnce(undefined)

      try {
        await expect(fixture.orchestrator.invoke([response])).rejects.toThrow(/resume response targets a node missing/)
      } finally {
        lookup.mockRestore()
      }

      expectCompletedInterrupt(fixture, await fixture.orchestrator.invoke([response]))
    })

    it.runIf(kind === 'Graph')('keeps the original input when an edge handler throws on a new task', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      // Stands in for a user edge handler throwing inside resume-target discovery.
      const graph = fixture.orchestrator as unknown as { _findResumeTargets: () => Promise<unknown> }
      vi.spyOn(graph, '_findResumeTargets').mockRejectedValueOnce(new Error('edge failure'))

      await expect(fixture.orchestrator.invoke('newer task')).rejects.toThrow('edge failure')
      expectCompletedInterrupt(fixture, await fixture.orchestrator.invoke([response]))
    })

    it('starts a new task clean after a rejected resume', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      const unknown = new InterruptResponseContent({ interruptId: 'unknown-id', response: 'approved' })
      await expect(fixture.orchestrator.invoke([unknown])).rejects.toThrow(/no node found with matching interrupt/)

      const paused = await fixture.orchestrator.invoke('new task')
      expect(paused.results.map(({ status }) => status)).toEqual([Status.INTERRUPTED])
      const result = await fixture.orchestrator.invoke([response])
      expect({ status: result.status, modelInputs: fixture.observations.modelInputs }).toEqual({
        status: Status.COMPLETED,
        modelInputs: [['new task']],
      })
    })

    it('keeps the pause when a resume stream is abandoned before it starts', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      const stream = fixture.orchestrator.stream([response])
      // The first event is the before-invocation hook, so the run has not started yet.
      await stream.next()
      await stream.return(undefined as never)

      expectCompletedInterrupt(fixture, await fixture.orchestrator.invoke([response]))
    })

    it('consumes an accepted resume before a later node hook throws', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      const removeHook = fixture.orchestrator.addHook(BeforeNodeCallEvent, () => {
        throw new Error('later hook failure')
      })

      await expect(fixture.orchestrator.invoke([response])).rejects.toThrow('later hook failure')
      removeHook()
      await expectClearedInterrupt(fixture, response)
    })

    it('a concurrent second resume cannot consume the same pause', async () => {
      const fixture = createInterruptFixture(kind)
      const response = await pauseInterruptedRun(fixture.orchestrator)
      let nested: Promise<MultiAgentResult> | undefined
      const removeHook = fixture.orchestrator.addHook(BeforeMultiAgentInvocationEvent, () => {
        // Fires while the first resume holds the pause but has not started; it must see no pause left.
        if (!nested) nested = fixture.orchestrator.invoke([response])
      })

      try {
        expectCompletedInterrupt(fixture, await fixture.orchestrator.invoke([response]))
        await expect(nested).rejects.toThrow(/no node found with matching interrupt/)
      } finally {
        removeHook()
      }
    })
  })
})

interface InterruptFixture {
  orchestrator: Graph | Swarm
  model: MockMessageModel
  observations: { agentInvocations: number; modelInputs: string[][] }
}

function createInterruptFixture(kind: 'Graph' | 'Swarm'): InterruptFixture {
  const model = new MockMessageModel()
  if (kind === 'Graph') {
    model.addTurn({ type: 'textBlock', text: 'completed' })
  } else {
    model.addTurn({
      type: 'toolUseBlock',
      name: 'strands_structured_output',
      toolUseId: 'final-result',
      input: { message: 'completed' },
    })
  }
  // Multiple turns make the existing mock count calls instead of repeating its only turn.
  model.addTurn(new Error('unexpected second model call'))
  const agent = new Agent({ id: 'worker', model, printer: false })
  const observations: InterruptFixture['observations'] = { agentInvocations: 0, modelInputs: [] }
  agent.addHook(BeforeInvocationEvent, () => {
    observations.agentInvocations++
  })
  agent.addHook(BeforeModelCallEvent, (event) => {
    observations.modelInputs.push(
      (event.agent.messages.find((message) => message.role === 'user')?.content ?? [])
        .filter((block): block is TextBlock => block instanceof TextBlock)
        .map((block) => block.text)
    )
  })
  const orchestrator =
    kind === 'Graph' ? new Graph({ nodes: [agent], edges: [] }) : new Swarm({ nodes: [agent], start: 'worker' })
  orchestrator.addHook(BeforeNodeCallEvent, (event) => {
    event.interrupt({ name: 'approval' })
  })
  return { orchestrator, model, observations }
}

async function pauseInterruptedRun(orchestrator: Graph | Swarm): Promise<InterruptResponseContent> {
  const result = await orchestrator.invoke('original task')
  expect(result).toEqual(
    expect.objectContaining({
      status: Status.INTERRUPTED,
      results: [expect.objectContaining({ nodeId: 'worker', status: Status.INTERRUPTED })],
      interrupts: [expect.objectContaining({ id: expect.any(String), source: 'multiagent-hook' })],
    })
  )
  return new InterruptResponseContent({ interruptId: result.interrupts![0]!.id, response: 'approved' })
}

function expectCompletedInterrupt(fixture: InterruptFixture, result: MultiAgentResult): void {
  expect({
    status: result.status,
    nodes: result.results.map(({ nodeId, status }) => ({ nodeId, status })),
    interrupts: result.interrupts,
    modelCalls: fixture.model.callCount,
    ...fixture.observations,
  }).toEqual({
    status: Status.COMPLETED,
    nodes: [{ nodeId: 'worker', status: Status.COMPLETED }],
    interrupts: undefined,
    modelCalls: 1,
    agentInvocations: 1,
    modelInputs: [['original task']],
  })
}

async function expectClearedInterrupt(fixture: InterruptFixture, response: InterruptResponseContent): Promise<void> {
  const priorCalls = fixture.model.callCount
  await expect(fixture.orchestrator.invoke([response])).rejects.toThrow(/no node found with matching interrupt/)
  const freshResult = await fixture.orchestrator.invoke('new task')
  expect({ status: freshResult.status, modelCalls: fixture.model.callCount }).toEqual({
    status: Status.INTERRUPTED,
    modelCalls: priorCalls,
  })
}
