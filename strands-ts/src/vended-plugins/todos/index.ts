/**
 * Todos plugin for Strands Agents.
 *
 * Provides the {@link Todos} plugin, which gives the agent tools for a task list and re-surfaces
 * that list at intervals so a multi-step plan stays in view.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { Todos } from '@strands-agents/sdk/vended-plugins/todos'
 *
 * const agent = new Agent({ model, plugins: [new Todos()] })
 * ```
 */

export { Todos } from './plugin.js'
export type { TodosConfig } from './plugin.js'

export type { TodoItem, TodoTools } from './tools.js'

export { TaskList } from './task-list.js'
export type { TaskListConfig } from './task-list.js'
export type { Task, TaskExpectation, TaskInput, TaskPatch, TaskState, TaskStatus } from './task.js'
