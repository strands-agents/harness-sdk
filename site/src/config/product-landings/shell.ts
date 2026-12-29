import type { ProductLandingPage } from '../product-landing'

const docs = '/docs/user-guide/shell/'

export default {
  slug: 'shell',
  name: 'Strands Shell',
  headline: 'Give your agent a sandboxed shell',
  description: 'Run commands inside your app. Choose which files, URLs, and credentials the shell can use.',
  quickstart: `${docs}quickstart/`,
  install: 'pip install strands-shell',
  exampleTitle: 'Connect the shell over MCP',
  exampleDescription:
    'Add this configuration to your MCP client to give your agent shell and file tools in an in-memory sandbox.',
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
      label: 'Connect the MCP server',
      href: `${docs}mcp-server/`,
    },
  ],
  nextSteps: [
    { label: 'Run the quickstart', href: `${docs}quickstart/` },
    { label: 'Configure the sandbox', href: `${docs}configuration/` },
    { label: 'Read the security model', href: `${docs}security/` },
  ],
} satisfies ProductLandingPage
