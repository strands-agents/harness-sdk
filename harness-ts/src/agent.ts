/**
 * The harness factory: a preconfigured Strands `Agent` in one call.
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  Agent,
  type AgentConfig,
  type BackgroundTasksConfig,
  FileStorage as SessionFileStorage,
  InitializedEvent,
  McpClient,
  type McpServerConfig,
  MemoryManager,
  type Model,
  type ModelRouter,
  type Plugin,
  SessionManager,
  Tool,
  type ToolList,
} from '@strands-agents/sdk'
import { LocalFileStorage } from '@strands-agents/sdk/storage'
import { GoalLoop } from '@strands-agents/sdk/vended-plugins/goal'
import { AgentSkills, type SkillSource } from '@strands-agents/sdk/vended-plugins/skills'
import { EnvironmentContext, Todos, Verification } from './plugins/index.js'
import {
  buildBuiltinTools,
  builtinToolConfig,
  enabledBuiltinTools,
  resolveBuiltinTools,
  selectBuiltinTools,
  webSearchExplicit,
  webSearchMode,
  type ResolvedBuiltinTools,
} from './builtin-tools.js'
import {
  DEFAULT_BUILTIN_PLUGINS,
  DEFAULT_CACHING,
  DEFAULT_CONTEXT_MANAGER,
  DEFAULT_EFFORT,
  DEFAULT_MEMORY,
  DEFAULT_MODEL,
  DEFAULT_SESSION,
  DEFAULT_SESSION_DIR,
  DEFAULT_SKILLS,
  DEFAULT_SKILLS_DIR,
} from './defaults.js'
import { type InterventionsOption, resolveInterventions } from './interventions.js'
import { resolveMemory } from './memory.js'
import { resolveModel } from './models.js'
import { buildSystemPrompt } from './prompt.js'
import { setupTelemetry } from './telemetry.js'
import type { BuiltinPluginName, BuiltinToolName } from './config.js'
import type {
  BuiltinToolsConfig,
  ContextManagerOption,
  Effort,
  MemoryConfig,
  SessionConfig,
  VerifyConfig,
  VerifyOption,
} from './types/agent.js'

/**
 * Built-in plugins, each toggled by name via `builtinPlugins`. Unlike the skills plugin (wired from
 * its own option), these are opt-out feature plugins that only bundle a tool and a loop-level
 * behavior; the map is the seam to grow the set (e.g. memories) later.
 */
const BUILTIN_PLUGINS = { todos: Todos, environment: EnvironmentContext } as const

// The delegation tool always runs in the background: its calls are long-running subtasks whose
// intermediate work should stay out of the parent's turn.
const ALWAYS_BACKGROUND_TOOL_NAMES = new Set(['subagent'])

/**
 * Options for {@link createHarness}. Every field is optional.
 *
 * Any {@link AgentConfig} field not named here (e.g. `retryStrategy`) may still be passed through
 * and is forwarded verbatim to the `Agent` constructor; an explicit value always takes precedence
 * over the harness default it corresponds to.
 */
export interface HarnessAgentOptions extends Omit<
  AgentConfig,
  'model' | 'tools' | 'plugins' | 'interventions' | 'backgroundTasks' | 'contextManager'
> {
  /**
   * A `Model` or `ModelRouter` instance, a `"provider/name"` string (e.g.
   * `"anthropic/claude-fable-5"`), a bare Bedrock model id, or `undefined` for the harness default
   * (Bedrock Opus 5.5).
   */
  model?: Model | ModelRouter | string
  /**
   * Reasoning effort applied to the resolved model, mapped to each provider's request fields.
   * `'auto'` (the default) uses the model vendor's default level (what Claude Code, Codex, or Gemini CLI run it
   * at; the provider's `'high'` otherwise), `'off'` turns reasoning off
   * (the provider's `none` level where it has one), and a named level (`'minimal'`, `'low'`,
   * `'medium'`, `'high'`, `'xhigh'`, `'max'`) sets it explicitly; a level the resolved provider
   * does not support throws. Ignored when `model` is a `Model` or `ModelRouter` instance.
   */
  effort?: Effort
  /** A domain block appended after the harness contract. Ignored when `systemPrompt` is passed. */
  instructions?: string
  /**
   * Consumer tools, added alongside the built-in tools. To expose a specialist `Agent` as a tool,
   * wrap it with `Agent.asTool()` and pass it here. A tool name must be unique across all sources
   * (built-in tools, `tools`, plugins); a collision throws at construction. To replace a built-in,
   * drop it first via `builtinTools` so the name is free. Consumer tools also join the `subagent`
   * tool's narrowable set, so a delegate can be granted them too; a connected `McpClient` passed here
   * is always handed to delegates (shared, not reconnected), like the servers loaded from `mcpServers`.
   */
  tools?: ToolList
  /**
   * Consumer plugins, registered alongside the harness's. An `AgentSkills` instance passed here replaces
   * the one the harness would add; a `Todos`/`EnvironmentContext` instance replaces the matching built-in
   * plugin. A `subagent` child inherits these plugins.
   */
  plugins?: Plugin[]
  /**
   * MCP servers to connect, given as the standard `mcpServers` config: either a path to a JSON
   * file (a flat `{ name: {...} }` map, or that map under an `mcpServers` key) or the flat map
   * itself. Each server's tools are discovered and added to the tool list, and the SDK manages
   * connection and lifecycle. A server that fails to start yields no tools rather than failing
   * construction; set `continueOnError: false` on a server to make its failure fatal. Each server's
   * tools are prefixed with its name by default (`<server>_<tool>`) so servers don't clash; set a
   * server's `prefix` to override, or `prefix: ''` to opt out.
   */
  mcpServers?: string | Record<string, McpServerConfig>
  /**
   * Which built-in tools to enable. A list pins exactly those names (`[]` disables them all); a
   * mapping edits the defaults (`DEFAULT_BUILTIN_TOOLS`): `'*'` (default `true`) is the baseline,
   * `false` drops a tool, `true` adds one, and a config object enables and configures one
   * (`ToolConfig`; the keys per tool are `BUILTIN_TOOL_CONFIG_KEYS`). `web_search` turns on the
   * provider's native web search (OpenAI, Anthropic, Google, GPT-5, GPT-6, and Daybreak models on bedrock-mantle),
   * or a tool backed by Amazon Bedrock AgentCore web search on other Bedrock models; elsewhere it is
   * off, and naming it there throws. `{ web_search: 'exa' }` instead gives the model a
   * `web_search` tool backed by Exa's hosted search on any model, a third party that receives the
   * queries (keyless; `EXA_API_KEY` lifts its rate limit). A `subagent` child inherits this agent's
   * configuration, bounded by a delegation-depth guard.
   */
  builtinTools?: readonly BuiltinToolName[] | BuiltinToolsConfig
  /**
   * SDK Background Tasks policy. The `subagent` tool always runs in the background; by default, the model
   * may choose background execution for any other compatible tool. The invocation waits for
   * completion and continues with the result. Pass `false` to disable Background Tasks, or provide
   * a policy to control other tools, concurrency, completion, and timeouts.
   */
  backgroundTasks?: boolean | BackgroundTasksConfig
  /**
   * Enables prompt caching to save cost and latency where the provider supports it. Bedrock,
   * Anthropic direct, OpenAI, and bedrock-mantle receive an SDK cache config; Google and litellm
   * cache automatically server-side. Defaults to on. `false`/`null` turns off what the harness configures, and
   * has no effect where caching is automatic. On a pre-built `Model`/`ModelRouter` the option is
   * not applied; the harness warns once and passes the instance through — configure caching on the
   * instance.
   */
  caching?: 'auto' | boolean | null
  /**
   * SDK context management: `'auto'` (the default) or `'agentic'` selects an SDK-managed strategy,
   * a `ContextManager` instance is used as-is, and `false`/`null` disables it. The presets offload
   * large tool results out of context (a preview and reference are kept) so the agent can run longer
   * before compacting; the model reads a result back with `retrieve_context`.
   */
  contextManager?: ContextManagerOption
  /**
   * File-backed conversation persistence, on by default. `true` snapshots the run to
   * `./.agent/sessions` under a fresh random id via a `SessionManager`, and offloaded artifacts
   * stay durable there; `{ id, dir }` picks the id (pass a previous run's `agent.sessionId` to
   * resume that conversation) and/or the root directory; a `SessionManager` instance is used
   * as-is (pass `storage` with it, or offloaded artifacts are embedded in its snapshots). `false`/`null`
   * disables it (the conversation and offloaded artifacts stay in memory). Ignored when an explicit
   * `sessionManager` is passed.
   */
  session?: boolean | SessionConfig | SessionManager | null
  /**
   * Agent Skills, loaded via the SDK's `AgentSkills` plugin for progressive disclosure. `true`
   * (the default) scans `./.agent/skills` when it exists; a directory path, `https://` URL to a
   * `SKILL.md`, `Skill` instance, or list of those is passed to the plugin (missing local
   * directories are skipped); an `AgentSkills` instance is used as-is. `false`/`null` disables
   * skills. Ignored when an `AgentSkills` instance is in `plugins`.
   */
  skills?: boolean | SkillSource | SkillSource[] | AgentSkills | null
  /**
   * File-based long-term memory, on by default. `true` distills durable facts into markdown files
   * under `./.agent/memory`, searches them before each user turn, and folds the top matches into
   * context; memory is independent of any session, so it survives across sessions. `{ dir,
   * stores }` moves the directory or swaps the backend (one or more stores under the harness's memory
   * policy: injection on, `search_memory` on, no `add_memory` tool; the `subagent` delegate shares
   * them read-only); a `MemoryManager` instance is used as-is. `false`/`null` disables it. Ignored
   * when an explicit `memoryManager` is passed.
   *
   * Extraction is background and turn-triggered, so a short run may end before the first extraction
   * fires and the latest turns are unsaved when the agent responds. Bind the agent with `await using`
   * to run its shutdown on scope exit, or call `await agent.shutdown()` at your shutdown boundary,
   * to persist what's pending.
   */
  memory?: boolean | MemoryConfig | MemoryManager | null
  /**
   * Names of the built-in feature plugins to enable. Defaults to `['environment']`, which injects
   * the platform, date, working directory, and the project's `AGENTS.md` (plus links to nearby
   * `AGENTS.md`/`README.md` files) before each user turn. `todos` is opt-in: it adds a `todo_write`
   * tool that tracks multi-step work and re-surfaces the list before each step. Pass `[]` to
   * disable them all.
   */
  builtinPlugins?: readonly BuiltinPluginName[]
  /**
   * Gate tool calls behind approval or a policy; defaults to `undefined` (off — every call runs).
   * Accepts a preset (`'ask'` approves every call, `'smart'` lets the SDK's LLM risk classifier flag
   * risky ones), a natural-language policy used as that classifier's prompt, a `.cedar` policy file
   * (needs `@cedar-policy/cedar-wasm`), a `HumanInTheLoop`/`CedarAuthorization` instance for full
   * control, or an array layering a Cedar policy with one human gate. Sugar over the SDK's handlers;
   * a `subagent` child inherits the policy so a delegate cannot bypass it.
   */
  interventions?: InterventionsOption
  /**
   * The project's own checks, run when the agent finishes an invocation that called a tool able to
   * change the workspace (anything but `read`, `web_fetch`, `web_search`, `todo_write`,
   * `search_memory` and `skills`); defaults to `undefined` (off). Accepts one command (`'npm test'`),
   * an array run in order, `'auto'` to detect one from the project files (`package.json` with a `test`
   * script, `pyproject.toml`, `Cargo.toml`, `go.mod`, a `Makefile` with a `test` target), or
   * `{ commands, maxAttempts: 3, timeout: 600 }`. Sugar over `GoalLoop`: it adds a `Verification` plugin, a
   * GoalLoop whose goal is the checks passing. Checks run through the agent's `sandbox`. When one exits non-zero,
   * its output goes back to the agent, which keeps working; after `maxAttempts` failed check runs the loop stops
   * and returns the agent's last answer, unverified, with a warning. An invocation stopped early (interrupt,
   * cancel, `maxTokens`, limit) runs no checks; its changes are `'pending'` until a later invocation ends
   * normally, and `maxAttempts` counts across such stops. The outcome is written to `agent.appState` under
   * `verification`. A `subagent` child never verifies; the parent does. `'auto'` runs project-defined scripts
   * outside any approval gate, so it cannot be combined with `interventions`; name the commands explicitly
   * instead. It cannot be combined with another `GoalLoop` in `plugins` either, since an agent runs only one.
   */
  verify?: VerifyOption
}

/** `verify` as a {@link VerifyConfig} with `commands` set, or `null` when off. Value checks are the plugin's. */
function verifyConfig(verify: VerifyOption | undefined): VerifyConfig | null {
  if (verify === undefined || verify === null || verify === false) {
    return null
  }
  if (typeof verify === 'string') {
    return { commands: verify === 'auto' ? 'auto' : [verify] }
  }
  if (Array.isArray(verify)) {
    return { commands: [...verify] }
  }
  if (typeof verify === 'object') {
    const known = new Set(['commands', 'maxAttempts', 'timeout'])
    const unknown = Object.keys(verify).filter((key) => !known.has(key))
    if (unknown.length > 0) {
      throw new Error(`Unknown verify key(s): ${unknown.sort().join(', ')}.`)
    }
    if (verify.commands === undefined) {
      throw new Error("verify config needs 'commands' (an array of commands, or 'auto').")
    }
    const { commands } = verify as { commands: unknown }
    return { ...verify, commands: typeof commands === 'string' && commands !== 'auto' ? [commands] : verify.commands }
  }
  throw new Error(
    `verify must be a command, an array of commands, 'auto', a VerifyConfig or undefined, got ${JSON.stringify(verify)}.`
  )
}

/** The verification plugin for `verify`, refusing combinations that would silently misbehave. */
function verificationPlugin(
  verify: VerifyOption | undefined,
  interventions: InterventionsOption | undefined,
  consumerPlugins: readonly Plugin[]
): Verification | null {
  const config = verifyConfig(verify)
  if (config === null) {
    return null
  }
  if (consumerPlugins.some((p) => p instanceof GoalLoop)) {
    throw new Error(
      'verify cannot be combined with a GoalLoop in plugins (a Verification is one): verify builds a GoalLoop, ' +
        'and an agent runs only one.'
    )
  }
  const hasInterventions = Array.isArray(interventions) ? interventions.length > 0 : Boolean(interventions)
  if (config.commands === 'auto' && hasInterventions) {
    throw new Error(
      "verify='auto' cannot be combined with interventions: detected commands run project-defined scripts " +
        "outside the approval gate. Name the commands explicitly, e.g. verify: 'npm test'."
    )
  }
  return new Verification(config)
}

function sanitizeSessionId(sessionId: string): string {
  return (
    sessionId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/gu, '-') || 'default'
  )
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve the `skills` option into an `AgentSkills` plugin, or `null` when nothing was requested.
 * `true` is best-effort: it loads the default directory only when it exists locally. Explicit
 * sources are passed through unfiltered (they are read through the agent's sandbox at init, so a
 * host-side check would be wrong for remote sandboxes); the SDK warns on a missing path.
 */
function skillsPlugin(skills: true | SkillSource | SkillSource[] | AgentSkills): Plugin | null {
  if (skills instanceof AgentSkills) {
    return skills
  }
  if (skills === true) {
    return isDir(DEFAULT_SKILLS_DIR) ? new AgentSkills({ skills: [DEFAULT_SKILLS_DIR] }) : null
  }
  const sources = Array.isArray(skills) ? skills : [skills]
  if (sources.length === 0) {
    return null
  }
  return new AgentSkills({ skills: sources })
}

function hasSkills(plugins: readonly Plugin[]): boolean {
  return plugins.some((p) => p instanceof AgentSkills)
}

function selectBuiltinPlugins(names: readonly string[], existing: readonly Plugin[]): Plugin[] {
  const selected: Plugin[] = []
  for (const name of names) {
    if (!(name in BUILTIN_PLUGINS)) {
      const available = Object.keys(BUILTIN_PLUGINS).sort().join(', ')
      throw new Error(`Unknown built-in plugin ${JSON.stringify(name)}. Available: ${available}.`)
    }
    const PluginClass = BUILTIN_PLUGINS[name as BuiltinPluginName]
    if (!existing.some((p) => p instanceof PluginClass)) {
      selected.push(new PluginClass())
    }
  }
  return selected
}

/**
 * Throw if two tools would register under the same name, so a collision fails at construction with
 * the losing source named rather than one tool silently disappearing. Names differing only by
 * `-`/`_` collide, matching the SDK tool registry. Each source is `[label, isBuiltin, tools]`; the
 * remedy only mentions dropping a built-in when a built-in is actually one of the two sources.
 */
function checkNameCollisions(sources: ReadonlyArray<readonly [string, boolean, ToolList]>): void {
  const seen = new Map<string, { label: string; isBuiltin: boolean }>()
  for (const [label, isBuiltin, tools] of sources) {
    for (const tool of tools) {
      // Only resolved Tool instances have a fixed name here; Agents/McpClients resolve later.
      if (!(tool instanceof Tool)) {
        continue
      }
      const key = tool.name.replaceAll('-', '_')
      const prior = seen.get(key)
      if (prior !== undefined) {
        const where = prior.label === label ? label : `${prior.label} and ${label}`
        const remedy =
          isBuiltin || prior.isBuiltin
            ? 'Rename the tool you passed, or drop the built-in via builtinTools / builtinPlugins.'
            : 'Rename one so each tool has a unique name.'
        throw new Error(
          `Tool name ${JSON.stringify(tool.name)} is registered more than once (from ${where}). ${remedy}`
        )
      }
      seen.set(key, { label, isBuiltin })
    }
  }
}

/**
 * Creates the session directory private before the stores can write. The stash keeps only
 * its own folder private and can write first: for initial messages, while the context manager initializes.
 */
function sessionDirectoryPlugin(dir: string, sessionId: string): Plugin {
  return {
    name: 'strands:session-directory',
    initAgent: async (): Promise<void> => {
      // mkdir failures are left for the stores to report when they write.
      await mkdir(dirname(resolve(dir)), { recursive: true }).catch(() => {})
      await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})
      // The stash is rooted at the session folder, and a store's root may be a link, so refuse one here.
      const sessionFolder = join(dir, sessionId)
      const linked = await lstat(sessionFolder).then(
        (stats) => stats.isSymbolicLink(),
        () => false
      )
      if (linked) {
        throw new Error(`Refusing to use session folder ${sessionFolder}: it is a symbolic link.`)
      }
    },
  }
}

/** The tools each plugin vends (e.g. the todos plugin's `todo_write`), via the SDK's `getTools()`. */
function pluginTools(plugins: readonly Plugin[]): ToolList {
  return plugins.flatMap((plugin) => plugin.getTools?.() ?? [])
}

/** Drop the tools the sandbox vends (e.g. `sandbox_bash`); the harness's built-ins already route through it. */
function dropSandboxTools(agent: Agent): void {
  for (const tool of agent.sandbox.getTools()) {
    agent.toolRegistry.remove(tool.name)
  }
}

function resolveBackgroundTasks(
  configured: boolean | BackgroundTasksConfig | undefined,
  forced: readonly Tool[]
): false | BackgroundTasksConfig {
  if (configured === false) {
    return false
  }

  const policy: BackgroundTasksConfig =
    configured === undefined || configured === true ? { agentic: ['*'] } : configured
  for (const mode of ['agentic', 'always', 'never'] as const) {
    // Checked here, not only in the SDK, because omitForced below would fail on a string with an unclear error first.
    const selectors: unknown = policy[mode]
    if (typeof selectors === 'string') {
      throw new TypeError(`'${mode}' must be an array of tools or tool names, got the string '${selectors}'`)
    }
  }
  const forcedNames = new Set(forced.map((tool) => tool.name))
  const omitForced = (
    selectors: NonNullable<BackgroundTasksConfig['agentic']>
  ): NonNullable<BackgroundTasksConfig['agentic']> =>
    selectors.filter(
      (selector) => selector === '*' || !forcedNames.has(typeof selector === 'string' ? selector : selector.name)
    )
  const always = [...omitForced(policy.always ?? []), ...forced]

  return {
    ...policy,
    manageToolName: policy.manageToolName ?? 'manage_background_task',
    ...(policy.agentic !== undefined ? { agentic: omitForced(policy.agentic) } : {}),
    ...(always.length > 0 || policy.always !== undefined ? { always } : {}),
    ...(policy.never !== undefined ? { never: omitForced(policy.never) } : {}),
  }
}

/**
 * Build a preconfigured Strands agent with the harness's defaults enabled.
 *
 * Every default is overridable, and the return value is a plain `Agent` that can be modified
 * further after construction. Any `AgentConfig` field may be passed through `options`; an
 * explicit value takes precedence over the default it corresponds to.
 *
 * Resolution is async because model providers are imported on demand: only the provider you
 * use needs its peer dependency installed.
 *
 * @param options - Harness options; see {@link HarnessAgentOptions}. All fields optional.
 * @returns A configured `Agent`.
 */
export async function createHarness(options: HarnessAgentOptions = {}): Promise<Agent> {
  const {
    model,
    effort = DEFAULT_EFFORT,
    instructions,
    tools,
    plugins: consumerPluginsOption,
    mcpServers,
    builtinTools,
    backgroundTasks,
    caching,
    contextManager: contextManagerOption = DEFAULT_CONTEXT_MANAGER,
    session = DEFAULT_SESSION,
    skills = DEFAULT_SKILLS,
    memory = DEFAULT_MEMORY,
    builtinPlugins,
    interventions,
    verify,
    ...agentConfig
  } = options

  await setupTelemetry()

  // A `subagent` child inherits this record, so it only ever sees the normalized shape.
  const resolvedBuiltins: ResolvedBuiltinTools = resolveBuiltinTools(builtinTools)
  const webSearch = webSearchMode(resolvedBuiltins.web_search, webSearchExplicit(builtinTools), model)
  const webFetch = builtinToolConfig(resolvedBuiltins, 'web_fetch')

  // Not passing `caching` uses the default (on) and warns on unsupported providers; passing any
  // value is an explicit request, so `'auto'`/`true` raises there instead (a `Model`/`ModelRouter`
  // instance warns instead, since the option cannot be applied to a pre-built model).
  const cachingExplicit = caching !== undefined
  const cachingOn = cachingExplicit ? Boolean(caching) : Boolean(DEFAULT_CACHING)
  const resolvedModel = await resolveModel(
    model,
    DEFAULT_MODEL,
    effort,
    webSearch === 'native',
    cachingOn,
    cachingExplicit
  )

  if (agentConfig.systemPrompt === undefined) {
    agentConfig.systemPrompt = buildSystemPrompt(instructions)
  }

  // MCP clients are tool providers the SDK connects at load time; loaded ones join `tools` as consumer tools.
  const consumer: ToolList = [
    ...(tools ?? []),
    ...(mcpServers
      ? await McpClient.loadServers(mcpServers, { continueOnError: true }, { prefixWithServerName: true })
      : []),
  ]

  // The config a `subagent` child is rebuilt from (see buildDefaultSubagent). Sessions are forced
  // off so a throwaway delegate never persists its own session state.
  const memoryInstance = memory instanceof MemoryManager || agentConfig.memoryManager !== undefined
  const forwardedBuiltins: BuiltinToolsConfig = { '*': true, ...resolvedBuiltins }
  if (webSearch === undefined) {
    // Off, or default-on but unavailable here: forward it off so a child with the same model stays quiet.
    forwardedBuiltins.web_search = false
  } else if (!webSearchExplicit(builtinTools)) {
    // Forward the default as a default, so a child on a model without native search warns, not throws.
    delete forwardedBuiltins.web_search
  }
  const parentConfig: HarnessAgentOptions = {
    effort,
    contextManager: contextManagerOption,
    skills,
    memory: memoryInstance ? false : memory,
    session: false,
    tools: consumer,
    builtinTools: forwardedBuiltins,
    ...(model !== undefined && { model }),
    ...(caching !== undefined && { caching }),
    ...(builtinPlugins !== undefined && { builtinPlugins }),
    ...(consumerPluginsOption !== undefined && { plugins: consumerPluginsOption }),
    ...(interventions !== undefined && { interventions }),
    ...(backgroundTasks !== undefined && { backgroundTasks }),
    ...(agentConfig.sandbox !== undefined && { sandbox: agentConfig.sandbox }),
  }

  const builtin = selectBuiltinTools(
    enabledBuiltinTools({ ...resolvedBuiltins, web_search: webSearch === 'exa' || webSearch === 'agentcore' }),
    await buildBuiltinTools(createHarness, parentConfig, resolvedBuiltins, webSearch)
  )

  // Assemble plugins before the collision check so plugin-vended tools are checked too; consumer
  // plugins stay first so the tail is the harness's own.
  const consumerPlugins: Plugin[] = [...(consumerPluginsOption ?? [])]
  const plugins: Plugin[] = [...consumerPlugins]

  let sessionManager = agentConfig.sessionManager
  let storage = agentConfig.storage
  let sessionDirectory: Plugin | undefined
  if (session && sessionManager === undefined) {
    if (session instanceof SessionManager) {
      sessionManager = session
    } else {
      const sessionConfig: SessionConfig = session === true ? {} : session
      if (sessionConfig.id !== undefined && sessionConfig.id.trim() === '') {
        throw new Error('session.id must be a non-empty string.')
      }
      const sessionDir = sessionConfig.dir ?? DEFAULT_SESSION_DIR
      const sessionId = sessionConfig.id ? sanitizeSessionId(sessionConfig.id) : randomUUID().slice(0, 8)
      sessionManager = new SessionManager({
        sessionId,
        storage: { snapshot: new SessionFileStorage(sessionDir) },
        saveLatestOn: 'message',
      })
      // The context manager's archive goes to files, not into the snapshot rewritten on every message. It
      // lives in the session's own folder because each folder under the session dir is read as a session.
      storage ??= new LocalFileStorage(join(sessionDir, sessionId))
      sessionDirectory = sessionDirectoryPlugin(sessionDir, sessionId)
    }
  }

  if (skills && !hasSkills(plugins)) {
    const skillsPluginInstance = skillsPlugin(skills)
    if (skillsPluginInstance !== null) {
      plugins.push(skillsPluginInstance)
    }
  }

  plugins.push(...selectBuiltinPlugins(builtinPlugins ?? DEFAULT_BUILTIN_PLUGINS, plugins))
  const verification = verificationPlugin(verify, interventions, consumerPlugins)
  if (verification !== null) {
    plugins.push(verification)
  }
  const harnessPlugins = plugins.slice(consumerPlugins.length)

  let memoryManager = agentConfig.memoryManager
  if (memory && memoryManager === undefined) {
    if (memory instanceof MemoryManager) {
      memoryManager = memory
    } else {
      const memoryConfig: MemoryConfig = memory === true ? {} : memory
      memoryManager = await resolveMemory({
        stores: memoryConfig.stores,
        model,
        dir: memoryConfig.dir,
        webFetch,
      })
    }
  }
  // A MemoryManager instance already carries its resolved tools (`search_memory` by default); a bare
  // config does not, so only an instance can be pre-flighted for name collisions here.
  const memoryTools = memoryManager instanceof MemoryManager ? memoryManager.getTools() : []

  checkNameCollisions([
    ['a built-in tool', true, builtin],
    ['tools', false, consumer],
    ['a built-in plugin', true, pluginTools(harnessPlugins)],
    ['plugins', false, pluginTools(consumerPlugins)],
    ['memory', true, memoryTools],
  ])
  // MCP tool names are only known once a client connects, so the pre-flight above skips them. They are
  // namespaced by server (`prefixWithServerName`) so cross-server names don't clash, but a server keyed
  // to a built-in name (e.g. `web` exposing `fetch` -> `web_fetch`) still can.
  const agentTools: ToolList = [...builtin, ...consumer]

  const contextManager: AgentConfig['contextManager'] = contextManagerOption ?? false

  const resolvedInterventions = await resolveInterventions(interventions)
  const resolvedBackgroundTasks = resolveBackgroundTasks(
    backgroundTasks,
    agentTools.filter(
      (candidate): candidate is Tool => candidate instanceof Tool && ALWAYS_BACKGROUND_TOOL_NAMES.has(candidate.name)
    )
  )

  const agent = new Agent({
    ...agentConfig,
    model: resolvedModel,
    tools: agentTools,
    plugins: sessionDirectory ? [sessionDirectory, ...plugins] : plugins,
    backgroundTasks: resolvedBackgroundTasks,
    contextManager,
    ...(sessionManager !== undefined && { sessionManager }),
    ...(storage !== undefined && { storage }),
    ...(memoryManager !== undefined && { memoryManager }),
    interventions: resolvedInterventions,
  })
  if (agentConfig.sandbox) {
    // The SDK registers sandbox tools lazily in initialize(), so dedupe once that has run.
    agent.addHook(InitializedEvent, () => dropSandboxTools(agent))
  }
  return agent
}
