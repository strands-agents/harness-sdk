import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { telemetryDisabled } from '../utils.js'

describe('telemetryDisabled', () => {
  beforeEach(() => {
    // Keep tests independent of ambient telemetry-disable env vars.
    vi.stubEnv('OTEL_SDK_DISABLED', '')
    vi.stubEnv('STRANDS_OTEL_DISABLED', '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe.each(['OTEL_SDK_DISABLED', 'STRANDS_OTEL_DISABLED'])('%s', (name) => {
    it.each([
      ['true', true],
      ['True', true],
      ['TRUE', true],
      ['  true  ', true],
      ['false', false],
      ['', false],
      ['1', false],
      ['yes', false],
    ])('parses value %j as disabled: %s', (value, expected) => {
      vi.stubEnv(name, value)

      expect(telemetryDisabled()).toBe(expected)
    })
  })

  it('defaults to enabled when no disable var is set', () => {
    expect(telemetryDisabled()).toBe(false)
  })
})
