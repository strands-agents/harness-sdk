import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({
  instructions: 'Research the goal, fetch sources, cite them.',
})

await agent.invoke('Summarize recent advances in solid-state batteries from Wikipedia.')
