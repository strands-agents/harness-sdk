import { createHarness, harnessAgentOptionsFromConfig } from '@strands-agents/harness'
import { CommanderError } from 'commander'
import { stdin, stdout } from 'node:process'

import { buildWithApprovals } from '../agent/interventions.js'
import { projectMcpPaths } from '../config/mcp.js'
import { confirmWorkspaceMcp, resolveMcpConfig } from '../config/trust.js'
import { initLogging } from '../logging.js'
import { buildWithContextWindowLimit } from '../model/context-window.js'
import { modelErrorMessage } from '../model/credential-failure.js'
import { rethrowWithProviderHint } from '../model/packages.js'
import { importAgentProject } from '../project/import.js'
import { ProjectWatch } from '../project/watch.js'
import { initializeAgentDefinition } from '../session/agent-definition.js'
import {
  DEFAULT_SESSION_DIR,
  lastUsedSession,
  recordSessionFolder,
  sessionSettings,
  withSession,
} from '../session/sessions.js'
import { errorMessage } from '../terminal/text.js'
import {
  assignsContextWindowLimit,
  parseArgs,
  shouldPersistModelChanges,
  type CliRunMode,
  type ParsedArgs,
} from './arguments.js'
import { approvalNeeded, ConsoleApprover, runPlainChat, runPythonConsole, runTurn } from './console.js'
import { invocationAgentForRun, pythonInvocationOptions, withDiscoveredSkills } from './invocation.js'
import { buildTelemetryPing, sendTelemetryPing, telemetryEnabled } from './telemetry.js'
import type { CliConfigStore } from '../config/store.js'
import type { ConversationManager } from '../ui/chat/conversations.js'
import type { StartupScreen } from '../ui/run.js'
import type { WorkspaceAction } from '../agent/configuration.js'
import type { PreparedDevRun } from '../dev/prepare.js'
import type { DevChat } from '../dev/project-setup.js'

export { runPlainChat, runTurn, TurnRenderer } from './console.js'

const NOTHING_TO_CONTINUE = 'No earlier conversation in this folder. This is a new one.'

/** Run the Strands CLI using ACP, Ink, plain readline, or one-shot output as the streams allow. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let args: ParsedArgs
  try {
    args = parseArgs(argv)
  } catch (err) {
    // commander has already printed help / version / the parse error; honor its exit code.
    if (err instanceof CommanderError) {
      process.exitCode = err.exitCode
      return
    }
    throw err
  }

  if (args.update) {
    const { updateCli } = await import('./update.js')
    process.exitCode = await updateCli()
    return
  }
  if (args.dev?.evalsCommand) {
    const { runEvalsDevCommand } = await import('../dev/evals/shell/cli.js')
    process.exitCode = await runEvalsDevCommand(args)
    return
  }
  if (args.dev) {
    const previousDirectory = process.cwd()
    try {
      if (stdin.isTTY && stdout.isTTY && !args.oneShot) {
        initLogging('ink')
        await runInteractive(args, args.request)
      } else {
        const { prepareDevRun } = await import('../dev/prepare.js')
        const prepared = await prepareDevRun(args, { deferPreparation: true })
        if (prepared) {
          const { projectPreparedByParent } = await import('../dev/runtime.js')
          // A strands dev that is open on this project prepared it, and installing or building again under it
          // would change the files it watches.
          if (!projectPreparedByParent()) {
            const { planProjectPreparation, describePreparationCommand } =
              await import('../project/preparation-plan.js')
            const { executePreparation, redactPreparationOutput } = await import('../project/preparation.js')
            const plan = await planProjectPreparation({
              root: prepared.workspace.root,
              entrypoint: prepared.workspace.entrypoint,
              language: prepared.workspace.config.language,
            })
            process.stderr.write(
              `Project root: ${plan.project.root}\nRuntime: ${plan.runtime}\n${plan.commands.map((step) => redactPreparationOutput(describePreparationCommand(step))).join('\n')}\n${plan.guidance ?? ''}\n`
            )
            await executePreparation(plan)
          }
          await prepared.keep()
          prepared.args.dev = { ...prepared.args.dev!, prepared: true }
        }
        if (!prepared || prepared.args.dev?.init) return
        process.chdir(prepared.workspace.root)
        await runSession(prepared.args, prepared.config)
      }
    } catch (error) {
      const { devFailure } = await import('../dev/errors.js')
      process.stderr.write(
        `error: ${devFailure(error, { operation: 'open', path: args.agent ?? args.dev?.workspace }).message}\n`
      )
      process.exitCode = 1
    } finally {
      process.chdir(previousDirectory)
    }
    return
  }
  await runSession(args)
}

const devLoadFailure = async (error: unknown, args: ParsedArgs): Promise<string> => {
  const { devFailure } = await import('../dev/errors.js')
  return devFailure(error, { operation: 'load', path: args.agent ?? args.dev?.workspace }).message
}

const runSession = async (args: ParsedArgs, suppliedConfig?: CliConfigStore): Promise<void> => {
  const stdinIsTty = stdin.isTTY === true
  const mode = selectRunMode(args, { stdinIsTty, stdoutIsTty: stdout.isTTY === true })
  initLogging(mode)
  if (args.setup && mode !== 'ink') {
    process.stderr.write('error: --setup requires an interactive terminal.\n')
    process.exitCode = 1
    return
  }
  if (mode === 'acp') {
    if (args.request !== undefined || args.oneShot) {
      const conflict = args.request !== undefined ? 'a request' : '--print'
      process.stderr.write(`error: --acp-server cannot be combined with ${conflict}.\n`)
      process.exitCode = 1
      return
    }
    await runAcp(args)
    return
  }

  let request = args.request
  if (mode === 'print' && request === undefined && !stdinIsTty) {
    request = (await readStdin()).trim() || undefined
  }
  if (!request && mode === 'print') {
    process.stderr.write('No request provided. Pass one as an argument or pipe it via stdin.\n')
    process.exitCode = 1
    return
  }
  if (mode === 'print' || mode === 'plain') {
    await runConsole(args, request, mode, suppliedConfig)
  } else {
    await runInteractive(args, request, suppliedConfig)
  }
}

export function selectRunMode(
  args: Pick<ParsedArgs, 'acpServer' | 'oneShot'>,
  terminal: { stdinIsTty: boolean; stdoutIsTty: boolean }
): CliRunMode {
  if (args.acpServer) {
    return 'acp'
  }
  if (args.oneShot || !terminal.stdinIsTty) {
    return 'print'
  }
  return terminal.stdoutIsTty ? 'ink' : 'plain'
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function runAcp(args: ParsedArgs): Promise<void> {
  try {
    const { runAcpServer } = await import('./acp.js')
    const { CliConfigStore } = await import('../config/store.js')
    const config = await CliConfigStore.load()
    config.useEnvironmentFiles(args.envFiles)
    const { settings } = config.snapshot()
    const mcp = await resolveMcpConfig(args.mcpConfig, { discovery: settings.mcpDiscovery })
    const projectPath = args.agent ?? config.snapshot().agentProject
    const project = projectPath ? importAgentProject(projectPath) : undefined
    if (project?.language === 'python') {
      const { runPythonAcpServer } = await import('./acp-python.js')
      await runPythonAcpServer(project, config, await pythonInvocationOptions(args, process.cwd(), settings, mcp))
      return
    }
    const invocation = await invocationAgentForRun(args, config)
    await runAcpServer(await withDiscoveredSkills(invocation.options, settings.skillDiscovery), {
      ...(invocation.buildAgent ? { buildAgent: invocation.buildAgent } : {}),
      mcpPaths: mcp.paths,
      mcpStrictPaths: mcp.strictPaths,
      ...(mcp.expectedDigests ? { mcpDigests: mcp.expectedDigests } : {}),
    })
  } catch (err) {
    process.stderr.write(`error: ${errorMessage(err)}\n`)
    process.exitCode = 1
  }
}

async function runConsole(
  args: ParsedArgs,
  request: string | undefined,
  mode: 'print' | 'plain',
  suppliedConfig?: CliConfigStore
): Promise<void> {
  let loadedMcp: Awaited<ReturnType<(typeof import('../agent/mcp.js'))['loadMcp']>> | undefined
  let agent: Awaited<ReturnType<typeof createHarness>> | undefined
  let started = false
  try {
    const [{ loadMcp }, { CliConfigStore }] = await Promise.all([
      import('../agent/mcp.js'),
      import('../config/store.js'),
    ])
    const config = suppliedConfig ?? (await CliConfigStore.load())
    config.useEnvironmentFiles(args.envFiles)
    const projectPath = args.agent ?? config.snapshot().agentProject
    const project = projectPath ? importAgentProject(projectPath) : undefined
    if (project?.language === 'python') {
      const { PythonBackend } = await import('../project/python.js')
      const settings = config.snapshot().settings
      const mcp = await resolveMcpConfig(args.mcpConfig, {
        ...(mode === 'plain' ? { confirm: confirmWorkspaceMcp } : {}),
        discovery: settings.mcpDiscovery,
      })
      const options = await pythonInvocationOptions(args, process.cwd(), settings, mcp)
      const backend = await PythonBackend.open(project, config, options)
      started = true
      for (const text of backend.missingServers) process.stderr.write(`${text}\n`)
      if (args.continueSession && backend.messages.length === 0) process.stderr.write(`${NOTHING_TO_CONTINUE}\n`)
      await runPythonConsole(backend, request, mode === 'plain')
      return
    }
    const invocation = await invocationAgentForRun(args, config, process.cwd(), project)
    const { settings } = config.snapshot()
    let options = await withDiscoveredSkills(invocation.options, settings.skillDiscovery)
    if (args.continueSession) {
      const { enabled, dir = DEFAULT_SESSION_DIR } = sessionSettings(options.session)
      const id = enabled ? await lastUsedSession(dir, process.cwd()) : undefined
      if (id) options = withSession(options, { id })
      else process.stderr.write(`${NOTHING_TO_CONTINUE}\n`)
    }
    const mcp = await resolveMcpConfig(args.mcpConfig, {
      ...(mode === 'plain' ? { confirm: confirmWorkspaceMcp } : {}),
      discovery: settings.mcpDiscovery,
    })
    if (options.mcpServers || mcp.paths.length > 0) {
      loadedMcp = await loadMcp({
        ...(options.mcpServers ? { servers: options.mcpServers } : {}),
        paths: mcp.paths,
        strictPaths: mcp.strictPaths,
        ...(mcp.expectedDigests ? { expectedDigests: mcp.expectedDigests } : {}),
      })
      // Exported source factories retain authored options unless the override contains the key.
      Reflect.set(options, 'mcpServers', undefined)
      options.tools = [...(options.tools ?? []), ...loadedMcp.clients]
    }
    const approver = new ConsoleApprover(() => agent?.cancel())
    agent = await buildWithContextWindowLimit(options, (configured) =>
      buildWithApprovals(configured, approver, invocation.buildAgent)
    ).catch(rethrowWithProviderHint)
    recordSessionFolder(agent, options, process.cwd())
    await initializeAgentDefinition(agent)
    started = true
    if (mode === 'print') {
      await runTurn(agent, request!)
      if (approver.refusedTool !== undefined) throw new Error(approvalNeeded(approver.refusedTool))
    } else {
      await runPlainChat(agent, request, undefined, approver)
    }
  } catch (err) {
    process.stderr.write(`error: ${args.dev && !started ? await devLoadFailure(err, args) : modelErrorMessage(err)}\n`)
    process.exitCode = 1
  } finally {
    // Cleanup failure must not fail a completed turn or skip MCP teardown.
    await Promise.allSettled([agent?.shutdown(), loadedMcp?.dispose()])
  }
}

/** Opens a chat that owns `projectWatch`, or stops the watch when the chat does not open. */
async function openWatched<Chat>(
  projectWatch: ProjectWatch,
  open: (projectWatch: ProjectWatch) => Promise<Chat>
): Promise<Chat> {
  try {
    return await open(projectWatch)
  } catch (error) {
    projectWatch.stop()
    throw error
  }
}

async function runInteractive(
  args: ParsedArgs,
  request: string | undefined,
  suppliedConfig?: CliConfigStore
): Promise<void> {
  try {
    // Avoid React's development instrumentation on streaming renders without changing the environment of tools.
    const nodeEnvironment = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      await Promise.all([import('#ink'), import('react/jsx-runtime')])
    } finally {
      if (nodeEnvironment === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = nodeEnvironment
      }
    }
    const [{ runInkChat }, { CliConfigStore }] = await Promise.all([
      import('../ui/run.js'),
      import('../config/store.js'),
    ])
    const config =
      suppliedConfig ??
      (args.dev ? await CliConfigStore.load(undefined, { persist: false }) : await CliConfigStore.load())
    config.useEnvironmentFiles(args.envFiles)
    const savedConfig = config.snapshot()
    let initialWorkspace = process.cwd()
    if (args.dev) await config.setSettings({ updatePrompts: false, telemetry: false })
    const launchDirectory = process.cwd()
    const requestedArgs = args
    const setupSession = args.dev ? (await import('../dev/project-setup.js')).projectSetupSession() : undefined
    let rejected: PreparedDevRun | undefined
    let opened: PreparedDevRun | undefined
    let keepFailure: string | undefined
    const chatOpened = (chat: ConversationManager, first: boolean): ConversationManager => {
      void opened?.keep().catch((error: unknown) => {
        keepFailure = errorMessage(error)
      })
      if (first && args.continueSession && chat.getSnapshot().completedTurns.length === 0) {
        chat.notify('success', NOTHING_TO_CONTINUE)
      }
      return chat
    }
    const prepare =
      args.dev && !suppliedConfig
        ? async (screen: StartupScreen): Promise<boolean> => {
            const { openDevRun } = await import('../dev/prepare.js')
            const prepared = await openDevRun({
              args: requestedArgs,
              config,
              savedConfig,
              launchDirectory,
              screen,
              setup: setupSession!,
              ...(rejected ? { rejected } : {}),
            })
            if (!prepared) return false
            opened = prepared
            args = prepared.args
            initialWorkspace = prepared.workspace.root
            process.chdir(initialWorkspace)
            return true
          }
        : undefined
    let pinged = false
    let updateRequested = false
    let devAgentModel: string | undefined
    const exitCode = await runInkChat(
      async (signal, requestSetup, conversations, launch, confirmMcp) => {
        signal.throwIfAborted()
        const initialMcp = await resolveMcpConfig(args.mcpConfig, {
          cwd: initialWorkspace,
          confirm: confirmMcp,
          discovery: config.snapshot().settings.mcpDiscovery,
        })
        signal.throwIfAborted()
        const profile = launch?.profile ?? launch?.configuration?.profile
        if (args.dev && launch?.agentProject && launch.agentProject !== args.agent) {
          throw new Error(
            'A dev session stays with its workspace harness. Restart strands dev to select another workspace.'
          )
        }
        const projectPath = args.dev
          ? args.agent
          : (launch?.agentProject ?? (profile ? undefined : (args.agent ?? config.snapshot().agentProject)))
        if (args.dev && !projectPath) throw new Error('The dev workspace has no harness entrypoint.')
        const project = projectPath ? importAgentProject(projectPath) : undefined
        const devWorkspace = args.dev?.workspace
        const openProjectChat = async <Chat extends DevChat>(
          createWatched: (projectWatch: ProjectWatch) => Promise<Chat>
        ): Promise<Chat> => {
          const sources = [...initialMcp.paths, ...projectMcpPaths(initialWorkspace)]
          const create = (): Promise<Chat> => openWatched(new ProjectWatch(project!, sources), createWatched)
          if (!devWorkspace) return create()
          const { openDevChat } = await import('../dev/project-setup.js')
          return openDevChat(
            {
              workspace: devWorkspace,
              config,
              launch,
              requestSetup,
              onAgentModel: (model) => {
                devAgentModel = model
              },
            },
            create
          )
        }
        if (project?.language === 'python') {
          const { createPythonChat } = await import('../ui/chat/runtime.js')
          return chatOpened(
            await openProjectChat(async (projectWatch) =>
              createPythonChat(
                project.entrypoint,
                config,
                await pythonInvocationOptions(args, initialWorkspace, config.snapshot().settings, initialMcp),
                signal,
                requestSetup,
                conversations,
                launch?.conversationId,
                projectWatch
              )
            ),
            !conversations
          )
        }
        if (project?.language === 'typescript') {
          const { createTypescriptChat } = await import('../ui/chat/runtime.js')
          return chatOpened(
            await openProjectChat((projectWatch) =>
              createTypescriptChat(
                project.entrypoint,
                config,
                {
                  args: launch?.agentProject ? { ...args, agent: project.entrypoint } : args,
                  cwd: initialWorkspace,
                  initialWorkspace,
                  mcpPaths: initialMcp.paths,
                  mcpStrictPaths: initialMcp.strictPaths,
                  ...(initialMcp.expectedDigests ? { mcpDigests: initialMcp.expectedDigests } : {}),
                },
                signal,
                requestSetup,
                conversations,
                launch?.conversationId,
                projectWatch
              )
            ),
            !conversations
          )
        }
        const { createInteractiveChat } = await import('../ui/chat/runtime.js')
        signal.throwIfAborted()
        if (launch?.configuration || launch?.providerEnvironment) config.applyProviderEnvironment()
        const invocation =
          profile && !launch?.agentProject
            ? {
                profile,
                options: await harnessAgentOptionsFromConfig(
                  profile,
                  config.snapshot().profileBaseDir ?? initialWorkspace
                ),
              }
            : await invocationAgentForRun(launch?.agentProject ? { ...args, agent: launch.agentProject } : args, config)
        signal.throwIfAborted()
        // A profile beside the provider environment only keeps the flags of this run, which are not saved.
        const savedProfile = profile !== undefined && !launch?.providerEnvironment
        const chat = await createInteractiveChat(
          {
            agentOptions: invocation.options,
            ...(invocation.profile ? { agentProfile: invocation.profile } : {}),
            ...(invocation.buildAgent ? { buildAgent: invocation.buildAgent } : {}),
            ...(invocation.project ? { project: invocation.project } : {}),
            cwd: initialWorkspace,
            persistModelChanges: !invocation.project && (savedProfile || shouldPersistModelChanges(args)),
            persistContextWindowLimit: savedProfile || !assignsContextWindowLimit(args),
            continueSession: args.continueSession,
            config,
            mcpPaths: initialMcp.paths,
            mcpStrictPaths: initialMcp.strictPaths,
            ...(initialMcp.expectedDigests ? { mcpDigests: initialMcp.expectedDigests } : {}),
            requestSetup,
          },
          conversations,
          launch?.conversationId
        )
        // One anonymous ping per TUI launch, built-in profile only: authored agents and non-TUI modes send nothing.
        if (invocation.profile && !pinged && !signal.aborted && telemetryEnabled(config.snapshot().settings)) {
          pinged = true
          void sendTelemetryPing(buildTelemetryPing(invocation.profile))
        }
        return chatOpened(chat, !conversations)
      },
      {
        ...(request ? { firstRequest: request } : {}),
        intro: config.snapshot().settings.animations,
        setup: !args.dev && (args.setup || (!args.agent && !config.snapshot().agentProject && config.needsSetup())),
        agentGiven: args.agent !== undefined,
        ...(args.dev ? { providerSetup: { model: (): string | undefined => devAgentModel } } : {}),
        ...(prepare ? { prepare } : {}),
        ...(args.dev?.init ? { exitAfterInitialization: true } : {}),
        ...(setupSession
          ? {
              recoverStartup: async (error: unknown, screen: StartupScreen): Promise<'retry' | 'back' | 'exit'> => {
                const action = await setupSession.recover(error, screen)
                if (action === 'back') rejected = opened
                return action
              },
            }
          : {}),
        config,
        ...(args.dev
          ? {
              onWorkspaceAction: async (_action: WorkspaceAction, screen: StartupScreen): Promise<void> => {
                const { openWorkspaceConfiguration } = await import('../dev/prepare.js')
                await openWorkspaceConfiguration(args, screen)
              },
            }
          : {}),
        onUpdateRequested: () => {
          updateRequested = true
        },
      }
    )
    if (keepFailure) process.stderr.write(`warning: ${keepFailure}\n`)
    if (updateRequested) {
      const { updateCli } = await import('./update.js')
      process.exitCode = await updateCli()
    } else {
      process.exitCode = exitCode
    }
  } catch (err) {
    process.stderr.write(`error: ${args.dev ? await devLoadFailure(err, args) : errorMessage(err)}\n`)
    process.exitCode = 1
  }
}
