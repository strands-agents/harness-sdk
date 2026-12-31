import { createElement, type ReactElement } from 'react'
import { Box } from 'ink'
import { useTerminalInput } from '../ui/input.js'
import { Text, useTheme } from '../ui/theme.js'
import type { StartupScreen } from '../ui/run.js'
import { sanitizeTerminalText } from '../terminal/text.js'

interface WorkspaceTrustPromptProps {
  directory: string
  entrypoint: string
  onAnswer(trusted: boolean): void
}

function WorkspaceTrustPrompt({ directory, entrypoint, onAnswer }: WorkspaceTrustPromptProps): ReactElement {
  const { accent } = useTheme()
  useTerminalInput((character, key) => {
    const answer = character.toLowerCase()
    if (answer === 'y') onAnswer(true)
    else if (answer === 'n' || key.escape || key.return) onAnswer(false)
  })
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold color={accent}>
        Trust this dev workspace?
      </Text>
      <Text dimColor>{sanitizeTerminalText(`Workspace: ${directory}`)}</Text>
      <Text dimColor>{sanitizeTerminalText(`Harness: ${entrypoint}`)}</Text>
      <Text>Its workspace file is new or changed since strands dev last created or trusted it.</Text>
      <Text>Trusting it lets strands dev build and run its harness and apply its settings and permissions.</Text>
      <Text> </Text>
      <Text dimColor>y trust · n / Enter cancel</Text>
    </Box>
  )
}

export const askWorkspaceTrust = (screen: StartupScreen, directory: string, entrypoint: string): Promise<boolean> => {
  screen.signal.throwIfAborted()
  return new Promise((resolve) => {
    const answer = (trusted: boolean): void => {
      screen.signal.removeEventListener('abort', cancel)
      screen.show(undefined, 'Preparing local workspace…')
      resolve(trusted)
    }
    const cancel = (): void => answer(false)
    screen.signal.addEventListener('abort', cancel, { once: true })
    screen.show(
      createElement(WorkspaceTrustPrompt, { directory, entrypoint, onAnswer: answer }),
      'Trust this workspace?'
    )
  })
}
