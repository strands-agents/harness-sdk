import { describe, expect, it } from 'vitest'

import {
  AUTO_OPTIMIZE_MAX_TURNS,
  DEFAULT_CHAT_SETTINGS,
  parseSettings,
  parseSettingUpdate,
  SETTING_DEFINITIONS,
  WORKSPACE_SETTING_DEFAULTS,
  WORKSPACE_SETTING_KEYS,
} from '../../src/config/settings.js'

const effective = (saved: Record<string, unknown>) => {
  const { autoAcceptOptimizationResults, autoOptimize } = { ...WORKSPACE_SETTING_DEFAULTS, ...parseSettings(saved) }
  return { autoAcceptOptimizationResults, autoOptimize }
}

describe('the auto-optimize settings of a workspace', () => {
  it('shouldDefaultToOffWithoutAKeyInThePlainSettings', () => {
    expect(DEFAULT_CHAT_SETTINGS).not.toHaveProperty('autoAcceptOptimizationResults')
    expect(DEFAULT_CHAT_SETTINGS).not.toHaveProperty('autoOptimize')
    expect(effective({})).toEqual({ autoAcceptOptimizationResults: false, autoOptimize: 0 })
  })

  it('shouldLeaveThemOutOfTheSettingsPanelBecauseTheAgentManagesThem', () => {
    const keys: readonly string[] = SETTING_DEFINITIONS.map(({ key }) => key)

    expect(keys).not.toContain('autoOptimize')
    expect(keys).not.toContain('autoAcceptOptimizationResults')
    expect(parseSettingUpdate('autoAcceptOptimizationResults', DEFAULT_CHAT_SETTINGS)).toBeUndefined()
    expect(parseSettingUpdate('autoOptimize=20', DEFAULT_CHAT_SETTINGS)).toBeUndefined()
  })

  it('shouldSaveThemWithTheWorkspaceAndNotInTheUserConfig', () => {
    expect([...WORKSPACE_SETTING_KEYS].sort()).toEqual(['autoAcceptOptimizationResults', 'autoOptimize'])
  })

  it('shouldTakeOverTheValueSavedUnderItsEarlierNameAutoOptimize', () => {
    expect(effective({ autoOptimize: true })).toEqual({ autoAcceptOptimizationResults: true, autoOptimize: 0 })
    expect(effective({ autoOptimize: false })).toEqual({ autoAcceptOptimizationResults: false, autoOptimize: 0 })
    expect(
      parseSettings({ autoOptimize: true, autoAcceptOptimizationResults: false }).autoAcceptOptimizationResults
    ).toBe(false)
    expect(effective({ autoOptimize: 20 })).toEqual({ autoAcceptOptimizationResults: false, autoOptimize: 20 })
  })

  it('shouldReadTheSavedAutoAccept', () => {
    expect(parseSettings({ autoAcceptOptimizationResults: true }).autoAcceptOptimizationResults).toBe(true)
    expect(parseSettings({})).not.toHaveProperty('autoAcceptOptimizationResults')
    expect(parseSettings({ autoAcceptOptimizationResults: 'yes' })).not.toHaveProperty('autoAcceptOptimizationResults')
  })

  it('shouldReadTheSavedCadenceAndTakeAnythingElseAsOff', () => {
    expect(AUTO_OPTIMIZE_MAX_TURNS).toBe(9999)
    expect(effective({ autoOptimize: 50 }).autoOptimize).toBe(50)
    expect(effective({ autoOptimize: 7 }).autoOptimize).toBe(7)
    expect(effective({ autoOptimize: 9999 }).autoOptimize).toBe(9999)
    expect(effective({ autoOptimize: 7.5 }).autoOptimize).toBe(0)
    expect(effective({ autoOptimize: -5 }).autoOptimize).toBe(0)
    expect(effective({ autoOptimize: 10000 }).autoOptimize).toBe(0)
    expect(effective({ autoOptimize: '20' }).autoOptimize).toBe(0)
  })
})

describe('settings', () => {
  it('shouldNotOfferAutofillForAgentQuestions', () => {
    expect(SETTING_DEFINITIONS.map(({ label }) => label)).not.toContain('Autofill agent questions')
  })

  it('shouldIgnoreAnAutofillValueSavedByAnEarlierVersion', () => {
    expect(parseSettings({ uiAutofill: true })).not.toHaveProperty('uiAutofill')
  })
})
