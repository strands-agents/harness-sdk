/**
 * Offload conditions: when a strategy fires, how large content must be to act on, and what it protects.
 */

import { logger } from '../../../logging/logger.js'
import type { LocalAgent } from '../../../types/agent.js'
import type { ContextState } from '../../types.js'
import { DEFAULT_CONTEXT_WINDOW_LIMIT } from '../../../models/defaults.js'

/**
 * A share of a whole, written as a percent string such as `'70%'` or `'12.5%'`.
 *
 * @internal
 */
export type Percent = `${number}%`

/**
 * Conditions that determine when and how an offload strategy fires.
 *
 * - `contextUtilization` sets when the strategy fires. `0.8` or `'80%'` fires at 80% of the context window; a whole
 *   number of 1,000 or more fires at that many conversation tokens, and throws if it exceeds the model's context
 *   window.
 * - `blockThreshold` sets how large each block, or each message for target `'*'`, must be to act on. A whole number
 *   selects content larger than that many tokens; `'5%'` selects content larger than 5% of the context window (10,000
 *   tokens of a 200,000-token window).
 * - `preserveRecent` sets which matching messages it never touches. A whole number keeps that many of the newest;
 *   `'70%'` keeps the newest 70% of them.
 *
 * With no `contextUtilization`, the strategy runs before every model call, or on each message as it arrives when the
 * target isn't `'*'` and `preserveRecent` is unset or 0. `blockThreshold` doesn't change when it runs.
 *
 * Granularity: target `'*'` acts on whole messages, and `blockThreshold` measures each message. Drop removes them,
 * summarize merges each contiguous run, and truncate elides the middle and doesn't take a `blockThreshold`.
 * Any other target acts on each block, and `blockThreshold` measures each block. `contextUtilization` only gates when
 * the strategy fires, and `preserveRecent` only protects the newest matching messages.
 *
 * Strategies run as an ordered pipeline, so once an earlier strategy shrinks a block, it falls below the next
 * strategy's threshold and gets skipped.
 */
export interface OffloadConditions {
  /**
   * Context usage at or above which the strategy fires: `0.8` or `'80%'` of the context window, or a whole number of
   * 1,000 or more for conversation tokens, at most the model's context window.
   */
  contextUtilization?: number | Percent

  /**
   * Size above which a message (target `'*'`) or block is offloaded: a whole number of tokens above 0, or `'5%'` of the
   * context window. Unset, there is no size check. Media the token count measures as 0, alone or in a tool result,
   * always passes.
   */
  blockThreshold?: number | Percent

  /**
   * Newest matching messages never touched: a count, or `'70%'` of the matches, rounded up so a share above 0 keeps at
   * least one.
   */
  preserveRecent?: number | Percent
}

type ConditionName = keyof OffloadConditions

/**
 * A parsed condition: a count in the condition's unit, or a share of a whole.
 *
 * @internal
 */
export class ParsedCondition {
  /**
   * @param value - The count, or a share's percent as written
   * @param isShare - Whether `value` is a percent of a whole rather than a count
   */
  constructor(
    readonly value: number,
    readonly isShare: boolean
  ) {}

  /** The count this condition stands for out of `whole`, rounded up. */
  of(whole: number): number {
    // Multiplies before dividing: `percent / 100` is inexact for most percents, and the product of that and `whole`
    // lands just above the answer, so "7%" of 100 would round up to 8.
    return this.isShare ? Math.ceil((this.value * whole) / 100) : this.value
  }

  /** A share's fraction of the whole, for a condition compared against one directly. */
  get share(): number {
    return this.value / 100
  }
}

const PERCENT_PATTERN = /^\d+(\.\d+)?%$/

/** Smaller whole numbers are almost always a percent written without "%", like `contextUtilization: 80`. */
const MIN_UTILIZATION_TOKENS = 1000

interface ConditionRule {
  percentInRange: (percent: number) => boolean
  minCount: number
  expected: string
  floatShare: boolean
}

/** Per condition: the accepted range for a share, the smallest whole count, the accepted forms, and share form. */
const CONDITION_RULES: Record<ConditionName, ConditionRule> = {
  contextUtilization: {
    percentInRange: (percent: number): boolean => percent > 0 && percent <= 100,
    minCount: MIN_UTILIZATION_TOKENS,
    expected: `a number above 0 up to 1, a "N%" string up to "100%", or a whole token count of at least ${MIN_UTILIZATION_TOKENS}`,
    floatShare: true,
  },
  blockThreshold: {
    percentInRange: (percent: number): boolean => percent > 0 && percent < 100,
    minCount: 1,
    expected: 'a "N%" string below "100%" or a whole token count above 0',
    floatShare: false,
  },
  preserveRecent: {
    percentInRange: (percent: number): boolean => percent >= 0 && percent < 100,
    minCount: 0,
    expected: 'a "N%" string below "100%" or a whole message count',
    floatShare: false,
  },
}

const CONDITION_NAMES = new Intl.ListFormat('en', { type: 'disjunction' }).format(Object.keys(CONDITION_RULES))

/**
 * Parses one offload condition value: a `'N%'` string (or allowed float share) is a share, and a whole number is a
 * count.
 *
 * @param name - The condition name, whose rule the value must follow
 * @param raw - The value as supplied, or undefined when unset
 * @param label - The name to report in an error, for a condition that takes the same values under another name
 * @returns The parsed condition, or undefined when unset
 * @throws Error when the value is not accepted for the condition
 * @internal
 */
export function parseCondition(name: ConditionName, raw: unknown, label: string = name): ParsedCondition | undefined {
  if (raw === undefined) return undefined
  const rule = CONDITION_RULES[name]
  if (typeof raw === 'string' && PERCENT_PATTERN.test(raw)) {
    const percent = Number(raw.slice(0, -1))
    if (rule.percentInRange(percent)) return new ParsedCondition(percent, true)
  }
  if (rule.floatShare && typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 1) {
    const percent = Number((raw * 100).toPrecision(12))
    if (rule.percentInRange(percent)) return new ParsedCondition(percent, true)
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= rule.minCount) return new ParsedCondition(raw, false)
  throw new Error(`${label}=${formatConditionValue(raw)} is invalid: expected ${rule.expected}${percentHint(rule, raw)}`)
}

/** Suggests the right spelling for a rejected number that reads as a share or a percent. */
function percentHint(rule: ConditionRule, raw: unknown): string {
  if (typeof raw !== 'number' || !(raw > 0 && raw <= 100)) return ''
  // A fractional number above 1, like 1.5, is more likely a mistyped share than a percent.
  if (raw > 1 && !Number.isInteger(raw)) return ''
  const percent = raw <= 1 ? Number((raw * 100).toPrecision(6)) : raw
  if (rule.floatShare) {
    const share = raw <= 1 ? raw : Number((raw / 100).toPrecision(6))
    return `; for ${percent}%, write ${share} or "${percent}%"`
  }
  return `; for ${percent}%, write "${percent}%"`
}

function formatConditionValue(raw: unknown): string {
  return typeof raw === 'string' ? `"${raw}"` : String(raw)
}

/** The model's context window, falling back to the default `estimateUtilization` uses. */
function effectiveWindowLimit(agent: LocalAgent): number {
  return agent.model.modelInfo.limits?.contextWindow || DEFAULT_CONTEXT_WINDOW_LIMIT
}

/**
 * A strategy's parsed conditions, and what they resolve to on an agent.
 *
 * @internal
 */
export class ResolvedConditions {
  readonly contextUtilization: ParsedCondition | undefined
  readonly blockThreshold: ParsedCondition | undefined
  readonly preserveRecent: ParsedCondition | undefined

  /**
   * @param conditions - The conditions as supplied
   * @throws Error when a condition name is unknown or its value is invalid
   */
  constructor(conditions: OffloadConditions | undefined) {
    for (const name of Object.keys(conditions ?? {})) {
      if (!Object.hasOwn(CONDITION_RULES, name)) {
        throw new Error(`unknown condition "${name}": expected ${CONDITION_NAMES}`)
      }
    }
    this.contextUtilization = parseCondition('contextUtilization', conditions?.contextUtilization)
    this.blockThreshold = parseCondition('blockThreshold', conditions?.blockThreshold)
    const preserveRecent = parseCondition('preserveRecent', conditions?.preserveRecent)
    this.preserveRecent = preserveRecent?.value === 0 ? undefined : preserveRecent
  }

  /** Whether no condition narrows when or what the strategy acts on. */
  get isEmpty(): boolean {
    return (
      this.contextUtilization === undefined && this.blockThreshold === undefined && this.preserveRecent === undefined
    )
  }

  /** Whether something other than size defers the strategy past a message's arrival. */
  get defersArrival(): boolean {
    return this.contextUtilization !== undefined || this.preserveRecent !== undefined
  }

  /** Whether the utilization gate (if any) is open: on overflow, or at or above the configured share. */
  reached(context: ContextState): boolean {
    const utilization = this.contextUtilization
    if (!utilization || context.overflow) return true
    const share = utilization.isShare ? utilization.share : utilization.value / effectiveWindowLimit(context.agent)
    return context.utilization >= share
  }

  /** Tokens above which content is offloaded, or undefined when `blockThreshold` is unset so no size check applies. */
  thresholdTokens(agent: LocalAgent): number | undefined {
    const threshold = this.blockThreshold
    if (!threshold) return undefined
    return threshold.isShare ? threshold.of(effectiveWindowLimit(agent)) : threshold.value
  }

  /** `matching` without the newest ones `preserveRecent` protects. */
  withoutPreserved<T>(matching: T[]): T[] {
    const keep = this.preserveRecent?.of(matching.length) ?? 0
    return keep >= matching.length ? [] : matching.slice(0, matching.length - keep)
  }

  /**
   * Checks a token-count `contextUtilization` fits the model's context window.
   *
   * @throws Error when it is larger than the model's context window
   */
  checkFits(agent: LocalAgent): void {
    const utilization = this.contextUtilization
    if (!utilization || utilization.isShare) return
    const limit = agent.model.modelInfo.limits?.contextWindow
    if (!limit) {
      logger.warn(
        `contextUtilization=<${utilization.value}> | contextWindowLimit is not set on the model, skipping the context window check | set contextWindowLimit in your model config`
      )
      return
    }
    if (utilization.value <= limit) return
    throw new Error(
      `contextUtilization (${utilization.value}) is larger than the model's context window (${limit} tokens); use a smaller token count or a share like 0.8 or "80%"`
    )
  }
}
