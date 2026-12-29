import { describe, it, expectTypeOf } from 'vitest'
import type { A2AServerConfig, A2AServerSkill } from '../index.js'

describe('A2AServerSkill', () => {
  it('requires only id, name and description', () => {
    expectTypeOf<{ id: string; name: string; description: string }>().toExtend<A2AServerSkill>()
    // @ts-expect-error a skill without a description is rejected
    const incomplete: A2AServerSkill = { id: 'math', name: 'Math' }
    void incomplete
  })

  it('accepts the optional card fields', () => {
    expectTypeOf<A2AServerSkill['tags']>().toEqualTypeOf<string[] | undefined>()
    expectTypeOf<A2AServerSkill['examples']>().toEqualTypeOf<string[] | undefined>()
  })

  it('is the entry type of the skills option', () => {
    expectTypeOf<NonNullable<A2AServerConfig['skills']>>().toEqualTypeOf<A2AServerSkill[]>()
  })
})
