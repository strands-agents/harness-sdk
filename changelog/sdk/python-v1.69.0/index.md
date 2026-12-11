# SDK Python v1.69.0

Released 2026-12-03
Release: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.69.0 · Package: https://pypi.org/project/strands-agents/1.69.0/

## Features
- send searchResult blocks and replay their citations (python) [model] (https://github.com/strands-agents/harness-sdk/pull/6652)
- add amazon.ergo-1.0 model info and harness effort levels [model] (https://github.com/strands-agents/harness-sdk/pull/6675)

## Fixes
- map structured\_output 429s to ModelThrottledException [model] (https://github.com/strands-agents/harness-sdk/pull/5998)
- report max\_tokens for a non-streamed tool call cut off by the token limit [model] (https://github.com/strands-agents/harness-sdk/pull/5619)
- keep the current request through mid-loop summarization (Python) [context] (https://github.com/strands-agents/harness-sdk/pull/6611)

## Other
- move integration tests off gemini-2.5-flash (py + ts) [model] (https://github.com/strands-agents/harness-sdk/pull/6654)
- add the Rust SDK and harness documentation [language] (https://github.com/strands-agents/harness-sdk/pull/6663)
- test releases on Linux only (https://github.com/strands-agents/harness-sdk/pull/6664)
- parametrize stream\_messages system prompt content cases [agent] (https://github.com/strands-agents/harness-sdk/pull/6491)
- cache builds and drop debug info in the Rust test job (https://github.com/strands-agents/harness-sdk/pull/6681)
