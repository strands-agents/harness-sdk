import { describe, expect, it } from 'vitest'
import { Mailbox } from '../../src/teams/mailbox.js'
import type { TeamMessage } from '../../src/teams/mailbox.js'

function message(to: string, text = 'hello'): TeamMessage {
  return { from: 'lead', to, kind: 'message', text }
}

describe('Mailbox', () => {
  describe('delivery', () => {
    it('drains each message exactly once', () => {
      const mailbox = new Mailbox()
      mailbox.register('researcher')
      mailbox.post(message('researcher', 'first'))
      mailbox.post(message('researcher', 'second'))

      expect(mailbox.pending('researcher')).toBe(2)
      expect(mailbox.drain('researcher').map((entry) => entry.text)).toEqual(['first', 'second'])
      expect(mailbox.drain('researcher')).toEqual([])
      expect(mailbox.pending('researcher')).toBe(0)
    })

    it('rejects a recipient with no open inbox', () => {
      const mailbox = new Mailbox()

      expect(() => mailbox.post(message('ghost'))).toThrow('recipient=<ghost>')
    })

    it('drops undelivered mail when an inbox closes', () => {
      const mailbox = new Mailbox()
      mailbox.register('researcher')
      mailbox.post(message('researcher'))
      mailbox.unregister('researcher')

      expect(mailbox.has('researcher')).toBe(false)
      expect(mailbox.drain('researcher')).toEqual([])
    })
  })

  describe('wait', () => {
    it('returns immediately when mail is already waiting', async () => {
      const mailbox = new Mailbox()
      mailbox.register('lead')
      mailbox.post(message('lead'))

      await expect(mailbox.wait('lead')).resolves.toBeUndefined()
    })

    it('resolves when mail arrives, and wakes every waiter', async () => {
      const mailbox = new Mailbox()
      mailbox.register('lead')
      const waits = Promise.all([mailbox.wait('lead'), mailbox.wait('lead')])

      mailbox.post(message('lead'))

      await expect(waits).resolves.toEqual([undefined, undefined])
    })

    it('resolves when the inbox closes so a waiter cannot hang on a departed member', async () => {
      const mailbox = new Mailbox()
      mailbox.register('researcher')
      const wait = mailbox.wait('researcher')

      mailbox.unregister('researcher')

      await expect(wait).resolves.toBeUndefined()
    })

    it('resolves when the cancel signal aborts', async () => {
      const mailbox = new Mailbox()
      mailbox.register('lead')
      const controller = new AbortController()
      const wait = mailbox.wait('lead', controller.signal)

      controller.abort()

      await expect(wait).resolves.toBeUndefined()
      expect(mailbox.pending('lead')).toBe(0)
    })
  })
})
