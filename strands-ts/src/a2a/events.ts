/**
 * A2A-specific stream events yielded by A2AAgent.stream().
 */

import type { Client } from '@a2a-js/sdk/client'
import { StreamEvent } from '../hooks/events.js'
import type { AgentResultEvent } from '../hooks/events.js'

/** The item type of an async generator. */
type StreamItem<T> = T extends AsyncGenerator<infer Item, unknown, unknown> ? Item : never

/**
 * Raw A2A protocol event received during streaming, as the installed `@a2a-js/sdk` yields it.
 *
 * With 1.x it is a `StreamResponse` whose `payload` is one of a Message, a Task, a
 * TaskStatusUpdateEvent or a TaskArtifactUpdateEvent. With 0.3 it is one of those four objects,
 * discriminated by `kind`. The type is derived from the client's `sendMessageStream`, which both
 * majors export, so it names the shape of whichever major the project installs.
 */
export type A2AEventData = StreamItem<ReturnType<Client['sendMessageStream']>>

/**
 * Event wrapping a raw A2A protocol streaming event.
 *
 * Yielded by `A2AAgent.stream()` for each event received from the remote agent.
 * The `event` property contains the raw event of the installed `@a2a-js/sdk`. With 1.x it is a
 * `StreamResponse`, discriminated by `payload.$case`:
 * - `'message'` — A2A Message
 * - `'task'` — A2A Task
 * - `'statusUpdate'` — TaskStatusUpdateEvent
 * - `'artifactUpdate'` — TaskArtifactUpdateEvent
 *
 * With 0.3 it is the event itself, discriminated by `kind` (`'message'`, `'task'`, `'status-update'`
 * or `'artifact-update'`).
 */
export class A2AStreamUpdateEvent extends StreamEvent {
  readonly type = 'a2aStreamUpdateEvent' as const
  readonly event: A2AEventData

  constructor(event: A2AEventData) {
    super()
    this.event = event
  }

  toJSON(): Pick<A2AStreamUpdateEvent, 'type' | 'event'> {
    return { type: this.type, event: this.event }
  }
}

/**
 * Event triggered as the final event in the A2A agent stream.
 * Wraps the agent result containing the stop reason and last message.
 */
export class A2AResultEvent extends StreamEvent {
  readonly type = 'a2aResultEvent' as const
  readonly result: AgentResultEvent['result']

  constructor(data: Pick<AgentResultEvent, 'result'>) {
    super()
    this.result = data.result
  }

  toJSON(): Pick<A2AResultEvent, 'type' | 'result'> {
    return { type: this.type, result: this.result }
  }
}

/**
 * Union of all events yielded by `A2AAgent.stream()`.
 *
 * Includes raw A2A protocol events ({@link A2AStreamUpdateEvent}) and the final
 * result event ({@link A2AResultEvent}).
 */
export type A2AStreamEvent = A2AStreamUpdateEvent | A2AResultEvent
