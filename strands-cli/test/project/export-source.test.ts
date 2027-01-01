import { defineHarnessAgentConfig, type HarnessAgentConfig } from '@strands-agents/harness'
import { describe, expect, it } from 'vitest'

import { agentProjectSource } from '../../src/project/source.js'

const store = { kind: 'memory-store' as const, module: './memory/store.ts' }

function source(overrides: Partial<HarnessAgentConfig>, language: 'typescript' | 'python' = 'typescript'): string {
  return agentProjectSource(defineHarnessAgentConfig(overrides), language)
}

describe('agentProjectSource memory', () => {
  it('keeps a custom memory directory alongside loaded memory stores', () => {
    const generated = source({ memory: { dir: './state/memory' }, memoryStores: [store] })
    expect(generated).toContain("memory: extensions['memory'],")
    expect(generated).toMatch(/harnessAgentOptionsFromConfig\(defineHarnessAgentConfig\(\{[\s\S]*memoryStores:/u)
    expect(generated).toMatch(
      /harnessAgentOptionsFromConfig\(defineHarnessAgentConfig\(\{[\s\S]*dir: '\.\/state\/memory'/u
    )
  })
})

describe('agentProjectSource MCP commands', () => {
  it('preserves MCP server names and user dictionaries while translating Python options', () => {
    const generated = source(
      {
        mcpServers: {
          clientId: {
            url: 'https://example.com/mcp',
            continueOnError: true,
            toolFilters: { allowed: ['tool'] },
            env: { clientId: '${CLIENT_ENV}' },
            headers: { toolFilters: '${HEADER_VALUE}' },
            auth: { clientId: '${CLIENT_ID}', clientSecret: '${CLIENT_SECRET}' },
          },
        },
      },
      'python'
    )
    expect(generated).toContain('"clientId": {')
    expect(generated).toContain('"clientId": os.environ["CLIENT_ENV"]')
    expect(generated).toContain('"toolFilters": os.environ["HEADER_VALUE"]')
    expect(generated).toContain('"continue_on_error": True')
    expect(generated).toContain('"tool_filters": {')
    expect(generated).toContain('"client_id": os.environ["CLIENT_ID"]')
    expect(generated).toContain('"client_secret": os.environ["CLIENT_SECRET"]')
  })

  it.each(['python', 'python3', 'python.exe', 'python3.exe'])(
    'uses the exported agent interpreter for an unqualified %s MCP command',
    (command) => {
      const config = defineHarnessAgentConfig({ mcpServers: { local: { command, args: ['-m', 'server'] } } })
      expect(agentProjectSource(config, 'python')).toContain('"command": sys.executable')
      expect(agentProjectSource(config, 'typescript')).toContain(`command: '${command}'`)
    }
  )
})

describe('agentProjectSource portability', () => {
  it('preserves user-defined keys while translating Python background task options', () => {
    const source = agentProjectSource(
      defineHarnessAgentConfig({
        agentConfig: {
          appState: { waitForCompletion: 'user-data', nested: { clientId: 'customer-field' } },
          backgroundTasks: { waitForCompletion: false, maxConcurrency: 2, timeout: 1_500 },
        },
      }),
      'python'
    )
    expect(source).toContain('"waitForCompletion": "user-data"')
    expect(source).toContain('"clientId": "customer-field"')
    expect(source).toContain('"wait_for_completion": False')
    expect(source).toContain('"max_concurrency": 2')
    expect(source).toContain('"timeout": 1500')
  })
})
