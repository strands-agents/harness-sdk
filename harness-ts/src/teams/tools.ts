/**
 * The tools a team adds on top of its members' own.
 *
 * These are the ones that need the team: the roster tools the lead alone holds
 * (`spawn_teammate`, `shutdown_teammate`, `await_team`, `team_status`), and the directed channel
 * every member gets (`send_message`, plus `leave_team` for a teammate). The shared task list and
 * the board are not here — they come from the `Todos` and `MessageBoard` plugins each member
 * carries, which is what lets a member use them without knowing a team exists.
 *
 * Sender identity is never taken from tool input: every tool resolves its caller from the agent it
 * was called with, so `send_message` from a teammate is addressed from that teammate and no member
 * can write as another. The same resolution is what keeps the tools from leaking past the team —
 * the harness hands a member's tools to every `subagent` delegate it spawns, and a delegate is not
 * on the roster, so each tool refuses it. Only the lead gets `spawn_teammate`, and only a teammate
 * gets `leave_team`, which is what keeps a teammate from forming a team of its own.
 */

import { z } from 'zod'
import { InterruptResponseContent, tool } from '@strands-agents/sdk'
import { _resolveSpecs, _toSchemaProperties } from '@strands-agents/sdk/internal'
import { interruptPrompt } from './team.js'
import type { JSONSchema, JSONValue, Tool, ToolContext } from '@strands-agents/sdk'
import type { Choice, Fixed, Inherit, Open, Preset } from '@strands-agents/sdk/multiagent'
import type { Team } from './team.js'

/** Axis policies governing what the lead may configure on a teammate it spawns. */
export interface TeammateAxes {
  /** Named roles the lead selects via `agent_type`. */
  presets: Record<string, Preset>
  /** Preset used when the lead omits `agent_type`. */
  defaultPreset: string | undefined
  /** Policy for the teammate's system prompt. */
  instructions: Open | Choice | Fixed
  /** Policy for the teammate's tools. */
  tools: Choice | Fixed | Inherit
  /** Policy for the teammate's model. */
  model: Inherit | Choice | Fixed
}

const DEFAULT_AWAIT_TIMEOUT_SECONDS = 300

/**
 * Quiet period `await_team` waits out after the first report arrives, so teammates that finish
 * together are reported in one call rather than one call apiece. Short enough that a straggler
 * still gets its own wake rather than holding the lead to the full timeout.
 */
const AWAIT_SETTLE_MS = 1_500

/**
 * Every tool name the team system owns, so a caller can tell what `createTeam` adds to a member.
 * Keep it in step with the factories below.
 */
export const TEAM_TOOL_NAMES: readonly string[] = [
  'spawn_teammate',
  'await_team',
  'shutdown_teammate',
  'team_status',
  'leave_team',
  'send_message',
]

/** What a tool tells an agent that holds it but is not on the roster. */
const NOT_A_MEMBER =
  'You are not on this team, so this tool does nothing for you. It reached you because you were ' +
  'delegated to by a member; report back to whoever delegated to you instead.'

/**
 * Tools only the lead gets: everything that changes the roster or blocks on it.
 *
 * @param team - The team these tools act on
 * @param axes - What the lead may configure on a teammate it spawns
 * @param awaitTimeout - Default `await_team` wait, in milliseconds
 * @returns The lead's team tools
 */
export function createLeadTools(team: Team, axes: TeammateAxes, awaitTimeout: number): Tool[] {
  return [
    spawnTeammateTool(team, axes),
    awaitTeamTool(team, awaitTimeout),
    shutdownTeammateTool(team),
    teamStatusTool(team),
    sendMessageTool(team),
  ]
}

/**
 * Tools every teammate gets. The caller is resolved per call, so one set serves the whole roster.
 *
 * @param team - The team these tools act on
 * @returns A teammate's team tools
 */
export function createTeammateTools(team: Team): Tool[] {
  return [leaveTeamTool(team), sendMessageTool(team)]
}

/** The member calling a tool, or `undefined` when the caller is not on the roster. */
function caller(team: Team, context: ToolContext | undefined): string | undefined {
  return context ? team.memberOf(context.agent) : undefined
}

/** Why the caller may not use a tool the lead alone holds, or `undefined` when it may. */
function refuseNonLead(team: Team, context: ToolContext | undefined, what: string): string | undefined {
  const name = caller(team, context)
  if (name === undefined) return NOT_A_MEMBER
  return name === team.leadName ? undefined : `Only ${team.leadName} can ${what}.`
}

function spawnTeammateTool(team: Team, axes: TeammateAxes): Tool {
  return tool({
    name: 'spawn_teammate',
    description:
      'Start a teammate: an independent agent with its own context window that works in parallel with you ' +
      'and keeps running between turns. Use it when parts of the work can proceed independently — separate ' +
      'modules, competing hypotheses, review from different angles. It does not inherit your conversation, ' +
      'so put everything it needs in `task`. It returns as soon as the teammate starts; its findings reach ' +
      'you as messages. Give each teammate a distinct set of files to avoid conflicting edits.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short name you and other teammates address it by, e.g. "researcher".',
        },
        task: {
          type: 'string',
          description: 'Its opening assignment, including all the context it needs. It starts with no history.',
        },
        description: {
          type: 'string',
          description: 'One line on what this teammate is for, shown to the rest of the team in the roster.',
        },
        ..._toSchemaProperties(axes),
      },
      required: ['name', 'task'],
    } as JSONSchema,
    callback: async (input, context) => {
      const refusal = refuseNonLead(team, context, 'spawn teammates')
      if (refusal !== undefined) return refusal
      const raw = asRecord(input)
      const task = typeof raw['task'] === 'string' ? raw['task'].trim() : ''
      if (!task) {
        return "Missing required parameter 'task': describe what the teammate should do."
      }
      const spec = _resolveSpecs([raw], axes, 'teammate')[0]!
      const description = typeof raw['description'] === 'string' ? raw['description'] : undefined
      const member = await team.spawn({ spec, task, ...(description !== undefined && { description }) })
      return (
        `Spawned ${member.name}; it is working now. Use await_team to wait for it to report, ` +
        `send_message to give it more, or shutdown_teammate when its work is done.`
      )
    },
  })
}

function awaitTeamTool(team: Team, awaitTimeout: number): Tool {
  return tool({
    name: 'await_team',
    description:
      'Block until your teammates send you something or every teammate goes idle. Call this instead of doing ' +
      "a teammate's work yourself — their messages only reach you while you are still running. It is also how " +
      'a paused teammate gets going again: an approval one is waiting on is put to whoever is running you, and ' +
      'the answer is passed back. Returns everything that has arrived, so teammates that finish together come ' +
      'back in one call; act on or synthesize the whole batch.',
    inputSchema: z.object({
      timeoutSeconds: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(`How long to wait before giving up. Defaults to ${Math.round(awaitTimeout / 1000)}.`),
    }),
    callback: async (input, context) => {
      if (!context) throw new Error('Tool context is required for await_team.')
      const refusal = refuseNonLead(team, context, 'wait on the team')
      if (refusal !== undefined) return refusal
      if (team.teammates.length === 0) {
        return 'No teammates to wait for. Spawn one first, or finish the work yourself.'
      }
      // Before the wait, never after: relaying throws to pause the lead, which would discard mail
      // this call had already drained.
      const resumed = relayInterrupts(team, context)
      const timeout = input.timeoutSeconds !== undefined ? input.timeoutSeconds * 1000 : awaitTimeout
      const reason = await team.waitForMail(team.leadName, timeout, AWAIT_SETTLE_MS)
      const mail = team.mailbox.drain(team.leadName)
      const sections = [...resumed, ...(mail.length > 0 ? [renderDelivery(mail)] : [])]
      if (sections.length > 0) {
        return sections.join('\n\n')
      }
      return reason === 'timeout'
        ? `No teammate reported within ${Math.round(timeout / 1000)}s. They are still working; wait again or message one directly.`
        : 'Every teammate is idle and none sent anything. Check the task list, or give them more work.'
    },
  })
}

/**
 * Puts each paused teammate's interrupt to whoever is running the lead, then resumes the teammate
 * with the answer that comes back.
 *
 * The lead is an agent, so it must not approve on a human's behalf. Re-raising the interrupt here
 * lands the teammate's ask in the lead's own `interrupts`, where whatever answers the lead's own
 * approvals answers this one by the same route. The first unanswered ask throws out of this tool,
 * pausing the lead; on resume the tool runs again and `context.interrupt` hands back the answer.
 *
 * @returns One line per teammate resumed
 * @throws InterruptError when an ask has no answer yet
 */
function relayInterrupts(team: Team, context: ToolContext): string[] {
  const resumed: string[] = []
  for (const member of team.paused) {
    const responses = member.interrupts.map(
      (interrupt) =>
        new InterruptResponseContent({
          interruptId: interrupt.id,
          response: context.interrupt<JSONValue>({
            // Keyed by the teammate's own interrupt id so a later ask from the same teammate is
            // not served the answer to an earlier one.
            name: `teammate:${member.name}:${interrupt.id}`,
            reason: `Teammate "${member.name}" needs this answered to continue: ${interruptPrompt(interrupt)}`,
          }),
        })
    )
    team.resume(member.name, responses)
    resumed.push(`Passed your answer to ${member.name}; it has resumed.`)
  }
  return resumed
}

function shutdownTeammateTool(team: Team): Tool {
  return tool({
    name: 'shutdown_teammate',
    description:
      'Ask a teammate to end its session. It decides: it exits if its work is at a safe stopping point, or ' +
      'replies explaining what it still needs. Shut teammates down once their work is done so the roster ' +
      'has room.',
    inputSchema: z.object({
      name: z.string().describe('The teammate to ask.'),
      reason: z.string().optional().describe('Why you are asking, passed along to the teammate.'),
    }),
    callback: (input, context) => {
      const refusal = refuseNonLead(team, context, 'shut a teammate down')
      if (refusal !== undefined) return refusal
      team.requestShutdown(team.leadName, input.name, input.reason)
      return `Asked ${input.name} to shut down. It will exit or reply with what it still needs.`
    },
  })
}

function teamStatusTool(team: Team): Tool {
  return tool({
    name: 'team_status',
    description: 'Show who is on the team, what each teammate is doing, the task list, and what has been posted.',
    inputSchema: z.object({}),
    callback: async (_input, context) => {
      const refusal = refuseNonLead(team, context, 'read the team status')
      if (refusal !== undefined) return refusal
      const [tasks, board] = await Promise.all([team.tasks.render(), team.board.render()])
      return `Teammates:\n${team.renderRoster()}\n\nTasks:\n${tasks}\n\nBoard:\n${board}`
    },
  })
}

function leaveTeamTool(team: Team): Tool {
  return tool({
    name: 'leave_team',
    description:
      'End your session. Call this when your work is finished, or to accept a shutdown request. Report ' +
      'your results in `summary` — it is the last thing the lead hears from you. You take no further turns ' +
      'after this.',
    inputSchema: z.object({
      summary: z.string().describe('What you did and what the lead needs to know.'),
    }),
    callback: (input, context) => {
      const name = caller(team, context)
      if (name === undefined) return NOT_A_MEMBER
      if (name === team.leadName) return 'You lead this team, so there is nothing to leave.'
      team.markStopped(name, input.summary)
      return 'You have left the team. Stop here; do not call any more tools.'
    },
  })
}

function sendMessageTool(team: Team): Tool {
  return tool({
    name: 'send_message',
    description:
      'Send a message to one teammate by name. Use it when you need that member to act: ask a question, ' +
      'challenge a conclusion, hand work over. It reaches the recipient on its next turn, and starts a turn ' +
      'if it is idle. One recipient per call — to tell the whole team something, post it to the board instead.',
    inputSchema: z.object({
      to: z.string().describe('Name of the member to send to.'),
      message: z.string().describe('What to tell them. They have none of your context, so be self-contained.'),
    }),
    callback: (input, context) => {
      const sender = caller(team, context)
      if (sender === undefined) return NOT_A_MEMBER
      if (input.to === sender) {
        return 'You cannot message yourself.'
      }
      const roster = team.teammates.map((member) => member.name)
      const reachable = [team.leadName, ...roster].filter((name) => name !== sender)
      if (!reachable.includes(input.to)) {
        return `No member named "${input.to}" is on the team. You can message: ${reachable.join(', ') || 'no one'}.`
      }
      team.send({ from: sender, to: input.to, kind: 'message', text: input.message })
      return `Sent to ${input.to}.`
    },
  })
}

/** Renders delivered mail for `await_team`'s result. */
function renderDelivery(mail: { from: string; kind: string; text: string }[]): string {
  return mail
    .map((message) => {
      const label = message.kind === 'message' ? 'message' : message.kind
      return `[${label} from ${message.from}]\n${message.text}`
    })
    .join('\n\n')
}

function asRecord(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
}

export { DEFAULT_AWAIT_TIMEOUT_SECONDS }
