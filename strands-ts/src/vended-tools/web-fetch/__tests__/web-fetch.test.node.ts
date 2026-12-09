import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { Buffer } from 'node:buffer'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeWebFetch } from '../web-fetch.js'
import * as addressGuard from '../address-guard.js'

vi.mock('../address-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof addressGuard>()
  return { isPublicHost: vi.fn(actual.isPublicHost) }
})

describe('webFetch against a loopback server', () => {
  let server: Server
  let port: number
  let requests: string[]

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests.push(request.url!)
      if (request.url === '/redirect') {
        response.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }).end()
      } else if (request.url === '/utf8-redirect') {
        response.writeHead(302, { location: Buffer.from('/café', 'utf8').toString('latin1') }).end()
      } else {
        response.writeHead(200, { 'content-type': 'text/plain' }).end('secret')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  beforeEach(() => {
    requests = []
    vi.mocked(addressGuard.isPublicHost).mockReset()
  })

  afterAll(() => {
    server.close()
  })

  it.each(['127.0.0.1', 'localhost', '[::1]', '0.0.0.0', '2130706433', '[::ffff:127.0.0.1]'])(
    'refuses http://%s without sending a request',
    async (host) => {
      await expect(
        makeWebFetch({ mode: 'markdown', allowPrivateAddresses: false }).invoke({
          url: `http://${host}:${port}/secret`,
        })
      ).rejects.toThrow(/fetch refused/)
      expect(requests).toStrictEqual([])
    }
  )

  it('refuses a redirect to a loopback address without requesting it', async () => {
    // Only the first hop is treated as public; the redirect target goes through the real check.
    vi.mocked(addressGuard.isPublicHost).mockResolvedValueOnce(true)

    await expect(
      makeWebFetch({ mode: 'markdown', allowPrivateAddresses: false }).invoke({
        url: `http://127.0.0.1:${port}/redirect`,
      })
    ).rejects.toThrow(`url=<http://127.0.0.1:${port}/secret> | fetch refused`)
    expect(requests).toStrictEqual(['/redirect'])
  })

  it('follows a redirect whose Location is raw UTF-8 to the same URL fetch would', async () => {
    vi.mocked(addressGuard.isPublicHost).mockResolvedValue(true)

    await makeWebFetch({ mode: 'markdown', allowPrivateAddresses: false }).invoke({
      url: `http://127.0.0.1:${port}/utf8-redirect`,
    })

    expect(requests).toStrictEqual(['/utf8-redirect', '/caf%C3%A9'])
  })

  it.each([{}, { allowPrivateAddresses: true }])(
    'fetches a loopback URL through a redirect with %o',
    async (options) => {
      const result = await makeWebFetch({ mode: 'markdown', ...options }).invoke({
        url: `http://127.0.0.1:${port}/redirect`,
      })

      expect(result).toBe('secret')
      expect(requests).toStrictEqual(['/redirect', '/secret'])
      expect(addressGuard.isPublicHost).not.toHaveBeenCalled()
    }
  )
})
