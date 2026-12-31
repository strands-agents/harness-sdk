import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { askWorkspaceTrust } from '../../src/dev/workspace-trust.js'
import { captureFrame, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

const prompt = (controller = new AbortController()) => {
  const input = ttyInput()
  const output = ttyOutput(140, 20)
  const frame = captureFrame(output)
  const show = vi.fn((content: ReactElement | undefined) => {
    if (content) render(content, { stdin: input, stdout: output })
  })
  const answer = askWorkspaceTrust({ signal: controller.signal, show }, '/repo/strands-dev', '/repo/agent.ts')
  return { input, text: () => frame().join('\n'), answer }
}

describe('askWorkspaceTrust', () => {
  it('shouldNameTheWorkspaceAndTrustItOnY', async () => {
    const { input, text, answer } = prompt()
    await vi.waitFor(() => expect(text()).toContain('Trust this dev workspace?'))
    expect(text()).toContain('/repo/strands-dev')
    expect(text()).toContain('/repo/agent.ts')

    input.write('y')

    await expect(answer).resolves.toBe(true)
  })

  it('shouldNotTrustItOnEnter', async () => {
    const { input, text, answer } = prompt()
    await vi.waitFor(() => expect(text()).toContain('y trust'))

    input.write('\r')

    await expect(answer).resolves.toBe(false)
  })

  it('shouldNotTrustItWhenStartupIsCancelled', async () => {
    const controller = new AbortController()
    const { answer } = prompt(controller)

    controller.abort()

    await expect(answer).resolves.toBe(false)
  })
})
