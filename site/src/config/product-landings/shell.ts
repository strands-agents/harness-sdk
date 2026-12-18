import type { ProductLandingPage } from '../product-landing'

const docs = '/docs/user-guide/shell/'

export default {
  slug: 'shell',
  name: 'Strands Shell',
  headline: 'Give your agent a sandboxed shell',
  description:
    'Run a fast, Bourne-compatible shell in your app’s own process. Choose which files, URLs, and credentials it can use.',
  quickstart: `${docs}quickstart/`,
  install: 'pip install strands-shell',
  exampleTitle: 'Connect the shell over MCP',
  exampleDescription:
    'Add this configuration to your MCP client, then ask your agent to print “ready” using the sandboxed shell.',
  example: {
    language: 'json',
    source: JSON.stringify({ mcpServers: { shell: { command: 'strands-shell', args: ['--mcp'] } } }, null, 2),
  },
  features: [
    {
      category: 'Files',
      title: 'Limit access to selected directories',
      description: 'Bind specific host directories into the sandbox. A copy bind keeps writes off the live filesystem.',
      label: 'Configure file access',
      href: `${docs}configuration/#binds`,
    },
    {
      category: 'Network',
      title: 'Control outbound requests',
      description: 'Allow the URLs your workflow needs and configure credentials for specific destinations.',
      label: 'Configure network access',
      href: `${docs}configuration/#network-access`,
    },
    {
      category: 'Tools',
      title: 'Run commands and edit files',
      description: 'Connect over MCP or embed the shell in a Python or Node.js application.',
      label: 'Browse the shell reference',
      href: `${docs}reference/`,
    },
  ],
  nextSteps: [
    { label: 'Run the quickstart', href: `${docs}quickstart/` },
    { label: 'Configure the sandbox', href: `${docs}configuration/` },
    { label: 'Read the security model', href: `${docs}security/` },
  ],
} satisfies ProductLandingPage
