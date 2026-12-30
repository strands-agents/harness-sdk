/**
 * Backoff strategies for computing delay between retry attempts.
 *
 * A `BackoffStrategy` is pure delay math: given a `BackoffContext`, it returns
 * how long to wait before the next attempt. Policy concerns — whether to retry,
 * whether to honor a server-provided `Retry-After` hint, max attempts, total
 * time budgets — live in the retry orchestration layer, not here.
 */

/**
 * Context passed to a {@link BackoffStrategy} for each retry decision.
 *
 * Treated as an open, additive-only contract: new optional fields may be added
 * over time, but existing fields will not be removed or repurposed.
 */
export interface BackoffContext {
  /**
   * 1-based count of the failures the retry strategy has retried with backoff, including the one that just failed.
   * Retries requested by other hooks, and retries of errors whose `shouldBackoff` is false, do not advance it.
   * Must be \>= 1.
   */
  attempt: number
  /** Milliseconds elapsed since the first failure retried with backoff in the current retry budget. */
  elapsedMs: number
  /** Previously computed delay, if any. Absent before the first retry. */
  lastDelayMs?: number
}

/**
 * Computes the delay before the next retry attempt.
 */
export interface BackoffStrategy {
  /**
   * Returns the delay in milliseconds before the next attempt.
   *
   * Must be a non-negative finite number. Implementations should treat
   * `ctx.attempt < 1` as a programmer error.
   */
  nextDelay(ctx: BackoffContext): number
}

/**
 * Supported jitter modes.
 *
 * - `none`: return the raw delay unchanged
 * - `full`: uniform random in `[0, raw]`
 * - `equal`: `raw/2 + uniform(0, raw/2)` (half fixed, half random)
 * - `decorrelated`: `uniform(baseMs, lastDelayMs * 3)`, capped at `maxMs`;
 *   falls back to `full` on the first retry when `lastDelayMs` is unavailable
 *
 * For jitter outside these modes, implement {@link BackoffStrategy} directly.
 */
export type JitterKind = 'none' | 'full' | 'equal' | 'decorrelated'

const JITTER_KINDS: readonly string[] = ['none', 'full', 'equal', 'decorrelated'] satisfies JitterKind[]

function validateAttempt(attempt: number, className: string): void {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`${className}: attempt must be an integer >= 1 (got ${attempt})`)
  }
}

function validateNonNegativeFinite(value: number, name: string, className: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${className}: ${name} must be a non-negative finite number (got ${value})`)
  }
}

function validateMaxMs(value: number, className: string): void {
  // Infinity is a valid "no cap"; NaN fails the comparison and is rejected.
  if (typeof value !== 'number' || !(value >= 0)) {
    throw new Error(`${className}: maxMs must be a non-negative number (got ${value})`)
  }
}

function validateJitter(jitter: string, className: string): void {
  if (!JITTER_KINDS.includes(jitter)) {
    throw new Error(`${className}: jitter must be one of ${JITTER_KINDS.join(', ')} (got ${jitter})`)
  }
}

/**
 * Options for {@link ConstantBackoff}.
 */
export interface ConstantBackoffOptions {
  /** Delay in ms returned for every retry. Default 1000. */
  delayMs?: number
}

/**
 * Constant backoff: returns the same delay for every retry.
 */
export class ConstantBackoff implements BackoffStrategy {
  private readonly _delayMs: number

  /**
   * @param opts - Delay configuration.
   * @throws Error when `delayMs` is negative or not finite.
   */
  constructor(opts: ConstantBackoffOptions = {}) {
    const delayMs = opts.delayMs ?? 1000
    validateNonNegativeFinite(delayMs, 'delayMs', 'ConstantBackoff')
    this._delayMs = delayMs
  }

  nextDelay(ctx: BackoffContext): number {
    validateAttempt(ctx.attempt, 'ConstantBackoff')
    return this._delayMs
  }
}

/**
 * Options for {@link LinearBackoff}.
 */
export interface LinearBackoffOptions {
  /** Base delay in ms. Delay grows as `baseMs * attempt`. Default 1000. */
  baseMs?: number
  /**
   * Upper bound applied before jitter; `Infinity` disables the cap. Default 30_000.
   * A single wait of a retry strategy is still limited to the largest timer delay (2^31 - 1 ms, about 24.8 days).
   */
  maxMs?: number
  /** Jitter mode. Default 'full'. */
  jitter?: JitterKind
}

/**
 * Linear backoff: delay grows as `baseMs * attempt`, capped at `maxMs`, then jittered.
 */
export class LinearBackoff implements BackoffStrategy {
  private readonly _baseMs: number
  private readonly _maxMs: number
  private readonly _jitter: JitterKind

  /**
   * @param opts - Delay configuration.
   * @throws Error when `jitter` is not a supported mode, `baseMs` is negative or not finite, or `maxMs` is
   * negative or NaN.
   */
  constructor(opts: LinearBackoffOptions = {}) {
    const baseMs = opts.baseMs ?? 1000
    const maxMs = opts.maxMs ?? 30_000
    const jitter = opts.jitter ?? 'full'
    validateJitter(jitter, 'LinearBackoff')
    validateNonNegativeFinite(baseMs, 'baseMs', 'LinearBackoff')
    validateMaxMs(maxMs, 'LinearBackoff')
    this._baseMs = baseMs
    // An uncapped (Infinity) maxMs is clamped so raw and jittered delays stay finite.
    this._maxMs = Math.min(maxMs, Number.MAX_VALUE)
    this._jitter = jitter
  }

  nextDelay(ctx: BackoffContext): number {
    validateAttempt(ctx.attempt, 'LinearBackoff')
    const raw = Math.min(this._maxMs, this._baseMs * ctx.attempt)
    return jitter(raw, this._jitter, this._baseMs, this._maxMs, ctx.lastDelayMs)
  }
}

/**
 * Options for {@link ExponentialBackoff}.
 */
export interface ExponentialBackoffOptions {
  /** Base delay in ms. Delay grows as `baseMs * multiplier^(attempt-1)`. Default 1000. */
  baseMs?: number
  /**
   * Upper bound applied before jitter; `Infinity` disables the cap. Default 30_000.
   * A single wait of a retry strategy is still limited to the largest timer delay (2^31 - 1 ms, about 24.8 days).
   */
  maxMs?: number
  /** Growth factor per attempt. Default 2. */
  multiplier?: number
  /** Jitter mode. Default 'full'. */
  jitter?: JitterKind
}

/**
 * Exponential backoff: delay grows as `baseMs * multiplier^(attempt-1)`,
 * capped at `maxMs`, then jittered.
 */
export class ExponentialBackoff implements BackoffStrategy {
  private readonly _baseMs: number
  private readonly _maxMs: number
  private readonly _multiplier: number
  private readonly _jitter: JitterKind

  /**
   * @param opts - Delay configuration.
   * @throws Error when `jitter` is not a supported mode, `baseMs` or `multiplier` is negative or not finite, or
   * `maxMs` is negative or NaN.
   */
  constructor(opts: ExponentialBackoffOptions = {}) {
    const baseMs = opts.baseMs ?? 1000
    const maxMs = opts.maxMs ?? 30_000
    const multiplier = opts.multiplier ?? 2
    const jitter = opts.jitter ?? 'full'
    validateJitter(jitter, 'ExponentialBackoff')
    validateNonNegativeFinite(baseMs, 'baseMs', 'ExponentialBackoff')
    validateMaxMs(maxMs, 'ExponentialBackoff')
    validateNonNegativeFinite(multiplier, 'multiplier', 'ExponentialBackoff')
    this._baseMs = baseMs
    // An uncapped (Infinity) maxMs is clamped so raw and jittered delays stay finite.
    this._maxMs = Math.min(maxMs, Number.MAX_VALUE)
    this._multiplier = multiplier
    this._jitter = jitter
  }

  nextDelay(ctx: BackoffContext): number {
    validateAttempt(ctx.attempt, 'ExponentialBackoff')
    // A zero base stays zero when the growth overflows to Infinity (0 * Infinity is NaN).
    const raw = this._baseMs === 0 ? 0 : Math.min(this._maxMs, this._baseMs * this._multiplier ** (ctx.attempt - 1))
    return jitter(raw, this._jitter, this._baseMs, this._maxMs, ctx.lastDelayMs)
  }
}

function jitter(raw: number, kind: JitterKind, baseMs: number, maxMs: number, lastDelayMs?: number): number {
  switch (kind) {
    case 'none':
      return raw
    case 'full':
      return Math.random() * raw
    case 'equal':
      return raw / 2 + Math.random() * (raw / 2)
    case 'decorrelated': {
      if (lastDelayMs === undefined) {
        return Math.random() * raw
      }
      // Standard decorrelated jitter: uniform(baseMs, min(maxMs, lastDelay * 3)).
      // The max() guards against the degenerate case where maxMs < baseMs,
      // which would otherwise produce an inverted range.
      const upper = Math.max(baseMs, Math.min(maxMs, lastDelayMs * 3))
      return baseMs + Math.random() * (upper - baseMs)
    }
  }
}
