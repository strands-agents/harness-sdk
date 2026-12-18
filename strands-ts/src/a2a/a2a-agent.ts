/**
 * A2A agent that wraps a remote A2A agent as an InvokableAgent.
 *
 * Implements the InvokableAgent interface so it can be used anywhere a local Agent
 * can be used. The remote agent is invoked via the A2A protocol.
 * The A2A protocol is experimental, so breaking changes in the underlying SDK
 * may require breaking changes in this module.
 */

import { Role, TaskState } from '@a2a-js/sdk'
import type { AgentCard, SendMessageRequest } from '@a2a-js/sdk'
import type { Client as A2AClientSdk } from '@a2a-js/sdk/client'
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client'
import type { InvocationState, InvokableAgent, InvokeArgs, InvokeOptions } from '../types/agent.js'
import { AgentResult } from '../types/agent.js'
import { Message, TextBlock, type ContentBlock, type ContentBlockData, type MessageData } from '../types/messages.js'
import { A2AStreamUpdateEvent, A2AResultEvent, type A2AEventData, type A2AStreamEvent } from './events.js'
import { logger } from '../logging/logger.js'
import { logExperimentalWarning } from './logging.js'
import { textFromParts, textPart } from './adapters.js'

/** Builds the default client factory, which also talks to peers that still speak A2A 0.3. */
function createDefaultClientFactory(): ClientFactory {
  const legacyCompat = { enabled: true }
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({ legacyCompat }),
      transports: [new JsonRpcTransportFactory({ legacyCompat }), new RestTransportFactory({ legacyCompat })],
    })
  )
}

/** Builds the request that sends one user text message. */
function newTextRequest(text: string): SendMessageRequest {
  return {
    tenant: '',
    message: {
      messageId: globalThis.crypto.randomUUID(),
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts: [textPart(text)],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: undefined,
  }
}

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
    const text = this._extractTextFromArgs(args)
    const invocationState = options?.invocationState ?? {}

    let lastEvent: A2AEventData | undefined
    let lastCompleteEvent: A2AEventData | undefined
    const artifactTexts = new Map<string, string[]>()

    const eventStream = client.sendMessageStream(newTextRequest(text))

    for await (const event of eventStream) {
      lastEvent = event
      if (this._isCompleteEvent(event)) {
        lastCompleteEvent = event
      }
      if (event.payload?.$case === 'artifactUpdate') {
        const { artifact, append } = event.payload.value
        if (artifact !== undefined) {
          const id = artifact.artifactId
          if (!append) {
            artifactTexts.set(id, [])
          }
          const chunks = artifactTexts.get(id) ?? []
          const chunkText = textFromParts(artifact.parts)
          if (chunkText) {
            chunks.push(chunkText)
            artifactTexts.set(id, chunks)
          }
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

    const factory = this._config.clientFactory ?? createDefaultClientFactory()
    const client = await factory.createFromUrl(this._config.url, this._config.agentCardPath)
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
   * Checks whether an A2A streaming event represents a complete response.
   *
   * @param event - The A2A streaming event
   * @returns True if the event is a terminal/complete event
   */
  private _isCompleteEvent(event: A2AEventData): boolean {
    const payload = event.payload
    switch (payload?.$case) {
      case 'message':
      case 'task':
        return true
      case 'artifactUpdate':
        return payload.value.lastChunk
      case 'statusUpdate':
        return payload.value.status?.state === TaskState.TASK_STATE_COMPLETED
      default:
        return false
    }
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
    const payload = event?.payload
    switch (payload?.$case) {
      case 'message':
        return textFromParts(payload.value.parts)
      case 'task': {
        const { artifacts, status } = payload.value
        const artifactText = textFromParts(artifacts.flatMap((artifact) => artifact.parts))
        const statusText = textFromParts(status?.message?.parts ?? [])
        if (status?.state === TaskState.TASK_STATE_COMPLETED) return artifactText || statusText
        // A task that stopped for another reason (input-required) keeps the message that says why.
        return [artifactText, statusText].filter((text) => text !== '').join('\n')
      }
      case 'artifactUpdate':
        return textFromParts(payload.value.artifact?.parts ?? [])
      case 'statusUpdate':
        return textFromParts(payload.value.status?.message?.parts ?? [])
      default:
        return ''
    }
  }
}
