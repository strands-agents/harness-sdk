import { SDK_LANGUAGES, SDK_LANGUAGE_LABELS, type SdkLanguage } from './languages'
import { buildProductContentMarkdown, getProductContent } from './product-content'
import { siteLink } from '../util/links'

interface LandingLink {
  label: string
  href: string
}

interface HarnessLanding {
  name: string
  headline: string
  description: string
  quickstart: string
  exampleTitle: string
  exampleDescription: string
  install: Record<SdkLanguage, string>
  examples: Record<SdkLanguage, string>
  features: (LandingLink & { category: string; title: string; description: string })[]
  nextSteps: LandingLink[]
}

const sdkDocs = '/docs/user-guide/sdk/'
const harnessDocs = '/docs/user-guide/harness/'

export const HARNESS_LANDINGS = {
  harness: {
    name: 'Strands harness',
    headline: 'Start with a complete agent',
    description: 'Run with benchmarked defaults. Tune tools, context, and memory.',
    quickstart: `${harnessDocs}quickstart/`,
    exampleTitle: 'Run your first agent',
    exampleDescription:
      'Create a working agent with one import. The harness has a system prompt, shell and file tools, and web access already configured.',
    install: {
      python: 'pip install strands-harness',
      typescript: 'npm install @strands-agents/harness',
      rust: 'cargo add strands-harness strands && cargo add tokio --features macros,rt-multi-thread',
    },
    examples: {
      python: `from strands_harness import create_harness

agent = create_harness()
agent("Summarize what this repository does.")`,
      typescript: `import { createHarness } from '@strands-agents/harness'

const agent = await createHarness()
await agent.invoke('Summarize what this repository does.')`,
      rust: `use strands_harness::{HarnessAgentOptions, create_harness};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = create_harness(HarnessAgentOptions::default()).await?;
    agent.invoke("Summarize what this repository does.").await?;
    agent.shutdown().await
}`,
    },
    features: [
      {
        category: 'Tools',
        title: 'Work with files and the web',
        description: 'Read and edit files, run shell commands, and use web access to research a task.',
        label: 'Explore built-in tools',
        href: `${harnessDocs}tools/shell-and-files/`,
      },
      {
        category: 'Context',
        title: 'Manage long-running context',
        description: 'Move bulky tool results out of the context window and cache parts of requests that repeat.',
        label: 'Explore context management',
        href: `${harnessDocs}configure/context-and-caching/`,
      },
      {
        category: 'Sessions',
        title: 'Resume work across runs',
        description:
          'Resume a conversation by session ID. The agent uses long-term memory to recall facts across conversations.',
        label: 'Explore sessions',
        href: `${harnessDocs}configure/sessions/`,
      },
    ],
    nextSteps: [
      { label: 'Run the quickstart', href: `${harnessDocs}quickstart/` },
      { label: 'Configure the harness', href: `${harnessDocs}reference/configuration/` },
      { label: 'Explore the Harness SDK', href: '/harness-sdk/' },
    ],
  },
  'harness-sdk': {
    name: 'Strands Harness SDK',
    headline: 'Build your own agent harness',
    description:
      'Start with the agent loop. Choose the model, tools, memory, and context management your application needs.',
    quickstart: `${sdkDocs}quickstart/overview/`,
    exampleTitle: 'Start with the agent loop',
    exampleDescription:
      'Choose a model and register a custom tool. The agent can call it to convert Celsius to Fahrenheit.',
    install: {
      python: 'pip install strands-agents',
      typescript: 'npm install @strands-agents/sdk zod',
      rust: 'cargo add strands && cargo add tokio --features macros,rt-multi-thread',
    },
    examples: {
      python: `from strands import Agent, tool

@tool
def to_fahrenheit(celsius: float) -> float:
    """Convert Celsius to Fahrenheit."""
    return celsius * 1.8 + 32

agent = Agent(
    model="global.anthropic.claude-sonnet-4-6",
    tools=[to_fahrenheit],
)
agent("Convert 20 degrees Celsius using the tool.")`,
      typescript: `import { Agent, tool } from '@strands-agents/sdk'
import { z } from 'zod'

const toFahrenheit = tool({
  name: 'to_fahrenheit',
  description: 'Convert Celsius to Fahrenheit.',
  inputSchema: z.object({ celsius: z.number() }),
  callback: ({ celsius }) => celsius * 1.8 + 32,
})

const agent = new Agent({
  model: 'global.anthropic.claude-sonnet-4-6',
  tools: [toFahrenheit],
})
await agent.invoke('Convert 20 degrees Celsius using the tool.')`,
      rust: `use strands::models::bedrock::BedrockModel;
use strands::{Agent, tool};

#[tool(description = "Convert Celsius to Fahrenheit.")]
async fn to_fahrenheit(celsius: f64) -> f64 {
    celsius * 1.8 + 32.0
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-4-6")
        .build();
    let mut agent = Agent::builder()
        .model(model)
        .tools([ToFahrenheit])
        .build()?;
    agent
        .invoke("Convert 20 degrees Celsius using the tool.")
        .await?;
    agent.shutdown().await
}`,
    },
    features: [
      {
        category: 'Models',
        title: 'Choose a model provider',
        description: 'Connect the agent loop to a model provider that fits your application.',
        label: 'Explore model providers',
        href: `${sdkDocs}model-providers/`,
      },
      {
        category: 'Tools',
        title: 'Give the agent tools',
        description: 'Write custom tools, attach MCP tools, or use existing integrations.',
        label: 'Explore tools',
        href: `${sdkDocs}tools/`,
      },
      {
        category: 'Memory',
        title: 'Add long-term memory',
        description: 'Store and recall information across sessions using a memory store you choose.',
        label: 'Explore memory',
        href: `${sdkDocs}memory/overview/`,
      },
    ],
    nextSteps: [
      { label: 'Run the quickstart', href: `${sdkDocs}quickstart/overview/` },
      { label: 'Deploy to production', href: `${sdkDocs}deploy/operating-agents-in-production/` },
      { label: 'Explore Strands harness', href: '/harness/' },
    ],
  },
} satisfies Record<string, HarnessLanding>

export type HarnessProduct = keyof typeof HARNESS_LANDINGS

export async function buildHarnessLandingMarkdown(project: HarnessProduct, headingLevel: 1 | 2 = 1) {
  const page = HARNESS_LANDINGS[project]
  const heading = '#'.repeat(headingLevel)
  const level = `${heading}#`
  const content = await getProductContent(project)
  const nextSteps = page.nextSteps.map(({ label, href }) => `- [${label}](${siteLink(href)})`)
  return [
    `${heading} ${page.name}`,
    '',
    page.description,
    '',
    `${level} ${page.exampleTitle}`,
    '',
    page.exampleDescription,
    '',
    ...SDK_LANGUAGES.flatMap((language) => [
      `${level}# ${SDK_LANGUAGE_LABELS[language]}`,
      '',
      '```sh',
      page.install[language],
      '```',
      '',
      `\`\`\`${language}`,
      page.examples[language],
      '```',
      '',
    ]),
    `${level} Capabilities`,
    '',
    ...page.features.map(
      ({ title, description, label, href }) => `- **${title}.** ${description} [${label}](${siteLink(href)}).`
    ),
    '',
    ...buildProductContentMarkdown(content, headingLevel + 1),
    `${level} Start with ${page.name}`,
    '',
    ...nextSteps,
    '',
  ].join('\n')
}
