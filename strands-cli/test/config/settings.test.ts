import { describe, expect, it } from 'vitest'

import { DEFAULT_CHAT_SETTINGS, parseSettingUpdate } from '../../src/config/settings.js'

describe('autoOptimize setting', () => {
  it.each([
    'autoOptimize',
    'autoOptimize=',
    'autoOptimize=true',
    'autoOptimize=7.5',
    'autoOptimize=-5',
    'autoOptimize=1e2',
    'autoOptimize= 20',
    'autoOptimize=10000',
  ])('shouldChangeNothingFor %s', (update) => {
    expect(parseSettingUpdate(update, DEFAULT_CHAT_SETTINGS)).toBeUndefined()
  })
})
