import { A2AAgent } from '@strands-agents/sdk/a2a'
import { makeA2AClient } from '@strands-agents/sdk/vended-tools/a2a-client'

const url = process.env.A2A_BUNDLE_URL
const card = await (await fetch(`${url}/.well-known/agent-card.json`)).json()
const result = await new A2AAgent({ url }).invoke('ping')
console.log(
  JSON.stringify({ card: card.name, tool: makeA2AClient({ allowedEndpoints: [url] }).name, answer: result.toString() })
)
