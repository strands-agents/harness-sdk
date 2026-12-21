/**
 * Default concrete retry strategy for model invocations.
 *
 * Implements {@link ModelRetryStrategy.computeRetryDecision} to retry failed model
 * calls classified by {@link isRetryable}, bounded by `maxAttempts`, with
 * delays computed by the configured {@link BackoffStrategy}.
 */

import type { AfterModelCallEvent } from '../hooks/events.js'
import { RetryableModelError } from '../errors.js'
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
   * Total model attempts before giving up and re-raising the error.
   * Must be \>= 1. Default {@link DEFAULT_MAX_ATTEMPTS}.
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
 * Every {@link RetryableModelError} is treated as retryable, which includes
 * {@link ModelThrottledError}, {@link ModelNetworkError} and {@link EmptyToolUseError}.
 * An error whose `shouldBackoff` is false is retried at once, without the backoff delay.
 * Subclass and override {@link isRetryable} to expand or narrow that set without
 * reimplementing the rest of the retry policy.
 *
 * State is per retry budget: timing state resets in {@link onFirstModelAttempt}, which the base class
 * calls when `event.attemptCount === 1`. A new turn and a router candidate switch each start a fresh
 * budget. The attempt counter itself is owned by the agent loop and read from
 * {@link AfterModelCallEvent.attemptCount}.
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

  // Backoff inputs advance only on retries that back off, so a no-backoff retry doesn't lengthen the next wait.
  private _backoffAttempt = 0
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
    return error instanceof RetryableModelError
  }

  protected override computeRetryDecision(event: AfterModelCallEvent): RetryDecision {
    const error = event.error
    if (error === undefined || !this.isRetryable(error)) {
      return { retry: false }
    }

    if (event.attemptCount >= this._maxAttempts) {
      logger.debug(
        `attempt_count=<${event.attemptCount}> max_attempts=<${this._maxAttempts}> | max retry attempts reached`
      )
      return { retry: false }
    }

    const shouldBackoff = !(error instanceof RetryableModelError) || error.shouldBackoff
    const waitMs = shouldBackoff ? this._nextBackoffDelay() : 0

    logger.debug(
      `retry_delay_ms=<${waitMs}> attempt_count=<${event.attemptCount}> max_attempts=<${this._maxAttempts}> ` +
        `| retryable model error, delaying before retry`
    )

    return { retry: true, waitMs }
  }

  protected override onFirstModelAttempt(): void {
    this._backoffAttempt = 0
    this._lastDelayMs = undefined
    this._firstFailureAt = undefined
  }

  private _nextBackoffDelay(): number {
    const now = Date.now()
    this._firstFailureAt ??= now
    this._backoffAttempt += 1
    const ctx: BackoffContext = { attempt: this._backoffAttempt, elapsedMs: now - this._firstFailureAt }
    if (this._lastDelayMs !== undefined) {
      ctx.lastDelayMs = this._lastDelayMs
    }
    this._lastDelayMs = this._backoff.nextDelay(ctx)
    return this._lastDelayMs
  }
}
