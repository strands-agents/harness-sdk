import pythonExample from '../../content/docs/user-guide/evals-sdk/landing-example.py?raw'
import type { ProductLandingPage } from '../product-landing'

const docs = '/docs/user-guide/evals-sdk/'

export default {
  slug: 'evals',
  name: 'Strands Evals',
  headline: 'Know how well your agent works',
  description: 'Validate and red team agents before deployment. Monitor production traces for failures.',
  quickstart: `${docs}quickstart/`,
  install: 'pip install strands-agents-evals',
  exampleTitle: 'Check an agent response',
  exampleDescription:
    'Strands Evals supports Python 3.10 and later. This deterministic check passes when the recorded answer contains Paris.',
  example: { language: 'python', source: pythonExample.trim() },
  features: [
    {
      category: 'Score',
      title: 'Measure output and tool use',
      description:
        'Use exact checks for objective criteria and model-based evaluators for qualities such as helpfulness.',
      label: 'Explore evaluators',
      href: `${docs}evaluators/`,
    },
    {
      category: 'Simulate',
      title: 'Exercise multi-turn behavior',
      description: 'Simulate how users respond and how tools behave so you can evaluate more than a single answer.',
      label: 'Explore simulators',
      href: `${docs}simulators/`,
    },
    {
      category: 'Diagnose',
      title: 'Trace failures to their cause',
      description: 'Detect failures in an agent run and inspect the steps that contributed to them.',
      label: 'Explore detectors',
      href: `${docs}detectors/`,
    },
  ],
  nextSteps: [
    { label: 'Run the quickstart', href: `${docs}quickstart/` },
    { label: 'See how evaluation works', href: `${docs}how-evaluation-works/` },
    { label: 'Run evaluations from the CLI', href: `${docs}cli/` },
  ],
} satisfies ProductLandingPage
