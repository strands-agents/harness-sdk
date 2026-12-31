import { LOCAL_COMMANDS, type LocalCommandSpec } from './commands.js'
import type { ChatBackend } from '../../agent/types.js'
import type { ChatPanelRow } from './types.js'
import { newlineKeyLabel } from '../../terminal/keyboard.js'

const CONTROLS = [
  ['Send a message', 'Enter', 'Send your message, or queue it while the harness is working.'],
  [
    'Add a line',
    newlineKeyLabel,
    'Inserts a newline without sending. Shift+Enter needs a terminal that reports it, Option+Enter (Alt+Enter) one that sends Option as Meta, and Ctrl+J works in every terminal.',
  ],
  [
    'Remove a file',
    'Backspace',
    'Delete the name of the file in your message. Or click the ✕ below its preview, or press Tab to reach it and then Enter.',
  ],
  [
    'Queued message actions',
    'Tab / Shift+Tab',
    'Tab reaches the messages that wait: ↑↓ picks one, ←→ a button, Enter runs it, and Esc returns to your draft. With the mouse, click a button. Steer stops the running work and sends the message now.',
  ],
  [
    'Edit queued messages',
    'Alt+↑/↓',
    'Select a queued message with Alt+↑/↓ or click Edit. Enter saves; Esc restores your draft. Click Delete or press Ctrl+D while editing to remove it. Saving empty text also removes it.',
  ],
  [
    'Interrupt or exit',
    'Esc / Ctrl+C',
    'Esc interrupts running work when no panel is open. If messages wait, the first one goes out right away. Otherwise, if no response has appeared yet, your message returns to the prompt with its files, above anything you typed since. Ctrl+C or Ctrl+D cancels busy work, or exits when idle.',
  ],
  [
    'Browse commands',
    '/',
    'Type / to browse commands. ↑/↓ selects, Tab completes, Enter runs a command or completes an argument, and Esc hides suggestions.',
  ],
  [
    'Browse panels',
    'Tab / ↑↓ / Enter',
    'Tab and Shift+Tab go between sections, and ↑/↓ moves in one. ←/→ changes the highlighted row. Enter, Space, or a click opens, chooses, or toggles it. Type or press / to search. Esc clears a search, then closes. The bottom line names the keys that work now; a permission prompt ignores Space.',
  ],
  [
    'Read details',
    '↑↓ / PgUp / PgDn',
    '↑/↓ or the mouse wheel scrolls; Page Up/Down scrolls a page, Home/End jumps to the ends. Esc, Enter, or Backspace goes back.',
  ],
  [
    'Copy text',
    'Click and drag',
    'Click and drag across text, then release to copy. Hold at the top or bottom edge, or turn the wheel, to reach more of the conversation.',
  ],
  [
    'Scroll conversation',
    'Wheel / PgUp / PgDn',
    'Use the mouse wheel or Page Up/Down. Ctrl+↑/↓ scrolls, and Ctrl+Home/End jumps to the ends; Home/End does too while the prompt is empty.',
  ],
] as const

const commandHelp = ({ description, details }: LocalCommandSpec): string =>
  details ? `${description}\n\n${details}` : description

export function helpRows(
  backend: ChatBackend,
  options: {
    sessions: boolean
    skills: boolean
    mcp: boolean
    setup: boolean
    tools: boolean
    export: boolean
    config: boolean
    devCommands?: readonly LocalCommandSpec[]
  }
): ChatPanelRow[] {
  const support: Record<string, boolean> = {
    compact: backend.compact !== undefined,
    clear: backend.clear !== undefined,
    sessions: options.sessions,
    skills: options.skills,
    mcp: options.mcp,
    permissions: backend.permissionStatus !== undefined,
    setup: options.setup,
    tools: options.tools,
    export: options.export,
    config: options.config,
  }
  const managedCommands = new Set(['qq', 'fork', 'agents', 'rename', 'voice', 'file'])
  const tools = backend.info?.().tools
  return [
    ...CONTROLS.map(([label, shortcut, description], index) => ({
      label,
      description: `${typeof shortcut === 'function' ? shortcut() : shortcut}\n${description}`,
      section: 'Controls',
      filter: 'controls',
      value: `help:detail:control:${index}`,
    })),
    ...(options.devCommands ?? []).map((command) => ({
      label: command.usage,
      description: commandHelp(command),
      section: 'Commands',
      filter: 'commands',
      value: `help:detail:command:${command.name}`,
    })),
    ...LOCAL_COMMANDS.map((command) => {
      const available = support[command.name] !== false
      const managed = managedCommands.has(command.name)
      return {
        label: command.usage,
        description: [
          command.description,
          ...(available ? [] : ['Unavailable on this connection.']),
          ...(managed ? ['Use this command in the conversation interface.'] : []),
        ].join('\n'),
        section: 'Commands',
        filter: 'commands',
        value: available && !managed ? `help:command:${command.name}` : `help:detail:command:${command.name}`,
      }
    }),
    ...(tools === undefined || tools.length === 0
      ? [
          {
            label: tools === undefined ? 'Tool list not reported' : 'No registered tools',
            description:
              tools === undefined
                ? 'This connection does not report its available tools. Tools may still be available to the agent.'
                : 'The current agent reports an empty tool list.',
            section: 'Available tools',
            filter: 'tools',
            value: 'help:detail:tools',
          },
        ]
      : tools.map((tool, index) => ({
          label: tool.name,
          description: `${tool.description || 'No description reported.'}\nSource: ${tool.source ?? `${backend.name} (${backend.id}); tool origin not reported`}`,
          section: 'Available tools',
          filter: 'tools',
          value: `help:detail:tool:${index}`,
        }))),
  ]
}
