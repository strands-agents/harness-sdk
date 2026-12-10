---
sdk: sdk
language: python
version: "1.42.0"
tag: python/v1.42.0
date: 2026-06-01
releaseUrl: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.42.0
packageUrl: https://pypi.org/project/strands-agents/1.42.0/
entries:
  - { type: chore, breaking: false, scope: null, areas: [community], title: "merge strands-agents/docs into monorepo", pr: 2339, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2339", commit: "cbc72e5", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/cbc72e5", author: zastrowm }
  - { type: fix, breaking: false, scope: tests, areas: [], title: "fix flaky tests to accept string or number", pr: 2319, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2319", commit: "f6c3b57", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/f6c3b57", author: lizradway }
  - { type: chore, breaking: false, scope: null, areas: [], title: "prepare directory layout for monorepo convergence", pr: 2317, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2317", commit: "babc25c", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/babc25c", author: zastrowm }
  - { type: feat, breaking: false, scope: null, areas: [], title: "add endpoint_url parameter to S3SessionManager", pr: 1934, prUrl: "https://github.com/strands-agents/harness-sdk/pull/1934", commit: "e9eba93", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/e9eba93", author: tealgreen0503 }
  - { type: feat, breaking: false, scope: gemini, areas: [model], title: "plumb through cache tokens in metadata events", pr: 2287, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2287", commit: "155239d", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/155239d", author: yatszhash }
  - { type: fix, breaking: false, scope: null, areas: [model], title: "handle None text in message content sanitization", pr: 1920, prUrl: "https://github.com/strands-agents/harness-sdk/pull/1920", commit: "e3c47b3", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/e3c47b3", author: yoppi }
  - { type: chore, breaking: false, scope: null, areas: [], title: "address fast-follow items from docs monorepo merge", pr: 2348, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2348", commit: "de0e950", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/de0e950", author: zastrowm }
  - { type: fix, breaking: false, scope: telemetry, areas: [otel], title: "make MetricsClient singleton thread-safe", pr: 2349, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2349", commit: "ef4ce11", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/ef4ce11", author: gtholpadi }
  - { type: fix, breaking: false, scope: gemini, areas: [model], title: "handle safety-blocked metadata", pr: 2353, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2353", commit: "8bccf57", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/8bccf57", author: he-yufeng }
  - { type: feat, breaking: false, scope: a2a, areas: [a2a], title: "add `agent_card_url` property to `A2AServer` for customizable `url` in `AgentCard`", pr: 2003, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2003", commit: "5afa290", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/5afa290", author: waitasecant }
  - { type: fix, breaking: false, scope: openai, areas: [model], title: "read vllm reasoning deltas", pr: 2354, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2354", commit: "5c22068", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/5c22068", author: he-yufeng }
  - { type: feat, breaking: false, scope: strands-py-wasm, areas: [bidirectional-streaming], title: "use call_async for true async streaming", pr: 2361, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2361", commit: "8326d35", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/8326d35", author: pgrayy }
  - { type: chore, breaking: false, scope: null, areas: [], title: "update stale references for monorepo consolidation", pr: 2358, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2358", commit: "74d3be7", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/74d3be7", author: zastrowm }
  - { type: feat, breaking: false, scope: null, areas: [bidirectional-streaming], title: "add Limits and support it during invoke/stream", pr: 2360, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2360", commit: "9c17f2e", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/9c17f2e", author: notowen333 }
  - { type: feat, breaking: false, scope: null, areas: [multiagent, hooks], title: "pass invocation_state to edge condition calls", pr: 2305, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2305", commit: "a1c0e1a", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/a1c0e1a", author: yananym }
  - { type: fix, breaking: false, scope: structured-output, areas: [structured-output], title: "downgrade validation failure log from error to debug", pr: 2368, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2368", commit: "d123b73", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/d123b73", author: zastrowm }
  - { type: fix, breaking: false, scope: null, areas: [], title: "scope authorization-check job permissions to contents: read", pr: 2367, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2367", commit: "072a6aa", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/072a6aa", author: yonib05 }
  - { type: other, breaking: false, scope: null, areas: [], title: "use env var for repository name in integration test workflow", pr: 2371, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2371", commit: "c9ff7b5", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/c9ff7b5", author: yonib05 }
  - { type: feat, breaking: false, scope: strands-py-wasm, areas: [community], title: "make variant arms inherit from container", pr: 2386, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2386", commit: "a1ad62b", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/a1ad62b", author: chaynabors }
  - { type: fix, breaking: false, scope: null, areas: [community], title: "use separate READMEs for Python and TypeScript packages", pr: 2384, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2384", commit: "95cebc9", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/95cebc9", author: zastrowm }
  - { type: chore, breaking: false, scope: null, areas: [], title: "revert \"feat: pass invocation_state to edge condition calls (#2305)\"", pr: 2389, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2389", commit: "192abdc", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/192abdc", author: zastrowm }
  - { type: feat, breaking: false, scope: mcp, areas: [devx, mcp], title: "promote content-to-tool-result method to public API", pr: 2370, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2370", commit: "7549cc7", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/7549cc7", author: gautamsirdeshmukh }
  - { type: fix, breaking: false, scope: null, areas: [tool], title: "keep concurrent tool results in request order", pr: 2340, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2340", commit: "a3e58d5", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/a3e58d5", author: he-yufeng }
  - { type: fix, breaking: false, scope: strandly, areas: [], title: "fix bootstrap ordering and update README", pr: 2402, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2402", commit: "759b564", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/759b564", author: arronbailiss }
  - { type: other, breaking: false, scope: null, areas: [], title: "allow design type in PR title validation", pr: 2395, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2395", commit: "b63c8dd", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/b63c8dd", author: opieter-aws }
  - { type: feat, breaking: false, scope: strands-py-wasm, areas: [tool], title: "add DecoratedTool for host-side Python tools", pr: 2412, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2412", commit: "5fd6c17", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/5fd6c17", author: pgrayy }
newContributors:
  - { login: tealgreen0503, pr: 1934 }
  - { login: yatszhash, pr: 2287 }
  - { login: yoppi, pr: 1920 }
  - { login: gtholpadi, pr: 2349 }
  - { login: he-yufeng, pr: 2353 }
  - { login: yananym, pr: 2305 }
  - { login: chaynabors, pr: 2386 }
---
