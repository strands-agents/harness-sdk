import { describe, expect, it, afterEach, vi } from 'vitest'

import { isExpiredModelCredential, isModelCredentialFailure } from '../../src/model/credential-failure.js'
import { writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttp2Server, type Http2Server } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createHarness } from '@strands-agents/harness'
import { followAwsCredentialFiles } from '../../src/model/aws-config.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

describe('model credential failures', () => {
  it.each([
    'The security token included in the request is expired',
    'An error occurred (ExpiredTokenException) when calling the ConverseStream operation: The security token included in the request is expired',
    'The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login with the corresponding profile.',
    'Error when retrieving token from sso: Token has expired and refresh failed',
  ])('shouldReportExpiredCredentialsWhenTheProviderSays %s', (message) => {
    expect(isModelCredentialFailure(message)).toBe(true)
    expect(isExpiredModelCredential(message)).toBe(true)
  })

  it.each([
    'Could not load credentials from any providers',
    'The security token included in the request is invalid.',
    'Could not resolve authentication method. Expected either apiKey or authToken to be set.',
    'The OPENAI_API_KEY environment variable is missing or empty',
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
  ])('shouldReportMissingCredentialsAsNotExpiredWhenTheProviderSays %s', (message) => {
    expect(isModelCredentialFailure(message)).toBe(true)
    expect(isExpiredModelCredential(message)).toBe(false)
  })

  it.each(['Signature expired: 20261117T000000Z is now earlier than 20261117T000500Z', 'socket hang up'])(
    'shouldReportNoCredentialFailureWhenTheProviderSays %s',
    (message) => {
      expect(isModelCredentialFailure(message)).toBe(false)
      expect(isExpiredModelCredential(message)).toBe(false)
    }
  )
})

describe('AWS credential files', () => {
  const servers: (Server | Http2Server)[] = []

  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
    vi.unstubAllEnvs()
  })

  describe('AWS credential files', () => {
    it.each<[string, string, (listener: never) => Server | Http2Server]>([
      ['Claude', 'bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0', createServer],
      ['Converse', 'bedrock/us.amazon.nova-lite-v1:0', createHttp2Server],
    ])('signs the next %s request with the keys that the file holds by then', async (_, model, create) => {
      const keys: (string | undefined)[] = []
      const reject = (
        request: Pick<IncomingMessage, 'headers'>,
        response: Pick<ServerResponse, 'writeHead' | 'end'>
      ) => {
        keys.push(/Credential=([^/]+)/.exec(request.headers.authorization ?? '')?.[1])
        response.writeHead(403, { 'x-amzn-errortype': 'ExpiredTokenException' })
        response.end('{"message":"The security token included in the request is expired"}')
      }
      const server = create(reject as never)
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const credentials = join(await temporaryDirectory(), 'credentials')
      const renew = (key: string): Promise<void> =>
        writeFile(credentials, `[work]\naws_access_key_id=${key}\naws_secret_access_key=made-up\n`)
      for (const key of [
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
        'AWS_BEARER_TOKEN_BEDROCK',
      ]) {
        vi.stubEnv(key, undefined)
      }
      vi.stubEnv('AWS_PROFILE', 'work')
      vi.stubEnv('AWS_REGION', 'us-west-2')
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentials)
      vi.stubEnv('AWS_CONFIG_FILE', credentials)
      vi.stubEnv('AWS_ENDPOINT_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      await renew('old')
      followAwsCredentialFiles()
      const agent = await createHarness({ model, session: false, memory: false, builtinTools: [], printer: false })

      await expect(agent.invoke('hello')).rejects.toThrow('expired')
      await renew('new')
      // Keys from a file are used for 100 ms.
      await new Promise((resolve) => setTimeout(resolve, 150))
      await expect(agent.invoke('hello')).rejects.toThrow('expired')

      expect([...new Set(keys)]).toEqual(['old', 'new'])
    })
  })
})
