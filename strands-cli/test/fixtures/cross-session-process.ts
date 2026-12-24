import { AgentMessaging } from '../../src/agent/messaging.js'
import { CrossSessionMessaging } from '../../src/agent/cross-session-messaging.js'

const [directory, name] = process.argv.slice(2)
if (!directory || !name) throw new Error('Expected a peer directory and session name.')
const messaging = new AgentMessaging()
messaging.register({
  id: 'agent-1',
  name,
  status: () => 'idle',
  enqueue: (message) => {
    process.send?.({ event: 'message', message })
    return true
  },
})
const peer = await CrossSessionMessaging.start({ messaging, directory, inbound: 'accept' })
process.send?.({ event: 'ready' })
process.on('message', (input: { id: number; action: string; to?: string; body?: string }) => {
  void (async (): Promise<void> => {
    try {
      const result =
        input.action === 'list'
          ? await peer.list('agent-1')
          : await peer.send('agent-1', input.to ?? '', input.body ?? '')
      process.send?.({ id: input.id, result })
    } catch (error) {
      process.send?.({ id: input.id, error: error instanceof Error ? error.message : String(error) })
    }
  })()
})
process.on('disconnect', () => {
  void peer.close().then(() => process.exit(0))
})
