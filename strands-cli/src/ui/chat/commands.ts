export interface LocalCommandSpec {
  name: string
  usage: string
  description: string
  details?: string
  replacement?: string
  /** Where the cursor goes in the replacement; at its end by default. */
  cursor?: number
}

export const LOCAL_COMMANDS: readonly LocalCommandSpec[] = [
  { name: 'help', usage: '/help', description: 'Browse controls, commands, and the current agent’s tools' },
  { name: 'docs', usage: '/docs', description: 'Open the harness docs in your browser' },
  {
    name: 'qq',
    usage: '/qq <question>',
    description: 'Ask a quick question while the agent works',
    replacement: '/qq ',
  },
  { name: 'context', usage: '/context', description: 'Show context usage' },
  { name: 'compact', usage: '/compact', description: 'Summarize older conversation context' },
  { name: 'clear', usage: '/clear', description: 'Start a fresh conversation' },
  { name: 'tasks', usage: '/tasks', description: 'Show todos and available background tasks' },
  { name: 'model', usage: '/model [model-id]', description: 'Show or switch the active model' },
  { name: 'effort', usage: '/effort [level]', description: 'Show or change the reasoning effort' },
  { name: 'fork', usage: '/fork [request]', description: 'Fork this conversation into an independent agent' },
  { name: 'agents', usage: '/agents', description: 'View and switch between forked conversations' },
  {
    name: 'rename',
    usage: '/rename [name]',
    description: 'Rename the active agent',
  },
  {
    name: 'sessions',
    usage: '/sessions [rename [name]]',
    description: 'Browse, resume, or rename the current saved conversation',
  },
  { name: 'tools', usage: '/tools', description: 'Choose the built-in tools the agent has' },
  { name: 'skills', usage: '/skills', description: 'Browse and run available skills' },
  { name: 'file', usage: '/file [<path>...]', description: 'Attach files to your next message' },
  { name: 'mcp', usage: '/mcp', description: 'Show configured MCP servers and connection state' },
  { name: 'permissions', usage: '/permissions [default|bypass]', description: 'Configure tool approvals' },
  { name: 'voice', usage: '/voice [on|off|status]', description: 'Open the bidirectional voice supervisor' },
  { name: 'settings', usage: '/settings', description: 'Configure the terminal experience' },
  {
    name: 'config',
    usage: '/config [typescript|python]',
    description: 'Preview code or view agent source files',
  },
  { name: 'setup', usage: '/setup', description: 'Configure providers and the default agent' },
  {
    name: 'export',
    usage: '/export [typescript|python <path.zip>]',
    description: 'Export a copy of the agent project',
  },
  { name: 'exit', usage: '/exit', description: 'Exit the CLI' },
]

export const LOCAL_COMMAND_NAMES = new Set(LOCAL_COMMANDS.map((command) => command.name))

export interface CommandAssistance {
  readonly signature?: string
  readonly message?: string
  readonly completions: readonly LocalCommandSpec[]
}

export function commandAssistance(
  input: string,
  actionableCommandToken?: string,
  additionalCommands: readonly LocalCommandSpec[] = [],
  leadingCommands: readonly LocalCommandSpec[] = []
): CommandAssistance | undefined {
  const match = input.match(/^\/([^\s/]*)(?:\s([\s\S]*))?$/)
  if (!match) {
    return undefined
  }
  const notLocal = (command: LocalCommandSpec): boolean => !LOCAL_COMMAND_NAMES.has(command.name.toLowerCase())
  const commands = [...leadingCommands.filter(notLocal), ...LOCAL_COMMANDS, ...additionalCommands.filter(notLocal)]
  const name = (match[1] ?? '').toLowerCase()
  const argument = match[2]
  if (name === 'frog' || name === 'strands' || name === 'party') {
    return { message: "hmm... you've discovered an ancient secret...", completions: [] }
  }
  const unknownCommand = actionableCommandToken ? undefined : { message: 'not found', completions: [] }
  if (argument === undefined) {
    const completions = commands.filter((command) => command.name.toLowerCase().startsWith(name))
    return completions.length > 0 ? { completions } : unknownCommand
  }

  const command = commands.find((candidate) => candidate.name.toLowerCase() === name)
  if (!command) {
    return unknownCommand
  }
  const completions = argumentCompletions(name, argument)
  if (argument.length > 0 && completions.length === 0) {
    return undefined
  }
  return {
    signature: command.usage,
    completions,
  }
}

/** A path such as `/etc/hosts` or an amount such as `$5` begins a message. It is not the name of a command or skill. */
const PATH_OR_AMOUNT = /^(?:\/\S*\/|\$\d[\d.,]*[a-z]?(?![a-z\d]|-[a-z]))/i

/** A name in a message that runs something, and its place in the text. */
export interface CommandToken {
  readonly token: string
  readonly start: number
  readonly end: number
}

/** A code block, also one that is still open, or code within a line. */
const CODE = /^[ \t]*(```|~~~)[^`\n]*$[^]*?(?:^[ \t]*\1|(?![^]))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)/gm

/** The text with its code blanked out, at the same length. */
export function maskCode(text: string): string {
  return text.replace(CODE, (code) => '`'.repeat(code.length))
}

/** Every `/name` and `$name` of a skill in the text. A path, code, or a slash inside a word names none. */
export function skillTokens(text: string, isSkill: (token: string) => boolean): CommandToken[] {
  return [...maskCode(text).matchAll(/(?<![^\s(])[/$]\S+/g)].flatMap(({ 0: word, index: start }) => {
    const token = [word, word.replace(/[.,;:!?…'"’”)\]}]+$/u, '')].find(
      (name) => !PATH_OR_AMOUNT.test(name) && isSkill(name)
    )
    return token ? [{ token, start, end: start + token.length }] : []
  })
}

export function isCommand(input: string): boolean {
  const text = input.trimStart()
  return /^[!/$]/.test(text) && !PATH_OR_AMOUNT.test(text)
}

/** Whether attached files go with the text: they do with a message and a skill, not with another command. */
export function takesFiles(input: string): boolean {
  if (!isCommand(input)) return true
  const name = parseCommandInvocation(input.trim())?.name.toLowerCase()
  return name !== undefined && !LOCAL_COMMAND_NAMES.has(name)
}

/** A `/file` at the end of a message, with the text before it, which stays in the message box. */
export function fileCommandAtEnd(input: string): { before: string; argument: string } | undefined {
  const [, before, argument = ''] = /^([^]*\s)\/file(?:[ \t]+(\S.*)?)?$/iu.exec(input) ?? []
  return before?.trim() && takesFiles(input) ? { before, argument } : undefined
}

export function parseCommandInvocation(
  input: string
): { prefix: '/' | '$'; name: string; token: string; argument: string } | undefined {
  const match = input.match(/^([/$])([^\s]+)(?:\s+([\s\S]*))?$/)
  if (!match?.[1] || !match[2] || PATH_OR_AMOUNT.test(input)) {
    return undefined
  }
  const prefix = match[1] as '/' | '$'
  return {
    prefix,
    name: match[2],
    token: `${prefix}${match[2]}`,
    argument: (match[3] ?? '').trim(),
  }
}

function argumentCompletions(command: string, argument: string): readonly LocalCommandSpec[] {
  switch (command) {
    case 'voice':
      return valueCompletions(command, argument, [
        ['on', 'Start the voice session'],
        ['off', 'Stop the voice session'],
        ['status', 'Show voice controls'],
      ])
    case 'permissions':
      return valueCompletions(command, argument, [
        ['default', 'Ask according to the configured policy'],
        ['bypass', 'Allow tool calls without prompting'],
      ])
    case 'sessions':
      return valueCompletions(command, argument, [['rename', 'Rename the current saved session']])
    case 'config':
      return valueCompletions(command, argument, [
        ['typescript', 'View the TypeScript createHarness source'],
        ['python', 'View the Python create_harness source'],
      ])
    default:
      return []
  }
}

function valueCompletions(
  command: string,
  argument: string,
  values: readonly (readonly [value: string, description: string])[]
): readonly LocalCommandSpec[] {
  const prefix = argument.trim().toLowerCase()
  if (!prefix) {
    return []
  }
  return values
    .filter(([value]) => value.startsWith(prefix))
    .map(([value, description]) => ({
      name: value,
      usage: value,
      description,
      replacement: `/${command} ${value} `,
    }))
}

export function unquote(value: string): string {
  if (value.length < 2) {
    return value
  }
  const first = value[0]
  const last = value.at(-1)
  if (first === '"' && last === '"') {
    const inner = value.slice(1, -1)
    let result = ''
    for (let index = 0; index < inner.length; index++) {
      const character = inner[index]!
      const next = inner[index + 1]
      if (character === '\\' && (next === '\\' || next === '"')) {
        result += next
        index++
      } else {
        result += character
      }
    }
    return result
  }
  return first === "'" && last === "'" ? value.slice(1, -1) : value
}
