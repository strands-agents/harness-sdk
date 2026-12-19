// All tests here are purely synchronous — strategies compute a delay number;
// no timers fire and nothing is awaited, so tests never wait real wall time.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  ConstantBackoff,
  LinearBackoff,
  ExponentialBackoff,
  type BackoffContext,
  type JitterKind,
} from '../backoff-strategy.js'

function ctx(partial: Partial<BackoffContext> = {}): BackoffContext {
  return { attempt: 1, elapsedMs: 0, ...partial }
}

describe('ConstantBackoff', () => {
  it('returns the configured delay regardless of attempt', () => {
    const bo = new ConstantBackoff({ delayMs: 250 })
    expect(bo.nextDelay(ctx({ attempt: 1 }))).toBe(250)
    expect(bo.nextDelay(ctx({ attempt: 5 }))).toBe(250)
  })

  it('defaults delayMs to 1000', () => {
    expect(new ConstantBackoff().nextDelay(ctx())).toBe(1000)
  })

  it('rejects attempts below 1', () => {
    const bo = new ConstantBackoff()
    expect(() => bo.nextDelay(ctx({ attempt: 0 }))).toThrow(/attempt must be an integer/)
  })
})

describe('LinearBackoff', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('grows as baseMs * attempt', () => {
    const bo = new LinearBackoff({ baseMs: 100, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 1 }))).toBe(100)
    expect(bo.nextDelay(ctx({ attempt: 2 }))).toBe(200)
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(300)
  })

  it('clamps to maxMs before jitter', () => {
    const bo = new LinearBackoff({ baseMs: 1000, maxMs: 2500, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 10 }))).toBe(2500)
  })

  it('applies full jitter by default (Math.random() * raw)', () => {
    const bo = new LinearBackoff({ baseMs: 100 })
    // attempt 4 → raw 400, Math.random() mocked to 0.5 → 200
    expect(bo.nextDelay(ctx({ attempt: 4 }))).toBe(200)
  })

  it('rejects attempts below 1', () => {
    const bo = new LinearBackoff()
    expect(() => bo.nextDelay(ctx({ attempt: 0 }))).toThrow(/attempt must be an integer/)
  })
})

describe('ExponentialBackoff', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('grows as baseMs * multiplier^(attempt-1)', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 1 }))).toBe(100)
    expect(bo.nextDelay(ctx({ attempt: 2 }))).toBe(200)
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(400)
    expect(bo.nextDelay(ctx({ attempt: 4 }))).toBe(800)
  })

  it('honors custom multiplier', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, multiplier: 3, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(900)
  })

  it('clamps to maxMs', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, maxMs: 500, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 10 }))).toBe(500)
  })

  it('applies full jitter by default', () => {
    const bo = new ExponentialBackoff({ baseMs: 100 })
    // attempt 3 → raw 400, Math.random() mocked to 0.5 → 200
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(200)
  })

  it('applies equal jitter as raw/2 + random*raw/2', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, jitter: 'equal' })
    // attempt 2 → raw 200, equal → 100 + 0.5*100 = 150
    expect(bo.nextDelay(ctx({ attempt: 2 }))).toBe(150)
  })

  it('applies no jitter when set to none', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(400)
  })

  it('falls back to full jitter for decorrelated when lastDelayMs missing', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, jitter: 'decorrelated' })
    expect(bo.nextDelay(ctx({ attempt: 3 }))).toBe(200)
  })

  it('applies decorrelated jitter as uniform(baseMs, min(maxMs, lastDelayMs*3))', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, maxMs: 10_000, jitter: 'decorrelated' })
    // lastDelayMs=200 → upper=min(10_000, 600)=600
    // random=0.5 → 100 + 0.5 * (600-100) = 350
    expect(bo.nextDelay(ctx({ attempt: 2, lastDelayMs: 200 }))).toBe(350)
  })

  it('caps decorrelated upper at maxMs', () => {
    const bo = new ExponentialBackoff({ baseMs: 100, maxMs: 500, jitter: 'decorrelated' })
    // lastDelayMs=1000 → upper=min(500, 3000)=500
    // random=0.5 → 100 + 0.5 * (500-100) = 300
    expect(bo.nextDelay(ctx({ attempt: 2, lastDelayMs: 1000 }))).toBe(300)
  })

  it('floors decorrelated upper at baseMs when lastDelay*3 < baseMs', () => {
    // Guards against inverted range: without max(baseMs, ...), upper=30 would be
    // below lower=100. The max clamp yields upper=baseMs, so delay stays at baseMs.
    const bo = new ExponentialBackoff({ baseMs: 100, maxMs: 500, jitter: 'decorrelated' })
    expect(bo.nextDelay(ctx({ attempt: 2, lastDelayMs: 10 }))).toBe(100)
  })

  it('rejects attempts below 1', () => {
    const bo = new ExponentialBackoff()
    expect(() => bo.nextDelay(ctx({ attempt: 0 }))).toThrow(/attempt must be an integer/)
  })

  it('rejects non-integer attempts', () => {
    const bo = new ExponentialBackoff()
    expect(() => bo.nextDelay(ctx({ attempt: 1.5 }))).toThrow(/attempt must be an integer/)
  })
})

describe('constructor validation', () => {
  const invalidNumber = '1' as unknown as number

  describe.each([
    ['ConstantBackoff', 'delayMs', (value: number) => new ConstantBackoff({ delayMs: value })],
    ['LinearBackoff', 'baseMs', (value: number) => new LinearBackoff({ baseMs: value })],
    ['ExponentialBackoff', 'baseMs', (value: number) => new ExponentialBackoff({ baseMs: value })],
    ['ExponentialBackoff', 'multiplier', (value: number) => new ExponentialBackoff({ multiplier: value })],
  ])('%s %s', (className, name, create) => {
    it.each([-1, Infinity, NaN, invalidNumber])('rejects %s', (value) => {
      expect(() => create(value)).toThrow(`${className}: ${name} must be a non-negative finite number`)
    })
  })

  describe.each([
    ['LinearBackoff', (maxMs: number) => new LinearBackoff({ baseMs: 100, maxMs, jitter: 'none' })],
    ['ExponentialBackoff', (maxMs: number) => new ExponentialBackoff({ baseMs: 100, maxMs, jitter: 'none' })],
  ])('%s maxMs', (className, create) => {
    it.each([-1, NaN, invalidNumber])('rejects %s', (value) => {
      expect(() => create(value)).toThrow(`${className}: maxMs must be a non-negative number`)
    })

    it('accepts Infinity as no cap', () => {
      const bo = create(Infinity)
      expect([1, 2].map((attempt) => bo.nextDelay(ctx({ attempt })))).toStrictEqual([100, 200])
    })
  })

  it.each([
    ['LinearBackoff', () => new LinearBackoff({ jitter: 'ful' as JitterKind })],
    ['ExponentialBackoff', () => new ExponentialBackoff({ jitter: 'ful' as JitterKind })],
  ])('%s rejects an unknown jitter', (className, create) => {
    expect(create).toThrow(`${className}: jitter must be one of none, full, equal, decorrelated (got ful)`)
  })
})

describe('ExponentialBackoff when growth overflows', () => {
  it.each([2, 1.5])('returns maxMs for multiplier %s', (multiplier) => {
    const bo = new ExponentialBackoff({ baseMs: 500, maxMs: 60_000, multiplier, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 2000 }))).toBe(60_000)
  })

  describe.each(['none', 'full', 'equal', 'decorrelated'] as const)('with uncapped maxMs and jitter %s', (jitter) => {
    it.each([2, 10])('stays finite for multiplier %s', (multiplier) => {
      const bo = new ExponentialBackoff({ baseMs: 1000, maxMs: Infinity, multiplier, jitter })
      const delay = bo.nextDelay(ctx({ attempt: 2000, lastDelayMs: Number.MAX_VALUE }))
      expect(Number.isFinite(delay)).toBe(true)
      expect(delay).toBeGreaterThanOrEqual(0)
    })
  })

  it('keeps a zero baseMs at zero', () => {
    const bo = new ExponentialBackoff({ baseMs: 0, maxMs: 60_000, multiplier: 1.5, jitter: 'none' })
    expect(bo.nextDelay(ctx({ attempt: 2000 }))).toBe(0)
  })
})
