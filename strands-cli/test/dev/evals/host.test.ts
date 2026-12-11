import { describe, expect, it } from 'vitest'

import {
  evalsLinkText,
  evalsFileChangeWarning,
  scoreTexts,
  type EvalsAgentFacts,
  type EvalsSessionHost,
} from '../../../src/dev/evals/host.js'
import type { DevWorkspace } from '../../../src/dev/workspace.js'
import { sanitizeTerminalText } from '../../../src/terminal/text.js'

const linked = (link: string | undefined): EvalsSessionHost =>
  ({ evalsLink: () => link }) as unknown as EvalsSessionHost

const withTools = (tools: readonly string[]): EvalsSessionHost => ({
  workspace: { root: '/w/project' } as DevWorkspace,
  agent: (): EvalsAgentFacts => ({ tools: tools.map((name) => ({ name, description: '' })) }),
})

describe('evalsLinkText', () => {
  it('shouldAddTheEvalsUiAddressOnlyOnceTheUiIsReady', () => {
    expect(evalsLinkText(linked(undefined), { view: 'runs' })).toBe('')
    expect(evalsLinkText(linked('http://127.0.0.1:8000/experiments?t=x'), { view: 'runs' })).toBe(
      '\nevals UI: http://127.0.0.1:8000/experiments?t=x'
    )
  })

  it('shouldKeepTheTokenInTheLinkAfterTheChatCleansTheNotice', () => {
    const text = `experiment · refunds · 5 cases saved${evalsLinkText(linked('http://127.0.0.1:8000/experiments?t=x'), { view: 'runs' })}`

    expect(sanitizeTerminalText(text)).toContain('http://127.0.0.1:8000/experiments?t=x')
  })
})

describe('evalsFileChangeWarning', () => {
  it.each([
    [
      ['shell', 'read', 'write', 'edit', 'strands_dev_status'],
      'its shell, write, and edit tools can change files there.',
    ],
    [['edit', 'edit'], 'its edit tool can change files there.'],
  ])('shouldNameTheToolsThatCanChangeFilesWhenTheAgentHas %j', (tools, ending) => {
    expect(evalsFileChangeWarning(withTools(tools))).toBe(
      `Evaluations and optimizations run this agent in /w/project, and ${ending}`
    )
  })

  it.each([[[]], [['read', 'web_search', 'web_fetch']]])('shouldGiveNoWarningWhenTheAgentHas %j', (tools) => {
    expect(evalsFileChangeWarning(withTools(tools))).toBeUndefined()
  })
})

describe('scoreTexts', () => {
  it.each([
    [0.8312, '0.83'],
    [1, '1.00'],
    [-1040.3, '-1040.30'],
    [0, '0.00'],
    [-0, '0.00'],
    [0.1 + 0.2 - 0.3, '0.00'],
    [-2.78e-17, '0.00'],
  ])('shouldShowTwoDecimalsOfTheScore%s', (score, text) => {
    expect(scoreTexts(score)).toEqual([text])
  })

  it.each([
    [-0.00104, '-0.0010'],
    [-0.00082, '-0.00082'],
    [0.0072, '0.0072'],
    [0.05, '0.050'],
    [5e-7, '0.00000050'],
  ])('shouldShowTwoSignificantDigitsOfTheSmallScore%s', (score, text) => {
    expect(scoreTexts(score)).toEqual([text])
  })

  it.each([
    [
      [0.12, 0.08],
      ['0.120', '0.080'],
    ],
    [
      [0.05, 0.3],
      ['0.050', '0.300'],
    ],
    [
      [0.5, 0.9],
      ['0.50', '0.90'],
    ],
  ])('shouldShowScoresSideBySideWithTheSameDecimals%s', (scores, texts) => {
    expect(scoreTexts(...scores)).toEqual(texts)
  })

  it.each([
    [
      [-0.00104, -0.00101],
      ['-0.00104', '-0.00101'],
    ],
    [
      [0.831, 0.834],
      ['0.831', '0.834'],
    ],
    [
      [0.3, 0.1 + 0.2],
      ['0.30', '0.30'],
    ],
  ])('shouldShowScoresThatDifferWithDecimalsThatTellThemApart%s', (scores, texts) => {
    expect(scoreTexts(...scores)).toEqual(texts)
  })
})
