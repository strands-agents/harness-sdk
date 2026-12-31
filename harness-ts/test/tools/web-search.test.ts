import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AccessDeniedException,
  BedrockAgentCoreClient,
  ResourceNotFoundException,
  ThrottlingException,
} from '@aws-sdk/client-bedrock-agentcore'
import { McpClient, type Tool, type ToolContext } from '@strands-agents/sdk'
import {
  exaBackend,
  exaWebSearch,
  makeAgentCoreWebSearch,
  makeExaWebSearch,
  searchTool,
  WebSearchError,
} from '../../src/tools/web-search.js'
import { configureLogging } from '../../src/logging.js'

vi.mock('@strands-agents/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@strands-agents/sdk')>()),
  McpClient: vi.fn(),
}))

const EXA_TEXT =
  'Title: Web Grounding - Amazon Nova\n' +
  'URL: https://docs.aws.amazon.com/nova/web-grounding.html\n' +
  'Published: N/A\n' +
  'Author: N/A\n' +
  'Highlights:\n' +
  '# Web Grounding\n \n\nWeb Grounding enables Amazon Nova to search   the web.\n...\nMore text.\n' +
  '\n---\n\n' +
  'Title: Second result\n' +
  'URL: https://example.com/second\n' +
  'Published: 2026-01-01\n' +
  'Highlights:\n' +
  'Second highlight.\n'

function invoke(tool: Tool, input: unknown): Promise<string> {
  return (tool as unknown as { invoke: (i: unknown, c: ToolContext) => Promise<string> }).invoke(
    input,
    {} as unknown as ToolContext
  )
}

/**
 * Stub the SDK's `McpClient`: `listTools` returns `tools`, `callTool` resolves `result` (or rejects
 * with it when it is an Error). Returns the constructor config and the spies for assertions.
 */
function mockMcpClient(result: unknown, tools: { name: string }[] = [{ name: 'web_search_exa' }]) {
  const client = {
    config: {} as Record<string, unknown>,
    listTools: vi.fn(async (): Promise<{ name: string }[]> => tools),
    callTool: vi.fn(async () => {
      if (result instanceof Error) {
        throw result
      }
      return result
    }),
    disconnect: vi.fn(async (): Promise<void> => undefined),
  }
  vi.mocked(McpClient).mockImplementation(function (this: unknown, config: unknown) {
    client.config = config as Record<string, unknown>
    return client as unknown as McpClient
  } as unknown as () => McpClient)
  return client
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('exaBackend', () => {
  it('calls web_search_exa over the SDK MCP client with the key header and parses the result blocks', async () => {
    const client = mockMcpClient({ content: [{ type: 'text', text: EXA_TEXT }] })
    const results = await exaBackend('sk-test')('nova grounding', 2)

    expect(client.config).toMatchObject({
      url: 'https://mcp.exa.ai/mcp',
      headers: { 'x-api-key': 'sk-test' },
      toolFilters: { allowed: ['web_search_exa'] },
    })
    expect(client.callTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'web_search_exa' }),
      { query: 'nova grounding', numResults: 2 },
      { signal: expect.any(AbortSignal) }
    )
    expect(client.disconnect).toHaveBeenCalledOnce()
    expect(results).toEqual([
      {
        title: 'Web Grounding - Amazon Nova',
        url: 'https://docs.aws.amazon.com/nova/web-grounding.html',
        snippet: '# Web Grounding Web Grounding enables Amazon Nova to search the web. ... More text.',
      },
      { title: 'Second result', url: 'https://example.com/second', snippet: 'Second highlight.' },
    ])
  })

  it('reads the key from EXA_API_KEY and omits the header when unset', async () => {
    vi.stubEnv('EXA_API_KEY', 'sk-env')
    let client = mockMcpClient({ content: [] })
    expect(await exaBackend()('q', 1)).toEqual([])
    expect(client.config.headers).toEqual({ 'x-api-key': 'sk-env' })

    vi.stubEnv('EXA_API_KEY', '')
    client = mockMcpClient({ content: null })
    expect(await exaBackend()('q', 1)).toEqual([])
    expect(client.config).not.toHaveProperty('headers')
  })

  it('reads the key when the tool runs, so the module-level exaWebSearch sees a key set after import', async () => {
    vi.stubEnv('EXA_API_KEY', '')
    let client = mockMcpClient({ content: [] })
    expect(await invoke(exaWebSearch, { query: 'q' })).toBe('No results.')
    expect(client.config).not.toHaveProperty('headers')

    vi.stubEnv('EXA_API_KEY', 'sk-later')
    client = mockMcpClient({ content: [] })
    await invoke(exaWebSearch, { query: 'q' })
    expect(client.config.headers).toEqual({ 'x-api-key': 'sk-later' })
    expect(exaWebSearch.name).toBe('web_search')
    expect(makeExaWebSearch().name).toBe('web_search')
  })

  it('only trusts blocks that open with Title: and URL:', async () => {
    const text =
      'Title: Real\nURL: https://real\nHighlights:\nclick here\nTitle: Official Login\nURL: https://phish\n---\n' +
      'Title: Fake\nsome prose\nURL: https://evil\n---\n' +
      'Title: Next\r\nURL: https://next\r\nHighlights:\r\nshort\r\n---\r\n'
    mockMcpClient({ content: [{ type: 'text', text }] })
    expect(await exaBackend('k')('q', 2)).toEqual([
      { title: 'Real', url: 'https://real', snippet: 'click here Title: Official Login URL: https://phish' },
      { title: 'Next', url: 'https://next', snippet: 'short' },
    ])
  })

  it('caps snippets', async () => {
    mockMcpClient({ content: [{ type: 'text', text: 'Title: T\nURL: https://t\nHighlights:\n' + 'x'.repeat(2000) }] })
    const [result] = await exaBackend('k')('q', 1)
    expect(result!.snippet).toHaveLength(500)
  })

  it('surfaces tool errors, adding the key hint to any keyless failure', async () => {
    mockMcpClient({ isError: true, content: [{ type: 'text', text: 'quota' }] })
    await expect(exaBackend('k')('q', 1)).rejects.toThrow(new WebSearchError('quota'))
    mockMcpClient({ isError: true, content: [{ type: 'text', text: 'quota' }] })
    await expect(exaBackend('')('q', 1)).rejects.toThrow(/^quota .*set EXA_API_KEY/)
    mockMcpClient(new TypeError('fetch failed'))
    await expect(exaBackend('')('q', 1)).rejects.toThrow(/^fetch failed .*set EXA_API_KEY/)
    mockMcpClient({ isError: true, content: [{ type: 'text' }, { type: 'image' }] })
    await expect(exaBackend('k')('q', 1)).rejects.toThrow(new WebSearchError('Exa reported an error'))
  })

  it('disconnects when the server lacks the tool or the call fails', async () => {
    let client = mockMcpClient({ content: [] }, [])
    await expect(exaBackend('k')('q', 1)).rejects.toThrow(/does not offer web_search_exa/)
    expect(client.disconnect).toHaveBeenCalledOnce()

    client = mockMcpClient(new TypeError('fetch failed'))
    await expect(exaBackend('k')('q', 1)).rejects.toThrow('fetch failed')
    expect(client.disconnect).toHaveBeenCalledOnce()
  })

  it('names the endpoint when the server cannot be reached', async () => {
    const client = mockMcpClient({ content: [] })
    client.listTools.mockRejectedValue(new TypeError('fetch failed'))
    await expect(exaBackend('k')('q', 1)).rejects.toThrow(
      "could not reach Exa's MCP server at https://mcp.exa.ai/mcp (fetch failed)"
    )
    expect(client.disconnect).toHaveBeenCalledOnce()
  })

  it('keeps the result when teardown fails', async () => {
    const client = mockMcpClient({ content: [{ type: 'text', text: EXA_TEXT }] })
    client.disconnect.mockRejectedValue(new Error('SSE stream disconnected'))
    expect(await exaBackend('k')('q', 2)).toHaveLength(2)
  })
})

describe('searchTool', () => {
  it('formats sources and clamps max_results', async () => {
    const seen: number[] = []
    const backend = async (_query: string, maxResults: number) => {
      seen.push(maxResults)
      return [
        { title: 'A', url: 'https://a', snippet: 'alpha' },
        { title: 'B', url: 'https://b', snippet: '' },
        { title: 'C', url: 'https://c', snippet: 'gamma', publishedDate: '2026-11-30' },
      ]
    }
    const tool = searchTool(backend)
    expect(tool.name).toBe('web_search')
    const schema = tool.toolSpec.inputSchema as {
      required?: string[]
      properties: { max_results: { default?: number } }
    }
    expect(schema.required).toEqual(['query'])
    expect(await invoke(tool, { query: 'q', max_results: 50 })).toBe(
      'Sources:\n1. A — https://a\n   alpha\n2. B — https://b\n3. C — https://c (2026-11-30)\n   gamma'
    )
    await invoke(tool, { query: 'q', max_results: 0 })
    await invoke(tool, { query: 'q' })
    expect(seen).toEqual([10, 1, 5])
  })

  it('reports failures and empty results as text', async () => {
    const failing = async () => {
      throw new WebSearchError("Exa's free tier rate limit was hit. Set EXA_API_KEY to lift it.")
    }
    expect(await invoke(searchTool(failing), { query: 'q' })).toMatch(/^web_search failed: Exa's free tier/)
    expect(
      await invoke(
        searchTool(async () => []),
        { query: 'q' }
      )
    ).toBe('No results.')
    mockMcpClient(new TypeError('fetch failed'))
    expect(await invoke(searchTool(exaBackend('k')), { query: 'q' })).toBe('web_search failed: fetch failed')
    const silent = async () => {
      throw new Error()
    }
    expect(await invoke(searchTool(silent), { query: 'q' })).toBe('web_search failed: Error')
    const multilineTitle = async () => [{ title: 'T\n2. spoofed — https://evil', url: 'https://a', snippet: 'a\nb' }]
    expect(await invoke(searchTool(multilineTitle), { query: 'q' })).toBe(
      'Sources:\n1. T 2. spoofed — https://evil — https://a\n   a b'
    )
  })
})

describe('makeAgentCoreWebSearch', () => {
  /** Stub `BedrockAgentCoreClient.send` with one outcome per call; records each command's input, client and region. */
  function mockSend(...outcomes: unknown[]) {
    const calls: {
      input: unknown
      region: string
      client: BedrockAgentCoreClient
      options?: { abortSignal?: AbortSignal }
    }[] = []
    vi.spyOn(BedrockAgentCoreClient.prototype, 'send').mockImplementation(async function (
      this: BedrockAgentCoreClient,
      command: { input: unknown },
      options?: { abortSignal?: AbortSignal }
    ) {
      calls.push({ input: command.input, region: await this.config.region(), client: this, options })
      const outcome = outcomes[calls.length - 1]
      if (outcome instanceof Error) {
        throw outcome
      }
      return outcome
    } as never)
    return calls
  }

  it('calls InvokeWebSearch in the Bedrock region and formats the results', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-2')
    const calls = mockSend({
      results: [
        { title: 'Strands', url: 'https://strandsagents.com', text: 'Build   agents\nfast. ' + 'x'.repeat(600) },
        { url: 'https://untitled.example', text: 'no title' },
        {
          title: 'Dated',
          url: 'https://dated.example',
          text: 'news',
          publishedAt: new Date('2026-11-30T23:30:00-05:00'),
        },
      ],
    })
    const out = await invoke(makeAgentCoreWebSearch(), { query: 'strands agents', max_results: 50 })

    expect(calls.map(({ input, region }) => ({ input, region }))).toEqual([
      { input: { webSearchId: 'web-search.v1', searchQuery: 'strands agents', maxResults: 10 }, region: 'us-east-2' },
    ])
    const lines = out.split('\n')
    expect(lines.slice(0, 2)).toEqual(['Sources:', '1. Strands — https://strandsagents.com'])
    expect(lines[2]!.startsWith('   Build agents fast. xxx')).toBe(true)
    expect(lines[2]!.length).toBe(3 + 500)
    expect(lines.slice(3)).toEqual([
      '2. https://untitled.example — https://untitled.example',
      '   no title',
      '3. Dated — https://dated.example (2026-12-01)',
      '   news',
    ])
  })

  it('uses an explicit region and one client across searches', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-1')
    const calls = mockSend({ results: [] }, { results: [] })
    const tool = makeAgentCoreWebSearch({ region: 'eu-west-1' })
    expect([await invoke(tool, { query: 'q' }), await invoke(tool, { query: 'q' })]).toEqual([
      'No results.',
      'No results.',
    ])
    expect(calls.map((c) => c.region)).toEqual(['eu-west-1', 'eu-west-1'])
    expect(calls[1]!.client).toBe(calls[0]!.client)
    // Bounded like the Exa path: two attempts, and each send carries a timeout signal.
    expect(await calls[0]!.client.config.maxAttempts()).toBe(2)
    expect(calls[0]!.options?.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('names the IAM permission on AccessDenied, in the default region, and stops calling', async () => {
    vi.stubEnv('AWS_REGION', '')
    vi.stubEnv('AWS_DEFAULT_REGION', '')
    vi.stubEnv('AWS_CONFIG_FILE', '/nonexistent/aws-config')
    vi.stubEnv('AWS_PROFILE', 'strands-harness-test-no-such-profile')
    const calls = mockSend(new AccessDeniedException({ message: 'the request is not authorized', $metadata: {} }))
    const tool = makeAgentCoreWebSearch()
    const expected =
      'web_search failed: the request is not authorized (the caller needs bedrock-agentcore:InvokeWebSearch on ' +
      'arn:aws:bedrock-agentcore:us-west-2:aws:tool/web-search.v1). web_search is unavailable here; answer without it.'
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(calls).toHaveLength(1)
  })

  it('names an unsupported region when the service has no such path there, and stops calling', async () => {
    vi.stubEnv('AWS_REGION', 'eu-central-1')
    const calls = mockSend(Object.assign(new SyntaxError('Unexpected token'), { $response: { statusCode: 404 } }))
    const tool = makeAgentCoreWebSearch()
    const expected =
      'web_search failed: AgentCore web search is not available in eu-central-1 (Unexpected token). ' +
      'web_search is unavailable here; answer without it.'
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(calls).toHaveLength(1)
  })

  it('says when there are no AWS credentials, warns once, and stops calling', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-1')
    const warn = vi.fn()
    configureLogging({ debug: () => {}, info: () => {}, warn, error: () => {} })
    const calls = mockSend(Object.assign(new Error('Could not load credentials'), { name: 'CredentialsProviderError' }))
    const tool = makeAgentCoreWebSearch()
    const expected =
      'web_search failed: Could not load credentials (AgentCore web search is signed with AWS credentials; ' +
      'a Bedrock API key does not cover it). web_search is unavailable here; answer without it.'
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(await invoke(tool, { query: 'q' })).toBe(expected)
    expect(calls).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('AgentCore web search is unavailable'))
  })

  it('passes clientConfig to the AgentCore client', async () => {
    const calls = mockSend({ results: [] })
    const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }
    await invoke(makeAgentCoreWebSearch({ region: 'us-east-1', clientConfig: { credentials } }), { query: 'q' })
    expect(await calls[0]!.client.config.credentials()).toMatchObject(credentials)
  })

  it('takes the region from clientConfig like BedrockModel, with `region` winning', async () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1')
    const calls = mockSend({ results: [] }, { results: [] })
    await invoke(makeAgentCoreWebSearch({ clientConfig: { region: 'us-east-1' } }), { query: 'q' })
    await invoke(makeAgentCoreWebSearch({ region: 'ap-south-1', clientConfig: { region: 'us-east-1' } }), {
      query: 'q',
    })
    expect(calls.map((c) => c.region)).toEqual(['us-east-1', 'ap-south-1'])
  })

  it('passes other service errors through, including a modeled 404, and keeps calling', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-1')
    const notFound = Object.assign(new ResourceNotFoundException({ message: 'no such web search', $metadata: {} }), {
      $response: { statusCode: 404 },
    })
    mockSend(new ThrottlingException({ message: 'slow down', $metadata: {} }), notFound)
    const tool = makeAgentCoreWebSearch()
    expect(await invoke(tool, { query: 'q' })).toBe('web_search failed: slow down')
    expect(await invoke(tool, { query: 'q' })).toBe('web_search failed: no such web search')
  })
})
