// Tests use vi.useFakeTimers() so the internal `await sleep(...)` never waits
// real wall time — timers are advanced manually with vi.advanceTimersByTimeAsync.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DefaultModelRetryStrategy } from '../default-model-retry-strategy.js'
import { ModelRetryStrategy } from '../model-retry-strategy.js'
import type { RetryDecision } from '../retry-strategy.js'
import { ConstantBackoff, type BackoffStrategy } from '../backoff-strategy.js'
import { AfterModelCallEvent } from '../../hooks/events.js'
import { ModelThrottledError, ModelNetworkError } from '../../errors.js'
import { Message } from '../../types/messages.js'
import { createMockAgent, invokeTrackedHook, type MockAgent } from '../../__fixtures__/agent-helpers.js'

function makeErrorEvent(agent: MockAgent, error: Error, attemptCount: number): AfterModelCallEvent {
  return new AfterModelCallEvent({ agent, model: {} as never, attemptCount, error, invocationState: {} })
}

describe('DefaultModelRetryStrategy', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('registers an AfterModelCallEvent hook', () => {
    const strategy = new DefaultModelRetryStrategy()
    const agent = createMockAgent()
    strategy.initAgent(agent)
    const types = agent.trackedHooks.map((h) => h.eventType)
    expect(types).toContain(AfterModelCallEvent)
  })

  it('exposes the plugin name', () => {
    expect(new DefaultModelRetryStrategy().name).toBe('strands:default-model-retry-strategy')
  })

  it('is a ModelRetryStrategy', () => {
    expect(new DefaultModelRetryStrategy()).toBeInstanceOf(ModelRetryStrategy)
  })

  it('rejects maxAttempts below 1', () => {
    expect(() => new DefaultModelRetryStrategy({ maxAttempts: 0 })).toThrow(/maxAttempts/)
  })

  it('sets retry=true on ModelThrottledError and sleeps for the configured delay', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 500 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelThrottledError('rate limited'), 1)
    const pending = invokeTrackedHook(agent, event)

    // Before the timer advances, the hook is still awaiting sleep — retry not yet set.
    await vi.advanceTimersByTimeAsync(499)
    expect(event.retry).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(event.retry).toBe(true)
  })

  it('waits the full delay when it exceeds the setTimeout limit', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 3_000_000_000 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelThrottledError('rate limited'), 1)
    const pending = invokeTrackedHook(agent, event)

    // setTimeout resets a delay above 2^31 - 1 ms to 1 ms, which would retry at once.
    await vi.advanceTimersByTimeAsync(2 ** 31 - 1)
    expect(event.retry).toBeUndefined()

    await vi.advanceTimersByTimeAsync(3_000_000_000 - 2 ** 31)
    expect(event.retry).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(event.retry).toBe(true)
  })

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
    'throws without retrying when computeRetryDecision returns waitMs %s',
    async (waitMs) => {
      class BadWaitStrategy extends DefaultModelRetryStrategy {
        override readonly name = 'test:bad-wait'
        protected override computeRetryDecision(): RetryDecision {
          return { retry: true, waitMs }
        }
      }

      const strategy = new BadWaitStrategy()
      const agent = createMockAgent()
      strategy.initAgent(agent)

      const event = makeErrorEvent(agent, new ModelThrottledError('rate limited'), 1)
      await expect(invokeTrackedHook(agent, event)).rejects.toThrow(
        `RetryDecision: waitMs must be a non-negative finite number (got ${waitMs})`
      )
      expect(event.retry).toBeUndefined()
    }
  )

  it('sets retry=true on ModelNetworkError', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 500 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelNetworkError('connection dropped'), 1)
    const pending = invokeTrackedHook(agent, event)
    await vi.advanceTimersByTimeAsync(500)
    await pending

    expect(event.retry).toBe(true)
  })

  it('does not schedule a backoff timer when cancellation was already requested', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 500 }),
    })
    const controller = new AbortController()
    controller.abort()
    const agent = createMockAgent({ extra: { cancelSignal: controller.signal } })
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelThrottledError('rate limited'), 1)
    await invokeTrackedHook(agent, event)

    expect(event.retry).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not retry non-retryable errors', async () => {
    const strategy = new DefaultModelRetryStrategy({
      backoff: new ConstantBackoff({ delayMs: 10 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new Error('boom'), 1)
    await invokeTrackedHook(agent, event)
    expect(event.retry).toBeUndefined()
  })

  it('stops retrying once maxAttempts is reached', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 1 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    // Attempt 1 → retry
    const e1 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const p1 = invokeTrackedHook(agent, e1)
    await vi.advanceTimersByTimeAsync(1)
    await p1
    expect(e1.retry).toBe(true)

    // Attempt 2 → retry
    const e2 = makeErrorEvent(agent, new ModelThrottledError('x'), 2)
    const p2 = invokeTrackedHook(agent, e2)
    await vi.advanceTimersByTimeAsync(1)
    await p2
    expect(e2.retry).toBe(true)

    // Attempt 3 → at max, should not retry
    const e3 = makeErrorEvent(agent, new ModelThrottledError('x'), 3)
    await invokeTrackedHook(agent, e3)
    expect(e3.retry).toBeUndefined()
  })

  it('skips work if another hook already requested retry', async () => {
    const strategy = new DefaultModelRetryStrategy({
      maxAttempts: 5,
      backoff: new ConstantBackoff({ delayMs: 1000 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    event.retry = true

    // Should return immediately with no sleep — if it tried to sleep we'd see
    // hung test state; resolving without advancing timers proves the skip.
    await invokeTrackedHook(agent, event)
    expect(event.retry).toBe(true)
  })

  it('clears backoff state at the start of each new turn', async () => {
    // The strategy resets state on `attemptCount === 1` regardless of how
    // the prior turn ended. This exercises that: a turn racks up a retry
    // (lastDelayMs = 5), then the next turn's first attempt must see a
    // fresh BackoffContext (no lastDelayMs).
    const nextDelay = vi.fn<BackoffStrategy['nextDelay']>().mockReturnValue(5)
    const backoff: BackoffStrategy = { nextDelay }
    const strategy = new DefaultModelRetryStrategy({ maxAttempts: 5, backoff })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    // Turn 1 → fail → lastDelayMs gets set to 5.
    const e1 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const p1 = invokeTrackedHook(agent, e1)
    await vi.advanceTimersByTimeAsync(5)
    await p1

    // Turn 2 → fail on first attempt → should see no lastDelayMs.
    const e2 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const p2 = invokeTrackedHook(agent, e2)
    await vi.advanceTimersByTimeAsync(5)
    await p2

    expect(nextDelay.mock.calls[1]![0]).toEqual({
      attempt: 1,
      elapsedMs: expect.any(Number),
    })
  })

  it('passes BackoffContext with attempt and lastDelayMs to the backoff strategy', async () => {
    const nextDelay = vi.fn<BackoffStrategy['nextDelay']>().mockReturnValue(5)
    const backoff: BackoffStrategy = { nextDelay }
    const strategy = new DefaultModelRetryStrategy({ maxAttempts: 5, backoff })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const e1 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const p1 = invokeTrackedHook(agent, e1)
    await vi.advanceTimersByTimeAsync(5)
    await p1

    expect(nextDelay).toHaveBeenCalledTimes(1)
    expect(nextDelay.mock.calls[0]![0]).toEqual({
      attempt: 1,
      elapsedMs: expect.any(Number),
    })

    const e2 = makeErrorEvent(agent, new ModelThrottledError('x'), 2)
    const p2 = invokeTrackedHook(agent, e2)
    await vi.advanceTimersByTimeAsync(5)
    await p2

    expect(nextDelay).toHaveBeenCalledTimes(2)
    expect(nextDelay.mock.calls[1]![0]).toEqual({
      attempt: 2,
      elapsedMs: expect.any(Number),
      lastDelayMs: 5,
    })
  })

  it('clears per-turn state on attempt 1 even when a prior hook already set event.retry', async () => {
    // Regression: onFirstModelAttempt must fire before the event.retry short-circuit.
    // Otherwise state from a prior turn leaks into the new turn's BackoffContext.
    const nextDelay = vi.fn<BackoffStrategy['nextDelay']>().mockReturnValue(5)
    const backoff: BackoffStrategy = { nextDelay }
    const strategy = new DefaultModelRetryStrategy({ maxAttempts: 5, backoff })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    // Turn 1 → fail → lastDelayMs gets set to 5.
    const e1 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const p1 = invokeTrackedHook(agent, e1)
    await vi.advanceTimersByTimeAsync(5)
    await p1

    // Turn 2 → attempt 1 → another hook already set retry=true before us.
    // We should still clear state (onFirstModelAttempt runs first), even though
    // we short-circuit and don't call computeRetryDecision.
    const e2 = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    e2.retry = true
    await invokeTrackedHook(agent, e2)

    // Turn 2 → attempt 2 → backoff should see no lastDelayMs from turn 1.
    const e3 = makeErrorEvent(agent, new ModelThrottledError('x'), 2)
    const p3 = invokeTrackedHook(agent, e3)
    await vi.advanceTimersByTimeAsync(5)
    await p3

    // Turn 2's first counted failure (the hook retry is not one); no lastDelayMs from turn 1.
    expect(nextDelay.mock.calls[1]![0]).toEqual({
      attempt: 1,
      elapsedMs: expect.any(Number),
    })
  })

  it('budgets and backs off on its own failure count, not event.attemptCount', async () => {
    const nextDelay = vi.fn<BackoffStrategy['nextDelay']>().mockReturnValue(1)
    const strategy = new DefaultModelRetryStrategy({ maxAttempts: 3, backoff: { nextDelay } })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    // Attempt counts 1, 4, 5: successful re-asks in between advanced the loop's count.
    const events = [1, 4, 5].map((attemptCount) => makeErrorEvent(agent, new ModelThrottledError('x'), attemptCount))
    for (const event of events) {
      const pending = invokeTrackedHook(agent, event)
      await vi.advanceTimersByTimeAsync(1)
      await pending
    }

    expect(events.map((event) => event.retry)).toStrictEqual([true, true, undefined])
    expect(nextDelay.mock.calls.map(([context]) => context.attempt)).toStrictEqual([1, 2])
  })

  it('resets its budget on a success without calling onFirstModelAttempt', async () => {
    const nextDelay = vi.fn<BackoffStrategy['nextDelay']>().mockReturnValue(1)
    const onFirstModelAttempt = vi.fn()
    class Spying extends DefaultModelRetryStrategy {
      protected override onFirstModelAttempt(): void {
        onFirstModelAttempt()
        super.onFirstModelAttempt()
      }
    }
    const strategy = new Spying({ maxAttempts: 3, backoff: { nextDelay } })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const failure = makeErrorEvent(agent, new ModelThrottledError('x'), 1)
    const pending = invokeTrackedHook(agent, failure)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    const success = new AfterModelCallEvent({
      agent,
      model: {} as never,
      attemptCount: 2,
      stopData: { message: new Message({ role: 'assistant', content: [] }), stopReason: 'toolUse' },
      invocationState: {},
    })
    await invokeTrackedHook(agent, success)
    const next = invokeTrackedHook(agent, makeErrorEvent(agent, new ModelThrottledError('x'), 3))
    await vi.advanceTimersByTimeAsync(1)
    await next

    expect(nextDelay.mock.calls.map(([context]) => context)).toStrictEqual([
      { attempt: 1, elapsedMs: expect.any(Number) },
      { attempt: 1, elapsedMs: expect.any(Number) },
    ])
    expect(onFirstModelAttempt).toHaveBeenCalledOnce()
  })

  it('lets subclasses expand the retryable set by overriding isRetryable', async () => {
    class CustomError extends Error {}

    class PermissiveStrategy extends DefaultModelRetryStrategy {
      override readonly name = 'test:permissive'
      protected override isRetryable(error: Error): boolean {
        return super.isRetryable(error) || error instanceof CustomError
      }
    }

    const strategy = new PermissiveStrategy({
      maxAttempts: 3,
      backoff: new ConstantBackoff({ delayMs: 10 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new CustomError('custom'), 1)
    const pending = invokeTrackedHook(agent, event)
    await vi.advanceTimersByTimeAsync(10)
    await pending

    expect(event.retry).toBe(true)
  })

  it('short-circuits without retry when computeRetryDecision returns retry:false for a non-max reason', async () => {
    // Exercises the computeRetryDecision "return { retry: false }" branch that
    // isn't about maxAttempts. A subclass declines to retry a specific error
    // instance even though the classifier said it was retryable in principle.
    class PickyStrategy extends DefaultModelRetryStrategy {
      override readonly name = 'test:picky'
      protected override computeRetryDecision(event: AfterModelCallEvent): RetryDecision {
        if ((event.error as Error).message === 'skip') return { retry: false }
        return super.computeRetryDecision(event)
      }
    }

    const strategy = new PickyStrategy({
      maxAttempts: 5,
      backoff: new ConstantBackoff({ delayMs: 10 }),
    })
    const agent = createMockAgent()
    strategy.initAgent(agent)

    const event = makeErrorEvent(agent, new ModelThrottledError('skip'), 1)
    await invokeTrackedHook(agent, event)
    expect(event.retry).toBeUndefined()
  })
})
