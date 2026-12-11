// --8<-- [start:sdk_landing]
import { Agent, tool } from '@strands-agents/sdk'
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
await agent.invoke('Convert 20 degrees Celsius using the tool.')
// --8<-- [end:sdk_landing]
