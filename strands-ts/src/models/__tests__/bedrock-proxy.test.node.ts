import https from 'node:https'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BedrockModel } from '../bedrock.js'

const proxyEnv = { HTTPS_PROXY: 'http://egress-proxy:3128', NO_PROXY: 'localhost' }

function requestHandlerName(model: BedrockModel): string | undefined {
  const client = (model as unknown as { _client: { config: { requestHandler?: object } } })._client
  return client.config.requestHandler?.constructor.name
}

describe('BedrockModel request handler under the Node environment proxy', () => {
  afterEach(() => {
    delete https.globalAgent.options.proxyEnv
    vi.restoreAllMocks()
  })

  it('keeps the default HTTP/2 handler when Node proxy support is off', () => {
    const model = new BedrockModel({ region: 'us-west-2' })

    expect(requestHandlerName(model)).toBe('NodeHttp2Handler')
  })

  describe('when Node proxy support is on', () => {
    beforeEach(() => {
      https.globalAgent.options.proxyEnv = proxyEnv
    })

    it('sends requests over HTTP/1.1 through an agent that uses the environment proxy', () => {
      const agent = vi.spyOn(https, 'Agent')

      const model = new BedrockModel({ region: 'us-west-2' })

      expect(requestHandlerName(model)).toBe('NodeHttpHandler')
      expect(agent).toHaveBeenCalledWith({ keepAlive: true, maxSockets: 50, proxyEnv })
    })

    it('leaves a caller-provided httpsAgent in charge of proxying', () => {
      const agent = vi.spyOn(https, 'Agent')
      const httpsAgent = new https.Agent()
      agent.mockClear()

      const model = new BedrockModel({ region: 'us-west-2', clientConfig: { requestHandler: { httpsAgent } } })

      expect(requestHandlerName(model)).toBe('NodeHttp2Handler')
      expect(agent).not.toHaveBeenCalled()
    })

    it('passes a caller-provided handler instance through untouched', () => {
      const handler = { handle: vi.fn(), updateHttpClientConfig: vi.fn(), httpHandlerConfigs: vi.fn() }

      const model = new BedrockModel({ region: 'us-west-2', clientConfig: { requestHandler: handler } })

      expect(
        (model as unknown as { _client: { config: { requestHandler: unknown } } })._client.config.requestHandler
      ).toBe(handler)
    })
  })
})
