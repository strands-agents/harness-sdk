import type { ProductLandingPage } from '../product-landing'

const docs = '/docs/user-guide/stash/'

export default {
  slug: 'stash',
  name: 'Strands Stash',
  headline: 'Give agents context as files',
  description:
    'Mount memory, knowledge bases, and tool results in one workspace. Agents read the files they need as they work.',
  quickstart: `${docs}quickstart/`,
  install: 'npm install -g @strands-agents/stash',
  exampleTitle: 'Set up a context mount',
  exampleDescription: 'Save this as stash.toml. Follow the quickstart to create the mount and connect it to Codex.',
  example: {
    language: 'toml',
    source: `mount_point = "/tmp/ops-context"
harnesses = ["codex"]`,
  },
  features: [
    {
      category: 'Sources',
      title: 'Bring sources into one workspace',
      description:
        'Connect memory, knowledge bases, or MCP servers. Each source gets a folder and a guide to what it holds.',
      label: 'Connect sources',
      href: `${docs}guides/connect-sources/`,
    },
    {
      category: 'Context',
      title: 'Read large results on demand',
      description: 'Give the agent a preview and a file path for large results so it can read the part it needs.',
      label: 'Explore progressive disclosure',
      href: `${docs}capabilities/progressive-disclosure/`,
    },
    {
      category: 'Memory',
      title: 'Keep notes across sessions',
      description:
        'Store notes in local memory so the agent can find earlier work after compaction or in a later session.',
      label: 'Explore local memory',
      href: `${docs}capabilities/local-memory/`,
    },
  ],
  nextSteps: [
    { label: 'Run the quickstart', href: `${docs}quickstart/` },
    { label: 'Connect a context source', href: `${docs}guides/connect-sources/` },
    { label: 'Find your agent integration', href: `${docs}integrations/harnesses/` },
  ],
} satisfies ProductLandingPage
