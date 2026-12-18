/**
 * Builders for A2A 1.x protocol objects, whose protobuf types require every field.
 */

import { Role, TaskState } from '@a2a-js/sdk'
import type { Message, Part, StreamResponse, Task } from '@a2a-js/sdk'
import { RequestContext, ServerCallContext } from '@a2a-js/sdk/server'

/** A file part carrying bytes. */
export function rawPart(bytes: Uint8Array, mediaType: string, filename = ''): Part {
  return { content: { $case: 'raw', value: globalThis.Buffer.from(bytes) }, metadata: undefined, filename, mediaType }
}

/** A file part carrying a URL. */
export function urlPart(url: string, mediaType = '', filename = ''): Part {
  return { content: { $case: 'url', value: url }, metadata: undefined, filename, mediaType }
}

/** A message with the given parts and role. */
export function newMessage(
  messageId: string,
  parts: Part[],
  fields: { role?: Role; taskId?: string; contextId?: string } = {}
): Message {
  return {
    messageId,
    contextId: fields.contextId ?? '',
    taskId: fields.taskId ?? '',
    role: fields.role ?? Role.ROLE_USER,
    parts,
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  }
}

/** A task in the given state, optionally with a status message. */
export function newTask(id: string, contextId: string, state: TaskState, message?: Message): Task {
  return {
    id,
    contextId,
    status: { state, message, timestamp: undefined },
    artifacts: [],
    history: [],
    metadata: undefined,
  }
}

/** The request context the request handler builds for a user message, with no stored task unless given. */
export function newRequestContext(
  message: Message,
  options: { taskId?: string; contextId?: string; task?: Task } = {}
): RequestContext {
  const taskId = options.taskId ?? message.taskId
  const contextId = options.contextId ?? message.contextId
  return new RequestContext(
    { tenant: '', message: { ...message, taskId, contextId }, configuration: undefined, metadata: undefined },
    taskId,
    contextId,
    new ServerCallContext(),
    options.task
  )
}

/** A task state as a stream event the client receives. */
export function taskStreamResponse(task: Task): StreamResponse {
  return { payload: { $case: 'task', value: task } }
}

export { TaskState, Role }
