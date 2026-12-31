---
sdk: sdk
language: python
version: "1.72.0"
tag: python/v1.72.0
date: 2026-12-31
releaseUrl: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.72.0
packageUrl: https://pypi.org/project/strands-agents/1.72.0/
entries:
  - { type: test, breaking: false, scope: integ, areas: [model], title: "run gpt-6.1-terra at high effort in the model switch reasoning tests", pr: 7511, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7511", commit: "8c9ff52", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/8c9ff52", author: strandly-the-agent }
  - { type: feat, breaking: false, scope: python, areas: [interventions], title: "add namespace option to Cedar authorization", pr: 7243, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7243", commit: "7d0e74a", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/7d0e74a", author: Unshure }
  - { type: refactor, breaking: false, scope: bidi, areas: [model, bidirectional-streaming], title: "move OpenAI Realtime to the OpenAI client", pr: 7176, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7176", commit: "cbf09d2", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/cbf09d2", author: pgrayy }
  - { type: docs, breaking: false, scope: agents, areas: [community], title: "require Human Overview on PRs, prompt summary as fallback", pr: 7571, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7571", commit: "e3dc815", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/e3dc815", author: Unshure }
  - { type: fix, breaking: false, scope: bidi, areas: [bidirectional-streaming], title: "clean up after a failed start", pr: 7589, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7589", commit: "10fb725", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/10fb725", author: pgrayy }
  - { type: other, breaking: false, scope: null, areas: [community], title: "pass the parsed run to strands-finalize as job outputs", pr: 7624, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7624", commit: "32b1950", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/32b1950", author: pgrayy }
  - { type: test, breaking: false, scope: bidi, areas: [bidirectional-streaming, persistence], title: "take the direct tool call checkpoint with save_snapshot", pr: 7633, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7633", commit: "e038e23", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/e038e23", author: pgrayy }
  - { type: docs, breaking: false, scope: site, areas: [], title: "move Strands Decider docs to /docs/user-guide/strands-decider", pr: 7597, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7597", commit: "f1ae606", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/f1ae606", author: Unshure }
  - { type: fix, breaking: false, scope: multiagent, areas: [multiagent], title: "clear Swarm shared context at the start of a fresh run", pr: 7630, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7630", commit: "2d31323", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/2d31323", author: Rantax-Shavesh }
  - { type: feat, breaking: false, scope: bidi, areas: [model, bidirectional-streaming], title: "support ElevenLabs Realtime through OpenAIRealtimeModel", pr: 7594, prUrl: "https://github.com/strands-agents/harness-sdk/pull/7594", commit: "ccc1de4", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/ccc1de4", author: pgrayy }
---
