import { describe, expect, it } from 'vitest'
import { Message, Model, TextBlock, type Agent, type BaseModelConfig, type ModelStreamEvent } from '@strands-agents/sdk'
import { AgentSpec, Fixed } from '@strands-agents/sdk/multiagent'
import { InMemoryStorage } from '@strands-agents/sdk/storage'
import { createTeam, shutdownTeam, teamOf } from '../../src/teams/create-team.js'
import type { TeamOptions } from '../../src/teams/create-team.js'

/** One scripted assistant turn: either a tool call or the final text. */
type Turn = { tool: string; input: object } | { text: string }

/**
 * A model that replays a fixed script of turns, so a test drives an agent loop without a provider.
 * Once the script runs out it ends the turn, which is what an idle teammate needs.
 */
class ScriptedModel extends Model {
  private _config: BaseModelConfig = { modelId: 'scripted-model', contextWindowLimit: 1_000_000 }
  private _next = 0

  constructor(private readonly _turns: Turn[] = []) {
    super()
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this._config = { ...this._config, ...modelConfig }
  }

  getConfig(): BaseModelConfig {
    return this._config
  }

  async *stream(_messages: Message[]): AsyncGenerator<ModelStreamEvent> {
    const turn = this._turns[this._next++]
    if (turn === undefined || 'text' in turn) {
      yield* this._text(turn?.text ?? 'done')
      return
    }
    yield* this._toolUse(turn.tool, turn.input)
  }

  private async *_text(text: string): AsyncGenerator<ModelStreamEvent> {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }

  private async *_toolUse(name: string, input: object): AsyncGenerator<ModelStreamEvent> {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId: `use-${this._next}` } }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(input) } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }
  }
}

/** A lead with nothing the harness ships by default, so a tool-surface assertion sees only the team's. */
async function lead(turns: Turn[] = [], options: TeamOptions = {}): ReturnType<typeof createTeam> {
  return createTeam({
    model: new ScriptedModel(turns),
    builtinTools: [],
    builtinPlugins: [],
    backgroundTasks: false,
    contextManager: false,
    memory: false,
    session: false,
    skills: false,
    printer: false,
    ...options,
  })
}

/**
 * The agent with its plugins initialized, which is what registers their tools.
 *
 * An agent does this on its first invocation, so a test that reaches for a plugin's tool without
 * running a turn has to ask for it.
 */
async function initialized<T extends Agent>(agent: T): Promise<T> {
  await agent.initialize()
  return agent
}

function toolNames(agent: { toolRegistry: { list: () => { name: string }[] } }): string[] {
  return agent.toolRegistry
    .list()
    .map((tool) => tool.name)
    .sort()
}

describe('createTeam', () => {
  describe('configuration', () => {
    it('rejects an unusable roster size, timeout, or default preset', async () => {
      await expect(lead([], { team: { maxTeammates: 0 } })).rejects.toThrow('maxTeammates=<0>')
      await expect(lead([], { team: { maxTeammates: 1.5 } })).rejects.toThrow('must be a positive integer')
      await expect(lead([], { team: { awaitTimeoutSeconds: 0 } })).rejects.toThrow('awaitTimeoutSeconds=<0>')
      await expect(lead([], { team: { defaultPreset: 'missing' } })).rejects.toThrow('defaultPreset=<missing>')
    })

    it('gives each lead its own team', async () => {
      const [first, second] = await Promise.all([lead(), lead()])

      expect(teamOf(first)).toBeDefined()
      expect(teamOf(second)).toBeDefined()
      expect(teamOf(first)).not.toBe(teamOf(second))
    })
  })

  describe('tool surface', () => {
    it('gives the lead the coordinating tools alongside the shared list and board', async () => {
      const agent = await initialized(await lead())

      expect(toolNames(agent)).toEqual([
        'await_team',
        'board_post',
        'board_read',
        'send_message',
        'shutdown_teammate',
        'spawn_teammate',
        'task_create',
        'task_list',
        'task_update',
        'team_status',
      ])
    })

    it('withholds spawn_teammate from a teammate, so it cannot form a team of its own', async () => {
      const agent = await lead()
      const member = await teamOf(agent)!.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      const names = toolNames(await initialized(member.agent))
      expect(names).not.toContain('spawn_teammate')
      expect(names).not.toContain('await_team')
      expect(names).toEqual([
        'board_post',
        'board_read',
        'leave_team',
        'send_message',
        'task_create',
        'task_list',
        'task_update',
      ])
      await shutdownTeam(agent)
    })

    it('tells a teammate its name and who leads it', async () => {
      const agent = await lead([], { team: { leadName: 'boss' } })
      const member = await teamOf(agent)!.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      expect(member.agent.systemPrompt).toContain('You are "researcher"')
      expect(member.agent.systemPrompt).toContain('led by "boss"')
      await shutdownTeam(agent)
    })
  })

  describe('member configuration', () => {
    it('builds a teammate from the team configuration, not from the lead own state', async () => {
      const agent = await lead([], {
        id: 'lead-id',
        messages: [new Message({ role: 'user', content: [new TextBlock('the lead private history')] })],
      })
      const team = teamOf(agent)!
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })
      await team.waitForMail('lead', 1000)

      // Forwarding the lead's options whole would give every teammate the lead's identity and history.
      expect(member.agent.id).not.toBe('lead-id')
      expect(member.agent.name).toBe('researcher')
      expect(JSON.stringify(member.agent.messages)).toContain('look into it')
      expect(JSON.stringify(member.agent.messages)).not.toContain('private history')
      await shutdownTeam(agent)
    })

    it('keeps the harness built-ins the caller did not name, and drops only the colliding one', async () => {
      const named = await initialized(await lead([], { builtinPlugins: ['environment', 'todos'] }))

      // The harness's own `todos` is the one exception: its `todo_write` would collide with the
      // per-item tools the team's list registers.
      expect(toolNames(named)).not.toContain('todo_write')
      expect(toolNames(named)).toContain('task_create')
      await shutdownTeam(named)
    })

    it('leaves the harness defaults alone when the caller named no built-in plugins', async () => {
      const agent = await createTeam({
        model: new ScriptedModel([{ text: 'ok' }]),
        builtinTools: [],
        backgroundTasks: false,
        contextManager: false,
        memory: false,
        session: false,
        skills: false,
        printer: false,
      })

      await agent.invoke('hello')

      // `environment` is a harness default, so an unset option has to reach the harness unset.
      expect(JSON.stringify(agent.messages)).toContain('<environment>')
      await shutdownTeam(agent)
    })
  })

  describe('shared state', () => {
    it('puts every member on one task list and one board', async () => {
      const storage = new InMemoryStorage()
      const agent = await lead([], { team: { storage } })
      const team = teamOf(agent)!
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await team.tasks.create({ content: 'Review src/auth', assignee: 'researcher' })
      await team.board.post({ author: 'lead', subject: 'src/auth', claim: 'token is logged' })

      // The teammate reads through its own plugins, which point at the same keys in the same backend.
      const teammate = await initialized(member.agent)
      const teammateTasks = await invokeTool(teammate, 'task_list')
      const teammateBoard = await invokeTool(teammate, 'board_read')
      expect(teammateTasks).toContain('Review src/auth')
      expect(teammateBoard).toContain('token is logged')
      await shutdownTeam(agent)
    })

    it('stamps a board post with the member that made it, not with anything the model supplied', async () => {
      const agent = await lead()
      const team = teamOf(agent)!
      const member = await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await invokeTool(await initialized(member.agent), 'board_post', {
        subject: 'src/auth',
        claim: 'token is logged',
        author: 'lead',
      })

      expect(await team.board.read({})).toEqual([
        { id: 'note-1', author: 'researcher', subject: 'src/auth', claim: 'token is logged' },
      ])
      await shutdownTeam(agent)
    })
  })

  describe('end to end', () => {
    it('spawns a teammate, waits for it, and gets its answer', async () => {
      const agent = await lead(
        [
          { tool: 'spawn_teammate', input: { name: 'researcher', task: 'Find the root cause' } },
          { tool: 'await_team', input: {} },
          { text: 'The researcher found a stale cache.' },
        ],
        // Pinned so the teammate runs its own script rather than consuming the lead's.
        { team: { model: new Fixed(new ScriptedModel([{ text: 'Stale cache in src/auth.' }])) } }
      )

      const result = await agent.invoke('Investigate the bug with a teammate')

      expect(result.toString()).toBe('The researcher found a stale cache.')
      expect(teamOf(agent)!.teammates.map((member) => member.name)).toEqual(['researcher'])
      await shutdownTeam(agent)
    })

    it('stops every teammate on shutdown', async () => {
      const agent = await lead()
      const team = teamOf(agent)!
      await team.spawn({ spec: new AgentSpec({ name: 'researcher' }), task: 'look into it' })

      await shutdownTeam(agent)

      expect(team.teammates).toEqual([])
    })
  })
})

/** Calls a registered tool the way a model's tool call would reach it. */
async function invokeTool(
  agent: { toolRegistry: { get: (name: string) => unknown } },
  name: string,
  input: object = {}
): Promise<string> {
  const tool = agent.toolRegistry.get(name) as { invoke: (input: object, context?: unknown) => Promise<unknown> }
  const result = await tool.invoke(input, { agent })
  return JSON.stringify(result)
}
