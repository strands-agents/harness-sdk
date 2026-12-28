/**
 * Todos plugin for maintaining a structured task list across a multi-step run.
 *
 * The tools write the current list through {@link Storage}; an internal {@link ContextInjector}
 * re-renders that list at intervals, so the agent keeps its plan in view without restating it.
 *
 * The backend is what scopes the list. By default it is the agent's own `appState`, so the list is
 * private to the agent and persists with the session. Point `storage` at a shared backend and the
 * same plugin keeps a list several agents read and write — which is how a team divides work.
 *
 * A shared list also wants a different write shape: `todo_write` replaces the list whole, which is
 * right for the one agent that owns it and loses a peer's task when two agents write at once. Hence
 * `tools: 'perItem'`, where each call names the single task it changes.
 *
 * Re-surfacing goes through `ContextInjector` rather than editing `agent.messages` directly. The
 * list is rewritten on every `todo_write` call, so what matters is that the model sees one current
 * copy rather than a pile of superseded ones. Injection gives that: each rendered list is stored as
 * an `injected` block, and only the latest user message's injected blocks are sent as text — older
 * ones are dropped from the request. The lists stay readable in `agent.messages` for anything
 * inspecting history.
 *
 * The reminder is paced in model calls, not user turns, so a long single invocation gets it
 * mid-loop. The model last saw the list on the call after a `todo_write` or in a reminder; the
 * next reminder waits `reminderInterval` model calls after that, since repeating a list the model
 * has just read only costs tokens.
 */

import { ContextInjector } from '../context-injector/plugin.js'
import { AppStateStorage } from './app-state-storage.js'
import { TaskList } from './task-list.js'
import { createTodoTools, TODO_TOOL_NAMES } from './tools.js'
import type { TodoTools } from './tools.js'
import type { Plugin } from '../../plugins/plugin.js'
import type { LocalAgent } from '../../types/agent.js'
import type { Storage } from '../../storage/storage.js'
import type { Tool } from '../../tools/tool.js'
import type { InjectionContext } from '../../injection/types.js'
import type { ContentBlockData } from '../../types/messages.js'

const STATE_KEY = 'todos'
const DEFAULT_NAME = 'strands:todos'
const DEFAULT_REMINDER_INTERVAL = 10
const DEFAULT_TOOLS: TodoTools = 'wholeList'

/** Configuration for the {@link Todos} plugin. */
export interface TodosConfig {
  /**
   * Plugin name. It also tags the reminder blocks the plugin injects, and that tag keeps a retry
   * or a restored session from injecting a second copy, so keep it stable. Defaults to
   * `'strands:todos'`.
   */
  name?: string
  /** Key the list is stored under. Defaults to `'todos'`. */
  stateKey?: string
  /**
   * Re-render the list every this many model calls, counted from the call that last showed it: the
   * one after a `todo_write` call, or a reminder. `1` re-renders it on every call that does not
   * already carry a `todo_write` result. Must be a positive integer. Defaults to `10`.
   */
  reminderInterval?: number
  /**
   * Backend the list is persisted to. A configured backend is shared by every agent the plugin is
   * attached to; by default each agent keeps its own list in its `appState`, where it persists with
   * the session.
   */
  storage?: Storage
  /**
   * How the list is written. `'wholeList'` registers `todo_write`, which replaces it in one call.
   * `'perItem'` registers `task_create`, `task_update`, and `task_list`, which name the one task
   * they change — what a list shared between agents needs, since a whole-list write replaces the
   * list from one writer's stale read. Defaults to `'wholeList'`.
   */
  tools?: TodoTools
}

/**
 * Gives the agent tools for a task list and keeps the current list in view.
 *
 * The tools persist the list through `storage` under `stateKey`; every `reminderInterval` model
 * calls, counted from the call that last showed the list, the plugin re-renders it as a
 * `<system-reminder>`. Sharing one instance across agents is safe: with the default backend the
 * list lives in per-agent state, not on the plugin.
 *
 * One agent takes one `Todos`. Tool names are fixed per mode, so registering a second instance
 * throws no matter how `name` and `stateKey` are set.
 *
 * A reminder changes the tail of the request it is sent with. On a provider without explicit
 * cache points that moves the cached prefix boundary, so a lower `reminderInterval` trades cache
 * hits and tokens for a fresher list.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { Todos } from '@strands-agents/sdk/vended-plugins/todos'
 *
 * const agent = new Agent({ model, plugins: [new Todos()] })
 * ```
 */
export class Todos implements Plugin {
  readonly name: string
  private readonly _stateKey: string
  private readonly _reminderInterval: number
  private readonly _injectorName: string
  private readonly _tools: TodoTools
  private readonly _shared: TaskList | undefined
  // Per-agent lists for the default backend. Holding them keeps one serialized write queue per list.
  private readonly _private = new WeakMap<LocalAgent, TaskList>()

  /** @throws Error if `reminderInterval` is not a positive integer. */
  constructor(config: TodosConfig = {}) {
    const reminderInterval = config.reminderInterval ?? DEFAULT_REMINDER_INTERVAL
    if (!Number.isInteger(reminderInterval) || reminderInterval < 1) {
      throw new Error(`reminderInterval=<${reminderInterval}> | must be a positive integer`)
    }
    this.name = config.name ?? DEFAULT_NAME
    this._stateKey = config.stateKey ?? STATE_KEY
    this._reminderInterval = reminderInterval
    this._injectorName = `${this.name}:injector`
    this._tools = config.tools ?? DEFAULT_TOOLS
    this._shared = config.storage ? this._buildList(config.storage) : undefined
  }

  initAgent(agent: LocalAgent): void {
    new ContextInjector({
      name: this._injectorName,
      trigger: (context): boolean => this._reminderDue(context),
      renderContent: async (context): Promise<string | undefined> => this._renderReminder(context),
    }).initAgent(agent)
  }

  getTools(): Tool[] {
    return createTodoTools(this._tools, (agent) => this.tasks(agent))
  }

  /**
   * The list `agent` reads and writes — the shared one when a backend is configured, otherwise the
   * agent's own.
   *
   * @param agent - The agent whose list to resolve
   * @returns The task list backing this agent
   */
  tasks(agent: LocalAgent): TaskList {
    if (this._shared) {
      return this._shared
    }
    const existing = this._private.get(agent)
    if (existing) {
      return existing
    }
    const list = this._buildList(new AppStateStorage(agent.appState))
    this._private.set(agent, list)
    return list
  }

  private _buildList(storage: Storage): TaskList {
    // The per-item tools address a task by id and by owner, so the list has to render both.
    return new TaskList({ storage, key: this._stateKey, shared: this._tools === 'perItem' })
  }

  /**
   * Whether `reminderInterval` model calls have passed since the conversation last showed the list.
   * Read from the messages rather than a counter, so there is no state to restore. Whether there is
   * a list to show at all is left to `renderContent`, which can read the backend.
   */
  private _reminderDue(context: InjectionContext): boolean {
    let callsSinceShown = 0
    for (let index = context.messages.length - 1; index >= 0; index--) {
      const message = context.messages[index]!
      if (message.content.some((block) => this._showsList(block))) {
        return callsSinceShown >= this._reminderInterval
      }
      if (message.role === 'assistant') {
        callsSinceShown += 1
      }
    }
    return true
  }

  private _showsList(block: ContentBlockData): boolean {
    if ('injected' in block) {
      return block.injected.source === this._injectorName
    }
    return 'toolUse' in block && TODO_TOOL_NAMES[this._tools].includes(block.toolUse.name)
  }

  private async _renderReminder(context: InjectionContext): Promise<string | undefined> {
    const list = this.tasks(context.agent)
    const tasks = await list.list()
    if (tasks.length === 0) {
      return undefined
    }
    return (
      '<system-reminder>\nYour current todo list:\n' +
      `${list.renderTasks(tasks)}\n` +
      `Keep it up to date with ${TODO_TOOL_NAMES[this._tools].join(', ')} as you work.\n</system-reminder>`
    )
  }
}
