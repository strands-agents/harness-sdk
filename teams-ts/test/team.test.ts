import { describe, expect, it } from 'vitest'
import { Team } from '../src/team.js'
import { AgentSpec } from '@strands-agents/sdk/multiagent'
import type { Agent } from '@strands-agents/sdk'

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

function makeTeam(stubs: StubTeammate[], maxTeammates = 8): { team: Team; built: AgentSpec[] } {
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
