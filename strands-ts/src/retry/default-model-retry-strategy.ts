/**
 * Default concrete retry strategy for model invocations.
 *
 * Implements {@link ModelRetryStrategy.computeRetryDecision} to retry failed model
 * calls classified by {@link isRetryable}, bounded by `maxAttempts`, with
 * delays computed by the configured {@link BackoffStrategy}.
 */

import type { AfterModelCallEvent } from '../hooks/events.js'
import { ModelThrottledError, ModelNetworkError } from '../errors.js'
import { logger } from '../logging/logger.js'
import type { BackoffContext, BackoffStrategy } from './backoff-strategy.js'
import { ExponentialBackoff } from './backoff-strategy.js'
import { ModelRetryStrategy } from './model-retry-strategy.js'
import type { RetryDecision } from './retry-strategy.js'

const DEFAULT_MAX_ATTEMPTS = 6
const DEFAULT_BACKOFF_BASE_MS = 4_000
const DEFAULT_BACKOFF_MAX_MS = 240_000

/**
 * Options for {@link DefaultModelRetryStrategy}.
 */
export interface DefaultModelRetryStrategyOptions {
  /**
   * Retryable failures in a row (the first call's included) before giving up and re-raising the
   * error. Loop re-asks and hook-requested retries do not count. Must be \>= 1. Default {@link DEFAULT_MAX_ATTEMPTS}.
   */
  maxAttempts?: number
  /**
   * Backoff used to compute the delay between retries.
   * Default: `new ExponentialBackoff({ baseMs: DEFAULT_BACKOFF_BASE_MS, maxMs: DEFAULT_BACKOFF_MAX_MS })`.
   */
  backoff?: BackoffStrategy
}

/**
 * Retries failed model calls classified by the SDK as retryable.
 *
 * {@link ModelThrottledError} and {@link ModelNetworkError} are treated as
 * retryable — subclass and override {@link isRetryable} to expand or narrow
 * that set without reimplementing the rest of the retry policy.
 *
 * State is per retry budget: the strategy counts the retryable failures it sees and resets that count
 * and its timing state in {@link onFirstModelAttempt}. A new turn, a router candidate switch and a
 * successful call each start a fresh budget. The budget and backoff use this count, not
 * {@link AfterModelCallEvent.attemptCount}, so loop re-asks and hook-requested retries do not use it up.
 *
 * Hook precedence: {@link AfterModelCallEvent} fires hooks in reverse registration
 * order, so user-registered hooks run before this strategy. If a user hook sets
 * `event.retry = true` first, the base class returns early and does not stack
 * additional backoff on top.
 *
 * Sharing: a given instance tracks its own backoff state and must not be shared
 * across multiple agents. Create a separate instance per agent.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   model,
 *   retryStrategy: new DefaultModelRetryStrategy({ maxAttempts: 4 }),
 * })
 * ```
 */
export class DefaultModelRetryStrategy extends ModelRetryStrategy {
  readonly name: string = 'strands:default-model-retry-strategy'

  private readonly _maxAttempts: number
  private readonly _backoff: BackoffStrategy

  private _currentAttempt = 0
  private _lastDelayMs: number | undefined
  private _firstFailureAt: number | undefined

  constructor(opts: DefaultModelRetryStrategyOptions = {}) {
    super()
    const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error(`DefaultModelRetryStrategy: maxAttempts must be an integer >= 1 (got ${maxAttempts})`)
    }
    this._maxAttempts = maxAttempts
    this._backoff =
      opts.backoff ?? new ExponentialBackoff({ baseMs: DEFAULT_BACKOFF_BASE_MS, maxMs: DEFAULT_BACKOFF_MAX_MS })
  }

  /**
   * Whether `error` should be retried. Override to extend or narrow the
   * retryable set.
   */
  protected isRetryable(error: Error): boolean {
    return error instanceof ModelThrottledError || error instanceof ModelNetworkError
  }

  protected override computeRetryDecision(event: AfterModelCallEvent): RetryDecision {
    const error = event.error
    if (error === undefined || !this.isRetryable(error)) {
      return { retry: false }
    }

    this._currentAttempt++
    if (this._currentAttempt >= this._maxAttempts) {
      logger.debug(
        `current_attempt=<${this._currentAttempt}> max_attempts=<${this._maxAttempts}> | max retry attempts reached`
      )
      return { retry: false }
    }

    if (this._firstFailureAt === undefined) {
      this._firstFailureAt = Date.now()
    }

    const waitMs = this._backoff.nextDelay(this._buildContext(this._currentAttempt))

    logger.debug(
      `retry_delay_ms=<${waitMs}> current_attempt=<${this._currentAttempt}> max_attempts=<${this._maxAttempts}> ` +
        `| retryable model error, delaying before retry`
    )

    this._lastDelayMs = waitMs
    return { retry: true, waitMs }
  }

  /** @internal */
  override async retryModel(event: AfterModelCallEvent): Promise<void> {
    // Like Python, a success no hook retried (such as one the loop re-asks) starts a fresh budget.
    if (!event.retry && event.error === undefined) this._resetBudget()
    await super.retryModel(event)
  }

  protected override onFirstModelAttempt(): void {
    this._resetBudget()
  }

  private _resetBudget(): void {
    this._currentAttempt = 0
    this._lastDelayMs = undefined
    this._firstFailureAt = undefined
  }

  private _buildContext(currentAttempt: number): BackoffContext {
    const ctx: BackoffContext = {
      attempt: currentAttempt,
      elapsedMs: this._firstFailureAt === undefined ? 0 : Date.now() - this._firstFailureAt,
    }
    if (this._lastDelayMs !== undefined) {
      ctx.lastDelayMs = this._lastDelayMs
    }
    return ctx
  }
}
