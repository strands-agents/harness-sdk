/**
 * Fire the agent's tool-call hooks for a call a tool makes on its own (a programmatic tool caller's inner
 * call, a `web_fetch` redirect hop), so interventions and permission rules see it like any other call.
 */

import {
  AfterToolCallEvent,
  BeforeToolCallEvent,
  type JSONValue,
  type LocalAgent,
  type Tool,
  type ToolContext,
  type ToolResultBlock,
  type ToolUseData,
} from '@strands-agents/sdk'

export interface HookInvoker {
  invokeCallbacks<T>(event: T): Promise<T>
}

/**
 * The agent's hook registry. The SDK exposes it only for registration (`agent.addHook`), so firing
 * events for nested calls has to reach the private field; when that fails the call is refused rather
 * than run ungated, because the hooks are where `interventions` enforce policy.
 */
export function hookInvoker(agent: LocalAgent, toolName: string): HookInvoker {
  const registry = (agent as unknown as { _hooksRegistry?: Partial<HookInvoker> })._hooksRegistry
  if (typeof registry?.invokeCallbacks !== 'function') {
    throw new Error(`Cannot reach the agent's hooks to gate the call to '${toolName}'; refusing to run it ungated.`)
  }
  return registry as HookInvoker
}

/** What the `beforeToolCall` hooks decided about a nested call. */
export type BeforeToolCallOutcome =
  | { type: 'proceed'; event: BeforeToolCallEvent }
  | { type: 'approval'; reason: string }
  | { type: 'cancelled' }
  | { type: 'denied'; reason: string | undefined }

class ApprovalRequired extends Error {}

/**
 * Fire `BeforeToolCallEvent` for a nested call. An approval request cannot be asked mid-call, so it is
 * refused out of band rather than only by throwing from `interrupt`, since a handler with
 * `onError: 'proceed'` would swallow that throw.
 */
export async function beforeToolCall(
  agent: LocalAgent,
  hooks: HookInvoker,
  toolUse: ToolUseData,
  tool: Tool,
  invocationState: ToolContext['invocationState'],
  signal: AbortSignal
): Promise<BeforeToolCallOutcome> {
  const event = new BeforeToolCallEvent({ agent, toolUse, tool, invocationState })
  let approval: string | undefined
  event.interrupt = <T>(params: { name: string; reason?: string; response?: JSONValue }): T => {
    if (params.response !== undefined) {
      return params.response as T
    }
    approval = params.reason ?? params.name ?? 'no reason given'
    throw new ApprovalRequired()
  }
  try {
    await hooks.invokeCallbacks(event)
  } catch (error) {
    // A handler with `onError: 'throw'` (the HumanInTheLoop default) re-raises the sentinel; any other
    // error is a real hook failure.
    if (!(error instanceof ApprovalRequired)) {
      throw error
    }
  }
  if (approval !== undefined) return { type: 'approval', reason: approval }
  // The hooks may have taken long enough (an approval classifier, say) for the run to end.
  if (signal.aborted) return { type: 'cancelled' }
  if (event.cancel) return { type: 'denied', reason: typeof event.cancel === 'string' ? event.cancel : undefined }
  return { type: 'proceed', event }
}

/** Fire `AfterToolCallEvent` for a nested call and return the (possibly hook-replaced) result. */
export async function afterToolCall(
  agent: LocalAgent,
  hooks: HookInvoker,
  toolUse: ToolUseData,
  tool: Tool,
  result: ToolResultBlock,
  invocationState: ToolContext['invocationState']
): Promise<ToolResultBlock> {
  const event = new AfterToolCallEvent({ agent, toolUse, tool, result, invocationState })
  return (await hooks.invokeCallbacks(event)).result
}
