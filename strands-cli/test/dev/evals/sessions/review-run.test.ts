import { describe, expect, it, vi } from 'vitest'

import { reviewOptimizeRun } from '../../../../src/dev/evals/sessions/review-run.js'
import type { EvalsDevSessions } from '../../../../src/dev/evals/sessions/sessions.js'
import type { WizardOutcome, WizardRequestSpec } from '../../../../src/ui/panels/wizard-request.js'

const edit = (label: string, unavailable?: string, answered?: boolean) => ({
  knob: 'instructions' as const,
  kind: 'text' as const,
  label,
  target: `${label}.ts`,
  before: 'before',
  after: 'after',
  accepted: answered === true,
  ...(answered === undefined ? {} : { decided: true }),
  ...(unavailable === undefined ? {} : { unavailable }),
})

const sessions = (
  edits: readonly ReturnType<typeof edit>[],
  answers: readonly WizardOutcome[]
): {
  sessions: EvalsDevSessions
  asked: WizardRequestSpec[]
  accept: ReturnType<typeof vi.fn>
  apply: ReturnType<typeof vi.fn>
  finishReview: ReturnType<typeof vi.fn>
  leaveReview: ReturnType<typeof vi.fn>
} => {
  const asked: WizardRequestSpec[] = []
  const accept = vi.fn()
  const apply = vi.fn()
  const finishReview = vi.fn()
  const leaveReview = vi.fn()
  const queue = [...answers]
  const optimize = {
    focusRun: vi.fn(() => true),
    snapshot: () => ({ runs: [{ id: 'run-1', state: { step: 'review', review: { run: 'r1', edits } } }] }),
    accept,
    apply,
    finishReview,
    leaveReview,
  }
  const ask = {
    ask: (spec: WizardRequestSpec): Promise<WizardOutcome> => {
      asked.push(spec)
      return Promise.resolve(queue.shift())
    },
  }
  return {
    sessions: { optimize, ask } as unknown as EvalsDevSessions,
    asked,
    accept,
    apply,
    finishReview,
    leaveReview,
  }
}

describe('reviewOptimizeRun', () => {
  it('shouldSkipAnEditThatCannotBeApplied', async () => {
    const { sessions: devSessions, asked } = sessions(
      [edit('one', 'the file moved'), edit('two')],
      [{ verdict: 'accept' }]
    )

    await reviewOptimizeRun(devSessions, 'run-1')

    expect(asked).toHaveLength(1)
    expect(asked[0]!.question).toContain('two')
  })
})
