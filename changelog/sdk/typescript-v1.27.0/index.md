# SDK TypeScript v1.27.0

Released 2026-11-27
Release: https://github.com/strands-agents/harness-sdk/releases/tag/typescript/v1.27.0 · Package: https://www.npmjs.com/package/@strands-agents/sdk/v/1.27.0

## Features
- graduate out of experimental and rename stash to archive (TS) [context, devx] (https://github.com/strands-agents/harness-sdk/pull/6386)
- add opt-in cancel\_background\_tasks / cancelBackgroundTasks to agent.cancel() [async, agent] (https://github.com/strands-agents/harness-sdk/pull/6046)
- add dynamic tool loading [context, model, tool] (https://github.com/strands-agents/harness-sdk/pull/5699)
- stop running shell and python\_repl commands on agent.cancel() [server, agent] (https://github.com/strands-agents/harness-sdk/pull/6413)
- summarize with the agent's model instead of aux\_model [context] (https://github.com/strands-agents/harness-sdk/pull/6412)
- click to zoom docs images (https://github.com/strands-agents/harness-sdk/pull/6529)
- opt in to token usage on model spans only (Python and TypeScript) [otel] (https://github.com/strands-agents/harness-sdk/pull/6539)
- centred docs layout with automatically wider tables and images (https://github.com/strands-agents/harness-sdk/pull/6439)
- add HttpDecisionModel for any System One HTTP server [decisions] (https://github.com/strands-agents/harness-sdk/pull/6395)
- place cache points for GPT-5.6+ on Converse, falling back to implicit caching [model] (https://github.com/strands-agents/harness-sdk/pull/6548)
- add acceptedMimeTypes to model info and omit unaccepted media in ModelProxy [model] (https://github.com/strands-agents/harness-sdk/pull/6585)

## Fixes
- place the Vercel conversation cache point on tool-result turns in a tool loop [model] (https://github.com/strands-agents/harness-sdk/pull/6199)
- cache the system prompt on GPT-6.2 through the Responses API [model] (https://github.com/strands-agents/harness-sdk/pull/6396)
- resolve removal spans by identity after awaiting (py + ts) [async, context] (https://github.com/strands-agents/harness-sdk/pull/6391)
- resolve OpenAI dated snapshot ids to their model [model] (https://github.com/strands-agents/harness-sdk/pull/6497)
- preserve configured MCP client tool order [mcp, model] (https://github.com/strands-agents/harness-sdk/pull/6536)
- fetch upstream content from main (https://github.com/strands-agents/harness-sdk/pull/6485)
- cache the conversation when a non-PDF document leads the last user message [model] (https://github.com/strands-agents/harness-sdk/pull/6538)
- keep Responses reasoning across stateless turns [model] (https://github.com/strands-agents/harness-sdk/pull/6604)
- keep Claude and Gemini signed reasoning with its vendor [model] (https://github.com/strands-agents/harness-sdk/pull/6608)
- send Responses tool outputs before user text in the same message [model] (https://github.com/strands-agents/harness-sdk/pull/6610)

## Other
- bump astral-sh/setup-uv from 10.0.1 to 10.4.0 (https://github.com/strands-agents/harness-sdk/pull/6473)
- document SDK lifecycle and harness defaults [harness] (https://github.com/strands-agents/harness-sdk/pull/6534)
- add DEFAULTS.md, the bar for changing default behavior (https://github.com/strands-agents/harness-sdk/pull/6318)
