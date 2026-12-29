/**
 * Checks the 0.3 shapes of `v0-3.ts` against the types of `@a2a-js/sdk` 0.3, installed for
 * development under the alias `@a2a-js/sdk-v0`. Each check is an assignment the compiler verifies.
 */

import { describe, it, expectTypeOf } from 'vitest'
import type {
  Message,
  MessageSendParams,
  Part,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk-v0'
import type { A2AError } from '@a2a-js/sdk-v0/server'
import type { V03Event, V03Message, V03Part, V03Task } from '../v0-3.js'

declare const builtPart: V03Part
declare const builtMessage: V03Message & { contextId: string; taskId: string }
declare const builtArtifactUpdate: Extract<V03Event, { kind: 'artifact-update' }> & {
  taskId: string
  contextId: string
  artifact: { parts: Part[] }
}
declare const builtStatusUpdate: Extract<V03Event, { kind: 'status-update' }> & {
  taskId: string
  contextId: string
  final: boolean
}
declare const sdkPart: Part
declare const sdkTask: Task

describe('the 0.3 shapes Strands builds', () => {
  it('are 0.3 parts, messages, requests and events', () => {
    const part: Part = builtPart
    const message: Message = builtMessage
    const request: MessageSendParams = { message: builtMessage }
    const artifactUpdate: TaskArtifactUpdateEvent = builtArtifactUpdate
    const statusUpdate: TaskStatusUpdateEvent = builtStatusUpdate
    expectTypeOf([part, message, request, artifactUpdate, statusUpdate]).toBeArray()
  })
})

describe('the 0.3 shapes Strands reads', () => {
  it('cover what the 0.3 SDK sends', () => {
    const part: V03Part = sdkPart
    const task: V03Task = sdkTask
    expectTypeOf([part, task]).toBeArray()
  })

  it('include the error factories the 0.3 path calls', () => {
    expectTypeOf<typeof A2AError.invalidParams>().toBeFunction()
    expectTypeOf<typeof A2AError.invalidRequest>().toBeFunction()
    expectTypeOf<typeof A2AError.unsupportedOperation>().toBeFunction()
  })
})
