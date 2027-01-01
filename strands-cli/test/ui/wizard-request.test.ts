import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { createDiffPreview } from '../../src/agent/file-changes.js'
import type { ChatBackend } from '../../src/agent/types.js'
import type { DevChatCommand } from '../../src/ui/chat/controller.js'
import { WizardRequestPanel } from '../../src/ui/panels/wizard-request-panel.js'
import {
  WizardBroker,
  wizardRequestHasDiff,
  wizardRequestRows,
  type WizardFieldSpec,
  type WizardRequestSpec,
} from '../../src/ui/panels/wizard-request.js'
import { mountChat, mountElement } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { mouseInputSequence } from '../fixtures/terminal.js'

const ENTER = '\r'
const UP = '\u001b[A'
const DOWN = '\u001b[B'
const RIGHT = '\u001b[C'
const LEFT = '\u001b[D'
const ESCAPE = '\u001b'
const BACKSPACE = '\u007f'
const CTRL_A = '\u0001'

const question = (fields: readonly WizardFieldSpec[], name = 'optimize'): WizardRequestSpec => ({
  name,
  question: 'What should the run tune?',
  fields,
})

const tune: WizardFieldSpec = {
  kind: 'select',
  key: 'tune',
  multiple: true,
  selected: ['instructions'],
  options: [
    { value: 'instructions', label: 'instructions', detail: 'the system prompt' },
    { value: 'caching', label: 'caching' },
    { value: 'model', label: 'model', unavailable: 'set in code' },
  ],
}

const objective: WizardFieldSpec = {
  kind: 'select',
  key: 'objective',
  multiple: false,
  selected: ['mean'],
  options: [
    { value: 'mean', label: 'the mean of every evaluator' },
    { value: 'other', label: 'something else', input: true },
  ],
}

const budget: readonly WizardFieldSpec[] = [
  { kind: 'number', key: 'iterations', label: 'steps', value: 4, min: 1, detail: 'rounds' },
  { kind: 'number', key: 'workers', label: 'parallel', value: 4, min: 1, max: 16 },
]

type PanelOptions = { width?: number; height?: number; active?: boolean; blur?: () => void }

const show = (broker: WizardBroker, { width = 96, height = 18, ...options }: PanelOptions = {}) =>
  mountElement(
    createElement(WizardRequestPanel, { broker, width, height, close: vi.fn(), ...options }),
    100,
    height + 2
  )

// A broker that asks `spec`, and its panel on screen.
const panel = async (spec: WizardRequestSpec, options?: PanelOptions) => {
  const broker = new WizardBroker()
  const asked = broker.ask(spec)
  const view = await show(broker, options)
  return { ...view, broker, asked, lines: (): string[] => view.lines().map((line) => line.trimEnd()) }
}

describe('WizardBroker', () => {
  it('shouldResolveWithTheAnswersOrNothingAndIgnoreAnAnswerForAnotherRequest', async () => {
    const broker = new WizardBroker()
    const answered = broker.ask(question([tune]))
    expect(broker.respond('strands-wizard-999', {})).toBe(false)
    broker.respond(broker.pending()!.id, { tune: ['caching'] })
    const cancelled = broker.ask(question([tune]))
    broker.respond(broker.pending()!.id, undefined)

    await expect(answered).resolves.toEqual({ tune: ['caching'] })
    await expect(cancelled).resolves.toBeUndefined()
  })

  it('shouldDropTheTurnsQuestionAndKeepAStandingOneWhenAMessageIsSent', async () => {
    const broker = new WizardBroker()
    const review = vi.fn()
    void broker.ask({ ...question([tune], 'review'), standing: true }).then(review)
    const asked = broker.ask(question([tune], 'setup'))
    expect(broker.pending()?.name).toBe('setup')

    expect(broker.dropForTurn()).toBe(true)

    await expect(asked).resolves.toBeUndefined()
    expect(broker.pending()?.name).toBe('review')
    expect(broker.dropForTurn()).toBe(false)
    expect(review).not.toHaveBeenCalled()
  })

  it('shouldBringTheQuestionAboutATopicForwardAndWithdrawIt', async () => {
    const broker = new WizardBroker()
    const open = vi.fn(() => true)
    broker.attachOpener(open)
    const first = broker.ask({ ...question([tune], 'first'), standing: true, topic: 'run-1' })
    void broker.ask({ ...question([tune], 'second'), standing: true, topic: 'run-2' })
    open.mockClear()

    expect(broker.bringForward('run-2')).toBe(true)
    expect(broker.pending()?.name).toBe('second')
    expect(broker.bringForward('run-9')).toBe(false)
    broker.withdraw('run-1')

    await expect(first).resolves.toBeUndefined()
    expect(broker.pending()?.name).toBe('second')
    expect(open).toHaveBeenCalledOnce()
  })

  it('shouldResolveWithNothingWhenTheRequestHasNoField', async () => {
    await expect(new WizardBroker().ask({ name: 'optimize', fields: [] })).resolves.toBeUndefined()
  })
})

describe('WizardRequestPanel', () => {
  it('shouldShowOneQuestionAndReturnEveryPickOfASelectManyButNotAnUnavailableOne', async () => {
    const { asked, screen, press } = await panel(question([tune]))

    expect(screen()).toContain('What should the run tune?')
    expect(screen()).toContain('☑ instructions')
    expect(screen()).toContain('☐ caching')
    await press(DOWN, ENTER, DOWN, ENTER)
    expect(screen()).toContain('not available')
    await press(DOWN, ENTER)

    await expect(asked).resolves.toEqual({ tune: ['instructions', 'caching'] })
  })

  it('shouldShowTheCursorBetweenWholeCharactersWhenTheInputRowHasEmojiAndCombiningMarks', async () => {
    const { asked, lines, press } = await panel(question([objective]))
    const typed = (): string | undefined =>
      lines()
        .find((line) => line.includes('▏'))
        ?.split(/ {2,}/u)
        .at(-1)

    await press(DOWN, ENTER, '🐸', 'e\u0301')
    expect(typed()).toBe('🐸e\u0301▏')
    await press('\u001b[200~👩‍💻!\u001b[201~')
    expect(typed()).toBe('🐸e\u0301👩‍💻!▏')
    await press(LEFT, LEFT)
    expect(typed()).toBe('🐸e\u0301▏👩‍💻!')
    await press(LEFT, 'x')
    expect(typed()).toBe('🐸x▏e\u0301👩‍💻!')
    await press(RIGHT)
    expect(typed()).toBe('🐸xe\u0301▏👩‍💻!')
    await press(ENTER, DOWN, ENTER)

    await expect(asked).resolves.toEqual({ objective: '🐸xe\u0301👩‍💻!' })
  })

  it('shouldUnpickTheInputRowWhenItsTextIsSavedEmpty', async () => {
    const { asked, press } = await panel(question([{ ...objective, selected: [] } as WizardFieldSpec]))

    await press(DOWN, ENTER, ...'x', ENTER, ENTER, BACKSPACE, ENTER, DOWN, ENTER)

    await expect(asked).resolves.toEqual({ objective: '' })
  })

  it('shouldTakeDigitsOnlyAndBlockFinishingUntilEveryNumberFits', async () => {
    const { asked, broker, screen, press } = await panel(question(budget))

    expect(screen()).toContain('4   rounds')
    await press(ENTER, BACKSPACE, ...'0x', ENTER)
    expect(screen()).toContain('steps must be at least 1.')
    await press(DOWN, DOWN, ENTER)
    expect(broker.pending()).toBeDefined()
    expect(screen()).toContain('fix the problem to finish')
    await press(ESCAPE)
    await expect(asked).resolves.toBeUndefined()

    const again = await panel(question(budget))
    await again.press(DOWN, ENTER, BACKSPACE, ENTER)
    expect(again.screen()).toContain('parallel needs a whole number.')
    await again.press(ENTER, ...'32', ENTER)
    expect(again.screen()).toContain('parallel must be at most 16.')
    await again.press(ENTER, BACKSPACE, ENTER, DOWN, ENTER)

    await expect(again.asked).resolves.toEqual({ iterations: 4, workers: 3 })
  })

  it('shouldKeepAQuestionOnScreenAndOfferNoAutofillWhenTheUserPressesCtrlA', async () => {
    const { broker, screen, press } = await panel(question([tune]))

    expect(screen()).not.toContain('autofill')
    await press(CTRL_A)

    expect(broker.pending()?.name).toBe('optimize')
    expect(screen()).toContain('instructions')
  })

  it('shouldTakeWhatIsTypedOnANumberRowAsTheStartOfItsAnswer', async () => {
    const { asked, screen, press } = await panel(question([{ kind: 'number', key: 'notes', label: 'notes' }]))

    await press(...'12')
    expect(screen()).toContain('12▌')
    await press(ENTER, DOWN, ENTER)

    await expect(asked).resolves.toEqual({ notes: 12 })
  })

  it('shouldNotTypeTheMouseReportsOfTheTerminalIntoARowOrItsEditor', async () => {
    const size: WizardFieldSpec = { kind: 'number', key: 'size', label: 'size', value: 1 }
    const { asked, screen, press } = await panel(question([size, { ...objective, selected: [] } as WizardFieldSpec]))
    // The mouse moves, moves with Shift and Alt held, and the wheel turns: each is a report on the same input.
    const mouse = async (): Promise<void> => {
      for (const button of [35, 47, 64, 65]) await press(mouseInputSequence(button, 49, 19, 'M'))
    }

    await mouse()
    const onTheRow = screen()
    await press(DOWN, DOWN, ENTER, 'h')
    await mouse()
    await press('i')
    const inTheEditor = screen()
    await press(ENTER, DOWN, ENTER)

    expect(onTheRow).not.toContain('[<')
    expect(onTheRow).not.toContain('Enter save')
    expect(inTheEditor).not.toContain('[<')
    await expect(asked).resolves.toEqual({ size: 1, objective: 'hi' })
  })

  it('shouldDropTheEditWhenTheUserPressesEscInTheEditor', async () => {
    const { asked, broker, screen, press } = await panel(question(budget))

    await press(ENTER, '7', ESCAPE)
    await vi.waitFor(() => expect(screen()).not.toContain('Enter save'))
    expect(broker.pending()).toBeDefined()
    await press(DOWN, DOWN, ENTER)

    await expect(asked).resolves.toEqual({ iterations: 4, workers: 4 })
  })

  it('shouldGoBackFromTheCancelButtonButStillCancelOnEscWhenTheRequestOffersBack', async () => {
    const back = await panel({ ...question([tune]), back: true })
    await back.press(DOWN, DOWN, DOWN, RIGHT)
    expect(back.screen()).toContain('Enter back')
    await back.press(ENTER)
    const cancelled = await panel({ ...question([tune]), back: true })
    await cancelled.press(ESCAPE)

    await expect(back.asked).resolves.toBe('back')
    await expect(cancelled.asked).resolves.toBeUndefined()
  })

  it('shouldCarryOnIntoTheChatWhenDownPassesTheButtons', async () => {
    const blur = vi.fn()
    const { broker, screen, press } = await panel(question([tune]), { blur })

    expect(screen()).toContain('↓ chat')
    await press(DOWN, DOWN, DOWN)
    expect(blur).not.toHaveBeenCalled()
    await press(DOWN)

    expect(blur).toHaveBeenCalledOnce()
    expect(broker.pending()).toBeDefined()
  })
})

const PAGE_DOWN = '\u001b[6~'
const PAGE_UP = '\u001b[5~'

const OLD_PROMPT = [
  'You are a careful assistant for a small support desk.',
  '',
  'Tone:',
  '- Be brief and direct.',
  '- Never apologise more than once.',
  '',
  'Process:',
  '1. Read the whole question before answering.',
  '    2. An indented   line   with   inner spacing.',
  '3. Give the answer first, then at most one sentence of reasoning.',
  '',
  'Closing:',
  '- Do not add a sign-off.',
].join('\n')

const NEW_PROMPT = OLD_PROMPT.replace(
  'Tone:',
  'Required reply format (highest priority, applies to every reply, including one-word answers): begin with the prefix.\n\nTone:'
).replace('3. Give the answer first', '3. After the prefix, give the answer first')

const review = (before = OLD_PROMPT, after = NEW_PROMPT): WizardRequestSpec => ({
  name: 'optimize',
  titleParts: ['edit 1 of 2', '20261122-162600-prefix-smoke'],
  question: 'Apply this change to instructions?',
  standing: true,
  fields: [
    {
      kind: 'select',
      key: 'verdict',
      multiple: false,
      options: [
        { value: 'accept', label: 'Apply this change' },
        { value: 'reject', label: 'Leave it as it is' },
      ],
    },
    {
      kind: 'diff',
      key: 'change',
      label: 'instructions',
      path: 'agent.ts',
      diff: createDiffPreview('agent.ts', before, after),
    },
  ],
})

describe('a question that shows a change to read', () => {
  it('shouldScrollWithPageDownAndPageUpAndLeaveTheChoiceWhereItIs', async () => {
    const { asked, press, screen } = await panel(review(), { width: 76, height: 14 })
    expect(screen()).not.toContain('Closing:')

    await press(DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN)
    expect(screen()).toContain('- Do not add a sign-off.')
    expect(screen()).toMatch(/↑ \d+ previous · PgUp\/PgDn scroll/u)
    await press(PAGE_UP, PAGE_UP, PAGE_UP, PAGE_UP)
    expect(screen()).not.toContain('previous')
    await press(ENTER, DOWN, ENTER)

    await expect(asked).resolves.toEqual({ verdict: 'reject' })
  })
})

const pickOne = (key: string, labels: readonly string[]): WizardFieldSpec => ({
  kind: 'select',
  key,
  multiple: false,
  options: labels.map((label) => ({ value: label, label, detail: '5 cases' })),
})

describe('wizardRequestRows', () => {
  it('shouldCountTheQuestionItsOptionsAndOnePaddingRow', () => {
    expect(wizardRequestRows(undefined)).toBeUndefined()
    expect(wizardRequestRows({ ...question([pickOne('mode', ['a', 'b'])]), id: 'r1' })).toBe(8)
  })
})

// The command as the dev chat registers it: the panel in the chat, sized and docked by the question it shows.
const askCommand = (broker: WizardBroker): DevChatCommand => ({
  spec: { name: 'ask', usage: '/ask', description: 'Ask' },
  sticky: true,
  dock: () => wizardRequestHasDiff(broker.pending()),
  dropPending: () => broker.dropForTurn(),
  contentRows: (width) => wizardRequestRows(broker.pending(), width),
  attach: (context) => broker.attachOpener(() => context.openPanel('ask')),
  open: () => (props) => createElement(WizardRequestPanel, { ...props, broker }),
})

describe('a real ask call with its question on screen', () => {
  const asked: WizardRequestSpec = {
    ...question([{ kind: 'number', key: 'request', label: 'request' }]),
    question: 'Describe the optimization you want, or answer "step by step".',
  }
  const call = (toolUseId: string, name: string, input = {}): never =>
    ({ type: 'toolStart', toolUseId, name, input }) as never
  const result = (toolUseId: string, text: string): never =>
    ({ type: 'toolResult', toolUseId, status: 'success', content: [{ type: 'text', text }] }) as never

  // Streams the question call and holds the turn open on it, the way the real tool does.
  const askingBackend = (broker: WizardBroker, answered: Promise<unknown>): ChatBackend =>
    idleBackend({
      async *stream() {
        // Two finished calls first, so the pending ask lands inside a tool group, not alone.
        yield call('use-a', 'strands_dev_status')
        yield result('use-a', '{}')
        yield call('use-b', 'strands_dev_status')
        yield result('use-b', '{}')
        yield call('use-1', 'strands_dev_confirm', { question: asked.question })
        void broker.ask(asked)
        await answered
        yield result('use-1', '{"status":"answered"}')
        return { stopReason: 'endTurn' }
      },
    })

  const openQuestion = async () => {
    const broker = new WizardBroker()
    let resolve = (): void => {}
    const answered = new Promise<void>((done) => {
      resolve = done
    })
    const view = await mountChat({
      devCommands: [askCommand(broker)],
      rows: 30,
      backend: askingBackend(broker, answered),
    })
    for (const character of 'optimize') await view.press(character)
    await view.press(ENTER)
    await new Promise((done) => setTimeout(done, 50))
    return { ...view, resolve }
  }

  it('shouldShowTheCursorOnlyOnceFocusMovesIntoTheQuestion', async () => {
    const { press, screen, resolve } = await openQuestion()

    expect(screen()).not.toContain('›')
    expect(screen()).toContain('↑ answer this')

    await press(UP)

    expect(screen()).toContain('›')
    expect(screen()).not.toContain('↑ answer this')
    resolve()
  })
})

describe('a finished run’s review in the chat', () => {
  const WHEEL_DOWN = 65
  const RULES = Array.from({ length: 24 }, (_, index) => `Rule ${index + 1}: keep the answer short.`).join('\n')
  const CHANGED = RULES.replace('Rule 2:', 'Rule 2 (first):').replace('Rule 23:', 'Rule 23 (last):')

  const mount = async (columns: number, rows: number) => {
    const broker = new WizardBroker()
    const view = await mountChat({ devCommands: [askCommand(broker)], columns, rows })
    void broker.ask(review(RULES, CHANGED))
    await view.instance.waitUntilRenderFlush()
    return view
  }

  it('shouldScrollTheChangeWithTheWheelWhileTheChatHoldsTheKeyboard', async () => {
    const { press, row, screen } = await mount(80, 24)
    const over = row('- Rule 2: keep the answer short.')
    expect(over).toBeGreaterThan(0)

    for (let turn = 0; turn < 8; turn++) await press(mouseInputSequence(WHEEL_DOWN, 10, over, 'M'))

    expect(screen()).toContain('+ Rule 23 (last): keep the answer short.')
    expect(screen()).toContain('↑ answer this')
  })

  it('shouldShowTheChangeBesideTheChatOnAWideTerminal', async () => {
    const { lines, row, screen } = await mount(120, 40)

    expect(screen()).toContain('+ Rule 2 (first): keep the answer short.')
    expect(screen()).toContain('+ Rule 23 (last): keep the answer short.')
    expect(lines()[row('○ Apply this change')]!.indexOf('○')).toBeGreaterThan(40)
    expect(screen()).not.toMatch(/↓ \d+ more/u)
  })
})
