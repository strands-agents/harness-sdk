import { createElement, useState, type ReactElement } from 'react'
import { Box, Text, useInput } from '#ink'
import stringWidth from 'string-width'
import { describe, expect, it, vi } from 'vitest'

import { type DevChatCommand, type DevChatJob, type DevChatPanelProps } from '../../src/ui/chat/controller.js'
import { useDevPanelClicks } from '../../src/ui/panels/dev.js'
import { jobStore, mountChat } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'

const probe = (): { command: DevChatCommand; sizes: { width: number; height: number }[] } => {
  const sizes: { width: number; height: number }[] = []
  const ProbePanel = ({ width, height, close }: DevChatPanelProps): ReactElement => {
    const [keys, setKeys] = useState('')
    sizes.push({ width, height })
    useInput((input, key) => {
      if (key.escape) close()
      else setKeys((current) => current + input)
    })
    return createElement(Text, null, `probe panel keys:[${keys}]`)
  }
  return {
    command: { spec: { name: 'probe', usage: '/probe', description: 'Probe' }, open: () => ProbePanel },
    sizes,
  }
}

const mount = async (command: DevChatCommand | readonly DevChatCommand[], rows = 40, backend = idleBackend()) => {
  const view = await mountChat({ devCommands: [command].flat(), rows, backend })
  const at = (text: string): string => {
    const line = view.row(text)
    expect(line, `Visible target: ${text}`).toBeGreaterThanOrEqual(0)
    return `${stringWidth(view.lines()[line]!.slice(0, view.lines()[line]!.indexOf(text))) + 1};${line + 1}`
  }
  const click = async (text: string): Promise<void> => {
    await view.press(`\u001b[<0;${at(text)}M`, `\u001b[<0;${at(text)}m`)
  }
  return { ...view, at, click }
}

const experimentWithJobs = () => {
  const { command } = probe()
  const jobs = jobStore()
  const open = vi.fn(command.open)
  // False: the command did not show the job itself, so its panel opens.
  const openJob = vi.fn<NonNullable<DevChatCommand['openJob']>>(() => false)
  return {
    command: {
      ...command,
      spec: { name: 'experiment', usage: '/experiment', description: 'Experiments' },
      open,
      openJob,
      jobs,
    } satisfies DevChatCommand,
    jobs,
    open,
    openJob,
  }
}

const TWO_JOBS: readonly DevChatJob[] = [
  { id: 'a', label: 'refunds', done: 3, total: 20 },
  { id: 'b', label: 'edge-cases', done: 0, total: 10 },
]

const DOWN = '\u001b[B'
const RIGHT = '\u001b[C'

const OPTIMIZE_TOOL = 'strands_dev_optimize'

const backgroundTasks = (...labels: string[]) =>
  idleBackend({
    watchTasks(listener) {
      listener(labels.map((label) => ({ id: label, label, status: 'working', source: 'background' })))
      return () => {}
    },
  })

const optimizeWithJobs = () => {
  const { command, jobs, openJob } = experimentWithJobs()
  return {
    command: {
      ...command,
      spec: { name: 'optimize', usage: '/optimize', description: 'Optimize' },
      backgroundTools: [OPTIMIZE_TOOL],
    } satisfies DevChatCommand,
    jobs,
    openJob,
  }
}

describe('dev panel pointer targets', () => {
  const openPointerPanel = async (clicked: () => void, hovered?: () => void) => {
    const PointerPanel = (): ReactElement => {
      const clicks = useDevPanelClicks()
      return createElement(
        Box,
        { flexDirection: 'column' },
        createElement(Text, null, 'panel heading'),
        createElement(
          Box,
          clicks ? { ref: clicks.target(clicked, hovered) } : {},
          createElement(Text, null, 'pointer row')
        )
      )
    }
    const view = await mount({ ...probe().command, open: () => PointerPanel })
    await view.controller.submit('/probe')
    await view.instance.waitUntilRenderFlush()
    return view
  }

  it('shouldRunTheClickTargetAndKeepThePanelOpenWhenTheUserClicksInsideADevPanel', async () => {
    const clicked = vi.fn()
    const { controller, click } = await openPointerPanel(clicked)

    await click('panel heading')
    await click('pointer row')

    expect(clicked).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/probe' })
  })

  it('shouldRunTheHoverTargetAndNotTheClickWhenThePointerMovesOverADevPanelTarget', async () => {
    const clicked = vi.fn()
    const hovered = vi.fn()
    const { at, press } = await openPointerPanel(clicked, hovered)

    await press(`\u001b[<35;${at('pointer row')}M`)

    expect(hovered).toHaveBeenCalled()
    expect(clicked).not.toHaveBeenCalled()
  })
})

describe('dev jobs row', () => {
  it.each([
    ['no panel', undefined],
    ['another panel', '/help'],
  ])('shouldOpenTheShownJobWhenTheUserClicksTheRowOver%s', async (_case, before) => {
    const { command, jobs, openJob } = experimentWithJobs()
    const { controller, instance, click, screen } = await mount(command)
    jobs.set([{ id: 'a', label: 'refunds', done: 3, total: 20 }])
    if (before) await controller.submit(before)
    await instance.waitUntilRenderFlush()

    await click('refunds 3/20')

    await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/experiment' }))
    await vi.waitFor(() => expect(screen()).toContain('probe panel'))
    expect(openJob).toHaveBeenLastCalledWith(expect.anything(), 'a')
  })

  it.each([
    ['ShowsItItself', true, undefined],
    ['LeavesItToThePanel', false, { kind: 'dev', title: '/experiment' }],
  ])('shouldAskTheCommandFirstWhenAJobIsOpenedAndItThen%s', async (_case, shown, panel) => {
    const { command, jobs, open } = experimentWithJobs()
    const openJob = vi.fn(() => shown)
    const { controller, instance, click } = await mount({ ...command, openJob })
    jobs.set([{ id: 'a', label: 'refunds', done: 3, total: 20 }])
    await instance.waitUntilRenderFlush()

    await click('refunds 3/20')

    await vi.waitFor(() => expect(openJob).toHaveBeenCalledWith(expect.anything(), 'a'))
    await vi.waitFor(() =>
      panel
        ? expect(controller.getSnapshot().panel).toMatchObject(panel)
        : expect(controller.getSnapshot().panel).toBeUndefined()
    )
    expect(open).toHaveBeenCalledTimes(shown ? 0 : 1)
  })

  it('shouldOpenTheChosenJobWhenTheUserPressesDownThenRightThenEnter', async () => {
    const { command, jobs, openJob } = experimentWithJobs()
    const { controller, instance, press, row } = await mount(command)
    jobs.set(TWO_JOBS)
    await instance.waitUntilRenderFlush()

    await press(DOWN)
    expect(row('←→ Enter Esc')).toBe(row('/experiment 1/2 · ● refunds 3/20'))
    await press(RIGHT)
    expect(row('←→ Enter Esc')).toBe(row('/experiment 2/2 · ● edge-cases 0/10'))
    await press('\r')

    await vi.waitFor(() => expect(controller.getSnapshot().panel).toMatchObject({ kind: 'dev', title: '/experiment' }))
    expect(openJob).toHaveBeenLastCalledWith(expect.anything(), 'b')
  })

  it('shouldNotListTheBackgroundRunOfAToolWhoseCommandShowsItsProgress', async () => {
    const { command, jobs } = optimizeWithJobs()
    const { row, screen } = await mount(command, 40, backgroundTasks(OPTIMIZE_TOOL))
    await vi.waitFor(() => expect(row(`Background · ● ${OPTIMIZE_TOOL}`)).toBeGreaterThan(0))

    jobs.set([{ id: 'run-1', label: '20261122-234850-combined-all', done: 1, total: 17 }])

    await vi.waitFor(() => expect(row('/optimize · ● 20261122-234850-combined-all 1/17')).toBeGreaterThan(0))
    expect(screen()).not.toContain('Background ·')
    expect(screen()).not.toContain(OPTIMIZE_TOOL)
  })

  it('shouldListTheBackgroundRunOfAToolWhileItsCommandOnlyHasAJobThatWaitsOnTheDeveloper', async () => {
    const { command, jobs } = optimizeWithJobs()
    const { row } = await mount(command, 40, backgroundTasks(OPTIMIZE_TOOL))

    jobs.set([{ id: 'run-0', label: 'earlier-run · 1 to review', waiting: true }])

    await vi.waitFor(() => expect(row('/optimize · ● earlier-run · 1 to review')).toBeGreaterThan(0))
    expect(row(`Background · ● ${OPTIMIZE_TOOL}`)).toBeGreaterThan(0)
  })
})

const askCommand = (dropPending?: () => boolean): DevChatCommand => {
  const Panel = ({ close, active = true, blur }: DevChatPanelProps): ReactElement => {
    const [keys, setKeys] = useState('')
    useInput(
      (input, key) => {
        if (key.escape) close()
        else if (key.downArrow) blur?.()
        else setKeys((current) => current + input)
      },
      { isActive: active }
    )
    return createElement(Text, null, `question keys:[${keys}]`)
  }
  return {
    spec: { name: 'ask', usage: '/ask', description: 'Ask' },
    sticky: true,
    ...(dropPending ? { dropPending } : {}),
    open: () => Panel,
  }
}

describe('a sticky question panel', () => {
  const openAsk = async (command = askCommand()) => {
    const view = await mount(command)
    await view.press('/ask', '\r')
    return view
  }

  it('shouldLeaveTheQuestionOpenWhenTheDeveloperClicksTheInput', async () => {
    const { controller, press } = await openAsk()

    await press('\u001b[<0;10;37M', '\u001b[<0;10;37m')

    expect(controller.getSnapshot().panel?.kind).toBe('dev')
  })

  it('shouldComeBackToTheInputFromTheStatusLineBeforeUpMovesIntoTheQuestion', async () => {
    const jobs = { subscribe: () => () => {}, snapshot: () => [{ id: 'a', label: 'refunds', done: 1, total: 1 }] }
    const { press, screen } = await openAsk({ ...askCommand(), jobs })
    await press('\u001b[B')
    expect(screen()).toContain('Enter view')

    await press('\u001b[A', 'z')

    expect(screen()).not.toContain('Enter view')
    expect(screen()).toContain('question keys:[]')

    await press('\u007f', '\u001b[A', 'z')

    expect(screen()).toContain('question keys:[z]')
  })

  it('shouldDropThePendingQuestionAndSteerTheMessageIntoTheTurn', async () => {
    const dropped: number[] = []
    const { controller, press } = await openAsk(askCommand(() => dropped.push(1) > 0))
    const steer = vi.spyOn(controller, 'steer')
    await press('\u001b[B')

    await press('h', 'i', '\r')

    expect(dropped).toEqual([1])
    expect(steer).toHaveBeenCalledWith('hi')
  })

  it.each([
    ['TheDeveloperRunsACommand', ['/settings', '\r']],
    ['TheInputIsEmpty', ['\r']],
  ])('shouldKeepThePendingQuestionWhen%s', async (_case, keys) => {
    const dropped: number[] = []
    const { press } = await openAsk(askCommand(() => dropped.push(1) > 0))
    await press('\u001b[B')

    for (const key of keys) await press(key)

    expect(dropped).toEqual([])
  })

  it('shouldNotTakeTheKeyboardBackWhileTheDeveloperDragsToSelectText', async () => {
    const { at, press, screen } = await openAsk()
    const [from, to] = [at('question'), at('keys:')]

    await press(`\u001b[<0;${from}M`, `\u001b[<32;${to}M`, 'x')
    expect(screen()).toContain('│ x▌')
    await press(`\u001b[<0;${to}m`, 'y')

    expect(screen()).toContain('│ xy▌')
    expect(screen()).toContain('question keys:[]')
  })
})
