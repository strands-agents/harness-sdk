/**
 * EnvironmentContext: surface the working environment and project docs to the model.
 *
 * Static context — the platform, sandbox shell (when PowerShell), working directory, the project's
 * `AGENTS.md`, and links to other `AGENTS.md` / `README.md` files found a couple of levels down
 * (links, not contents, so the block stays small — the agent reads them on demand) — is gathered
 * once per agent and placed in the system prompt before any system cache point. That keeps it
 * inside the cached prefix across turns and present on every model call of a tool loop.
 *
 * Only the current date changes across turns, so an internal `ContextInjector` injects just the
 * `Date:` reminder before each user turn, leaving the cached system-prompt prefix intact.
 *
 * Everything is read through the agent's `sandbox` seam (the same one the file tools use), so it
 * works against a local, Docker, or SSH sandbox.
 *
 * `AGENTS.md` contents are included verbatim — a prompt-injection surface, but repo docs are
 * treated as trusted, the same files the agent's `read` tool already surfaces. `<system-reminder>`
 * tags in them are escaped the way the subagent tool escapes `<parent_context>`.
 */

import {
  BeforeInvocationEvent,
  TextBlock,
  type LocalAgent,
  type Plugin,
  type Sandbox,
  type SystemContentBlock,
} from '@strands-agents/sdk'
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'

import { type SandboxShell, shellOf } from '../sandbox.js'

const DEFAULT_NAME = 'strands:environment'

// How many directory levels below the working directory to scan for nearby AGENTS.md / README.md.
const DISCOVERY_DEPTH = 2

// AGENTS.md is included in full up to this size; longer files are truncated with a marker so a large
// doc can't dominate the system prompt (the agent can still `read` the whole file).
export const AGENTS_MD_CAP = 16_000

// Directories skipped during discovery: dependency/build/VCS trees that hold no project AGENTS.md and
// would make the walk slow and the link list noisy. Hidden directories (`.` prefix) are skipped too.
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '__pycache__', 'venv', 'site-packages', 'vendor'])

// Filenames collected during discovery and surfaced as nearby links.
const DISCOVERED_FILES = ['AGENTS.md', 'README.md']

// Platform probe for a PowerShell sandbox: `$IsLinux`/`$IsMacOS` are unset ($null) on Windows PowerShell 5.1.
const PWSH_PLATFORM_PROBE = "if ($IsLinux -or $IsMacOS) { uname -s } else { 'Windows' }"

// Escaped the way the subagent tool escapes `<parent_context>`.
const REMINDER_TAG = /<(\/?)system-reminder>/g

interface Gathered {
  platform: string | undefined
  cwd: string | undefined
  shell: SandboxShell | undefined
  agentsMd: string | undefined
  otherAgents: string[]
  readmes: string[]
}

/** Per-agent memo: the one-time discovery is cached here for the life of the agent. */
export interface EnvironmentMemo {
  gathered?: Gathered
}

/** Configuration for the {@link EnvironmentContext} plugin. */
export interface EnvironmentContextConfig {
  /** Plugin name, for logging and duplicate detection. Defaults to `'strands:environment'`. */
  name?: string
}

/**
 * Adds static working-environment and project-doc context to the system prompt, and injects the date per user turn.
 *
 * Reads through the agent's `sandbox`, so it honors whatever sandbox the agent runs against. Sharing
 * one instance across agents is safe: the captured agent and memoized discovery are scoped per
 * `initAgent` call, and injected system-prompt tracking lives in `agent.appState`.
 */
export class EnvironmentContext implements Plugin {
  readonly name: string

  constructor(config: EnvironmentContextConfig = {}) {
    this.name = config.name ?? DEFAULT_NAME
  }

  initAgent(agent: LocalAgent): void {
    const memo: EnvironmentMemo = {}
    const stateKey = `${this.name}:static`
    agent.addHook(BeforeInvocationEvent, async (event) => {
      await injectStaticEnvironment(event.agent, memo, stateKey)
    })
    new ContextInjector({
      name: `${this.name}:injector`,
      trigger: 'userTurn',
      renderContent: async (): Promise<string> => renderDateReminder(),
    }).initAgent(agent)
  }
}

/** Render the per-user-turn date reminder. */
export function renderDateReminder(): string {
  return `<system-reminder>\n<environment>\nDate: ${todayIso()}\n</environment>\n</system-reminder>`
}

/** Render the static system-prompt block, gathering (and memoizing) discovery on first call. */
export async function renderStaticEnvironment(agent: LocalAgent, memo: EnvironmentMemo): Promise<string | undefined> {
  memo.gathered ??= await gather(agent)
  return renderStatic(memo.gathered)
}

function todayIso(): string {
  // Local calendar date (matches Python's ``date.today()``), not UTC — otherwise an evening turn at
  // a negative offset would report tomorrow.
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function renderStatic(g: Gathered): string | undefined {
  const env: string[] = []
  if (g.platform) {
    env.push(`Platform: ${g.platform}`)
  }
  if (g.shell === 'powershell') {
    env.push('Shell: PowerShell (the shell tool runs commands in it, not sh)')
  }
  if (g.cwd) {
    env.push(`Working directory: ${g.cwd}`)
  }
  const sections: string[] = []
  if (env.length > 0) {
    sections.push(`<environment>\n${env.join('\n')}\n</environment>`)
  }
  if (g.agentsMd) {
    sections.push(`<AGENTS.md>\n${g.agentsMd.replace(REMINDER_TAG, '<\\$1system-reminder>')}\n</AGENTS.md>`)
  }
  if (g.otherAgents.length > 0) {
    sections.push('Other AGENTS.md files nearby (read as needed): ' + g.otherAgents.join(', '))
  }
  if (g.readmes.length > 0) {
    sections.push('README files nearby (read as needed): ' + g.readmes.join(', '))
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined
}

async function injectStaticEnvironment(agent: LocalAgent, memo: EnvironmentMemo, stateKey: string): Promise<void> {
  const staticBlock = await renderStaticEnvironment(agent, memo)
  if (!staticBlock) {
    return
  }
  const systemPrompt = agent.systemPrompt
  const rawPrevious = agent.appState.get(stateKey)
  const previous = typeof rawPrevious === 'string' ? rawPrevious : undefined

  if (systemPrompt == null || typeof systemPrompt === 'string') {
    let current = systemPrompt ?? ''
    if (previous && current.includes(previous)) {
      current = current.replace(previous, '')
    } else if (current === staticBlock || current.endsWith(`\n\n${staticBlock}`)) {
      agent.appState.set(stateKey, current === staticBlock ? staticBlock : `\n\n${staticBlock}`)
      return
    }
    const injected = current ? `\n\n${staticBlock}` : staticBlock
    agent.systemPrompt = `${current}${injected}`
    agent.appState.set(stateKey, injected)
    return
  }

  agent.systemPrompt = insertBeforeLastCachePoint(systemPrompt, staticBlock, previous)
  agent.appState.set(stateKey, staticBlock)
}

function insertBeforeLastCachePoint(
  content: readonly SystemContentBlock[],
  staticBlock: string,
  previous: string | undefined
): SystemContentBlock[] {
  const blocks = content.filter(
    (block) => !(block.type === 'textBlock' && (block.text === previous || block.text === staticBlock))
  )
  let insertAt = blocks.length
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (blocks[index]?.type === 'cachePointBlock') {
      insertAt = index
      break
    }
  }
  blocks.splice(insertAt, 0, new TextBlock(staticBlock))
  return blocks
}

async function gather(agent: LocalAgent): Promise<Gathered> {
  let sandbox: Sandbox
  try {
    sandbox = agent.sandbox
  } catch {
    // Defensive: normally a default local sandbox is present, but if the getter has none to fall
    // back to (e.g. a browser build), still surface the date block without probing the environment.
    return { platform: undefined, cwd: undefined, shell: undefined, agentsMd: undefined, otherAgents: [], readmes: [] }
  }
  // Platform and cwd are read from the sandbox (via `uname` and `$PWD`), not the host process, so they
  // describe where the agent actually runs — a Docker or SSH sandbox, not the machine hosting it.
  // `uname` does not exist in Windows PowerShell; pwsh 7 also runs on Linux and macOS, where it does.
  const shell = await shellOf(sandbox).catch(() => undefined)
  const platform = await probe(sandbox, shell === 'powershell' ? PWSH_PLATFORM_PROBE : 'uname -s')
  // `echo "$PWD"` prints a bare path in both sh and PowerShell; PowerShell's `pwd` prints a table.
  const cwd = await probe(sandbox, 'echo "$PWD"')
  const agentsMd = await readText(sandbox, 'AGENTS.md')
  const found = await discover(sandbox)
  // The working-directory AGENTS.md is shown in full above; keep only the nested ones as links.
  const otherAgents = (found.get('AGENTS.md') ?? []).filter((p) => p !== 'AGENTS.md')
  return { platform, cwd, shell, agentsMd, otherAgents, readmes: found.get('README.md') ?? [] }
}

async function probe(sandbox: Sandbox, command: string): Promise<string | undefined> {
  try {
    const result = await sandbox.execute(command)
    const out = result.stdout.trim()
    if (result.exitCode === 0 && out) {
      return out.split(/\r?\n/)[0]
    }
  } catch {
    // best-effort — a backend without the probe command just omits the line
  }
  return undefined
}

async function readText(sandbox: Sandbox, path: string): Promise<string | undefined> {
  let text: string
  try {
    text = await sandbox.readText(path)
  } catch {
    return undefined
  }
  if (text.length > AGENTS_MD_CAP) {
    return text.slice(0, AGENTS_MD_CAP) + '\n… (truncated — read the full file if you need the rest)'
  }
  return text
}

async function discover(sandbox: Sandbox): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(DISCOVERED_FILES.map((name) => [name, []]))

  async function visit(rel: string, depth: number): Promise<void> {
    let entries
    try {
      entries = await sandbox.listFiles(rel || '.')
    } catch {
      return
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDir) {
        if (depth < DISCOVERY_DEPTH && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          await visit(path, depth + 1)
        }
      } else {
        found.get(entry.name)?.push(path)
      }
    }
  }

  await visit('', 0)
  return found
}
