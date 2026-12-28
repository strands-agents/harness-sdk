import { describe, expect, it } from 'vitest'
import { InterruptError, InterruptResponseContent } from '@strands-agents/sdk'
import { AgentSpec, Inherit, Open, Preset } from '@strands-agents/sdk/multiagent'
import { Team } from '../src/team.js'
import { createLeadTools } from '../src/tools.js'
import type {
  Agent,
  Interrupt,
  InterruptParams,
  InvokableTool,
  InvokeArgs,
  JSONValue,
  ToolContext,
} from '@strands-agents/sdk'
import type { TeamMember } from '../src/team.js'
import type { TeammateAxes } from '../src/tools.js'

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
 * A tool context whose `interrupt` answers from `answers` and otherwise throws the way the SDK's
 * own does, so the tool sees the two passes a real interrupt/resume cycle gives it.
 */
function toolContext(answers: Record<string, JSONValue> = {}): { context: ToolContext; asked: InterruptParams[] } {
  const asked: InterruptParams[] = []
  const context = {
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

/**
 * A team whose one teammate has paused on `interrupt`, plus the lead's `await_team`.
 *
 * The pause comes from a real turn rather than from setting the field, because only a turn that
 * parked itself can be resumed.
 */
async function pausedTeam(interrupt: Interrupt): Promise<{
  team: Team
  member: TeamMember
  inputs: InvokeArgs[]
  awaitTeam: InvokableTool<{ timeoutSeconds?: number }, string>
}> {
  const stub = pausingTeammate([interrupt])
  const team = new Team({ leadName: 'lead', maxTeammates: 8, builder: () => stub.agent })
  const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'clean the build' })
  await team.waitForMail('lead', 1000)
  team.mailbox.drain('lead')

  const awaitTeam = createLeadTools(team, AXES, 50).find((candidate) => candidate.name === 'await_team')
  return {
    team,
    member,
    inputs: stub.inputs,
    awaitTeam: awaitTeam as unknown as InvokableTool<{ timeoutSeconds?: number }, string>,
  }
}

describe('await_team', () => {
  it('raises a paused teammate ask on the lead rather than answering it', async () => {
    const { team, member, awaitTeam } = await pausedTeam(approval('ask-1', 'Approve "bash" — rm -rf build?'))
    const { context, asked } = toolContext()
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
    const { team, member, inputs, awaitTeam } = await pausedTeam(approval('ask-1', 'Approve "bash"?'))
    const { context } = toolContext({ 'teammate:researcher:ask-1': 'y' })

    const result = await awaitTeam.invoke({}, context)

    expect(result).toContain('Passed your answer to researcher')
    expect(member.interrupts).toEqual([])
    expect(inputs[1]).toEqual([new InterruptResponseContent({ interruptId: 'ask-1', response: 'y' })])
    expect(team.paused).toEqual([])
  })
})
