import { describe, it, expectTypeOf } from 'vitest'
import { ShellTimeoutError, type ShellOutput, type ShellStdioOutput } from '../index.js'

declare const thrown: unknown

describe('ShellTimeoutError types', () => {
  // A generic error class narrows to `ShellTimeoutError<any>` under `instanceof`, which turns `partial` into `any`
  // at every catch site. The class stays non-generic so both fields keep their types there.
  it('keeps the partial output typed at a catch site', () => {
    if (thrown instanceof ShellTimeoutError) {
      expectTypeOf(thrown.partial).toEqualTypeOf<ShellOutput | undefined>()
      expectTypeOf(thrown.partialStdio).toEqualTypeOf<ShellStdioOutput | undefined>()
      expectTypeOf(thrown.partial!.output).toEqualTypeOf<string>()
      expectTypeOf(thrown.partialStdio!.stdout).toEqualTypeOf<string>()
    }
  })
})
