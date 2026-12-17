/**
 * Abstract base class for model-retry strategies.
 */

import { AfterModelCallEvent } from '../hooks/events.js'
import { logger } from '../logging/logger.js'
import type { Plugin } from '../plugins/plugin.js'
import type { LocalAgent } from '../types/agent.js'
import { REFUSAL_STOP_REASONS } from '../types/messages.js'
import type { RetryDecision } from './retry-strategy.js'

/**
 * Abstract base class for model-retry strategies.
 *
 * A {@link ModelRetryStrategy} is a {@link Plugin} that retries failed model
 * calls. Subclasses implement {@link computeRetryDecision} to answer *whether* to retry
 * and *how long* to wait; the base class orchestrates the rest:
 *
 * 1. Short-circuits if another hook already set `event.retry` (no stacked delay).
 * 2. On success events (`event.error === undefined`), retries a safety filter stop (`refusal` or
 *    `contentFiltered`) at once, up to the constructor's `refusalRetries` times per retry budget, and otherwise returns.
 * 3. Calls {@link onFirstModelAttempt} when a fresh retry budget starts
 *    (`event.attemptCount === 1`), letting stateful subclasses clear per-budget state.
 * 4. Invokes {@link computeRetryDecision}; on `retry: true`, sleeps for `waitMs` then
 *    sets `event.retry = true`.
 *
 * Other retry kinds (e.g. tool retries) will land as *sibling* abstract
 * classes, not as additional methods on this one — different retry kinds
 * have different unit-of-work boundaries and don't share a single state
 * contract.
 *
 * Single-agent attachment: instances typically carry per-budget state, so
 * sharing one instance across agents would let their calls trample each
 * other. The base class throws on attempts to attach to a different agent.
 */
export abstract class ModelRetryStrategy implements Plugin {
  /**
   * A stable string identifier for this retry strategy.
   */
  abstract readonly name: string

  private readonly _refusalRetries: number
  private _attachedAgent: LocalAgent | undefined
  private _refusalsRetried = 0

  constructor({ refusalRetries = 0 }: { refusalRetries?: number | undefined } = {}) {
    if (!Number.isInteger(refusalRetries) || refusalRetries < 0) {
      throw new Error(`${new.target.name}: refusalRetries must be an integer >= 0 (got ${refusalRetries})`)
    }
    this._refusalRetries = refusalRetries
  }

  /**
   * Decide whether to retry the failed model call, and how long to wait first.
   *
   * Called only for error events that have not already been marked for retry
   * by another hook. The base class has already filtered out successes and
   * short-circuited events where `event.retry` is true, so implementations
   * only need to reason about `event.error`.
   *
   * Return `{ retry: false }` to let the error propagate. Return
   * `{ retry: true, waitMs }` to retry after sleeping for `waitMs`
   * milliseconds.
   */
  protected abstract computeRetryDecision(event: AfterModelCallEvent): RetryDecision | Promise<RetryDecision>

  /**
   * Called when `event.attemptCount === 1`, at the start of a fresh retry budget. This occurs on a new
   * turn and when model routing switches candidates. Subclasses with per-budget state override this to
   * clear it; the default is a no-op.
   */
  protected onFirstModelAttempt(): void {}

  /**
   * @internal
   * Hook callback invoked by the agent on every {@link AfterModelCallEvent}.
   * Subclasses should override {@link computeRetryDecision} or
   * {@link onFirstModelAttempt} instead of this method.
   */
  async retryModel(event: AfterModelCallEvent): Promise<void> {
    // Reset per-budget state before any short-circuit, including when another hook already requested
    // retry on the first attempt.
    if (event.attemptCount === 1) {
      this._refusalsRetried = 0
      this.onFirstModelAttempt()
    }

    if (event.retry) return
    if (event.error === undefined) {
      this._retryRefusal(event)
      return
    }

    const decision = await this.computeRetryDecision(event)
    if (!decision.retry) return

    if (!Number.isFinite(decision.waitMs) || decision.waitMs < 0) {
      throw new Error(`RetryDecision: waitMs must be a non-negative finite number (got ${decision.waitMs})`)
    }
    await sleep(decision.waitMs, event.agent.cancelSignal)
    event.retry = true
  }

  /**
   * Initialize the retry strategy with the agent instance.
   *
   * Enforces the single-agent attachment guard and registers the
   * {@link AfterModelCallEvent} hook that drives retry orchestration.
   *
   * Subclasses that override this method MUST call `super.initAgent(agent)`
   * to preserve the attachment guard and hook registration. Additional
   * hooks may be registered after the `super` call.
   *
   * @param agent - The agent to register hooks with
   */
  initAgent(agent: LocalAgent): void {
    if (this._attachedAgent !== undefined && this._attachedAgent !== agent) {
      throw new Error(
        `${this.constructor.name}: instance is already attached to another agent. ` +
          'Create a separate instance per agent.'
      )
    }
    this._attachedAgent = agent

    agent.addHook(AfterModelCallEvent, (event) => this.retryModel(event))
  }

  private _retryRefusal(event: AfterModelCallEvent): void {
    const stopReason = event.stopData?.stopReason
    if (stopReason === undefined || !REFUSAL_STOP_REASONS.has(stopReason)) return
    if (this._refusalsRetried >= this._refusalRetries) return

    this._refusalsRetried += 1
    logger.debug(
      `stop_reason=<${stopReason}> refusal_retry=<${this._refusalsRetried}> refusal_retries=<${this._refusalRetries}> ` +
        '| safety filter stopped the model response, retrying'
    )
    event.retry = true
  }
}

/**
 * Largest delay `setTimeout` accepts (about 24.8 days). It resets a larger delay to 1 ms.
 */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Wait `ms` milliseconds, or until `signal` aborts. A wait longer than {@link MAX_TIMER_MS} is chained over
 * several timers so it lasts the full time.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()

  return new Promise((resolve) => {
    let timer: ReturnType<typeof globalThis.setTimeout>
    const onAbort = (): void => {
      globalThis.clearTimeout(timer)
      // Resolve so the retry loop can re-check cancellation before another model attempt.
      resolve()
    }
    const wait = (remainingMs: number): void => {
      timer = globalThis.setTimeout(
        () => {
          if (remainingMs > MAX_TIMER_MS) {
            wait(remainingMs - MAX_TIMER_MS)
            return
          }
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
        Math.min(remainingMs, MAX_TIMER_MS)
      )
    }
    wait(ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
