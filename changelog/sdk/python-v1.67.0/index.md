# SDK Python v1.67.0

Released 2026-11-25
Release: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.67.0 · Package: https://pypi.org/project/strands-agents/1.67.0/

## Features
- graduate out of experimental and rename stash to archive (python) [context] (https://github.com/strands-agents/harness-sdk/pull/6509)
- summarize with the agent's model instead of aux\_model [context] (https://github.com/strands-agents/harness-sdk/pull/6412)
- per-model usage and a plugin that streams cost estimates (python) [hooks, model, catalog] (https://github.com/strands-agents/harness-sdk/pull/6399)
- accept float shares like 0.7 for context\_utilization (python) [context, devx] (https://github.com/strands-agents/harness-sdk/pull/6498)
- click to zoom docs images (https://github.com/strands-agents/harness-sdk/pull/6529)
- opt in to token usage on model spans only (Python and TypeScript) [otel] (https://github.com/strands-agents/harness-sdk/pull/6539)
- centred docs layout with automatically wider tables and images (https://github.com/strands-agents/harness-sdk/pull/6439)

## Fixes
- place cache points through the litellm provider and stop sending rejected prompt\_cache\_key [model] (https://github.com/strands-agents/harness-sdk/pull/6397)
- resolve OpenAI dated snapshot ids to their model [model] (https://github.com/strands-agents/harness-sdk/pull/6497)
- replay the summary with the tools the agent's last call sent (python) [context, middleware] (https://github.com/strands-agents/harness-sdk/pull/6502)
- load a SKILL.md that starts with a UTF-8 BOM [skills] (https://github.com/strands-agents/harness-sdk/pull/6452)
- type-check @hook methods and allow mypy 2.4 (python) [devx, hooks] (https://github.com/strands-agents/harness-sdk/pull/6543)
- fetch upstream content from main (https://github.com/strands-agents/harness-sdk/pull/6485)

## Other
- bump astral-sh/setup-uv from 10.0.1 to 10.4.0 (https://github.com/strands-agents/harness-sdk/pull/6473)
