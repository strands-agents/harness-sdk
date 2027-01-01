import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'

import { isRecord } from '../../../values.js'
import {
  agentOptionEditsProblem,
  AgentOptionsNotEditable,
  editAgentOptions,
  findInstructions,
  type AgentOptionEdit,
  type AgentWorkspace,
  type SourceText,
} from '../../agent-options.js'
import { editFile } from '../../file-edits.js'

interface EvalsEditRequest {
  readonly root: string
  readonly entrypoint: string
  readonly before: string
  readonly after?: string
}

export interface EvalsEditTarget {
  readonly target: string
  write(after: string): Promise<void>
}

export type EvalsEditLocation = EvalsEditTarget | { readonly unavailable: string }

/** How a string is written: its quote, and the letters that Python allows before it. */
interface Literal {
  readonly kind: 'plain' | 'triple' | 'template'
  readonly quote: string
  readonly prefix: string
}

interface NoMatch {
  readonly unavailable: string
  /** The agent's instructions are a string in its own file, so they come from no other file. */
  readonly inEntrypoint?: boolean
}

type Match = { readonly rewrite: (after: string) => string } | NoMatch

type Matcher = (content: string) => Match | Promise<Match>

const SKIPPED_FOLDERS = new Set(['node_modules', '.venv', '.git', 'dist'])
const WORKSPACE_FOLDER_PREFIX = 'strands-dev'
const TEXT_EXTENSIONS = new Set(['.md', '.txt'])
const PADDING_BYTES = 64 * 1024
const UNREADABLE = new Set(['EACCES', 'EPERM', 'ENOENT'])
// The start of a string expression: the brackets around its first string, then the string's prefix and quote.
const OPENING = /^[\s(\\]*([A-Za-z]*)("""|'''|["'`])/u
const LINE_BREAK = /[\r\n]/u
const FORMATTED = /f/u
const RAW = /r/giu
const BRACES = /[{}]/u
const LAST_CONTROL_CODE = 0x1f
const DELETE_CODE = 0x7f

const isPython = (entry: string): boolean => extname(entry) === '.py'

const holdsVerbatim = ({ kind, quote, prefix }: Literal, content: string): boolean => {
  if (content.includes('\\')) return false
  if (FORMATTED.test(prefix.toLowerCase()) && BRACES.test(content)) return false
  if (kind === 'plain') return !LINE_BREAK.test(content) && !content.includes(quote)
  if (kind === 'template') return !content.includes('`') && !content.includes('${') && !content.includes('\r')
  return !content.includes(quote.repeat(3)) && !content.endsWith(quote)
}

const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code <= LAST_CONTROL_CODE || code === DELETE_CODE
}

const controlEscape = (char: string): string => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`

const javascriptLiteral = (value: string, { kind, quote }: Literal): string => {
  if (kind === 'template' || LINE_BREAK.test(value)) {
    const body = value.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${').replaceAll('\r', '\\r')
    return `\`${body}\``
  }
  const body = [...value]
    .map((char) => {
      if (char === '\\' || char === quote) return `\\${char}`
      if (char === '\t') return '\\t'
      if (char === '\u2028' || char === '\u2029') return `\\u${char.charCodeAt(0).toString(16)}`
      return isControl(char) ? controlEscape(char) : char
    })
    .join('')
  return `${quote}${body}${quote}`
}

const pythonLiteral = (value: string, { kind, quote, prefix }: Literal): string => {
  const kept = prefix.replace(RAW, '')
  const formatted = FORMATTED.test(kept.toLowerCase())
  const triple = kind === 'triple' || LINE_BREAK.test(value)
  const delimiter = triple ? quote.repeat(3) : quote
  const body = [...value]
    .map((char) => {
      if (char === '\\' || char === quote) return `\\${char}`
      if (formatted && (char === '{' || char === '}')) return `${char}${char}`
      if (triple && (char === '\n' || char === '\t')) return char
      if (char === '\n') return '\\n'
      if (char === '\t') return '\\t'
      if (char === '\r') return '\\r'
      return isControl(char) ? controlEscape(char) : char
    })
    .join('')
  return `${kept}${delimiter}${body}${delimiter}`
}

const occurrences = (content: string, text: string): number => {
  let count = 0
  for (let at = text ? content.indexOf(text) : -1; at >= 0; at = content.indexOf(text, at + 1)) count += 1
  return count
}

const rewriteText = (
  entry: string,
  content: string,
  { start, end, value }: SourceText,
  before: string,
  after: string
): string => {
  const at = value.indexOf(before)
  const next = value.slice(0, at) + after + value.slice(at + before.length)
  const source = content.slice(start, end)
  const [opening = '', prefix = '', delimiter = ''] = OPENING.exec(source) ?? []
  const quote = delimiter.charAt(0)
  const kind = quote === '`' ? 'template' : delimiter.length > 1 ? 'triple' : 'plain'
  const literal: Literal = { kind, quote, prefix }
  if (source === `${opening}${value}${delimiter}` && holdsVerbatim(literal, next))
    return content.slice(0, start) + opening + next + delimiter + content.slice(end)
  const written = isPython(entry) ? pythonLiteral(next, literal) : javascriptLiteral(next, literal)
  return content.slice(0, start) + written + content.slice(end)
}

const instructionsText = async (workspace: AgentWorkspace, source: string): Promise<SourceText | undefined> => {
  try {
    return await findInstructions(workspace, source)
  } catch (error) {
    if (error instanceof AgentOptionsNotEditable) return undefined
    throw error
  }
}

const instructionsMatcher =
  (workspace: AgentWorkspace, before: string): Matcher =>
  async (content) => {
    const entry = relative(workspace.root, workspace.entrypoint)
    const paste = `Paste the new instructions into ${entry} yourself`
    const found = await instructionsText(workspace, content)
    const count = found ? occurrences(found.value, before) : 0
    if (found && count === 1) return { rewrite: (after): string => rewriteText(entry, content, found, before, after) }
    const reason = count > 1 ? `the old text is there ${count} times.` : 'the old text is not a plain string there.'
    return { unavailable: `${paste}; ${reason}`, inEntrypoint: found !== undefined }
  }

const textFileMatcher =
  (target: string, before: string): Matcher =>
  (content) =>
    content.trim() === before.trim()
      ? { rewrite: (after): string => `${after.trimEnd()}${content.slice(content.trimEnd().length)}` }
      : { unavailable: `${target} no longer holds the old instructions. Paste the new instructions there yourself.` }

const rewriteFile = async (root: string, file: string, matcher: Matcher, after: string): Promise<void> => {
  await editFile(root, file, async (content) => {
    const match = await matcher(content)
    // The old text was found when the edit was offered, so not finding it now means the file changed since.
    if ('unavailable' in match)
      throw new Error(
        `${relative(root, file)} changed after this edit was proposed, and the text it replaces is no longer there.`
      )
    return match.rewrite(after)
  })
}

const located = async (root: string, file: string, matcher: Matcher): Promise<EvalsEditLocation> => {
  const match = await matcher(await readFile(file, 'utf8'))
  if ('unavailable' in match) return { unavailable: match.unavailable }
  return { target: relative(root, file), write: (text) => rewriteFile(root, file, matcher, text) }
}

const unlessUnreadable = async <T>(read: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await read()
  } catch (error) {
    if (isRecord(error) && typeof error.code === 'string' && UNREADABLE.has(error.code)) return fallback
    throw error
  }
}

const textFiles = async (folder: string): Promise<string[]> => {
  const entries = await unlessUnreadable(() => readdir(folder, { withFileTypes: true }), [])
  const found = await Promise.all(
    entries.map(async (entry) => {
      const path = join(folder, entry.name)
      if (entry.isDirectory())
        return SKIPPED_FOLDERS.has(entry.name) || entry.name.startsWith(WORKSPACE_FOLDER_PREFIX) ? [] : textFiles(path)
      return entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase()) ? [path] : []
    })
  )
  return found.flat()
}

const holds = (path: string, text: string): Promise<boolean> =>
  unlessUnreadable(async () => {
    const { size } = await stat(path)
    const length = Buffer.byteLength(text)
    return size >= length && size <= length + PADDING_BYTES && (await readFile(path, 'utf8')).trim() === text
  }, false)

const filesHolding = async (root: string, before: string): Promise<string[]> => {
  const held: string[] = []
  for (const path of (await textFiles(root)).sort()) if (await holds(path, before.trim())) held.push(path)
  return held
}

// A string the agent file does not hold yet: quoted the way each language's own strings are in a generated agent.
const NEW_LITERAL = { kind: 'plain', prefix: '' } as const

const newInstructions = (entry: string, text: string): AgentOptionEdit => ({
  option: 'instructions',
  value: text,
  expected: '',
  literal: isPython(entry)
    ? pythonLiteral(text, { ...NEW_LITERAL, quote: '"' })
    : javascriptLiteral(text, { ...NEW_LITERAL, quote: "'" }),
})

/** An agent that sets no instructions gets them as a new option, where a setting it leaves at its default goes. */
const addInstructions = async (workspace: AgentWorkspace, after: string | undefined): Promise<EvalsEditLocation> => {
  const entry = relative(workspace.root, workspace.entrypoint)
  const problem = await agentOptionEditsProblem(workspace, [newInstructions(entry, after ?? 'instructions')])
  if (problem) return { unavailable: `Add the new instructions to ${entry} yourself. ${problem}` }
  return {
    target: entry,
    write: async (text): Promise<void> => {
      await editAgentOptions(workspace, [newInstructions(entry, text)])
    },
  }
}

export const locateEvalsEdit = async ({
  root,
  entrypoint: file,
  before,
  after,
}: EvalsEditRequest): Promise<EvalsEditLocation> => {
  const entrypoint = resolve(root, file)
  const workspace: AgentWorkspace = {
    root,
    entrypoint,
    config: { language: isPython(entrypoint) ? 'python' : 'typescript' },
  }
  const entry = relative(root, entrypoint)
  if (!before.trim()) return addInstructions(workspace, after)
  const files = await filesHolding(root, before)
  const names = files.map((path) => relative(root, path))
  const source = await readFile(entrypoint, 'utf8')
  const matcher = instructionsMatcher(workspace, before)
  const match = await matcher(source)
  const writable = 'rewrite' in match
  const [only] = files
  const oneFile = only !== undefined && files.length === 1
  if (oneFile && (writable || source.includes(before)))
    return {
      unavailable: `The old instructions are in ${names[0]} and in ${entry}. Paste the new instructions into the one the agent reads yourself.`,
    }
  if (writable || match.inEntrypoint || files.length === 0) return located(root, entrypoint, matcher)
  if (oneFile) return located(root, only, textFileMatcher(relative(root, only), before))
  return {
    unavailable: `The old instructions are in ${files.length} files (${names.join(', ')}). Paste the new instructions into the one the agent reads yourself.`,
  }
}
