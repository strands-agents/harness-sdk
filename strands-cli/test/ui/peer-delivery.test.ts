import { describe, expect, it, vi } from 'vitest'

import { InputKeptError, type PeerMessage, type SteeringInput } from '../../src/agent/messaging.js'
import type { ChatBackend, ChatEvent, ChatRunResult } from '../../src/agent/types.js'
import { ChatController } from '../../src/ui/chat/controller.js'

type Stream = AsyncGenerator<ChatEvent, ChatRunResult, undefined>

/** A backend whose turns end when the test says so. Each entry of `turns` is one turn, as the model saw it. */
class GatedBackend implements ChatBackend {
  readonly id = 'test'
  readonly name = 'Test'
  readonly protocol = 'strands'
  readonly turns: (string | string[])[] = []
  readonly steering: { input: SteeringInput; consumed: () => void }[] = []
  steers = true
  /** The next turn ends as one that was cancelled before the agent took its input. */
  dropsInput = false
  private _settle: ((outcome: 'complete' | Error) => void) | undefined

  stream(prompt: Parameters<ChatBackend['stream']>[0]): Stream {
    return this._turn(String(prompt))
  }

  streamPeer(...messages: readonly PeerMessage[]): Stream {
    return this._turn(messages.map(({ from, body }) => `${from.name}: ${body}`))
  }

  queueSteering(input: SteeringInput, consumed: () => void): boolean {
    if (this.steers) this.steering.push({ input, consumed })
    return this.steers
  }

  drainSteering(): SteeringInput[] {
    return this.steering.splice(0).map(({ input }) => input)
  }

  /** Gives the model everything that waits, as the next model call of a turn does. */
  consume(): void {
    for (const { consumed } of this.steering.splice(0)) consumed()
  }

  cancel(): void {
    this._end('complete')
  }

  /** Ends each turn, with the outcome that the test chooses for it, until none starts. */
  async settleAll(outcome: (turn: string | string[]) => 'complete' | Error = () => 'complete'): Promise<void> {
    for (let turns = 0; this._settle; turns++) {
      if (turns > 50) throw new Error('The turns do not end.')
      this._end(outcome(this.turns.at(-1)!))
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  async settle(outcome: 'complete' | Error = 'complete'): Promise<void> {
    await vi.waitFor(() => expect(this._settle).toBeDefined())
    this._end(outcome)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  private _end(outcome: 'complete' | Error): void {
    const settle = this._settle
    this._settle = undefined
    settle?.(outcome)
  }

  private async *_turn(content: string | string[]): Stream {
    this.turns.push(content)
    const outcome = await new Promise<'complete' | Error>((resolve) => (this._settle = resolve))
    if (outcome instanceof Error) throw outcome
    if (this.dropsInput) {
      this.dropsInput = false
      return { stopReason: 'cancelled', inputDropped: true }
    }
    yield { type: 'textDelta', text: 'done' }
    return { stopReason: 'endTurn' }
  }
}

const from = (name: string, body: string): PeerMessage => ({ from: { id: name.toLowerCase(), name }, body })

const queued = (controller: ChatController): string[] =>
  controller.getSnapshot().queuedPrompts.map(({ prompt }) => prompt)

function setup(steers = true): { target: GatedBackend; controller: ChatController } {
  const target = new GatedBackend()
  target.steers = steers
  return { target, controller: new ChatController(target) }
}

describe('peer message delivery', () => {
  it.each(['steered', 'unconfirmed'])(
    'keeps %s messages of a failed turn and sends them again after a turn that works',
    async (route) => {
      const { target, controller } = setup()
      void controller.submit('first')
      controller.enqueuePeerMessage(from('A', '1'), true)
      controller.enqueuePeerMessage(from('B', '2'), true)
      if (route === 'steered') target.consume()
      if (route === 'unconfirmed') vi.spyOn(target, 'drainSteering').mockThrow(new Error('worker stopped'))
      await target.settle(new Error('provider unavailable'))

      void controller.submit('retry now')
      await target.settle()
      await target.settle()
      expect(target.turns).toEqual(['first', 'retry now', ['A: 1', 'B: 2']])
      await controller.dispose()
    }
  )

  it('keeps every message through an outage, however many arrive and however large they are', async () => {
    const { target, controller } = setup(false)
    void controller.submit('first')
    for (let index = 0; index < 5; index++) controller.enqueuePeerMessage(from('A', String(index).repeat(20_000)), true)
    await target.settle()
    await target.settle(new Error('credentials expired'))
    expect(target.turns).toHaveLength(2)
    for (const body of ['5', '6', '7', '8']) {
      controller.enqueuePeerMessage(from('B', body), true)
      await target.settleAll(() => new Error('credentials expired'))
    }
    // A longer outage costs at most two calls for each message that arrives.
    expect(target.turns.length).toBeLessThanOrEqual(10)
    expect(queued(controller)).toHaveLength(9)

    void controller.submit('fixed')
    await target.settleAll()
    const delivered = target.turns.slice(target.turns.indexOf('fixed') + 1)
    expect(delivered).toHaveLength(2)
    expect(delivered.flat().map((message) => message.slice(0, 4))).toEqual([
      ...['A: 0', 'A: 1', 'A: 2', 'A: 3', 'A: 4'],
      ...['B: 5', 'B: 6', 'B: 7', 'B: 8'],
    ])
    await controller.dispose()
  })

  it('delivers the others when the model rejects one', async () => {
    const { target, controller } = setup(false)
    const reject = (turn: string | string[]): 'complete' | Error =>
      turn.includes('A: bad') ? new Error('rejected') : 'complete'
    void controller.submit('zero')
    for (const body of ['bad', '1', '2', '3']) controller.enqueuePeerMessage(from('A', body), true)
    await target.settleAll(reject)
    for (const prompt of ['one', 'two', 'three']) {
      void controller.submit(prompt)
      await target.settleAll(reject)
    }

    const delivered = target.turns.filter((turn) => Array.isArray(turn) && reject(turn) === 'complete')
    expect(delivered.flat()).toEqual(['A: 1', 'A: 2', 'A: 3'])
    expect(controller.getSnapshot().notices).toMatchObject([{ text: 'Could not deliver 1 agent message from A.' }])
    await controller.dispose()
  })

  it.each([
    ['is the oldest', ['bad', '1', '2']],
    ['is in the middle', ['1', 'bad', '2']],
    ['is the newest', ['1', '2', 'bad']],
  ])('delivers the others without a turn of the user when the one that is always rejected %s', async (_, bodies) => {
    const { target, controller } = setup(false)
    const reject = (turn: string | string[]): 'complete' | Error =>
      turn.includes('A: bad') ? new Error('rejected') : 'complete'
    void controller.submit('zero')
    for (const body of bodies) controller.enqueuePeerMessage(from('A', body), true)
    await target.settleAll(reject)

    const delivered = target.turns.filter((turn) => Array.isArray(turn) && reject(turn) === 'complete')
    expect(delivered.flat()).toEqual(['A: 1', 'A: 2'])
    await controller.dispose()
  })

  it('does not send messages again when a failed turn left them in the history', async () => {
    const { target, controller } = setup(false)
    controller.enqueuePeerMessage(from('A', '1'), true)
    await target.settle(new InputKeptError([], 'provider unavailable'))
    expect(queued(controller)).toEqual([])
    void controller.submit('continue')
    await target.settle()
    expect(target.turns).toEqual([['A: 1'], 'continue'])
    await controller.dispose()
  })

  it('delivers messages after an Esc that came before the agent took them', async () => {
    const { target, controller } = setup(false)
    controller.enqueuePeerMessage(from('A', '1'), true)
    controller.enqueuePeerMessage(from('B', '2'), true)
    target.dropsInput = true
    controller.cancel()
    await vi.waitFor(() => expect(target.turns).toHaveLength(2))
    await target.settle()

    expect(target.turns).toEqual([['A: 1'], ['A: 1', 'B: 2']])
    await controller.dispose()
  })

  it('carries the messages of a failed turn over when the chat is rebuilt', async () => {
    const { target, controller } = setup(false)
    controller.enqueuePeerMessage(from('A', '1'), true)
    controller.enqueuePeerMessage(from('B', '2'), true)
    await target.settle(new Error('rejected'))
    await target.settle(new Error('rejected'))
    Object.assign(target, { captureConversation: async () => ({}) })
    const { peerMessages } = await controller.captureConversation()
    await controller.dispose()

    const next = new GatedBackend()
    const rebuilt = new ChatController(next, { initialPeerMessages: peerMessages! })
    void rebuilt.submit('retry now')
    await next.settle()
    await next.settle()
    expect(next.turns).toEqual(['retry now', ['A: 1', 'B: 2']])
    await rebuilt.dispose()
  })
})
