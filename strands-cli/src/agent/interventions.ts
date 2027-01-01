import { createHarness, type HarnessAgentOptions } from '@strands-agents/harness'
import { resolveInterventions } from '@strands-agents/harness/internal'
import { createHash } from 'node:crypto'
import {
  AfterInvocationEvent,
  BeforeToolCallEvent,
  ExecuteToolStage,
  InterruptError,
  InterruptEvent,
  InterventionActions,
  InterventionHandler,
  Message,
  TextBlock,
  ToolResultBlock,
  type Agent,
  type JSONValue,
  type LocalAgent,
  type MessageData,
  type MiddlewareHandlerOf,
  type ToolResultBlockData,
} from '@strands-agents/sdk'

import { withDefaultEffort } from '../model/selection.js'
import type { AgentFactory } from '../project/typescript.js'
import { errorMessage } from '../terminal/text.js'
import { isRecord } from '../values.js'

export type ToolCallDecision = ReturnType<typeof InterventionActions.deny | typeof InterventionActions.proceed>
type Interrupt = InterruptEvent['interrupt']
type AskedCall = Pick<BeforeToolCallEvent, 'toolUse'> & { reason: string | undefined }
type ToolCallAction = Awaited<ReturnType<InterventionHandler['beforeToolCall']>>

/** Asks the user about a tool call. */
export interface ToolCallApprover {
  confirm(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision>
}

/**
 * Makes the interventions ask through `gate` where they would pause the agent, which nothing here resumes.
 * All they decide otherwise stays as it is.
 */
export function withApprovals(
  interventions: readonly InterventionHandler[],
  gate: ToolCallGate
): InterventionHandler[] {
  return interventions.map((handler) => {
    if (handler.beforeToolCall === InterventionHandler.prototype.beforeToolCall) return handler
    const beforeToolCall = async (event: BeforeToolCallEvent): Promise<ToolCallAction> => {
      const action = await decideToolCall(handler, event, gate)
      if (action.type === 'deny') gate.record(event, action)
      return action
    }
    // The proxy has a target of its own, because the properties of a frozen one cannot be replaced.
    return new Proxy(Object.create(handler) as InterventionHandler, {
      get(_target, property): unknown {
        if (property === 'beforeToolCall') return beforeToolCall
        const value: unknown = Reflect.get(handler, property, handler)
        // A handler with private fields only works as its own `this`. The SDK compares inherited methods by identity.
        return typeof value === 'function' && value !== Reflect.get(InterventionHandler.prototype, property)
          ? value.bind(handler)
          : value
      },
    })
  })
}

async function decideToolCall(
  handler: InterventionHandler,
  event: BeforeToolCallEvent,
  gate: ToolCallGate
): Promise<ToolCallAction> {
  const refused = gate.refuse(event)
  if (refused) return refused
  const action = await actionOf(handler, event)
  if (action.type !== 'confirm') return action
  try {
    const decision = await gate.confirm(event, approvalReason(action.prompt, event.toolUse))
    if (decision.type === 'deny' || !action.evaluate || action.evaluate(true)) return decision
    return InterventionActions.deny(`The approval check of ${handler.name} does not accept a plain yes.`)
  } catch (error) {
    // The handler's own `onError` could let the call run without an answer.
    return InterventionActions.deny(`The approval failed: ${errorMessage(error)}`)
  }
}

/**
 * Asks one handler, and settles here what the SDK would settle later, where the gate does not hear of a refusal and an
 * error does not stop the tool. A failed handler refuses the call, unless its `onError` lets it go on to the next one.
 */
async function actionOf(handler: InterventionHandler, event: BeforeToolCallEvent): Promise<ToolCallAction> {
  try {
    const action = (await handler.beforeToolCall(event)) as ToolCallAction | undefined
    if (!action) return InterventionActions.deny(`${handler.name} did not decide about the call.`)
    if (action.type === 'transform') {
      // Its type says that this returns nothing, which an async function also satisfies.
      await (action.apply(event) as void | Promise<void>)
      return InterventionActions.proceed()
    }
    if (action.type === 'confirm' && action.response !== undefined) {
      const evaluate = action.evaluate ?? InterventionActions.confirm(action.prompt).evaluate
      return evaluate?.(action.response)
        ? InterventionActions.proceed()
        : InterventionActions.deny(`Not confirmed: ${action.prompt}`)
    }
    return action
  } catch (error) {
    if (error instanceof InterruptError || handler.onError === 'proceed') throw error
    return InterventionActions.deny(`${handler.name} failed: ${errorMessage(error)}`)
  }
}

/** The SDK's human-in-the-loop prompt repeats the tool and its input around the reason. */
function approvalReason(prompt: string, { name, input }: BeforeToolCallEvent['toolUse']): string | undefined {
  const start = `Approve "${name}"`
  const end = `?\n  Input: ${JSON.stringify(input)}`
  if (!prompt.startsWith(start) || !prompt.endsWith(end)) return prompt
  return prompt.slice(start.length, -end.length).replace(/^ — /u, '') || undefined
}

/** The call in that prompt, for a call that is known only from it. */
function askedCall({ id, reason: prompt }: Interrupt): AskedCall[] {
  const [, name, reason, input] = /^Approve "(.*?)"(?: — ([^]*))?\?\n {2}Input: (.*)$/u.exec(String(prompt)) ?? []
  if (name === undefined || input === undefined) return []
  try {
    return [{ toolUse: { name, input: JSON.parse(input) as JSONValue, toolUseId: id }, reason }]
  } catch {
    return []
  }
}

/**
 * A tool of `agent` can run another agent that asks about its own calls, which pauses the whole turn. The user answers
 * here, and the turn goes on. A question that is not about a tool call still ends the turn.
 */
export function answerPausedAgents(agent: Agent, gate: ToolCallGate): void {
  const paused: Interrupt[] = []
  agent.addHook(InterruptEvent, ({ interrupt }) => void paused.push(interrupt))
  agent.addHook(AfterInvocationEvent, async (event) => {
    const interrupts = paused.splice(0)
    const calls = interrupts.flatMap(askedCall)
    if (calls.length === 0 || calls.length < interrupts.length) return
    const answers = []
    for (const { toolUse, reason } of calls) {
      const { invocationState } = event
      const call = new BeforeToolCallEvent({ agent, toolUse, tool: undefined, invocationState })
      const decision = gate.refuse(call) ?? (await gate.confirm(call, reason))
      if (agent.cancelSignal.aborted) return
      answers.push({ interruptResponse: { interruptId: toolUse.toolUseId, response: decision.type === 'proceed' } })
    }
    event.resume = answers
  })
}

const CHANGED_CALL_REASON = 'The call changed after you approved it.'

type CallCheck = (later: BeforeToolCallEvent) => boolean

/** Remembers a call as it is now, without its event or input. The result tells whether `later` is the same call. */
function pinCall(event: BeforeToolCallEvent): CallCheck {
  const tool = toolOf(event)
  const call = toolCallKey(event)
  return (later) => toolOf(later) === tool && toolCallKey(later) === call
}

/** The tool that the SDK runs for the call. */
function toolOf({ agent, selectedTool, toolUse }: BeforeToolCallEvent): BeforeToolCallEvent['selectedTool'] {
  return selectedTool ?? agent.toolRegistry.get(toolUse.name)
}

function toolCallKey({ toolUse }: BeforeToolCallEvent): string {
  // The SDK takes its own flag out of the input before the tool runs.
  const input = isRecord(toolUse.input) ? { ...toolUse.input, _background_execution: undefined } : toolUse.input
  return createHash('sha256')
    .update(JSON.stringify([toolUse.toolUseId, toolUse.name, input], (_key, value: unknown) => sortKeys(value)))
    .digest('base64')
}

function sortKeys(value: unknown): unknown {
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
}

interface JudgedCall {
  decision: ToolCallDecision
  unchanged: CallCheck
  approved: boolean
  /** The call runs and waits for an answer. The SDK starts it again to go on. */
  paused?: boolean
}

/**
 * Runs after the interventions and holds each tool call to the one that was judged. Later hooks and middleware can still
 * change it, so it is compared right before the tool runs, and judged again if it is another one.
 */
export abstract class ToolCallGate extends InterventionHandler {
  override readonly onError = 'deny'
  /** The calls that the user approved for an intervention. */
  private readonly _approved = new WeakMap<BeforeToolCallEvent, CallCheck>()
  private readonly _agents = new WeakMap<LocalAgent, Map<string, JudgedCall>>()

  /** Refuses a call that nothing can approve, so that no intervention asks about it. */
  refuse(_event: BeforeToolCallEvent): ToolCallDecision | undefined {
    return undefined
  }

  /** Decides about a call that the user did not approve for an intervention. */
  protected abstract judge(event: BeforeToolCallEvent): Promise<ToolCallDecision>

  protected abstract ask(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision>

  /** Asks for an intervention. An approval also counts for the gate, as long as the call stays as it is now. */
  async confirm(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision> {
    const unchanged = pinCall(event)
    const decision = this._isResumed(event)
      ? InterventionActions.proceed()
      : await ifUnchanged(event, () => this.ask(event, reason))
    if (decision.type === 'proceed') this._approved.set(event, unchanged)
    return decision
  }

  override async beforeToolCall(event: BeforeToolCallEvent): Promise<ToolCallDecision> {
    const unchanged = this._approved.get(event)
    const decision =
      unchanged?.(event) || this._isResumed(event)
        ? (this.refuse(event) ?? InterventionActions.proceed())
        : await this._decide(event, unchanged !== undefined)
    this.record(event, decision)
    return decision
  }

  /** Remembers a decision, also that of an intervention that refuses the call and so ends its way here. */
  record(event: BeforeToolCallEvent, decision: ToolCallDecision): void {
    this._callsOf(event.agent).set(event.toolUse.toolUseId, {
      decision,
      unchanged: pinCall(event),
      approved: this._approved.has(event),
    })
  }

  private _isResumed(event: BeforeToolCallEvent): boolean {
    const judged = this._callsOf(event.agent).get(event.toolUse.toolUseId)
    return judged?.paused === true && judged.unchanged(event)
  }

  /** `askAgain` is for a call that changed after its approval. */
  private async _decide(event: BeforeToolCallEvent, askAgain: boolean): Promise<ToolCallDecision> {
    const refused = this.refuse(event)
    if (refused) return refused
    return ifUnchanged(event, () => (askAgain ? this.ask(event, CHANGED_CALL_REASON) : this.judge(event)))
  }

  private _callsOf(agent: LocalAgent): Map<string, JudgedCall> {
    const known = this._agents.get(agent)
    if (known) return known
    const calls = new Map<string, JudgedCall>()
    this._agents.set(agent, calls)
    // Added at the first call, so that it is inside the middleware of the agent's plugins.
    agent.addMiddleware(ExecuteToolStage, this._check(calls))
    return calls
  }

  private _check(calls: Map<string, JudgedCall>): MiddlewareHandlerOf<typeof ExecuteToolStage> {
    const decide = (event: BeforeToolCallEvent): Promise<ToolCallDecision> | ToolCallDecision => {
      const judged = calls.get(event.toolUse.toolUseId)
      return judged?.unchanged(event) ? judged.decision : this._decide(event, judged?.approved === true)
    }
    return async function* (context, next) {
      const { agent, toolUse, tool, invocationState, cancelSignal } = context
      const event = new BeforeToolCallEvent({ agent, toolUse, tool, invocationState })
      event.selectedTool = tool
      const decision = await decide(event)
      if (decision.type === 'proceed' && !cancelSignal.aborted) {
        try {
          return yield* next(context)
        } catch (error) {
          const judged = calls.get(toolUse.toolUseId)
          if (judged && error instanceof InterruptError) judged.paused = true
          throw error
        }
      }
      const reason = decision.type === 'deny' ? decision.reason : 'The call was cancelled.'
      const content = [new TextBlock(`DENIED: ${reason}`)]
      return { result: new ToolResultBlock({ toolUseId: toolUse.toolUseId, status: 'error', content }) }
    }
  }
}

/** Refuses a call that changes while `decide` waits for the user. */
async function ifUnchanged(
  event: BeforeToolCallEvent,
  decide: () => Promise<ToolCallDecision>
): Promise<ToolCallDecision> {
  const unchanged = pinCall(event)
  const decision = await decide()
  return decision.type === 'deny' || unchanged(event)
    ? decision
    : InterventionActions.deny('The call changed while it waited for approval.')
}

/** The gate outside the chat, where only the interventions ask. */
class ApprovalGate extends ToolCallGate {
  readonly name = 'strands-cli:approval-check'

  constructor(private readonly _approver: ToolCallApprover) {
    super()
  }

  protected override judge(): Promise<ToolCallDecision> {
    return Promise.resolve(InterventionActions.proceed())
  }

  protected override ask(event: BeforeToolCallEvent, reason?: string): Promise<ToolCallDecision> {
    return this._approver.confirm(event, reason)
  }
}

/** Builds an agent outside the chat, where only the configured interventions gate tool calls. */
export async function buildWithApprovals(
  options: HarnessAgentOptions,
  approver: ToolCallApprover,
  build: AgentFactory = async (configured, prepare) => createHarness(prepare ? await prepare(configured) : configured)
): Promise<Agent> {
  const gate = new ApprovalGate(approver)
  // An authored agent can have other interventions each time that it is built, so they are only known here.
  const agent = await build(options, async (authored) => {
    const configured = withDefaultEffort(authored)
    if (configured.interventions === undefined) return configured
    const interventions = withApprovals(await resolveInterventions(configured.interventions), gate)
    return { ...configured, interventions: [...interventions, gate] }
  })
  answerPausedAgents(agent, gate)
  return agent
}

const DROPPED_CALL = 'The last run stopped while a tool call waited for approval. That call did not finish.'
const NO_RESULT = 'No result. The run stopped while a tool call waited for approval.'

/** The interrupt state in a snapshot. The SDK has no public type for it. */
interface InterruptState {
  activated: boolean
  pendingToolExecution?: PendingCalls
}

interface PendingCalls {
  assistantMessageData: MessageData
  completedToolResults: Record<string, { toolResult: ToolResultBlockData }>
}

/** Adds the calls of a dropped turn to the history, where the SDK puts them only when all of them have ended. */
function closeDroppedTurn(agent: Agent, pending: PendingCalls | undefined): void {
  if (pending) {
    const calls = Message.fromJSON(pending.assistantMessageData)
    const ids = calls.content.flatMap((block) => (block.type === 'toolUseBlock' ? [block.toolUseId] : []))
    const content = ids.map((toolUseId) => {
      const result = pending.completedToolResults[toolUseId]
      return result
        ? ToolResultBlock.fromJSON(result)
        : new ToolResultBlock({ toolUseId, status: 'error', content: [new TextBlock(NO_RESULT)] })
    })
    agent.messages.push(calls, new Message({ role: 'user', content }))
  }
  if (agent.messages.at(-1)?.role === 'user') {
    agent.messages.push(new Message({ role: 'assistant', content: [new TextBlock(DROPPED_CALL)] }))
  }
}

/**
 * Drops a question that a closed or older chat left open, so that the agent takes messages again. Its tool call
 * never finishes. Returns what to tell the user, if there was such a question. Call it before each turn.
 */
export function dropPendingInterrupt(agent: Agent): string | undefined {
  const snapshot = agent.takeSnapshot({ include: ['interrupts'] })
  const state = snapshot.data.interrupts as unknown as InterruptState | null | undefined
  if (!state?.activated) return undefined
  try {
    agent.loadSnapshot({ ...snapshot, data: { interrupts: { interrupts: {}, activated: false } } })
  } catch (error) {
    // The SDK refuses to restore a snapshot while background tasks run.
    throw new Error(
      'This session waits for an answer from an earlier run, and its background agents keep it from going on. ' +
        'Close the session and open it again.',
      { cause: error }
    )
  }
  closeDroppedTurn(agent, state.pendingToolExecution)
  return DROPPED_CALL
}
