# Harness Python v0.5.0

Released 2026-11-23
Release: https://github.com/strands-agents/harness-sdk/releases/tag/harness-python/v0.5.0 · Package: https://pypi.org/project/strands-harness/0.5.0/

## Features
- default to Claude Opus 5.5 on Anthropic's Bedrock client [model] (https://github.com/strands-agents/harness-sdk/pull/4683)
- offload conditions decide granularity (python) [context] (https://github.com/strands-agents/harness-sdk/pull/6101)
- vend the todos plugin in the SDK and deprecate the harness built-in [context, harness, catalog] (https://github.com/strands-agents/harness-sdk/pull/6084)
- serve web\_search from AgentCore InvokeWebSearch on Bedrock (py + ts) [tool, harness] (https://github.com/strands-agents/harness-sdk/pull/5997)

## Fixes
- give the sandbox shell probe 30 seconds [server, harness] (https://github.com/strands-agents/harness-sdk/pull/6128)
- add GPT-6.2 Astra and Sol model info (py + ts) [model] (https://github.com/strands-agents/harness-sdk/pull/6265)
- stop defaulting to Llama 3.2, which reached end of life on Bedrock [model, harness] (https://github.com/strands-agents/harness-sdk/pull/6421)

## Other
- record the process list before a hung Windows test run is killed [cli] (https://github.com/strands-agents/harness-sdk/pull/6131)
- cap the test job at 30 minutes and tolerate artifact upload failures (https://github.com/strands-agents/harness-sdk/pull/6130)
- split the Windows test leg into two shards [cli] (https://github.com/strands-agents/harness-sdk/pull/6132)
- run the SDK and harness suites when shared/ changes (https://github.com/strands-agents/harness-sdk/pull/6135)
