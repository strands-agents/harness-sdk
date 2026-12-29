/**
 * The A2A protocol on `@a2a-js/sdk` 0.3: plain objects with a `kind` discriminator, string task
 * states, raw server events, and `A2AError` from the server entry point.
 *
 * Loaded by {@link loadProtocol} only when 0.3 is installed. It does not import types from the SDK:
 * the shapes below are local, so this file compiles whichever major is installed for development,
 * and `v0-3.test-d.ts` checks them against the 0.3 types.
 *
 * @internal
 */

import type { JSONValue } from '../types/json.js'
import { decodeBase64, encodeBase64 } from '../types/media.js'
import type { Fetch } from './origin.js'
import { cardOrigin, interfacesOnOrigin, keepTransportOnOrigin, sameOriginResolver } from './origin.js'
import type {
  A2AProtocol,
  A2AStateName,
  EventIds,
  EventSink,
  EventView,
  FileSpec,
  PartView,
  TaskView,
} from './compat.js'

/** The file of a 0.3 file part, by bytes (base64) or by URI. */
export type V03File =
  { bytes: string; mimeType?: string; name?: string } | { uri: string; mimeType?: string; name?: string }

/** A 0.3 task state. */
export type V03State =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'rejected'
  | 'auth-required'
  | 'unknown'

/** A 0.3 part. */
export type V03Part =
  { kind: 'text'; text: string } | { kind: 'data'; data: Record<string, unknown> } | { kind: 'file'; file: V03File }

/** A 0.3 message. */
export interface V03Message {
  kind: 'message'
  messageId: string
  role: 'user' | 'agent'
  parts: V03Part[]
  taskId?: string
  contextId?: string
}

/** A 0.3 task. */
export interface V03Task {
  kind: 'task'
  id: string
  contextId: string
  status: { state: V03State; message?: V03Message }
  artifacts?: { artifactId: string; parts: V03Part[] }[]
  history?: V03Message[]
}

/** A 0.3 event of a stream. */
export type V03Event =
  | V03Message
  | V03Task
  | {
      kind: 'status-update'
      taskId?: string
      contextId?: string
      status: { state: V03State; message?: V03Message }
      final?: boolean
    }
  | {
      kind: 'artifact-update'
      taskId?: string
      contextId?: string
      artifact: { artifactId: string; parts: V03Part[] }
      append?: boolean
      lastChunk?: boolean
    }

/** The `A2AError` class of `@a2a-js/sdk/server` 0.3. */
interface V03ErrorClass {
  new (...args: never[]): Error
  invalidParams(message: string): Error
  invalidRequest(message: string): Error
  unsupportedOperation(message: string): Error
}

/** The interfaces of a 0.3 agent card, the fields the client factory selects a transport from. */
interface V03Card {
  url: string
  preferredTransport?: string
  additionalInterfaces?: { url: string; transport: string }[]
}

/** A 0.3 card resolver. */
interface V03CardResolver {
  resolve(baseUrl: string, path?: string): Promise<V03Card>
}

/** The parts of a 0.3 `ClientFactory` that {@link createV03Protocol} calls. */
interface V03ClientFactory {
  readonly options?: { readonly cardResolver?: V03CardResolver }
  createFromUrl(baseUrl: string, path?: string): Promise<unknown>
  createFromAgentCard(card: V03Card): Promise<unknown>
}

/** The parts of `@a2a-js/sdk/client` 0.3 that {@link createV03Protocol} uses. */
interface V03ClientModule {
  ClientFactory: { new (): V03ClientFactory; readonly prototype: V03ClientFactory }
  DefaultAgentCardResolver: new (options?: { fetchImpl?: Fetch }) => V03CardResolver
}

/**
 * `card` without its interfaces on another origin than `origin`.
 *
 * When the main interface (`url`) is on another origin, the first interface left, in card order, becomes the
 * main one, and only the first of each transport is kept: the factory maps each transport to one URL, the
 * last listed winning, and 0.3.10 also takes an empty `url` as an address rather than skipping it.
 */
function cardOnOrigin(card: V03Card, origin: string): V03Card {
  const primary = { url: card.url, transport: card.preferredTransport ?? 'JSONRPC' }
  const kept = interfacesOnOrigin([primary, ...(card.additionalInterfaces ?? [])], origin, (entry) => entry.transport)
  if (kept.length === 1 + (card.additionalInterfaces?.length ?? 0)) return card
  if (kept[0] === primary) return { ...card, additionalInterfaces: kept.slice(1) }
  const transports = new Set<string>()
  const [main, ...others] = kept.filter((entry) => {
    const transport = entry.transport.toUpperCase()
    if (transports.has(transport)) return false
    transports.add(transport)
    return true
  })
  return { ...card, url: main!.url, preferredTransport: main!.transport, additionalInterfaces: others }
}

function textOf(parts: readonly V03Part[]): string {
  return parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])).join('\n')
}

function sink(bus: EventSink): { publish(event: unknown): void } {
  return bus as unknown as { publish(event: unknown): void }
}

/**
 * Creates the protocol object for `@a2a-js/sdk` 0.3.
 *
 * @returns The protocol
 */
export async function createV03Protocol(): Promise<A2AProtocol> {
  const server = (await import('@a2a-js/sdk/server')) as unknown as { A2AError: V03ErrorClass }
  const clientSdk = (await import('@a2a-js/sdk/client')) as unknown as V03ClientModule
  const { A2AError } = server

  function agentMessage(parts: unknown[], ids: EventIds): V03Message {
    return {
      kind: 'message',
      role: 'agent',
      messageId: globalThis.crypto.randomUUID(),
      taskId: ids.taskId,
      contextId: ids.contextId,
      parts: parts as V03Part[],
    }
  }

  return {
    major: 'v0_3',

    textPart: (text) => ({ kind: 'text', text }),
    // 0.3 types a data part as an object; Strands only builds object data parts.
    dataPart: (data) => ({ kind: 'data', data: data as Record<string, unknown> }),
    filePart: (file: FileSpec): unknown => {
      const fields = {
        ...(file.mimeType !== undefined && { mimeType: file.mimeType }),
        ...(file.name !== undefined && { name: file.name }),
      }
      if (file.bytes !== undefined) return { kind: 'file', file: { bytes: encodeBase64(file.bytes), ...fields } }
      return { kind: 'file', file: { uri: file.uri ?? '', ...fields } }
    },
    readPart: (raw): PartView | undefined => {
      const part = raw as V03Part
      switch (part.kind) {
        case 'text':
          return { type: 'text', text: part.text }
        case 'data':
          return { type: 'data', data: part.data }
        case 'file': {
          const { file } = part
          const fields = {
            ...(file.mimeType !== undefined && { mimeType: file.mimeType }),
            ...(file.name !== undefined && { name: file.name }),
          }
          if ('bytes' in file) return { type: 'file', bytes: decodeBase64(file.bytes), ...fields }
          return { type: 'file', uri: file.uri, ...fields }
        }
        default:
          return undefined
      }
    },

    invalidParams: (message) => A2AError.invalidParams(message),
    invalidRequest: (message) => A2AError.invalidRequest(message),
    unsupportedOperation: (message) => A2AError.unsupportedOperation(message),
    isA2AError: (error): error is Error => error instanceof A2AError,

    taskView: (raw): TaskView => {
      const task = raw as V03Task
      return {
        id: task.id,
        contextId: task.contextId,
        state: task.status.state as A2AStateName,
        statusParts: task.status.message?.parts ?? [],
      }
    },
    publishWorking: (bus, ids, start): void => {
      if (start.existing) {
        sink(bus).publish({ kind: 'status-update', ...ids, status: { state: 'working' }, final: false })
      } else {
        // Register the task with the ResultManager; without this, later events are ignored as "unknown task".
        sink(bus).publish({ kind: 'task', id: ids.taskId, contextId: ids.contextId, status: { state: 'working' } })
      }
    },
    publishArtifact: (bus, ids, artifact): void => {
      sink(bus).publish({
        kind: 'artifact-update',
        ...ids,
        artifact: { artifactId: artifact.artifactId, parts: artifact.parts },
        append: artifact.append,
        ...(artifact.lastChunk && { lastChunk: true }),
      })
    },
    publishCompleted: (bus, ids): void => {
      sink(bus).publish({ kind: 'status-update', ...ids, status: { state: 'completed' }, final: true })
    },
    publishInputRequired: (bus, ids, parts): void => {
      sink(bus).publish({
        kind: 'status-update',
        ...ids,
        status: { state: 'input-required', message: agentMessage(parts, ids) },
        final: true,
      })
    },
    publishFailed: (bus, ids, parts): void => {
      sink(bus).publish({
        kind: 'status-update',
        ...ids,
        status: { state: 'failed', message: agentMessage(parts, ids) },
        final: true,
      })
    },
    publishMessage: (bus, ids, parts): void => {
      sink(bus).publish(agentMessage(parts, ids))
    },
    publishStoredTask: (): void => {
      // A 0.3 stream does not need to open with the task.
    },

    createDefaultClientFactory: () => Promise.resolve(new clientSdk.ClientFactory()),
    /**
     * Resolves the card with the factory's resolver and creates the client with its `createFromAgentCard`, as
     * its `createFromUrl` does, with the card kept on its origin. A factory that overrides `createFromUrl`, or
     * has no public `options`, is used as is; its transport is still kept on the origin.
     */
    createClient: async (factory, url, cardPath): Promise<unknown> => {
      const typed = factory as V03ClientFactory
      const origin = cardOrigin(url, cardPath)
      let client: unknown
      if (typed.options === undefined || typed.createFromUrl !== clientSdk.ClientFactory.prototype.createFromUrl) {
        client = await typed.createFromUrl(url, cardPath)
      } else {
        const { DefaultAgentCardResolver } = clientSdk
        const resolver = sameOriginResolver(
          typed.options.cardResolver ?? new DefaultAgentCardResolver(),
          DefaultAgentCardResolver,
          origin
        )
        client = await typed.createFromAgentCard(cardOnOrigin(await resolver.resolve(url, cardPath), origin))
      }
      keepTransportOnOrigin(client, origin)
      return client
    },
    textRequest: (text) => ({
      message: {
        kind: 'message',
        messageId: globalThis.crypto.randomUUID(),
        role: 'user',
        parts: [{ kind: 'text', text }],
      },
    }),
    eventView: (raw): EventView => {
      const event = raw as V03Event
      switch (event.kind) {
        case 'message':
          return { kind: 'message', complete: true, text: textOf(event.parts), statusText: '' }
        case 'task': {
          const artifactText = textOf(event.artifacts?.flatMap((artifact) => artifact.parts) ?? [])
          const statusText = textOf(event.status?.message?.parts ?? [])
          return {
            kind: 'task',
            complete: true,
            text: artifactText || statusText,
            statusText,
            state: event.status.state as A2AStateName,
          }
        }
        case 'artifact-update': {
          const text = textOf(event.artifact.parts)
          return {
            kind: 'artifactUpdate',
            complete: event.lastChunk === true,
            text,
            statusText: '',
            artifact: { id: event.artifact.artifactId, append: event.append === true, text },
          }
        }
        case 'status-update': {
          const statusText = textOf(event.status.message?.parts ?? [])
          return {
            kind: 'statusUpdate',
            complete: event.status.state === 'completed',
            text: statusText,
            statusText,
            state: event.status.state as A2AStateName,
          }
        }
        default:
          return { kind: 'statusUpdate', complete: false, text: '', statusText: '' }
      }
    },
    cardToJSON: (card) => card as JSONValue,
  }
}
