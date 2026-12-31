import { createElement } from 'react'

import { afterEach, expect, it, vi } from 'vitest'

import { type ContextWindowSetting } from '../../src/model/context-window.js'
import { effectiveContextWindow } from '../../src/model/metadata.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { captureFrame, mouseInputSequence, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

const LEFT = '\u001b[D'
const DOWN = '\u001b[B'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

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
  const [stdin, stdout] = [ttyInput(), ttyOutput(120, 30)]
  const frame = captureFrame(stdout)
  const terminal = { stdin, stdout, stderr: ttyOutput(120, 30), exitOnCtrlC: false, patchConsole: false }
  const instance = render(createElement(ChatApp, { controller }), { ...terminal, interactive: true })
  cleanups.push(async () => {
    instance.unmount()
    await controller.dispose()
  })
  const send = async (sequence: string): Promise<void> => {
    stdin.write(sequence)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await instance.waitUntilRenderFlush()
  }
  const row = (): number => frame().findIndex((text) => text.includes('Context window limit'))
  const line = (): string => frame()[row()] ?? ''
  const track = (): string => frame()[row() + 1] ?? ''

  await controller.submit('/settings')
  await controller.activatePanelRow({ label: '', description: '', value: 'settings:Agent' })
  await vi.waitFor(() => expect(line()).toContain('Model default (200k)'))
  await send('\t')
  for (let moves = 0; moves < 8 && !line().includes('› Context window'); moves += 1) await send(DOWN)
  return { controller, save, send, row, track }
}

it('saves the context window limit from the arrow keys and from a drag, and the meter follows', async () => {
  const { controller, save, send, row, track } = await openSlider()
  await send(LEFT)
  await send(LEFT)
  expect(save.mock.calls).toEqual([[150_000], [100_000]])
  await vi.waitFor(() => expect(controller.getSnapshot().context.contextWindow).toBe(100_000))

  const start = track().search(/[─┬]/u)
  const end = start + /[─┬█]+/u.exec(track())![0].length - 1
  await send(mouseInputSequence(0, start, row() + 1, 'M'))
  expect(save).toHaveBeenLastCalledWith(32_000)
  await send(mouseInputSequence(32, end, row() + 1, 'M'))
  await send(mouseInputSequence(3, end, row() + 1, 'm'))
  expect(save).toHaveBeenLastCalledWith(null)
  await vi.waitFor(() => expect(controller.getSnapshot().context.contextWindow).toBe(200_000))
})

it('reports a context window limit that could not be saved and keeps the old one', async () => {
  const { controller, save, send } = await openSlider()
  save.mockRejectedValueOnce(new Error('disk is full'))
  await send(LEFT)
  expect(JSON.stringify(controller.getSnapshot().panel)).toContain('disk is full')
  expect(controller.getSnapshot().context.contextWindow).toBe(200_000)
})
