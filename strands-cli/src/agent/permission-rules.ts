import type { JSONValue } from '@strands-agents/sdk'
import { readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { URL } from 'node:url'

import { containsPath, isMissingPathError } from '../paths.js'
import { isControlCharacter } from '../terminal/text.js'
import { isRecord } from '../values.js'

/**
 * A saved permission rule is `tool` (every call) or `tool(pattern)`. Patterns ending in `*` cover a
 * prefix: command words for `shell`, a directory for file tools, a host or path for `web_fetch`.
 */
export interface PermissionScope {
  rule: string
  label: string
}

export interface PermissionRules {
  allow: readonly string[]
  deny: readonly string[]
}

type PermissionSubject =
  | { kind: 'command'; command: string }
  | { kind: 'path'; path: string }
  | { kind: 'url'; url: string; place: string }
  | { kind: 'action'; action: string }

interface ShellParse {
  segments: string[][]
  opaque: boolean
  substitution: boolean
}

interface ShellState extends ShellParse {
  token: string
  quote: string | undefined
  /** The brackets that are still open. A `#` in them can be part of an expression. */
  brackets: string
  heredoc: boolean
}

const WILDCARD = '*'
const MAX_PREFIX_LEVELS = 3
// The OS stops a link loop first (ELOOP); this only ends canonicalPath's own walk if it ever disagrees with the OS.
const MAX_SYMLINKS = 40
export const FILE_TOOLS: ReadonlySet<string> = new Set(['read', 'write', 'edit'])
const SHELL_SEPARATORS = ['&&', '||', ';', '|', '&', '\n']
const SHELL_OPAQUE = new Set(['`', '<', '>', '(', ')', '{', '}'])
const SHELL_CLOSING: Readonly<Record<string, string>> = { ')': '(', ']': '[' }
// A `${name}`, also with an operator, that has no quote, escape or expansion in it, and no `#` that may start a comment.
const PLAIN_EXPANSION = String.raw`\$\{[^\s|](?:[^"'\x60\\{}$#]|(?<![\s;&|<>()])#|\$(?![({['"]))*\}`
// Shells differ in how they read these, or read on after them in a way that the parser does not follow.
const UNCERTAIN_EXPANSION = String.raw`\$\[|(?!${PLAIN_EXPANSION})\$\{`
const UNCERTAIN_IN_QUOTES = new RegExp(UNCERTAIN_EXPANSION, 'uy')
const UNCERTAIN = new RegExp(String.raw`${UNCERTAIN_EXPANSION}|\$'|[<>]\(|\\\n#`, 'uy')
// PowerShell also quotes with curly quotes and here-strings, escapes with backticks, and has verbatim arguments.
const UNCERTAIN_POWERSHELL = /[\u2018-\u201f]|`(?:["'`#<]|\n#)|@["']|--%/uy
const SHELL_ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/u
const SHELL_REDIRECT = /^\d*&?[<>]/u
const SHELL_KEYWORDS = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'time', 'coproc'])
const WHOLE_TOOL_LABELS: Record<PermissionSubject['kind'], string> = {
  command: 'any command',
  path: 'any file',
  url: 'any URL',
  action: 'any action',
}

export function parsePermissionRule(rule: string): { tool: string; pattern?: string } {
  const open = rule.indexOf('(')
  if (open <= 0 || !rule.endsWith(')')) return { tool: rule }
  const tool = rule.slice(0, open)
  const pattern = rule.slice(open + 1, -1)
  return pattern === WILDCARD || !pattern ? { tool } : { tool, pattern }
}

export function canonicalPermissionRule(rule: string): string {
  const { tool, pattern } = parsePermissionRule(rule)
  return pattern === undefined ? tool : `${tool}(${pattern})`
}

/** Deny rules win over allow rules; `undefined` means no saved rule covers the call. */
export function permissionRuleDecision(
  toolName: string,
  input: JSONValue,
  rules: PermissionRules,
  workspace: string
): 'allow' | 'deny' | undefined {
  const subject = permissionSubject(toolName, input, workspace)
  const deny = toolPatterns(rules.deny, toolName)
  if (deny.whole || (subject && deny.patterns.some((pattern) => subjectDenied(subject, pattern, workspace)))) {
    return 'deny'
  }
  const allow = toolPatterns(rules.allow, toolName)
  // Deny rules cannot see which command a substitution or variable runs, so allowing the whole tool does not cover it.
  const hidden = subject?.kind === 'command' && deny.patterns.length > 0 && hidesCommand(subject.command)
  if ((allow.whole && !hidden) || (subject && subjectAllowed(subject, allow.patterns, workspace))) return 'allow'
  return undefined
}

/** The call's action as shown in a permission prompt, or `undefined` when the tool has none. */
export function permissionAction(toolName: string, input: JSONValue, workspace: string): string | undefined {
  const subject = permissionSubject(toolName, input, workspace)
  if (!subject) return undefined
  if (subject.kind === 'path') return displayPath(subject.path, workspace)
  return subject.kind === 'command' ? subject.command : subject.kind === 'url' ? subject.url : subject.action
}

/** Rules a "forever" choice can save, most specific first; the last always covers the whole tool. */
export function permissionScopes(toolName: string, input: JSONValue, workspace: string): PermissionScope[] {
  const subject = permissionSubject(toolName, input, workspace)
  const specific = subject ? subjectScopes(toolName, subject, workspace) : []
  const whole = { rule: toolName, label: `${WILDCARD} ${subject ? WHOLE_TOOL_LABELS[subject.kind] : 'any call'}` }
  return [...specific.filter((scope) => ![...scope.rule].some(isControlCharacter)), whole]
}

/**
 * Resolves symlinks as the OS will when the path is opened: a new file maps to its real directory, and a dangling
 * link to the file a write through it would create. Throws when that can't be worked out.
 */
export function canonicalPath(path: string): string {
  const missing: string[] = []
  let current = resolve(path)
  let links = 0
  for (;;) {
    try {
      // The JS realpathSync collapses `..` in a link target before following the links ahead of it; the OS doesn't.
      return join(realpathSync.native(current), ...missing.reverse())
    } catch (error) {
      // After any failure but a missing name, such as a link loop (ELOOP), the OS's answer is unknown.
      if (!isMissingPathError(error)) throw error
      const target = linkTarget(current)
      if (target !== undefined) {
        if (++links > MAX_SYMLINKS) throw new Error(`Too many symbolic links: ${path}`, { cause: error })
        // A relative target starts from the directory the link is really in; join as text so the OS, not path.join,
        // resolves `..`.
        current = isAbsolute(target) ? target : `${realpathSync.native(dirname(current))}${sep}${target}`
        continue
      }
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

function linkTarget(path: string): string | undefined {
  try {
    return readlinkSync(path)
  } catch {
    return undefined
  }
}

function permissionSubject(toolName: string, input: JSONValue, workspace: string): PermissionSubject | undefined {
  if (!isRecord(input)) return undefined
  if (toolName === 'shell' && typeof input.command === 'string' && input.command.trim()) {
    // A shell takes any other leading space character for a part of the first word.
    return { kind: 'command', command: input.command.replace(/^[ \t\n]+/u, '').trimEnd() }
  }
  if (FILE_TOOLS.has(toolName) && typeof input.path === 'string' && input.path.trim()) {
    return { kind: 'path', path: canonicalPath(resolve(workspace, input.path)) }
  }
  if (toolName === 'web_fetch' && typeof input.url === 'string') return urlSubject(input.url)
  if (toolName === 'strands_config' && typeof input.action === 'string' && input.action) {
    return { kind: 'action', action: input.action }
  }
  return undefined
}

function urlSubject(value: string): PermissionSubject | undefined {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return { kind: 'url', url: value.trim(), place: `${url.host}${url.pathname}` }
  } catch {
    return undefined
  }
}

// Deny ignores scheme, query, fragment and userinfo, like prefix rules; allow ignores only the fragment.
function exactUrlMatches(
  subject: Extract<PermissionSubject, { kind: 'url' }>,
  pattern: string,
  deny: boolean
): boolean {
  try {
    const rule = new URL(pattern.trim())
    if (deny) return urlKey(`${rule.host}${rule.pathname}`, deny) === urlKey(subject.place, deny)
    const call = new URL(subject.url)
    for (const url of [call, rule]) {
      url.hash = ''
      url.host = urlKey(url.host)
      url.pathname = urlKey(url.pathname)
    }
    return call.href === rule.href
  } catch {
    return false
  }
}

// One spelling per place: no trailing dot on the host, unreserved characters decoded, other escapes in
// uppercase, no repeated slashes. Deny also decodes `/` and `@`, which many servers read alike in both spellings.
function urlKey(hostAndPath: string, deny = false): string {
  const slash = hostAndPath.indexOf('/')
  const host = slash < 0 ? hostAndPath : hostAndPath.slice(0, slash)
  const path = slash < 0 ? '' : hostAndPath.slice(slash)
  const decodes = deny ? /^[\w.~@/-]$/u : /^[\w.~-]$/u
  // A stray `%` becomes `%25`, so decoding never forms a new escape such as `%2%65` -> `%2e`.
  const decoded = path.replace(/%(?:[\da-f]{2})?/giu, (code) => {
    if (code === '%') return '%25'
    const character = String.fromCharCode(Number.parseInt(code.slice(1), 16))
    return decodes.test(character) ? character : code.toUpperCase()
  })
  return host.replace(/\.(?=$|:\d*$)/u, '') + decoded.replace(/\/{2,}/gu, '/')
}

function toolPatterns(rules: readonly string[], toolName: string): { whole: boolean; patterns: string[] } {
  const parsed = rules.map(parsePermissionRule).filter((rule) => rule.tool === toolName)
  return {
    whole: parsed.some((rule) => rule.pattern === undefined),
    patterns: parsed.flatMap((rule) => (rule.pattern === undefined ? [] : [rule.pattern])),
  }
}

function subjectAllowed(subject: PermissionSubject, patterns: readonly string[], workspace: string): boolean {
  if (subject.kind === 'path') return patterns.some((pattern) => pathMatches(subject.path, resolve(workspace, pattern)))
  if (subject.kind !== 'command') return patterns.some((pattern) => subjectMatches(subject, pattern, false))
  if (patterns.includes(subject.command)) return true
  // Prefix rules cover a compound command only when every part is covered and nothing is hidden in substitutions.
  const parsed = parseShell(subject.command)
  return (
    !parsed.opaque &&
    parsed.segments.length > 0 &&
    parsed.segments.every((words) => patterns.some((pattern) => commandWordsMatch(words, pattern)))
  )
}

// Deny patterns also match canonicalized (e.g. macOS /tmp), never narrower than raw; allow patterns don't follow links.
function subjectDenied(subject: PermissionSubject, pattern: string, workspace: string): boolean {
  if (subject.kind === 'path') {
    return (
      pathMatches(subject.path, pattern) || pathMatches(subject.path, canonicalPattern(resolve(workspace, pattern)))
    )
  }
  if (subject.kind !== 'command') return subjectMatches(subject, pattern, true)
  return (
    subject.command === pattern ||
    parseShell(subject.command).segments.some((words) => {
      const [program = '', ...rest] = commandWords(words)
      return (
        commandWordsMatch(words, pattern) ||
        // A rule that names a program also covers it by its path.
        [program, basename(program)].some((name) => commandWordsMatch([name, ...rest], pattern, unquoteWord))
      )
    })
  )
}

function hidesCommand(command: string): boolean {
  const parsed = parseShell(command)
  if (parsed.substitution) return true
  // PowerShell runs a variable's value only through `&`.
  return process.platform !== 'win32' && parsed.segments.some((words) => commandWords(words)[0]?.includes('$'))
}

/** The words a shell runs: unquoted, without subshell parens, redirections, or leading assignments and keywords. */
function commandWords(words: readonly string[]): string[] {
  // Deny-only, so over-stripping is safe.
  const unquoted = words.map((word) => unquoteWord(word).replace(/\)+$/u, '')).filter(Boolean)
  const result: string[] = []
  for (let index = 0; index < unquoted.length; index++) {
    const word = result.length ? unquoted[index]! : unquoted[index]!.replace(/^\(+/u, '')
    if (SHELL_REDIRECT.test(word)) {
      // A bare operator such as `>` takes its target from the next word.
      if (/^\d*&?[<>]+&?$/u.test(word)) index++
    } else if (result.length || (word && !SHELL_ASSIGNMENT.test(word) && !SHELL_KEYWORDS.has(word))) {
      result.push(word)
    }
  }
  return result
}

function unquoteWord(word: string): string {
  let result = ''
  let quote: string | undefined
  for (let index = 0; index < word.length; index++) {
    const character = word[index]!
    if (character === '\\' && quote !== "'" && process.platform !== 'win32') result += word[++index] ?? ''
    else if (character === quote) quote = undefined
    else if (!quote && (character === '"' || character === "'")) quote = character
    else result += character
  }
  return result
}

function subjectMatches(
  subject: Extract<PermissionSubject, { kind: 'action' | 'url' }>,
  pattern: string,
  deny: boolean
): boolean {
  if (subject.kind === 'action') return subject.action === pattern
  if (pattern.includes('://')) return exactUrlMatches(subject, pattern, deny)
  return prefixMatches(urlKey(subject.place, deny), urlKey(pattern, deny), '/')
}

// A pattern that can't be resolved still matches as written, so it can't block calls it doesn't name.
function canonicalPattern(pattern: string): string {
  try {
    return pattern.endsWith(`${sep}${WILDCARD}`)
      ? join(canonicalPath(dirname(pattern)), WILDCARD)
      : canonicalPath(pattern)
  } catch {
    return pattern
  }
}

function pathMatches(path: string, pattern: string): boolean {
  return pattern.endsWith(`${sep}${WILDCARD}`) ? prefixMatches(path, pattern, sep) : path === pattern
}

function prefixMatches(value: string, pattern: string, separator: string): boolean {
  if (!pattern.endsWith(`${separator}${WILDCARD}`)) return false
  const base = pattern.slice(0, -2)
  return value === base || value.startsWith(`${base}${separator}`)
}

function commandWordsMatch(
  words: readonly string[],
  pattern: string,
  normalize: (word: string) => string = (word) => word
): boolean {
  const { segments } = parseShell(pattern)
  // In a comment the wildcard is not one.
  const prefix = pattern.endsWith(` ${WILDCARD}`) && segments.at(-1)?.at(-1) === WILDCARD
  const expected = segments[0]?.slice(0, prefix ? -1 : undefined).map(normalize)
  if (!expected?.length || segments.length !== 1) return false
  if (!prefix && words.length !== expected.length) return false
  return words.length >= expected.length && expected.every((word, index) => words[index] === word)
}

function subjectScopes(toolName: string, subject: PermissionSubject, workspace: string): PermissionScope[] {
  if (subject.kind === 'command') return commandScopes(toolName, subject.command)
  if (subject.kind === 'path') return pathScopes(toolName, subject.path, workspace)
  if (subject.kind === 'url') return urlScopes(toolName, subject)
  return [{ rule: `${toolName}(${subject.action})`, label: subject.action }]
}

function commandScopes(toolName: string, command: string): PermissionScope[] {
  const scope = (pattern: string): PermissionScope => ({ rule: `${toolName}(${pattern})`, label: pattern })
  // A literal trailing `*` would read back as a prefix rule, so only exact commands without one are offered.
  const exact = command.endsWith(WILDCARD) ? [] : [scope(command)]
  const parsed = parseShell(command)
  const words = parsed.segments[0] ?? []
  if (parsed.opaque || parsed.segments.length !== 1) return exact
  const levels = Math.min(MAX_PREFIX_LEVELS, words.length - 1)
  const prefixes = Array.from({ length: Math.max(0, levels) }, (_, offset) =>
    scope(`${words.slice(0, levels - offset).join(' ')} ${WILDCARD}`)
  )
  return [...exact, ...prefixes]
}

function pathScopes(toolName: string, path: string, workspace: string): PermissionScope[] {
  const inside = containsPath(workspace, path)
  const directories: string[] = []
  for (let current = dirname(path); directories.length < MAX_PREFIX_LEVELS; current = dirname(current)) {
    if (current === dirname(current) || (inside && !containsPath(workspace, current))) break
    directories.push(current)
    if (current === workspace) break
  }
  if (inside && !directories.includes(workspace)) directories.push(workspace)
  const exact = path.endsWith(WILDCARD) ? [] : [{ rule: `${toolName}(${path})`, label: displayPath(path, workspace) }]
  return [
    ...exact,
    ...directories.map((directory) => ({
      rule: `${toolName}(${join(directory, WILDCARD)})`,
      label:
        directory === workspace ? `.${sep}${WILDCARD} this project` : join(displayPath(directory, workspace), WILDCARD),
    })),
  ]
}

function urlScopes(toolName: string, subject: Extract<PermissionSubject, { kind: 'url' }>): PermissionScope[] {
  const segments = urlKey(subject.place).split('/').filter(Boolean)
  const lengths: number[] = []
  for (let length = segments.length - 1; length >= 1 && lengths.length < MAX_PREFIX_LEVELS; length--) {
    lengths.push(length)
  }
  if (!lengths.includes(1)) lengths.push(1)
  return [
    { rule: `${toolName}(${subject.url})`, label: subject.url },
    ...lengths.map((length) => {
      const pattern = [...segments.slice(0, length), WILDCARD].join('/')
      return { rule: `${toolName}(${pattern})`, label: pattern }
    }),
  ]
}

function displayPath(path: string, workspace: string): string {
  return containsPath(workspace, path) && path !== workspace ? relative(workspace, path) : path
}

function parseShell(input: string): ShellParse {
  // PowerShell also ends a line at a lone carriage return.
  const command = process.platform === 'win32' ? input.replace(/\r\n?/gu, '\n') : input
  const state: ShellState = {
    segments: [[]],
    token: '',
    quote: undefined,
    opaque: false,
    substitution: false,
    brackets: '',
    heredoc: false,
  }
  for (let index = 0; index < command.length; index++) {
    if (isUncertain(state, command, index)) state.opaque = state.substitution = true
    index = shellStep(state, command, index)
  }
  if (state.quote) state.opaque = state.substitution = true
  endToken(state)
  const segments = state.segments.filter((segment) => segment.length > 0)
  return { segments, opaque: state.opaque, substitution: state.substitution }
}

function shellStep(state: ShellState, command: string, index: number): number {
  const character = command[index]!
  // PowerShell escapes with backticks; a backslash must not hide a command separator.
  if (character === '\\' && state.quote !== "'" && process.platform !== 'win32') {
    if (command[index + 1] !== '\n') state.token += command.slice(index, index + 2)
    return index + 1
  }
  if (state.quote) {
    state.token += character
    if (character === state.quote) state.quote = undefined
    else if (state.quote === '"') markSubstitution(state, command, index)
    return index
  }
  if (startsComment(state, command, index)) {
    const end = command.indexOf('\n', index)
    return (end < 0 ? command.length : end) - 1
  }
  if (character === '"' || character === "'") {
    state.quote = character
    state.token += character
    return index
  }
  trackNesting(state, command, index)
  if (SHELL_OPAQUE.has(character)) state.opaque = true
  markSubstitution(state, command, index)
  const separator = SHELL_SEPARATORS.find((candidate) => command.startsWith(candidate, index))
  if (separator || /\s/u.test(character)) {
    endToken(state)
    if (separator) state.segments.push([])
    return index + (separator?.length ?? 1) - 1
  }
  state.token += character
  return index
}

/** Whether a shell may read on from here in another way than the parser does. */
function isUncertain(state: ShellState, command: string, index: number): boolean {
  // A quote in the text of a here-document is not one for the shell.
  if (state.quote && state.heredoc && command[index] === '\n') return true
  if (process.platform === 'win32' && matchesAt(UNCERTAIN_POWERSHELL, command, index)) return true
  if (state.quote === "'") return false
  if (state.quote) return matchesAt(UNCERTAIN_IN_QUOTES, command, index)
  return matchesAt(UNCERTAIN, command, index) || (command[index] === '#' && isUncertainHash(state, command, index))
}

/** Whether a `#` that does not surely start a comment may start one. */
function isUncertainHash(state: ShellState, command: string, index: number): boolean {
  if (startsComment(state, command, index)) return false
  // In a word it does not, but a parenthesis, a brace and an unusual space can end a word.
  return process.platform === 'win32' || !state.token || /[<>(){}]$|[^\x21-\x7e]$/u.test(state.token)
}

function startsComment(state: ShellState, command: string, index: number): boolean {
  if (command[index] !== '#' || state.token || state.brackets) return false
  return index === 0 || /[ \t\n;&|]/u.test(command[index - 1]!)
}

function trackNesting(state: ShellState, command: string, index: number): void {
  const character = command[index]!
  if (character === '(' || character === '[') state.brackets += character
  else if (SHELL_CLOSING[character] && state.brackets.endsWith(SHELL_CLOSING[character])) {
    state.brackets = state.brackets.slice(0, -1)
  }
  state.heredoc ||= command.startsWith('<<', index)
}

function matchesAt(pattern: RegExp, text: string, index: number): boolean {
  pattern.lastIndex = index
  return pattern.test(text)
}

function endToken(state: ShellState): void {
  if (!state.token) return
  state.segments.at(-1)!.push(state.token)
  state.token = ''
}

function markSubstitution(state: ShellState, command: string, index: number): void {
  if (!startsSubstitution(command, index)) return
  state.opaque = true
  // PowerShell's backtick is an escape character, not a substitution.
  state.substitution ||= command[index] === '$' || process.platform !== 'win32'
}

function startsSubstitution(command: string, index: number): boolean {
  return command[index] === '`' || (command[index] === '$' && command[index + 1] === '(')
}
