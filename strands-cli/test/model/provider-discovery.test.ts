import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STSClient } from '@aws-sdk/client-sts'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BedrockClient } from '@aws-sdk/client-bedrock'
import { applyProviderEnvironmentValues, CliConfigStore } from '../../src/config/store.js'
import { discoverAwsCredentials, discoverLiteLlm, discoverProviderModels } from '../../src/model/discovery.js'
import { liteLlmBaseUrl } from '../../src/model/environment.js'
import { liteLlmSetupFields, providerAssessment } from '../../src/ui/setup/providers.js'

afterEach(() => {
  applyProviderEnvironmentValues({})
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('AWS credential refresh', () => {
  it('uses us-east-1 for credential checks and Bedrock discovery when no region is configured', async () => {
    vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (this: STSClient) {
      expect(await this.config.region()).toBe('us-east-1')
      return {}
    })
    vi.spyOn(BedrockClient.prototype, 'send').mockImplementation(async function (this: BedrockClient) {
      expect(await this.config.region()).toBe('us-east-1')
      return { modelSummaries: [], inferenceProfileSummaries: [] }
    })

    await expect(discoverAwsCredentials({})).resolves.toBe('valid')
    await expect(discoverProviderModels('bedrock', {})).resolves.toMatchObject({
      models: [],
      available: true,
    })
  })

  it('rereads changed profile credentials and updates the shared cache used by later clients', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-aws-refresh-'))
    const clients: STSClient[] = []
    try {
      vi.stubEnv('AWS_CONFIG_FILE', join(directory, 'config'))
      vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(directory, 'credentials'))
      vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
      vi.stubEnv('AWS_ACCESS_KEY_ID', undefined)
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined)
      vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', undefined)
      await writeFile(join(directory, 'config'), '')
      const credentials = (id: string): string =>
        `[review]\naws_access_key_id=${id}\naws_secret_access_key=fake-secret\n`
      await writeFile(join(directory, 'credentials'), credentials('OLD_FAKE_ID'))
      const initial = new STSClient({ region: 'us-east-1', profile: 'review' })
      clients.push(initial)
      expect((await initial.config.credentials()).accessKeyId).toBe('OLD_FAKE_ID')
      await writeFile(join(directory, 'credentials'), credentials('NEW_FAKE_ID'))
      expect((await initial.config.credentials({ forceRefresh: true })).accessKeyId).toBe('OLD_FAKE_ID')

      const seen: string[] = []
      vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (this: STSClient) {
        seen.push((await this.config.credentials()).accessKeyId)
        return {}
      })
      const environment = CliConfigStore.memory().providerEnvironment()
      environment.AWS_PROFILE = { value: 'review', source: 'process' }
      expect(await discoverAwsCredentials(environment)).toBe('valid')
      expect(seen).toEqual(['NEW_FAKE_ID'])
      const subsequent = new STSClient({ region: 'us-east-1', profile: 'review' })
      clients.push(subsequent)
      expect((await subsequent.config.credentials()).accessKeyId).toBe('NEW_FAKE_ID')
    } finally {
      for (const client of clients) client.destroy()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('uses selected profile credentials for both catalogs while a process token remains set', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-aws-files-'))
    try {
      for (const key of [
        'AWS_CONFIG_FILE',
        'AWS_SHARED_CREDENTIALS_FILE',
        'AWS_PROFILE',
        'AWS_REGION',
        'AWS_DEFAULT_REGION',
        'AWS_BEARER_TOKEN_BEDROCK',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
      ]) {
        vi.stubEnv(key, undefined)
      }
      vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
      vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'fixture-token')
      const envFile = join(directory, 'provider.env')
      const configFile = join(directory, 'config')
      const credentialsFile = join(directory, 'credentials')
      await writeFile(configFile, '[profile review]\nregion=eu-west-1\n')
      await writeFile(
        credentialsFile,
        '[review]\naws_access_key_id=SELECTED_FAKE_ID\naws_secret_access_key=fake-secret\n'
      )
      await writeFile(
        envFile,
        `AWS_CONFIG_FILE=${configFile}\nAWS_SHARED_CREDENTIALS_FILE=${credentialsFile}\nAWS_PROFILE=review`
      )
      const config = CliConfigStore.memory({}, {}, { providerEnvironment: { AWS_PROFILE: 'review' } })
      config.useEnvironmentFiles([envFile])
      const environment = config.providerEnvironment()
      const identities: string[] = []
      vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (this: STSClient) {
        identities.push((await this.config.credentials()).accessKeyId)
        return {}
      })
      const send = BedrockClient.prototype.send
      const authorizations: string[] = []
      vi.spyOn(BedrockClient.prototype, 'send').mockImplementation(async function (this: BedrockClient, command) {
        identities.push((await this.config.credentials()).accessKeyId)
        expect(await this.config.region()).toBe('eu-west-1')
        this.config.requestHandler = {
          handle: async (request) => {
            authorizations.push(request.headers.authorization!)
            return {
              response: {
                statusCode: 200,
                headers: { 'content-type': 'application/json' },
                body: Buffer.from('{"modelSummaries":[],"inferenceProfileSummaries":[]}'),
              },
            }
          },
        }
        return send.bind(this)(command)
      })
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [] })))
      expect(await discoverAwsCredentials(environment)).toBe('valid')
      expect((await discoverProviderModels('bedrock', environment)).available).toBe(true)
      expect((await discoverProviderModels('bedrock-mantle', environment)).available).toBe(true)
      expect(identities.length).toBeGreaterThan(1)
      expect(identities.every((identity) => identity === 'SELECTED_FAKE_ID')).toBe(true)
      expect(authorizations).toHaveLength(2)
      expect(authorizations.every((value) => value.startsWith('AWS4-HMAC-SHA256 Credential=SELECTED_FAKE_ID/'))).toBe(
        true
      )
      expect(fetch.mock.calls[0]?.[0]).toBe('https://bedrock-mantle.eu-west-1.api.aws/v1/models')
      expect(process.env.AWS_CONFIG_FILE).toBeUndefined()
      expect(process.env.AWS_SHARED_CREDENTIALS_FILE).toBeUndefined()
      expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe('fixture-token')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('LiteLLM proxy discovery', () => {
  it('detects models from the default local proxy without configuration', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] })))

    await expect(discoverLiteLlm({})).resolves.toEqual({
      reachable: true,
      authenticationRequired: false,
      models: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }],
      status: 200,
    })
    expect(fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1:4000/v1/models')
  })

  it.each([401, 403])('requests a key when the proxy returns %s', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response(null, { status }))

    await expect(discoverLiteLlm({})).resolves.toEqual({
      reachable: true,
      authenticationRequired: true,
      models: [],
      status,
    })
  })

  it('uses configured remote proxy credentials when provided', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new globalThis.Response(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet', name: 'Sonnet' }] }))
      )

    await discoverLiteLlm({
      LITELLM_BASE_URL: { value: 'https://proxy.example/v1/', source: 'process' },
      LITELLM_API_KEY: { value: 'proxy-key', source: 'process' },
    })

    expect(fetch.mock.calls[0]?.[0]).toBe('https://proxy.example/v1/models')
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: 'Bearer proxy-key' },
    })
  })

  it('asks the default local address for models without LITELLM_API_KEY', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] })))

    await discoverLiteLlm({ LITELLM_API_KEY: { value: 'fake-litellm-key-0001', source: 'process' } })

    expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models', {
      headers: {},
      signal: expect.any(AbortSignal),
    })
  })

  it.each([401, 403])(
    'still requests setup when the default local address answers %s to a keyless request',
    async (status) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response(null, { status }))

      await expect(
        discoverLiteLlm({ LITELLM_API_KEY: { value: 'fake-litellm-key-0001', source: 'process' } })
      ).resolves.toEqual({ reachable: true, authenticationRequired: true, models: [], status })
      expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models', {
        headers: {},
        signal: expect.any(AbortSignal),
      })
    }
  )

  it.each(['process', 'config', '.env'] as const)(
    'sends LITELLM_API_KEY to a LITELLM_BASE_URL set in %s',
    async (source) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] })))

      await discoverLiteLlm({
        LITELLM_BASE_URL: { value: 'http://127.0.0.1:4000', source },
        LITELLM_API_KEY: { value: 'fake-litellm-key-0001', source: 'process' },
      })

      expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models', {
        headers: { authorization: 'Bearer fake-litellm-key-0001' },
        signal: expect.any(AbortSignal),
      })
    }
  )

  it('lists models from the default local address without LITELLM_API_KEY', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] })))

    await expect(
      discoverProviderModels('litellm', { LITELLM_API_KEY: { value: 'fake-litellm-key-0001', source: 'process' } })
    ).resolves.toEqual({ models: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }], available: true })
    expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models', {
      headers: {},
      signal: expect.any(AbortSignal),
    })
  })

  it('lists models from a LITELLM_BASE_URL with LITELLM_API_KEY', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'GPT-4o' }] })))

    await discoverProviderModels('litellm', {
      LITELLM_BASE_URL: { value: 'https://proxy.example', source: 'config' },
      LITELLM_API_KEY: { value: 'fake-litellm-key-0001', source: 'process' },
    })

    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://proxy.example/v1/models', {
      headers: { authorization: 'Bearer fake-litellm-key-0001' },
      signal: expect.any(AbortSignal),
    })
  })

  it.each(['', '" "'])('treats a LITELLM_BASE_URL=%s line in a selected env file as no address', async (blank) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-litellm-'))
    try {
      vi.stubEnv('LITELLM_BASE_URL', undefined)
      vi.stubEnv('LITELLM_API_KEY', undefined)
      await writeFile(
        join(directory, 'proxy.env'),
        `LITELLM_BASE_URL=${blank}\nLITELLM_API_KEY=fake-litellm-key-0001\n`
      )
      const config = CliConfigStore.memory()
      config.useEnvironmentFiles([join(directory, 'proxy.env')])
      const environment = config.providerEnvironment()
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response(null, { status: 401 }))

      expect(liteLlmBaseUrl(environment)).toBeUndefined()
      const discovery = await discoverLiteLlm(environment)
      expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models', {
        headers: {},
        signal: expect.any(AbortSignal),
      })
      expect(
        providerAssessment('litellm', environment, { profiles: [], regions: [] }, undefined, discovery)
      ).toMatchObject({ warning: 'Confirm the proxy address below to use LITELLM_API_KEY with it.' })
      expect(liteLlmSetupFields(environment, discovery).map((field) => field.key)).toEqual([
        'LITELLM_API_KEY',
        'LITELLM_BASE_URL',
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reports an unavailable proxy without treating the URL as missing configuration', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connection refused'))

    await expect(discoverLiteLlm({})).resolves.toEqual({
      reachable: false,
      authenticationRequired: false,
      models: [],
    })
  })
})

describe('provider model discovery errors', () => {
  it('retains the HTTP failure reason without exposing credential values', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response('', { status: 401 }))

    await expect(
      discoverProviderModels('openai', {
        OPENAI_API_KEY: { value: 'secret-test-key', source: 'session' },
      })
    ).resolves.toEqual({
      models: [],
      available: false,
      error: 'API key was rejected (HTTP 401)',
      credentialRejected: true,
    })
  })
})
