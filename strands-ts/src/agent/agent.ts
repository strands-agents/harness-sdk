import {
  AgentResult,
  type AgentStreamEvent,
  type CancelOptions,
  type InvocationState,
  type InvokableAgent,
  type InvokeArgs,
  type InvokeOptions,
  type LocalAgent,
  type localAgentSymbol,
} from '../types/agent.js'
import { BedrockModel } from '../models/bedrock.js'
import {
  contentBlockFromData,
  type ContentBlock,
  type ContentBlockData,
  Message,
  type MessageData,
  type StopReason,
  type SystemPrompt,
  type SystemPromptData,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
} from '../types/messages.js'
import { deepCopy } from '../types/json.js'
import type { JSONValue } from '../types/json.js'
import { McpClient } from '../mcp/index.js'
import type { McpTool } from '../tools/mcp-tool.js'
import { isValidToolName, type Tool, type ToolContext } from '../tools/tool.js'
import type { ToolChoice, ToolSpec } from '../tools/types.js'
import { cloneSystemPrompt, systemPromptFromData } from '../types/messages.js'
import { normalizeError, ConcurrentInvocationError } from '../errors.js'
import { Model } from '../models/model.js'
import { countRequestTokens, ModelProxy } from '../models/model-proxy.js'
import { ModelRouter } from '../models/routing/router.js'
import type { BaseModelConfig, StreamAggregatedResult, StreamOptions } from '../models/model.js'
import type { AgentMetadata } from './agent-metadata.js'
import { ModelPlugin } from '../plugins/model-plugin.js'
import { totalPromptTokens, isModelStreamEvent, type ModelMetadataEvent } from '../models/streaming.js'
import { InvocationContextImpl, reachedLimit, resolveInvocationContext } from './invocation-context.js'
import { ToolRegistry } from '../registry/tool-registry.js'
import { StateStore } from '../state-store.js'
import { serializeStateSerializable, loadStateSerializable } from '../types/serializable.js'
import { AgentPrinter, getDefaultAppender, type Printer } from './printer.js'
import type { Plugin } from '../plugins/plugin.js'
import type { InterventionHandler } from '../interventions/handler.js'
import { InterventionRegistry } from '../interventions/registry.js'
import type { LifecycleObserver } from '../types/lifecycle-observer.js'
import { PluginRegistry } from '../plugins/registry.js'
import { SlidingWindowConversationManager } from '../conversation-manager/sliding-window-conversation-manager.js'
import { NullConversationManager } from '../conversation-manager/null-conversation-manager.js'
import { ConversationManager, MIGRATION_GUIDE_URL } from '../conversation-manager/conversation-manager.js'
import {
  InvocationQueue,
  validateConcurrentInvocationMode,
  type ConcurrentInvocationMode,
  type PendingInvocation,
} from './invocation-queue.js'
import { AgentDelegation } from './agent-delegation.js'
import type { Storage } from '../storage/storage.js'
import { HookRegistryImplementation } from '../hooks/registry.js'
import { createMiddlewareInterrupt } from '../middleware/interrupt.js'
import { MiddlewareRegistry, InvokeModelStage, AgentStreamStage } from '../middleware/index.js'
import type {
  MiddlewareStage,
  MiddlewareHandler,
  MiddlewareInputHandler,
  MiddlewareOutputHandler,
  MiddlewareInputPhase,
  MiddlewareWrapPhase,
  MiddlewareOutputPhase,
  MiddlewarePhaseKind,
} from '../middleware/index.js'
import type {
  InvokeModelContext,
  InvokeModelResult,
  AgentStreamContext,
  AgentStreamResult,
} from '../middleware/index.js'
import type { HookableEventConstructor, HookCallback, HookCallbackOptions, HookCleanup } from '../hooks/types.js'
import {
  InitializedEvent,
  AfterInvocationEvent,
  AfterModelCallEvent,
  AfterToolsEvent,
  BeforeInvocationEvent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  BeforeToolsEvent,
  HookableEvent,
  MessageAddedEvent,
  ModelStreamUpdateEvent,
  ContentBlockEvent,
  ModelMessageEvent,
  ToolResultEvent,
  ToolStreamUpdateEvent,
  AgentResultEvent,
  InterruptEvent,
  type ModelStopData,
  type ToolUseData,
} from '../hooks/events.js'
import { StructuredOutputTool, STRUCTURED_OUTPUT_TOOL_NAME } from '../tools/structured-output-tool.js'
import { ConcurrentToolExecutor } from '../tools/executors/concurrent.js'
import { SequentialToolExecutor } from '../tools/executors/sequential.js'
import { AgentAsTool } from './agent-as-tool.js'
import type { AgentAsToolOptions } from './agent-as-tool.js'
import { ToolCaller } from './tool-caller.js'
import type { ToolCallerProxy } from './tool-caller.js'
import { continuations } from './continuation.js'

import type { z } from 'zod'
import { MemoryManager } from '../memory/memory-manager.js'
import type { MemoryManagerConfig } from '../memory/index.js'
import { SessionManager } from '../session/session-manager.js'
import { Tracer } from '../telemetry/tracer.js'
import { AgentMetrics, Meter } from '../telemetry/meter.js'
import { context as otelContext, propagation } from '@opentelemetry/api'
import type { AttributeValue } from '@opentelemetry/api'
import { logger } from '../logging/logger.js'
import { warnOnce } from '../logging/warn-once.js'
import { CancelledError, CheckpointError, MaxTokensError, StructuredOutputError } from '../errors.js'
import { DefaultModelRetryStrategy } from '../retry/default-model-retry-strategy.js'
import type { RetryStrategy } from '../retry/retry-strategy.js'
import { warnOnDuplicateRetryStrategyTypes } from '../retry/retry-strategy.js'
import { InterruptError, InterruptState, type Interrupt } from '../interrupt.js'
import { discardInterruptedTurn } from '../multiagent/agent-tool-streamer.js'
import { Checkpoint, type CheckpointPosition, type CheckpointResumeContent } from '../experimental/checkpoint.js'
import { isInterruptResponseContent, type InterruptResponseContent } from '../types/interrupt.js'
import { takeSnapshot as takeSnapshotInternal, loadSnapshot as loadSnapshotInternal } from './snapshot.js'
import type { TakeSnapshotOptions } from './snapshot.js'
import type { Snapshot } from '../types/snapshot.js'
import type { Sandbox } from '../sandbox/base.js'
import { defaultSandbox } from '../sandbox/default.js'
import {
  summarizeContextTool,
  truncateContextTool,
  pinContextTool,
  createTokenUsageMiddleware,
} from '../context-manager/modes/agentic/agentic-context.js'
import { ContextManager } from '../context-manager/context-manager.js'
import type { ContextManagerStrategy } from '../context-manager/context-manager.js'
import { BackgroundTasks } from '../background-tasks/background-tasks.js'
import type { BackgroundTasksConfig } from '../background-tasks/types.js'

/**
 * Recursive type definition for nested tool arrays.
 * Allows tools to be organized in nested arrays of any depth.
 *
 * {@link Agent} instances in the array are automatically wrapped via
 * {@link Agent.asTool}, so they can be passed directly without calling
 * `.asTool()` explicitly.
 */
export type ToolList = (Tool | McpClient | Agent | ToolList)[]

/**
 * Strategy for executing tool calls that the model emits in a single assistant turn.
 *
 * - `'concurrent'` (default) — runs all tool calls from a single turn in parallel. Per-tool event
 *   order (`BeforeToolCallEvent` → `ToolStreamUpdateEvent*` → `AfterToolCallEvent` →
 *   `ToolResultEvent`) is preserved, while cross-tool events may interleave.
 * - `'sequential'` — runs tool calls one at a time
 *
 * Cancellation works identically in both modes: {@link Agent.cancel} flips
 * {@link Agent.cancelSignal}, which SDK-managed tool contexts expose as `context.cancelSignal`.
 * In concurrent mode, prompt batch-wide cancellation requires every in-flight tool
 * to honor the signal.
 */
export type ToolExecutorStrategy = 'sequential' | 'concurrent'

/**
 * Configuration object for creating a new Agent.
 */
export type AgentConfig = {
  /**
   * The model instance or router that the agent will use to make decisions.
   * Accepts a Model, ModelRouter, or a string representing a Bedrock model ID.
   * When a router is provided, `agent.model` remains its default concrete model.
   *
   * @example
   * ```typescript
   * // Using a string model ID (creates BedrockModel)
   * const agent = new Agent({
   *   model: 'global.anthropic.claude-sonnet-4-6'
   * })
   *
   * // Using an explicit BedrockModel instance with configuration
   * const agent = new Agent({
   *   model: new BedrockModel({
   *     modelId: 'global.anthropic.claude-sonnet-4-6',
   *     temperature: 0.7,
   *     maxTokens: 2048
   *   })
   * })
   * ```
   */
  model?: Model<BaseModelConfig> | ModelRouter | string
  /**
   * Model for the auxiliary side calls the SDK makes outside the main agent loop:
   * conversation-manager summarization, memory extraction, the HITL risk classifier, LLM steering,
   * the goal judge, and the `web_fetch` analyst. The context manager's summarize strategy does
   * not use it; it resolves `this model > model`. Defaults to `model`, so leaving it unset changes nothing; set it
   * (typically to a smaller, cheaper model) to move every side call off the main model at once.
   * Each side call resolves its model as `component's own model > auxModel > model`.
   * Accepts a Model or a string representing a Bedrock model ID, like `model`; a ModelRouter is
   * not accepted because auxiliary calls run outside the agent loop a router attaches to.
   */
  auxModel?: Model<BaseModelConfig> | string
  /** An initial set of messages to seed the agent's conversation history. */
  messages?: Message[] | MessageData[]
  /**
   * An initial set of tools to register with the agent.
   * Accepts nested arrays of tools at any depth, which will be flattened automatically.
   * {@link Agent} instances are automatically wrapped as tools via {@link Agent.asTool}.
   */
  tools?: ToolList
  /**
   * Send tool specs to the model sorted by name, on every request (model calls, context summaries, token
   * counts), to keep prompt-cache prefixes stable when the same tools are registered in a different order,
   * e.g. from MCP servers. Sorting happens before middleware, which can still reorder them. Defaults to
   * false, which keeps registration order.
   */
  sortTools?: boolean
  /**
   * A system prompt which guides model behavior.
   */
  systemPrompt?: SystemPrompt | SystemPromptData
  /** Optional initial state values for the agent. */
  appState?: Record<string, JSONValue>
  /**
   * Optional initial model-provider state (e.g., restoring `responseId` from a
   * prior session). Typically only set when hydrating from a snapshot.
   */
  modelState?: Record<string, JSONValue>
  /**
   * Enable automatic printing of agent output to console.
   * When true, prints text generation, reasoning, and tool usage as they occur.
   * Defaults to true.
   */
  printer?: boolean
  /**
   * Conversation manager for handling message history and context overflow.
   * Defaults to SlidingWindowConversationManager with windowSize of 40.
   *
   * @deprecated Removed in v2.0.0. Use `contextManager` instead. See
   * {@link https://strandsagents.com/docs/user-guide/sdk/context-management/#migrating-to-the-strategy-api | the migration guide}.
   */
  conversationManager?: ConversationManager
  /**
   * Context management strategy that controls how messages are compressed and offloaded.
   *
   * - `"auto"`: Proactive truncation of tool results + summarization at 85% utilization.
   * - `"agentic"`: (Experimental) Lets the model drive context management via injected tools,
   *   with a higher truncation threshold and summarization only on overflow.
   *   This mode may change in future versions.
   * - `ContextManagerConfig` object: Custom strategy pipeline and archive configuration.
   * - `ContextManager` instance: Used as-is. An instance binds to one agent; construct one per `Agent`.
   * - `false`: Explicitly disable context management (no compression, no offloading).
   *
   * When set (except `false`), any co-provided `conversationManager` is ignored.
   * Defaults to undefined (SlidingWindowConversationManager).
   */
  contextManager?: ContextManagerStrategy
  /**
   * Plugins to register with the agent.
   */
  plugins?: Plugin[]
  /** Background tool execution configuration. */
  backgroundTasks?: boolean | BackgroundTasksConfig
  /**
   * Retry strategy (or strategies) for failed model/tool calls.
   *
   * - Omitted: a sensible default {@link DefaultModelRetryStrategy} with exponential backoff is used.
   * - Single strategy: the given strategy is used.
   * - Array of strategies: all are registered, in the given order. Passing two
   *   instances of the same concrete class logs a warning — they will collide
   *   on `plugin.name` when the plugin registry initializes.
   * - `null` or `[]`: retries are explicitly disabled; failures propagate to the caller.
   */
  retryStrategy?: RetryStrategy | RetryStrategy[] | null
  /**
   * Intervention handlers evaluated in registration order at each lifecycle point.
   */
  interventions?: InterventionHandler[]
  /**
   * Zod schema for structured output validation.
   */
  structuredOutputSchema?: z.ZodSchema
  /**
   * Session manager for saving and restoring agent sessions
   */
  sessionManager?: SessionManager
  /**
   * Memory manager for cross-session memory retrieval and storage.
   * Manages one or more memory stores and exposes search/add tools.
   * Accepts a {@link MemoryManager} instance or a {@link MemoryManagerConfig} object (auto-wrapped).
   */
  memoryManager?: MemoryManager | MemoryManagerConfig
  /**
   * Custom trace attributes to include in all spans.
   * These attributes are merged with standard attributes in telemetry spans.
   * Telemetry must be enabled globally via telemetry.setupTracer() for these to take effect.
   */
  traceAttributes?: Record<string, AttributeValue>
  /**
   * OpenTelemetry baggage entries attached to the context for the whole invocation.
   * Baggage propagates to downstream services via the W3C `baggage` header.
   */
  baggageAttributes?: Record<string, string>
  /**
   * Optional name for the agent. Defaults to "Strands Agent".
   */
  name?: string
  /**
   * Optional description of what the agent does.
   */
  description?: string
  /**
   * Optional unique identifier for the agent. Defaults to "agent".
   */
  id?: string
  /**
   * Executor for tool calls from a single assistant turn.
   *
   * Accepts a {@link ConcurrentToolExecutor}, a {@link SequentialToolExecutor},
   * or the corresponding {@link ToolExecutorStrategy} string shorthand.
   * Defaults to concurrent execution.
   */
  toolExecutor?: ConcurrentToolExecutor | SequentialToolExecutor | ToolExecutorStrategy
  /**
   * When `true`, the agent loop pauses at cycle boundaries (`afterModel`,
   * `afterTools`) and returns `stopReason: 'checkpoint'` with a populated
   * `checkpoint` field. Resume by passing the checkpoint back as
   * `{ checkpointResume: { checkpoint: ... } }`.
   *
   * The SDK does not capture conversation state in the checkpoint; pair with a
   * `SessionManager` for cross-process state continuity. Defaults to `false`.
   * See the experimental checkpoint module.
   *
   * @experimental
   */
  checkpointing?: boolean
  /**
   * Execution environment for running commands, code, and file operations.
   * When provided, sandbox-aware tools route operations through it.
   *
   * Two distinct intents, even though they resolve to the same host execution
   * in Node today:
   * - Omitted: use the environment's default sandbox (host execution in Node).
   *   This default is the slot reserved for richer behavior later.
   * - `false`: explicitly opt out of a managed sandbox and run on the host.
   *
   * Keep `false` distinct from omitting so the opt-out stays stable even if the
   * default changes.
   */
  sandbox?: Sandbox | false
  /**
   * Default storage backend for agent subsystems.
   *
   * When provided, subsystems that do not have their own explicit storage
   * (e.g., SessionManager, ContextManager) resolve from this value. Each
   * subsystem auto-namespaces under its own prefix to avoid key collisions.
   * Storage specified directly on a subsystem always takes precedence over
   * this agent-level default.
   */
  storage?: Storage

  /**
   * Behavior when `invoke()` or `stream()` is called while an invocation is already
   * in progress.
   *
   * - `'throw'` (default): reject the new call with {@link ConcurrentInvocationError}.
   * - `'cancelPrevious'`: latest wins — cancel the running invocation (in-flight model
   *   call and tools are aborted) and displace any queued `'cancelPrevious'` /
   *   `'stopPrevious'` predecessors (they reject with
   *   {@link PendingInvocationCancelledError}); the new call runs next.
   * - `'stopPrevious'`: latest wins, without aborting work in flight — the running
   *   invocation is stopped with `cancel({ afterCurrentTools: true })`: it finishes its
   *   current step (model call and tool batch), then ends `'cancelled'` instead of calling
   *   the model again, or with its natural `stopReason` if the model answered without
   *   tools. Queued `'cancelPrevious'` / `'stopPrevious'` predecessors are displaced; the
   *   new call runs next, so it waits for the slowest in-flight tool. The stop is issued
   *   when the call is queued and stays in effect if the caller then leaves the queue.
   * - `'queue'`: wait FIFO; the call runs as its own invocation when the current one
   *   finishes. The queue is unbounded; a queued call leaves it when its `cancelSignal`
   *   aborts (rejecting with {@link PendingInvocationCancelledError}). Bound it host-side
   *   via {@link Agent.pendingInvocations} and `ifBusy: 'throw'`.
   *
   * An agent awaiting an interrupt response counts as busy: under any mode other than
   * `'throw'`, a non-resume call parks in the queue and runs once the resume completes
   * (the resume stops for a parked `'stopPrevious'` / `'cancelPrevious'` caller after its
   * current step: the pending tool batch for a tool interrupt, or the model call and tool
   * batch that consume the response for a hook-raised one). Abandoning the interrupt
   * releases the parked callers: by loading a snapshot taken before it (a snapshot that
   * excludes `interrupts` leaves the interrupt in place), or with
   * `cancel({ cancelBackgroundTasks: true })` when background tasks raised every open
   * interrupt. A resume cancelled before its pending tool batch leaves the interrupt in
   * place, so parked callers wait for a later resume; a plain `cancel()` does not release
   * them, each caller's own `cancelSignal` does. Under `'throw'` such a call rejects at once.
   *
   * Callers can override per call via {@link InvokeOptions.ifBusy}. Under any mode
   * other than `'throw'`, a tool or hook of the running invocation must not `await`
   * its own agent's `invoke()`/`stream()` — the inner call would wait for the
   * invocation it is part of (cancellation is cooperative and cannot rescue it) and
   * deadlock.
   */
  concurrentInvocationMode?: ConcurrentInvocationMode
}

/**
 * Resolve the contextManager facade into a concrete ConversationManager.
 *
 * When contextManager is undefined, falls back to the default SlidingWindowConversationManager.
 * When a preset, config object, instance, or false, uses NullConversationManager —
 * the ContextManager owns overflow recovery and proactive compression.
 *
 * A user-provided conversation manager is deprecated, so this is where the notice is raised: the
 * parameter is the only place an explicit manager can be told apart from the internal default.
 */
function resolveConversationManager(
  contextManager: ContextManagerStrategy | undefined,
  conversationManager: ConversationManager | undefined
): ConversationManager {
  if (conversationManager) {
    warnOnce(
      logger,
      'the conversationManager parameter is deprecated and is removed in v2.0.0 | use contextManager instead, ' +
        `see ${MIGRATION_GUIDE_URL}`
    )
  }
  if (contextManager === undefined) {
    return conversationManager ?? new SlidingWindowConversationManager({ windowSize: 40 })
  }
  if (contextManager === false) {
    return conversationManager ?? new NullConversationManager()
  }
  if (conversationManager) {
    logger.warn('contextManager is set, ignoring co-provided conversationManager')
  }
  return new NullConversationManager()
}

/**
 * Resolves a tool executor instance from an executor or string shorthand.
 */
function resolveToolExecutor(
  toolExecutor: ConcurrentToolExecutor | SequentialToolExecutor | ToolExecutorStrategy | undefined
): ConcurrentToolExecutor | SequentialToolExecutor {
  switch (toolExecutor) {
    case 'sequential':
      return new SequentialToolExecutor()
    case 'concurrent':
    case undefined:
      return new ConcurrentToolExecutor()
    default:
      if (typeof toolExecutor === 'string') {
        throw new Error(`Unknown toolExecutor: ${toolExecutor}`)
      }
      return toolExecutor
  }
}

/** Default name assigned to agents when none is provided. */
const DEFAULT_AGENT_NAME = 'Strands Agent'

/** Default identifier assigned to agents when none is provided. */
const DEFAULT_AGENT_ID = 'agent'

const refusedOutputPlaceholder = (stopReason: StopReason): string =>
  `[This response was stopped by a safety filter (stop reason: ${stopReason}). Its partial output was removed from the conversation.]`

const REFUSAL_STOP_REASONS: ReadonlySet<StopReason> = new Set<StopReason>(['contentFiltered', 'refusal'])

/** Result returned by tool-execution generators, threading the AfterToolsEvent back to the main loop. */
type ToolsExecutionResult = { message: Message; afterToolsEvent: AfterToolsEvent; toolsSkipped: boolean }

/** Model reached by the middleware terminal; empty when the chain short-circuits or fails before reaching it. */
type InvokedModelRef = { model?: Model; finished?: ModelMetadataEvent | undefined }

/** How a turn that ended without a tool call continues: retry with the structured output tool forced, or end. */
type TextTurnOutcome = { retry: true } | { retry: false; stopReason: StopReason; structuredOutput?: JSONValue }

/** Resolves `auxModel` like `model`: a string is a Bedrock model ID; a ModelRouter is rejected. */
function resolveAuxModel(auxModel: Model | string | undefined): Model | undefined {
  if (typeof auxModel === 'string') return new BedrockModel({ modelId: auxModel })
  if (auxModel instanceof ModelRouter) {
    throw new Error('auxModel must be a Model or a Bedrock model id, not a ModelRouter')
  }
  return auxModel
}

/**
 * Replaces a tool use from a maxTokens-truncated response with text explaining it was cut off.
 */
function replaceTruncatedToolUse(block: ContentBlock): ContentBlock {
  if (!(block instanceof ToolUseBlock)) return block
  const displayName = block.name || '<unknown>'
  logger.warn(`tool_name=<${displayName}> | replacing with error message due to maxTokens truncation`)
  return new TextBlock(
    `The selected tool ${displayName}'s tool use was incomplete due to maximum token limits being reached.`
  )
}

/**
 * Orchestrates the interaction between a model, a set of tools, and MCP clients.
 * The Agent is responsible for managing the lifecycle of tools and clients
 * and invoking the core decision-making loop.
 */
export class Agent implements LocalAgent, InvokableAgent {
  /** @internal */
  declare readonly [localAgentSymbol]: true

  /**
   * The conversation history of messages between user and assistant.
   */
  public messages: Message[]
  /**
   * App state storage accessible to tools and application logic.
   * State is not passed to the model during inference.
   */
  public readonly appState: StateStore
  /**
   * Runtime state for the model provider. Used by stateful models to persist
   * provider-specific data (e.g., response IDs for conversation chaining)
   * across invocations.
   */
  public readonly modelState: StateStore
  private readonly _conversationManager: ConversationManager

  /**
   * The model provider used by the agent for inference.
   */
  public model: Model
  private readonly _modelRouter?: ModelRouter
  private _auxModel: Model | undefined

  /**
   * The system prompt to pass to the model provider.
   */
  public systemPrompt?: SystemPrompt

  /**
   * The name of the agent.
   */
  public readonly name: string

  /**
   * The unique identifier of the agent instance.
   */
  public readonly id: string

  /**
   * Optional description of what the agent does.
   */
  public readonly description?: string

  /**
   * The context manager for strategy-driven offloading, if configured.
   */
  public readonly contextManager?: ContextManager | undefined
  /**
   * The session manager for saving and restoring agent sessions, if configured.
   */
  public readonly sessionManager?: SessionManager | undefined

  private _sessionId?: string
  /**
   * The memory manager for cross-session memory retrieval and storage, if configured.
   */
  public readonly memoryManager?: MemoryManager | undefined

  /**
   * Default storage backend for agent subsystems.
   */
  public readonly storage?: Storage | undefined

  /**
   * OpenTelemetry baggage entries attached to the context for every invocation.
   */
  public readonly baggageAttributes: Readonly<Record<string, string>>

  private readonly _sandbox: Sandbox | false | undefined

  /**
   * Execution environment for running commands, code, and file operations.
   *
   * @throws DefaultNotConfiguredError if no sandbox is configured for this
   * environment (e.g. browsers, where no host default is registered).
   */
  get sandbox(): Sandbox {
    return this._sandbox || defaultSandbox.get()
  }

  /**
   * Model for auxiliary side calls (summarization, memory extraction, classification, steering,
   * web fetch). Resolution order: `configured auxModel > model`.
   *
   * Reading always yields a resolved {@link Model}. Assigning accepts a Model, a Bedrock model ID
   * string, or `undefined` to revert to following `model`. Memory extraction resolves its model when
   * attached to the agent and keeps it; every other side call resolves it at call time.
   *
   * @throws Error if assigned a {@link ModelRouter}.
   */
  get auxModel(): Model {
    return this._auxModel ?? this.model
  }

  set auxModel(auxModel: Model | string | undefined) {
    this._auxModel = resolveAuxModel(auxModel)
  }

  /**
   * A stable, unique identifier for the current conversation session.
   *
   * If a SessionManager is attached, delegates to its sessionId.
   * Otherwise, lazily generates and caches a random 8-character hex string.
   */
  get sessionId(): string {
    if (this.sessionManager) return this.sessionManager.sessionId
    if (!this._sessionId) {
      this._sessionId = globalThis.crypto.randomUUID().slice(0, 8)
    }
    return this._sessionId
  }

  /**
   * Metadata the agent passes to its model on `stream()`; the session id only when a session manager is attached.
   *
   * @internal
   */
  get agentMetadata(): AgentMetadata | undefined {
    return this.sessionManager ? { sessionId: this.sessionId } : undefined
  }

  private readonly _hooksRegistry: HookRegistryImplementation
  private readonly _middlewareRegistry: MiddlewareRegistry
  private readonly _pluginRegistry: PluginRegistry
  private readonly _interventionRegistry: InterventionRegistry
  private _toolRegistry: ToolRegistry
  private _mcpClients: McpClient[]
  private _initialized: boolean
  private _isInvoking: boolean = false
  /** The invocation that raised the pending interrupt, so a resume continues the same request. Cleared with the interrupt state. */
  private _interruptedInvocationContext: InvocationContextImpl | undefined
  private readonly _concurrentInvocationMode: ConcurrentInvocationMode
  private readonly _invocationQueue: InvocationQueue
  /** TrackingIds minted when the current call was queued, reused for its input messages when it runs. */
  private _queuedInputTrackingIds: readonly string[] | undefined
  private _abortController = new AbortController()
  private _abortSignal: AbortSignal = this._abortController.signal
  private _deferredCancel: boolean = false
  /**
   * Whether the pending deferred cancel was issued for a waiting latest-wins caller.
   * @internal
   */
  _stoppedForCaller: boolean = false
  private _cancelMessage?: string | undefined
  private _printer?: Printer
  private _structuredOutputSchema?: z.ZodSchema | undefined
  /** Tracer instance for creating and managing OpenTelemetry spans. */
  private _tracer: Tracer
  private readonly _traceAttributes: Record<string, AttributeValue> | undefined
  /** Meter instance for accumulating loop metrics during invocation. */
  private _meter: Meter
  /** Interrupt state for human-in-the-loop workflows. */
  _interruptState: InterruptState
  /** Executor for tool calls from a single assistant turn. */
  private _toolExecutor: ConcurrentToolExecutor | SequentialToolExecutor
  /** When true, the agent loop pauses at cycle boundaries for durable execution. */
  private readonly _checkpointing: boolean
  /** Direct tool caller — created via {@link ToolCaller.create} factory. */
  private readonly _toolCaller: ToolCallerProxy
  private readonly _backgroundTasks: BackgroundTasks | undefined

  /**
   * Creates an instance of the Agent.
   * @param config - The configuration for the agent.
   */
  constructor(config?: AgentConfig) {
    // Initialize public fields
    this.messages = (config?.messages ?? []).map((msg) => (msg instanceof Message ? msg : Message.fromMessageData(msg)))
    this.appState = new StateStore(config?.appState)
    this.modelState = new StateStore(config?.modelState)
    this.name = config?.name ?? DEFAULT_AGENT_NAME
    this.id = config?.id ?? DEFAULT_AGENT_ID
    if (config?.description !== undefined) this.description = config.description
    this.contextManager = ContextManager.from(config?.contextManager)
    this.sessionManager = config?.sessionManager
    this.storage = config?.storage
    this.baggageAttributes = { ...config?.baggageAttributes }
    this.memoryManager =
      config?.memoryManager instanceof MemoryManager
        ? config.memoryManager
        : config?.memoryManager
          ? new MemoryManager(config.memoryManager)
          : undefined
    this._sandbox = config?.sandbox

    const configuredModel = config?.model
    if (typeof configuredModel === 'string') {
      this.model = new BedrockModel({ modelId: configuredModel })
    } else if (configuredModel instanceof ModelRouter) {
      this._modelRouter = configuredModel
      this.model = configuredModel.defaultModel
    } else {
      this.model = configuredModel ?? new BedrockModel()
    }
    this._auxModel = resolveAuxModel(config?.auxModel)

    if (config?.plugins?.some((plugin) => plugin instanceof ModelRouter)) {
      throw new Error('ModelRouter must be passed through Agent({ model }), not plugins')
    }

    // Validate and assign conversation manager
    if (this.model.stateful) {
      if (config?.conversationManager || config?.contextManager) {
        throw new Error(
          'contextManager and conversationManager cannot be used with a stateful model. The model manages conversation state server-side.'
        )
      }
      this._conversationManager = new NullConversationManager()
    } else {
      this._conversationManager = resolveConversationManager(config?.contextManager, config?.conversationManager)
    }

    const { tools, mcpClients } = flattenTools(config?.tools ?? [])
    if (config?.contextManager === 'agentic') {
      tools.push(summarizeContextTool, truncateContextTool, pinContextTool)
    }
    this._toolRegistry = new ToolRegistry(tools, { sortToolSpecs: config?.sortTools ?? false })
    this._mcpClients = mcpClients

    // Initialize hooks registry
    this._hooksRegistry = new HookRegistryImplementation()

    this._interventionRegistry = new InterventionRegistry(config?.interventions ?? [], this._hooksRegistry)

    // Initialize middleware registry
    this._middlewareRegistry = new MiddlewareRegistry()
    this._modelRouter?.attachToAgent(this)

    if (config?.contextManager === 'agentic') {
      this._middlewareRegistry.addInput(InvokeModelStage.Input, createTokenUsageMiddleware())
    }

    // `undefined` (omitted) → install the default; `null`/`[]` → explicit opt-out.
    const retryStrategies: RetryStrategy[] =
      config?.retryStrategy === null
        ? []
        : config?.retryStrategy === undefined
          ? [new DefaultModelRetryStrategy()]
          : Array.isArray(config.retryStrategy)
            ? config.retryStrategy
            : [config.retryStrategy]
    warnOnDuplicateRetryStrategyTypes(retryStrategies)

    // Initialize plugin registry with all plugins to be initialized during initialize().
    // Ordering notes:
    // - ModelPlugin is registered last so that on AfterInvocationEvent (which uses
    //   reverse callback ordering), it runs first — clearing messages before
    //   SessionManager saves.
    // - Retry-strategy ordering is not load-bearing for correctness: `DefaultModelRetryStrategy`
    //   guards on `event.retry`, so a user hook that already set it short-circuits
    //   the strategy regardless of registration order.
    // Always register AgentDelegation so delegation semantics work regardless of
    // when a delegate tool is added (construction, plugin getTools, MCP, runtime).
    // The plugin is a no-op when no delegation tools fire.
    const hasAgentDelegation = (config?.plugins ?? []).some((p) => p.name === 'strands:agent-delegation')

    this._concurrentInvocationMode = validateConcurrentInvocationMode(
      config?.concurrentInvocationMode ?? 'throw',
      'concurrentInvocationMode'
    )
    this._invocationQueue = new InvocationQueue()

    this._backgroundTasks = config?.backgroundTasks
      ? new BackgroundTasks(
          config.backgroundTasks === true ? {} : config.backgroundTasks,
          (tool, context, middlewareInterrupt) => {
            return this._toolExecutor.executeBackground(
              {
                agent: this,
                middlewareRegistry: this._middlewareRegistry,
                // Isolate mutable local trace state from overlapping agent work. OTel spans
                // still use the global provider; local traces are not added to AgentResult.traces.
                tracer: new Tracer(config?.traceAttributes),
                meter: this._meter,
                cancelSignal: context.cancelSignal,
                toolInterrupt: context.interrupt,
                middlewareInterrupt,
                invocationContext: context.invocationContext,
                toolGuard: (selectedTool) => this._backgroundTasks!.assertToolCanRun(selectedTool),
              },
              context.toolUse,
              tool,
              context.invocationState,
              (event) => this._invokeCallbacks(event)
            )
          }
        )
      : undefined

    this._pluginRegistry = new PluginRegistry([
      ...(this._modelRouter ? [this._modelRouter] : []),
      this._conversationManager,
      ...retryStrategies,
      ...(config?.plugins ?? []),
      ...(this._backgroundTasks ? [this._backgroundTasks] : []),
      ...(!hasAgentDelegation ? [new AgentDelegation()] : []),
      ...(this.memoryManager ? [this.memoryManager] : []),
      ...(this.contextManager ? [this.contextManager] : []),
      ...(config?.sessionManager ? [config.sessionManager] : []),
      new ModelPlugin(this.model),
    ])

    if (config?.systemPrompt !== undefined) {
      this.systemPrompt = systemPromptFromData(config.systemPrompt)
    }

    // Create printer if printer is enabled (default: true)
    const printer = config?.printer ?? true
    if (printer) {
      this._printer = new AgentPrinter(getDefaultAppender())
    }

    // Store structured output schema
    this._structuredOutputSchema = config?.structuredOutputSchema

    // Initialize tracer - OTEL returns no-op tracer if not configured
    this._tracer = new Tracer(config?.traceAttributes)
    this._traceAttributes = config?.traceAttributes

    // Initialize meter for local metrics accumulation
    this._meter = new Meter()

    // Initialize interrupt state for human-in-the-loop workflows
    this._interruptState = new InterruptState()

    this._toolExecutor = resolveToolExecutor(config?.toolExecutor)
    this._checkpointing = config?.checkpointing ?? false
    // Pass a private helper into ToolCaller so message append + hook firing
    // remains an internal concern of Agent (not exposed as a public method).
    this._toolCaller = ToolCaller.create(this, (message, invocationState) =>
      this._appendMessageAndFireHooks(message, invocationState)
    )

    this._initialized = false
  }

  /**
   * Register a hook callback for a specific event type.
   *
   * @param eventType - The event class constructor to register the callback for
   * @param callback - The callback function to invoke when the event occurs
   * @param options - Optional configuration including execution order
   * @returns Cleanup function that removes the callback when invoked
   *
   * @example
   * ```typescript
   * const agent = new Agent({ model })
   *
   * const cleanup = agent.addHook(BeforeInvocationEvent, (event) => {
   *   console.log('Invocation started')
   * })
   *
   * // Later, to remove the hook:
   * cleanup()
   * ```
   */
  addHook<T extends HookableEvent>(
    eventType: HookableEventConstructor<T>,
    callback: HookCallback<T>,
    options?: HookCallbackOptions
  ): HookCleanup {
    return this._hooksRegistry.addCallback(eventType, callback, options)
  }

  /**
   * Register an Input phase handler that transforms context before execution.
   * Input handlers run before Wrap and Output handlers.
   *
   * @example
   * ```typescript
   * agent.addMiddleware(InvokeModelStage.Input, async (context) => ({
   *   ...context,
   *   systemPrompt: injectToSystemPrompt(context),
   * }))
   * ```
   */
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareInputPhase<TContext, TResult, TEvent>,
    handler: MiddlewareInputHandler<TContext>
  ): () => void
  /**
   * Register a Wrap phase handler via the explicit `.Wrap` sub-token.
   * Equivalent to passing the stage token directly.
   */
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareWrapPhase<TContext, TResult, TEvent>,
    handler: MiddlewareHandler<TContext, TResult, TEvent>
  ): () => void
  /**
   * Register an Output phase handler that transforms the result after execution.
   * Output handlers see the result after Wrap handlers complete.
   * Execution order: Input → Wrap → Output.
   *
   * @example
   * ```typescript
   * agent.addMiddleware(InvokeModelStage.Output, async (result) => {
   *   log(`Model returned stopReason=${result.result.stopReason}`)
   *   return result
   * })
   * ```
   */
  addMiddleware<TContext, TResult, TEvent>(
    phase: MiddlewareOutputPhase<TContext, TResult, TEvent>,
    handler: MiddlewareOutputHandler<TResult>
  ): () => void
  /**
   * Register a middleware handler for a given stage (Wrap phase).
   * Middleware wraps stage execution and can intercept, transform, or short-circuit operations.
   *
   * @param stage - The stage token identifying the interception point
   * @param handler - The middleware handler function (async generator)
   * @returns A cleanup function that removes the middleware when called
   *
   * @example
   * ```typescript
   * const cleanup = agent.addMiddleware(InvokeModelStage, async function* (context, next) {
   *   const start = Date.now()
   *   const result = yield* next(context)
   *   console.log(`Model call took ${Date.now() - start}ms`)
   *   return result
   * })
   *
   * // Later, remove the middleware:
   * cleanup()
   * ```
   */
  addMiddleware<TContext, TResult, TEvent>(
    stage: MiddlewareStage<TContext, TResult, TEvent>,
    handler: MiddlewareHandler<TContext, TResult, TEvent>
  ): () => void
  addMiddleware<TContext, TResult, TEvent>(
    stageOrPhase:
      | MiddlewareStage<TContext, TResult, TEvent>
      | MiddlewareInputPhase<TContext, TResult, TEvent>
      | MiddlewareWrapPhase<TContext, TResult, TEvent>
      | MiddlewareOutputPhase<TContext, TResult, TEvent>,
    handler:
      MiddlewareHandler<TContext, TResult, TEvent> | MiddlewareInputHandler<TContext> | MiddlewareOutputHandler<TResult>
  ): () => void {
    if ('_phase' in stageOrPhase) {
      const phase = stageOrPhase as { _phase: MiddlewarePhaseKind; _stage: MiddlewareStage<TContext, TResult, TEvent> }
      const stage = phase._stage
      switch (phase._phase) {
        case 'input': {
          const adapted = this._middlewareRegistry.addInput(
            stageOrPhase as MiddlewareInputPhase<TContext, TResult, TEvent>,
            handler as MiddlewareInputHandler<TContext>
          )
          return () => this._middlewareRegistry.remove(stage, adapted)
        }
        case 'output': {
          const adapted = this._middlewareRegistry.addOutput(
            stageOrPhase as MiddlewareOutputPhase<TContext, TResult, TEvent>,
            handler as MiddlewareOutputHandler<TResult>
          )
          return () => this._middlewareRegistry.remove(stage, adapted)
        }
        case 'wrap': {
          const wrapHandler = handler as MiddlewareHandler<TContext, TResult, TEvent>
          this._middlewareRegistry.add(stage, wrapHandler)
          return () => this._middlewareRegistry.remove(stage, wrapHandler)
        }
        default:
          throw new Error(`Unknown middleware phase: ${(phase as { _phase: string })._phase}`)
      }
    }
    const stage = stageOrPhase as MiddlewareStage<TContext, TResult, TEvent>
    const wrapHandler = handler as MiddlewareHandler<TContext, TResult, TEvent>
    this._middlewareRegistry.add(stage, wrapHandler)
    return () => this._middlewareRegistry.remove(stage, wrapHandler)
  }

  public async initialize(): Promise<void> {
    if (this._initialized) {
      return
    }

    const preMcpToolNames = new Set(this._toolRegistry.list().map((tool) => tool.name))
    // The client's own list of old names includes tools this agent skipped, so track what was registered.
    const registeredByClient = this._mcpClients.map(() => [] as McpTool[])
    const initializationByClient = this._mcpClients.map(() => ({
      pending: undefined as McpTool[] | undefined,
      refreshVersion: 0,
      listingVersion: 0,
      committed: false,
    }))

    // Start every listing concurrently, but buffer refreshes until registration commits in configured client order.
    const initialToolsByClient = await Promise.all(
      this._mcpClients.map((client, index) => {
        const initialization = initializationByClient[index]!
        client.onToolsChanged = (_oldTools, newTools): void => {
          if (!initialization.committed) {
            initialization.pending = newTools
            initialization.refreshVersion += 1
            return
          }
          registeredByClient[index] = this._replaceMcpTools(
            client,
            registeredByClient[index]!,
            newTools,
            this._findMcpInsertAnchor(index, registeredByClient, preMcpToolNames)
          )
        }
        initialization.listingVersion = initialization.refreshVersion
        return client.listTools()
      })
    )
    for (const [index, initialTools] of initialToolsByClient.entries()) {
      const initialization = initializationByClient[index]!
      const registered =
        initialization.refreshVersion === initialization.listingVersion ? initialTools : initialization.pending!
      this._toolRegistry.add(registered)
      registeredByClient[index] = registered
      initialization.committed = true
    }

    // Register tools vended by the sandbox. The host default vends nothing. A tool
    // is skipped if the user already registered one with that name.
    if (this._sandbox) {
      for (const sandboxTool of this._sandbox.getTools()) {
        if (this._toolRegistry.get(sandboxTool.name)) {
          logger.debug(
            `tool_name=<${sandboxTool.name}> | sandbox-vended tool skipped, user already registered a tool with this name`
          )
        } else {
          this._toolRegistry.add(sandboxTool)
        }
      }
    }

    await this._pluginRegistry.initialize(this)

    for (const handler of this._interventionRegistry.handlers) {
      const observer = handler as Partial<LifecycleObserver>
      if (typeof observer.observeAgent === 'function') {
        await observer.observeAgent(this)
      }
    }

    await this._hooksRegistry.invokeCallbacks(new InitializedEvent({ agent: this }))

    this._initialized = true
  }

  /**
   * Finds the first registered tool that should follow an MCP client's configured slot.
   *
   * @param clientIndex - The client's position in the configured MCP client list
   * @param registeredByClient - The tools currently owned by each MCP client
   * @param preMcpToolNames - Tool names registered before MCP initialization
   * @returns The tool to insert before, or undefined to append
   */
  private _findMcpInsertAnchor(
    clientIndex: number,
    registeredByClient: readonly McpTool[][],
    preMcpToolNames: ReadonlySet<string>
  ): Tool | undefined {
    const mcpTools = new Set<Tool>(registeredByClient.flat())
    const precedingMcpTools = new Set<Tool>(registeredByClient.slice(0, clientIndex).flat())
    return this._toolRegistry.list().find((tool) => {
      if (precedingMcpTools.has(tool)) return false
      return mcpTools.has(tool) || !preMcpToolNames.has(tool.name)
    })
  }
  /**
   * Swaps an MCP client's registered tools for its refreshed list. A refreshed tool that is invalid, or that takes the
   * name of a tool from another source such as `retrieve_context`, is skipped with a warning; the rest of the refresh
   * applies. A skipped tool comes back only on this client's next refresh, even if the other source drops the name first.
   *
   * @param client - The MCP client whose tools changed
   * @param current - The tools the client has registered
   * @param refreshed - The client's refreshed tools
   * @param insertBefore - Where to insert when the client currently has no registered tools
   * @returns The tools the client has registered afterwards
   */
  private _replaceMcpTools(
    client: McpClient,
    current: McpTool[],
    refreshed: McpTool[],
    insertBefore?: Tool
  ): McpTool[] {
    const skipped = this._toolRegistry.swap(current, refreshed, insertBefore)
    for (const { tool, error } of skipped) {
      logger.warn(
        `client=<${client.clientName}>, tool_name=<${tool.name}>, error=<${error.message}> | skipping refreshed mcp tool`
      )
    }
    const skippedTools = new Set(skipped.map(({ tool }) => tool))
    return refreshed.filter((tool) => !skippedTools.has(tool))
  }

  /**
   * Acquires the invocation turn, following `options.ifBusy` (falling back to the
   * agent's `concurrentInvocationMode`) when the agent is busy. Callers must release
   * via try/finally with {@link _releaseTurn}.
   */
  private async _acquireTurn(args: InvokeArgs, options?: InvokeOptions): Promise<void> {
    if (options?.ifBusy !== undefined) validateConcurrentInvocationMode(options.ifBusy, 'ifBusy')
    const strategy = options?.ifBusy ?? this._concurrentInvocationMode
    // An agent awaiting an interrupt response counts as busy for every caller but the resume
    // (and for 'throw', which fails fast on the input instead).
    const awaitingResume =
      !this._isInvoking &&
      this._interruptState.activated &&
      strategy !== 'throw' &&
      this._extractInterruptResponses(args).length === 0
    if (!this._isInvoking && !awaitingResume) {
      this._isInvoking = true
      this.resetCancelState()
      this._queuedInputTrackingIds = undefined
      return
    }
    if (strategy === 'throw') {
      throw new ConcurrentInvocationError(
        "Agent is already processing an invocation. Wait for the current invoke() or stream() call to complete, or set concurrentInvocationMode / ifBusy to 'queue', 'stopPrevious', or 'cancelPrevious'."
      )
    }
    // Normalized up front so the queue can show the waiting input and a blank prompt is
    // rejected now rather than when its turn comes. The call still runs on its raw args
    // (middleware sees the same shape as for a direct call); only the trackingIds the queue
    // showed are carried over, so a queued message keeps its id in the transcript.
    const messages = this._normalizeInput(args)
    // A resume continues the interrupted request, so it never displaces, stops, or cancels
    // anything; and with nothing running to cancel while an interrupt awaits its response, a
    // 'cancelPrevious' caller parks like 'stopPrevious'.
    const resumesInterrupt = this._extractInterruptResponses(args).length > 0
    const mode = resumesInterrupt
      ? 'queue'
      : awaitingResume && strategy === 'cancelPrevious'
        ? 'stopPrevious'
        : strategy
    const turn = this._invocationQueue.wait({
      mode,
      messages,
      resumesInterrupt,
      ...(options?.cancelSignal !== undefined && { cancelSignal: options.cancelSignal }),
    })
    // An already-aborted caller never enters the queue; don't cancel the running
    // invocation on its behalf.
    if (options?.cancelSignal?.aborted !== true) {
      if (mode === 'cancelPrevious') this.cancel()
      if (mode === 'stopPrevious') this._stopForCaller()
    }
    await turn
    this._queuedInputTrackingIds = messages.map((message) => message.trackingId)
  }

  /**
   * Registers a listener invoked whenever an invocation enters the pending queue.
   *
   * @returns A function that detaches the listener
   * @internal
   */
  _onInvocationEnqueued(listener: () => void): () => void {
    return this._invocationQueue.onEnqueue(listener)
  }

  /**
   * Releases the invocation turn: hands the lock to the next queued invocation, or
   * clears the busy flag when the queue is empty.
   */
  private _releaseTurn(): void {
    // While an interrupt awaits its response, queued callers stay parked: only a resume can
    // run (one may already be queued), and the rest are handed the turn once it completes
    // (or the interrupt is abandoned).
    this._queuedInputTrackingIds = undefined
    const handedOff = this._interruptState.activated
      ? this._invocationQueue.handoffResume()
      : this._invocationQueue.handoff()
    // Reset here, after AgentResultEvent, so consumers can still read cancelSignal on it. On
    // handoff this also installs the successor's controller synchronously, so a cancel()
    // arriving before its first loop pass targets the successor, not the predecessor's.
    this.resetCancelState()
    if (!handedOff) {
      this._isInvoking = false
    }
  }

  /**
   * Gives a queued call's input messages the trackingIds `pendingInvocations` showed for them,
   * so a queued message keeps its identity when it lands in the transcript. Ids are matched by
   * position and cleared when the pass ends; a middleware that changed the number of messages
   * gets fresh ids, and one that reorders them is not reconciled.
   */
  private _withQueuedTrackingIds(messages: Message[]): Message[] {
    const queuedIds = this._queuedInputTrackingIds
    if (!queuedIds || queuedIds.length !== messages.length) return messages
    return messages.map((message, index) =>
      message.trackingId === queuedIds[index]
        ? message
        : new Message({
            role: message.role,
            content: message.content,
            trackingId: queuedIds[index]!,
            ...(message.metadata !== undefined && { metadata: message.metadata }),
          })
    )
  }

  /**
   * Throws {@link CancelledError} if cancellation has been requested.
   * Called at cancellation checkpoints within the agent loop.
   */
  private _throwIfCancelled(): void {
    if (this.isAborted) {
      throw new CancelledError()
    }
  }

  /**
   * Builds the {@link AgentResult} for a call that stopped because a limit was
   * reached. When the request had already reached a limit before this call
   * appended anything, `lastMessage` is an empty assistant message rather than
   * one left over from an earlier call.
   *
   * @param limitStopReason - The stop reason for the limit that was reached
   * @param invocationState - The shared per-invocation state bag
   * @param invocationContext - The state of the request the call ran in
   * @param messageCountAtStart - Length of `messages` when this call started
   * @returns A well-formed result carrying the limit stop reason
   */
  private _buildLimitStopResult(
    limitStopReason: StopReason,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl,
    messageCountAtStart: number
  ): AgentResult {
    const appendedMessage = this.messages.length > messageCountAtStart ? this.messages.at(-1) : undefined
    return new AgentResult({
      invocationContext,
      stopReason: limitStopReason,
      lastMessage: appendedMessage ?? new Message({ role: 'assistant', content: [] }),
      traces: this._tracer.localTraces,
      metrics: this._meter.metrics,
      invocationState,
    })
  }

  /**
   * Whether a hook's `resume` starts another pass. Never once one of the
   * request's limits is reached (unless the pass finishes an interrupted turn)
   * or the caller's `cancelSignal` has aborted: either stays that way for the
   * rest of the request, so any other pass would stop at once.
   *
   * @param event - The event whose callbacks may have set `resume`
   * @param invocationContext - The state of the request the pass ran in
   * @param callerCancelSignal - The `cancelSignal` the caller passed to `invoke` / `stream`
   * @returns `true` to run another pass with `event.resume` as input
   */
  private _shouldResume(
    event: AfterInvocationEvent,
    invocationContext: InvocationContextImpl,
    callerCancelSignal: AbortSignal | undefined
  ): boolean {
    if (event.resume === undefined) return false
    if (callerCancelSignal?.aborted) return false
    const limitStopReason = reachedLimit(invocationContext)
    if (limitStopReason === undefined) return true
    if (this._interruptState.pendingToolExecution && invocationContext.hasInterruptedTurn) return true
    logger.debug(`limit=<${limitStopReason}> | ignoring resume because the request reached its limit`)
    return false
  }

  /**
   * The tools this agent can use.
   */
  get tools(): Tool[] {
    return this._toolRegistry.list()
  }

  /**
   * The tool registry for managing the agent's tools.
   */
  get toolRegistry(): ToolRegistry {
    return this._toolRegistry
  }

  /**
   * Executor for tool calls from a single assistant turn.
   *
   * Reading always yields the resolved executor instance. Assigning accepts an
   * executor instance or a {@link ToolExecutorStrategy} string shorthand, which is
   * resolved to the matching instance on write.
   *
   * @throws Error if assigned an unrecognized string shorthand.
   */
  get toolExecutor(): ConcurrentToolExecutor | SequentialToolExecutor {
    return this._toolExecutor
  }

  set toolExecutor(toolExecutor: ConcurrentToolExecutor | SequentialToolExecutor | ToolExecutorStrategy) {
    this._toolExecutor = resolveToolExecutor(toolExecutor)
  }

  /**
   * Read-only snapshot of accumulated agent metrics (cycles, token usage, tool stats).
   */
  get metrics(): AgentMetrics {
    return this._meter.metrics
  }

  /**
   * Whether the agent is currently processing an invocation.
   */
  get isInvoking(): boolean {
    return this._isInvoking
  }

  /** The agent-level concurrency mode ({@link AgentConfig.concurrentInvocationMode}). */
  get concurrentInvocationMode(): ConcurrentInvocationMode {
    return this._concurrentInvocationMode
  }

  /**
   * Calls waiting for the agent's turn, in run order (a point-in-time snapshot with each
   * call's input messages, e.g. to render a queue). A queued message keeps its `trackingId`
   * when it lands in the transcript, so a rendered bubble can become the transcript entry.
   * Empty under `'throw'`. A waiting call is removed by aborting the `cancelSignal` its caller
   * passed. The queue lives in memory only:
   * it is not part of {@link takeSnapshot}, so after a restart the host re-submits what it
   * still shows as pending.
   */
  get pendingInvocations(): readonly PendingInvocation[] {
    return this._invocationQueue.list()
  }

  /**
   * Direct tool calling accessor.
   *
   * Returns a proxy where each property is a {@link ToolHandle} with
   * `.invoke()` and `.stream()` methods:
   * ```typescript
   * const result = await agent.tool.calculator!.invoke({ a: 5, b: 3 })
   *
   * for await (const event of agent.tool.calculator!.stream({ a: 5, b: 3 })) {
   *   console.log('progress:', event)
   * }
   * ```
   *
   * Supports underscore-to-hyphen and case-insensitive name resolution.
   * Results are recorded in message history by default (pass
   * `{ recordDirectToolCall: false }` to skip).
   */
  get tool(): ToolCallerProxy {
    return this._toolCaller
  }

  /**
   * The cancellation signal for the current invocation.
   *
   * SDK-managed tool contexts receive this as `context.cancelSignal` for cancellable operations.
   * Hooks can check `event.agent.cancelSignal.aborted` to detect cancellation.
   */
  get cancelSignal(): AbortSignal {
    return this._abortSignal
  }

  /**
   * Cancels the current agent invocation cooperatively. Idempotent; no-op for the
   * invocation when the agent is not invoking (`cancelBackgroundTasks` still applies).
   * The pending `invoke`/`stream` resolves with `stopReason: 'cancelled'`, or with its natural
   * `stopReason` if it had already finished its turn and was only waiting for background tasks.
   *
   * The agent stops at the next cancellation-safe point (model streaming, before
   * tools, between sequential tool calls, or the top of a loop cycle). A tool
   * already executing runs to completion unless it checks `context.cancelSignal`.
   * Hook callbacks can read `event.agent.cancelSignal.aborted` for the same.
   *
   * For cancellation driven from outside the agent, prefer the `cancelSignal`
   * option on `invoke` / `stream`.
   *
   * After an immediate cancel, a hook's `AfterInvocationEvent.resume` still starts
   * another pass.
   *
   * Only the *running* invocation is cancelled; a queued invocation is removed by
   * aborting the `cancelSignal` its caller passed.
   *
   * @param options - See {@link CancelOptions} for `message`, `afterCurrentTools`, and `cancelBackgroundTasks`.
   *
   * @example
   * ```typescript
   * setTimeout(() => agent.cancel(), 5000)
   * const result = await agent.invoke('Do something')
   * console.log(result.stopReason) // 'cancelled'
   * ```
   *
   * @example
   * ```typescript
   * // From inside a tool: let the rest of the batch finish, then stop.
   * context.agent.cancel({ message: 'Task complete', afterCurrentTools: true })
   * ```
   */
  public cancel(options?: CancelOptions): void {
    if (options?.cancelBackgroundTasks && this._initialized) {
      this._backgroundTasks?.cancelAll()
    }
    if (!this._isInvoking) {
      // Cancelling the tasks may have dropped the last interrupt.
      this._releaseParkedCallers()
      return
    }
    if (options?.message !== undefined) {
      this._cancelMessage = options.message
      // Whoever wrote the final message owns the stop: it is no longer one issued for a waiting caller.
      this._stoppedForCaller = false
    }
    if (options?.afterCurrentTools) {
      this._deferredCancel = true
    } else {
      this._abortController.abort()
    }
  }

  /**
   * Whether the invocation's abort signal has fired. A deferred cancel
   * (`afterCurrentTools: true`) does not flip this until it escalates to an
   * immediate cancel; use together with `_deferredCancel` when the question is
   * "has cancellation been requested in any form". Returns `false` when the
   * agent is idle.
   */
  private get isAborted(): boolean {
    return this._abortSignal.aborted
  }

  /**
   * Whether cancellation has been requested in any form, including a deferred cancel.
   *
   * @internal
   */
  get _cancelRequested(): boolean {
    return this._deferredCancel || this.isAborted
  }

  /**
   * Assistant message carrying the message passed to {@link Agent.cancel},
   * or undefined when the cancellation carried none.
   */
  private get cancelResultMessage(): Message | undefined {
    if (this._cancelMessage === undefined || this._cancelMessage.length === 0) {
      return undefined
    }
    return new Message({ role: 'assistant', content: [new TextBlock(this._cancelMessage)] })
  }

  /**
   * Clears cancellation state so it cannot leak into the next invocation.
   */
  private resetCancelState(): void {
    this._abortController = new AbortController()
    this._abortSignal = this._abortController.signal
    this._deferredCancel = false
    this._stoppedForCaller = false
    this._cancelMessage = undefined
  }

  /** Stops the running invocation after its current step for a waiting caller; a stop already pending is left as is. */
  private _stopForCaller(): void {
    if (!this._isInvoking || this._deferredCancel) return
    this.cancel({ message: 'Superseded by a new request', afterCurrentTools: true })
    this._stoppedForCaller = true
  }

  /**
   * Invokes the agent and returns the final result.
   *
   * This is a convenience method that consumes the stream() method and returns
   * only the final AgentResult. Use stream() if you need access to intermediate
   * streaming events.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional per-invocation options
   * @returns Promise that resolves to the final AgentResult
   *
   * @example
   * ```typescript
   * const agent = new Agent({ model, tools })
   * const result = await agent.invoke('What is 2 + 2?')
   * console.log(result.lastMessage) // Agent's response
   * ```
   */
  public async invoke(args: InvokeArgs, options?: InvokeOptions): Promise<AgentResult> {
    const gen = this.stream(args, options)
    let result = await gen.next()
    while (!result.done) {
      result = await gen.next()
    }
    return result.value
  }

  /**
   * Runs the agent's shutdown procedures at end of life. Safe to call more
   * than once, and a no-op when there is nothing to release.
   *
   * Call it directly when you own the agent's lifecycle (e.g. draining on a shutdown signal), or bind
   * the agent with `await using` to run it automatically on scope exit.
   *
   * @example
   * ```typescript
   * await using agent = await createHarness()
   * await agent.invoke('summarize the repo')
   * // agent.shutdown() runs here as the scope exits
   * ```
   */
  async shutdown(): Promise<void> {
    await this.memoryManager?.flush()
  }

  /**
   * Runs {@link Agent.shutdown} when the agent leaves an `await using` scope, on normal exit and on
   * throw, so its shutdown procedures run without a manual `finally`.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.shutdown()
  }

  /**
   * Streams the agent execution, yielding events and returning the final result.
   *
   * The agent loop manages the conversation flow by:
   * 1. Streaming model responses and yielding all events
   * 2. Executing tools when the model requests them
   * 3. Continuing the loop until the model completes without tool use
   *
   * Use this method when you need access to intermediate streaming events.
   * For simple request/response without streaming, use invoke() instead.
   *
   * An explicit goal of this method is to always leave the message array in a way that
   * the agent can be reinvoked with a user prompt after this method completes. To that end
   * assistant messages containing tool uses are only added after tool execution succeeds
   * with valid toolResponses
   *
   * Generators are lazy: the invocation starts (and, under queueing concurrency,
   * enters the invocation queue) at the first iteration, not when stream() returns.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional per-invocation options
   * @returns Async generator that yields AgentStreamEvent objects and returns AgentResult
   *
   * @example
   * ```typescript
   * const agent = new Agent({ model, tools })
   *
   * for await (const event of agent.stream('Hello')) {
   *   console.log('Event:', event.type)
   * }
   * // Messages array is mutated in place and contains the full conversation
   * ```
   */
  public async *stream(
    args: InvokeArgs,
    options?: InvokeOptions
  ): AsyncGenerator<AgentStreamEvent, AgentResult, undefined> {
    return yield* this._withBaggage(this._streamInvocation(args, options))
  }

  /**
   * Drives `invocation` so every step runs with {@link Agent.baggageAttributes} merged into the active baggage.
   */
  private async *_withBaggage<T, R>(invocation: AsyncGenerator<T, R, undefined>): AsyncGenerator<T, R, undefined> {
    if (Object.keys(this.baggageAttributes).length === 0) return yield* invocation

    const active = otelContext.active()
    let baggage = propagation.getBaggage(active) ?? propagation.createBaggage()
    for (const [key, value] of Object.entries(this.baggageAttributes)) {
      baggage = baggage.setEntry(key, { value })
    }
    const baggageCtx = propagation.setBaggage(active, baggage)

    // Async generators resume in the caller's context, so every step must re-enter the baggage context.
    return yield* {
      [Symbol.asyncIterator](): AsyncGenerator<T, R, undefined> {
        return this as AsyncGenerator<T, R, undefined>
      },
      next: (...args: [] | [undefined]) => otelContext.with(baggageCtx, () => invocation.next(...args)),
      throw: (error: unknown) => otelContext.with(baggageCtx, () => invocation.throw(error)),
      return: (value: R | PromiseLike<R>) => otelContext.with(baggageCtx, () => invocation.return(value)),
    } as AsyncGenerator<T, R, undefined>
  }

  private async *_streamInvocation(
    args: InvokeArgs,
    options?: InvokeOptions
  ): AsyncGenerator<AgentStreamEvent, AgentResult, undefined> {
    await this._acquireTurn(args, options)
    // A latest-wins caller still parked behind the interrupt this call resumes: stop after its step.
    if (this._invocationQueue.hasTakeoverRequest()) this._stopForCaller()
    let continuationEvent: AfterInvocationEvent | undefined
    try {
      await this.initialize()

      // Thread the resolved invocationState so all layers share the same reference.
      const invocationState: InvocationState = options?.invocationState ?? {}
      const resolvedOptions: InvokeOptions = options?.invocationState ? options : { ...options, invocationState }

      // A resume continues the request that raised the interrupt unless the caller joins
      // another one explicitly.
      const resumedContext =
        this._interruptState.activated && options?.invocationContext === undefined
          ? this._interruptedInvocationContext
          : undefined
      const invocationContext = resolveInvocationContext(
        resumedContext ? { ...options, invocationContext: resumedContext } : options
      )

      // Reject non-resume input while interrupted before any hook fires, so a rejected call is
      // never observed as an invocation (a plugin would otherwise see a Before/After pair with no result).
      if (this._interruptState.activated && this._extractInterruptResponses(args).length === 0) {
        throw new TypeError(INTERRUPTED_STATE_MESSAGE)
      }

      let currentArgs: InvokeArgs = args
      let firstPass = true

      while (true) {
        // Fresh cancel state per iteration, composed with any external signal. The first
        // pass adopts the state installed at turn acquisition, so a cancel that landed
        // between acquiring the turn and this point is observed, not wiped.
        if (!firstPass) {
          this.resetCancelState()
        }
        firstPass = false
        if (resolvedOptions?.cancelSignal) {
          this._abortSignal = AbortSignal.any([this._abortController.signal, resolvedOptions.cancelSignal])
        }

        // Process interrupt responses before middleware runs so context.interrupt() can find them
        const interruptResponses = this._extractInterruptResponses(currentArgs)
        if (interruptResponses.length > 0) {
          // Mirror of _stream()'s guard: responses to an answered or cleared interrupt must not be silently dropped.
          if (!this._interruptState.activated) {
            throw new TypeError(
              'Agent is not in an interrupted state. The interrupt being answered is no longer active (it was already answered or the interrupt state was cleared). Invoke with a regular prompt to continue.'
            )
          }
          this._interruptState.resume(interruptResponses)
        }

        const inputMessages = this._withQueuedTrackingIds(this._normalizeInput(currentArgs))

        // Hooks fire outside middleware — always, even on short-circuit.
        const beforeInvocationEvent = new BeforeInvocationEvent({
          agent: this,
          invocationContext,
          invocationState,
          messages: [...inputMessages],
        })
        yield await this._invokeCallbacks(beforeInvocationEvent)

        if (beforeInvocationEvent.cancel) {
          const cancelText =
            typeof beforeInvocationEvent.cancel === 'string'
              ? beforeInvocationEvent.cancel
              : 'invocation denied by hook'
          const message = new Message({ role: 'assistant', content: [new TextBlock(cancelText)] })
          yield this._appendMessage(message, invocationState, invocationContext)
          const deniedResult = new AgentResult({
            invocationContext,
            stopReason: 'endTurn',
            lastMessage: message,
            traces: this._tracer.localTraces,
            metrics: this._meter.metrics,
            invocationState,
          })
          const afterEvent = new AfterInvocationEvent({
            agent: this,
            invocationContext,
            invocationState,
            result: deniedResult,
          })
          await continuations.abandon(
            continuationEvent,
            new Error('Continuation was not incorporated into agent history')
          )
          continuationEvent = afterEvent
          await this._invokeCallbacks(afterEvent)
          yield afterEvent
          return deniedResult
        }

        let result: AgentResult | undefined
        let caughtError: Error | undefined
        let afterInvocationEvent!: AfterInvocationEvent
        try {
          result = yield* this._streamWithMiddleware(
            currentArgs,
            resolvedOptions,
            invocationState,
            invocationContext,
            beforeInvocationEvent.messages,
            continuationEvent
          )
        } catch (error) {
          caughtError = error as Error
        } finally {
          // Queued ids belong to this pass's input only, even if middleware skipped the append.
          this._queuedInputTrackingIds = undefined
          // AfterInvocationEvent always fires — even on error or consumer break. Outside middleware.
          // Invoke hooks (so .resume can be set) but don't yield in finally (yields in finally
          // suspend the generator on consumer break instead of completing cleanup).
          await continuations.abandon(
            continuationEvent,
            new Error('Continuation was not incorporated into agent history')
          )
          afterInvocationEvent = new AfterInvocationEvent({
            agent: this,
            invocationContext,
            invocationState,
            ...(result !== undefined && { result }),
          })
          continuationEvent = afterInvocationEvent
          await this._invokeCallbacks(afterInvocationEvent)
        }

        // Yield outside finally — in JS, a `yield` inside `finally` suspends the generator
        // mid-cleanup when the consumer breaks, preventing subsequent cleanup code from running.
        // This line is only reached on normal completion or caught error, never on consumer break.
        yield afterInvocationEvent

        // Re-throw after hooks have fired
        if (caughtError) {
          throw caughtError
        }

        const stopReason = result!.stopReason
        const allowsContinuation = stopReason === 'endTurn' || stopReason === 'stopSequence'
        if (!allowsContinuation && stopReason !== 'interrupt') {
          await continuations.abandon(afterInvocationEvent, new Error(`Continuation abandoned after ${stopReason}`))
        }

        const hasContinuation =
          (await continuations.prepare(
            afterInvocationEvent,
            (continuationArgs) => this._normalizeInput(continuationArgs),
            stopReason
          )) !== undefined
        continuationEvent = hasContinuation ? afterInvocationEvent : undefined

        // A requested cancel drops the continuation (it re-delivers in a later invocation). A hook's
        // `resume` survives an immediate cancel (BackgroundTasks surfaces interrupts that way), not a deferred one.
        const cancelRequested = this._cancelRequested
        if (cancelRequested && hasContinuation) {
          await continuations.abandon(afterInvocationEvent, new Error('Continuation abandoned after cancel'))
          continuationEvent = undefined
        }
        const resumeDropped = this._deferredCancel || this._invocationQueue.hasTakeoverRequest()
        if (
          (hasContinuation && !cancelRequested) ||
          (!resumeDropped && this._shouldResume(afterInvocationEvent, invocationContext, resolvedOptions.cancelSignal))
        ) {
          currentArgs = afterInvocationEvent.resume ?? []
          continue
        }

        // Only emit AgentResultEvent on the final iteration (not on resumed ones).
        yield await this._invokeCallbacks(
          new AgentResultEvent({
            invocationContext,
            agent: this,
            result: result!,
            invocationState,
          })
        )
        return result!
      }
    } finally {
      await continuations.abandon(
        continuationEvent,
        new Error('Agent stream closed before continuation input was incorporated into agent history')
      )
      this._releaseTurn()
    }
  }

  /**
   * Invokes the AgentStreamStage middleware chain.
   * Hooks fire outside this method (in stream()'s resume loop).
   */
  private async *_streamWithMiddleware(
    args: InvokeArgs,
    options: InvokeOptions,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl,
    inputMessages: Message[],
    continuationEvent?: AfterInvocationEvent
  ): AsyncGenerator<AgentStreamEvent, AgentResult, undefined> {
    // Snapshot so a gate that re-reads its response after next() still resolves even if a tool cycle called deactivate().
    const interruptsSnapshot: Record<string, Interrupt> = Object.assign(
      Object.create(null),
      this._interruptState.interrupts
    )
    const context: AgentStreamContext = {
      agent: this,
      args,
      ...(options !== undefined && { options }),
      interrupt: createMiddlewareInterrupt(this._interruptState, 'middleware:agentStream', interruptsSnapshot),
    }

    // async function* doesn't bind lexical `this`; capture for the terminal callback.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    let completed = false
    try {
      const { result } = yield* this._middlewareRegistry.invoke(
        AgentStreamStage,
        context,
        async function* (ctx: AgentStreamContext): AsyncGenerator<AgentStreamEvent, AgentStreamResult, undefined> {
          const combineWith = (base: InvokeArgs): InvokeArgs =>
            continuations.combine(continuationEvent, base, (continuationArgs) => self._normalizeInput(continuationArgs))

          // Middleware replacements provide the continuation base. Otherwise, continuations apply to
          // post-hook messages; without either, post-hook messages are appended separately.
          const middlewareReplacedArgs = ctx.args !== args
          const combinedArgs = combineWith(ctx.args)
          const continuationApplied = combinedArgs !== ctx.args

          const streamArgs = continuationApplied && !middlewareReplacedArgs ? combineWith(inputMessages) : combinedArgs
          const historyMessages = !continuationApplied && !middlewareReplacedArgs ? inputMessages : undefined

          const result = yield* self._streamCore(
            streamArgs,
            ctx.options,
            invocationContext,
            continuationApplied ? continuationEvent : undefined,
            historyMessages
          )
          return { result }
        }
      )
      completed = result.stopReason !== 'interrupt'
      return result
    } catch (error) {
      if (error instanceof InterruptError) {
        for (const interrupt of error.interrupts) {
          this._interruptState.registerInterrupt(interrupt)
        }
        this._interruptState.activate()
        this._interruptedInvocationContext = invocationContext
        for (const interrupt of error.interrupts) {
          yield new InterruptEvent({ agent: this, invocationContext, interrupt, invocationState })
        }
        return new AgentResult({
          invocationContext,
          stopReason: 'interrupt',
          lastMessage:
            this.messages.length > 0
              ? this.messages[this.messages.length - 1]!
              : new Message({ role: 'assistant', content: [new TextBlock('Interrupted')] }),
          traces: this._tracer.localTraces,
          metrics: this._meter.metrics,
          interrupts: this._interruptState.getUnansweredInterrupts(),
          invocationState,
        })
      }
      throw error
    } finally {
      // Keep unfinished tool calls and approvals the agent is still waiting for, even if the caller stops reading.
      // Otherwise, discard old approvals so the next request cannot reuse them.
      if (
        !this._interruptState.pendingToolExecution &&
        (completed || !this._interruptState.activated || !this._interruptState.getUnansweredInterrupt())
      ) {
        this._interruptState.deactivate()
        this._interruptedInvocationContext = undefined
      }
    }
  }

  /**
   * Single-pass stream through _stream() with event processing.
   * No resume loop, no lifecycle events — those are handled by stream()'s resume loop.
   */
  private async *_streamCore(
    args: InvokeArgs,
    options: InvokeOptions | undefined,
    invocationContext: InvocationContextImpl,
    continuationEvent?: AfterInvocationEvent,
    inputMessages?: Message[]
  ): AsyncGenerator<AgentStreamEvent, AgentResult, undefined> {
    const streamGenerator = this._stream(args, options, invocationContext, continuationEvent, inputMessages)
    let caughtError: Error | undefined
    let iterationResult: IteratorResult<AgentStreamEvent, AgentResult>
    try {
      iterationResult = await streamGenerator.next()

      while (!iterationResult.done) {
        try {
          const processed = await this._invokeCallbacks(iterationResult.value)
          yield processed
          iterationResult = await streamGenerator.next()
        } catch (error) {
          // Throw interrupt errors back into _stream so executeTools can store the
          // assistant message as pending execution state for resume.
          if (error instanceof InterruptError) {
            iterationResult = await streamGenerator.throw(error)
          } else {
            throw error
          }
        }
      }
    } catch (error) {
      caughtError = error as Error
      throw error
    } finally {
      // Drain _stream() so cleanup hooks and printer still fire.
      // Yield only on error (consumer may still be iterating); on a consumer
      // break, yielding would suspend the generator and leak the lock.
      let drainResult = await streamGenerator.return(undefined as never)
      while (!drainResult.done) {
        try {
          if (caughtError) {
            yield await this._invokeCallbacks(drainResult.value)
          } else {
            await this._invokeCallbacks(drainResult.value)
          }
        } catch (error) {
          logger.warn(
            `event_type=<${drainResult.value.type}>, error=<${error}> | error invoking callbacks during cleanup`
          )
        }
        drainResult = await streamGenerator.next()
      }
    }

    return iterationResult.value
  }

  /**
   * Returns a {@link Tool} that wraps this agent, allowing it to be used
   * as a tool by another agent.
   *
   * The returned tool accepts a single `input` string parameter, invokes
   * this agent, and returns the text response as a tool result. A call made while
   * the tool is already running returns an error result; {@link AgentConfig.concurrentInvocationMode}
   * does not apply to it.
   *
   * **Note:** You can also pass an Agent directly in another agent's
   * {@link AgentConfig.tools | tools} array — it will be wrapped
   * automatically via this method.
   *
   * @param options - Optional configuration for the tool name, description, and context preservation
   * @returns A Tool wrapping this agent
   *
   * @example
   * ```typescript
   * const researcher = new Agent({ name: 'researcher', description: 'Finds info', printer: false })
   *
   * // Explicit wrapping
   * const writer = new Agent({ tools: [researcher.asTool()] })
   *
   * // Automatic wrapping (equivalent)
   * const writer = new Agent({ tools: [researcher] })
   * ```
   */
  public asTool(options?: AgentAsToolOptions): Tool {
    return new AgentAsTool({ agent: this, ...options })
  }

  /**
   * Captures a point-in-time snapshot of the agent's current state.
   *
   * Use snapshots to checkpoint agent state for later restoration, enabling
   * use cases like undo/redo, branching conversations, and session persistence.
   * Queued invocations ({@link pendingInvocations}) are not captured — they belong to the
   * live process; after a restart the host re-submits what it still shows as pending.
   *
   * Fields are selected via a preset/include/exclude model:
   * 1. Start with preset fields (e.g. `'session'` captures all fields)
   * 2. Add any `include` fields
   * 3. Remove any `exclude` fields
   *
   * @param options - Controls which fields to capture and optional app data to store
   * @returns A {@link Snapshot} containing the captured agent state
   * @throws Error if no fields would be included after applying options
   *
   * @example
   * ```typescript
   * // Capture all session-relevant state
   * const snapshot = agent.takeSnapshot({ preset: 'session' })
   *
   * // Capture only messages and state
   * const partial = agent.takeSnapshot({ include: ['messages', 'state'] })
   *
   * // Capture session state but exclude interrupts
   * const noInterrupts = agent.takeSnapshot({ preset: 'session', exclude: ['interrupts'] })
   *
   * // Attach application-owned metadata
   * const withMeta = agent.takeSnapshot({ preset: 'session', appData: { userId: 'u-123' } })
   * ```
   */
  public takeSnapshot(options: TakeSnapshotOptions): Snapshot {
    return takeSnapshotInternal(this, options)
  }

  /**
   * Restores agent state from a previously captured snapshot.
   *
   * Only fields present in `snapshot.data` are restored; absent fields are left
   * unchanged. This allows partial snapshots to update specific aspects of state
   * without affecting others.
   *
   * @param snapshot - The snapshot to restore from
   * @throws Error if `snapshot.schemaVersion` is incompatible or scope is wrong
   *
   * @example
   * ```typescript
   * // Save and restore a conversation checkpoint
   * const checkpoint = agent.takeSnapshot({ preset: 'session' })
   *
   * // ... agent continues processing ...
   *
   * // Restore to the checkpoint
   * agent.loadSnapshot(checkpoint)
   *
   * // Restore from a JSON-serialized snapshot (e.g. from storage)
   * const stored = JSON.parse(savedSnapshotJson)
   * agent.loadSnapshot(stored)
   * ```
   */
  public loadSnapshot(snapshot: Snapshot): void {
    if (this._initialized) this._backgroundTasks?.assertCanLoadSnapshot()
    loadSnapshotInternal(this, snapshot)
    // A restored interrupt belongs to a request this instance never ran; a resume starts a fresh one.
    this._interruptedInvocationContext = undefined
    if (this._initialized && 'state' in snapshot.data) this._backgroundTasks?._loadAppState()
    this._releaseParkedCallers()
  }

  /** Hands the turn to a caller parked behind an interrupt once that interrupt is abandoned. */
  private _releaseParkedCallers(): void {
    if (!this._isInvoking && !this._interruptState.activated && this._invocationQueue.handoff()) {
      this._isInvoking = true
      this.resetCancelState()
    }
  }

  /**
   * Runs one tool call outside a model turn the way the executor runs a model-issued one: hooks,
   * middleware, the tool, and retry. Such a call cannot pause for a response, so `context.interrupt`
   * answers every interrupt it raises (hook, middleware, or tool): it returns the response, or throws to
   * refuse the call with the error's message.
   *
   * @param toolUse - Tool call to execute
   * @param context - Invocation state, cancel signal, request, and interrupt handler for the call
   * @returns The tool result
   * @throws The error of a hook or middleware that fails, which includes an interrupt that middleware
   *   raises and `context.interrupt` refuses
   * @throws InterruptError if the tool registers an interrupt on the agent itself, as a child agent that
   *   pauses does; the interrupt and the child's stored turn are removed from the agent first
   * @internal
   */
  async _executeToolCall(
    toolUse: ToolUseData,
    context: Pick<ToolContext, 'invocationState' | 'cancelSignal' | 'invocationContext' | 'interrupt'>
  ): Promise<ToolResultBlock> {
    // What `context.interrupt` last threw, so a refusal that a hook swallows still cancels the call.
    const refused: { error?: unknown } = {}
    const interrupt: ToolContext['interrupt'] = (params) => {
      try {
        return context.interrupt(params)
      } catch (error) {
        refused.error = error
        throw error
      }
    }
    try {
      return await this._toolExecutor.executeDirect(
        {
          agent: this,
          middlewareRegistry: this._middlewareRegistry,
          // As for background tasks: keep local trace state apart from the tool call this one runs inside.
          tracer: new Tracer(this._traceAttributes),
          meter: this._meter,
          cancelSignal: context.cancelSignal,
          hookInterrupt: interrupt,
          toolInterrupt: interrupt,
          middlewareInterrupt: (params) => ({ response: interrupt(params) }),
          invocationContext: context.invocationContext,
        },
        toolUse,
        context.invocationState,
        (event) => this._invokeDirectCallHooks(event, refused)
      )
    } catch (error) {
      // A tool can register interrupts on the agent itself, as a child agent that pauses does; nothing
      // resumes them from here.
      if (error instanceof InterruptError) {
        for (const pending of error.interrupts) {
          delete this._interruptState.interrupts[pending.id]
        }
        discardInterruptedTurn(this._interruptState, toolUse.toolUseId)
      }
      throw error
    }
  }

  /** Invokes the hooks of one event of a direct tool call; a refused interrupt cancels the call. */
  private async _invokeDirectCallHooks(event: AgentStreamEvent, refused: { error?: unknown }): Promise<void> {
    // The tool's own stream events stay inside the call, so hooks do not see them either.
    if (!(event instanceof HookableEvent) || event instanceof ToolStreamUpdateEvent) {
      return
    }
    if (!(event instanceof BeforeToolCallEvent)) {
      await this._hooksRegistry.invokeCallbacks(event)
      return
    }
    refused.error = undefined
    try {
      await this._hooksRegistry.invokeCallbacks(event)
    } catch (error) {
      if (refused.error === undefined || error !== refused.error) {
        throw error
      }
    }
    // Applied here rather than by the throw alone, which a hook's error handling may swallow.
    if (refused.error !== undefined) {
      event.cancel = normalizeError(refused.error).message
    }
  }

  /**
   * Invokes hook callbacks and printer for a stream event.
   *
   * @param event - The event to process
   * @returns The event after processing
   */
  private async _invokeCallbacks(event: AgentStreamEvent): Promise<AgentStreamEvent> {
    if (event instanceof HookableEvent) {
      await this._hooksRegistry.invokeCallbacks(event)
    }
    this._printer?.processEvent(event)
    return event
  }

  /**
   * Internal implementation of the agent streaming logic.
   * Separated to centralize printer event processing in the public stream method.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional per-invocation options
   * @returns Async generator that yields AgentStreamEvent objects and returns AgentResult
   */
  private async *_stream(
    args: InvokeArgs,
    options: InvokeOptions | undefined,
    invocationContext: InvocationContextImpl,
    continuationEvent?: AfterInvocationEvent,
    inputMessages?: Message[]
  ): AsyncGenerator<AgentStreamEvent, AgentResult, undefined> {
    let currentArgs: InvokeArgs | undefined = args
    let pendingInputMessages = inputMessages
    let result: AgentResult | undefined
    const messageCountAtStart = this.messages.length

    // Checkpoint resume: consume a { checkpointResume: { checkpoint } } arg.
    // On resume we append no new input and re-derive the cycle position from the
    // checkpoint. `cycleIndex` and `resumePosition` are loop-local, so a stale
    // position never leaks from a prior invocation.
    const resumeCheckpoint = this._extractCheckpointResume(args)
    let cycleIndex = 0
    let resumePosition: CheckpointPosition | undefined
    if (resumeCheckpoint) {
      // afterTools means the cycle finished; the next afterModel checkpoint
      // belongs to the following cycle.
      cycleIndex =
        resumeCheckpoint.position === 'afterTools' ? resumeCheckpoint.cycleIndex + 1 : resumeCheckpoint.cycleIndex
      resumePosition = resumeCheckpoint.position
      currentArgs = undefined
    }

    // Resolve structured output schema from per-invocation options or constructor config
    const structuredOutputSchema = options?.structuredOutputSchema ?? this._structuredOutputSchema
    const structuredOutputTool = structuredOutputSchema ? new StructuredOutputTool(structuredOutputSchema) : undefined
    let structuredOutputChoice: ToolChoice | undefined

    // Resolve per-invocation state once. The same object is threaded through
    // every lifecycle hook event, every tool context, and is surfaced on the
    // AgentResult. Mutations by hooks/tools are visible across all recursive
    // agent loop cycles within this invocation.
    const invocationState: InvocationState = options?.invocationState ?? {}

    // Interrupt responses are already consumed in stream() before middleware
    // runs (so middleware-level interrupt() can find them). Re-extract here
    // to gate the "non-interrupt input while interrupted" check below.
    const interruptResponses = this._extractInterruptResponses(args)

    // Reject non-interrupt input while in interrupted state
    if (this._interruptState.activated && interruptResponses.length === 0) {
      throw new TypeError(INTERRUPTED_STATE_MESSAGE)
    }

    // Control-only resumes continue an existing cycle and must not append new hook input.
    if (resumeCheckpoint || interruptResponses.length > 0) {
      pendingInputMessages = undefined
    }

    // Normalize input to get the user messages for telemetry
    const traceInputMessages = pendingInputMessages ?? this._normalizeInput(args)

    // Start agent trace span
    this._meter.startNewInvocation()
    const agentModelId = this.model.modelId
    const agentSpanOptions: Parameters<Tracer['startAgentSpan']>[0] = {
      messages: traceInputMessages,
      agentName: this.name,
      agentId: this.id,
      tools: this.tools,
    }
    if (agentModelId) agentSpanOptions.modelId = agentModelId
    if (this.systemPrompt !== undefined) agentSpanOptions.systemPrompt = this.systemPrompt
    if (this.tools.length > 0) {
      agentSpanOptions.toolsConfig = Object.fromEntries(this.tools.map((tool) => [tool.name, tool.toolSpec]))
    }
    const agentSpan = this._tracer.startAgentSpan(agentSpanOptions)

    let caughtError: Error | undefined
    let turnStarted = false
    let structuredOutputRegistered = false
    let interrupted = false
    try {
      // Register structured output tool if schema provided
      if (structuredOutputTool) {
        this._toolRegistry.add(structuredOutputTool)
        structuredOutputRegistered = true
      }

      // A resume in the request that counted the interrupted turn finishes that turn (its pending tools
      // or the model call a hook interrupted) without counting it or checking limits again.
      let finishesInterruptedTurn =
        (this._interruptState.pendingToolExecution !== undefined || this._interruptState.activated) &&
        invocationContext.resumeInterruptedTurn()
      turnStarted = finishesInterruptedTurn

      // Main agent loop - continues until model stops without requesting tools
      let stepRan = false
      while (true) {
        this._throwIfCancelled()
        // A deferred cancel ends the pass once a step has run, on the paths that skip the post-batch check.
        if (this._deferredCancel && stepRan) throw new CancelledError()
        stepRan = true

        if (finishesInterruptedTurn) {
          finishesInterruptedTurn = false
        } else {
          const limitStopReason = reachedLimit(invocationContext)
          if (limitStopReason) {
            result = this._buildLimitStopResult(
              limitStopReason,
              invocationState,
              invocationContext,
              messageCountAtStart
            )
            return result
          }

          // Count this turn before it runs, so nested calls started by its tools see it already counted.
          invocationContext.recordTurn()
          turnStarted = true
        }

        // Start metrics cycle tracking
        const { cycleId, startTime: cycleStartTime } = this._meter.startCycle()

        // Create agent loop cycle span within agent span context
        const cycleSpan = this._tracer.startAgentLoopSpan({
          cycleId,
          messages: this.messages,
        })

        // Closes cycle telemetry exactly once, however the cycle exits: return,
        // continue, throw, or the consumer closing the public iterator (which
        // resumes the generator at the suspended yield and runs the finally).
        // Called before building an AgentResult so its metrics include this cycle.
        let cycleClosed = false
        const closeCycle = (error?: Error): void => {
          if (cycleClosed) {
            return
          }
          cycleClosed = true
          this._meter.endCycle(cycleStartTime)
          if (error) {
            this._tracer.endAgentLoopSpan(cycleSpan, { error })
          } else {
            this._tracer.endAgentLoopSpan(cycleSpan)
          }
        }

        try {
          // Normalize input and append user messages on first invocation only
          if (currentArgs !== undefined || pendingInputMessages !== undefined) {
            const messagesToAppend =
              pendingInputMessages ?? this._withQueuedTrackingIds(this._normalizeInput(currentArgs))
            if (continuationEvent) {
              yield* await this._appendContinuationMessages(
                messagesToAppend,
                continuationEvent,
                invocationState,
                invocationContext
              )
            } else {
              for (const message of messagesToAppend) {
                yield this._appendMessage(message, invocationState, invocationContext)
              }
            }
            currentArgs = undefined
            pendingInputMessages = undefined
            this._queuedInputTrackingIds = undefined
          }

          // Check if we're resuming from a tool interrupt
          const pendingExecution = this._interruptState.getPendingExecution()
          let assistantMessage: Message
          let completedToolResults: Map<string, ToolResultBlock> | undefined

          if (pendingExecution) {
            // Resume from stored state - skip model call.
            assistantMessage = pendingExecution.assistantMessage
            completedToolResults = pendingExecution.completedToolResults
          } else {
            const modelResult = yield* this._invokeModel(
              invocationState,
              invocationContext,
              structuredOutputChoice,
              structuredOutputChoice && structuredOutputSchema
            )

            if (modelResult.stopReason !== 'toolUse') {
              // Validate before closing the span so the cycle span records a failure.
              const textTurn = this._resolveTextTurn(
                modelResult,
                structuredOutputTool,
                structuredOutputChoice,
                invocationContext
              )

              closeCycle()

              // Schema set, no structured output yet — drop the response and force the tool next cycle.
              // Appending the plain-text turn here would leave the conversation ending on an
              // assistant message, which providers like Bedrock reject as assistant prefill.
              if (textTurn.retry) {
                structuredOutputChoice = { tool: { name: STRUCTURED_OUTPUT_TOOL_NAME } }
                logger.debug(
                  'structured output schema set but model responded with plain text; forcing tool use on next cycle'
                )
                continue
              }

              // End of turn, carrying any structured output the retry returned as text.
              yield this._appendMessage(this._withoutRefusedOutput(modelResult), invocationState, invocationContext)
              result = new AgentResult({
                invocationContext,
                stopReason: textTurn.stopReason,
                lastMessage: modelResult.message,
                traces: this._tracer.localTraces,
                ...(textTurn.structuredOutput !== undefined && { structuredOutput: textTurn.structuredOutput }),
                metrics: this._meter.metrics,
                invocationState,
              })
              return result
            }

            this._recordForcedToolUseFailure(modelResult.message, structuredOutputChoice, invocationContext)

            // Cancel before tool execution: create error results for all pending tools
            if (this.isAborted) {
              const toolUseBlocks = modelResult.message.content.filter(
                (block): block is ToolUseBlock => block.type === 'toolUseBlock'
              )
              const cancelBlocks = toolUseBlocks.map(
                (block) =>
                  new ToolResultBlock({
                    toolUseId: block.toolUseId,
                    status: 'error',
                    content: [new TextBlock('Tool execution cancelled')],
                  })
              )
              const toolResultMessage = new Message({ role: 'user', content: cancelBlocks })

              yield this._appendMessage(modelResult.message, invocationState, invocationContext)
              yield this._appendMessage(toolResultMessage, invocationState, invocationContext)

              closeCycle()

              // Always close with an assistant message so history stays reinvokable (no two user turns in a row).
              const cancelMessage =
                this.cancelResultMessage ??
                new Message({ role: 'assistant', content: [new TextBlock('Cancelled by user')] })
              yield this._appendMessage(cancelMessage, invocationState, invocationContext)

              result = new AgentResult({
                invocationContext,
                stopReason: 'cancelled',
                lastMessage: cancelMessage,
                traces: this._tracer.localTraces,
                metrics: this._meter.metrics,
                invocationState,
              })
              return result
            }

            // afterModel checkpoint: model returned tool use, tools have not run
            // yet. Skipped when resuming from an afterModel checkpoint: the
            // assistant tool-use message was not persisted (deferred append), so
            // this cycle re-invoked the model to regenerate it — now fall through
            // to run the tools. Cancel wins — the isAborted branch above returns
            // before we reach here.
            if (this._checkpointing) {
              const priorResumePosition = resumePosition
              resumePosition = undefined
              if (priorResumePosition !== 'afterModel') {
                closeCycle()
                result = new AgentResult({
                  invocationContext,
                  stopReason: 'checkpoint',
                  lastMessage: modelResult.message,
                  traces: this._tracer.localTraces,
                  metrics: this._meter.metrics,
                  invocationState,
                  checkpoint: new Checkpoint({ position: 'afterModel', cycleIndex }),
                })
                return result
              }
            }

            assistantMessage = modelResult.message
          }

          // Execute tools
          const toolsResult = yield* this.executeTools(
            assistantMessage,
            invocationState,
            invocationContext,
            completedToolResults
          )

          // Reached when the consumer breaks the stream during tool execution.
          // _streamCore's drain loop calls .return(), which runs the finally in
          // executeTools and yields its AfterToolsEvent, and the drain's next()
          // then completes the closed generator, so this yield* evaluates to
          // undefined instead of unwinding.
          if (!toolsResult) {
            continue
          }
          const toolResultMessage = toolsResult.message

          // Tools were skipped (not executed) — preserve pending state so the next resume
          // can run them.
          if (this.isAborted && toolsResult.toolsSkipped && this._interruptState.pendingToolExecution) {
            continue
          }

          // Message-added hooks may offload the JSON block needed for structured output.
          const structuredOutput = structuredOutputTool
            ? this._extractStructuredOutput(assistantMessage, toolResultMessage)
            : undefined

          /**
           * Deferred append: both messages are added AFTER tool execution completes.
           * This keeps agent.messages in a valid, reinvokable state at all times.
           * If interrupted during tool execution, messages has no dangling toolUse
           * without a matching toolResult, so the agent can be reinvoked cleanly.
           */
          yield this._appendMessage(assistantMessage, invocationState, invocationContext)
          yield this._appendMessage(toolResultMessage, invocationState, invocationContext)

          // Deactivate interrupt state after successful tool execution so the next
          // cycle starts with a clean slate (new interrupts can be raised again).
          this._interruptState.deactivate()
          this._interruptedInvocationContext = undefined

          closeCycle()

          this._recordStructuredOutputToolFailure(
            assistantMessage,
            structuredOutput,
            structuredOutputTool,
            invocationContext
          )

          // Hook requested halt with content: exit without calling the model again.
          const { afterToolsEvent } = toolsResult
          const endTurnValue = afterToolsEvent.endTurn
          if (endTurnValue === true || (endTurnValue !== false && endTurnValue.length > 0)) {
            const endTurnContent: ContentBlock[] = Array.isArray(endTurnValue)
              ? [...endTurnValue]
              : [
                  new TextBlock(
                    typeof endTurnValue === 'string' ? endTurnValue : 'Turn ended early by hook after tool execution'
                  ),
                ]
            const lastMessage = new Message({ role: 'assistant', content: endTurnContent })
            yield this._appendMessage(lastMessage, invocationState, invocationContext)

            result = new AgentResult({
              invocationContext,
              stopReason: 'endTurn',
              lastMessage,
              traces: this._tracer.localTraces,
              metrics: this._meter.metrics,
              invocationState,
            })
            return result
          }

          // Cancel observed after the batch: siblings have finished, so stop here
          // instead of calling the model again. Wins over a structured-output stop
          // so the cancel's terminal message is honored.
          if (this._deferredCancel || this.isAborted) {
            // Always close with an assistant message so history stays reinvokable (no two user turns in a row).
            const cancelMessage =
              this.cancelResultMessage ??
              new Message({ role: 'assistant', content: [new TextBlock('Cancelled by user')] })
            yield this._appendMessage(cancelMessage, invocationState, invocationContext)

            result = new AgentResult({
              invocationContext,
              stopReason: 'cancelled',
              lastMessage: cancelMessage,
              traces: this._tracer.localTraces,
              structuredOutput,
              metrics: this._meter.metrics,
              invocationState,
            })
            return result
          }

          // Structured output captured: exit
          if (structuredOutput !== undefined) {
            result = new AgentResult({
              invocationContext,
              stopReason: 'toolUse',
              lastMessage: assistantMessage,
              traces: this._tracer.localTraces,
              structuredOutput,
              metrics: this._meter.metrics,
              invocationState,
            })
            return result
          }

          // afterTools checkpoint: tools finished, next model call pending. Placed
          // after the endTurn / structured-output returns so it only fires when the
          // loop would continue.
          if (this._checkpointing) {
            result = new AgentResult({
              invocationContext,
              stopReason: 'checkpoint',
              lastMessage: assistantMessage,
              traces: this._tracer.localTraces,
              metrics: this._meter.metrics,
              invocationState,
              checkpoint: new Checkpoint({ position: 'afterTools', cycleIndex }),
            })
            return result
          }
        } catch (error) {
          closeCycle(error as Error)
          throw error
        } finally {
          closeCycle()
        }
      }
    } catch (error) {
      if (error instanceof CancelledError) {
        // Cancelled during model streaming or at the top of a cycle.
        // No partial messages have been appended (deferred append pattern).
        const cancelMessage =
          this.cancelResultMessage ?? new Message({ role: 'assistant', content: [new TextBlock('Cancelled by user')] })
        if (this._hasOpenUserTurn()) {
          yield this._appendMessage(cancelMessage, invocationState, invocationContext)
        }

        result = new AgentResult({
          invocationContext,
          stopReason: 'cancelled',
          lastMessage: cancelMessage,
          traces: this._tracer.localTraces,
          metrics: this._meter.metrics,
          invocationState,
        })
        return result
      }
      if (error instanceof InterruptError) {
        // Handles interrupts from tools/hooks that propagated up through the agent loop.
        // AgentStreamStage middleware interrupts are caught separately in _streamWithMiddleware().
        interrupted = true
        for (const interrupt of error.interrupts) {
          this._interruptState.registerInterrupt(interrupt)
        }
        // Activate before yielding so a consumer that stops at an InterruptEvent can still resume.
        this._interruptState.activate()
        this._interruptedInvocationContext = invocationContext
        // Fan out one event per interrupt. Each event exposes `interrupt.source` so
        // consumers can filter by origin (tool callback vs hook callback) without
        // subscribing to separate event types.
        for (const interrupt of error.interrupts) {
          yield new InterruptEvent({ agent: this, invocationContext, interrupt, invocationState })
        }
        result = this._createInterruptResult(invocationState, invocationContext)
        return result
      }
      caughtError = error as Error
      throw error
    } finally {
      if (!interrupted && !this._interruptState.pendingToolExecution) {
        this._interruptState.deactivate()
        this._interruptedInvocationContext = undefined
      }
      // If cancelled but the catch block was bypassed (generator terminated
      // via .return() when the consumer breaks out of for-await), close an
      // existing user turn so the agent can be reinvoked.
      if (!caughtError && !result && this.isAborted) {
        const cancelMessage =
          this.cancelResultMessage ?? new Message({ role: 'assistant', content: [new TextBlock('Cancelled by user')] })
        if (this._hasOpenUserTurn()) {
          yield this._appendMessage(cancelMessage, invocationState, invocationContext)
        }
      }

      const metrics = this._meter.metrics
      this._tracer.endAgentSpan(agentSpan, {
        ...(caughtError && { error: caughtError }),
        ...(result?.lastMessage && { response: result.lastMessage }),
        accumulatedUsage: metrics.accumulatedUsage,
        ...(metrics.latestAgentInvocation && { latestInvocationUsage: metrics.latestAgentInvocation.usage }),
        ...(result?.stopReason && { stopReason: result.stopReason }),
      })

      // Cleanup structured output tool
      if (structuredOutputRegistered) {
        this._toolRegistry.remove(STRUCTURED_OUTPUT_TOOL_NAME)
      }

      // Pending tools or an interrupted model call belong to a turn this request counted; a resume finishes it.
      if (turnStarted && (interrupted || this._interruptState.pendingToolExecution)) {
        invocationContext.recordInterruptedTurn()
      }
    }
  }

  /**
   * Decides how a turn that ended without a tool call continues. With a schema set and no structured output yet,
   * the turn is retried with the structured output tool forced, unless a limit is reached: the turn then ends with
   * that limit's stop reason, keeping the model's reply as the result's last message.
   *
   * @param modelResult - The model call that ended the turn
   * @param structuredOutputTool - The structured output tool, if a schema is set
   * @param structuredOutputChoice - The tool choice the turn was forced with, if it was the retry
   * @param invocationContext - The state of the request the turn ran in
   * @returns Whether to retry, or the stop reason and any structured output to end the turn with
   * @throws StructuredOutputError if the retry produced no valid structured output and no
   *   `structuredOutputAttempts` limit applies
   */
  private _resolveTextTurn(
    modelResult: StreamAggregatedResult,
    structuredOutputTool: StructuredOutputTool | undefined,
    structuredOutputChoice: ToolChoice | undefined,
    invocationContext: InvocationContextImpl
  ): TextTurnOutcome {
    if (!structuredOutputTool) return { retry: false, stopReason: modelResult.stopReason }
    const structuredOutput =
      structuredOutputChoice &&
      this._structuredOutputFromForcedText(modelResult.message, structuredOutputTool, invocationContext)
    if (structuredOutput !== undefined) return { retry: false, stopReason: modelResult.stopReason, structuredOutput }
    const limitStopReason = reachedLimit(invocationContext)
    return limitStopReason ? { retry: false, stopReason: limitStopReason } : { retry: true }
  }

  /**
   * Validates the text that ended the structured output retry, which may be JSON when the provider could not force
   * the tool.
   *
   * @param message - The assistant message that ended the retry without a tool call
   * @param structuredOutputTool - The structured output tool
   * @param invocationContext - The state of the request the retry ran in
   * @returns The validated structured output, or undefined if the retry failed under a `structuredOutputAttempts`
   *   limit, which then counts the failure
   * @throws StructuredOutputError if the retry produced no valid structured output and no
   *   `structuredOutputAttempts` limit applies
   */
  private _structuredOutputFromForcedText(
    message: Message,
    structuredOutputTool: StructuredOutputTool,
    invocationContext: InvocationContextImpl
  ): JSONValue | undefined {
    try {
      return structuredOutputTool.resultFromText(message)
    } catch (error) {
      if (!(error instanceof StructuredOutputError) || !invocationContext.hasLimit('structuredOutputAttempts')) {
        throw error
      }
      invocationContext.recordStructuredOutputFailure()
      logger.debug('structured output retry failed | counted toward the structured output attempt limit')
      return undefined
    }
  }

  /**
   * Counts a failed structured output attempt for a forced model response that calls only other tools. Counted when
   * the response arrives, so an interrupt or checkpoint before its tools run can't lose the count.
   *
   * @param message - The assistant message the model returned
   * @param structuredOutputChoice - The tool choice the turn was forced with, if any
   * @param invocationContext - The state of the request the turn ran in
   */
  private _recordForcedToolUseFailure(
    message: Message,
    structuredOutputChoice: ToolChoice | undefined,
    invocationContext: InvocationContextImpl
  ): void {
    if (structuredOutputChoice && structuredOutputToolUseIds(message).size === 0) {
      invocationContext.recordStructuredOutputFailure()
    }
  }

  /**
   * Counts a failed structured output attempt for a tool turn whose structured output tool calls all failed.
   *
   * @param toolUseMessage - The assistant message whose tool calls ran
   * @param structuredOutput - The structured output extracted from every result of the turn, including results
   *   completed before an interrupt, if any
   * @param structuredOutputTool - The structured output tool, if a schema is set
   * @param invocationContext - The state of the request the turn ran in
   */
  private _recordStructuredOutputToolFailure(
    toolUseMessage: Message,
    structuredOutput: unknown,
    structuredOutputTool: StructuredOutputTool | undefined,
    invocationContext: InvocationContextImpl
  ): void {
    if (!structuredOutputTool || structuredOutput !== undefined) return
    if (structuredOutputToolUseIds(toolUseMessage).size > 0) invocationContext.recordStructuredOutputFailure()
  }

  /**
   * Extracts the validated structured output result from tool execution.
   *
   * @param toolUseMessage - The assistant message containing tool use blocks
   * @param toolResultMessage - The message containing tool results
   * @returns The parsed structured output, or undefined if not found
   */
  private _extractStructuredOutput(toolUseMessage: Message, toolResultMessage: Message): unknown | undefined {
    const outputToolUseIds = structuredOutputToolUseIds(toolUseMessage)
    const toolResult = toolResultMessage.content.find(
      (block): block is ToolResultBlock =>
        block.type === 'toolResultBlock' && outputToolUseIds.has(block.toolUseId) && block.status === 'success'
    )
    if (!toolResult) return undefined

    const firstContent = toolResult.content[0]
    return firstContent?.type === 'jsonBlock' ? firstContent.json : undefined
  }

  /**
   * Creates an AgentResult for an interrupt stop.
   *
   * @param invocationState - The current invocation state
   * @param invocationContext - The state of the request the call ran in
   * @returns AgentResult with stopReason 'interrupt'
   */
  private _createInterruptResult(
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl
  ): AgentResult {
    return new AgentResult({
      invocationContext,
      stopReason: 'interrupt',
      lastMessage:
        this.messages.length > 0
          ? this.messages[this.messages.length - 1]!
          : new Message({ role: 'assistant', content: [new TextBlock('Interrupted')] }),
      traces: this._tracer.localTraces,
      metrics: this._meter.metrics,
      interrupts: this._interruptState.getUnansweredInterrupts(),
      invocationState,
    })
  }

  /**
   * Extracts interrupt response content blocks from invocation args.
   *
   * @param args - The invocation arguments
   * @returns Array of InterruptResponseContent blocks, empty if none found
   * @throws TypeError if args mix interrupt responses with other content
   */
  private _extractInterruptResponses(args: InvokeArgs): InterruptResponseContent[] {
    if (!Array.isArray(args) || args.length === 0) {
      return []
    }

    const responses: InterruptResponseContent[] = []
    let hasNonInterrupt = false

    for (const item of args) {
      if (isInterruptResponseContent(item)) {
        responses.push(item)
      } else {
        hasNonInterrupt = true
      }
    }

    if (responses.length > 0 && hasNonInterrupt) {
      throw new TypeError('Must resume from interrupt with a list of interruptResponse content blocks only')
    }

    return responses
  }

  /**
   * Consumes a `{ checkpointResume: { checkpoint } }` invocation argument,
   * returning the reconstructed {@link Checkpoint} or `undefined` when the args
   * are not a checkpoint-resume payload.
   *
   * @throws CheckpointError if a checkpointResume block is passed but the agent
   *   was created with `checkpointing: false`, if the block is missing its
   *   `checkpoint` key, or if the checkpoint schema version is incompatible.
   */
  private _extractCheckpointResume(args: InvokeArgs): Checkpoint | undefined {
    if (typeof args !== 'object' || args === null || Array.isArray(args) || !('checkpointResume' in args)) {
      return undefined
    }

    if (!this._checkpointing) {
      throw new CheckpointError(
        'Received a checkpointResume block but the agent was created with checkpointing: false. ' +
          'Pass checkpointing: true when constructing the Agent.'
      )
    }

    const payload = (args as CheckpointResumeContent).checkpointResume
    if (typeof payload !== 'object' || payload === null || !('checkpoint' in payload)) {
      throw new CheckpointError('The checkpointResume block is missing its required "checkpoint" key.')
    }

    return Checkpoint.fromJSON(payload.checkpoint)
  }

  /**
   * Normalizes agent invocation input into an array of messages to append.
   *
   * @param args - Optional arguments for invoking the model
   * @returns Array of messages to append to the conversation
   */
  private _normalizeInput(args?: InvokeArgs): Message[] {
    const messages = this._messagesFromInput(args)
    for (const message of messages) {
      if (message.role === 'user' && message.content.every(isBlankTextBlock)) {
        throw new TypeError('Input prompt is blank. Provide non-blank text or at least one non-text content block.')
      }
    }
    for (const message of messages) {
      if (message.role === 'user' && message.content.some((block) => block.type === 'toolUseBlock')) {
        throw new TypeError("User messages cannot contain 'toolUse' content blocks.")
      }
    }
    return messages
  }

  private _messagesFromInput(args?: InvokeArgs): Message[] {
    if (args !== undefined) {
      if (typeof args === 'string') {
        // String input: wrap in TextBlock and create user Message
        return [
          new Message({
            role: 'user',
            content: [new TextBlock(args)],
          }),
        ]
      } else if (Array.isArray(args) && args.length > 0) {
        const firstElement = args[0]!

        // Check if it's interrupt responses - skip creating messages for these
        if (isInterruptResponseContent(firstElement)) {
          // Pure interrupt responses: no messages to add
          return []
        }

        // Check if it's Message[] or MessageData[]
        if ('role' in firstElement && typeof firstElement.role === 'string') {
          // Check if it's a Message instance or MessageData
          if (firstElement instanceof Message) {
            // Message[] input: return all messages
            return args as Message[]
          } else {
            // MessageData[] input: convert to Message[]
            return (args as MessageData[]).map((data) => Message.fromMessageData(data))
          }
        } else {
          // It's ContentBlock[] or ContentBlockData[]
          // Check if it's ContentBlock instances or ContentBlockData
          let contentBlocks: ContentBlock[]
          if ('type' in firstElement && typeof firstElement.type === 'string') {
            // ContentBlock[] input: use as-is
            contentBlocks = args as ContentBlock[]
          } else {
            // ContentBlockData[] input: convert using helper function
            contentBlocks = (args as ContentBlockData[]).map(contentBlockFromData)
          }

          return [
            new Message({
              role: 'user',
              content: contentBlocks,
            }),
          ]
        }
      }
    }
    // undefined or empty array: no messages to append
    return []
  }

  /**
   * Invokes the model provider and streams all events.
   *
   * @param args - Optional arguments for invoking the model
   * @param toolChoice - Optional tool choice to force specific tool usage
   * @param structuredOutputSchema - Schema the call must produce, passed on the structured output retry
   * @returns Object containing the assistant message, stop reason, and optional redaction message
   */
  private async *_invokeModel(
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl,
    toolChoice?: ToolChoice,
    structuredOutputSchema?: z.ZodSchema
  ): AsyncGenerator<AgentStreamEvent, StreamAggregatedResult, undefined> {
    let attemptCount = 1
    while (true) {
      // An abort during retry backoff must stop before another model attempt begins.
      this._throwIfCancelled()
      const selectedModel = this._modelForAttempt(invocationState)
      let projectedInputTokens: number | undefined
      try {
        // Context management continues to size against the agent's default model.
        projectedInputTokens = await this._estimateInputTokens()
      } catch (error) {
        logger.debug(`error=<${error}> | token estimation failed, proceeding without estimate`)
      }

      const beforeModelCallEvent = new BeforeModelCallEvent({
        invocationContext,
        agent: this,
        model: selectedModel,
        invocationState,
        ...(projectedInputTokens !== undefined && { projectedInputTokens }),
      })
      let modelContinuation: readonly Message[] | undefined
      try {
        yield beforeModelCallEvent
        modelContinuation = await continuations.prepare(beforeModelCallEvent, (continuationArgs) =>
          this._normalizeInput(continuationArgs)
        )
      } finally {
        if (modelContinuation === undefined) {
          await continuations.abandon(
            beforeModelCallEvent,
            new Error('Agent stream closed before continuation input was incorporated into agent history')
          )
        }
      }

      if (beforeModelCallEvent.cancel) {
        await continuations.abandon(beforeModelCallEvent, new Error('Continuation abandoned by BeforeModelCallEvent'))
        const cancelText =
          typeof beforeModelCallEvent.cancel === 'string' ? beforeModelCallEvent.cancel : 'model call denied by hook'
        const message = new Message({ role: 'assistant', content: [new TextBlock(cancelText)] })
        const stopData: ModelStopData = { message, stopReason: 'endTurn' }
        const afterModelCallEvent = new AfterModelCallEvent({
          invocationContext,
          agent: this,
          model: selectedModel,
          attemptCount,
          stopData,
          invocationState,
        })
        yield afterModelCallEvent

        if (afterModelCallEvent.retry) {
          attemptCount = this._nextAttemptCount(selectedModel, invocationState, attemptCount)
          continue
        }

        return { message, stopReason: 'endTurn' }
      }

      yield* await this._appendContinuationMessages(
        modelContinuation ?? [],
        beforeModelCallEvent,
        invocationState,
        invocationContext
      )

      if (modelContinuation !== undefined) {
        try {
          projectedInputTokens = await this._estimateInputTokens()
        } catch (error) {
          projectedInputTokens = undefined
          logger.debug(
            `error=<${error}> | token estimation failed after continuation input, proceeding without estimate`
          )
        }
      }

      const invokedModelRef: InvokedModelRef = {}
      try {
        const result = yield* this._invokeModelWithMiddleware(
          invocationState,
          invocationContext,
          selectedModel,
          invokedModelRef,
          toolChoice,
          projectedInputTokens,
          structuredOutputSchema
        )
        const routedModel = this._modelRouter?.getRoutedModel(this, invocationState) ?? selectedModel
        const model = invokedModelRef.model ?? selectedModel

        this._meter.updateCycle(result.metadata)
        invokedModelRef.finished = undefined

        yield new ModelMessageEvent({
          invocationContext,
          agent: this,
          message: result.message,
          stopReason: result.stopReason,
          invocationState,
        })

        if (result.redaction?.userMessage) {
          await this._redactLastUserMessage(result.redaction.userMessage)
        }

        const stopData: ModelStopData = {
          message: result.message,
          stopReason: result.stopReason,
          ...(result.redaction && { redaction: result.redaction }),
        }

        const afterModelCallEvent = new AfterModelCallEvent({
          invocationContext,
          agent: this,
          model,
          attemptCount,
          stopData,
          invocationState,
        })
        yield afterModelCallEvent

        if (afterModelCallEvent.retry) {
          attemptCount = this._nextAttemptCount(routedModel, invocationState, attemptCount)
          continue
        }

        return result
      } catch (error) {
        // A call that finished before something above the terminal threw is metered here.
        this._meter.updateCycle(invokedModelRef.finished)
        const routedModel = this._modelRouter?.getRoutedModel(this, invocationState) ?? selectedModel
        // A failure before the terminal ran (e.g. in input middleware) is attributed to the routed model.
        const failedModel = invokedModelRef.model ?? routedModel
        const modelError = normalizeError(error)
        const errorEvent = new AfterModelCallEvent({
          invocationContext,
          agent: this,
          model: failedModel,
          attemptCount,
          error: modelError,
          invocationState,
        })
        yield errorEvent

        // Preserve the Before/After event pair, but never retry cancellation.
        if (error instanceof CancelledError) {
          throw error
        }

        if (errorEvent.retry) {
          attemptCount = this._nextAttemptCount(routedModel, invocationState, attemptCount)
          continue
        }

        yield* this._recoverMaxTokensMessage(error, invocationState, invocationContext)
        throw error
      }
    }
  }

  private _modelForAttempt(invocationState: InvocationState): Model {
    return this._modelRouter?.getRoutedModel(this, invocationState) ?? this.model
  }

  private _nextAttemptCount(model: Model, invocationState: InvocationState, attemptCount: number): number {
    const nextModel = this._modelRouter?.getRoutedModel(this, invocationState)
    return nextModel !== undefined && nextModel !== model ? 1 : attemptCount + 1
  }

  /**
   * Invokes the model through the InvokeModelStage middleware chain.
   * Builds an InvokeModelContext from current agent state and composes the
   * middleware chain with a terminal function that calls _streamFromModel
   * using context fields directly (not re-derived from the agent).
   *
   * @param invocationState - Per-invocation state shared across hooks and tools
   * @param selectedModel - Model the chain starts with; middleware may replace it
   * @param invokedModelRef - Slot filled with the model the terminal actually invoked and its finished call's metadata
   * @param toolChoice - Optional tool choice to force specific tool usage
   * @param projectedInputTokens - Estimated input token count for this call
   * @param structuredOutputSchema - Schema the call must produce, passed on the structured output retry
   * @returns StreamAggregatedResult from the model (or middleware short-circuit)
   */
  private async *_invokeModelWithMiddleware(
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl,
    selectedModel: Model,
    invokedModelRef: InvokedModelRef,
    toolChoice?: ToolChoice,
    projectedInputTokens?: number,
    structuredOutputSchema?: z.ZodSchema
  ): AsyncGenerator<AgentStreamEvent, StreamAggregatedResult, undefined> {
    const context: InvokeModelContext = {
      agent: this,
      model: selectedModel,
      messages: this.messages.map((msg) => msg.clone()),
      ...(this.systemPrompt !== undefined && { systemPrompt: cloneSystemPrompt(this.systemPrompt) }),
      toolSpecs: deepCopy(this._toolRegistry.toolSpecs()) as unknown as ToolSpec[],
      ...(toolChoice !== undefined && { toolChoice: deepCopy(toolChoice) as unknown as ToolChoice }),
      invocationState,
      ...(projectedInputTokens !== undefined && { projectedInputTokens }),
      ...(structuredOutputSchema !== undefined && { structuredOutputSchema }),
      invocationContext,
    }

    // Snapshot model state before middleware runs so concurrent mutations don't leak in.
    // The writeback happens after the entire middleware chain completes, so middleware
    // cannot affect modelState at any point (before or after next()).
    const modelStateSnapshot = this.modelState.getAll()
    let tempModelState: StateStore | undefined

    // async function* doesn't bind lexical `this`; capture for the terminal callback.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    const middlewareResult = yield* this._middlewareRegistry.invoke(
      InvokeModelStage,
      context,
      async function* (ctx: InvokeModelContext): AsyncGenerator<AgentStreamEvent, InvokeModelResult, undefined> {
        invokedModelRef.model = ctx.model
        const modelId = ctx.model.modelId
        const modelSpan = self._tracer.startModelInvokeSpan({
          messages: ctx.messages as Message[],
          ...(modelId && { modelId }),
          ...(ctx.systemPrompt !== undefined && { systemPrompt: ctx.systemPrompt }),
        })

        let gen: AsyncGenerator<AgentStreamEvent, StreamAggregatedResult, undefined> | undefined
        let modelSpanEnded = false
        try {
          // Wrap the snapshot into a StateStore for the model provider, which expects
          // get/set methods.
          tempModelState = new StateStore(modelStateSnapshot)
          const streamOptions: StreamOptions = {
            cancelSignal: self._abortSignal,
            toolSpecs: ctx.toolSpecs as ToolSpec[],
            modelState: tempModelState,
            ...(ctx.systemPrompt !== undefined && { systemPrompt: ctx.systemPrompt }),
            ...(ctx.toolChoice && { toolChoice: ctx.toolChoice }),
            // Omitted when zero, so an ordinary call's options are unchanged.
            ...(ctx.dynamicTrailingBlocks ? { dynamicTrailingBlocks: ctx.dynamicTrailingBlocks } : {}),
            ...(self.agentMetadata && { agentMetadata: self.agentMetadata }),
            ...(ctx.structuredOutputSchema && { structuredOutputSchema: ctx.structuredOutputSchema }),
            ...(ctx.deferredTools?.size ? { deferredTools: ctx.deferredTools } : {}),
          }
          const modelGen = self._streamFromModel(
            ctx.model,
            ctx.messages as Message[],
            streamOptions,
            ctx.invocationState,
            invocationContext
          )
          gen = modelGen
          let iterResult = await self._tracer.withSpanContext(modelSpan, () => modelGen.next())
          while (!iterResult.done) {
            yield iterResult.value
            iterResult = await self._tracer.withSpanContext(modelSpan, () => modelGen.next())
          }

          invokedModelRef.finished = iterResult.value.metadata
          const usage = iterResult.value.metadata?.usage
          const metrics = iterResult.value.metadata?.metrics
          self._tracer.endModelInvokeSpan(modelSpan, {
            output: iterResult.value.message,
            stopReason: iterResult.value.stopReason,
            ...(usage && { usage }),
            ...(metrics && { metrics }),
          })
          modelSpanEnded = true

          return { result: iterResult.value }
        } catch (error) {
          self._tracer.endModelInvokeSpan(modelSpan, { error: normalizeError(error) })
          modelSpanEnded = true
          throw error
        } finally {
          // A consumer break arrives as .return() mid-yield; without closing the model
          // generator here its HTTP stream keeps running to completion.
          await Promise.allSettled([gen?.return(undefined as never)])
          // A consumer break closes this generator via .return(): finally runs but catch does not,
          // so neither end call above fires and the span would stay open.
          if (!modelSpanEnded) {
            self._tracer.endModelInvokeSpan(modelSpan)
          }
        }
      }
    )

    // Sync model state after the entire middleware chain has completed, so no
    // middleware mutation to agent.modelState (before or after next()) takes effect.
    // Intentionally skipped on error — partial provider writes should not persist.
    if (tempModelState) {
      loadStateSerializable(this.modelState, serializeStateSerializable(tempModelState))
    }

    return middlewareResult.result
  }

  /**
   * Streams events from the model and dispatches appropriate events for each.
   *
   * The model's `streamAggregated()` yields two kinds of output:
   * - **ModelStreamEvent**: Transient streaming deltas (partial data while generating).
   *   Wrapped in {@link ModelStreamUpdateEvent} before yielding.
   * - **ContentBlock**: Fully assembled results (after all deltas accumulate).
   *   Wrapped in {@link ContentBlockEvent} before yielding.
   *
   * These are separate event classes because they represent different granularities
   * (partial deltas vs finished blocks). Both are yielded in the stream and hookable.
   *
   * @param model - Model selected for this call
   * @param messages - Messages to send to the model
   * @param streamOptions - Options for streaming
   * @returns StreamAggregatedResult containing message, stop reason, and optional redaction message
   */
  private async *_streamFromModel(
    model: Model,
    messages: Message[],
    streamOptions: StreamOptions,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl
  ): AsyncGenerator<AgentStreamEvent, StreamAggregatedResult, undefined> {
    messages = fillEmptyAssistantMessages(normalizeToolUseNames(messages))
    const proxy = new ModelProxy(model, this)
    const streamGenerator = proxy.streamAggregated(messages, streamOptions, invocationContext)
    let streamedMetadata: ModelMetadataEvent | undefined
    try {
      let result = await streamGenerator.next()

      while (!result.done) {
        const event = result.value
        // Captured before the cancel check: the proxy counts this usage once the cancel error is thrown into it below.
        if (isModelStreamEvent(event) && event.type === 'modelMetadataEvent') {
          streamedMetadata = event
        }

        this._throwIfCancelled()

        if (isModelStreamEvent(event)) {
          // ModelStreamEvent: wrap in ModelStreamUpdateEvent
          yield new ModelStreamUpdateEvent({ agent: this, invocationContext, event, invocationState })
        } else {
          // ContentBlock: wrap in ContentBlockEvent
          yield new ContentBlockEvent({ agent: this, invocationContext, contentBlock: event, invocationState })
        }
        result = await streamGenerator.next()
      }

      // result.done is true, result.value contains the return value
      return result.value
    } catch (error) {
      // An error thrown here at a `yield` (a cancellation or a hook's) reaches the proxy, which counts the usage
      // already reported and closes the model stream; a proxy that threw is already done, so this just rejects.
      await streamGenerator.throw(error).catch(() => {})
      // The provider already spent the usage a failed call reported; the agent loop sees no result to meter.
      this._meter.updateCycle(streamedMetadata)
      // Provider transports typically surface cancellation as AbortError.
      // Preserve the Agent cancellation contract when the shared signal fired.
      this._throwIfCancelled()
      throw error
    } finally {
      // A consumer break arrives as .return() mid-yield; without closing the model
      // generator here its HTTP stream keeps running to completion.
      await Promise.allSettled([streamGenerator.return(undefined as never)])
    }
  }

  /**
   * Emits `BeforeToolsEvent`, handles the pre-launch cancel paths, then
   * delegates per-tool execution to the configured executor.
   * Always pairs `BeforeToolsEvent` with a terminal `AfterToolsEvent`, even on
   * the invariant-violation throw path.
   *
   * @param assistantMessage - The assistant message containing tool use blocks
   * @returns Tool-result message and the dispatched AfterToolsEvent
   */
  private async *executeTools(
    assistantMessage: Message,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl,
    completedToolResults?: Map<string, ToolResultBlock>
  ): AsyncGenerator<AgentStreamEvent, ToolsExecutionResult, undefined> {
    const beforeToolsEvent = new BeforeToolsEvent({
      agent: this,
      invocationContext,
      message: assistantMessage,
      invocationState,
    })
    try {
      yield beforeToolsEvent
    } catch (error) {
      // Store pending state before re-throwing so the agent can resume from this point.
      // The error must still propagate to _stream which handles the interrupt stop.
      if (error instanceof InterruptError) {
        this._interruptState.setPendingToolExecution({
          assistantMessageData: assistantMessage.toJSON(),
          completedToolResults: {},
        })
      }
      throw error
    }

    const toolUseBlocks = assistantMessage.content.filter(
      (block): block is ToolUseBlock => block.type === 'toolUseBlock'
    )
    const toolResultBlocks: ToolResultBlock[] = []
    let toolResultMessage: Message
    let afterToolsEvent: AfterToolsEvent
    let toolsSkipped = false

    try {
      if (toolUseBlocks.length === 0) {
        throw new Error('Model indicated toolUse but no tool use blocks found in message')
      }

      // Pre-launch cancellation is executor-independent.
      const cancelMessage = beforeToolsEvent.cancel
        ? typeof beforeToolsEvent.cancel === 'string'
          ? beforeToolsEvent.cancel
          : 'Tool cancelled by hook'
        : this.isAborted
          ? 'Tool execution cancelled'
          : undefined

      if (cancelMessage) {
        toolsSkipped = true
        toolResultBlocks.push(...this._cancelAllAsResults(toolUseBlocks, cancelMessage))
        for (const result of toolResultBlocks) {
          yield new ToolResultEvent({ agent: this, invocationContext, result, invocationState })
        }
      } else {
        yield* this._toolExecutor.execute(
          {
            agent: this,
            middlewareRegistry: this._middlewareRegistry,
            tracer: this._tracer,
            meter: this._meter,
            cancelSignal: this._abortSignal,
            invocationContext,
            ...(this._backgroundTasks && {
              backgroundTasks: this._backgroundTasks,
              backgroundTaskPassId: assistantMessage.trackingId,
            }),
          },
          {
            toolUseBlocks,
            toolResultBlocks,
            invocationState,
            assistantMessage,
            ...(completedToolResults && { completedToolResults }),
          }
        )
      }
    } finally {
      toolResultMessage = new Message({ role: 'user', content: toolResultBlocks })
      afterToolsEvent = new AfterToolsEvent({
        agent: this,
        invocationContext,
        message: toolResultMessage,
        invocationState,
      })
      yield afterToolsEvent
    }

    return { message: toolResultMessage, afterToolsEvent, toolsSkipped }
  }

  /**
   * Produces one error ToolResultBlock per tool use block, each carrying
   * `message` as its error text. Shared by pre-launch cancel paths.
   */
  private _cancelAllAsResults(toolUseBlocks: ToolUseBlock[], message: string): ToolResultBlock[] {
    return toolUseBlocks.map(
      (block) =>
        new ToolResultBlock({
          toolUseId: block.toolUseId,
          status: 'error',
          content: [new TextBlock(message)],
        })
    )
  }

  // A refused response must not be replayed: the partial output re-triggers the classifier on
  // every later turn. Keep a placeholder so the history still alternates user and assistant.
  private _withoutRefusedOutput(modelResult: { message: Message; stopReason: StopReason }): Message {
    if (!REFUSAL_STOP_REASONS.has(modelResult.stopReason)) return modelResult.message
    return new Message({
      role: 'assistant',
      content: [new TextBlock(refusedOutputPlaceholder(modelResult.stopReason))],
      trackingId: modelResult.message.trackingId,
    })
  }

  /**
   * Redacts the last user message in the conversation history and the context-manager archive.
   * Called when guardrails block user input and redaction is enabled.
   *
   * Follows the redaction strategy:
   * - If the message contains at least one toolResult block, all toolResult blocks
   *   are kept with redacted content, and all other blocks are discarded.
   * - Otherwise, the entire content is replaced with a single text block containing
   *   the redaction message.
   *
   * @param redactMessage - The redaction message to replace the content with
   */
  private async _redactLastUserMessage(redactMessage: string): Promise<void> {
    // Session managers and hooks may append non-user messages after the user turn.
    let lastUserIndex = this.messages.length - 1
    while (lastUserIndex >= 0 && this.messages[lastUserIndex]!.role !== 'user') {
      lastUserIndex--
    }
    if (lastUserIndex < 0) {
      logger.warn('received input redaction but no user message found | redaction skipped')
      return
    }
    const lastUserMessage = this.messages[lastUserIndex]!
    const archive = this.contextManager?._archiveFor(this)
    const ownerIds = archive?.ownerIdsOf(lastUserMessage) ?? []

    // Collect only tool result blocks with redacted content
    const redactedContent: ContentBlock[] = []
    for (const block of lastUserMessage.content) {
      if (block.type === 'toolResultBlock') {
        // Preserve tool result block structure, only redact its content
        redactedContent.push(
          new ToolResultBlock({
            toolUseId: block.toolUseId,
            status: block.status,
            content: [new TextBlock(redactMessage)],
          })
        )
      }
    }

    // If no tool result blocks were found, replace entire content with redaction message
    if (redactedContent.length === 0) {
      redactedContent.push(new TextBlock(redactMessage))
    }

    const redactedMessage = new Message({
      role: 'user',
      content: redactedContent,
      // Redaction rewrites content but it's the same logical message, so keep its tracking id.
      trackingId: lastUserMessage.trackingId,
    })
    this.messages[lastUserIndex] = redactedMessage
    await archive?.redactMessage(redactedMessage, ownerIds)
  }

  /**
   * Estimate the input token count for the next model call.
   *
   * Uses the token counting strategy: reads the total prompt the model processed (including cached
   * tokens) plus outputTokens from the last assistant message's metadata as a known baseline, then
   * estimates only new messages added after it. Falls back to full estimation when no metadata is
   * available (cold start or first call).
   *
   * @returns Estimated input token count
   */
  private async _estimateInputTokens(): Promise<number> {
    // Find the last assistant message with usage metadata
    let lastAssistantIdx = -1
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i]!.role === 'assistant' && this.messages[i]!.metadata?.usage) {
        lastAssistantIdx = i
        break
      }
    }

    let estimate: number
    if (lastAssistantIdx >= 0) {
      const usage = this.messages[lastAssistantIdx]!.metadata!.usage!
      const knownBaseline = totalPromptTokens(usage) + usage.outputTokens
      const newMessages = this.messages.slice(lastAssistantIdx + 1)
      if (newMessages.length === 0) {
        estimate = knownBaseline
      } else {
        // System prompt and tool spec tokens are already included in the baseline from the prior model call
        estimate = knownBaseline + (await new ModelProxy(this.model).countTokens(newMessages))
      }
    } else {
      estimate = await countRequestTokens(this, this.messages)
    }

    return estimate
  }

  /**
   * Appends a message to the conversation history and fires MessageAddedEvent hooks.
   *
   * Used by {@link ToolCaller} (via the helper passed to `ToolCaller.create`) for
   * direct tool calls that cannot yield events into the agent stream. This stays
   * private — callers outside the agent should never directly mutate messages.
   */
  private async _appendMessageAndFireHooks(message: Message, invocationState: InvocationState = {}): Promise<void> {
    this.messages.push(message)
    await this._hooksRegistry.invokeCallbacks(new MessageAddedEvent({ agent: this, message, invocationState }))
  }

  /**
   * Keeps a truncated response in history so the agent can be invoked again to continue.
   * Its tool uses cannot be trusted, so each is replaced with explanatory text rather than
   * leaving an unmatched tool use in history. An empty partial message is not appended.
   */
  private *_recoverMaxTokensMessage(
    error: unknown,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl
  ): Generator<MessageAddedEvent> {
    if (!(error instanceof MaxTokensError) || error.partialMessage.content.length === 0) return
    logger.info('handling maxTokens stop reason - replacing all tool uses with error messages')
    const { partialMessage } = error
    const recovered = new Message({
      role: partialMessage.role,
      content: partialMessage.content.map(replaceTruncatedToolUse),
      trackingId: partialMessage.trackingId,
      ...(partialMessage.metadata !== undefined && { metadata: partialMessage.metadata }),
    })
    yield this._appendMessage(recovered, invocationState, invocationContext)
  }

  /**
   * Appends a message to the conversation history and returns the event for yielding.
   *
   * @param message - The message to append
   * @returns MessageAddedEvent to be yielded
   */
  private _appendMessage(
    message: Message,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl
  ): MessageAddedEvent {
    this.messages.push(message)
    return new MessageAddedEvent({ agent: this, invocationContext, message, invocationState })
  }

  private async _appendContinuationMessages(
    messages: readonly Message[],
    continuationEvent: AfterInvocationEvent | BeforeModelCallEvent,
    invocationState: InvocationState,
    invocationContext: InvocationContextImpl
  ): Promise<MessageAddedEvent[]> {
    const events: MessageAddedEvent[] = []
    for (const message of messages) {
      const lastMessage = this.messages.at(-1)
      if (lastMessage?.role !== message.role) {
        events.push(this._appendMessage(message, invocationState, invocationContext))
        continue
      }

      const appendedMessage = new Message({
        role: message.role,
        content: [...lastMessage.content, ...message.content],
        trackingId: lastMessage.trackingId,
        ...(lastMessage.metadata !== undefined && { metadata: lastMessage.metadata }),
      })
      this.messages[this.messages.length - 1] = appendedMessage

      const messageEvent = new MessageAddedEvent({
        agent: this,
        invocationContext,
        message: appendedMessage,
        invocationState,
      })
      if (events.at(-1)?.message === lastMessage) {
        events[events.length - 1] = messageEvent
      } else {
        events.push(messageEvent)
      }
    }
    await continuations.markAppended(continuationEvent)
    return events
  }

  private _hasOpenUserTurn(): boolean {
    const lastMessage = this.messages[this.messages.length - 1]
    return lastMessage?.role === 'user'
  }
}

/**
 * Most providers reject a user turn with no content, and once it is in history every later call fails too.
 */
function isBlankTextBlock(block: ContentBlock): boolean {
  return block.type === 'textBlock' && block.text.trim() === ''
}

const INVALID_TOOL_NAME_PLACEHOLDER = 'INVALID_TOOL_NAME'
const INTERRUPTED_STATE_MESSAGE =
  'Agent is in an interrupted state. Resume by invoking with interruptResponse content blocks.'
const BLANK_TEXT_PLACEHOLDER = '[blank text]'

/**
 * Returns the IDs of a message's structured output tool calls.
 *
 * @param message - The assistant message to scan
 * @returns The tool use IDs of every structured output tool call in the message
 */
function structuredOutputToolUseIds(message: Message): Set<string> {
  return new Set(
    message.content
      .filter(
        (block): block is ToolUseBlock => block.type === 'toolUseBlock' && block.name === STRUCTURED_OUTPUT_TOOL_NAME
      )
      .map((block) => block.toolUseId)
  )
}

/**
 * Replaces invalid tool-use names on assistant messages with `INVALID_TOOL_NAME`
 * so providers that reject malformed names don't fail the whole request.
 * Returns the input unchanged (same reference) when nothing needs replacing.
 */
function normalizeToolUseNames(messages: Message[]): Message[] {
  let replaced = false
  const next = messages.map((message) => {
    if (!message || message.role !== 'assistant') return message

    let messageReplaced = false
    const content = message.content.map((block) => {
      if (block.type !== 'toolUseBlock') return block
      if (isValidToolName(block.name)) return block
      messageReplaced = true
      logger.debug(`tool_name=<${block.name}> | replacing invalid tool name with ${INVALID_TOOL_NAME_PLACEHOLDER}`)
      return new ToolUseBlock({
        name: INVALID_TOOL_NAME_PLACEHOLDER,
        toolUseId: block.toolUseId,
        input: block.input,
        ...(block.reasoningSignature !== undefined && { reasoningSignature: block.reasoningSignature }),
      })
    })

    if (!messageReplaced) return message
    replaced = true
    return new Message({
      role: message.role,
      content,
      ...(message.metadata !== undefined && { metadata: message.metadata }),
    })
  })

  return replaced ? next : messages
}

/**
 * Gives empty assistant messages a `[blank text]` block. Providers drop messages with no content
 * when formatting a request, which would otherwise send two user turns in a row.
 * Returns the input unchanged (same reference) when no message is empty.
 */
function fillEmptyAssistantMessages(messages: Message[]): Message[] {
  if (!messages.some(isEmptyAssistantMessage)) return messages
  logger.debug('replacing empty assistant message content with blank text placeholder')
  return messages.map((message) =>
    isEmptyAssistantMessage(message)
      ? new Message({
          role: message.role,
          content: [new TextBlock(BLANK_TEXT_PLACEHOLDER)],
          ...(message.metadata !== undefined && { metadata: message.metadata }),
        })
      : message
  )
}

function isEmptyAssistantMessage(message: Message | undefined): boolean {
  return message?.role === 'assistant' && message.content.length === 0
}

/**
 * Recursively flattens nested arrays of tools into a single flat array.
 * @param tools - Tools or nested arrays of tools
 * @returns Flat array of tools and MCP clients
 */
function flattenTools(toolList: ToolList): { tools: Tool[]; mcpClients: McpClient[] } {
  const tools: Tool[] = []
  const mcpClients: McpClient[] = []

  for (const item of toolList) {
    if (Array.isArray(item)) {
      const { tools: nestedTools, mcpClients: nestedMcpClients } = flattenTools(item)
      tools.push(...nestedTools)
      mcpClients.push(...nestedMcpClients)
    } else if (item instanceof Agent) {
      tools.push(item.asTool())
    } else if (item instanceof McpClient) {
      mcpClients.push(item)
    } else {
      tools.push(item)
    }
  }

  return { tools, mcpClients }
}
