/**
 * The tools a {@link Todos} plugin exposes, in the two shapes a task list gets written in.
 *
 * One agent rewrites its whole plan each time it reports one, which is what `todo_write` takes.
 * Several agents sharing a list cannot: each would replace the list from its own stale read, so one
 * member's task vanishes the moment two of them write at once. The per-item tools exist for that
 * case — every call names the single task it changes, and a claim can state what the caller read, so
 * a lost update is refused rather than applied.
 */

import { z } from 'zod'
import { tool } from '../../tools/tool-factory.js'
import { normalizeError } from '../../errors.js'
import { taskStateSchema, taskStatusSchema, UNASSIGNED } from './task.js'
import type { TaskExpectation, TaskPatch } from './task.js'
import type { TaskList } from './task-list.js'
import type { LocalAgent } from '../../types/agent.js'
import type { Tool } from '../../tools/tool.js'

/** Which tools a list is written through. */
export type TodoTools = 'wholeList' | 'perItem'

/** Tool names each mode registers, so a caller can tell what a plugin will add to an agent. */
export const TODO_TOOL_NAMES: Record<TodoTools, readonly string[]> = {
  wholeList: ['todo_write'],
  perItem: ['task_create', 'task_update', 'task_list'],
}

const todoItemSchema = z.object({
  content: z.string().describe('The task, imperative: "Run tests".'),
  activeForm: z.string().describe('Present continuous, shown while in progress: "Running tests".'),
  status: taskStatusSchema,
})

/** One entry as `todo_write` takes it. */
export type TodoItem = z.infer<typeof todoItemSchema>

/** Resolves the list a tool call acts on, which depends on the agent that made it. */
export type ListResolver = (agent: LocalAgent) => TaskList

/**
 * Builds the tools for one mode.
 *
 * @internal
 * @param mode - Which shape the list is written in
 * @param resolve - Resolves the list for the agent making the call
 * @returns The tools to register
 */
export function createTodoTools(mode: TodoTools, resolve: ListResolver): Tool[] {
  return mode === 'wholeList' ? [todoWriteTool(resolve)] : perItemTools(resolve)
}

function perItemTools(resolve: ListResolver): Tool[] {
  return [taskCreateTool(resolve), taskUpdateTool(resolve), taskListTool(resolve)]
}

function todoWriteTool(resolve: ListResolver): Tool {
  return tool({
    name: 'todo_write',
    description:
      'Create and maintain a structured task list for the current session. Use proactively for ' +
      'multi-step work (roughly 3+ distinct steps). Keep exactly one item in_progress at a time, ' +
      'and update status as you go rather than batching. The current list is re-surfaced to you ' +
      'periodically, so you do not need to restate it. Pass an empty list to clear it when the ' +
      'work is done.',
    inputSchema: z.object({
      todos: z.array(todoItemSchema).describe('The full updated list.'),
    }),
    callback: async (input, context) => {
      const tasks = resolve(agentOf(context, 'todo_write'))
      if (input.todos.length === 0) {
        await tasks.clear()
        return 'Todo list cleared'
      }
      const written = await tasks.replace(input.todos)
      const remaining = written.filter((todo) => todo.status !== 'completed').length
      return `${remaining} todos remaining\n${tasks.renderTasks(written)}`
    },
  })
}

function taskCreateTool(resolve: ListResolver): Tool {
  return tool({
    name: 'task_create',
    description:
      'Add one task to the list. Split work into self-contained units with a clear deliverable. On a list ' +
      'others share, assign each task to whoever owns those files. A task with `dependsOn` stays blocked ' +
      'until those tasks complete, then unblocks on its own.',
    inputSchema: z.object({
      content: z.string().describe('What the task asks for, imperative: "Review src/auth for token leaks".'),
      assignee: z.string().optional().describe('Member to assign it to. Omit to leave it open for self-claiming.'),
      dependsOn: z.array(z.string()).optional().describe('Task ids that must complete first, e.g. ["task-1"].'),
    }),
    callback: async (input, context) => {
      const tasks = resolve(agentOf(context, 'task_create'))
      const task = await tasks.create({
        content: input.content,
        ...(input.assignee !== undefined && { assignee: input.assignee }),
        ...(input.dependsOn !== undefined && { dependsOn: input.dependsOn }),
      })
      return `Created ${task.id}.\n${await tasks.render()}`
    },
  })
}

function taskUpdateTool(resolve: ListResolver): Tool {
  return tool({
    name: 'task_update',
    description:
      'Change one task\'s status or owner. Set it to "in_progress" when you start and "completed" the moment ' +
      'you finish — anyone waiting on it stays blocked until you do. Assign an unclaimed task to yourself to ' +
      'pick it up. When you are claiming a task, pass `expectStatus` and `expectAssignee` exactly as the list ' +
      'showed them: someone may have claimed it since you read it, and the call then fails with the current ' +
      'list instead of taking the task off them.',
    inputSchema: z.object({
      id: z.string().describe('Task id, e.g. "task-1".'),
      status: taskStatusSchema.optional().describe('New status.'),
      assignee: z.string().optional().describe('Member to assign it to.'),
      expectStatus: taskStateSchema
        .optional()
        .describe('The status the list showed for this task. The change is refused if it is no longer that.'),
      expectAssignee: z
        .string()
        .optional()
        .describe(`The owner the list showed, without the "@", or "${UNASSIGNED}". Refused if someone else holds it.`),
    }),
    callback: async (input, context) => {
      const tasks = resolve(agentOf(context, 'task_update'))
      const patch: TaskPatch = {
        ...(input.status !== undefined && { status: input.status }),
        ...(input.assignee !== undefined && { assignee: input.assignee }),
      }
      const expected: TaskExpectation = {
        ...(input.expectStatus !== undefined && { status: input.expectStatus }),
        ...(input.expectAssignee !== undefined && {
          assignee: input.expectAssignee === UNASSIGNED ? null : input.expectAssignee,
        }),
      }
      try {
        const task = await tasks.update(input.id, patch, expected)
        return `Updated ${task.id}.\n${await tasks.render()}`
      } catch (error) {
        // A refused change is exactly when the caller's copy of the list is known to be wrong, and
        // the list is what it needs to choose again.
        throw new Error(`${normalizeError(error).message}\n${await tasks.render()}`, { cause: error })
      }
    },
  })
}

function taskListTool(resolve: ListResolver): Tool {
  return tool({
    name: 'task_list',
    description:
      "Show the task list with each task's status, owner, and what it is waiting on. Check it when you finish " +
      'a task to find the next unassigned, unblocked one.',
    inputSchema: z.object({}),
    callback: async (_input, context) => resolve(agentOf(context, 'task_list')).render(),
  })
}

/** The agent a call came from, which is what decides the list it acts on. */
function agentOf(context: { agent: LocalAgent } | undefined, toolName: string): LocalAgent {
  if (!context) {
    throw new Error(`Tool context is required for ${toolName}.`)
  }
  return context.agent
}
