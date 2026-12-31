/**
 * The task-list item model, shared by every store the {@link Todos} plugin runs over.
 *
 * One agent tracking its own plan and a team dividing work between members keep the same thing: a
 * list of tasks with a status the model maintains and periodically re-reads. The fields beyond that
 * are optional, and a store that does not track them keeps them out of the model-facing schema.
 */

import { z } from 'zod'

/** Status vocabulary, shared across every task list so the model sees one language. */
export const taskStatusSchema = z.enum(['pending', 'in_progress', 'completed'])

/** How far along a task is. `blocked` is derived from dependencies, never stored. */
export type TaskStatus = z.infer<typeof taskStatusSchema>

/** Status vocabulary a caller asserts in: what the list rendered, including the derived `blocked`. */
export const taskStateSchema = z.enum([...taskStatusSchema.options, 'blocked'])

/** The state a task renders as, which is what a caller has read and can assert against. */
export type TaskState = z.infer<typeof taskStateSchema>

/** Rendered when a shared task has no owner, and the word a caller asserts that state with. */
export const UNASSIGNED = 'unassigned'

/** One entry in a task list. */
export interface Task {
  /** Stable identifier, assigned by the store. Dependencies and assignment refer to it. */
  id: string
  /** The task, imperative: `'Run tests'`. */
  content: string
  /** How far along it is. */
  status: TaskStatus
  /** Present-continuous label shown while in progress: `'Running tests'`. */
  activeForm?: string
  /** Member that owns it, on a store that tracks assignment. */
  assignee?: string
  /** Ids that must reach `completed` before this task can start. */
  dependsOn: string[]
}

/** Fields a caller may set when adding a task. */
export interface TaskInput {
  content: string
  status?: TaskStatus
  activeForm?: string
  assignee?: string
  dependsOn?: string[]
}

/** Fields a caller may change on an existing task. */
export interface TaskPatch {
  status?: TaskStatus
  assignee?: string
}

/**
 * What a caller read off the list, checked against the stored task before a change is applied.
 *
 * Stated in the vocabulary the list renders rather than in a revision the caller has to carry
 * between calls, so asserting it costs nothing but repeating what it just read.
 */
export interface TaskExpectation {
  /** State the caller read, including the derived `blocked`. */
  status?: TaskState
  /** Owner the caller read, or `null` for unassigned. */
  assignee?: string | null
}

/** How to render a task line. */
export interface RenderOptions {
  /** Ids this task waits on that have not completed. */
  blockers: string[]
  /**
   * Whether several members share the list. A shared task is addressed by id and owned by a member,
   * so both are rendered; on one agent's own list every task is its own and neither is.
   */
  shared: boolean
}

/** Renders one task as a list line, including the state a store derives rather than stores. */
export function renderTask(task: Task, options: RenderOptions): string {
  const label = task.status === 'in_progress' && task.activeForm ? task.activeForm : task.content
  const owner = ownerOf(task, options.shared)
  const waiting = options.blockers.length > 0 ? ` (waiting on ${options.blockers.join(', ')})` : ''
  return `  ${options.shared ? `${task.id} ` : ''}[${stateOf(task, options.blockers)}]${owner} ${label}${waiting}`
}

/**
 * The state a task is in, deriving `blocked` from its unmet dependencies.
 *
 * @internal
 * @param task - The task to read
 * @param blockers - Ids it waits on that have not completed, as returned by `blockersOf`
 * @returns The state the list renders for it
 */
export function stateOf(task: Task, blockers: string[]): TaskState {
  return task.status === 'pending' && blockers.length > 0 ? 'blocked' : task.status
}

/** Who owns a shared task, naming the unowned ones so a member can find work to claim. */
function ownerOf(task: Task, shared: boolean): string {
  if (task.assignee) {
    return ` @${task.assignee}`
  }
  return shared ? ` ${UNASSIGNED}` : ''
}
