import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, URL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'

import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const RUNNER = fileURLToPath(new URL('../../../../src/dev/evals/runs/typescript-runner-main.ts', import.meta.url))

const AGENT = `import { createHarness } from '@strands-agents/harness'
import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk'

class Echo extends Model {
  getConfig() {
    return { modelId: 'echo', contextWindowLimit: 10_000 }
  }

  updateConfig(): void {}

  async *stream(messages: Message[]): AsyncIterable<ModelStreamEvent> {
    const latest = messages.at(-1)?.content.find((block) => block.type === 'textBlock')
    const text = latest && 'text' in latest ? \`echo \${latest.text}\` : 'echo'
    console.log('the model writes to stdout')
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
    yield { type: 'modelMetadataEvent', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }
  }
}

console.log('loading the agent')
export const agent = createHarness({ model: new Echo(), instructions: 'Echo the question.', builtinTools: [], skills: false })
`

/** The reply lines of a runner to these requests. Rejects with its stderr when it ends before the last one. */
const runnerReplies = (root: string, requests: readonly object[], runner = RUNNER): Promise<string[]> => {
  const child = spawn(
    process.execPath,
    ['--import', import.meta.resolve('tsx/esm'), runner, join(root, 'agent.ts'), root],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  onTestFinished(() => void child.kill('SIGKILL'))
  return new Promise((resolve, reject) => {
    const lines: string[] = []
    let stderr = ''
    child.stderr.on('data', (data) => (stderr += data))
    child.once('error', reject)
    child.once('close', (code) => {
      if (lines.length === requests.length) resolve(lines)
      else reject(new Error(`The runner gave ${lines.length} replies and ended with code ${code}: ${stderr}`))
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      lines.push(line)
      if (lines.length === requests.length) child.stdin.end()
    })
    // A runner that ended early is told of by its close, not by the write it did not take.
    child.stdin.on('error', () => undefined)
    child.stdin.write(requests.map((request) => `${JSON.stringify(request)}\n`).join(''))
  })
}

describe('TypeScript runner process', () => {
  it('shouldAnswerOverlappingRequestsWithJsonLinesOnlyWhenTheAgentWritesToStdout', async () => {
    const root = await temporaryDirectory()
    await writeFile(join(root, 'agent.ts'), AGENT)

    const lines = await runnerReplies(root, [
      { id: 1, type: 'describe' },
      { id: 2, type: 'run', values: {}, input: 'first' },
      { id: 3, type: 'run', values: { instructions: 'Be brief.' }, input: 'second' },
    ])

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    const byId = new Map(parsed.map((reply) => [reply.id, reply]))
    expect(byId.get(1)).toMatchObject({ instructions: 'Echo the question.', model_is_instance: true })
    expect(byId.get(2)).toMatchObject({ output: 'echo first', usage: { totalTokens: 6 }, cycles: 1 })
    expect(byId.get(3)).toMatchObject({ output: 'echo second' })
  }, 60_000)

  it('shouldFailWithTheErrorOfTheRunnerWhenItEndsBeforeItReplies', async () => {
    const root = await temporaryDirectory()
    const runner = join(root, 'runner.mjs')
    await writeFile(runner, "throw new Error('the runner did not load')\n")

    await expect(runnerReplies(root, [{ id: 1, type: 'describe' }], runner)).rejects.toThrow('the runner did not load')
  }, 60_000)
})
