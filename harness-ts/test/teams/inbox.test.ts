import { describe, expect, it } from 'vitest'
import { AfterToolCallEvent, TextBlock, ToolResultBlock } from '@strands-agents/sdk'
import { AgentSpec } from '@strands-agents/sdk/multiagent'
import { TeamInbox } from '../../src/teams/inbox.js'
import { Team } from '../../src/teams/team.js'
import type { Agent, LocalAgent, ToolResultContent } from '@strands-agents/sdk'

/** A hook callback as `addHook` receives it, narrowed to the one event the inbox registers for. */
type Delivery = (event: { agent: LocalAgent; result: ToolResultBlock; retry?: boolean }) => void

/**
 * A stand-in for an agent that records the hook the inbox attaches, so a test can run it the way the
 * agent loop would once a tool call has returned.
 */
function hookedAgent(inbox: TeamInbox): { agent: LocalAgent; deliver: Delivery } {
  let deliver!: Delivery
  const agent = {
    addHook: (eventType: unknown, callback: Delivery) => {
      if (eventType === AfterToolCallEvent) deliver = callback
    },
    addMiddleware: () => {},
    invoke: () => Promise.resolve({ toString: (): string => 'ok' }),
  } as unknown as LocalAgent
  inbox.initAgent(agent)
  return { agent, deliver }
}

/** A tool result for the call a member is in the middle of when mail arrives. */
function toolResult(): ToolResultBlock {
  return new ToolResultBlock({ toolUseId: 'use-1', status: 'success', content: [new TextBlock('read 42 lines')] })
}

function texts(content: ToolResultContent[]): string[] {
  return content.map((block) => (block instanceof TextBlock ? block.text : block.type))
}

/** A team with one teammate whose agent the inbox is attached to, plus the inbox itself. */
async function staffedTeam(): Promise<{ team: Team; inbox: TeamInbox; deliver: Delivery; agent: LocalAgent }> {
  let teammate!: LocalAgent
  const team = new Team({ leadName: 'lead', maxTeammates: 8, builder: () => teammate as unknown as Agent })
  const inbox = new TeamInbox(team)
  const hooked = hookedAgent(inbox)
  teammate = hooked.agent
  await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
  return { team, inbox, deliver: hooked.deliver, agent: hooked.agent }
}

describe('TeamInbox', () => {
  it('appends mail that arrived mid-call to the result of the call it arrived during', async () => {
    const { team, deliver, agent } = await staffedTeam()
    team.mailbox.post({ from: 'lead', to: 'researcher', kind: 'message', text: 'check src/auth too' })
    const event = { agent, result: toolResult() }

    deliver(event)

    // On the tool result rather than on an injector: a message has to survive the turn it lands in.
    expect(texts(event.result.content)).toEqual(['read 42 lines', expect.stringContaining('check src/auth too')])
    expect(team.mailbox.pending('researcher')).toBe(0)
  })

  it('leaves the result alone when nothing arrived', async () => {
    const { deliver, agent } = await staffedTeam()
    const result = toolResult()
    const event = { agent, result }

    deliver(event)

    expect(event.result).toBe(result)
  })

  it('holds mail back from a call that is about to be retried', async () => {
    const { team, deliver, agent } = await staffedTeam()
    team.mailbox.post({ from: 'lead', to: 'researcher', kind: 'message', text: 'check src/auth too' })

    deliver({ agent, result: toolResult(), retry: true })

    // The retried call discards this result, so delivering onto it would lose the message.
    expect(team.mailbox.pending('researcher')).toBe(1)
  })

  it('delivers nothing to an agent that is not on the roster', async () => {
    const { team, inbox } = await staffedTeam()
    // What a `subagent` delegate is: an agent the harness built from a member's plugins.
    const delegate = hookedAgent(inbox)
    team.mailbox.post({ from: 'lead', to: 'researcher', kind: 'message', text: 'check src/auth too' })
    const event = { agent: delegate.agent, result: toolResult() }

    delegate.deliver(event)

    expect(texts(event.result.content)).toEqual(['read 42 lines'])
    expect(team.mailbox.pending('researcher')).toBe(1)
  })

  it('leaves the lead inbox to await_team, which is waiting on the same mail', async () => {
    const { team, inbox } = await staffedTeam()
    const lead = hookedAgent(inbox)
    team.registerLead(lead.agent)
    team.mailbox.drain('lead')
    team.mailbox.post({ from: 'researcher', to: 'lead', kind: 'message', text: 'found it' })
    const event = { agent: lead.agent, result: toolResult() }

    lead.deliver(event)

    expect(texts(event.result.content)).toEqual(['read 42 lines'])
    expect(team.mailbox.pending('lead')).toBe(1)
  })
})
