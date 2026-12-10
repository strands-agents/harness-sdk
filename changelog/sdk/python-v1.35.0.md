---
sdk: sdk
language: python
version: "1.35.0"
tag: python/v1.35.0
date: 2026-04-08
releaseUrl: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.35.0
packageUrl: https://pypi.org/project/strands-agents/1.35.0/
entries:
  - { type: feat, breaking: false, scope: null, areas: [], title: "add service_tier support to BedrockModel", pr: 1799, prUrl: "https://github.com/strands-agents/harness-sdk/pull/1799", commit: "94fc8dd", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/94fc8dd", author: BV-Venky }
  - { type: fix, breaking: false, scope: null, areas: [], title: "forward _meta to MCP tool calls and fix model_dump alias seriali…", pr: 1918, prUrl: "https://github.com/strands-agents/harness-sdk/pull/1918", commit: "1682a0c", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/1682a0c", author: mananpatel320 }
  - { type: fix, breaking: false, scope: anthropic, areas: [], title: "avoid Pydantic warnings for message_stop events", pr: 2044, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2044", commit: "a19e73d", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/a19e73d", author: opieter-aws }
  - { type: fix, breaking: false, scope: null, areas: [], title: "propagate tool exceptions to spans so StatusCode.ERROR is set correctly", pr: 2046, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2046", commit: "287c5b6", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/287c5b6", author: mattdai01 }
  - { type: fix, breaking: false, scope: null, areas: [], title: "enforce that the first message is a user message in the sliding window conversation manager", pr: 2087, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2087", commit: "65b06d9", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/65b06d9", author: JackYPCOnline }
  - { type: fix, breaking: false, scope: null, areas: [], title: "forward meta to MCP task-augmented tool calls", pr: 2081, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2081", commit: "46937d2", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/46937d2", author: agent-of-mkmeral }
  - { type: fix, breaking: false, scope: null, areas: [], title: "handle premature stream termination for Anthropic (#1868)", pr: 2047, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2047", commit: "2f9ffb1", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/2f9ffb1", author: gautamsirdeshmukh }
  - { type: other, breaking: false, scope: null, areas: [], title: "add weekly markdown link check workflow", pr: 2088, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2088", commit: "f58117c", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/f58117c", author: mkmeral }
  - { type: fix, breaking: false, scope: test, areas: [], title: "update session integ test for sliding window conversation manager", pr: 2092, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2092", commit: "289e22a", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/289e22a", author: mkmeral }
  - { type: fix, breaking: false, scope: test, areas: [], title: "fix anthropic stream test mock missing get_final_message", pr: 2094, prUrl: "https://github.com/strands-agents/harness-sdk/pull/2094", commit: "cd5da4f", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/cd5da4f", author: agent-of-mkmeral }
newContributors:
  - { login: mananpatel320, pr: 1918 }
  - { login: opieter-aws, pr: 2044 }
  - { login: mattdai01, pr: 2046 }
  - { login: gautamsirdeshmukh, pr: 2047 }
---
