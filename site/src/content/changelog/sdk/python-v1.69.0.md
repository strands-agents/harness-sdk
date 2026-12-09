---
sdk: sdk
language: python
version: "1.69.0"
tag: python/v1.69.0
date: 2026-12-03
releaseUrl: https://github.com/strands-agents/harness-sdk/releases/tag/python/v1.69.0
packageUrl: https://pypi.org/project/strands-agents/1.69.0/
entries:
  - { type: fix, breaking: false, scope: gemini, areas: [model], title: "map structured_output 429s to ModelThrottledException", pr: 5998, prUrl: "https://github.com/strands-agents/harness-sdk/pull/5998", commit: "7dae5bf", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/7dae5bf", author: Ayush701-code-zm }
  - { type: fix, breaking: false, scope: sagemaker, areas: [model], title: "report max_tokens for a non-streamed tool call cut off by the token limit", pr: 5619, prUrl: "https://github.com/strands-agents/harness-sdk/pull/5619", commit: "3b99155", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/3b99155", author: chrikrah }
  - { type: test, breaking: false, scope: gemini, areas: [model], title: "move integration tests off gemini-2.5-flash (py + ts)", pr: 6654, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6654", commit: "f38bd50", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/f38bd50", author: yonib05 }
  - { type: docs, breaking: false, scope: site, areas: [language], title: "add the Rust SDK and harness documentation", pr: 6663, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6663", commit: "f3eabef", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/f3eabef", author: arronbailiss }
  - { type: other, breaking: false, scope: rust, areas: [community], title: "test releases on Linux only", pr: 6664, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6664", commit: "8b1e1d6", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/8b1e1d6", author: arronbailiss }
  - { type: feat, breaking: false, scope: bedrock, areas: [model], title: "send searchResult blocks and replay their citations (python)", pr: 6652, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6652", commit: "620c68f", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/620c68f", author: JackYPCOnline }
  - { type: test, breaking: false, scope: streaming, areas: [agent], title: "parametrize stream_messages system prompt content cases", pr: 6491, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6491", commit: "ec9491c", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/ec9491c", author: strandly-the-agent }
  - { type: feat, breaking: false, scope: models, areas: [model], title: "add amazon.ergo-1.0 model info and harness effort levels", pr: 6675, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6675", commit: "9442c62", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/9442c62", author: arielnabavian }
  - { type: other, breaking: false, scope: rust, areas: [community], title: "cache builds and drop debug info in the Rust test job", pr: 6681, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6681", commit: "69a4285", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/69a4285", author: arielnabavian }
  - { type: fix, breaking: false, scope: context-manager, areas: [context], title: "keep the current request through mid-loop summarization (Python)", pr: 6611, prUrl: "https://github.com/strands-agents/harness-sdk/pull/6611", commit: "25e767b", commitUrl: "https://github.com/strands-agents/harness-sdk/commit/25e767b", author: jimbrub }
---
