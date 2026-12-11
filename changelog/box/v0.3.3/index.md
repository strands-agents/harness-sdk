# Box v0.3.3

Released 2026-11-27
Release: https://github.com/strands-agents/box/releases/tag/v0.3.3 · Package: https://github.com/strands-agents/box/releases/tag/v0.3.3

## Features
- read an access token from credsd with secret.type (https://github.com/strands-agents/box/pull/700)
- add box explain to look up a message code (https://github.com/strands-agents/box/pull/712)
- tell a library caller the message code of a failed run (https://github.com/strands-agents/box/pull/695)
- refresh expiring credsd tokens during a run (https://github.com/strands-agents/box/pull/735)
- prepare incoming Linux mount connections (https://github.com/strands-agents/box/pull/584)
- receive mounts in running Linux sandboxes (https://github.com/strands-agents/box/pull/587)
- extend incoming storage mounts to profiles and hosted tools (https://github.com/strands-agents/box/pull/592)

## Fixes
- leave out an MCP tool whose schema does not generate, not its whole server (https://github.com/strands-agents/box/pull/701)

## Other
- let the readiness fixture's workload outlive its ready timeout (https://github.com/strands-agents/box/pull/632)
- import - run the CLI's test corpus, its workloads, and its launch checks (https://github.com/strands-agents/box/pull/570)
- budget first box starts in MCP start tests (https://github.com/strands-agents/box/pull/746)
