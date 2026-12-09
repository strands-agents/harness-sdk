import { normalizeError } from '../../errors.js'
import { AfterToolCallEvent, BeforeToolCallEvent, ToolStreamUpdateEvent } from '../../hooks/events.js'
import { InterruptError, interruptFromAgent } from '../../interrupt.js'
import { logger } from '../../logging/logger.js'
import { createMiddlewareInterrupt } from '../../middleware/interrupt.js'
import { ExecuteToolStage } from '../../middleware/index.js'
import { deepCopy } from '../../types/json.js'
import { TextBlock, ToolResultBlock, ToolUseBlock } from '../../types/messages.js'

import type { Agent } from '../../agent/agent.js'
import type { InvocationContext } from '../../agent/invocation-context.js'
import type { BackgroundTasks } from '../../background-tasks/background-tasks.js'
import type { ToolUseData } from '../../hooks/events.js'
import type { ExecuteToolContext, ExecuteToolResult, MiddlewareRegistry } from '../../middleware/index.js'
import type { Meter } from '../../telemetry/meter.js'
import type { Tracer } from '../../telemetry/tracer.js'
import type { AgentStreamEvent, InvocationState } from '../../types/agent.js'
import type { InterruptParams } from '../../types/interrupt.js'
import type { JSONValue } from '../../types/json.js'
import type { Message, ToolResultBlockData } from '../../types/messages.js'
import type { Tool, ToolContext, ToolStreamEvent } from '../tool.js'

/**
 * Dependencies supplied for one tool-executor invocation.
 *
 * @internal
 */
export interface ToolExecutorOptions {
  /** Agent whose tools are being executed. */
  readonly agent: Agent
  /** Registry containing middleware for the agent. */
  readonly middlewareRegistry: MiddlewareRegistry
  /** Tracer used to record tool calls. */
  readonly tracer: Tracer
  /** Meter used to record tool-call metrics. */
  readonly meter: Meter
  /** Cancellation signal scoped to this executor invocation. */
  readonly cancelSignal: AbortSignal
  /** The request, set on each {@link ToolContext} so nested and auxiliary calls a tool makes join it. */
  readonly invocationContext?: InvocationContext | undefined
  /** Answers an interrupt a `BeforeToolCallEvent` hook raises, instead of pausing the agent. */
  readonly hookInterrupt?: ToolContext['interrupt']
  readonly toolInterrupt?: ToolContext['interrupt']
  readonly middlewareInterrupt?: ExecuteToolContext['interrupt']
  readonly toolGuard?: (tool: Tool | undefined) => void
  readonly backgroundTasks?: BackgroundTasks
  readonly backgroundTaskPassId?: string
}

/**
 * Input for executing the tool calls from one model turn.
 *
 * @internal
 */
export interface ToolExecutionInput {
  /** Tool calls to execute. */
  readonly toolUseBlocks: readonly ToolUseBlock[]
  /** Accumulates completed tool results and may remain partial when execution exits early. */
  readonly toolResultBlocks: ToolResultBlock[]
  /** State shared across the current agent invocation. */
  readonly invocationState: InvocationState
  /** Assistant message that requested the tool calls. */
  readonly assistantMessage: Message
  /** Results restored when resuming interrupted execution. */
  readonly completedToolResults?: ReadonlyMap<string, ToolResultBlock>
}

/**
 * Shared pipeline for executing tool calls.
 *
 * @internal
 */
export abstract class ToolExecutor {
  /**
   * Executes the tool calls from one model turn.
   *
   * @param options - Agent dependencies used to execute tools
   * @param input - Tool calls and invocation state
   * @returns Stream of tool lifecycle events
   * @internal
   */
  abstract execute(
    options: ToolExecutorOptions,
    input: ToolExecutionInput
  ): AsyncGenerator<AgentStreamEvent, void, undefined>

  async executeBackground(
    options: ToolExecutorOptions,
    toolUse: ToolUseData,
    tool: Tool,
    invocationState: InvocationState,
    onEvent: (event: AgentStreamEvent) => Promise<unknown>
  ): Promise<ToolResultBlock> {
    while (true) {
      const generator = this._executeToolAttempt(options, tool, toolUse, invocationState)
      try {
        let next = await generator.next()
        while (!next.done) {
          await onEvent(next.value)
          next = await generator.next()
        }
        if (!this._shouldRetry(next.value, options.cancelSignal)) {
          return this._normalizeToolResultId(next.value.result, toolUse.toolUseId)
        }
      } finally {
        await generator.return(undefined as never)
      }
    }
  }

  /**
   * Executes one tool call outside a model turn, with the hooks, middleware and retry of a model-issued call.
   *
   * @param options - Agent dependencies used to execute the tool
   * @param toolUse - Tool call to execute
   * @param invocationState - State the call runs with
   * @param onEvent - Receives each lifecycle event before execution continues
   * @returns The tool result
   * @throws The error `onEvent` or tool middleware throws, and any `InterruptError` the tool raises
   * @internal
   */
  async executeDirect(
    options: ToolExecutorOptions,
    toolUse: ToolUseData,
    invocationState: InvocationState,
    onEvent: (event: AgentStreamEvent) => Promise<unknown>
  ): Promise<ToolResultBlock> {
    const generator = this.executeTool(options, new ToolUseBlock(toolUse), invocationState)
    try {
      let next = await generator.next()
      while (!next.done) {
        await onEvent(next.value)
        next = await generator.next()
      }
      return next.value
    } finally {
      await generator.return(undefined as never)
    }
  }

  // Tool lookup and tool-body failures become ToolResultBlocks so the model can
  // respond to them; lifecycle and middleware failures may still propagate.
  protected async *executeTool(
    options: ToolExecutorOptions,
    toolUseBlock: ToolUseBlock,
    invocationState: InvocationState
  ): AsyncGenerator<AgentStreamEvent, ToolResultBlock, undefined> {
    const registryTool = options.agent.toolRegistry.get(toolUseBlock.name)

    // Callbacks may replace or mutate this value inside BeforeToolCallEvent.
    let toolUse = {
      name: toolUseBlock.name,
      toolUseId: toolUseBlock.toolUseId,
      input: toolUseBlock.input,
    }

    while (true) {
      const beforeToolCallEvent = new BeforeToolCallEvent({
        invocationContext: options.invocationContext,
        agent: options.agent,
        toolUse,
        tool: registryTool,
        invocationState,
        interrupt: options.hookInterrupt,
      })
      yield beforeToolCallEvent

      toolUse = {
        ...beforeToolCallEvent.toolUse,
        toolUseId: toolUseBlock.toolUseId,
      }
      // selectedTool takes precedence over resolving a hook-renamed toolUse;
      // otherwise retain the original registry lookup. Resolve before cancellation
      // so AfterToolCallEvent reports the same effective tool on every path.
      const effectiveTool =
        beforeToolCallEvent.selectedTool ??
        (toolUse.name !== toolUseBlock.name ? options.agent.toolRegistry.get(toolUse.name) : registryTool)

      const cancelMessage = this._beforeToolCancelMessage(beforeToolCallEvent, options.cancelSignal)
      if (cancelMessage) {
        const cancelResult = new ToolResultBlock({
          toolUseId: toolUse.toolUseId,
          status: 'error',
          content: [new TextBlock(cancelMessage)],
        })
        const afterToolCallEvent = new AfterToolCallEvent({
          invocationContext: options.invocationContext,
          agent: options.agent,
          toolUse,
          tool: effectiveTool,
          result: cancelResult,
          invocationState,
        })
        yield afterToolCallEvent
        if (this._shouldRetry(afterToolCallEvent, options.cancelSignal)) {
          continue
        }
        return this._normalizeToolResultId(afterToolCallEvent.result, toolUseBlock.toolUseId)
      }

      const route = options.backgroundTasks?.routeToolCall(toolUse, registryTool, effectiveTool)
      if (route === true) {
        // No AfterToolCallEvent is emitted for the dispatch ack. BeforeToolCallEvent
        // already fired above; the background run later emits the matching
        // AfterToolCallEvent.
        return this._normalizeToolResultId(
          await options.backgroundTasks!.submitToolCall(
            toolUse,
            invocationState,
            options.backgroundTaskPassId!,
            effectiveTool!,
            options.invocationContext
          ),
          toolUseBlock.toolUseId
        )
      }
      const afterToolCallEvent = yield* this._executeToolAttempt(
        options,
        effectiveTool,
        toolUse,
        invocationState,
        route
      )

      if (this._shouldRetry(afterToolCallEvent, options.cancelSignal)) {
        continue
      }

      // Return the hook-transformed result so downstream events and the model
      // observe the same value.
      return this._normalizeToolResultId(afterToolCallEvent.result, toolUseBlock.toolUseId)
    }
  }

  private async *_executeToolAttempt(
    options: ToolExecutorOptions,
    tool: Tool | undefined,
    toolUse: ToolUseData,
    invocationState: InvocationState,
    result?: ToolResultBlock
  ): AsyncGenerator<AgentStreamEvent, AfterToolCallEvent, undefined> {
    const toolResult = this._normalizeToolResultId(
      yield* this._executeToolWithMiddleware(options, tool, toolUse, invocationState, result),
      toolUse.toolUseId
    )
    const event = new AfterToolCallEvent({
      invocationContext: options.invocationContext,
      agent: options.agent,
      toolUse,
      tool,
      result: toolResult,
      invocationState,
      ...(toolResult.error !== undefined && { error: toolResult.error }),
    })
    yield event
    return event
  }

  // A cancellation that lands while the hooks run skips the tool like a hook's cancel.
  private _beforeToolCancelMessage(
    beforeToolCallEvent: BeforeToolCallEvent,
    cancelSignal: AbortSignal
  ): string | undefined {
    const hookCancel = beforeToolCallEvent.cancel
    if (hookCancel) {
      return typeof hookCancel === 'string' ? hookCancel : 'Tool cancelled by hook'
    }
    return cancelSignal.aborted ? 'Tool execution cancelled' : undefined
  }

  private _shouldRetry(afterToolCallEvent: AfterToolCallEvent, cancelSignal: AbortSignal): boolean {
    return afterToolCallEvent.retry === true && !cancelSignal.aborted
  }

  private _normalizeToolResultId(result: ToolResultBlock, toolUseId: string): ToolResultBlock {
    if (result.toolUseId === toolUseId) {
      return result
    }

    return new ToolResultBlock({
      toolUseId,
      status: result.status,
      content: result.content,
      ...(result.error !== undefined && { error: result.error }),
    })
  }

  // Keys and serialized results use model-issued toolUseIds so resume and
  // provider correlation match the assistant's tool-use blocks.
  protected _storePendingToolExecution(
    options: ToolExecutorOptions,
    assistantMessage: Message,
    completedToolResults: ReadonlyMap<string, ToolResultBlock>
  ): void {
    const serializedResults: Record<string, { toolResult: ToolResultBlockData }> = {}
    for (const [toolUseId, result] of completedToolResults) {
      serializedResults[toolUseId] = result.toJSON()
    }
    options.agent._interruptState.setPendingToolExecution({
      assistantMessageData: assistantMessage.toJSON(),
      completedToolResults: serializedResults,
    })
  }

  private async *_executeToolWithMiddleware(
    options: ToolExecutorOptions,
    tool: Tool | undefined,
    toolUse: ToolUseData,
    invocationState: InvocationState,
    result?: ToolResultBlock
  ): AsyncGenerator<AgentStreamEvent, ToolResultBlock, undefined> {
    const context: ExecuteToolContext = {
      agent: options.agent,
      tool,
      toolUse: deepCopy(toolUse) as unknown as ToolUseData,
      invocationState,
      cancelSignal: options.cancelSignal,
      interrupt:
        options.middlewareInterrupt ??
        createMiddlewareInterrupt(options.agent._interruptState, `middleware:executeTool:${toolUse.toolUseId}`),
    }

    // async function* does not bind lexical `this`; capture the executor for the terminal callback.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const executor = this
    const middlewareResult = yield* options.middlewareRegistry.invoke(
      ExecuteToolStage,
      context,
      async function* (
        middlewareContext: ExecuteToolContext
      ): AsyncGenerator<AgentStreamEvent, ExecuteToolResult, undefined> {
        options.toolGuard?.(middlewareContext.tool)
        return {
          result:
            result ??
            (yield* executor._executeToolCore(
              options,
              middlewareContext.tool,
              middlewareContext.toolUse,
              middlewareContext.invocationState
            )),
        }
      }
    )
    return middlewareResult.result
  }

  private async *_executeToolCore(
    options: ToolExecutorOptions,
    effectiveTool: Tool | undefined,
    toolUse: ToolUseData,
    invocationState: InvocationState
  ): AsyncGenerator<AgentStreamEvent, ToolResultBlock, undefined> {
    const toolSpan = options.tracer.startToolCallSpan({ tool: toolUse })
    const toolStartTime = Date.now()

    let toolResult: ToolResultBlock | undefined
    let error: Error | undefined

    try {
      if (!effectiveTool) {
        toolResult = new ToolResultBlock({
          toolUseId: toolUse.toolUseId,
          status: 'error',
          content: [new TextBlock(`Tool '${toolUse.name}' not found in registry`)],
        })
      } else {
        const toolContext: ToolContext = {
          toolUse: {
            name: toolUse.name,
            toolUseId: toolUse.toolUseId,
            input: toolUse.input,
          },
          agent: options.agent,
          invocationState,
          cancelSignal: options.cancelSignal,
          interrupt: <T = JSONValue>(params: InterruptParams): T =>
            options.toolInterrupt
              ? options.toolInterrupt<T>(params)
              : interruptFromAgent<T>(options.agent, `tool:${toolUse.toolUseId}:${params.name}`, params, 'tool'),
          ...(options.invocationContext && { invocationContext: options.invocationContext }),
        }

        // Iterate manually to wrap raw tool events at the agent boundary and
        // re-enter the tool span for every asynchronous step.
        const toolGenerator = options.tracer.withSpanContext(toolSpan, () => effectiveTool.stream(toolContext))
        let toolNext: IteratorResult<ToolStreamEvent, ToolResultBlock>
        try {
          toolNext = await options.tracer.withSpanContext(toolSpan, () => toolGenerator.next())
          while (!toolNext.done) {
            yield new ToolStreamUpdateEvent({
              agent: options.agent,
              invocationContext: options.invocationContext,
              event: toolNext.value,
              invocationState,
            })
            toolNext = await options.tracer.withSpanContext(toolSpan, () => toolGenerator.next())
          }
        } finally {
          // A consumer that stops early closes the tool's stream too, so the tool can stop its work. Not
          // awaited: the agent's cancel signal has not fired, so cleanup that waits on it would block the consumer.
          const logCleanupError = (cleanupError: unknown): void =>
            logger.warn(
              `tool=<${toolUse.name}>, error=<${normalizeError(cleanupError).message}> | tool stream cleanup failed after early close`
            )
          // A FunctionTool reports a failing cleanup as an error result; another tool rejects.
          void options.tracer
            .withSpanContext(toolSpan, () => toolGenerator.return(undefined as never))
            .then((closed) => {
              if (closed.value instanceof ToolResultBlock && closed.value.error) {
                logCleanupError(closed.value.error)
              }
            }, logCleanupError)
        }

        toolResult =
          toolNext.value ??
          new ToolResultBlock({
            toolUseId: toolUse.toolUseId,
            status: 'error',
            content: [new TextBlock(`Tool '${toolUse.name}' did not return a result`)],
          })
        error = toolNext.value?.error
      }

      return toolResult
    } catch (caughtError) {
      if (caughtError instanceof InterruptError) {
        throw caughtError
      }

      error = normalizeError(caughtError)
      toolResult = new ToolResultBlock({
        toolUseId: toolUse.toolUseId,
        status: 'error',
        content: [new TextBlock(error.message)],
        error,
      })
      return toolResult
    } finally {
      // Record the raw execution outcome before AfterToolCallEvent can transform it.
      options.tracer.endToolCallSpan(toolSpan, {
        ...(toolResult !== undefined && { toolResult }),
        ...(error !== undefined && { error }),
      })
      options.meter.endToolCall({
        tool: toolUse,
        duration: Date.now() - toolStartTime,
        success: toolResult?.status === 'success',
      })
    }
  }
}
