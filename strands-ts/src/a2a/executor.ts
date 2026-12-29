/**
 * A2A executor that bridges a Strands Agent into the A2A protocol.
 *
 * Implements the AgentExecutor interface from `@a2a-js/sdk/server` to allow
 * a Strands Agent to handle A2A JSON-RPC requests.
 */

import type { ExecutionEventBus, RequestContext } from '@a2a-js/sdk/server'
import type { AgentExecutor } from '@a2a-js/sdk/server'
import type { AgentResult, InvokableAgent, LocalAgent } from '../types/agent.js'
import type { Snapshot } from '../types/snapshot.js'
import type { ContentBlock } from '../types/messages.js'
import type { Interrupt, InterruptState } from '../interrupt.js'
import { isInterruptResponseContent, type InterruptResponseContent } from '../types/interrupt.js'
import type { JSONValue } from '../types/json.js'
import { ModelStreamUpdateEvent, ContentBlockEvent } from '../hooks/events.js'
import {
  INTERRUPTS_KEY,
  contentBlocksToParts,
  dataPart,
  extractInterruptResponses,
  partsToContentBlocks,
  textPart,
} from './adapters.js'
import { normalizeError } from '../errors.js'
import { logger } from '../logging/logger.js'
import { AsyncLock } from './async-lock.js'
import { loadProtocol, protocol } from './compat.js'

/** Builds a fresh agent for a given A2A `contextId`, invoked once per context. */
export type AgentFactory = (contextId: string) => InvokableAgent

/** Default cap on concurrently tracked A2A contexts. */
export const DEFAULT_MAX_CONTEXTS = 1000

/** Factory mode: a context's dedicated agent and the lock serializing its requests. */
interface ContextEntry {
  agent: InvokableAgent
  lock: AsyncLock
}

/**
 * Options for constructing an {@link A2AExecutor}.
 *
 * Provide exactly one of `agent` (deprecated) or `agentFactory`.
 */
export interface A2AExecutorOptions {
  /** @deprecated A single agent reused across contexts. Prefer `agentFactory`. */
  agent?: InvokableAgent
  /** Callable that returns a fresh agent per `contextId`. Recommended. */
  agentFactory?: AgentFactory
  /** Maximum contexts to retain; the least-recently-used is evicted beyond it. Must be at least 1. */
  maxContexts?: number
}

/**
 * What this executor invokes the agent with: fresh conversational content, or interrupt responses
 * resuming a task parked in `input-required`. Each arm stays homogeneous because the agent rejects
 * a prompt whose contents are not all interrupt responses.
 */
type AgentPrompt = ContentBlock[] | InterruptResponseContent[]

/** Whether a prompt carries interrupt responses rather than conversational content. */
function isInterruptResume(prompt: AgentPrompt): prompt is InterruptResponseContent[] {
  return prompt.length > 0 && isInterruptResponseContent(prompt[0])
}

/** Reads the agent's interrupt state, a field not declared on {@link InvokableAgent}. */
function interruptStateOf(agent: InvokableAgent): InterruptState | undefined {
  return (agent as { _interruptState?: InterruptState })._interruptState
}

/**
 * Returns a value unchanged when it can cross the JSON-RPC boundary, `null` for a value JSON drops
 * (a function or a symbol), else its string form (a BigInt, a circular object or a non-finite number).
 *
 * An interrupt reason is user data, typed as JSON only at compile time.
 */
function jsonable(value: JSONValue): JSONValue {
  // JSON.stringify turns a non-finite number into null without throwing.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return String(value)
  }
  try {
    return JSON.stringify(value) === undefined ? null : value
  } catch {
    return String(value)
  }
}

/** A full Strands `Agent` that can be both invoked and snapshotted. */
type SnapshotAgent = InvokableAgent & LocalAgent

/** Narrows to a {@link SnapshotAgent}, throwing if the agent lacks snapshot support. */
function asSnapshotAgent(agent: InvokableAgent): SnapshotAgent {
  const candidate = agent as Partial<LocalAgent>
  if (typeof candidate.takeSnapshot !== 'function' || typeof candidate.loadSnapshot !== 'function') {
    throw new Error(
      'A2AExecutor requires an Agent that supports snapshots (takeSnapshot/loadSnapshot). ' +
        'Pass a Strands Agent instance.'
    )
  }
  return agent as unknown as SnapshotAgent
}

/** Whether the agent has a configured `sessionManager` (a field not declared on {@link InvokableAgent}). */
function hasSessionManager(agent: InvokableAgent): boolean {
  return (agent as { sessionManager?: unknown }).sessionManager !== undefined
}

/**
 * Bridges a Strands Agent into the A2A protocol as an AgentExecutor.
 *
 * Converts A2A message parts to Strands content blocks, streams the agent
 * execution, and publishes text deltas as artifact updates through the A2A
 * event bus.
 *
 * Conversation state is isolated per A2A `contextId`. There are two modes:
 *
 * - **`agentFactory`** (recommended): returns a dedicated agent per context. Each
 *   context owns an independent agent under its own lock, so different contexts run
 *   concurrently and never share state. The factory is also where per-context
 *   concerns such as a `sessionManager` are wired.
 * - **`agent`** (deprecated): a single agent reused across contexts, with each
 *   context's state swapped on/off it under a lock. Not multi-tenant safe; prefer
 *   `agentFactory`.
 *
 * `contextId` is client-supplied and is **not** an authentication boundary: a caller
 * that knows another's `contextId` can attach to that conversation. Multi-tenant
 * deployments must enforce authenticated identity at the transport/gateway layer.
 *
 * The incoming {@link RequestContext} is forwarded to the agent's `invocationState`
 * under the reserved key `a2aRequestContext` for hooks and tools to read.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { A2AExecutor } from '@strands-agents/sdk/a2a'
 *
 * const executor = new A2AExecutor({ agentFactory: (contextId) => new Agent({ model: 'my-model' }) })
 * ```
 */
export class A2AExecutor implements AgentExecutor {
  private readonly _agentFactory?: AgentFactory
  private readonly _maxContexts: number

  /** Serializes single-agent mode: only one request may use the shared agent at a time. */
  private readonly _sharedAgentLock = new AsyncLock()

  // Factory mode: a dedicated agent and lock per context.
  private readonly _contexts = new Map<string, ContextEntry>()

  // Single-agent mode: one shared agent, swapping each context's snapshot on/off it.
  private readonly _agent?: SnapshotAgent
  private readonly _templateSnapshot?: Snapshot
  private readonly _snapshots = new Map<string, Snapshot>()

  /**
   * Creates a new A2AExecutor.
   *
   * Provide exactly one of `agent` (deprecated) or `agentFactory`.
   *
   * @param options - Executor options: `agent` or `agentFactory`, plus optional `maxContexts`.
   */
  constructor(options: A2AExecutorOptions = {}) {
    const { agent, agentFactory, maxContexts = DEFAULT_MAX_CONTEXTS } = options

    if (maxContexts < 1) {
      throw new Error(`maxContexts must be at least 1, got ${maxContexts}`)
    }
    if ((agent === undefined) === (agentFactory === undefined)) {
      throw new Error("Provide exactly one of 'agent' or 'agentFactory'.")
    }

    this._maxContexts = maxContexts

    if (agentFactory !== undefined) {
      this._agentFactory = agentFactory
    } else {
      const sharedAgent = asSnapshotAgent(agent!)
      if (hasSessionManager(sharedAgent)) {
        throw new Error(
          "A single 'agent' with a sessionManager is not supported: the session manager " +
            "persists every context's messages into one interleaved session. Use " +
            "'agentFactory' to build a per-context agent with its own sessionManager."
        )
      }
      logger.warn(
        "Passing a single 'agent' to A2AExecutor is deprecated and will be removed in a future " +
          'version. A single agent serializes all requests; pass an agentFactory (a callable taking ' +
          'the contextId) instead to isolate conversations per context.'
      )
      this._agent = sharedAgent
      this._templateSnapshot = this._captureState(sharedAgent)
    }
  }

  /** Snapshot an agent's session state. */
  private _captureState(agent: LocalAgent): Snapshot {
    return agent.takeSnapshot({ preset: 'session' })
  }

  /** Load a snapshot into an agent, restoring its session state. */
  private _restoreState(agent: LocalAgent, snapshot: Snapshot): void {
    agent.loadSnapshot(snapshot)
  }

  /** Evict least-recently-used contexts beyond `maxContexts`. */
  private _evictExcessContexts(): void {
    const contexts: Map<string, unknown> = this._agentFactory !== undefined ? this._contexts : this._snapshots
    while (contexts.size > this._maxContexts) {
      const evictedId = contexts.keys().next().value as string
      contexts.delete(evictedId)
      logger.debug(`context_id=<${evictedId}> | evicted least-recently-used A2A context`)
    }
  }

  /** Return the dedicated agent and lock for a context, creating it on first use (factory mode). */
  private _acquireContextAgent(contextId: string): ContextEntry {
    let entry = this._contexts.get(contextId)
    if (entry === undefined) {
      entry = { agent: this._agentFactory!(contextId), lock: new AsyncLock() }
      this._contexts.set(contextId, entry)
      this._evictExcessContexts()
    } else {
      // Move to most-recently-used end.
      this._contexts.delete(contextId)
      this._contexts.set(contextId, entry)
    }
    return entry
  }

  /**
   * Executes the agent in response to an A2A message.
   *
   * A message refused while its task waits in `input-required` leaves the task waiting, with the
   * reason for the refusal, instead of rejecting. A message refused after the task stopped waiting is
   * answered with a message, so the task keeps its result.
   *
   * A failed run ends the task as `failed`, with the error text in its status message. So does a
   * message refused on a new task.
   *
   * @param context - The A2A request context containing the user message
   * @param eventBus - The event bus for publishing A2A artifact and status events
   */
  async execute(context: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    await loadProtocol()
    const prompt = this._readPrompt(context)

    if (context.task === undefined) {
      // Register the task with the ResultManager; without this, later events are ignored as "unknown task".
      const { taskId, contextId } = context
      protocol().publishWorking(eventBus, { taskId, contextId }, { existing: false, userMessage: context.userMessage })
    }

    await this._runMessage(context, prompt, eventBus)
  }

  /**
   * Serves the message on the agent that holds its context, and fails the task if the run fails.
   *
   * Where the protocol major has no failed status to publish (1.x), the rejection is rethrown: that
   * major's request handler fails the task under its own id. On 0.3 a rejection on a new task is not
   * left to the request handler: it records the failure under a new id, and the task the client holds
   * stays `working`.
   *
   * @param context - The A2A request context containing the user message
   * @param prompt - The prompt the message converts to, or the error that refuses it
   * @param eventBus - The event bus for publishing A2A artifact and status events
   * @throws A2AError raised while serving a message sent to an existing task, which answers the request itself
   */
  private async _runMessage(
    context: RequestContext,
    prompt: AgentPrompt | Error,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    try {
      if (this._agentFactory !== undefined) {
        await this._runWithContextAgent(context, prompt, eventBus)
      } else {
        await this._runWithSharedAgent(context, prompt, eventBus)
      }
    } catch (error) {
      // Where the major offers no failed status, its request handler fails the task under its own id
      // when the executor rejects, so the rejection is the failure contract there.
      if (protocol().publishFailed === undefined || (protocol().isA2AError(error) && context.task !== undefined)) {
        logger.error(`task_id=<${context.taskId}> | agent execution failed`, normalizeError(error))
        throw error
      }
      this._publishFailure(error, context, eventBus)
    }
  }

  /**
   * Converts the inbound message to the prompt the agent is invoked with.
   *
   * For a message sent to an existing task, a conversion failure is returned instead of thrown: only
   * the agent, under its lock, can say whether that task still waits.
   *
   * @param context - The A2A request context containing the user message
   * @returns The prompt, or the error that refuses the message
   * @throws A2AError when the message has no task and cannot be converted
   */
  private _readPrompt(context: RequestContext): AgentPrompt | Error {
    try {
      const { parts } = context.userMessage
      // The generic conversion would flatten interrupt responses into text.
      const prompt: AgentPrompt = extractInterruptResponses(parts) ?? partsToContentBlocks(parts)
      if (prompt.length === 0) {
        throw protocol().invalidRequest('No content blocks available')
      }
      return prompt
    } catch (error) {
      if (!protocol().isA2AError(error) || context.task === undefined) {
        throw error
      }
      return error
    }
  }

  /** Factory mode: run against this context's dedicated agent, serialized only per context. */
  private async _runWithContextAgent(
    context: RequestContext,
    prompt: AgentPrompt | Error,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    const { agent, lock } = this._acquireContextAgent(context.contextId)
    using _release = await lock.acquire()
    // A session manager restores a parked interrupt when the agent initializes.
    if (hasSessionManager(agent)) {
      await (agent as { initialize?: () => Promise<void> }).initialize?.()
    }
    await this._serveMessage(agent, context, prompt, eventBus)
  }

  /** Single-agent mode: swap this context's snapshot on/off the shared agent under a lock. */
  private async _runWithSharedAgent(
    context: RequestContext,
    prompt: AgentPrompt | Error,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    const agent = this._agent!
    using _release = await this._sharedAgentLock.acquire()
    this._restoreState(agent, this._snapshots.get(context.contextId) ?? this._templateSnapshot!)
    try {
      await this._serveMessage(agent, context, prompt, eventBus)
    } finally {
      // Persist updated history (even on error), evict, then reset the agent for the next caller.
      this._snapshots.delete(context.contextId)
      this._snapshots.set(context.contextId, this._captureState(agent))
      this._evictExcessContexts()
      this._restoreState(agent, this._templateSnapshot!)
    }
  }

  /**
   * Serves a message on an agent whose lock is held and whose state is loaded.
   *
   * The agent's interrupt state, read here, decides whether a refused message finds its task still
   * waiting. The task the request handler loaded can be stale by now.
   *
   * @param agent - The agent serving this context
   * @param context - The A2A request context containing the user message
   * @param prompt - The prompt the message converts to, or the error that refuses it
   * @param eventBus - The event bus for publishing A2A artifact and status events
   */
  private async _serveMessage(
    agent: InvokableAgent,
    context: RequestContext,
    prompt: AgentPrompt | Error,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    try {
      if (prompt instanceof Error) {
        throw prompt
      }
      this._validatePrompt(agent, prompt)
    } catch (error) {
      this._refuse(error, agent, context, eventBus)
      return
    }
    await this._streamAgent(agent, context, prompt, eventBus)
  }

  /** Streams one agent invocation and translates its events to A2A artifact updates. */
  private async _streamAgent(
    agent: InvokableAgent,
    context: RequestContext,
    prompt: AgentPrompt,
    eventBus: ExecutionEventBus
  ): Promise<void> {
    const { taskId, contextId } = context
    const artifactId = globalThis.crypto.randomUUID()
    let isFirstChunk = true

    this._publishWorking(context, eventBus)

    const stream = agent.stream(prompt, {
      invocationState: { a2aRequestContext: context },
    })
    let next = await stream.next()

    while (!next.done) {
      const event = next.value

      // Stream text deltas incrementally into the text artifact
      if (
        event instanceof ModelStreamUpdateEvent &&
        event.event.type === 'modelContentBlockDeltaEvent' &&
        event.event.delta.type === 'textDelta'
      ) {
        protocol().publishArtifact(
          eventBus,
          { taskId, contextId },
          { artifactId, parts: [textPart(event.event.delta.text)], append: !isFirstChunk, lastChunk: false }
        )
        isFirstChunk = false
      }

      // Publish non-text content blocks (images, videos, documents) as separate artifacts
      if (event instanceof ContentBlockEvent && event.contentBlock.type !== 'textBlock') {
        const parts = contentBlocksToParts([event.contentBlock])
        if (parts.length > 0) {
          protocol().publishArtifact(
            eventBus,
            { taskId, contextId },
            { artifactId: globalThis.crypto.randomUUID(), parts, append: false, lastChunk: true }
          )
        }
      }

      next = await stream.next()
    }

    this._publishResult(next.value, artifactId, isFirstChunk, taskId, contextId, eventBus)
  }

  /**
   * Ends the task as `failed`, with the error text in its status message.
   *
   * @param error - Why the run failed
   * @param context - The A2A request context of the task that failed
   * @param eventBus - The event bus for publishing status events
   */
  private _publishFailure(error: unknown, context: RequestContext, eventBus: ExecutionEventBus): void {
    const { taskId, contextId } = context
    const failure = normalizeError(error)
    logger.error(`task_id=<${taskId}> | agent execution failed`, failure)
    protocol().publishFailed?.(eventBus, { taskId, contextId }, [textPart(`Agent execution error: ${failure.message}`)])
  }

  /**
   * Refuses a prompt the agent cannot take, before the agent runs.
   *
   * @param agent - The agent serving this context
   * @param prompt - The content or interrupt responses the agent would be invoked with
   * @throws A2AError when interrupt responses do not bind to a parked interrupt, or when new content
   *   arrives while an interrupt is parked
   */
  private _validatePrompt(agent: InvokableAgent, prompt: AgentPrompt): void {
    if (isInterruptResume(prompt)) {
      this._validateInterruptResume(agent, prompt)
      return
    }
    if (interruptStateOf(agent)?.activated === true) {
      throw protocol().invalidParams('Task is awaiting an interrupt response and cannot accept a new message')
    }
  }

  /**
   * Verifies interrupt responses bind to interrupts actually parked on this context's agent.
   *
   * @param agent - The agent serving this context, with its interrupt state already restored
   * @param responses - Interrupt responses extracted from the inbound message
   * @throws A2AError when the agent holds no parked interrupts, or a response names an interrupt
   *   the agent is not waiting on
   */
  private _validateInterruptResume(agent: InvokableAgent, responses: InterruptResponseContent[]): void {
    const state = interruptStateOf(agent)
    if (state?.activated !== true) {
      throw protocol().invalidParams('Received interrupt responses but no interrupt is pending')
    }

    const unknownIds = responses
      .map((content) => content.interruptResponse.interruptId)
      .filter((id) => !Object.hasOwn(state.interrupts, id))
      .sort()
    if (unknownIds.length > 0) {
      throw protocol().invalidParams(`No pending interrupt matches id(s): ${unknownIds.join(', ')}`)
    }
  }

  /**
   * Moves a task that already exists to `working` once the request is known to be servable.
   *
   * On 1.x a stream must open with a `task` or `message` event, so the task moves by a `task` event
   * carrying no history or artifacts; the request handler merges those with the stored task, which
   * keeps them. On 0.3 it moves by a status update.
   *
   * @param context - The A2A request context, holding the stored task when the message continues one
   * @param eventBus - The event bus for publishing status events
   */
  private _publishWorking(context: RequestContext, eventBus: ExecutionEventBus): void {
    const { taskId, contextId, task } = context
    if (task === undefined) {
      return
    }
    protocol().publishWorking(eventBus, { taskId, contextId }, { existing: true, userMessage: undefined })
  }

  /**
   * Publishes how a run ended: `input-required` when the agent stopped on an interrupt, otherwise the
   * closing artifact chunk and `completed`.
   *
   * @param result - The result the agent returned
   * @param artifactId - The text artifact the run streamed into
   * @param isFirstChunk - Whether no text delta was streamed into the artifact
   * @param taskId - The A2A task the run belongs to
   * @param contextId - The A2A context the task belongs to
   * @param eventBus - The event bus for publishing artifact and status events
   */
  private _publishResult(
    result: AgentResult | undefined,
    artifactId: string,
    isFirstChunk: boolean,
    taskId: string,
    contextId: string,
    eventBus: ExecutionEventBus
  ): void {
    // Checked before the closing artifact, which could carry the raw interrupt list.
    if (result?.stopReason === 'interrupt') {
      this._publishInputRequired(result.interrupts ?? [], taskId, contextId, eventBus)
      return
    }

    // Publish final artifact chunk to signal end of artifact
    protocol().publishArtifact(
      eventBus,
      { taskId, contextId },
      {
        artifactId,
        // If no deltas were streamed, publish the full result; otherwise empty to close the artifact
        parts: [textPart(isFirstChunk && result ? result.toString() : '')],
        append: !isFirstChunk,
        lastChunk: true,
      }
    )

    protocol().publishCompleted(eventBus, { taskId, contextId })
  }

  /**
   * Moves the task to `input-required` and tells the client which interrupts are waiting.
   *
   * The interrupts are published twice: a text part for people, and a data part with each
   * `interruptId`, which a client sends back to answer.
   *
   * @param interrupts - The unanswered interrupts that stopped the agent
   * @param taskId - The A2A task being paused
   * @param contextId - The A2A context the task belongs to
   * @param eventBus - The event bus for publishing status events
   */
  private _publishInputRequired(
    interrupts: Interrupt[],
    taskId: string,
    contextId: string,
    eventBus: ExecutionEventBus
  ): void {
    // `reason` is always present, null when the interrupt has none, the same as on the Python server.
    const pending = interrupts.map((interrupt) => ({
      interruptId: interrupt.id,
      name: interrupt.name,
      reason: jsonable(interrupt.reason ?? null),
    }))
    const descriptions = pending.map(({ name, reason }) =>
      reason === null ? `- ${name}` : `- ${name}: ${JSON.stringify(reason)}`
    )
    const text =
      descriptions.length > 0
        ? `Agent requires input:\n${descriptions.join('\n')}`
        : 'Agent requires additional input to continue'

    // The text part stays first so clients that only read prose are unaffected.
    const parts: unknown[] = [textPart(text)]
    if (pending.length > 0) {
      parts.push(dataPart({ [INTERRUPTS_KEY]: pending }))
    }

    this._parkTask(parts, taskId, contextId, eventBus)
  }

  /**
   * Answers a refused message, or rethrows when it was not sent to a waiting task.
   *
   * The request handler would turn a rejection into a terminal failed task, so a waiting task is kept
   * waiting instead.
   *
   * A task that stopped waiting while the message queued, because an earlier answer resumed it, is
   * not published to: a status event would replace the result it holds.
   *
   * @param error - Why the message was refused
   * @param agent - The agent serving this context, with its lock held
   * @param context - The A2A request context holding the task the message was sent to
   * @param eventBus - The event bus for publishing events
   * @throws The error, when it is not an A2AError or the message was not sent to a waiting task
   */
  private _refuse(error: unknown, agent: InvokableAgent, context: RequestContext, eventBus: ExecutionEventBus): void {
    const { task, taskId, contextId } = context
    const { isA2AError, taskView } = protocol()
    if (!isA2AError(error) || task === undefined || taskView(task).state !== 'input-required') {
      throw error
    }
    if (interruptStateOf(agent)?.activated === true) {
      this._publishRefusal(task, error.message, eventBus)
      return
    }
    protocol().publishMessage(eventBus, { taskId, contextId }, [textPart(`Message refused: ${error.message}`)])
  }

  /**
   * Keeps a task in `input-required` after refusing a message sent to it.
   *
   * The data part the task advertised follows the reason, so the client can answer again without
   * fetching the task.
   *
   * @param task - The waiting task the refused message was sent to
   * @param reason - Why the message was refused
   * @param eventBus - The event bus for publishing status events
   */
  private _publishRefusal(task: RequestContext['task'], reason: string, eventBus: ExecutionEventBus): void {
    const { taskView, readPart, publishStoredTask } = protocol()
    const view = taskView(task)
    const advertised = view.statusParts.filter((part) => readPart(part)?.type === 'data')
    // On 1.x a stream must open with the task before its status can change.
    publishStoredTask(eventBus, task)
    this._parkTask([textPart(`Message refused: ${reason}`), ...advertised], view.id, view.contextId, eventBus)
  }

  /**
   * Publishes the final `input-required` status of a task.
   *
   * @param parts - The parts of the status message
   * @param taskId - The A2A task waiting for input
   * @param contextId - The A2A context the task belongs to
   * @param eventBus - The event bus for publishing status events
   */
  private _parkTask(parts: unknown[], taskId: string, contextId: string, eventBus: ExecutionEventBus): void {
    protocol().publishInputRequired(eventBus, { taskId, contextId }, parts)
  }

  /**
   * Cancels a running task. Not supported by this executor.
   *
   * @param taskId - The ID of the task to cancel
   * @param eventBus - The event bus for publishing status events
   */
  async cancelTask(_taskId: string, _eventBus: ExecutionEventBus): Promise<void> {
    await loadProtocol()
    throw protocol().unsupportedOperation('Task cancellation is not supported')
  }
}
