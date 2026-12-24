import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImageBlock } from '@strands-agents/sdk'
import type { Agent, Tool, ToolContext } from '@strands-agents/sdk'
import { edit } from '@strands-agents/sdk/vended-tools/edit'
import { write } from '@strands-agents/sdk/vended-tools/write'

import { createHarness } from '../../src/agent.js'
import type { HarnessAgentOptions } from '../../src/agent.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'strands-tools-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function builtin(agent: Agent, name: string): Tool {
  return agent.tools.find((tool) => tool.name === name) as Tool
}

describe('file tools', () => {
  it('registers the SDK write and edit tools', async () => {
    const agent = await createHarness({ skills: false })
    expect(builtin(agent, 'write')).toBe(write)
    expect(builtin(agent, 'edit')).toBe(edit)
  })

  // https://github.com/strands-agents/harness-sdk/issues/5556
  it.each([
    ['a capable model', {}, true],
    ['Bedrock Grok', { model: 'bedrock/global.xai.grok-4.7' }, false],
    ['media turned off', { builtinTools: { read: { media: false } } }, false],
  ] as [string, HarnessAgentOptions, boolean][])('picks read media for %s', async (_label, options, media) => {
    const agent = await createHarness({ skills: false, ...options })
    const path = join(dir, 'shot.png')
    writeFileSync(path, PNG)
    const out = await builtin(agent, 'read').invoke({ path }, { agent } as unknown as ToolContext)
    expect(out).toEqual(
      media
        ? new ImageBlock({ format: 'png', source: { bytes: PNG } })
        : `[Image file: ${path} (png, 8 bytes). This model cannot view image files, so its contents are not ` +
            'shown. If a shell tool is available, use it when the file has a text-extractable form.]'
    )
  })
})
