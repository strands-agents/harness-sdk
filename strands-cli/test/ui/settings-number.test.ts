import { createElement } from 'react'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { ChatApp } from '../../src/ui/chat/screen.js'
import { numberSettingEdit } from '../../src/ui/panels/panel-keys.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { settingArrowValue } from '../../src/ui/interaction.js'
import { mountElement } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { type ContextWindowSetting } from '../../src/model/context-window.js'
import { effectiveContextWindow } from '../../src/model/metadata.js'
import { mouseInputSequence } from '../fixtures/terminal.js'

const DOWN = '\u001b[B'
const BACKSPACE = '\u007f'

describe('numberSettingEdit', () => {
  it('shouldNotTakeADigitThatIsHeldWithControlOrMeta', () => {
    expect(numberSettingEdit('12', 9999, '3', { ctrl: true })).toBeUndefined()
    expect(numberSettingEdit('12', 9999, '3', { meta: true })).toBeUndefined()
  })

  it('shouldKeepTheDigitsWhenOneMoreWouldPassTheMaximum', () => {
    expect(numberSettingEdit('9999', 9999, '9', {})).toBe('9999')
    expect(numberSettingEdit('1', 100, '00', {})).toBe('100')
    expect(numberSettingEdit('10', 100, '1', {})).toBe('10')
  })

  it('shouldDeleteTheLastDigitAndClearWithControlU', () => {
    expect(numberSettingEdit('25', 9999, '', { backspace: true })).toBe('2')
    expect(numberSettingEdit('25', 9999, '', { delete: true })).toBe('2')
    expect(numberSettingEdit('', 9999, '', { backspace: true })).toBe('')
    expect(numberSettingEdit('25', 9999, 'u', { ctrl: true })).toBe('')
  })
})

describe('auto-optimize in the workspace settings', () => {
  const open = async (autoOptimize?: number) => {
    const setSettings = vi.fn(async () => undefined)
    const controller = new ChatController(idleBackend(), {
      settings: { animations: false, ...(autoOptimize === undefined ? {} : { autoOptimize }) },
      runtime: {
        devWorkspace: {
          root: '/project/strands-dev',
          entrypoint: '/project/agent.ts',
          boundEntrypoint: '/project/agent.ts',
          origin: 'discovered',
        },
      },
      workspaceAction: vi.fn(),
      setSettings,
    })
    onTestFinished(() => controller.dispose())
    const { press, lines, screen } = await mountElement(createElement(ChatApp, { controller }), 120, 30)
    const line = (): string => lines().find((text) => text.includes('Auto-optimize every N turns')) ?? ''
    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Workspace' })
    await vi.waitFor(() => expect(line()).toContain('Auto-optimize every N turns'))
    await press('\t')
    for (let moves = 0; moves < 8 && !line().includes('› Auto-optimize'); moves += 1) await press(DOWN)
    expect(line()).toContain('› Auto-optimize')
    const row = () => controller.getSnapshot().panel?.rows.find(({ value }) => value === 'autoOptimize')
    return { controller, setSettings, press, line, footer: screen, row }
  }

  it('shouldEditTheSavedNumberAndTurnItOffWhenTheFieldIsEmptied', async () => {
    const { setSettings, press, line } = await open(20)

    expect(line()).toMatch(/\[ 20\s+\]/u)

    await press(BACKSPACE, '5')

    expect(line()).toMatch(/\[ 25\s+\]/u)

    await press(BACKSPACE, BACKSPACE, '\r')

    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledExactlyOnceWith({ autoOptimize: 0 }))
    await vi.waitFor(() => expect(line()).toMatch(/\[ Off\s+\]/u))
  })

  it('shouldDropTheDraftWhenTheSelectionLeavesTheRow', async () => {
    const { setSettings, press, line } = await open(20)

    await press('5', '\u001b[A', DOWN)

    await vi.waitFor(() => expect(line()).toMatch(/\[ 20\s+\]/u))
    expect(setSettings).not.toHaveBeenCalled()
  })

  it('shouldNotChangeWithTheArrowKeys', async () => {
    const { setSettings, press, row } = await open(20)

    await press('\u001b[C', '\u001b[D')

    expect(settingArrowValue(row()!, 1)).toBeUndefined()
    expect(settingArrowValue(row()!, -1)).toBeUndefined()
    expect(setSettings).not.toHaveBeenCalled()
  })
})

describe('context window setting', () => {
  const LEFT = '\u001b[D'
  const DOWN = '\u001b[B'

  /** Opens the Agent page of /settings with the keyboard on the context window slider. */
  async function openSlider() {
    const setting: ContextWindowSetting = { limit: null, window: 200_000 }
    const save = vi.fn(async (limit: number | null): Promise<void> => {
      setting.limit = limit
      controller.refreshContextWindow()
    })
    const backend = idleBackend()
    backend.contextUsage = () => ({ currentTokens: 40_000, contextWindow: 200_000 })
    backend.contextWindowInfo = async () => effectiveContextWindow(setting.window, setting.limit ?? undefined)
    const settings = { animations: false }
    const controller = new ChatController(backend, { settings, contextWindow: { read: () => setting, save } })
    onTestFinished(() => controller.dispose())
    const { press, row, lines } = await mountElement(createElement(ChatApp, { controller }), 120, 30)
    const limitRow = (): number => row('Context window limit')
    const line = (): string => lines()[limitRow()] ?? ''
    const track = (): string => lines()[limitRow() + 1] ?? ''

    await controller.submit('/settings')
    await controller.activatePanelRow({ label: '', description: '', value: 'settings:Agent' })
    await vi.waitFor(() => expect(line()).toContain('Model default (200k)'))
    await press('\t')
    for (let moves = 0; moves < 8 && !line().includes('› Context window'); moves += 1) await press(DOWN)
    return { controller, save, press, limitRow, track }
  }

  it('saves the context window limit from the arrow keys and from a drag, and the meter follows', async () => {
    const { controller, save, press, limitRow, track } = await openSlider()
    await press(LEFT, LEFT)
    expect(save.mock.calls).toEqual([[150_000], [100_000]])
    await vi.waitFor(() => expect(controller.getSnapshot().context.contextWindow).toBe(100_000))

    const start = track().search(/[─┬]/u)
    const end = start + /[─┬█]+/u.exec(track())![0].length - 1
    await press(mouseInputSequence(0, start, limitRow() + 1, 'M'))
    expect(save).toHaveBeenLastCalledWith(32_000)
    await press(mouseInputSequence(32, end, limitRow() + 1, 'M'))
    await press(mouseInputSequence(3, end, limitRow() + 1, 'm'))
    expect(save).toHaveBeenLastCalledWith(null)
    await vi.waitFor(() => expect(controller.getSnapshot().context.contextWindow).toBe(200_000))
  })

  it('reports a context window limit that could not be saved and keeps the old one', async () => {
    const { controller, save, press } = await openSlider()
    save.mockRejectedValueOnce(new Error('disk is full'))
    await press(LEFT)
    expect(JSON.stringify(controller.getSnapshot().panel)).toContain('disk is full')
    expect(controller.getSnapshot().context.contextWindow).toBe(200_000)
  })
})
