# Harness TypeScript v0.6.0

Released 2026-11-27
Release: https://github.com/strands-agents/harness-sdk/releases/tag/harness-typescript/v0.6.0 · Package: https://www.npmjs.com/package/@strands-agents/harness/v/0.6.0

## Features
- graduate out of experimental and rename stash to archive (TS) [context, devx] (https://github.com/strands-agents/harness-sdk/pull/6386)
- use manage\_background\_task by default [async, harness] (https://github.com/strands-agents/harness-sdk/pull/6528)
- click to zoom docs images (https://github.com/strands-agents/harness-sdk/pull/6529)
- centred docs layout with automatically wider tables and images (https://github.com/strands-agents/harness-sdk/pull/6439)

## Fixes
- stop defaulting to Llama 3.2, which reached end of life on Bedrock [model, harness] (https://github.com/strands-agents/harness-sdk/pull/6421)
- resolve OpenAI dated snapshot ids to their model [model] (https://github.com/strands-agents/harness-sdk/pull/6497)
- fetch upstream content from main (https://github.com/strands-agents/harness-sdk/pull/6485)

## Other
- use the SDK's vended subagent tool [tool, harness] (https://github.com/strands-agents/harness-sdk/pull/6088)
- bump astral-sh/setup-uv from 10.0.1 to 10.4.0 (https://github.com/strands-agents/harness-sdk/pull/6473)
- drop the dated OpenAI id from the SDK parity tests, with a TODO [model, harness] (https://github.com/strands-agents/harness-sdk/pull/6507)
- document SDK lifecycle and harness defaults [harness] (https://github.com/strands-agents/harness-sdk/pull/6534)
- add DEFAULTS.md, the bar for changing default behavior (https://github.com/strands-agents/harness-sdk/pull/6318)
