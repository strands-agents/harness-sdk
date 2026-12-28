/**
 * Support for both `@a2a-js/sdk` majors, 0.3 and 1.x, behind one protocol object.
 *
 * The two majors name the same A2A concepts differently: a part is `{ kind: 'text', text }` in 0.3 and
 * `{ content: { $case: 'text', value } }` in 1.x, task states are strings or enums, errors live in
 * `@a2a-js/sdk/server` or `@a2a-js/sdk/errors`, and events are published raw or wrapped. The rest of
 * this module tree talks to {@link A2AProtocol} and never reads those shapes, so the Strands-facing
 * API is identical on both majors.
 *
 * The major is detected by a feature only 1.x has, never by a version string. The code for each major
 * is in its own file and loaded with a dynamic import, because a static import of a path that exists
 * in one major only fails to load on the other.
 *
 * @internal
 */

import type { JSONValue } from '../types/json.js'

/** The A2A SDK major in use. */
export type A2AMajor = 'v0_3' | 'v1'

/** A task state by its A2A name, the same on both majors. */
export type A2AStateName =
  | 'unspecified'
  | 'submitted'
  | 'working'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'input-required'
  | 'rejected'
  | 'auth-required'

/** A part as Strands reads it. */
export type PartView =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'data'; readonly data: unknown }
  | ({ readonly type: 'file' } & FileSpec)

/** The fields of a file part, as bytes or as a URI. */
export interface FileSpec {
  readonly bytes?: Uint8Array
  readonly uri?: string
  readonly mimeType?: string
  readonly name?: string
}

/** A stored task as Strands reads it. */
export interface TaskView {
  readonly id: string
  readonly contextId: string
  readonly state: A2AStateName | undefined
  /** The parts of the status message, raw. */
  readonly statusParts: readonly unknown[]
}

/** A streaming event as `A2AAgent` reads it. */
export interface EventView {
  readonly kind: 'message' | 'task' | 'artifactUpdate' | 'statusUpdate'
  /** Whether the event carries a complete response, so the result can be built from it. */
  readonly complete: boolean
  /** The response text the event carries. */
  readonly text: string
  /** The task state, for a task or a status update. */
  readonly state?: A2AStateName
  /** The text of the status message, for a task or a status update. */
  readonly statusText: string
  /** The artifact chunk, for an artifact update. */
  readonly artifact?: { readonly id: string; readonly append: boolean; readonly text: string }
}

/** Where an event belongs. */
export interface EventIds {
  readonly taskId: string
  readonly contextId: string
}

/** The event bus of the request handler, which takes raw events of either major. */
export interface EventSink {
  publish(event: never): void
}

/** What differs between the two A2A SDK majors. */
export interface A2AProtocol {
  readonly major: A2AMajor

  // Parts
  textPart(text: string): unknown
  dataPart(data: JSONValue): unknown
  filePart(file: FileSpec): unknown
  readPart(part: unknown): PartView | undefined

  // Errors
  invalidParams(message: string): Error
  invalidRequest(message: string): Error
  unsupportedOperation(message: string): Error
  isA2AError(error: unknown): error is Error

  // Server
  taskView(task: unknown): TaskView
  /** Starts a task, or moves a stored task to `working`; `userMessage` is the raw message of a new task. */
  publishWorking(bus: EventSink, ids: EventIds, start: { existing: boolean; userMessage: unknown }): void
  publishArtifact(
    bus: EventSink,
    ids: EventIds,
    artifact: { artifactId: string; parts: unknown[]; append: boolean; lastChunk: boolean }
  ): void
  publishCompleted(bus: EventSink, ids: EventIds): void
  publishInputRequired(bus: EventSink, ids: EventIds, parts: unknown[]): void
  /**
   * Ends a task as `failed`. Absent on 1.x, whose request handler fails the task under its own id when
   * the executor rejects.
   */
  readonly publishFailed?: (bus: EventSink, ids: EventIds, parts: unknown[]) => void
  publishMessage(bus: EventSink, ids: EventIds, parts: unknown[]): void
  /** Opens a stream with a stored task before its status changes, where the major requires it. */
  publishStoredTask(bus: EventSink, task: unknown): void
  /** Adapts the card the server built, which has the 1.x shape, to what the major serves. */
  adaptCard(card: object): void

  // Client
  /** A client factory that also reaches the other major's peers. */
  createDefaultClientFactory(): Promise<unknown>
  /** Creates a client from the card at `url`, through a client factory of the installed major. */
  createClient(factory: unknown, url: string, cardPath?: string): Promise<unknown>
  textRequest(text: string): unknown
  eventView(event: unknown): EventView
  cardToJSON(card: unknown): JSONValue
}

/**
 * Adds the top-level fields a 0.3 client reads (`url`, `protocolVersion`, `preferredTransport`) to a card
 * built in the 1.x shape. The interface list keeps its 0.3 entry only: a 1.x client prefers that list,
 * and a 0.3 server does not speak 1.0. Safe to call again. It reads no SDK code, so {@link A2AServer} can
 * call it in its constructor, before the protocol is loaded.
 *
 * @param card - The card to adapt in place
 */
export function adaptCardForV03(card: object): void {
  const typed = card as { supportedInterfaces: { url: string; protocolVersion: string }[] }
  typed.supportedInterfaces = typed.supportedInterfaces.filter((entry) => entry.protocolVersion === '0.3')
  Object.assign(card, {
    url: typed.supportedInterfaces[0]?.url ?? '',
    protocolVersion: '0.3.0',
    preferredTransport: 'JSONRPC',
  })
}

let loading: Promise<A2AProtocol> | undefined
let loaded: A2AProtocol | undefined

/**
 * Detects the installed `@a2a-js/sdk` major and loads the code for it. Safe to call repeatedly.
 *
 * @returns The protocol for the installed major
 * @throws Error when `@a2a-js/sdk` is not installed
 */
export function loadProtocol(): Promise<A2AProtocol> {
  loading ??= detect().then(
    (protocol) => (loaded = protocol),
    (error: unknown) => {
      loading = undefined
      throw error
    }
  )
  return loading
}

/**
 * The protocol for the installed major, once {@link loadProtocol} has resolved.
 *
 * @returns The protocol
 * @throws Error when it has not been loaded yet
 */
export function protocol(): A2AProtocol {
  if (loaded === undefined) {
    throw new Error('the A2A protocol is not loaded yet, await loadProtocol() first')
  }
  return loaded
}

async function detect(): Promise<A2AProtocol> {
  let sdk: Record<string, unknown>
  try {
    sdk = await import('@a2a-js/sdk')
  } catch (cause) {
    throw new Error('the A2A module needs the optional peer dependency @a2a-js/sdk, install it with npm', { cause })
  }
  // `TaskState` is an enum that only the 1.x entry point exports; 0.3 exports types and constants.
  if ('TaskState' in sdk) {
    return (await import('./v1.js')).createV1Protocol()
  }
  return (await import('./v0-3.js')).createV03Protocol()
}
