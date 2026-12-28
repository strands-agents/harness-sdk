/**
 * Agent teams: a lead agent that staffs long-lived teammates and coordinates them through
 * messages, a shared task list, and a shared board.
 *
 * The construct is thin by design. It assembles harness agents — the lead and every teammate is a
 * full {@link createHarness} agent, so each one brings the harness's built-in tools, sandbox, and
 * interventions — then adds two things on top: the plugins that give members shared state
 * (`Todos` over one backend, `MessageBoard` over the same), and the tools that need a team
 * (`spawn_teammate`, `send_message`, `await_team`). Nothing else about a member is special.
 *
 * A teammate is a full agent with its own context window, kept alive across turns. Unlike a
 * subagent, it does not return a value to whoever started it — it messages the lead and its peers,
 * picks work off the shared list, and keeps running until it leaves. That is the whole difference:
 * subagents report back, teammates talk to each other.
 *
 * Mail is delivered by injection, not by polling. Every member carries a context injector that
 * folds its inbox into the next model call, so a message reaches a busy teammate mid-task and
 * starts a turn on an idle one. The lead additionally gets `await_team` to block on its inbox,
 * which an SDK session needs and an interactive one gets from its own event loop.
 *
 * Approvals are relayed, not decided. A teammate carries the lead's interventions, so a gated tool
 * call pauses its turn; `await_team` re-raises that interrupt on the lead, which puts it in front of
 * whoever is running the lead and passes the answer back. No agent on the team approves another's
 * work, and an unanswered ask is reported to the lead rather than mistaken for a finished turn.
 */

import { createHarness } from '@strands-agents/harness'
import { Inherit, Open, Preset } from '@strands-agents/sdk/multiagent'
import { InMemoryStorage } from '@strands-agents/sdk/storage'
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'
import { MessageBoard } from '@strands-agents/sdk/vended-plugins/message-board'
import { Todos } from '@strands-agents/sdk/vended-plugins/todos'
import { logger } from './logging.js'
import { BOARD_KEY, renderInbox, TASK_KEY, Team } from './team.js'
import { createLeadTools, createTeammateTools, DEFAULT_AWAIT_TIMEOUT_SECONDS } from './tools.js'
import type { HarnessAgentOptions } from '@strands-agents/harness'
import type { Agent, Plugin, Tool } from '@strands-agents/sdk'
import type { AgentSpec, Choice, Fixed } from '@strands-agents/sdk/multiagent'
import type { Storage } from '@strands-agents/sdk/storage'
import type { BoardEntry } from '@strands-agents/sdk/vended-plugins/message-board'
import type { TeammateAxes } from './tools.js'

const DEFAULT_LEAD_NAME = 'lead'
const DEFAULT_MAX_TEAMMATES = 8

/** How many board entries a briefing carries before the index costs more than it tells anyone. */
const BOARD_INDEX_LIMIT = 12

/** The role a teammate gets when the lead names no `agent_type`. */
const TEAMMATE: Preset = new Preset({
  description: 'A teammate that works a slice of the task independently.',
  instructions:
    'You work a slice of a larger task that your team is dividing between its members. Finish what you ' +
    'are given, then report what you found or changed.',
})

/** How a team is staffed and what its lead may configure on the teammates it spawns. */
export interface TeamConfig {
  /** Name teammates address the lead by. Defaults to `'lead'`. */
  leadName?: string
  /** How many teammates may be on the roster at once. Must be at least 1. Defaults to `8`. */
  maxTeammates?: number
  /** How long `await_team` blocks by default, in seconds. Must be positive. Defaults to `300`. */
  awaitTimeoutSeconds?: number
  /** Named roles the lead selects via `agent_type`. Defaults to a single generic teammate role. */
  presets?: Record<string, Preset>
  /** Preset used when the lead omits `agent_type`. Defaults to the first preset. */
  defaultPreset?: string
  /** Policy for a teammate's system prompt. @defaultValue `new Open()` */
  instructions?: Open | Choice | Fixed
  /** Policy for a teammate's model. @defaultValue `new Inherit()` */
  model?: Inherit | Choice | Fixed
  /**
   * Backend the shared task list and board are persisted to. Defaults to in-memory, which is enough
   * for a team that lives inside one session; point it at a durable backend to keep both across
   * restarts.
   */
  storage?: Storage
}

/** Options for {@link createTeam}: every {@link HarnessAgentOptions} field, plus the team's own. */
export interface TeamOptions extends HarnessAgentOptions {
  /** How the team is staffed. Every field is optional. */
  team?: TeamConfig
}

/** The team each lead agent owns, so a caller can reach the roster without threading it through. */
const teams = new WeakMap<Agent, Team>()

/**
 * Builds a harness agent that leads a team it staffs at runtime.
 *
 * The lead gets `spawn_teammate`, `await_team`, `shutdown_teammate`, `team_status`, and
 * `send_message`. Each teammate gets `send_message` and `leave_team` — never `spawn_teammate`, so a
 * teammate cannot start a team of its own and the lead stays the only coordinator. Every member,
 * lead included, gets the shared task tools (`task_create`, `task_update`, `task_list`) and the
 * shared board (`board_post`, `board_read`) from its plugins.
 *
 * Teammates are built from the same options as the lead, so whatever you configure here — model,
 * built-in tools, MCP servers, sandbox, interventions — applies to the whole team.
 *
 * Teams cost significantly more tokens than one session: each teammate is a separate agent with its
 * own context window. They pay off on work that genuinely parallelizes (independent modules,
 * competing hypotheses, review from several angles) and lose to a single agent on sequential work
 * or same-file edits.
 *
 * @param options - Harness options for every member, plus the team's own configuration
 * @returns The lead agent, with the team reachable through {@link teamOf}
 * @throws Error if `maxTeammates` is not a positive integer, `awaitTimeoutSeconds` is not positive,
 * or `defaultPreset` names no preset.
 *
 * @example
 * ```typescript
 * import { createTeam, shutdownTeam } from '@strands-agents/teams'
 *
 * const lead = await createTeam({ model: 'anthropic/claude-opus-5' })
 * await lead.invoke(
 *   'Spawn three teammates to review src/auth — one on security, one on performance, one on test ' +
 *     'coverage. Have them report, then synthesize.'
 * )
 * await shutdownTeam(lead)
 * ```
 */
export async function createTeam(options: TeamOptions = {}): Promise<Agent> {
  const { team: config = {}, ...harnessOptions } = options
  const leadName = config.leadName ?? DEFAULT_LEAD_NAME
  const maxTeammates = config.maxTeammates ?? DEFAULT_MAX_TEAMMATES
  if (!Number.isInteger(maxTeammates) || maxTeammates < 1) {
    throw new Error(`maxTeammates=<${maxTeammates}> | must be a positive integer`)
  }
  const awaitTimeoutSeconds = config.awaitTimeoutSeconds ?? DEFAULT_AWAIT_TIMEOUT_SECONDS
  if (!(awaitTimeoutSeconds > 0)) {
    throw new Error(`awaitTimeoutSeconds=<${awaitTimeoutSeconds}> | must be positive`)
  }

  const storage = config.storage ?? new InMemoryStorage()
  // One instance for the whole team: the list lives in the backend, not on the plugin.
  const todos = new Todos({ storage, stateKey: TASK_KEY, tools: 'perItem' })
  const axes = resolveAxes(config)

  const team: Team = new Team({
    leadName,
    maxTeammates,
    storage,
    builder: (spec) => buildTeammate(spec, { team, config, harnessOptions, todos, storage }),
  })

  const lead = await buildMember(harnessOptions, {
    name: leadName,
    todos,
    storage,
    plugins: [inbox(team, leadName, () => leadBriefing(team))],
    tools: createLeadTools(team, axes, awaitTimeoutSeconds * 1000),
  })
  teams.set(lead, team)
  return lead
}

/**
 * The team `agent` leads, or `undefined` if it is not a lead built by {@link createTeam}.
 *
 * @param agent - A lead agent
 * @returns Its team
 */
export function teamOf(agent: Agent): Team | undefined {
  return teams.get(agent)
}

/**
 * Ends every teammate's session and clears the roster. Call when the lead's work is done.
 *
 * @param agent - A lead agent
 */
export async function shutdownTeam(agent: Agent): Promise<void> {
  await teams.get(agent)?.stopAll()
}

/** What every member of one team is built from, shared between the lead and the teammate builder. */
interface TeamContext {
  team: Team
  config: TeamConfig
  harnessOptions: HarnessAgentOptions
  todos: Todos
  storage: Storage
}

/** Builds a teammate from its resolved spec: a harness agent that knows its place on the team. */
async function buildTeammate(spec: AgentSpec, context: TeamContext): Promise<Agent> {
  const name = spec.name!
  const leadName = context.team.leadName
  const instructions = [spec.instructions?.trim(), teammateBriefing(leadName, name)].filter(Boolean).join('\n\n')
  logger.debug(`team_lead=<${leadName}>, teammate=<${name}> | building teammate`)

  return buildMember(
    {
      ...context.harnessOptions,
      instructions,
      // A teammate's turns are driven by its inbox, so its output belongs in the lead's report, not
      // interleaved with the lead's own stream.
      printer: false,
      ...(spec.model !== undefined && { model: spec.model }),
    },
    {
      name,
      todos: context.todos,
      storage: context.storage,
      plugins: [inbox(context.team, name, () => teammateReminder(context.team))],
      tools: createTeammateTools(context.team, name),
    }
  )
}

/** What a member adds to the harness options it is otherwise built from. */
interface MemberParts {
  name: string
  todos: Todos
  storage: Storage
  plugins: Plugin[]
  tools: Tool[]
}

/** Builds one member: a harness agent carrying the team's shared plugins and its own team tools. */
async function buildMember(harnessOptions: HarnessAgentOptions, parts: MemberParts): Promise<Agent> {
  return createHarness({
    ...harnessOptions,
    name: parts.name,
    // The harness ships its own deprecated `todos` plugin, whose `todo_write` would collide with
    // the per-item tools the team's list needs.
    builtinPlugins: (harnessOptions.builtinPlugins ?? []).filter((plugin) => plugin !== 'todos'),
    plugins: [
      ...(harnessOptions.plugins ?? []),
      parts.todos,
      new MessageBoard({ storage: parts.storage, stateKey: BOARD_KEY, author: parts.name }),
      ...parts.plugins,
    ],
    tools: [...(harnessOptions.tools ?? []), ...parts.tools],
  })
}

/**
 * The injector that delivers a member's mail. It runs on every model call, not just user turns, so
 * a message reaches a member that is mid-task rather than waiting for its next turn to start.
 */
function inbox(team: Team, name: string, standing: () => Promise<string | undefined>): ContextInjector {
  return new ContextInjector({
    name: `strands:team:inbox:${name}`,
    trigger: 'everyTurn',
    renderContent: async (): Promise<string | undefined> => renderInboxReminder(team, name, standing),
  })
}

/**
 * Drains `name`'s inbox into a reminder, alongside whatever standing context the member carries.
 *
 * Draining here is what delivers the mail, so the text is built once per message and the injector's
 * own replay rule is what keeps a retried call from losing it.
 */
async function renderInboxReminder(
  team: Team,
  name: string,
  standing: () => Promise<string | undefined>
): Promise<string | undefined> {
  const mail = team.mailbox.drain(name)
  const context = await standing()
  if (mail.length === 0 && !context) return undefined
  if (mail.length > 0) {
    logger.debug(`member=<${name}>, messages=<${mail.length}> | delivering team mail`)
  }
  const sections = [
    ...(mail.length > 0 ? [`New messages addressed to you:\n\n${renderInbox(mail)}`] : []),
    ...(context ? [context] : []),
  ]
  return `<system-reminder>\n${sections.join('\n\n')}\n</system-reminder>`
}

/** Standing context the lead sees once it has teammates: who is on the roster, and the shared work. */
async function leadBriefing(team: Team): Promise<string | undefined> {
  if (team.teammates.length === 0) return undefined
  const sections = [`You lead a team. Teammates:\n${team.renderRoster()}`, ...(await sharedState(team))]
  return (
    `${sections.join('\n\n')}\n\n` +
    'Teammates only reach you while you are still running, so use await_team rather than finishing ' +
    'your turn or doing their work yourself. A teammate shown as paused is waiting on an approval ' +
    'that only await_team can put to whoever is running you. Shut a teammate down once its work is done.'
  )
}

/** Standing context a teammate sees: the shared work, and what peers have written down about it. */
async function teammateReminder(team: Team): Promise<string | undefined> {
  const sections = await sharedState(team)
  return sections.length > 0 ? sections.join('\n\n') : undefined
}

/**
 * The shared state both briefings carry, as sections, omitting whichever channel is still empty.
 *
 * The board contributes only its index — subject, author, claim — so a reminder that rides on every
 * model call stays cheap. A member that wants the detail asks for the subject with `board_read`,
 * which is what keeps one teammate's prose off every other teammate's turn.
 */
async function sharedState(team: Team): Promise<string[]> {
  const [tasks, posts] = await Promise.all([team.tasks.list(), team.board.read({ limit: BOARD_INDEX_LIMIT })])
  return [
    ...(tasks.length > 0 ? [`Shared tasks:\n${team.tasks.renderTasks(tasks)}`] : []),
    ...(posts.length > 0 ? [`What your teammates have posted:\n${renderBoardIndex(posts)}`] : []),
  ]
}

/** One line per post: enough to know it exists and ask for it, not enough to cost a turn. */
function renderBoardIndex(posts: BoardEntry[]): string {
  return posts.map((post) => `  ${post.id} [${post.subject}] @${post.author}: ${post.claim}`).join('\n')
}

/** The teammate's place on the team, appended to whatever instructions its spec resolved to. */
function teammateBriefing(leadName: string, name: string): string {
  return (
    `You are "${name}", a teammate on an agent team led by "${leadName}". You have your own context ` +
    "window and none of the lead's conversation, so work from what you are sent.\n\n" +
    `Use send_message to reach ${leadName} or any teammate by name when you need that member to act: ` +
    'ask a question, challenge a conclusion you think is wrong, hand work over. Use board_post for ' +
    'anything the whole team should know about a file, module, or task — it reaches teammates who ' +
    'start after you write it, and board_read tells you what peers already found out about something ' +
    'before you start on it. Track your work on the shared task list: mark a task in_progress when ' +
    'you start and completed the moment you finish, since teammates may be blocked on it. When your ' +
    'work is done, call leave_team with a summary; that summary is the last thing the lead hears ' +
    'from you.'
  )
}

/** Resolves the policies governing what the lead may configure on a teammate. */
function resolveAxes(config: TeamConfig): TeammateAxes {
  const presets = config.presets !== undefined ? { ...config.presets } : { teammate: TEAMMATE }
  const defaultPreset = config.defaultPreset ?? Object.keys(presets)[0]
  if (defaultPreset !== undefined && !Object.hasOwn(presets, defaultPreset)) {
    throw new Error(`defaultPreset=<${defaultPreset}> | not one of: ${Object.keys(presets).join(', ')}`)
  }
  return {
    presets,
    defaultPreset,
    instructions: config.instructions ?? new Open(),
    model: config.model ?? new Inherit(),
    // Teammates are built from the lead's own harness options, so their tools are whatever that
    // configuration yields; there is no per-teammate tool axis to narrow.
    tools: new Inherit(),
  }
}
