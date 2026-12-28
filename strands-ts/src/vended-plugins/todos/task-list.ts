/**
 * A task list persisted through {@link Storage}.
 *
 * The backend is what distinguishes one agent tracking its own plan from a team sharing one list:
 * the private list writes to the agent's own `appState`, a shared list writes to a backend every
 * member holds a reference to. The item model and the rules over it are the same either way.
 *
 * Mutations are serialized per instance, so two members changing different tasks at the same time
 * cannot overwrite each other with a stale snapshot of the list. Two members changing the *same*
 * task still both land; a caller that passes what it read guards against that — see `update`.
 */

import { renderTask, stateOf, UNASSIGNED } from './task.js'
import type { Storage } from '../../storage/storage.js'
import type { Task, TaskExpectation, TaskInput, TaskPatch } from './task.js'

/** Shown by `render()` when the list holds nothing. */
const EMPTY_MESSAGE = 'The task list is empty.'

/** Configuration for {@link TaskList}. */
export interface TaskListConfig {
  /** Backend the list is persisted to. */
  storage: Storage
  /** Key the list is stored under. */
  key: string
  /**
   * Whether several members share the list, which makes each task's id and owner worth rendering.
   * Defaults to `false`.
   */
  shared?: boolean
}

/**
 * A list of {@link Task}s over a {@link Storage} backend.
 *
 * @internal
 */
export class TaskList {
  private readonly _storage: Storage
  private readonly _key: string
  private readonly _shared: boolean
  private _writes: Promise<unknown> = Promise.resolve()

  /**
   * @param config - Backend, key, and rendering options. See {@link TaskListConfig}.
   */
  constructor(config: TaskListConfig) {
    this._storage = config.storage
    this._key = config.key
    this._shared = config.shared ?? false
  }

  /**
   * Reads the list.
   *
   * @returns Every task, in the order it was added
   */
  async list(): Promise<Task[]> {
    const bytes = await this._storage.read(this._key)
    if (bytes === null) {
      return []
    }
    const stored: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return Array.isArray(stored) ? stored.map((entry, index) => toStoredTask(entry, index)) : []
  }

  /**
   * Adds a task to the list.
   *
   * @param input - The task to add
   * @returns The stored task, with the id assigned to it
   * @throws Error if the content is empty or a dependency names an unknown task
   */
  async create(input: TaskInput): Promise<Task> {
    return this._mutate((tasks) => {
      const task = toTask(input, nextId(tasks))
      for (const dependency of task.dependsOn) {
        if (!tasks.some((candidate) => candidate.id === dependency)) {
          throw new Error(`depends_on=<${dependency}> | no such task`)
        }
      }
      return { tasks: [...tasks, task], result: task }
    })
  }

  /**
   * Changes a task's status or owner.
   *
   * @param id - Id of the task to change
   * @param patch - Fields to change
   * @param expected - What the caller read off the list, refused if the task has moved on since
   * @returns The updated task
   * @throws Error if no task has that id, the task is no longer as the caller read it, or the task
   *   is started while still blocked
   */
  async update(id: string, patch: TaskPatch, expected: TaskExpectation = {}): Promise<Task> {
    return this._mutate((tasks) => {
      const updated = { ...taskToChange(tasks, id, patch, expected), ...patch }
      return { tasks: tasks.map((candidate) => (candidate.id === id ? updated : candidate)), result: updated }
    })
  }

  /**
   * Replaces the whole list, the way a single agent rewrites its own plan each time it reports one.
   *
   * @param inputs - The tasks the list now holds
   * @returns The stored tasks
   * @throws Error if any content is empty
   */
  async replace(inputs: TaskInput[]): Promise<Task[]> {
    return this._mutate(() => {
      const tasks = inputs.map((input, index) => toTask(input, `task-${index + 1}`))
      return { tasks, result: tasks }
    })
  }

  /** Empties the list, removing it from the backend. */
  async clear(): Promise<void> {
    await this._mutate(() => ({ tasks: [], result: undefined }))
  }

  /**
   * Renders the list for the model, with each task's derived state, owner, and blockers.
   *
   * @returns One line per task, or a note that the list is empty
   */
  async render(): Promise<string> {
    return this.renderTasks(await this.list())
  }

  /**
   * Renders tasks already read, for a caller that needs the list itself as well as its rendering.
   *
   * @param tasks - The tasks to render, as returned by `list()`
   * @returns One line per task, or a note that the list is empty
   */
  renderTasks(tasks: Task[]): string {
    if (tasks.length === 0) {
      return EMPTY_MESSAGE
    }
    return tasks.map((task) => renderTask(task, { blockers: blockersOf(task, tasks), shared: this._shared })).join('\n')
  }

  /** Reads, changes, and writes the list as one step, so concurrent mutations cannot lose a write. */
  private _mutate<TResult>(change: (tasks: Task[]) => { tasks: Task[]; result: TResult }): Promise<TResult> {
    const mutation = this._writes.then(async () => {
      const { tasks, result } = change(await this.list())
      await this._store(tasks)
      return result
    })
    // A rejected mutation must not poison the queue for the mutations behind it.
    this._writes = mutation.catch(() => undefined)
    return mutation
  }

  private async _store(tasks: Task[]): Promise<void> {
    if (tasks.length === 0) {
      await this._storage.delete(this._key)
      return
    }
    await this._storage.write(this._key, new TextEncoder().encode(JSON.stringify(tasks)))
  }
}

/**
 * Ids of a task's dependencies that have not completed.
 *
 * @internal
 * @param task - The task to check
 * @param tasks - The list it belongs to
 * @returns The blocking ids, in dependency order
 */
export function blockersOf(task: Task, tasks: Task[]): string[] {
  return task.dependsOn.filter((id) => tasks.find((candidate) => candidate.id === id)?.status !== 'completed')
}

/** Finds the task a change names and rejects the change the list cannot take. */
function taskToChange(tasks: Task[], id: string, patch: TaskPatch, expected: TaskExpectation): Task {
  const task = tasks.find((candidate) => candidate.id === id)
  if (!task) {
    throw new Error(`task_id=<${id}> | no such task`)
  }
  const blockers = blockersOf(task, tasks)
  const stale = staleness(task, expected, blockers)
  if (stale) {
    throw new Error(`task_id=<${id}> | ${stale} | the list has moved on since you read it`)
  }
  if (patch.status === 'in_progress' && blockers.length > 0) {
    throw new Error(`task_id=<${id}> | cannot start a blocked task`)
  }
  return task
}

/**
 * How the stored task differs from what the caller read, in the words the list rendered it in.
 *
 * Serialized writes keep two members from losing each other's changes to different tasks; they do
 * nothing for two members claiming the same one, where both writes land and the second quietly
 * takes it from the first. Only the caller knows what it read, so only the caller can say it.
 */
function staleness(task: Task, expected: TaskExpectation, blockers: string[]): string {
  const state = stateOf(task, blockers)
  const owner = task.assignee ?? null
  const differences = [
    expected.status !== undefined && expected.status !== state ? `it is ${state}, not ${expected.status}` : '',
    expected.assignee !== undefined && expected.assignee !== owner
      ? `it is held by ${ownerName(owner)}, not ${ownerName(expected.assignee)}`
      : '',
  ]
  return differences.filter(Boolean).join(' and ')
}

/** Names an owner the way the list renders it, so a caller can match the two up. */
function ownerName(assignee: string | null): string {
  return assignee === null ? UNASSIGNED : `@${assignee}`
}

/** Builds a stored task from caller input, rejecting what the list cannot hold. */
function toTask(input: TaskInput, id: string): Task {
  const content = input.content.trim()
  if (!content) {
    throw new Error('content | must be a non-empty string')
  }
  return {
    id,
    content,
    status: input.status ?? 'pending',
    dependsOn: [...(input.dependsOn ?? [])],
    ...(input.activeForm !== undefined && { activeForm: input.activeForm }),
    ...(input.assignee !== undefined && { assignee: input.assignee }),
  }
}

/** Reads back one stored entry, filling in fields a session written by an older list lacks. */
function toStoredTask(entry: unknown, index: number): Task {
  const stored = (entry ?? {}) as Partial<Task>
  return {
    id: stored.id ?? `task-${index + 1}`,
    content: stored.content ?? '',
    status: stored.status ?? 'pending',
    dependsOn: stored.dependsOn ?? [],
    ...(stored.activeForm !== undefined && { activeForm: stored.activeForm }),
    ...(stored.assignee !== undefined && { assignee: stored.assignee }),
  }
}

/** The next free `task-N` id, continuing past the ids already in the list. */
function nextId(tasks: Task[]): string {
  const used = tasks.map((task) => Number.parseInt(task.id.replace('task-', ''), 10)).filter(Number.isFinite)
  return `task-${Math.max(0, ...used) + 1}`
}
