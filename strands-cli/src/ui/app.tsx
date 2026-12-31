import { type ReactElement, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Box, useStdout, type Key } from '#ink'
import { MessageKeys, useInput } from './input.js'
import { sanitizeTerminalText } from '../terminal/text.js'
import { pauseMouseReporting } from '../terminal/terminal.js'
import { Text, useTheme, ThemeProvider } from './theme.js'
import { basename } from 'node:path'
import { ChatApp } from './chat/screen.js'
import { type ChatControllerApi } from './chat/controller.js'
import { DEFAULT_CHAT_SETTINGS } from './chat/types.js'
import { type CliConfigStore } from '../config/store.js'
import { type RequestSetup, type SetupChange } from '../agent/configuration.js'
import type { ChatConfigurationProject } from '../agent/types.js'
import { SetupWizard } from './setup/wizard.js'
import { availableCliUpdate } from '../cli/update.js'
import { readCliVersion } from '../package-version.js'
import { UpdatePrompt } from './update.js'
import { useTerminalSize } from './terminal-size.js'
import { type SettingsUpdateStatus } from './chat/panel-state.js'
import { ChatView } from './chat/view.js'
import { type ComposerMemory } from './chat/composer-memory.js'
import { isTypedText } from './chat/typing-guard.js'

export interface McpTrustRequest {
  workspace: string
  paths: readonly string[]
  resolve(trusted: boolean): void
}

/** Asks inside Ink: a readline prompt would drop the raw mode Ink's input relies on. */
export function McpTrustPrompt({
  request,
  composer,
}: {
  request: McpTrustRequest
  composer: ComposerMemory
}): ReactElement {
  const { accent, warning } = useTheme()
  const { guard } = composer
  const [notice, setNotice] = useState<string>()
  // It can open over a chat at any time, when the agent has written the configuration.
  useState(() => guard.typed())
  /** Returns true for a key that can belong to a message in the chat below, because such a key must not trust anything. */
  const keepTyping = (character: string, key: Key): boolean => {
    const typed = isTypedText(character, key)
    const refusal = key.return && !typed ? guard.refusal() : undefined
    if (refusal || !typed) {
      setNotice(refusal)
      return refusal !== undefined
    }
    if (!guard.typing && /^[yn]$/iu.test(character)) return false
    guard.typed()
    composer.type(character, key)
    setNotice('Typing goes to your message. Pause before you press y or n.')
    return true
  }
  useInput((character, key) => {
    if (keepTyping(character, key)) return
    const answer = character.toLowerCase()
    if (answer === 'y') request.resolve(true)
    else if (answer === 'n' || key.escape || key.return) request.resolve(false)
  })
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold color={accent}>
        Trust this project&apos;s MCP configuration?
      </Text>
      <Text dimColor>{sanitizeTerminalText(`Found in ${request.workspace}:`)}</Text>
      {request.paths.map((path) => (
        <Text key={path}>{sanitizeTerminalText(`  ${path}`)}</Text>
      ))}
      <Text dimColor>Trusting lets its MCP commands run.</Text>
      <Text> </Text>
      <Text dimColor>y trust · n / Enter skip</Text>
      {notice ? <Text color={warning}>{notice}</Text> : null}
    </Box>
  )
}

/**
 * Gives the keys to the message while the user still types it, also when `children` ask something in its place. With
 * `asks` false they ask nothing, and all typed text is for the message.
 */
function MessageFirst({
  composer,
  asks = true,
  children,
}: {
  composer: ComposerMemory
  asks?: boolean
  children: ReactNode
}): ReactElement {
  const { guard } = composer
  useState(() => composer.questionOpened())
  const isMessage = useCallback(
    (character: string, key: Key) =>
      isTypedText(character, key) ? guard.typing : key.return && guard.refusal() !== undefined,
    [guard]
  )
  useInput((character, key) => {
    if (!isTypedText(character, key) || (asks && !guard.typing)) return
    guard.typed()
    composer.type(character, key)
  })
  return <MessageKeys value={isMessage}>{children}</MessageKeys>
}

export type ChatLaunch = SetupChange

export interface ProviderSetup {
  model(): string | undefined
}

export interface SetupBridge {
  request: RequestSetup
  confirmMcp(workspace: string, paths: readonly string[]): Promise<boolean>
}

const StartupScreen = (props: Parameters<typeof ChatView>[0]): ReactElement => {
  const { stdout } = useStdout()
  useEffect(() => pauseMouseReporting(stdout), [stdout])
  return <ChatView {...props} />
}

interface ChatRootProps {
  startupContent?: ReactNode
  controller: ChatControllerApi
  /** Whether `controller` only stands in for the chat of the first agent. */
  starting?: boolean
  intro: boolean
  setup: boolean
  providerSetup?: ProviderSetup
  config?: CliConfigStore
  trustRequest?: McpTrustRequest
  setupBridge: SetupBridge
  composer: ComposerMemory
  onSetupComplete(exitCode: 0 | 130, changed: boolean, launch?: ChatLaunch): void
  onExitSetup(exitCode: 0 | 130): void
  onUpdateRequested?(): void
  checkForUpdate?(): Promise<string | undefined>
  promptForUpdate?: boolean
  openProject?: (project: ChatConfigurationProject) => Promise<void>
  runCommand?: (command: readonly string[]) => Promise<void>
}

export function ChatRoot({
  startupContent,
  controller,
  starting = false,
  intro,
  setup,
  providerSetup,
  config,
  trustRequest,
  setupBridge,
  composer,
  onSetupComplete,
  onExitSetup,
  onUpdateRequested = (): void => {},
  checkForUpdate = availableCliUpdate,
  promptForUpdate = true,
  openProject,
  runCommand,
}: ChatRootProps): ReactElement | null {
  const developmentCheckout = readCliVersion().includes('development')
  const [phase, setPhase] = useState<'setup' | 'chat' | 'cancelled'>(setup ? 'setup' : 'chat')
  /** A reload of the agent that waits for the wizard to close, because it brings the chat back. */
  const heldReload = useRef<SetupChange>(undefined)
  const [availableUpdate, setAvailableUpdate] = useState<string>()
  const [updateStatus, setUpdateStatus] = useState<SettingsUpdateStatus>(
    developmentCheckout ? 'development' : 'checking'
  )
  const [updateDismissed, setUpdateDismissed] = useState(false)
  const updateTask = useRef<Promise<string | undefined> | undefined>(undefined)
  // A setup launch plays the intro in the wizard; the stale timestamp keeps the chat from replaying it.
  const introStartedAt = useRef<number | undefined>(intro ? Date.now() : undefined)
  const controllerAttached = useRef(!starting)
  // The command deck fades in once per process; later mounts (controller swap, setup return) skip it.
  const deckShown = useRef(false)
  const initialTrustInterruptedIntro = useRef(false)
  const { columns, rows } = useTerminalSize()
  if (!controllerAttached.current && trustRequest && introStartedAt.current !== undefined) {
    initialTrustInterruptedIntro.current = true
  }
  if (!controllerAttached.current && !starting) {
    controllerAttached.current = true
    if (initialTrustInterruptedIntro.current) {
      introStartedAt.current = Date.now()
      initialTrustInterruptedIntro.current = false
    }
  }
  const resolveUpdate = useCallback((): Promise<string | undefined> => {
    updateTask.current ??= checkForUpdate()
    return updateTask.current
  }, [checkForUpdate])
  useEffect(() => {
    if (!config || developmentCheckout) return
    let active = true
    void resolveUpdate().then(
      (version) => {
        if (!active) return
        setAvailableUpdate(version)
        setUpdateStatus(version ? 'available' : 'current')
      },
      () => {
        if (active) setUpdateStatus('error')
      }
    )
    return (): void => {
      active = false
    }
  }, [config, developmentCheckout, resolveUpdate])
  useEffect(() => {
    setupBridge.request = (change): void => {
      if (config) {
        if (change && phase === 'setup') {
          heldReload.current = change
        } else if (change) {
          setPhase('chat')
          onSetupComplete(0, true, change)
        } else {
          setPhase('setup')
        }
      }
    }
    return (): void => {
      setupBridge.request = (): void => {}
    }
  }, [config, onSetupComplete, phase, setupBridge])
  function finishSetup(exitCode: 0 | 130, changed: boolean, launch?: ChatLaunch): void {
    setPhase(exitCode === 130 && starting ? 'cancelled' : 'chat')
    const held = heldReload.current
    heldReload.current = undefined
    // A changed setup starts a new agent anyway.
    if (held && !changed) onSetupComplete(0, true, held)
    else onSetupComplete(exitCode, changed, launch)
  }

  if (phase === 'setup') {
    if (!config) {
      throw new Error('Setup requires a config store.')
    }
    if (!developmentCheckout && availableUpdate && config.snapshot().settings.updatePrompts && !updateDismissed) {
      return (
        <ThemeProvider settings={config.snapshot().settings}>
          <MessageFirst composer={composer}>
            <UpdatePrompt
              version={availableUpdate}
              manageMouseMotion
              onUpdate={onUpdateRequested}
              onExit={(exitCode) => {
                setPhase('cancelled')
                onExitSetup(exitCode)
              }}
              onLater={() => setUpdateDismissed(true)}
              onDisable={async () => {
                await config.setSettings({ updatePrompts: false })
                setUpdateDismissed(true)
                return true
              }}
            />
          </MessageFirst>
        </ThemeProvider>
      )
    }
    const snapshot = config.snapshot()
    const providerSetupModel = providerSetup?.model()
    const hasSavedHarness = !config.needsSetup() || snapshot.agentProject !== undefined
    const escapeHint = !starting
      ? 'Esc to return to chat'
      : hasSavedHarness
        ? `Esc to launch ${snapshot.agentProject ? basename(snapshot.agentProject) : snapshot.profile.name}`
        : 'Esc to open chat'
    return (
      <MessageFirst composer={composer}>
        <SetupWizard
          config={config}
          deferred
          escapeHint={sanitizeTerminalText(escapeHint)}
          {...(!controllerAttached.current && introStartedAt.current !== undefined
            ? { introStartedAt: introStartedAt.current }
            : {})}
          checkForUpdate={resolveUpdate}
          {...(providerSetup ? { providerOnly: true } : {})}
          {...(providerSetupModel ? { initialModel: providerSetupModel } : {})}
          onComplete={(change) => finishSetup(0, true, change)}
          onCancel={(exitCode) => finishSetup(exitCode, false)}
        />
      </MessageFirst>
    )
  }
  if (phase === 'cancelled') {
    return null
  }
  const settings = config?.snapshot().settings ?? DEFAULT_CHAT_SETTINGS
  if (trustRequest) {
    return (
      <ThemeProvider settings={settings}>
        <McpTrustPrompt request={trustRequest} composer={composer} />
      </ThemeProvider>
    )
  }
  const entranceFade = !deckShown.current
  deckShown.current = true
  const introStart = introStartedAt.current !== undefined ? { introStartedAt: introStartedAt.current } : {}
  if (starting || startupContent !== undefined) {
    return (
      <MessageFirst
        key={startupContent === undefined ? 'waiting' : 'asking'}
        composer={composer}
        asks={startupContent !== undefined}
      >
        <StartupScreen
          snapshot={controller.getSnapshot()}
          {...(startupContent === undefined ? {} : { startupContent })}
          entranceFade={entranceFade}
          input=""
          cursor={0}
          terminalWidth={columns}
          terminalHeight={rows}
          {...introStart}
        />
      </MessageFirst>
    )
  }
  return (
    <ChatApp
      controller={controller}
      composer={composer}
      {...(openProject ? { openProject } : {})}
      {...(runCommand ? { runCommand } : {})}
      entranceFade={entranceFade}
      {...(availableUpdate ? { availableUpdate } : {})}
      updateStatus={updateStatus}
      developmentCheckout={developmentCheckout}
      promptForUpdate={promptForUpdate && !updateDismissed && (config?.snapshot().settings.updatePrompts ?? true)}
      onDismissUpdate={() => setUpdateDismissed(true)}
      onRequestUpdate={onUpdateRequested}
      {...introStart}
    />
  )
}
