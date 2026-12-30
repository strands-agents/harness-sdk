import { describe, expect, it } from 'vitest'
import { Team } from '../../src/teams/team.js'
import { InterruptResponseContent } from '@strands-agents/sdk'
import { AgentSpec } from '@strands-agents/sdk/multiagent'
import type { Agent, Interrupt, InvokeArgs } from '@strands-agents/sdk'

/**
 * A teammate agent whose turn is held open until `release` is called, so a test controls exactly
 * when a turn finishes and what the turn loop sees in the meantime.
 */
interface StubTeammate {
  agent: Agent
  prompts: string[]
  release: () => void
}

function stubTeammate(reply = 'ok'): StubTeammate {
  const prompts: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const agent = {
    invoke: async (prompt: string, options?: { cancelSignal?: AbortSignal }) => {
      prompts.push(prompt)
      await Promise.race([gate, rejectOnAbort(options?.cancelSignal)])
      return { toString: (): string => reply }
    },
  } as unknown as Agent
  return { agent, prompts, release }
}

function rejectOnAbort(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  })
}

/**
 * A teammate whose first turn pauses on `interrupts` and whose later turns end normally, standing
 * in for an agent that stopped inside a gated tool call.
 */
function pausingTeammate(interrupts: Interrupt[]): { agent: Agent; inputs: InvokeArgs[] } {
  const inputs: InvokeArgs[] = []
  const agent = {
    invoke: (args: InvokeArgs) => {
      inputs.push(args)
      return Promise.resolve(
        inputs.length === 1
          ? { stopReason: 'interrupt', interrupts, toString: (): string => 'half-done' }
          : { stopReason: 'endTurn', toString: (): string => `turn ${inputs.length}` }
      )
    },
  } as unknown as Agent
  return { agent, inputs }
}

/** An approval interrupt shaped the way an intervention raises one: the prompt is the reason. */
function approval(id: string, reason: string): Interrupt {
  return { id, name: 'hitl', reason, source: 'hook' } as unknown as Interrupt
}

function makeTeam(stubs: { agent: Agent }[], maxTeammates = 8): { team: Team; built: AgentSpec[] } {
  const built: AgentSpec[] = []
  const team = new Team({
    leadName: 'lead',
    maxTeammates,
    builder: (spec) => {
      built.push(spec)
      return stubs[built.length - 1]!.agent
    },
  })
  return { team, built }
}

describe('Team', () => {
  describe('spawn', () => {
    it('runs the first turn on the task and reports the answer to the lead', async () => {
      const stub = stubTeammate('Found a stale cache.')
      stub.release()
      const { team } = makeTeam([stub])

      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'Find the root cause' })
      await team.waitForMail('lead', 1000)

      expect(stub.prompts).toEqual(['[Message from lead]\nFind the root cause'])
      expect(member.busy).toBe(false)
      expect(team.mailbox.drain('lead')).toEqual([
        { from: 'researcher', to: 'lead', kind: 'idle', text: 'Found a stale cache.' },
      ])
    })

    it('rejects a name that is taken, reserved by the lead, or past the roster cap', async () => {
      const { team } = makeTeam([stubTeammate()], 1)
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await expect(team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'again' })).rejects.toThrow(
        'name=<researcher>'
      )
      await expect(team.spawn({ spec: new AgentSpec({ name: 'lead' }), task: 'again' })).rejects.toThrow('name=<lead>')
      await expect(team.spawn({ spec: new AgentSpec({ name: 'other' }), task: 'more' })).rejects.toThrow(
        'roster is full'
      )
      await team.stopAll()
    })
  })

  describe('messaging', () => {
    it('takes a second turn for mail that arrived while the teammate was busy', async () => {
      const stub = stubTeammate()
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'first' })

      team.send({ from: 'lead', to: 'researcher', kind: 'message', text: 'second' })
      stub.release()
      await team.waitForMail('lead', 1000)

      expect(stub.prompts).toEqual(['[Message from lead]\nfirst', '[Message from lead]\nsecond'])
      // Only one report: a turn that ends with mail waiting leaves the next turn to speak for it.
      expect(team.mailbox.drain('lead')).toHaveLength(1)
    })

    it('refuses to message a teammate that has shut down', async () => {
      const stub = stubTeammate()
      stub.release()
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
      team.markStopped('researcher', 'done')

      expect(() => team.send({ from: 'lead', to: 'researcher', kind: 'message', text: 'more' })).toThrow(
        'has shut down'
      )
    })

    it('reports a failed turn to the lead with the error text', async () => {
      const failing = {
        agent: {
          invoke: async (): Promise<never> => {
            throw new Error('model exploded')
          },
        } as unknown as Agent,
        prompts: [],
        release: (): void => {},
      }
      const { team } = makeTeam([failing])

      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
      await team.waitForMail('lead', 1000)

      expect(team.mailbox.drain('lead')).toEqual([
        { from: 'researcher', to: 'lead', kind: 'error', text: 'Turn failed: model exploded' },
      ])
    })
  })

  describe('markStopped', () => {
    it('frees the slot and the name a departing teammate held', async () => {
      const first = stubTeammate()
      const second = stubTeammate()
      first.release()
      second.release()
      const { team } = makeTeam([first, second], 1)
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      team.markStopped('researcher', 'done')

      // `maxTeammates` bounds how many are on the roster at once, not how many the team may ever run.
      const replacement = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'again' })
      expect(replacement.name).toBe('researcher')
      expect(team.teammates.map((member) => member.name)).toEqual(['researcher'])
      await team.stopAll()
    })
  })

  describe('memberOf', () => {
    it('resolves a member from its agent identity and nothing else', async () => {
      const stub = stubTeammate()
      stub.release()
      const { team } = makeTeam([stub])
      const lead = {} as unknown as Agent
      team.registerLead(lead)
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      expect(team.memberOf(lead)).toBe('lead')
      expect(team.memberOf(member.agent)).toBe('researcher')
      // A `subagent` delegate holds a member's tools but was never on the roster.
      expect(team.memberOf({} as unknown as Agent)).toBeUndefined()

      team.markStopped('researcher', 'done')
      expect(team.memberOf(member.agent)).toBeUndefined()
    })
  })

  describe('interrupts', () => {
    it('reports a paused turn as an unanswered ask rather than as a finished one', async () => {
      const stub = pausingTeammate([approval('ask-1', 'Approve "bash" — rm -rf build?')])
      const { team } = makeTeam([stub])

      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'clean the build' })
      await team.waitForMail('lead', 1000)

      const [report] = team.mailbox.drain('lead')
      expect(report?.kind).toBe('interrupt')
      expect(report?.text).toContain('Approve "bash" — rm -rf build?')
      expect(member.interrupts).toHaveLength(1)
      expect(team.paused).toEqual([member])
      expect(team.renderRoster()).toContain('[paused, needs approval]')
    })

    it('holds mail for a paused teammate instead of starting a turn it cannot take', async () => {
      const stub = pausingTeammate([approval('ask-1', 'Approve "bash"?')])
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'clean the build' })
      await team.waitForMail('lead', 1000)

      team.send({ from: 'lead', to: 'researcher', kind: 'message', text: 'any update?' })

      expect(stub.inputs).toHaveLength(1)
      expect(team.mailbox.pending('researcher')).toBe(1)
    })

    it('continues the paused turn from the answer and reports what it ends with', async () => {
      const stub = pausingTeammate([approval('ask-1', 'Approve "bash"?')])
      const { team } = makeTeam([stub])
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'clean the build' })
      await team.waitForMail('lead', 1000)
      team.mailbox.drain('lead')

      team.resume('researcher', [new InterruptResponseContent({ interruptId: 'ask-1', response: 'y' })])
      await team.waitForMail('lead', 1000)

      expect(stub.inputs[1]).toEqual([new InterruptResponseContent({ interruptId: 'ask-1', response: 'y' })])
      expect(member.interrupts).toEqual([])
      expect(team.mailbox.drain('lead')).toEqual([{ from: 'researcher', to: 'lead', kind: 'idle', text: 'turn 2' }])
    })

    it('refuses to resume a teammate that is not paused', async () => {
      const stub = pausingTeammate([])
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
      await team.waitForMail('lead', 1000)

      expect(() => team.resume('researcher', [])).toThrow('teammate=<researcher>')
      expect(() => team.resume('nobody', [])).toThrow('teammate=<nobody>')
    })

    it('reports an error for a turn that pauses without naming an interrupt', async () => {
      // Nothing can be answered, so the teammate must not be parked where only an answer frees it.
      const stub = pausingTeammate([])
      const { team } = makeTeam([stub])
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
      await team.waitForMail('lead', 1000)

      expect(member.interrupts).toEqual([])
      expect(team.mailbox.drain('lead')).toEqual([
        {
          from: 'researcher',
          to: 'lead',
          kind: 'error',
          text: 'Turn paused for input but named no interrupt, so it cannot be resumed.',
        },
      ])
    })
  })

  describe('waitForMail', () => {
    it('returns settled when no teammate is working', async () => {
      const { team } = makeTeam([])

      await expect(team.waitForMail('lead', 1000)).resolves.toBe('settled')
    })

    it('returns mail when the inbox already has some', async () => {
      const { team } = makeTeam([])
      team.mailbox.post({ from: 'researcher', to: 'lead', kind: 'message', text: 'hello' })

      await expect(team.waitForMail('lead', 1000)).resolves.toBe('mail')
    })

    it('reads a burst of reports in one wait rather than one wake per teammate', async () => {
      const stubs = [stubTeammate('one done'), stubTeammate('two done'), stubTeammate('three done')]
      const { team } = makeTeam(stubs)
      for (const name of ['one', 'two', 'three']) {
        await team.spawn({ spec: new AgentSpec({ name }), task: 'look into it' })
      }

      const wait = team.waitForMail('lead', 1000, 50)
      stubs[0]!.release()
      setTimeout(() => stubs[1]!.release(), 5)
      setTimeout(() => stubs[2]!.release(), 10)

      // Returning on the first report costs the lead a turn apiece for reports it could read together.
      await expect(wait).resolves.toBe('mail')
      expect(team.mailbox.drain('lead')).toHaveLength(3)
    })

    it('returns a pause straight away rather than waiting out the quiet period', async () => {
      const working = stubTeammate()
      const { team } = makeTeam([pausingTeammate([approval('ask-1', 'Approve "bash"?')]), working])
      await team.spawn({ spec: new AgentSpec({ name: 'blocked' }), task: 'clean the build' })
      await team.spawn({ spec: new AgentSpec({ name: 'busy' }), task: 'keep going' })

      // A paused teammate stays busy, so a quiet period it did not break would run to the deadline.
      await expect(team.waitForMail('lead', 60_000, 10_000)).resolves.toBe('mail')
      expect(team.paused.map((member) => member.name)).toEqual(['blocked'])
      await team.stopAll()
    })

    it('times out while a teammate is still working', async () => {
      const stub = stubTeammate()
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await expect(team.waitForMail('lead', 10)).resolves.toBe('timeout')
      await team.stopAll()
    })
  })

  describe('stopAll', () => {
    it('aborts running turns, clears the roster, and reports nothing', async () => {
      const stub = stubTeammate()
      const { team } = makeTeam([stub])
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await team.stopAll()

      expect(team.teammates).toEqual([])
      expect(team.mailbox.pending('lead')).toBe(0)
    })
  })

  describe('renderRoster', () => {
    it('shows each teammate and what it is doing', async () => {
      const working = stubTeammate()
      const { team } = makeTeam([working])
      await team.spawn({
        spec: new AgentSpec({ name: 'researcher' }),
        task: 'look into it',
        description: 'chases the root cause',
      })

      expect(team.renderRoster()).toBe('  researcher [working] chases the root cause')

      await team.stopAll()
    })

    it('says so before anyone is spawned', () => {
      expect(makeTeam([]).team.renderRoster()).toBe('No teammates have been spawned yet.')
    })
  })
})
