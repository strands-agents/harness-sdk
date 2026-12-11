# Harness CLI v0.4.0

Released 2026-11-19
Release: https://github.com/strands-agents/harness-sdk/releases/tag/harness-cli/v0.4.0 · Package: https://www.npmjs.com/package/@strands-agents/cli/v/0.4.0

## Fixes
- bump mistral-large-latest context window to 1,048,576 [model] (https://github.com/strands-agents/harness-sdk/pull/6104)

## Other
- bump actions/setup-python from 7.0.0 to 7.1.0 (https://github.com/strands-agents/harness-sdk/pull/6047)
- give the subagent follow-up test 20 seconds [cli] (https://github.com/strands-agents/harness-sdk/pull/6129)
- record the process list before a hung Windows test run is killed [cli] (https://github.com/strands-agents/harness-sdk/pull/6131)
- cap the test job at 30 minutes and tolerate artifact upload failures (https://github.com/strands-agents/harness-sdk/pull/6130)
- split the Windows test leg into two shards [cli] (https://github.com/strands-agents/harness-sdk/pull/6132)
- run the SDK and harness suites when shared/ changes (https://github.com/strands-agents/harness-sdk/pull/6135)
- read the region from Anthropic's Bedrock client in the Python worker tests [model, cli] (https://github.com/strands-agents/harness-sdk/pull/6366)
