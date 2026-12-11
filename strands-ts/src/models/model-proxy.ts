import { auxiliaryAncestor, unwrapInvocationContext, type InvocationContext } from '../agent/invocation-context.js'
import type { Agent } from '../agent/agent.js'
import type { LocalAgent } from '../types/agent.js'
import {
  AfterAuxiliaryModelCallEvent,
  BeforeAuxiliaryModelCallEvent,
  type AuxiliaryModelCallSource,
  type ModelStopData,
} from '../hooks/events.js'
import { CancelledError, normalizeError } from '../errors.js'
import {
  Message,
  ReasoningBlock,
  TextBlock,
  ToolResultBlock,
  type ContentBlock,
  type SystemPrompt,
  type ToolResultContent,
} from '../types/messages.js'
import { LOAD_TOOLS_TOOL_NAME } from '../tools/load-tools.js'
import { latestUserIndex } from './model.js'
import { hasToolReferences, withToolReferenceSchemas, withToolReferenceText } from './tool-references.js'
import type { ToolSpec } from '../tools/types.js'
import type { CountTokensOptions, Model, StreamAggregatedResult, StreamOptions } from './model.js'
import type { ModelStreamEvent, Usage } from './streaming.js'
import { wellFormedRequest } from './well-formed-request.js'
import { acceptsMimeType, type ModelInfo } from './model-info.js'
import { toMimeType } from '../mime.js'
import { logger } from '../logging/logger.js'

/**
 * SDK-internal wrapper that sends a model call's messages in the form models accept and
 * adds the call's token usage to its request. The agent loop and every auxiliary call
 * route their model calls through it. The {@link InvocationContext} is passed per call
 * rather than on {@link StreamOptions}, so providers never see request state. Usage is
 * added whenever the provider reported it, including a call that throws after its metadata event.
 *
 * An `InjectedBlock` reaches a model whose `modelInfo.capabilities.temporaryMessages` is `true` as it is
 * stored, and that provider sends it so the model reads it only until the next user message. Every
 * other model, custom ones included, gets the latest user message's injected blocks as text and none
 * of the earlier ones. A `ReasoningBlock` with `providerData` reaches a model whose
 * `modelInfo.capabilities.reasoningProvider` names its tag as it is stored; every other model gets only its text.
 *
 * Deferred tools take one of two paths, by the model's `modelInfo.capabilities.deferredToolLoading`. With `'native'`,
 * the call's `deferredTools` and every `ToolReferenceBlock` reach the provider as they are, and the provider sends them
 * its API's way. With `'stubs'`, each deferred spec becomes a stub: its name, its description with a pointer to
 * `load_tools`, and an open schema, so the model can call the tool before it loads the schema. Every model but
 * a `'native'` one gets each `ToolReferenceBlock` as the parameters of the call's tool with that name, in text.
 *
 * An image, document, video, or audio block whose MIME type the model's `modelInfo.capabilities.acceptedMimeTypes` leaves
 * out is sent as a text saying it was omitted, in a message or a tool result, so the model knows something was there
 * and the provider doesn't reject the request. A model without the list gets every block.
 *
 * A tool result whose content is all `UnknownBlock`s gets a placeholder text, since providers skip unknown blocks and
 * some reject an empty tool result. Lone UTF-16 surrogates in the messages, system prompt, and tool specs are sent as
 * U+FFFD, since some providers reject a whole request over one.
 *
 * A proxy for an agent's own model calls records the tools each call sends, which a summary replays to share the
 * call's prompt cache.
 *
 * @internal
 */
export class ModelProxy {
  private readonly _model: Model
  private readonly _agent: LocalAgent | undefined

  /**
   * @param model - The model to call
   * @param agent - The agent whose own model calls these are, which records the tools each call sends; unset for
   *   auxiliary calls
   */
  constructor(model: Model, agent?: LocalAgent) {
    this._model = model
    this._agent = agent
  }

  /**
   * Delegates to the wrapped model's `streamAggregated` with the messages the model accepts,
   * passing every event through unchanged, then adds the call's usage to the request. A model without
   * `serverSideSummary` gets each summary block's text instead of the block. An auxiliary call made for a
   * host agent also fires the auxiliary model call events on that agent's hooks.
   *
   * @param messages - The conversation history to send to the model
   * @param options - Optional streaming configuration
   * @param invocationContext - The request to add the usage to, or `undefined` to add it nowhere
   * @returns Async generator mirroring {@link Model.streamAggregated}
   */
  async *streamAggregated(
    messages: Message[],
    options?: StreamOptions,
    invocationContext?: InvocationContext
  ): AsyncGenerator<ModelStreamEvent | ContentBlock, StreamAggregatedResult, undefined> {
    this._recordTools(options)
    const { messages: prepared, dynamicTrailingBlocks } = this._prepare(messages, options?.toolSpecs)
    // The cache point stays ahead of injected text, which the next call no longer sends.
    const keepsCachePoint = dynamicTrailingBlocks > (options?.dynamicTrailingBlocks ?? 0)
    const request = wellFormedRequest(
      prepared,
      this._withStubs(keepsCachePoint ? { ...options, dynamicTrailingBlocks } : options)
    )
    const stream = this._model.streamAggregated(...request)
    const call = await startAuxiliaryCall({
      invocationContext,
      model: this._model,
      messages: request[0],
      systemPrompt: request[1]?.systemPrompt,
      cancelSignal: request[1]?.cancelSignal,
    })
    try {
      const result = yield* this._streamAndRecord(stream, invocationContext)
      // A stub model can end without a result, as `_streamAndRecord` allows.
      if (result) call.finish({ message: result.message, stopReason: result.stopReason }, result.metadata?.usage)
      return result
    } catch (error) {
      call.fail(error)
      throw error
    } finally {
      await call.end()
    }
  }

  /** Passes the model's events through and adds the call's usage to the request. */
  private async *_streamAndRecord(
    stream: AsyncGenerator<ModelStreamEvent | ContentBlock, StreamAggregatedResult, undefined>,
    invocationContext: InvocationContext | undefined
  ): AsyncGenerator<ModelStreamEvent | ContentBlock, StreamAggregatedResult, undefined> {
    let streamedUsage: Usage | undefined
    try {
      let next = await stream.next()
      while (!next.done) {
        if (next.value?.type === 'modelMetadataEvent') {
          streamedUsage = next.value.usage
        }
        yield next.value
        next = await stream.next()
      }
      this._record(next.value?.metadata?.usage, invocationContext)
      return next.value
    } catch (error) {
      // Usage the provider already reported is spent even though the call failed.
      this._record(streamedUsage, invocationContext)
      throw error
    } finally {
      // Closes the model stream when the consumer stops early, as `yield*` did. Some test doubles omit `return`.
      await stream.return?.(undefined as never)
    }
  }

  /**
   * Delegates to the wrapped model's `countTokens` with the messages {@link streamAggregated} would send.
   *
   * @param messages - The messages to count
   * @param options - Optional system prompt and tool specs to count with them
   * @returns The wrapped model's count
   */
  countTokens(messages: Message[], options?: CountTokensOptions): Promise<number> {
    return this._model.countTokens(...wellFormedRequest(this._prepare(messages, options?.toolSpecs).messages, options))
  }

  /** Sends each of the call's deferred specs as a stub with an open schema when the model takes stubs. */
  private _withStubs(options: StreamOptions | undefined): StreamOptions | undefined {
    const deferred = options?.deferredTools
    if (!deferred?.size || !options?.toolSpecs) return options
    if (this._model.modelInfo.capabilities?.deferredToolLoading !== 'stubs') return options
    return { ...options, toolSpecs: options.toolSpecs.map((spec) => (deferred.has(spec.name) ? stub(spec) : spec)) }
  }

  /** Records the tools an agent's own call sends, before any stubs. */
  private _recordTools(options: StreamOptions | undefined): void {
    if (!this._agent) return
    latestTools.set(this._agent, {
      toolSpecs: [...(options?.toolSpecs ?? [])],
      ...(options?.deferredTools && { deferredTools: options.deferredTools }),
    })
  }

  private _prepare(messages: Message[], toolSpecs: ToolSpec[] = []): RenderedMessages {
    messages = withUnknownOnlyToolResultsFilled(
      this._withToolReferenceText(
        this._withSummaryText(this._withUnacceptedMediaOmitted(this._withoutForeignReasoning(messages))),
        toolSpecs
      )
    )
    if (!messages.some(hasInjectedBlock) || this._model.modelInfo.capabilities?.temporaryMessages === true) {
      return { messages, dynamicTrailingBlocks: 0 }
    }
    return renderInjectedBlocks(messages)
  }

  /**
   * Reduces each reasoning block whose `providerData` names another provider to its text. The signature, redacted
   * payload and provider data stay out, and a block without text is left out.
   */
  private _withoutForeignReasoning(messages: Message[]): Message[] {
    const tagged = (block: ContentBlock): boolean => block.type === 'reasoningBlock' && block.providerData !== undefined
    // Only a call that carries tagged reasoning reads the model info.
    if (!messages.some((message) => message.content.some(tagged))) return messages
    const accepted = this._model.modelInfo.capabilities?.reasoningProvider
    const foreign = (block: ContentBlock): boolean =>
      block.type === 'reasoningBlock' && block.providerData !== undefined && block.providerData.provider !== accepted
    if (!messages.some((message) => message.content.some(foreign))) return messages
    return messages.map((message) => {
      if (!message.content.some(foreign)) return message
      const content = message.content.flatMap((block) => {
        if (!foreign(block)) return [block]
        return block.type === 'reasoningBlock' && block.text ? [new ReasoningBlock({ text: block.text })] : []
      })
      return new Message({
        role: message.role,
        // A turn that held only such reasoning gets the placeholder an empty assistant turn gets.
        content: content.length > 0 ? content : [new TextBlock('[blank text]')],
        trackingId: message.trackingId,
        ...(message.metadata !== undefined && { metadata: message.metadata }),
      })
    })
  }

  /** Replaces summary blocks with their text, since only a provider with server-side summaries reads them. */
  private _withSummaryText(messages: Message[]): Message[] {
    const hasSummary = messages.some((message) => message.content.some((block) => block.type === 'summaryBlock'))
    if (!hasSummary || this._model.modelInfo.capabilities?.serverSideSummary === true) return messages
    return messages.map(
      (message) =>
        new Message({
          role: message.role,
          content: message.content.map((block) => (block.type === 'summaryBlock' ? new TextBlock(block.text) : block)),
          trackingId: message.trackingId,
          ...(message.metadata !== undefined && { metadata: message.metadata }),
        })
    )
  }

  /** Sends media the model doesn't accept as a text saying so; reads `modelInfo` only when there is media. */
  private _withUnacceptedMediaOmitted(messages: Message[]): Message[] {
    const hasMedia = messages.some((message) =>
      message.content.some(
        (block) => isMedia(block) || (block.type === 'toolResultBlock' && block.content.some(isMedia))
      )
    )
    return hasMedia ? withUnacceptedMediaOmitted(messages, this._model.modelInfo) : messages
  }

  /** Sends tool references as text to a model that doesn't defer tools natively; a native provider sends them. */
  private _withToolReferenceText(messages: Message[], toolSpecs: ToolSpec[]): Message[] {
    if (!hasToolReferences(messages) || this._model.modelInfo.capabilities?.deferredToolLoading === 'native')
      return messages
    return withToolReferenceText(messages, toolSpecs)
  }

  /** Adds a call's reported usage to the request. */
  private _record(usage: Usage | undefined, invocationContext?: InvocationContext): void {
    const context = unwrapInvocationContext(invocationContext)
    if (usage !== undefined && context !== undefined) {
      context.recordUsage(usage)
    }
  }
}

/**
 * How an auxiliary model call ended, filled in by the code making it; see {@link startAuxiliaryCall}.
 *
 * @internal
 */
export class AuxiliaryCall {
  private _finished = false
  private _failed = false
  private _error: unknown
  private _stopData: ModelStopData | undefined
  private _usage: Usage | undefined

  constructor(
    private readonly _host: Agent | undefined,
    private readonly _source: AuxiliaryModelCallSource,
    private readonly _model: Model,
    private readonly _request: InvocationContext | undefined,
    private readonly _cancelSignal: AbortSignal | undefined
  ) {}

  /** Marks the call finished, with the model's response if it returns one and its usage if reported. */
  finish(stopData: ModelStopData | undefined, usage: Usage | undefined): void {
    this._finished = true
    if (this._host === undefined) return
    // Hooks get copies, so one mutating them can't change the reply the caller gets.
    this._stopData = stopData && { ...stopData, message: stopData.message.clone() }
    this._usage = usage && { ...usage }
  }

  /** Records what the call threw; a cancellation leaves it cancelled rather than failed. */
  fail(error: unknown): void {
    if (this._cancelSignal?.aborted || isCancellation(error)) return
    this._failed = true
    this._error = error
  }

  /** Fires the After event: finished, failed, or otherwise cancelled or abandoned. */
  async end(): Promise<void> {
    if (this._host === undefined) return
    await this._host._invokeHooks(
      new AfterAuxiliaryModelCallEvent({
        agent: this._host,
        source: this._source,
        model: this._model,
        stopData: this._stopData,
        usage: this._usage,
        ...(!this._finished && this._failed && { error: normalizeError(this._error) }),
        cancelled: !this._finished && !this._failed,
        invocationContext: this._request,
      })
    )
  }
}

/**
 * A model call made outside the agent loop, as reported to the auxiliary model call events.
 *
 * @internal
 */
export interface AuxiliaryCallRequest {
  /** The call's handle; the events fire only when it is auxiliary with a host agent. */
  invocationContext: InvocationContext | undefined
  model: Model
  messages: readonly Message[]
  systemPrompt?: SystemPrompt | undefined
  /** The call's cancel signal; an error thrown once it fired reports the call cancelled. */
  cancelSignal?: AbortSignal | undefined
}

/**
 * Fires the Before auxiliary model call event when the call is auxiliary with a host agent, and returns the call
 * to mark `finish`, `fail`, then `end` in a `finally`. Outside an auxiliary call it fires nothing.
 *
 * @internal
 */
export async function startAuxiliaryCall(request: AuxiliaryCallRequest): Promise<AuxiliaryCall> {
  const { invocationContext, model, messages, systemPrompt, cancelSignal } = request
  const auxiliary = auxiliaryAncestor(invocationContext)
  const host = auxiliary?._hostAgent
  if (auxiliary?._source === undefined || host === undefined || !('_invokeHooks' in host)) {
    return new AuxiliaryCall(undefined, '', model, undefined, undefined)
  }
  const call = new AuxiliaryCall(host as Agent, auxiliary._source, model, auxiliary._parent, cancelSignal)
  await (host as Agent)._invokeHooks(
    new BeforeAuxiliaryModelCallEvent({
      agent: host,
      source: auxiliary._source,
      model,
      messages: messages.map((message) => message.clone()),
      systemPrompt,
      invocationContext: auxiliary._parent,
    })
  )
  return call
}

/**
 * Runs `body` as an auxiliary model call: the auxiliary model call events fire around it when the call is
 * auxiliary with a host agent. `body` calls `call.finish` once the model's reply is in hand.
 *
 * @internal
 */
export async function observeAuxiliaryCall<T>(
  request: AuxiliaryCallRequest,
  body: (call: AuxiliaryCall) => Promise<T>
): Promise<T> {
  const call = await startAuxiliaryCall(request)
  try {
    return await body(call)
  } catch (error) {
    call.fail(error)
    throw error
  } finally {
    await call.end()
  }
}

/** Whether `error`, or the error it wraps, is a cancellation: the agent's own or an aborted transport. */
function isCancellation(error: unknown): boolean {
  if (error instanceof CancelledError) return true
  return error instanceof Error && (error.name === 'AbortError' || isCancellation(error.cause))
}

/**
 * Counts what the next request carries: the messages, plus the system prompt and tool specs that occupy the same
 * context window, so a utilization gate that leaves them out reads low. A tool the request defers counts as the model
 * sees it before loading it, a stub or its name and description, since its input schema stays out of the model's
 * context until the model loads it; each load in the messages counts as the schema it brings in, whether the provider
 * expands the reference or sends it as text. These are the same inputs behind
 * `BeforeModelCallEvent.projectedInputTokens`.
 *
 * Counts that measure a single block or a subset rather than a whole request call `countTokens` directly — including
 * the system prompt there would inflate every block against its threshold.
 *
 * @param agent - The agent whose system prompt and tool specs the request carries
 * @param messages - The messages the request would send
 * @returns Total input token count for the request
 * @internal
 */
export async function countRequestTokens(agent: LocalAgent, messages: Message[]): Promise<number> {
  const registered = agent.toolRegistry.toolSpecs()
  const tools = agent.contextManager?.callTools(agent, registered, agent.model)
  const toolSpecs = tools?.toolSpecs ?? registered
  const deferred = tools?.deferredTools
  return new ModelProxy(agent.model).countTokens(withToolReferenceSchemas(messages, toolSpecs), {
    ...(agent.systemPrompt !== undefined && { systemPrompt: agent.systemPrompt }),
    toolSpecs: deferred
      ? toolSpecs.map((spec) => (deferred.has(spec.name) ? unloadedSpec(spec, agent.model) : spec))
      : toolSpecs,
  })
}

/** Each agent's latest model call tools, as the call passed them, before any stubs. */
const latestTools = new WeakMap<LocalAgent, Pick<StreamOptions, 'toolSpecs' | 'deferredTools'>>()

/**
 * The tools the agent's latest model call sent.
 *
 * @param agent - The agent
 * @returns The tools, or undefined before the agent's first model call
 * @internal
 */
export function latestCallTools(agent: LocalAgent): Pick<StreamOptions, 'toolSpecs' | 'deferredTools'> | undefined {
  return latestTools.get(agent)
}

const STUB_HINT = `Call ${LOAD_TOOLS_TOOL_NAME} with this name for its parameters first.`

/** A deferred tool's spec as a model that takes stubs receives it: its name and description, and an open schema. */
function stub(spec: ToolSpec): ToolSpec {
  return { name: spec.name, description: `${spec.description}\n${STUB_HINT}`, inputSchema: { type: 'object' } }
}

/** A deferred tool's spec as the model sees it before loading it: a stub, or its name and description. */
function unloadedSpec(spec: ToolSpec, model: Model): ToolSpec {
  if (model.modelInfo.capabilities?.deferredToolLoading === 'stubs') return stub(spec)
  return { name: spec.name, description: spec.description, inputSchema: { type: 'object' } }
}

interface RenderedMessages {
  /** The messages to send. */
  readonly messages: Message[]
  /** Trailing blocks of the latest user message, from its first injected block on, that the next call drops. */
  readonly dynamicTrailingBlocks: number
}

/**
 * Returns the messages as a model without temporary messages receives them. The latest user message's
 * injected blocks become text blocks in their place, and every other injected block is left out. Messages
 * without an injected block are returned as they are, and the input is never changed.
 *
 * @param messages - The messages of a model call
 * @returns The messages to send, and how many trailing blocks the cache point must stay ahead of
 */
function renderInjectedBlocks(messages: Message[]): RenderedMessages {
  const latestUser = latestUserIndex(messages)
  let dynamicTrailingBlocks = 0
  const rendered = messages.map((message, index) => {
    if (!hasInjectedBlock(message)) return message
    const content = index === latestUser ? withInjectedText(message.content) : withoutInjectedBlocks(message.content)
    if (index === latestUser) {
      dynamicTrailingBlocks = message.content.length - message.content.findIndex(isInjectedBlock)
    }
    return withContent(message, content)
  })
  return { messages: rendered, dynamicTrailingBlocks }
}

/**
 * Gives a tool result whose content is all `UnknownBlock`s a placeholder text. Providers skip unknown blocks, and
 * some reject a tool result left with no content (Nova on Bedrock, OpenAI chat), on every later call.
 */
function withUnknownOnlyToolResultsFilled(messages: Message[]): Message[] {
  if (!messages.some((message) => message.content.some(isUnknownOnlyToolResult))) return messages
  return messages.map((message) =>
    message.content.some(isUnknownOnlyToolResult)
      ? withContent(
          message,
          message.content.map((block) =>
            isUnknownOnlyToolResult(block)
              ? new ToolResultBlock({
                  toolUseId: block.toolUseId,
                  status: block.status,
                  content: [new TextBlock(UNSUPPORTED_CONTENT_PLACEHOLDER)],
                  ...(block.error !== undefined && { error: block.error }),
                })
              : block
          )
        )
      : message
  )
}

const UNSUPPORTED_CONTENT_PLACEHOLDER = '[unsupported content omitted]'

const MEDIA_KINDS = {
  imageBlock: 'image',
  documentBlock: 'document',
  videoBlock: 'video',
  audioBlock: 'audio',
} as const

function isMedia(block: ContentBlock | ToolResultContent): boolean {
  return block.type in MEDIA_KINDS
}

/**
 * Replaces each media block the model doesn't accept, in a message or a tool result, with a text saying so. Messages
 * with nothing to replace, and the array when none has, are passed through as they are.
 */
function withUnacceptedMediaOmitted(messages: Message[], info: ModelInfo): Message[] {
  if (info.capabilities?.acceptedMimeTypes === undefined) return messages
  const prepared = messages.map((message) => {
    const content = message.content.map((block) =>
      block.type === 'toolResultBlock' ? withToolResultMediaOmitted(block, info) : omittedMedia(block, info)
    )
    return content.every((block, index) => block === message.content[index]) ? message : withContent(message, content)
  })
  return prepared.every((message, index) => message === messages[index]) ? messages : prepared
}

function withToolResultMediaOmitted(block: ToolResultBlock, info: ModelInfo): ToolResultBlock {
  const content = block.content.map((item) => omittedMedia(item, info))
  if (content.every((item, index) => item === block.content[index])) return block
  return new ToolResultBlock({
    toolUseId: block.toolUseId,
    status: block.status,
    content,
    ...(block.error !== undefined && { error: block.error }),
  })
}

/** The block, or a text saying it was omitted when it is media the model doesn't accept. */
function omittedMedia<T extends ContentBlock | ToolResultContent>(block: T, info: ModelInfo): T | TextBlock {
  const kind = MEDIA_KINDS[block.type as keyof typeof MEDIA_KINDS]
  if (kind === undefined) return block
  const { format } = block as unknown as { format: string }
  const mimeType = kind === 'audio' ? `audio/${format}` : toMimeType(format)
  if (mimeType === undefined || acceptsMimeType(info, mimeType)) return block
  logger.debug(`mime_type=<${mimeType}> | model does not accept media type, sending a placeholder text`)
  const name = block.type === 'documentBlock' ? ` "${block.name}"` : ''
  return new TextBlock(`[${kind}${name} omitted: this model can't read ${mimeType}]`)
}

function isUnknownOnlyToolResult(block: ContentBlock): block is ToolResultBlock {
  return (
    block.type === 'toolResultBlock' &&
    block.content.length > 0 &&
    block.content.every((content) => content.type === 'unknownBlock')
  )
}

function withContent(message: Message, content: ContentBlock[]): Message {
  return new Message({
    role: message.role,
    content,
    trackingId: message.trackingId,
    ...(message.metadata !== undefined && { metadata: message.metadata }),
  })
}

/**
 * The content with each injected block as a text block in its place. Some providers join adjacent text blocks, so
 * injected text after other content starts with a blank line.
 */
function withInjectedText(content: ContentBlock[]): ContentBlock[] {
  return content.map((block, index) => {
    if (block.type !== 'injectedBlock') return block
    const { text } = block.injected
    return new TextBlock(index > 0 && !text.startsWith('\n') ? `\n\n${text}` : text)
  })
}

function withoutInjectedBlocks(content: ContentBlock[]): ContentBlock[] {
  return content.filter((block) => !isInjectedBlock(block))
}

function hasInjectedBlock(message: Message): boolean {
  return message.content.some(isInjectedBlock)
}

function isInjectedBlock(block: ContentBlock): boolean {
  return block.type === 'injectedBlock'
}
