# SDK Python v1.68.0

Released 2026-11-27
Release: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.68.0 · Package: https://pypi.org/project/strands-agents/1.68.0/

## Features
- add acceptedMimeTypes to model info and omit unaccepted media in ModelProxy [model] (https://github.com/strands-agents/harness-sdk/pull/6585)
- add a Dogwood authorization handler (python) [interventions] (https://github.com/strands-agents/harness-sdk/pull/6586)
- place cache points for GPT-5.6+ on Converse, falling back to implicit caching (Python) [model] (https://github.com/strands-agents/harness-sdk/pull/6607)

## Fixes
- interrupt retry backoff on cancellation [model, agent] (https://github.com/strands-agents/harness-sdk/pull/6577)
- cache the conversation when a non-PDF document leads the last user message [model] (https://github.com/strands-agents/harness-sdk/pull/6538)
- keep Responses reasoning across stateless turns [model] (https://github.com/strands-agents/harness-sdk/pull/6604)
- use provider-safe structured output name [model, interventions] (https://github.com/strands-agents/harness-sdk/pull/6605)
- declare model\_state and dynamic\_trailing\_blocks on Model.stream() [devx, model] (https://github.com/strands-agents/harness-sdk/pull/4208)
- keep Claude and Gemini signed reasoning with its vendor [model] (https://github.com/strands-agents/harness-sdk/pull/6608)
- send Responses tool outputs before user text in the same message [model] (https://github.com/strands-agents/harness-sdk/pull/6610)

## Other
- document SDK lifecycle and harness defaults [harness] (https://github.com/strands-agents/harness-sdk/pull/6534)
- add DEFAULTS.md, the bar for changing default behavior (https://github.com/strands-agents/harness-sdk/pull/6318)
