import { createElement } from 'react'

import { expect, it, onTestFinished, vi } from 'vitest'

import { type ContextWindowSetting } from '../../src/model/context-window.js'
import { effectiveContextWindow } from '../../src/model/metadata.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { mountElement } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { mouseInputSequence } from '../fixtures/terminal.js'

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
