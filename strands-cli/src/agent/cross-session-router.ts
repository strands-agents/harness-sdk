import { CrossSessionMessaging } from './cross-session-messaging.js'
import type { AgentMessaging, PeerEndpointInfo, PeerMessage, PeerMessageRouter } from './messaging.js'

export class CrossSessionRouter implements PeerMessageRouter {
  private _transport: CrossSessionMessaging | undefined
  private _pending: Promise<void> = Promise.resolve()
  private _enabled = false
  private _closed = false

  constructor(
    private readonly _messaging: AgentMessaging,
    private readonly _options: { directory?: string; onHeld?: (to: string, message: PeerMessage) => void } = {}
  ) {}

  configure(enabled: boolean, inbound: 'accept' | 'hold' | 'refuse'): Promise<void> {
    if (this._closed) return Promise.reject(new Error('Cross-session messaging is closed.'))
    this._enabled = enabled
    const update = this._pending.then(async () => {
      if (this._closed) return
      if (!enabled) {
        const transport = this._transport
        this._transport = undefined
        await transport?.close()
      } else if (this._transport) {
        await this._transport.setInbound(inbound)
      } else {
        const transport = await CrossSessionMessaging.start({
          messaging: this._messaging,
          ...this._options,
          inbound,
        })
        if (this._closed) await transport.close()
        else this._transport = transport
      }
    })
    this._pending = update.catch(() => undefined)
    return update
  }

  async list(senderId: string): Promise<readonly PeerEndpointInfo[]> {
    await this._pending
    this._requireOpen()
    return this._enabled && this._transport ? this._transport.list(senderId) : this._messaging.list(senderId)
  }

  async send(senderId: string, to: string, body: string): Promise<string> {
    await this._pending
    this._requireOpen()
    if (this._enabled && this._transport) return this._transport.send(senderId, to, body)
    return this._messaging.send(senderId, to, body)
  }

  async close(): Promise<void> {
    this._closed = true
    this._enabled = false
    await this._pending
    const transport = this._transport
    this._transport = undefined
    await transport?.close()
  }

  private _requireOpen(): void {
    if (this._closed) throw new Error('Cross-session messaging is closed.')
  }
}
