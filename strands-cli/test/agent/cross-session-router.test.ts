import { afterEach, describe, expect, it, vi } from 'vitest'
import { CrossSessionMessaging } from '../../src/agent/cross-session-messaging.js'
import { CrossSessionRouter } from '../../src/agent/cross-session-router.js'
import { AgentMessaging } from '../../src/agent/messaging.js'

const localMessaging = (): AgentMessaging => {
  const messaging = new AgentMessaging()
  messaging.register({ id: 'sender', name: 'Sender', status: () => 'idle', enqueue: () => true })
  messaging.register({ id: 'receiver', name: 'Receiver', status: () => 'idle', enqueue: () => true })
  return messaging
}

const mockTransport = () => ({
  list: vi.fn(async () => [{ id: 'remote', name: 'Remote', status: 'idle' as const }]),
  send: vi.fn(async () => 'Remote'),
  setInbound: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
})

afterEach(() => vi.restoreAllMocks())

describe('CrossSessionRouter', () => {
  it('shouldOnlyUseLocalMessagingWhenCrossSessionMessagingIsDisabled', async () => {
    const start = vi.spyOn(CrossSessionMessaging, 'start')
    const router = new CrossSessionRouter(localMessaging())

    await router.configure(false, 'hold')

    await expect(router.list('sender')).resolves.toEqual([{ id: 'receiver', name: 'Receiver', status: 'idle' }])
    await expect(router.send('sender', 'receiver', 'Hello')).resolves.toBe('Receiver')
    await expect(router.send('sender', 'remote', 'Hello')).rejects.toThrow()
    await router.close()
    expect(start).not.toHaveBeenCalled()
  })

  it('shouldStartTransportOnlyWhenCrossSessionMessagingIsEnabled', async () => {
    const messaging = localMessaging()
    const transport = mockTransport()
    const start = vi
      .spyOn(CrossSessionMessaging, 'start')
      .mockResolvedValue(transport as unknown as CrossSessionMessaging)
    const router = new CrossSessionRouter(messaging)

    await router.configure(true, 'hold')

    expect(start).toHaveBeenCalledExactlyOnceWith({ messaging, inbound: 'hold' })
    await expect(router.list('sender')).resolves.toEqual([{ id: 'remote', name: 'Remote', status: 'idle' }])
    await expect(router.send('sender', 'remote', 'Hello')).resolves.toBe('Remote')
    await router.configure(true, 'accept')
    expect(transport.setInbound).toHaveBeenCalledExactlyOnceWith('accept')
    await router.close()
    expect(transport.close).toHaveBeenCalledOnce()
  })

  it('shouldCloseTheInboxAndRestoreLocalRoutingWhenDisabled', async () => {
    const first = mockTransport()
    const second = mockTransport()
    vi.spyOn(CrossSessionMessaging, 'start')
      .mockResolvedValueOnce(first as unknown as CrossSessionMessaging)
      .mockResolvedValueOnce(second as unknown as CrossSessionMessaging)
    const router = new CrossSessionRouter(localMessaging())

    await router.configure(true, 'accept')
    await router.configure(false, 'accept')

    expect(first.close).toHaveBeenCalledOnce()
    await expect(router.list('sender')).resolves.toEqual([{ id: 'receiver', name: 'Receiver', status: 'idle' }])
    await router.configure(true, 'refuse')
    await expect(router.send('sender', 'remote', 'Hello')).resolves.toBe('Remote')
    expect(second.send).toHaveBeenCalledExactlyOnceWith('sender', 'remote', 'Hello')
    await router.close()
    expect(second.close).toHaveBeenCalledOnce()
  })

  it('shouldCloseAPendingTransportWhenDisposedDuringStartup', async () => {
    const transport = mockTransport()
    let finish!: (transport: CrossSessionMessaging) => void
    vi.spyOn(CrossSessionMessaging, 'start').mockImplementation(
      () => new Promise<CrossSessionMessaging>((resolve) => (finish = resolve))
    )
    const router = new CrossSessionRouter(localMessaging())
    const opening = router.configure(true, 'accept')
    await vi.waitFor(() => expect(finish).toBeDefined())

    const closing = router.close()
    finish(transport as unknown as CrossSessionMessaging)
    await Promise.all([opening, closing])

    expect(transport.close).toHaveBeenCalledOnce()
    await expect(router.list('sender')).rejects.toThrow('closed')
    await expect(router.send('sender', 'remote', 'Hello')).rejects.toThrow('closed')
    await expect(router.configure(true, 'accept')).rejects.toThrow('closed')
  })

  it('shouldPropagateStartupErrorsAndAllowANewAttempt', async () => {
    const transport = mockTransport()
    vi.spyOn(CrossSessionMessaging, 'start')
      .mockRejectedValueOnce(new Error('Cannot open inbox'))
      .mockResolvedValueOnce(transport as unknown as CrossSessionMessaging)
    const router = new CrossSessionRouter(localMessaging())

    await expect(router.configure(true, 'accept')).rejects.toThrow('Cannot open inbox')
    await router.configure(true, 'accept')

    await expect(router.send('sender', 'remote', 'Hello')).resolves.toBe('Remote')
    await router.close()
  })
})
