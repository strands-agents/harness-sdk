/**
 * Sandbox-routed edit tool.
 *
 * Replaces an exact, unique string in a text file through a
 * [Sandbox](../../sandbox/base.ts): either one bound at creation (as the
 * built-in Docker/SSH sandboxes do when vending tools) or the agent's
 * configured sandbox read from `context.agent.sandbox` at call time.
 */

import { tool } from '../../tools/tool-factory.js'
import { z } from 'zod'
import { Sandbox } from '../../sandbox/base.js'
import { validateAbsolutePath } from '../paths.js'

/**
 * Default model-facing description of the edit tool.
 */
export const DEFAULT_EDIT_DESCRIPTION =
  'Replace an exact string in a text file. `old_str` must appear in the file exactly once. Files must use absolute paths.'

// The model writes LF and cannot see a file's CRLF, so any line break matches either.
const LINE_BREAK = /\r?\n/g

/**
 * Return the ending of the line containing `index`, or of the last line break before it.
 */
function lineEndingAt(content: string, index: number): string {
  let newline = content.indexOf('\n', index)
  if (newline === -1) newline = content.lastIndexOf('\n')
  return newline > 0 && content[newline - 1] === '\r' ? '\r\n' : '\n'
}

/**
 * Return the `[start, end)` spans where `oldStr` appears in `content`, left to right and without
 * overlap, with each line break in `oldStr` matching LF or CRLF. Walks the lines with `startsWith`
 * instead of building a `RegExp`, which V8 rejects for a long `oldStr`.
 */
function findMatches(content: string, oldStr: string): Array<[number, number]> {
  const [first = '', ...rest] = oldStr.split(LINE_BREAK)
  const matches: Array<[number, number]> = []
  let start = content.indexOf(first)
  while (start !== -1) {
    let end = start + first.length
    for (const line of rest) {
      const next = content.startsWith('\r\n', end) ? end + 2 : content[end] === '\n' ? end + 1 : -1
      end = next !== -1 && content.startsWith(line, next) ? next + line.length : -1
      if (end === -1) break
    }
    if (end !== -1) matches.push([start, end])
    // An empty first line (old_str starts with a line break) is found at every index, even past the end.
    start = start < content.length ? content.indexOf(first, end !== -1 ? end : start + 1) : -1
  }
  return matches
}

const editInputSchema = z.object({
  path: z.string().describe('Absolute path to the file.'),
  old_str: z.string().describe('Exact text to find. Must be unique within the file.'),
  new_str: z.string().describe('Replacement text.'),
})

/**
 * Options for {@link makeEdit}.
 */
export interface MakeEditOptions {
  /** Tool name. Defaults to `'edit'`. */
  name?: string
  /** Description shown to the model. Defaults to {@link DEFAULT_EDIT_DESCRIPTION}. */
  description?: string
}

/**
 * Create a sandbox-routed edit tool that reads the sandbox from `context.agent.sandbox` at call time.
 *
 * @param options - Tool name and description overrides.
 * @returns A tool that replaces an exact, unique `old_str` with `new_str` through the sandbox.
 */
export function makeEdit(options?: MakeEditOptions): ReturnType<typeof tool>
/**
 * Create an edit tool bound to a sandbox at creation time. Used by sandbox implementations in
 * `getTools()` and by users who want a customized edit tool.
 *
 * @param sandbox - Sandbox to bind. When `undefined`, the agent's sandbox is used at call time.
 * @param options - Tool name and description overrides.
 * @returns A tool that replaces an exact, unique `old_str` with `new_str` through the sandbox.
 */
export function makeEdit(sandbox: Sandbox | undefined, options?: MakeEditOptions): ReturnType<typeof tool>
export function makeEdit(
  sandboxOrOptions?: Sandbox | MakeEditOptions,
  maybeOptions?: MakeEditOptions
): ReturnType<typeof tool> {
  const boundSandbox = sandboxOrOptions instanceof Sandbox ? sandboxOrOptions : undefined
  const options = sandboxOrOptions instanceof Sandbox || maybeOptions ? (maybeOptions ?? {}) : (sandboxOrOptions ?? {})

  return tool({
    name: options.name ?? 'edit',
    description: options.description ?? DEFAULT_EDIT_DESCRIPTION,
    inputSchema: editInputSchema,
    callback: async (input, context) => {
      validateAbsolutePath(input.path)
      if (!boundSandbox && !context) throw new Error('Tool context is required for edit operations')
      if (input.old_str === '') throw new Error('old_str must not be empty.')
      const sandbox = boundSandbox ?? context!.agent.sandbox

      const content = await sandbox.readText(input.path)
      const matches = findMatches(content, input.old_str)
      const match = matches[0]
      if (!match) throw new Error(`old_str did not appear verbatim in ${input.path}.`)
      if (matches.length > 1)
        throw new Error(`old_str appears ${matches.length} times in ${input.path}; make it unique.`)
      const [start, end] = match
      const replacement = input.new_str.replace(LINE_BREAK, lineEndingAt(content, start))
      if (replacement === content.slice(start, end) && input.new_str !== input.old_str) {
        throw new Error(
          "new_str differs from old_str only in line endings, and edit keeps the file's line endings, so " +
            `${input.path} is unchanged. Use write to change line endings.`
        )
      }
      await sandbox.writeText(input.path, content.slice(0, start) + replacement + content.slice(end))
      return `Edited ${input.path}.`
    },
  })
}

/**
 * Default sandbox-routed edit tool. Reads the sandbox from the agent's context at call time.
 */
export const edit = makeEdit()
