import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

import { pythonExecutable } from './python-runtime.js'

const PYTHON_STUB = `import json, sys
seen = []
exec(sys.stdin.buffer.read().decode('utf-8'), {'create_harness': lambda **options: seen.append(options) or options})
print(json.dumps(seen[-1]))`

/** The options that the last createHarness call of an agent file without imports really gets, from a stub of it. */
export const effectiveOptions = async (entrypoint: string): Promise<Record<string, unknown>> => {
  const source = await readFile(entrypoint, 'utf8')
  if (entrypoint.endsWith('.py'))
    return JSON.parse(execFileSync(pythonExecutable, ['-I', '-c', PYTHON_STUB], { input: source, encoding: 'utf8' }))
  let seen: Record<string, unknown> = {}
  new Function('createHarness', source.replaceAll(/export |await /gu, ''))((options: Record<string, unknown>) => {
    seen = options
  })
  return seen
}
