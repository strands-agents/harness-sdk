/**
 * The A2A protocol on `@a2a-js/sdk` 1.x: protobuf-typed objects, parts as a `content.$case` oneof,
 * enum task states and roles, wrapped server events, and the 0.3 compat layer of the SDK.
 *
 * Loaded by {@link loadProtocol} only when 1.x is installed.
 *
 * @internal
 */

// Namespace imports, read by property, because a bundler that follows this file for an app on 0.3 fails
// on a missing named import and only warns on a missing member of a namespace. webpack 5 and ncc also
// reject a member read straight off the namespace binding, so each namespace is bound to a local constant
// below and read through that. `@a2a-js/sdk/errors` has no 0.3 counterpart, so it is imported inside
// `createV1Protocol`.
import * as sdkNamespace from '@a2a-js/sdk'
import type {
  AgentCard,
  Artifact,
  Message,
  Part,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskStatus,
} from '@a2a-js/sdk'
import type { TaskState } from '@a2a-js/sdk'
import * as clientNamespace from '@a2a-js/sdk/client'
import type { Client, ClientFactory } from '@a2a-js/sdk/client'
import * as serverNamespace from '@a2a-js/sdk/server'
import type { ExecutionEventBus } from '@a2a-js/sdk/server'
import type { JSONValue } from '../types/json.js'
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
import { cardOrigin, interfacesOnOrigin, keepTransportOnOrigin, sameOriginResolver } from './origin.js'

const sdk = sdkNamespace
const clientSdk = clientNamespace
const serverSdk = serverNamespace

/** The bytes type of a raw part, `Buffer` in the 1.x SDK. */
type RawBytes = Extract<NonNullable<Part['content']>, { $case: 'raw' }>['value']

/** Builds a 1.x `Part` from its content, filling the fields the protobuf type requires. */
function newPart(content: Part['content'], fields: { filename?: string; mediaType?: string } = {}): Part {
  return { content, metadata: undefined, filename: fields.filename ?? '', mediaType: fields.mediaType ?? '' }
}

/**
 * Wraps bytes the way the 1.x SDK types a raw part. The SDK reads and writes `Buffer` itself, so a
 * runtime without the `Buffer` global cannot carry raw parts whatever this module does.
 */
function toRaw(bytes: Uint8Array): RawBytes {
  if (globalThis.Buffer === undefined) {
    throw new Error(
      'A2A raw file parts need the global `Buffer`, which @a2a-js/sdk 1.x uses to encode bytes. ' +
        'Install a Buffer polyfill before sending images, audio, video or documents as bytes in this runtime.'
    )
  }
  return globalThis.Buffer.from(bytes)
}

function textOf(parts: readonly Part[]): string {
  return parts.flatMap((part) => (part.content?.$case === 'text' ? [part.content.value] : [])).join('\n')
}

/** Builds a task status stamped with the current time. */
function newStatus(state: TaskState, message?: Message): TaskStatus {
  return { state, message, timestamp: new Date().toISOString() }
}

/** Builds an agent message, filling the fields the protobuf type requires. */
function newAgentMessage(parts: Part[], ids: EventIds): Message {
  return {
    messageId: globalThis.crypto.randomUUID(),
    contextId: ids.contextId,
    taskId: ids.taskId,
    role: sdk.Role.ROLE_AGENT,
    parts,
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  }
}

/** Builds an artifact, filling the fields the protobuf type requires. */
function newArtifact(artifactId: string, parts: Part[]): Artifact {
  return { artifactId, name: '', description: '', parts, metadata: undefined, extensions: [] }
}

/** Builds a task with no artifacts; the request handler merges history and artifacts with the stored task. */
function newTask(ids: EventIds, status: TaskStatus, history: Message[] = []): Task {
  return { id: ids.taskId, contextId: ids.contextId, status, artifacts: [], history, metadata: undefined }
}

/** The state's name as Strands reports it: `TASK_STATE_INPUT_REQUIRED` as `input-required`. */
function stateName(state: TaskState | undefined): A2AStateName | undefined {
  if (state === undefined) return undefined
  return sdk.taskStateToJSON(state).replace('TASK_STATE_', '').toLowerCase().replaceAll('_', '-') as A2AStateName
}

function bus(sink: EventSink): ExecutionEventBus {
  return sink as unknown as ExecutionEventBus
}

/**
 * Reads pre-1.0 interfaces below 0.3 (the 0.2.0 that Strands servers up to 1.29.0 declare) as 0.3. The SDK
 * only sends 0.3 JSON-RPC to [0.3, 1.0) and sends a 0.2.x server the 1.0 methods, which it answers with
 * "Method not found". 0.2 and 0.3 share the methods Strands uses.
 */
function readPre03AsV03(card: AgentCard): AgentCard {
  return {
    ...card,
    supportedInterfaces: card.supportedInterfaces.map((iface) =>
      /^0\.[0-2](\.|$)/.test(iface.protocolVersion) ? { ...iface, protocolVersion: '0.3' } : iface
    ),
  }
}

/** `card` without its interfaces that are not on `origin`. */
function keepCardOnOrigin(card: AgentCard, origin: string): AgentCard {
  const kept = interfacesOnOrigin(card.supportedInterfaces, origin, (entry) => entry.protocolBinding)
  return kept.length === card.supportedInterfaces.length ? card : { ...card, supportedInterfaces: kept }
}

/**
 * The card to hand `createFromAgentCard`, which runs it through the factory's resolver again. The SDK's
 * resolver reads any card with security schemes as protobuf JSON, so a card it already normalized would come
 * back with empty schemes; the protobuf JSON of that card comes back as the same card.
 * shortcut: tied to `normalizeAgentCard` of 1.1 to 1.3; drop it once the SDK normalizes a card idempotently.
 */
function asFetched(card: AgentCard): AgentCard {
  return Object.keys(card.securitySchemes ?? {}).length === 0 ? card : (sdk.AgentCard.toJSON(card) as AgentCard)
}

/**
 * Creates a client from the card at `url` with the user's own factory, which stays the one that builds it.
 *
 * - A factory with public `options` and the SDK's `createFromUrl` (whatever its `createFromAgentCard`):
 *   the card is resolved here with the factory's card resolver, whose fetch is kept on the card's origin
 *   when it is the SDK's, then read with {@link readPre03AsV03} and stripped of interfaces on another
 *   origin; the factory's own `createFromAgentCard`, an override included, creates the client from it.
 * - A factory that overrides `createFromUrl` (on its class or on the instance), or a duck-typed stand-in
 *   without public `options`: its `createFromUrl` is called as is. It fetches the card itself, so neither
 *   the card check nor the 0.2 fix applies.
 *
 * Either way the transport of the client returned is kept on the origin, when it has the SDK's fetch hook.
 */
async function createClient(factory: ClientFactory, url: string, cardPath?: string): Promise<Client> {
  const origin = cardOrigin(url, cardPath)
  const { options } = factory
  let client: Client
  if (options === undefined || factory.createFromUrl !== clientSdk.ClientFactory.prototype.createFromUrl) {
    client = await factory.createFromUrl(url, cardPath)
  } else {
    const resolver = sameOriginResolver(
      options.cardResolver ?? new clientSdk.DefaultAgentCardResolver(),
      clientSdk.DefaultAgentCardResolver,
      origin
    )
    const resolved: unknown = await resolver.resolve(url, cardPath)
    if (!Array.isArray((resolved as Partial<AgentCard> | null)?.supportedInterfaces)) {
      throw new Error('The A2A card resolver returned a card without supportedInterfaces, which @a2a-js/sdk 1.x needs')
    }
    const card = keepCardOnOrigin(readPre03AsV03(resolved as AgentCard), origin)
    client = await factory.createFromAgentCard(asFetched(card))
  }
  keepTransportOnOrigin(client, origin)
  return client
}

/**
 * Loads `@a2a-js/sdk/errors`, a path 0.3 does not export. The `try` makes esbuild report the path as a
 * warning, not an error, when an app on 0.3 bundles this file without ever running it.
 */
async function loadErrors(): Promise<typeof import('@a2a-js/sdk/errors')> {
  try {
    return await import('@a2a-js/sdk/errors')
  } catch (cause) {
    throw new Error('the A2A module could not load @a2a-js/sdk/errors', { cause })
  }
}

/**
 * Creates the protocol object for `@a2a-js/sdk` 1.x.
 *
 * @returns The protocol
 */
export async function createV1Protocol(): Promise<A2AProtocol> {
  const errors = await loadErrors()
  return {
    major: 'v1',

    textPart: (text) => newPart({ $case: 'text', value: text }),
    dataPart: (data) => newPart({ $case: 'data', value: data }),
    filePart: (file: FileSpec): unknown => {
      const fields = { filename: file.name ?? '', mediaType: file.mimeType ?? '' }
      if (file.bytes !== undefined) return newPart({ $case: 'raw', value: toRaw(file.bytes) }, fields)
      return newPart({ $case: 'url', value: file.uri ?? '' }, fields)
    },
    readPart: (raw): PartView | undefined => {
      const part = raw as Part
      const content = part.content
      const fields = {
        ...(part.mediaType !== '' && { mimeType: part.mediaType }),
        ...(part.filename !== '' && { name: part.filename }),
      }
      switch (content?.$case) {
        case 'text':
          return { type: 'text', text: content.value }
        case 'data':
          return { type: 'data', data: content.value }
        case 'raw':
          return { type: 'file', bytes: new Uint8Array(content.value), ...fields }
        case 'url':
          return { type: 'file', uri: content.value, ...fields }
        default:
          return undefined
      }
    },

    invalidParams: (message) => new errors.RequestMalformedError(message),
    // A RequestMalformedError is -32602 on the wire; the JSON-RPC subclass lets the envelope code stay -32600, as on 0.3.
    invalidRequest: (message) =>
      new errors.JsonRpcRequestMalformedError({ message, envelopeCode: errors.A2A_ERROR_CODE.INVALID_REQUEST }),
    unsupportedOperation: (message) => new errors.UnsupportedOperationError(message),
    isA2AError: (error): error is Error => error instanceof errors.A2AError,

    taskView: (raw): TaskView => {
      const task = raw as Task
      return {
        id: task.id,
        contextId: task.contextId,
        state: stateName(task.status?.state),
        statusParts: task.status?.message?.parts ?? [],
      }
    },
    publishWorking: (sink, ids, start): void => {
      // A stream must open with a `task` event, also for a stored task, which the handler merges. A
      // new task carries the user message in its history so a client told it started sees the request.
      const history = start.existing ? [] : [start.userMessage as Message]
      bus(sink).publish(serverSdk.AgentEvent.task(newTask(ids, newStatus(sdk.TaskState.TASK_STATE_WORKING), history)))
    },
    publishArtifact: (sink, ids, artifact): void => {
      bus(sink).publish(
        serverSdk.AgentEvent.artifactUpdate({
          ...ids,
          artifact: newArtifact(artifact.artifactId, artifact.parts as Part[]),
          append: artifact.append,
          lastChunk: artifact.lastChunk,
          metadata: undefined,
        })
      )
    },
    publishCompleted: (sink, ids): void => {
      bus(sink).publish(
        serverSdk.AgentEvent.statusUpdate({
          ...ids,
          status: newStatus(sdk.TaskState.TASK_STATE_COMPLETED),
          metadata: undefined,
        })
      )
    },
    publishInputRequired: (sink, ids, parts): void => {
      const message = newAgentMessage(parts as Part[], ids)
      bus(sink).publish(
        serverSdk.AgentEvent.statusUpdate({
          ...ids,
          status: newStatus(sdk.TaskState.TASK_STATE_INPUT_REQUIRED, message),
          metadata: undefined,
        })
      )
    },
    publishMessage: (sink, ids, parts): void => {
      bus(sink).publish(serverSdk.AgentEvent.message(newAgentMessage(parts as Part[], ids)))
    },
    publishStoredTask: (sink, task): void => {
      bus(sink).publish(serverSdk.AgentEvent.task(task as Task))
    },

    createDefaultClientFactory: (): Promise<unknown> => {
      const legacyCompat = { enabled: true }
      return Promise.resolve(
        new clientSdk.ClientFactory(
          clientSdk.ClientFactoryOptions.createFrom(clientSdk.ClientFactoryOptions.default, {
            cardResolver: new clientSdk.DefaultAgentCardResolver({ legacyCompat }),
            transports: [
              new clientSdk.JsonRpcTransportFactory({ legacyCompat }),
              new clientSdk.RestTransportFactory({ legacyCompat }),
            ],
          })
        )
      )
    },
    createClient: (factory, url, cardPath) => createClient(factory as ClientFactory, url, cardPath),
    textRequest: (text): SendMessageRequest => ({
      tenant: '',
      message: {
        messageId: globalThis.crypto.randomUUID(),
        contextId: '',
        taskId: '',
        role: sdk.Role.ROLE_USER,
        parts: [newPart({ $case: 'text', value: text })],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    }),
    eventView: (raw): EventView => {
      const payload = (raw as StreamResponse).payload
      switch (payload?.$case) {
        case 'message':
          return { kind: 'message', complete: true, text: textOf(payload.value.parts), statusText: '' }
        case 'task': {
          const { artifacts, status } = payload.value
          const artifactText = textOf(artifacts.flatMap((artifact) => artifact.parts))
          const statusText = textOf(status?.message?.parts ?? [])
          const state = stateName(status?.state)
          // A task that stopped for another reason (input-required) keeps the message that says why.
          const text =
            state === 'completed'
              ? artifactText || statusText
              : [artifactText, statusText].filter((chunk) => chunk !== '').join('\n')
          return { kind: 'task', complete: true, text, statusText, ...(state !== undefined && { state }) }
        }
        case 'artifactUpdate': {
          const { artifact, append, lastChunk } = payload.value
          const text = textOf(artifact?.parts ?? [])
          return {
            kind: 'artifactUpdate',
            complete: lastChunk,
            text,
            statusText: '',
            ...(artifact !== undefined && { artifact: { id: artifact.artifactId, append, text } }),
          }
        }
        case 'statusUpdate': {
          const status = payload.value.status
          const statusText = textOf(status?.message?.parts ?? [])
          const state = stateName(status?.state)
          return {
            kind: 'statusUpdate',
            complete: status?.state === sdk.TaskState.TASK_STATE_COMPLETED,
            text: statusText,
            statusText,
            ...(state !== undefined && { state }),
          }
        }
        default:
          return { kind: 'statusUpdate', complete: false, text: '', statusText: '' }
      }
    },
    cardToJSON: (card) => sdk.AgentCard.toJSON(card as AgentCard) as JSONValue,
  }
}
