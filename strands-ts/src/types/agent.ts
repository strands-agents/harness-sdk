import type { Sandbox } from '../sandbox/base.js'
import type { AgentMetadata } from '../agent/agent-metadata.js'
import type { Storage } from '../storage/storage.js'
import type { ContextManager } from '../context-manager/context-manager.js'
import type { StateStore } from '../state-store.js'
import type { ContentBlock, ContentBlockData, Message, MessageData, StopReason, SystemPrompt } from './messages.js'
import type { Interrupt } from '../interrupt.js'
import type { InterruptResponseContent, InterruptResponseContentData } from './interrupt.js'
import type { Checkpoint, CheckpointResumeContent } from '../experimental/checkpoint.js'
import type { AgentTrace } from '../telemetry/tracer.js'
import type { Snapshot } from './snapshot.js'
import type { TakeSnapshotOptions } from '../agent/snapshot.js'
import type { ConcurrentInvocationMode } from '../agent/invocation-queue.js'
import type {
  BeforeInvocationEvent,
  AfterInvocationEvent,
  BeforeModelCallEvent,
  AfterModelCallEvent,
  BeforeToolsEvent,
  AfterToolsEvent,
  BeforeToolCallEvent,
  AfterToolCallEvent,
  MessageAddedEvent,
  ModelStreamUpdateEvent,
  ContentBlockEvent,
  ModelMessageEvent,
  ToolResultEvent,
  ToolStreamUpdateEvent,
  AgentResultEvent,
  InterruptEvent,
  HookableEvent,
  StreamEvent,
} from '../hooks/events.js'
import type { HookCallback, HookableEventConstructor, HookCallbackOptions, HookCleanup } from '../hooks/types.js'
import type {
  MiddlewareStage,
  MiddlewareHandler,
  MiddlewareInputPhase,
  MiddlewareWrapPhase,
  MiddlewareOutputPhase,
  MiddlewareInputHandler,
  MiddlewareOutputHandler,
} from '../middleware/types.js'
import type { ToolRegistry } from '../registry/tool-registry.js'
import type { Model } from '../models/model.js'
import type { InvocationContext } from '../agent/invocation-context.js'
import type { z } from 'zod'
import { AgentMetrics } from '../telemetry/meter.js'

/**
 * Arguments for invoking an agent.
 *
 * Supports multiple input formats:
 * - `string` - User text input (wrapped in TextBlock, creates user Message)
 * - `ContentBlock[]` | `ContentBlockData[]` - Array of content blocks (creates single user Message)
 * - `Message[]` | `MessageData[]` - Array of messages (appends all to conversation)
 * - `InterruptResponseContent[]` - Array of interrupt responses (resumes from interrupted state)
 * - `CheckpointResumeContent` - Resume payload for a checkpointing agent
 *
 * @experimental The `CheckpointResumeContent` member is experimental and subject to change.
 */
export type InvokeArgs =
  | string
  | ContentBlock[]
  | ContentBlockData[]
  | Message[]
  | MessageData[]
  | InterruptResponseContent[]
  | InterruptResponseContentData[]
  | CheckpointResumeContent

/**
 * Per-invocation state threaded through hooks and tools for a single agent
 * invocation, and returned on {@link AgentResult.invocationState}. One object
 * per invocation, shared by reference; mutations by hooks or tools are visible
 * to subsequent hooks, tools, and recursive loop cycles.
 *
 * Typically used for request-scoped context (`userId`, `requestId`, `traceId`)
 * or cross-hook counters. The core agent loop writes no keys into it — the
 * key space is the caller's. Transport bridges may populate reserved keys
 * (e.g. `A2AExecutor` sets `a2aRequestContext`); those bridges document their
 * own reserved keys.
 *
 * Distinct from {@link LocalAgent.appState}: `appState` is durable across
 * invocations, JSON-serializable, and deep-copied. `invocationState` is
 * ephemeral and accepts arbitrary values.
 *
 * Excluded from `toJSON()` on {@link AgentResult} and all hook events because
 * values may not be serializable; callers produce a serialized form explicitly
 * if needed.
 */
export type InvocationState = Record<string, unknown>

/**
 * Options for a single agent invocation.
 */
export interface InvokeOptions {
  /**
   * Zod schema for structured output validation, overriding the constructor-provided schema for this invocation only.
   */
  structuredOutputSchema?: z.ZodSchema

  /**
   * Per-invocation state. Passed to lifecycle hook events and tools, and
   * returned on {@link AgentResult.invocationState}. Mutable — hooks and tools
   * may read and write. See {@link InvocationState} for details.
   *
   * Defaults to an empty object when omitted.
   */
  invocationState?: InvocationState

  /**
   * External AbortSignal for cancelling the agent invocation.
   *
   * Use this when cancellation is driven by something outside the agent — for example,
   * a client disconnect, a framework-managed request lifecycle, or a declarative timeout.
   * The agent composes this signal with its own internal controller, so both
   * `agent.cancel()` and this signal can trigger cancellation independently.
   *
   * When the signal fires, the agent stops at the next cancellation checkpoint and
   * returns an AgentResult with `stopReason: 'cancelled'`. See
   * {@link LocalAgent.cancelSignal} for how tools can participate in cancellation.
   *
   * @example
   * ```typescript
   * // Timeout-based cancellation
   * const result = await agent.invoke('Hello', {
   *   cancelSignal: AbortSignal.timeout(5000),
   * })
   *
   * // Framework-driven cancellation (e.g., client disconnect)
   * app.post('/chat', async (req, res) => {
   *   const result = await agent.invoke(req.body.message, {
   *     cancelSignal: req.signal,
   *   })
   *   res.json(result)
   * })
   * ```
   */
  cancelSignal?: AbortSignal

  /** Runs this call as a nested call in the request a hook event's or {@link ToolContext.invocationContext} handle belongs to, sharing its limits and usage even after that request returned; `limits` set alongside it only add stricter limits. */
  invocationContext?: InvocationContext

  /**
   * Behavior when the agent is already processing an invocation, overriding the
   * agent's `concurrentInvocationMode` for this call only. Same values: `'throw'`,
   * `'cancelPrevious'`, `'stopPrevious'`, or `'queue'`.
   */
  ifBusy?: ConcurrentInvocationMode

  /**
   * Limits for the whole request this `invoke()` / `stream()` call starts. They
   * apply to this agent's loop and to every nested call: agents passed as tools,
   * and any Graph or Swarm you pass the request's `invocationContext` to. A Graph
   * or Swarm can also start a limited request itself through
   * {@link MultiAgentInvokeOptions.limits}. An agent run by a hand-written
   * tool joins only when the tool forwards {@link ToolContext.invocationContext} as
   * {@link InvokeOptions.invocationContext}; otherwise it runs standalone under its
   * own limits. A nested call can also set its own `limits`: it stops at
   * whichever limit is reached first, its own or the request's.
   *
   * Auxiliary calls (summarization, routing, memory extraction, steering, HITL,
   * goal judging, web-fetch, and decision models asked with the request's
   * `invocationContext`) add their tokens to the request's usage, but no limits
   * apply to them. The same holds for an agent that an extension point (a
   * conversation manager, context or routing strategy, or memory extractor) runs
   * with the `invocationContext` it receives, unless the extension point also passes
   * `limits`. Usage starts from zero on each top-level call; pass
   * {@link AgentResult.invocationContext} to a later call to continue on the same
   * limits and usage.
   *
   * Limits are checked before each turn, so tools requested by the previous turn
   * finish first and `agent.messages` stays reinvokable. That holds across an
   * interrupt: a resume runs the interrupted turn's tools as part of that turn,
   * before limits are checked again. Each limit, when set, must be a positive
   * finite number; omit a field (or `limits` itself) for no limit on that dimension.
   *
   * Priority when several are reached at once (highest first): `turns`,
   * `totalTokens`, `outputTokens`, `structuredOutputAttempts`, with `stopReason`
   * `'limitTurns'`, `'limitTotalTokens'`, `'limitOutputTokens'`, or
   * `'limitStructuredOutputAttempts'`.
   */
  limits?: InvokeLimits
}

/**
 * Limits for the request a top-level `invoke()` / `stream()` call starts. Each
 * is optional; omit a field for no limit on that dimension. Token limits count
 * every model call in the request, unlike a provider's per-call `maxTokens`, and
 * are checked before each turn, so the last turn can go over a limit, more so
 * when nested calls run in parallel. A model response counts as one failed
 * structured output attempt when it calls the structured output tool with invalid
 * input, or doesn't return valid structured output while the tool is forced,
 * including when a content filter or guardrail stops it. See
 * {@link InvokeOptions.limits} for what they cover.
 */
export interface InvokeLimits {
  /** Maximum turns (one model call plus the tool calls it requests) across the request. */
  turns?: number

  /** Maximum model-generated tokens across every model call in the request. */
  outputTokens?: number

  /** Maximum input + output tokens across every model call in the request; input grows each turn, so this compounds. */
  totalTokens?: number

  /** Maximum failed structured output attempts across the request; when omitted, retries are unbounded and a failed forced response throws `StructuredOutputError`. */
  structuredOutputAttempts?: number
}

/**
 * The limit names recognized by {@link InvokeOptions.limits}.
 *
 * @internal
 */
export const LIMITS_KEYS = ['turns', 'outputTokens', 'totalTokens', 'structuredOutputAttempts'] as const

/**
 * Interface for agents that support request-response invocation.
 *
 * Both `Agent` (full orchestration agent) and `A2AAgent` (remote agent proxy)
 * implement this interface, enabling polymorphic usage across the SDK.
 */
export interface InvokableAgent {
  /**
   * The unique identifier of the agent instance.
   */
  readonly id: string

  /**
   * The name of the agent.
   */
  readonly name?: string

  /**
   * Optional description of what the agent does.
   */
  readonly description?: string

  /**
   * Invokes the agent and returns the final result.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional invocation options (e.g. structured output schema)
   * @returns Promise that resolves to the final AgentResult
   */
  invoke(args: InvokeArgs, options?: InvokeOptions): Promise<AgentResult>

  /**
   * Streams the agent execution, yielding events and returning the final result.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional invocation options (e.g. structured output schema)
   * @returns Async generator that yields stream events and returns AgentResult
   */
  stream(args: InvokeArgs, options?: InvokeOptions): AsyncGenerator<StreamEvent, AgentResult, undefined>
}

/**
 * Branded symbol that prevents external implementations of {@link LocalAgent}.
 *
 * @internal
 */
export declare const localAgentSymbol: unique symbol

/**
 * Options for {@link LocalAgent.cancel}.
 */
export interface CancelOptions {
  /**
   * Final assistant message for the cancelled invocation. When set, the agent
   * appends it to history and returns it as `AgentResult.lastMessage`. Last
   * write wins when several callers set one; `cancel()` without a message
   * leaves a previously stored one intact.
   */
  message?: string

  /**
   * Defer cancellation until the running tool batch finishes, letting sibling
   * tools complete normally instead of receiving cancellation errors. When
   * the model answers with plain text and no tools in the same turn, the
   * invocation returns its natural `stopReason` (`'cancelled'` if a
   * structured-output schema still required a tool call). The step in progress,
   * or the first one if none has started, still runs; no further model call
   * follows, and an `AfterInvocationEvent.resume` set by a hook is ignored.
   */
  afterCurrentTools?: boolean

  /**
   * Also cancel every queued, working, or input-required background task of
   * this agent immediately, even with `afterCurrentTools` and whether or not an
   * invocation is running. Background tasks keep running by default, and a
   * `cancelSignal` passed into an invocation never cancels them. Their cancelled
   * results are delivered like a cancel requested by the model. If the invocation
   * was only waiting for its background tasks, it resolves with its natural
   * `stopReason` and the results are delivered on the next invocation.
   */
  cancelBackgroundTasks?: boolean
}

/**
 * Interface for agents with locally accessible state, messages, tools, and hooks.
 *
 * This interface is exported for typing purposes only (e.g. in {@link ToolContext},
 * hook events, and {@link Plugin.initAgent}). The Strands SDK is responsible for
 * providing all implementations. External code should not implement this interface.
 *
 * @internal Not for external implementation. Use the {@link Agent} class instead.
 */
export interface LocalAgent {
  /** @internal Prevents external implementations of this interface. */
  readonly [localAgentSymbol]: true

  /**
   * The unique identifier of the agent instance.
   */
  readonly id: string

  /**
   * A stable, unique identifier for the current conversation session.
   *
   * Resolution order:
   * 1. If a SessionManager is attached, returns its session ID.
   * 2. Otherwise, returns a lazily-generated random 8-character hex string
   *    cached for the lifetime of the agent instance.
   */
  readonly sessionId: string

  /**
   * App state storage accessible to tools and application logic.
   */
  appState: StateStore

  /**
   * The conversation history of messages between user and assistant.
   */
  messages: Message[]

  /**
   * Runtime state for the model provider. Used by stateful models to persist
   * provider-specific data (e.g., response IDs for server-side conversation chaining)
   * across invocations.
   */
  modelState: StateStore

  /**
   * The tool registry for registering tools with the agent.
   */
  readonly toolRegistry: ToolRegistry

  /**
   * Execution environment for running commands, code, and file operations.
   *
   * @throws DefaultNotConfiguredError if no sandbox is configured for this
   * environment (e.g. browsers, where no host default is registered).
   */
  readonly sandbox: Sandbox

  /**
   * Default storage backend for agent subsystems.
   *
   * When set, subsystems that do not have their own explicit storage (e.g.,
   * SessionManager, ContextOffloader) resolve from this. Each subsystem
   * auto-namespaces under its own prefix to avoid key collisions.
   */
  readonly storage?: Storage | undefined

  /**
   * The resolved context manager instance. Present when a preset, config, or instance was provided.
   *
   * @internal
   */
  readonly contextManager?: ContextManager | undefined

  /**
   * Aggregated metrics for the agent's loop execution.
   * Tracks cycle counts, token usage, tool execution stats, and model latency.
   */
  readonly metrics: AgentMetrics

  /**
   * The model provider used by the agent for inference.
   */
  readonly model: Model

  /** Model used for auxiliary side calls; defaults to `model`. See {@link Agent.auxModel}. */
  readonly auxModel: Model

  /**
   * Metadata the agent passes to its model on `stream()`.
   *
   * @internal
   */
  readonly agentMetadata?: AgentMetadata | undefined

  /**
   * The system prompt to pass to the model provider.
   */
  systemPrompt?: SystemPrompt

  /**
   * The cancellation signal for the current invocation.
   *
   * Cancellation in the SDK is **cooperative**. The agent checks for cancellation at
   * built-in checkpoints (between loop cycles, during model streaming, and between
   * sequential tool executions), but once a tool callback is running, only the tool
   * itself can respond to cancellation. There are two patterns:
   *
   * **Polling** — check `cancelSignal.aborted` between steps in a loop:
   * ```ts
   * callback: async ({ items }, context) => {
   *   const results = []
   *   for (const item of items) {
   *     if (context?.cancelSignal.aborted) return results
   *     results.push(await process(item))
   *   }
   *   return results
   * }
   * ```
   *
   * **Signal forwarding** — pass to APIs that accept `AbortSignal`:
   * ```ts
   * callback: async ({ url }, context) => {
   *   const res = await fetch(url, { signal: context?.cancelSignal })
   *   return res.text()
   * }
   * ```
   *
   * If a tool does neither, it will run to completion even after cancellation is
   * requested. The agent will resume cancellation handling after the tool returns.
   *
   * The cancelSignal can also be utilized in hook callbacks.
   */
  readonly cancelSignal: AbortSignal

  /**
   * Cancels the current agent invocation.
   *
   * Resolves the pending `invoke` / `stream` with an `AgentResult` whose
   * `stopReason` is `'cancelled'`. No-op when the agent is not invoking;
   * safe to call repeatedly.
   *
   * Pass `afterCurrentTools: true` to defer until the running tool batch
   * finishes (the cooperative stop the `stop` vended tool uses). Pass `message`
   * to set the final assistant message.
   *
   * For cancellation driven from outside the agent, prefer the `cancelSignal`
   * option on `invoke` / `stream`.
   *
   * @param options - Final message and deferral behavior.
   * @see Agent.cancel for the full contract.
   */
  cancel(options?: CancelOptions): void

  /**
   * Register a hook callback for a specific event type.
   *
   * Hooks execute in order from lowest to highest. Lower values always run
   * first, on both Before* and After* events. Within the same order, After*
   * events reverse registration order for cleanup symmetry.
   *
   * @param eventType - The event class constructor to register the callback for
   * @param callback - The callback function to invoke when the event occurs
   * @param options - Optional configuration including execution order
   * @returns Cleanup function that removes the callback when invoked
   */
  addHook<T extends HookableEvent>(
    eventType: HookableEventConstructor<T>,
    callback: HookCallback<T>,
    options?: HookCallbackOptions
  ): HookCleanup

  /**
   * Captures a point-in-time snapshot of the agent's current state.
   *
   * @param options - Controls which fields to capture and optional app data to store
   * @returns A Snapshot containing the captured agent state
   */
  takeSnapshot(options: TakeSnapshotOptions): Snapshot

  /**
   * Restores agent state from a previously captured snapshot.
   *
   * Only fields present in `snapshot.data` are restored; absent fields are left unchanged.
   *
   * @param snapshot - The snapshot to restore from
   */
  loadSnapshot(snapshot: Snapshot): void

  /**
   * Register a middleware handler for a given stage or phase.
   * Middleware wraps stage execution and can intercept, transform, or short-circuit operations.
   *
   * @param stageOrPhase - A stage token (Around) or phase sub-token (.Input / .Output)
   * @param handler - Async generator for Around, plain async function for Input/Output
   * @returns A cleanup function that removes the middleware when called
   */
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareInputPhase<TContext, TResult, TEvent>,
    handler: MiddlewareInputHandler<TContext>
  ): () => void
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareWrapPhase<TContext, TResult, TEvent>,
    handler: MiddlewareHandler<TContext, TResult, TEvent>
  ): () => void
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareOutputPhase<TContext, TResult, TEvent>,
    handler: MiddlewareOutputHandler<TResult>
  ): () => void
  addMiddleware<TContext, TResult, TEvent>(
    stage: MiddlewareStage<TContext, TResult, TEvent>,
    handler: MiddlewareHandler<TContext, TResult, TEvent>
  ): () => void
}

/**
 * Result returned by the agent loop.
 */
export class AgentResult {
  readonly type = 'agentResult' as const

  /**
   * The stop reason from the final model response.
   */
  readonly stopReason: StopReason

  /**
   * The last message added to the messages array. After a `contentFiltered` or `refusal` stop, it is
   * the model's partial output, and the messages array holds a placeholder instead.
   */
  readonly lastMessage: Message

  /**
   * Local execution traces collected during the agent invocation.
   * Contains timing and hierarchy of operations within the agent loop.
   */
  readonly traces?: AgentTrace[]

  /**
   * The validated structured output from the LLM, if a schema was provided.
   * Type represents any validated Zod schema output.
   */
  readonly structuredOutput?: z.output<z.ZodType>

  /**
   * Aggregated metrics for the agent's loop execution.
   * Tracks cycle counts, token usage, tool execution stats, and model latency.
   */
  readonly metrics?: AgentMetrics

  /**
   * The invocation context this call ran in. Its `usage` covers the whole request
   * (this agent, its nested calls, and auxiliary calls), unlike {@link metrics},
   * which covers this agent only; for a nested call that set its own limits, it is
   * that call's context and covers its share. Pass it as
   * {@link InvokeOptions.invocationContext} to continue on the same limits and
   * usage. It is live, so work that finishes after this call returns (for example
   * a background task) still adds to it.
   */
  readonly invocationContext?: InvocationContext

  /**
   * Per-invocation state passed into the agent, threaded through hooks and
   * tools, and surfaced here at the end of the invocation. See
   * {@link InvocationState} for details. Always defined — defaults to `{}` when
   * no `invocationState` was provided in {@link InvokeOptions}.
   */
  readonly invocationState: InvocationState

  /**
   * Interrupts that caused the agent to stop, when `stopReason` is `'interrupt'`.
   * Contains the unanswered interrupts that require human input to resume.
   */
  readonly interrupts?: Interrupt[]

  /**
   * Checkpoint captured when the agent paused for durable execution. Populated
   * only when `stopReason` is `'checkpoint'`. See the experimental checkpoint
   * module for usage.
   *
   * @experimental
   */
  readonly checkpoint?: Checkpoint

  constructor(data: {
    stopReason: StopReason
    lastMessage: Message
    invocationState: InvocationState
    traces?: AgentTrace[]
    metrics?: AgentMetrics
    invocationContext?: InvocationContext
    structuredOutput?: z.output<z.ZodType>
    interrupts?: Interrupt[]
    checkpoint?: Checkpoint
  }) {
    this.stopReason = data.stopReason
    this.lastMessage = data.lastMessage
    this.invocationState = data.invocationState
    if (data.traces !== undefined) {
      this.traces = data.traces
    }
    if (data.metrics !== undefined) {
      this.metrics = data.metrics
    }
    if (data.invocationContext !== undefined) {
      this.invocationContext = data.invocationContext
    }
    if (data.structuredOutput !== undefined) {
      this.structuredOutput = data.structuredOutput
    }
    if (data.interrupts !== undefined) {
      this.interrupts = data.interrupts
    }
    if (data.checkpoint !== undefined) {
      this.checkpoint = data.checkpoint
    }
  }

  /**
   * The total prompt the model processed on the last invocation, including cached tokens.
   * Convenience accessor that delegates to `metrics.latestContextSize`.
   * Returns `undefined` when no metrics or invocations are available.
   */
  get contextSize(): number | undefined {
    return this.metrics?.latestContextSize
  }

  /**
   * Projected context size for the next model call (total prompt including cached tokens plus the
   * generated output from the last call).
   * Convenience accessor that delegates to `metrics.projectedContextSize`.
   * Returns `undefined` when no metrics or invocations are available.
   */
  get projectedContextSize(): number | undefined {
    return this.metrics?.projectedContextSize
  }

  /**
   * Custom JSON serialization that excludes traces, metrics, invocationContext, and invocationState.
   * Traces and metrics are excluded to avoid sending large payloads over the wire
   * in API responses; `invocationContext` is excluded because it is live and can
   * still change; `invocationState` is excluded because its values are caller-owned and
   * may not be serializable (see {@link InvocationState}).
   *
   * All four remain accessible via their properties for debugging.
   *
   * @returns Object representation for safe serialization
   */
  public toJSON(): object {
    return {
      type: this.type,
      stopReason: this.stopReason,
      lastMessage: this.lastMessage,
      ...(this.structuredOutput !== undefined && { structuredOutput: this.structuredOutput }),
      ...(this.checkpoint !== undefined && { checkpoint: this.checkpoint.toJSON() }),
    }
  }

  /**
   * Extracts a string representation of the result.
   *
   * Priority order:
   * 1. `interrupts` serialized as JSON, if any are present
   * 2. `structuredOutput` serialized as JSON
   * 3. Text from `textBlock`, `reasoningBlock`, and `citationsBlock` content blocks
   *
   * @returns String representation of the result: JSON for interrupts/structuredOutput, or text content joined by newlines.
   */
  public toString(): string {
    if (this.interrupts && this.interrupts.length > 0) {
      return JSON.stringify(this.interrupts)
    }

    if (this.structuredOutput !== undefined) {
      return JSON.stringify(this.structuredOutput)
    }

    const textParts: string[] = []

    for (const block of this.lastMessage.content) {
      switch (block.type) {
        case 'textBlock':
          textParts.push(block.text)
          break
        case 'reasoningBlock':
          if (block.text) {
            // Add indentation to reasoning content
            const indentedText = block.text.replace(/\n/g, '\n   ')
            textParts.push(`💭 Reasoning:\n   ${indentedText}`)
          }
          break
        case 'citationsBlock':
          for (const c of block.content) {
            if ('text' in c) {
              textParts.push(c.text)
            }
          }
          break
        default:
          console.debug(`Skipping content block type: ${block.type}`)
          break
      }
    }

    return textParts.join('\n')
  }
}

/**
 * Union type representing all possible streaming events from an agent.
 * This includes model events, tool events, and agent-specific lifecycle events.
 *
 * This is a discriminated union where each event has a unique type field,
 * allowing for type-safe event handling using switch statements.
 *
 * Every member extends {@link HookableEvent} (which extends {@link StreamEvent}),
 * making all events both streamable and subscribable via hook callbacks.
 * Raw data objects from lower layers (model, tools) should be wrapped
 * in a StreamEvent subclass at the agent boundary rather than added directly.
 */
export type AgentStreamEvent =
  | ModelStreamUpdateEvent
  | ContentBlockEvent
  | ModelMessageEvent
  | ToolStreamUpdateEvent
  | ToolResultEvent
  | BeforeInvocationEvent
  | AfterInvocationEvent
  | BeforeModelCallEvent
  | AfterModelCallEvent
  | BeforeToolsEvent
  | AfterToolsEvent
  | BeforeToolCallEvent
  | AfterToolCallEvent
  | MessageAddedEvent
  | InterruptEvent
  | AgentResultEvent
