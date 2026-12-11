import { describe, expect, it } from 'vitest'
import { createAuxiliaryInvocationContext, InvocationContextImpl, reachedLimit } from '../invocation-context.js'
import { Agent } from '../agent.js'

describe('InvocationContextImpl', () => {
  describe('recordStructuredOutputFailure', () => {
    it('counts toward limiting parents but not through an auxiliary call', () => {
      const request = new InvocationContextImpl({ structuredOutputAttempts: 2 })
      const nested = new InvocationContextImpl({ turns: 5 }, request)
      const auxiliary = new InvocationContextImpl(undefined, request, true)

      nested.recordStructuredOutputFailure()
      auxiliary.recordStructuredOutputFailure()

      expect(request.structuredOutputFailures).toBe(1)
      expect(reachedLimit(nested)).toBeUndefined()
      nested.recordStructuredOutputFailure()
      expect(reachedLimit(nested)).toBe('limitStructuredOutputAttempts')
    })
  })

  describe('hasLimit', () => {
    it('sees the limits of limiting parents only', () => {
      const request = new InvocationContextImpl({ structuredOutputAttempts: 2 })
      const auxiliary = new InvocationContextImpl(undefined, request, true)

      expect([
        new InvocationContextImpl({ turns: 5 }, request).hasLimit('structuredOutputAttempts'),
        auxiliary.hasLimit('structuredOutputAttempts'),
        new InvocationContextImpl({ turns: 5 }).hasLimit('structuredOutputAttempts'),
      ]).toStrictEqual([true, false, false])
    })
  })

  describe('auxiliary context', () => {
    it('keeps its source and host agent out of serialization and spreads', () => {
      const host = new Agent({ printer: false })
      const auxiliary = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'extraction', host)
      const impl = auxiliary as InvocationContextImpl

      expect([impl._source, impl._hostAgent]).toEqual(['extraction', host])
      expect(JSON.stringify(auxiliary)).not.toContain('extraction')
      expect(Object.keys({ ...auxiliary })).not.toContain('_hostAgent')
    })
  })
})
