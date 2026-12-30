import { describe, expect, it } from 'vitest'
import { InterruptError, InterruptResponseContent } from '@strands-agents/sdk'
import { AgentSpec, Inherit, Open, Preset } from '@strands-agents/sdk/multiagent'
import { Team } from '../../src/teams/team.js'
import { createLeadTools, createTeammateTools } from '../../src/teams/tools.js'
import type {
  Agent,
  Interrupt,
  InterruptParams,
  InvokableTool,
  InvokeArgs,
  JSONValue,
  Tool,
  ToolContext,
} from '@strands-agents/sdk'
import type { TeamMember } from '../../src/teams/team.js'
import type { TeammateAxes } from '../../src/teams/tools.js'

const AXES: TeammateAxes = {
  presets: { teammate: new Preset({ description: 'a teammate', instructions: 'work your slice' }) },
  defaultPreset: 'teammate',
  instructions: new Open(),
  tools: new Inherit(),
  model: new Inherit(),
}

/** A teammate whose first turn pauses on `interrupts`, standing in for a gated tool call. */
function pausingTeammate(interrupts: Interrupt[]): { agent: Agent; inputs: InvokeArgs[] } {
  const inputs: InvokeArgs[] = []
  const agent = {
    invoke: (args: InvokeArgs) => {
      inputs.push(args)
      return Promise.resolve(
        inputs.length === 1
          ? { stopReason: 'interrupt', interrupts, toString: (): string => 'half-done' }
          : { stopReason: 'endTurn', toString: (): string => 'ok' }
      )
    },
  } as unknown as Agent
  return { agent, inputs }
}

/** An approval interrupt shaped the way an intervention raises one: the prompt is the reason. */
function approval(id: string, reason: string): Interrupt {
  return { id, name: 'hitl', reason, source: 'hook' } as unknown as Interrupt
}

/**
 * A tool context for `agent`, whose `interrupt` answers from `answers` and otherwise throws the way
 * the SDK's own does, so the tool sees the two passes a real interrupt/resume cycle gives it.
 */
function toolContext(
  agent: Agent,
  answers: Record<string, JSONValue> = {}
): { context: ToolContext; asked: InterruptParams[] } {
  const asked: InterruptParams[] = []
  const context = {
    agent,
    interrupt: <T>(params: InterruptParams): T => {
      asked.push(params)
      if (!Object.hasOwn(answers, params.name)) {
        throw new InterruptError(approval(params.name, String(params.reason)))
      }
      return answers[params.name] as T
    },
  } as unknown as ToolContext
  return { context, asked }
}

/** A stand-in for an agent, used only as the identity a tool resolves its caller from. */
function anyAgent(): Agent {
  return {} as unknown as Agent
}

/**
 * A team whose one teammate has paused on `interrupt`, plus the lead's `await_team`.
 *
 * The pause comes from a real turn rather than from setting the field, because only a turn that
 * parked itself can be resumed.
 */
async function pausedTeam(interrupt: Interrupt): Promise<{
  team: Team
  member: TeamMember
  lead: Agent
  inputs: InvokeArgs[]
  awaitTeam: InvokableTool<{ timeoutSeconds?: number }, string>
}> {
  const stub = pausingTeammate([interrupt])
  const team = new Team({ leadName: 'lead', maxTeammates: 8, builder: () => stub.agent })
  const lead = anyAgent()
  team.registerLead(lead)
  const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'clean the build' })
  await team.waitForMail('lead', 1000)
  team.mailbox.drain('lead')

  const awaitTeam = createLeadTools(team, AXES, 50).find((candidate) => candidate.name === 'await_team')
  return {
    team,
    member,
    lead,
    inputs: stub.inputs,
    awaitTeam: awaitTeam as unknown as InvokableTool<{ timeoutSeconds?: number }, string>,
  }
}

/** A team with a lead and one idle teammate, plus both ends of the tool surface. */
async function staffedTeam(): Promise<{
  team: Team
  lead: Agent
  teammate: Agent
  leadTools: Record<string, InvokableTool<Record<string, unknown>, string>>
  teammateTools: Record<string, InvokableTool<Record<string, unknown>, string>>
}> {
  const teammate = pausingTeammate([]).agent
  const team = new Team({ leadName: 'lead', maxTeammates: 8, builder: () => teammate })
  const lead = anyAgent()
  team.registerLead(lead)
  await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
  await team.waitForMail('lead', 1000)
  team.mailbox.drain('lead')
  return {
    team,
    lead,
    teammate,
    leadTools: byName(createLeadTools(team, AXES, 50)),
    teammateTools: byName(createTeammateTools(team)),
  }
}

function byName(tools: Tool[]): Record<string, InvokableTool<Record<string, unknown>, string>> {
  return Object.fromEntries(tools.map((candidate) => [candidate.name, candidate])) as unknown as Record<
    string,
    InvokableTool<Record<string, unknown>, string>
  >
}

describe('membership', () => {
  it('refuses every team tool to an agent that is not on the roster', async () => {
    const { lead, leadTools, teammateTools } = await staffedTeam()
    // What a `subagent` delegate is: an agent the harness built from a member's tools and plugins.
    const { context } = toolContext(anyAgent())

    const refusals = await Promise.all([
      leadTools['spawn_teammate']!.invoke({ name: 'other', task: 'go' }, context),
      leadTools['shutdown_teammate']!.invoke({ name: 'researcher' }, context),
      leadTools['team_status']!.invoke({}, context),
      leadTools['send_message']!.invoke({ to: 'researcher', message: 'hi' }, context),
      teammateTools['leave_team']!.invoke({ summary: 'done' }, context),
    ])

    expect(refusals.every((refusal) => refusal.startsWith('You are not on this team'))).toBe(true)
    // And the lead, holding the same tool objects, is served.
    expect(await leadTools['team_status']!.invoke({}, toolContext(lead).context)).toContain('Teammates:')
  })

  it('withholds the roster tools from a teammate holding them', async () => {
    const { teammate, leadTools } = await staffedTeam()
    const { context } = toolContext(teammate)

    expect(await leadTools['spawn_teammate']!.invoke({ name: 'other', task: 'go' }, context)).toBe(
      'Only lead can spawn teammates.'
    )
    expect(await leadTools['shutdown_teammate']!.invoke({ name: 'researcher' }, context)).toBe(
      'Only lead can shut a teammate down.'
    )
  })

  it('stamps a message with the calling agent, not with anything the model supplied', async () => {
    const { team, teammate, teammateTools } = await staffedTeam()
    const { context } = toolContext(teammate)

    await teammateTools['send_message']!.invoke({ to: 'lead', message: 'found it', from: 'lead' }, context)

    expect(team.mailbox.drain('lead')).toEqual([{ from: 'researcher', to: 'lead', kind: 'message', text: 'found it' }])
  })

  it('has nothing for the lead to leave', async () => {
    const { lead, teammateTools } = await staffedTeam()

    expect(await teammateTools['leave_team']!.invoke({ summary: 'done' }, toolContext(lead).context)).toContain(
      'nothing to leave'
    )
  })
})

describe('await_team', () => {
  it('raises a paused teammate ask on the lead rather than answering it', async () => {
    const { team, member, lead, awaitTeam } = await pausedTeam(approval('ask-1', 'Approve "bash" — rm -rf build?'))
    const { context, asked } = toolContext(lead)
    team.mailbox.post({ from: 'researcher', to: 'lead', kind: 'message', text: 'still here' })

    await expect(awaitTeam.invoke({}, context)).rejects.toThrow(InterruptError)

    expect(asked).toEqual([
      {
        // Keyed by the teammate's interrupt id, so its next ask cannot be served this answer.
        name: 'teammate:researcher:ask-1',
        reason: 'Teammate "researcher" needs this answered to continue: Approve "bash" — rm -rf build?',
      },
    ])
    // Still parked, and the mail this call would have returned is still in the lead's inbox.
    expect(member.interrupts).toHaveLength(1)
    expect(team.mailbox.pending('lead')).toBe(1)
  })

  it('passes the answer back and continues the paused turn', async () => {
    const { team, member, lead, inputs, awaitTeam } = await pausedTeam(approval('ask-1', 'Approve "bash"?'))
    const { context } = toolContext(lead, { 'teammate:researcher:ask-1': 'y' })

    const result = await awaitTeam.invoke({}, context)

    expect(result).toContain('Passed your answer to researcher')
    expect(member.interrupts).toEqual([])
    expect(inputs[1]).toEqual([new InterruptResponseContent({ interruptId: 'ask-1', response: 'y' })])
    expect(team.paused).toEqual([])
  })
})
