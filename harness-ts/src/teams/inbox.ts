/**
 * Delivery of a member's mail, and the standing context that tells it what the team is doing.
 *
 * One instance serves the whole team. It resolves the member from the agent it is called with, so
 * the `subagent` delegates the harness rebuilds from a member's plugins are recognized as not being
 * on the roster and get nothing — neither a peer's mail nor a view of work that is not theirs.
 *
 * **Mail is delivered durably; standing context is not.** The two travel by different routes on
 * purpose. A message is said once and must stay said, so it arrives either as the prompt a
 * teammate's next turn runs on (the turn loop's job) or appended to the result of the tool call it
 * is in the middle of, which enters the conversation history like any other tool result. The lead's
 * own channel is `await_team`, whose result is a tool result too. Standing context — the roster, the
 * shared task list, the board index — rides an injector instead, where being replaced on every call
 * is the point: it is a current view rather than a message, and keeping every superseded copy would
 * cost a turn's worth of tokens to say nothing new.
 */

import { AfterToolCallEvent, HookOrder, TextBlock } from '@strands-agents/sdk'
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'
import { logger } from '../logging.js'
import { renderInbox } from './team.js'
import type { LocalAgent, Plugin } from '@strands-agents/sdk'
import type { BoardEntry } from '@strands-agents/sdk/vended-plugins/message-board'
import type { Team } from './team.js'

/** How many board entries a briefing carries before the index costs more than it tells anyone. */
const BOARD_INDEX_LIMIT = 12

/**
 * Gives every member of one team its mail and its view of the team's shared work.
 *
 * Attach the same instance to the lead and to every teammate; which member an agent is, and
 * whether it is one at all, is resolved per call.
 */
export class TeamInbox implements Plugin {
  readonly name = 'strands:team:inbox'
  private readonly _team: Team
  private readonly _injector: ContextInjector

  constructor(team: Team) {
    this._team = team
    this._injector = new ContextInjector({
      name: `${this.name}:standing`,
      trigger: 'everyTurn',
      renderContent: async (context): Promise<string | undefined> => this._standing(context.agent),
    })
  }

  initAgent(agent: LocalAgent): void {
    // Last, so a hook that asks for the tool call to be retried has already said so and the mail
    // is not appended to a result that is about to be thrown away.
    agent.addHook(AfterToolCallEvent, (event) => this._deliver(event), { order: HookOrder.SDK_LAST })
    this._injector.initAgent(agent)
  }

  /**
   * Hands a teammate whatever arrived while its tool call was running, on the call's own result.
   *
   * The lead is left out: it drains its inbox through `await_team`, and a second drain here would
   * take mail that call is waiting for.
   */
  private _deliver(event: AfterToolCallEvent): void {
    if (event.retry === true) return
    const name = this._team.memberOf(event.agent)
    if (name === undefined || name === this._team.leadName) return
    const mail = this._team.mailbox.drain(name)
    if (mail.length === 0) return
    logger.debug(`member=<${name}>, messages=<${mail.length}> | delivering team mail`)
    const text = `<system-reminder>\nNew messages addressed to you:\n\n${renderInbox(mail)}\n</system-reminder>`
    event.result = event.result.with({ content: [...event.result.content, new TextBlock(text)] })
  }

  /** What the team is doing, as the caller's role sees it. Nothing at all for a non-member. */
  private async _standing(agent: LocalAgent): Promise<string | undefined> {
    const name = this._team.memberOf(agent)
    if (name === undefined) return undefined
    const body = name === this._team.leadName ? await this._leadBriefing() : await this._teammateReminder()
    return body === undefined ? undefined : `<system-reminder>\n${body}\n</system-reminder>`
  }

  /** What the lead sees once it has teammates: who is on the roster, and the shared work. */
  private async _leadBriefing(): Promise<string | undefined> {
    if (this._team.teammates.length === 0) return undefined
    const sections = [`You lead a team. Teammates:\n${this._team.renderRoster()}`, ...(await this._sharedState())]
    return (
      `${sections.join('\n\n')}\n\n` +
      'Teammates only reach you while you are still running, so use await_team rather than finishing ' +
      'your turn or doing their work yourself. A teammate shown as paused is waiting on an approval ' +
      'that only await_team can put to whoever is running you. Shut a teammate down once its work is done.'
    )
  }

  /** What a teammate sees: the shared work, and what peers have written down about it. */
  private async _teammateReminder(): Promise<string | undefined> {
    const sections = await this._sharedState()
    return sections.length > 0 ? sections.join('\n\n') : undefined
  }

  /**
   * The shared state both briefings carry, as sections, omitting whichever channel is still empty.
   *
   * The board contributes only its index — subject, author, claim — so a view that rides on every
   * model call stays cheap. A member that wants the detail asks for the subject with `board_read`,
   * which is what keeps one teammate's prose off every other teammate's turn.
   */
  private async _sharedState(): Promise<string[]> {
    const [tasks, posts] = await Promise.all([
      this._team.tasks.list(),
      this._team.board.read({ limit: BOARD_INDEX_LIMIT }),
    ])
    return [
      ...(tasks.length > 0 ? [`Shared tasks:\n${this._team.tasks.renderTasks(tasks)}`] : []),
      ...(posts.length > 0 ? [`What your teammates have posted:\n${renderBoardIndex(posts)}`] : []),
    ]
  }
}

/** One line per post: enough to know it exists and ask for it, not enough to cost a turn. */
function renderBoardIndex(posts: BoardEntry[]): string {
  return posts.map((post) => `  ${post.id} [${post.subject}] @${post.author}: ${post.claim}`).join('\n')
}
