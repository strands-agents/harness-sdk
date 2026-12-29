/**
 * A2A agent that wraps a remote A2A agent as an InvokableAgent.
 *
 * Implements the InvokableAgent interface so it can be used anywhere a local Agent
 * can be used. The remote agent is invoked via the A2A protocol.
 * The A2A protocol is experimental, so breaking changes in the underlying SDK
 * may require breaking changes in this module.
 */

import type { AgentCard } from '@a2a-js/sdk'
import type { Client as A2AClientSdk, ClientFactory } from '@a2a-js/sdk/client'
import type { InvocationState, InvokableAgent, InvokeArgs, InvokeOptions } from '../types/agent.js'
import { AgentResult } from '../types/agent.js'
import { Message, TextBlock, type ContentBlock, type ContentBlockData, type MessageData } from '../types/messages.js'
import { A2AStreamUpdateEvent, A2AResultEvent, type A2AEventData, type A2AStreamEvent } from './events.js'
import { logger } from '../logging/logger.js'
import { logExperimentalWarning } from './logging.js'
import { loadProtocol, protocol } from './compat.js'

/**
 * Configuration options for creating an A2AAgent.
 */
export interface A2AAgentConfig {
  /** Base URL of the remote A2A agent */
  url: string
  /** Path to the agent card endpoint (default: '/.well-known/agent-card.json') */
  agentCardPath?: string
  /** Optional unique identifier. Defaults to the URL. */
  id?: string
  /** Optional name. If not provided, populated from the agent card after connection. */
  name?: string
  /** Optional description. If not provided, populated from the agent card after connection. */
  description?: string
  /**
   * Optional custom A2A ClientFactory for authenticating requests (e.g. SigV4, bearer token).
   * The default factory also talks to A2A 0.3 peers; a custom one does so only when its card
   * resolver and transport factories are created with `legacyCompat: { enabled: true }`.
   *
   * The credentials it adds reach only the agent card's origin (scheme, host and port): interfaces the card
   * lists on another origin are skipped, a redirect to another origin fails the request, and the body of a
   * non-A2A HTTP error is withheld. This holds for the SDK's own card resolver and transports; a custom
   * resolver class, or a factory that overrides `createFromUrl`, fetches the card itself.
   *
   * The factory itself creates the client: its `createFromAgentCard`, an override included, or its own
   * `createFromUrl` when it overrides that. The SDK transport of the client it returns is kept on the origin.
   */
  clientFactory?: ClientFactory
}

/**
 * Wraps a remote A2A agent as an InvokableAgent.
 *
 * Implements `InvokableAgent` so it can be used polymorphically with local `Agent` instances.
 * On invocation, the agent lazily connects to the remote endpoint via the A2A protocol
 * and returns the response as an `AgentResult`.
 *
 * @example
 * ```typescript
 * import { A2AAgent } from '@strands-agents/sdk/a2a'
 *
 * const remoteAgent = new A2AAgent({ url: 'http://localhost:9000' })
 * const result = await remoteAgent.invoke('Hello, remote agent!')
 * console.log(result.toString())
 * ```
 */
export class A2AAgent implements InvokableAgent {
  private _config: A2AAgentConfig
  private _client: A2AClientSdk | undefined
  private _agentCard: AgentCard | undefined

  /**
   * The unique identifier of the agent instance.
   */
  readonly id: string

  /**
   * The name of the agent.
   * If not provided in config, populated from the agent card after connection.
   */
  readonly name?: string

  /**
   * Optional description of what the agent does.
   * If not provided in config, populated from the agent card after connection.
   */
  readonly description?: string

  /**
   * Creates a new A2AAgent.
   *
   * @param config - Configuration for connecting to the remote agent
   */
  constructor(config: A2AAgentConfig) {
    this._config = config
    this.id = config.id ?? config.url
    if (config.name !== undefined) this.name = config.name
    if (config.description !== undefined) this.description = config.description
  }

  /**
   * Invokes the remote agent and returns the final result.
   *
   * Built on top of `stream()` — consumes the full event stream and returns the final result.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional invocation options. See {@link stream} for behavior.
   * @returns Promise that resolves to the AgentResult
   */
  async invoke(args: InvokeArgs, options?: InvokeOptions): Promise<AgentResult> {
    const gen = this.stream(args, options)
    let next = await gen.next()
    while (!next.done) {
      next = await gen.next()
    }
    return next.value
  }

  /**
   * Streams the remote agent execution, yielding A2A events as they arrive.
   *
   * Yields `A2AStreamUpdateEvent` for each raw A2A protocol event (a `StreamResponse` holding a
   * Message, Task, TaskStatusUpdateEvent or TaskArtifactUpdateEvent), followed by an `A2AResultEvent`
   * containing the final result built from the last complete event.
   *
   * @param args - Arguments for invoking the agent
   * @param options - Optional invocation options. If `invocationState` is
   *   provided, it is returned on the resulting `AgentResult`. The remote
   *   agent runs in another process and cannot read or mutate it. Other
   *   fields on `options` are ignored.
   * @returns Async generator that yields AgentStreamEvent objects and returns AgentResult
   */
  async *stream(args: InvokeArgs, options?: InvokeOptions): AsyncGenerator<A2AStreamEvent, AgentResult, undefined> {
    const client = await this._getClient()
    const { eventView, textRequest } = protocol()
    const text = this._extractTextFromArgs(args)
    const invocationState = options?.invocationState ?? {}

    let lastEvent: A2AEventData | undefined
    let lastCompleteEvent: A2AEventData | undefined
    const artifactTexts = new Map<string, string[]>()

    const eventStream = client.sendMessageStream(textRequest(text) as Parameters<A2AClientSdk['sendMessageStream']>[0])

    for await (const event of eventStream) {
      const view = eventView(event)
      lastEvent = event
      if (view.complete) {
        lastCompleteEvent = event
      }
      if (view.artifact !== undefined) {
        const { id, append, text: chunkText } = view.artifact
        if (!append) {
          artifactTexts.set(id, [])
        }
        const chunks = artifactTexts.get(id) ?? []
        if (chunkText) {
          chunks.push(chunkText)
          artifactTexts.set(id, chunks)
        }
      }
      yield new A2AStreamUpdateEvent(event)
    }

    const finalEvent = lastCompleteEvent ?? lastEvent
    const accumulatedText = [...artifactTexts.values()].map((chunks) => chunks.join('')).join('\n')
    const result = this._buildResult(finalEvent, invocationState, accumulatedText)

    yield new A2AResultEvent({ result })
    return result
  }

  /**
   * Returns the remote agent's card, connecting lazily on first call.
   *
   * @returns The remote agent's AgentCard
   */
  async getAgentCard(): Promise<AgentCard> {
    await this._getClient()
    return this._agentCard!
  }

  /**
   * Returns the cached A2A SDK client, creating one lazily on first use.
   * Also fetches and caches the agent card for name/description.
   *
   * @returns The A2A SDK client
   */
  private async _getClient(): Promise<A2AClientSdk> {
    if (this._client) {
      return this._client
    }

    logExperimentalWarning()

    await loadProtocol()
    const factory = this._config.clientFactory ?? ((await protocol().createDefaultClientFactory()) as ClientFactory)
    const client = (await protocol().createClient(
      factory,
      this._config.url,
      this._config.agentCardPath
    )) as A2AClientSdk
    this._agentCard = await client.getAgentCard()
    if (this.name === undefined && this._agentCard?.name) {
      ;(this as { name?: string }).name = this._agentCard.name
    }
    if (this.description === undefined && this._agentCard?.description) {
      ;(this as { description?: string }).description = this._agentCard.description
    }
    this._client = client
    return client
  }

  /**
   * Extracts a text string from InvokeArgs for sending to the remote agent.
   *
   * @param args - The invocation arguments
   * @returns The extracted text string
   */
  private _extractTextFromArgs(args: InvokeArgs): string {
    if (typeof args === 'string') return args
    if (!Array.isArray(args) || args.length === 0) return ''

    // Message[] or MessageData[] — find last user message's content
    if ('role' in args[0]!) {
      const messages = args as (Message | MessageData)[]
      const lastUser = messages
        .slice()
        .reverse()
        .find((m) => m.role === 'user')
      if (!lastUser) return ''
      args = lastUser instanceof Message ? lastUser.content : (lastUser.content as ContentBlockData[])
    }

    // ContentBlock[] or ContentBlockData[] — join text from all text blocks
    const blocks = args as (ContentBlock | ContentBlockData)[]
    const nonTextCount = blocks.filter((b) => ('type' in b ? b.type !== 'textBlock' : !('text' in b))).length
    if (nonTextCount > 0) {
      logger.warn(
        `non_text_blocks=<${nonTextCount}> | stripping non-text content blocks, A2AAgent does not yet support non-text content`
      )
    }

    return blocks
      .filter((b): b is TextBlock => ('type' in b ? b.type === 'textBlock' : 'text' in b))
      .map((b) => b.text)
      .join('\n')
  }

  /**
   * Builds an AgentResult from the final A2A streaming event.
   *
   * @param event - The final A2A event, or undefined if no events were received
   * @param invocationState - Caller-provided invocation state, threaded through to the result
   * @param accumulatedText - Optional accumulated text from streaming artifacts
   * @returns The constructed AgentResult
   */
  private _buildResult(
    event: A2AEventData | undefined,
    invocationState: InvocationState,
    accumulatedText?: string
  ): AgentResult {
    const text = this._extractTextFromEvent(event) || accumulatedText || ''
    const lastMessage = new Message({
      role: 'assistant',
      content: [new TextBlock(text)],
    })
    return new AgentResult({ stopReason: 'endTurn', lastMessage, invocationState })
  }

  /**
   * Extracts text content from an A2A streaming event.
   *
   * @param event - The A2A streaming event
   * @returns Extracted text content
   */
  private _extractTextFromEvent(event: A2AEventData | undefined): string {
    return event === undefined ? '' : protocol().eventView(event).text
  }
}
