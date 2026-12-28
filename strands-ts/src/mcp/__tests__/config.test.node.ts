import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import {
  ClientCredentialsProvider,
  StreamableHTTPClientTransport,
  SSEClientTransport,
  Client,
} from '@modelcontextprotocol/client'
import { McpClient } from '../client.js'
import { mcpServerLoader } from '../config.js'

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
}))

vi.mock('node:os', () => ({
  homedir: vi.fn(() => '/home/user'),
}))

vi.mock('node:path', () => ({
  join: (...segments: string[]) => segments.join('/'),
}))

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function (this: Record<string, unknown>) {
    this.close = vi.fn()
  }),
  getDefaultEnvironment: vi.fn(() => ({ PATH: '/usr/bin', HOME: '/home/user' })),
}))

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  StreamableHTTPClientTransport: vi.fn(function () {}),
  SSEClientTransport: vi.fn(function (this: Record<string, unknown>) {
    this.close = vi.fn()
  }),
  Client: vi.fn(function (this: Record<string, unknown>) {
    this.connect = vi.fn()
    this.close = vi.fn()
    this.listTools = vi.fn().mockResolvedValue({ tools: [] })
    this.callTool = vi.fn()
    this.setRequestHandler = vi.fn()
    this.setNotificationHandler = vi.fn()
    this.getServerCapabilities = vi.fn()
    this.getServerVersion = vi.fn()
    this.getInstructions = vi.fn()
  }),
}))

describe('McpClient.loadServers', () => {
  // Register the Node loader after vi.mock hoisting so the resolver closes over the mocked
  // transports. In production index.node.ts does this on import; this test bypasses that entry point.
  beforeAll(async () => {
    const { resolveServerConfigs } = await import('../config.node.js')
    mcpServerLoader.set(resolveServerConfigs)
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['stdio', { command: 'node' }, StdioClientTransport],
    ['sse', { url: 'https://sse.example/sse', transport: 'sse' as const }, SSEClientTransport],
  ])('connects a %s server on a new transport after its last consumer leaves', async (_type, server, Transport) => {
    const [client] = await McpClient.loadServers({ server })
    client!.addConsumer('first')
    await client!.loadTools()
    await client!.removeConsumer('first')
    client!.addConsumer('second')
    await client!.loadTools()

    const [firstSdkClient, secondSdkClient] = vi.mocked(Client).mock.results.map((result) => result.value)
    const firstTransport = firstSdkClient.connect.mock.calls[0]![0]
    const secondTransport = secondSdkClient.connect.mock.calls[0]![0]
    expect(vi.mocked(Transport)).toHaveBeenCalledTimes(2)
    expect(firstTransport.close).toHaveBeenCalledTimes(1)
    expect(secondTransport).not.toBe(firstTransport)
    expect(client!.connectionState).toBe('connected')
  })

  it('skips invalid task settings when that server allows errors and keeps valid servers', async () => {
    const clients = await McpClient.loadServers({
      invalid: { url: 'https://invalid.example/mcp', tasksConfig: { ttl: 0 }, continueOnError: true },
      valid: { url: 'https://valid.example/mcp' },
    })
    expect(clients).toHaveLength(1)
    expect(clients[0]!.continueOnError).toBe(false)
  })

  it('rejects invalid task settings when that server overrides lenient defaults', async () => {
    await expect(
      McpClient.loadServers(
        { invalid: { url: 'https://invalid.example/mcp', tasksConfig: { ttl: 0 }, continueOnError: false } },
        { continueOnError: true }
      )
    ).rejects.toThrow('MCP task request timeout')
  })

  it('lets requestTimeout take precedence over the deprecated ttl alias', async () => {
    const clients = await McpClient.loadServers({
      server: { url: 'https://example.com/mcp', tasksConfig: { ttl: 0, requestTimeout: 100 } },
    })
    expect(clients).toHaveLength(1)
  })

  it('passes startupTimeout from config through to the client options', async () => {
    const { resolveServerConfigs } = await import('../config.node.js')
    const configs = await resolveServerConfigs({
      server: { url: 'https://example.com/mcp', startupTimeout: 5000 },
    })
    expect(configs[0]!.startupTimeout).toBe(5000)
  })

  describe('transport detection', () => {
    it('creates StdioClientTransport when command is present', async () => {
      const clients = await McpClient.loadServers({
        'my-server': { command: 'node', args: ['server.js'] },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(clients).toHaveLength(1)
      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'node',
        args: ['server.js'],
      })
    })

    it('creates McpClient with url when url is present', async () => {
      const clients = await McpClient.loadServers({
        'remote-server': { url: 'https://example.com/mcp' },
      })

      expect(clients).toHaveLength(1)
      expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://example.com/mcp'), {})
      expect(StdioClientTransport).not.toHaveBeenCalled()
      expect(SSEClientTransport).not.toHaveBeenCalled()
    })

    it('creates SSEClientTransport when transport is "sse"', async () => {
      const clients = await McpClient.loadServers({
        'sse-server': { url: 'https://example.com/sse', transport: 'sse' },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(clients).toHaveLength(1)
      expect(SSEClientTransport).toHaveBeenCalledWith(new URL('https://example.com/sse'), undefined)
    })

    it('explicit transport overrides auto-detection', async () => {
      const clients = await McpClient.loadServers({
        server: { url: 'https://example.com/mcp', transport: 'sse' },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(clients).toHaveLength(1)
      expect(SSEClientTransport).toHaveBeenCalled()
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled()
    })

    it('interpolates auth credentials for streamable-http', async () => {
      vi.stubEnv('CLIENT_ID', 'my-id')
      vi.stubEnv('CLIENT_SECRET', 'my-secret')

      const clients = await McpClient.loadServers({
        server: {
          url: 'https://example.com/mcp',
          auth: { clientId: '${CLIENT_ID}', clientSecret: '${CLIENT_SECRET}' },
        },
      })

      expect(clients).toHaveLength(1)
    })

    it('interpolates the auth issuer and passes it to the provider', async () => {
      vi.stubEnv('AUTH_ISSUER', 'https://auth.example.com')

      await McpClient.loadServers({
        server: {
          url: 'https://example.com/mcp',
          auth: { clientId: 'id', clientSecret: 'secret', issuer: '${AUTH_ISSUER}' },
        },
      })

      const { authProvider } = vi.mocked(StreamableHTTPClientTransport).mock.calls[0]![1]!
      expect((authProvider as ClientCredentialsProvider).clientInformation()).toStrictEqual({
        client_id: 'id',
        client_secret: 'secret',
        issuer: 'https://auth.example.com',
      })
    })

    it('treats a null auth issuer as omitted', async () => {
      await McpClient.loadServers({
        server: {
          url: 'https://example.com/mcp',
          auth: { clientId: 'id', clientSecret: 'secret', issuer: null },
        },
      } as never)

      const { authProvider } = vi.mocked(StreamableHTTPClientTransport).mock.calls[0]![1]!
      expect((authProvider as ClientCredentialsProvider).clientInformation().issuer).toBeUndefined()
    })

    it('throws when auth credential references missing env var', async () => {
      vi.unstubAllEnvs()

      await expect(
        McpClient.loadServers({
          server: {
            url: 'https://example.com/mcp',
            auth: { clientId: '${MISSING_ID}', clientSecret: 'literal' },
          },
        })
      ).rejects.toThrow('Environment variable "MISSING_ID" is not set')
    })
  })

  describe('env interpolation', () => {
    it('interpolates ${VAR} in env values', async () => {
      vi.stubEnv('MY_SECRET', 'secret123')

      const clients = await McpClient.loadServers({
        server: { command: 'node', env: { SECRET: '${MY_SECRET}' } },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'node',
        env: { PATH: '/usr/bin', HOME: '/home/user', SECRET: 'secret123' },
      })
    })

    it('interpolates ${VAR} in headers', async () => {
      vi.stubEnv('TOKEN', 'abc')

      const clients = await McpClient.loadServers({
        server: { url: 'https://example.com/sse', transport: 'sse', headers: { Authorization: 'Bearer ${TOKEN}' } },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(SSEClientTransport).toHaveBeenCalledWith(new URL('https://example.com/sse'), {
        requestInit: { headers: { Authorization: 'Bearer abc' } },
      })
    })

    it('interpolates ${VAR} in url', async () => {
      vi.stubEnv('HOST', 'myhost.com')

      const clients = await McpClient.loadServers({
        server: { url: 'https://${HOST}/mcp', transport: 'sse' },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(clients).toHaveLength(1)
      expect(SSEClientTransport).toHaveBeenCalledWith(new URL('https://myhost.com/mcp'), undefined)
    })

    it('throws when env var is not set', async () => {
      vi.unstubAllEnvs()

      await expect(
        McpClient.loadServers({
          server: { command: 'node', env: { VAL: '${NONEXISTENT_VAR}' } },
        })
      ).rejects.toThrow('Environment variable "NONEXISTENT_VAR" is not set')
    })

    it('skips server with missing env var when continueOnError is true', async () => {
      vi.unstubAllEnvs()

      const clients = await McpClient.loadServers({
        broken: { command: 'node', env: { VAL: '${NONEXISTENT_VAR}' }, continueOnError: true },
        working: { command: 'node' },
      })

      expect(clients).toHaveLength(1)
      expect(clients[0]!.clientName).toBe('working')
    })

    it('throws on a non-object entry even when continueOnError is true', async () => {
      // A malformed (non-object) entry is a structural config error, not a per-server
      // resolution failure, so continueOnError does not suppress it.
      await expect(
        McpClient.loadServers({ bad: 'oops' as unknown as Record<string, never> }, { continueOnError: true })
      ).rejects.toThrow('must be an object')
    })

    it('interpolates ${VAR} in cwd', async () => {
      vi.stubEnv('PROJECT_DIR', '/home/user/projects')

      const clients = await McpClient.loadServers({
        server: { command: 'node', cwd: '${PROJECT_DIR}/my-server' },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'node',
        cwd: '/home/user/projects/my-server',
      })
    })

    it('merges env with default environment', async () => {
      const clients = await McpClient.loadServers({
        server: { command: 'node', env: { CUSTOM: 'value' } },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'node',
        env: { PATH: '/usr/bin', HOME: '/home/user', CUSTOM: 'value' },
      })
    })
  })

  describe('file config loading', () => {
    it('reads and parses a JSON file', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          'my-server': { command: 'node', args: ['server.js'] },
        })
      )

      const clients = await McpClient.loadServers('/path/to/config.json')

      expect(readFile).toHaveBeenCalledWith('/path/to/config.json', 'utf-8')
      expect(clients).toHaveLength(1)
    })

    it('extracts mcpServers key when present', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            'server-a': { command: 'node' },
            'server-b': { url: 'https://example.com' },
          },
        })
      )

      const clients = await McpClient.loadServers('/path/to/config.json')
      await Promise.all(clients.map((client) => client.connect()))

      expect(clients).toHaveLength(2)
      // Verify each entry wired to the right transport, not just that two clients were created:
      // server-a (command) builds a stdio transport; server-b (url) takes the http path, not sse.
      expect(StdioClientTransport).toHaveBeenCalledTimes(1)
      expect(StdioClientTransport).toHaveBeenCalledWith({ command: 'node' })
      expect(SSEClientTransport).not.toHaveBeenCalled()
    })

    it('uses whole object when mcpServers key is absent', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          'server-a': { command: 'node' },
        })
      )

      const clients = await McpClient.loadServers('/path/to/config.json')

      expect(clients).toHaveLength(1)
    })

    it('expands ~ to home directory', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          server: { command: 'node' },
        })
      )

      await McpClient.loadServers('~/config/mcp.json')

      expect(readFile).toHaveBeenCalledWith('/home/user/config/mcp.json', 'utf-8')
    })
  })

  describe('defaults and per-server overrides', () => {
    it('per-server continueOnError overrides defaults', async () => {
      const clients = await McpClient.loadServers(
        {
          'strict-server': { command: 'node', continueOnError: false },
          'lenient-server': { command: 'node', continueOnError: true },
        },
        { continueOnError: true }
      )

      expect(clients[0]!.continueOnError).toBe(false)
      expect(clients[1]!.continueOnError).toBe(true)
    })

    it('passes autoReconnect from a server entry over the defaults', async () => {
      const configs = await mcpServerLoader.get()(
        {
          enabled: { command: 'node', autoReconnect: true },
          disabled: { command: 'node', autoReconnect: false },
          inherited: { command: 'node' },
        },
        { autoReconnect: true }
      )

      expect(configs.map((config) => config.autoReconnect)).toEqual([true, false, true])
      expect((await mcpServerLoader.get()({ server: { command: 'node' } }))[0]!.autoReconnect).toBeUndefined()
    })

    it('applies default continueOnError when server does not override', async () => {
      const clients = await McpClient.loadServers({ server: { command: 'node' } }, { continueOnError: true })

      expect(clients[0]!.continueOnError).toBe(true)
    })

    it('compiles config filter strings as regexes and preserves prefix', async () => {
      const [client] = await McpClient.loadServers({
        server: {
          command: 'node',
          prefix: 'configured',
          toolFilters: { allowed: ['search_.*'], rejected: ['^search_delete$'] },
        },
      })
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({
        tools: [
          { name: 'search_docs', inputSchema: {} },
          { name: 'xsearch_docs', inputSchema: {} },
          { name: 'search_delete', inputSchema: {} },
        ],
      })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['configured_search_docs'])
    })

    it('interpolates environment variables in prefix and filter patterns', async () => {
      vi.stubEnv('MCP_PREFIX', 'docs')
      vi.stubEnv('MCP_PATTERN', 'search_.*')
      const [client] = await McpClient.loadServers({
        server: {
          command: 'node',
          prefix: '${MCP_PREFIX}',
          toolFilters: { allowed: ['${env:MCP_PATTERN}'] },
        },
      })
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({
        tools: [
          { name: 'search_docs', inputSchema: {} },
          { name: 'read_docs', inputSchema: {} },
        ],
      })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['docs_search_docs'])
    })

    it('reports and optionally skips missing environment variables in new config fields', async () => {
      vi.unstubAllEnvs()
      await expect(
        McpClient.loadServers({ bad: { command: 'node', prefix: '${NONEXISTENT_PREFIX}' } })
      ).rejects.toThrow('Environment variable "NONEXISTENT_PREFIX" is not set')

      const clients = await McpClient.loadServers({
        bad: {
          command: 'node',
          toolFilters: { allowed: ['${NONEXISTENT_PATTERN}'] },
          continueOnError: true,
        },
        good: { command: 'node' },
      })
      expect(clients.map((client) => client.clientName)).toEqual(['good'])
    })

    it('preserves explicit empty server prefix and filters over defaults', async () => {
      const [client] = await McpClient.loadServers(
        { server: { command: 'node', prefix: '', toolFilters: {} } },
        { prefix: 'default', toolFilters: { allowed: [] } }
      )
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({ tools: [{ name: 'echo', inputSchema: {} }] })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['echo'])
    })

    it('preserves continueOnError while applying filter and prefix defaults', async () => {
      const [client] = await McpClient.loadServers(
        { server: { command: 'node', continueOnError: true } },
        { prefix: 'default', toolFilters: { allowed: ['echo'] } }
      )
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({ tools: [{ name: 'echo', inputSchema: {} }] })

      expect(client!.continueOnError).toBe(true)
      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['default_echo'])
    })

    it('prefixes tools with the server name when prefixWithServerName is set', async () => {
      const [client] = await McpClient.loadServers({ slack: { command: 'node' } }, undefined, {
        prefixWithServerName: true,
      })
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({ tools: [{ name: 'search', inputSchema: {} }] })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['slack_search'])
    })

    it('replaces unsupported tool-name characters in the server name when prefixWithServerName is set', async () => {
      const [client] = await McpClient.loadServers({ 'awslabs.aws-docs mcp/server': { command: 'node' } }, undefined, {
        prefixWithServerName: true,
      })
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({ tools: [{ name: 'search', inputSchema: {} }] })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['awslabs_aws-docs_mcp_server_search'])
    })

    it('prefers the server name over a default prefix when prefixWithServerName is set', async () => {
      const [client] = await McpClient.loadServers(
        { slack: { command: 'node' } },
        { prefix: 'global' },
        { prefixWithServerName: true }
      )
      const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClient.listTools.mockResolvedValue({ tools: [{ name: 'search', inputSchema: {} }] })

      expect((await client!.listTools()).map((tool) => tool.name)).toEqual(['slack_search'])
    })

    it('lets an explicit server prefix win over prefixWithServerName', async () => {
      const clients = await McpClient.loadServers(
        { slack: { command: 'node', prefix: 'chat.v2' }, chorus: { command: 'node', prefix: '' } },
        undefined,
        { prefixWithServerName: true }
      )
      const [slackSdk, chorusSdk] = vi
        .mocked(Client)
        .mock.results.slice(-2)
        .map((result) => result.value)
      slackSdk.listTools.mockResolvedValue({ tools: [{ name: 'search', inputSchema: {} }] })
      chorusSdk.listTools.mockResolvedValue({ tools: [{ name: 'search', inputSchema: {} }] })

      // An explicit prefix is taken as-is: only the server-name-derived prefix is sanitized.
      expect((await clients[0]!.listTools()).map((tool) => tool.name)).toEqual(['chat.v2_search'])
      expect((await clients[1]!.listTools()).map((tool) => tool.name)).toEqual(['search'])
    })

    it('uses server name as applicationName when not in defaults', async () => {
      const clients = await McpClient.loadServers({
        'my-named-server': { command: 'node' },
      })

      expect(clients[0]!.clientName).toBe('my-named-server')
    })

    it('uses defaults applicationName over server name', async () => {
      const clients = await McpClient.loadServers({ server: { command: 'node' } }, { applicationName: 'my-app' })

      expect(clients[0]!.clientName).toBe('my-app')
    })
  })

  describe('error cases', () => {
    it('throws a contextual SyntaxError for an invalid config regex', async () => {
      await expect(
        McpClient.loadServers({ bad: { command: 'node', toolFilters: { allowed: ['([unclosed'] } } })
      ).rejects.toThrow('Server "bad": invalid regex in toolFilters.allowed: "([unclosed"')
    })

    it('skips an invalid config regex when continueOnError is true', async () => {
      const clients = await McpClient.loadServers({
        bad: { command: 'node', toolFilters: { rejected: ['([unclosed'] }, continueOnError: true },
        good: { command: 'node' },
      })

      expect(clients).toHaveLength(1)
      expect(clients[0]!.clientName).toBe('good')
    })

    it('throws when server has neither command nor url', async () => {
      await expect(McpClient.loadServers({ bad: {} })).rejects.toThrow(
        'Server config must include either "command" (stdio) or "url" (http)'
      )
    })

    it('throws when stdio transport specified without command', async () => {
      await expect(McpClient.loadServers({ bad: { transport: 'stdio' } })).rejects.toThrow(
        'Stdio transport requires "command" field'
      )
    })

    it('throws when streamable-http transport specified without url', async () => {
      await expect(McpClient.loadServers({ bad: { transport: 'streamable-http' } })).rejects.toThrow(
        'Streamable HTTP transport requires "url" field'
      )
    })

    it('throws when sse transport specified without url', async () => {
      await expect(McpClient.loadServers({ bad: { transport: 'sse' } })).rejects.toThrow(
        'SSE transport requires "url" field'
      )
    })

    it('throws on invalid file path', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockRejectedValue(new Error('ENOENT: no such file or directory'))

      await expect(McpClient.loadServers('/nonexistent/path.json')).rejects.toThrow('ENOENT')
    })

    it('throws on malformed JSON', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue('not json{{{')

      await expect(McpClient.loadServers('/path/to/bad.json')).rejects.toThrow()
    })

    it('throws when auth is used with sse transport', async () => {
      await expect(
        McpClient.loadServers({
          server: {
            url: 'https://example.com',
            transport: 'sse',
            auth: { clientId: 'id', clientSecret: 'secret' },
          },
        })
      ).rejects.toThrow('SSE transport does not support auth')
    })

    it('throws on invalid config shape', async () => {
      const { readFile } = await import('node:fs/promises')
      vi.mocked(readFile).mockResolvedValue(JSON.stringify([1, 2, 3]))

      await expect(McpClient.loadServers('/path/to/bad.json')).rejects.toThrow('MCP config must be a JSON object')
    })

    it('throws when server has both command and url without explicit transport', async () => {
      await expect(McpClient.loadServers({ bad: { command: 'node', url: 'https://example.com' } })).rejects.toThrow(
        'Server config has both "command" and "url"'
      )
    })
  })

  describe('disabled', () => {
    it('skips disabled servers', async () => {
      const clients = await McpClient.loadServers({
        active: { command: 'node' },
        inactive: { command: 'node', disabled: true },
      })

      expect(clients).toHaveLength(1)
      expect(clients[0]!.clientName).toBe('active')
    })
  })

  describe('env interpolation syntax', () => {
    it('supports ${env:VAR} namespaced syntax', async () => {
      vi.stubEnv('MY_TOKEN', 'token123')

      const clients = await McpClient.loadServers({
        server: { command: 'node', env: { TOKEN: '${env:MY_TOKEN}' } },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: 'node',
        env: { PATH: '/usr/bin', HOME: '/home/user', TOKEN: 'token123' },
      })
    })

    it('interpolates ${VAR} in command and args', async () => {
      vi.stubEnv('MY_CMD', '/usr/local/bin/server')
      vi.stubEnv('MY_ARG', '3000')

      const clients = await McpClient.loadServers({
        server: { command: '${MY_CMD}', args: ['--port=${MY_ARG}'] },
      })
      await Promise.all(clients.map((client) => client.connect()))

      expect(StdioClientTransport).toHaveBeenCalledWith({
        command: '/usr/local/bin/server',
        args: ['--port=3000'],
      })
    })
  })
})
