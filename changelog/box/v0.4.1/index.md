# Box v0.4.1

Released 2026-12-10
Release: https://github.com/strands-agents/box/releases/tag/v0.4.1 · Package: https://github.com/strands-agents/box/releases/tag/v0.4.1

## Features
- add a change-view skill that draws a pull request's boundaries before and after (https://github.com/strands-agents/box/pull/804)
- let a grammar action stop reading options at its first operand (https://github.com/strands-agents/box/pull/424)
- add boolean and optional-next option values to tool grammars (https://github.com/strands-agents/box/pull/426)
- let a grammar action model the program with no command word (https://github.com/strands-agents/box/pull/436)
- let a grammar when entry make a line unmodeled (https://github.com/strands-agents/box/pull/425)
- report verified pull request readiness (https://github.com/strands-agents/box/pull/855)
- label pull requests by review risk (https://github.com/strands-agents/box/pull/870)
- let profiles and packs grant an MCP server Mach services (https://github.com/strands-agents/box/pull/851)

## Fixes
- warn about a like pattern rooted above the operator home (https://github.com/strands-agents/box/pull/782)
- pass two more settings and protect the 1Password SSH agent folder on Linux (https://github.com/strands-agents/box/pull/815)
- let Chromium run in the Linux and macOS sandboxes (https://github.com/strands-agents/box/pull/757)
- record a failed rename's errors against its source (https://github.com/strands-agents/box/pull/783)
- record a deny for each MCP frame the broker refuses before the policy decides (https://github.com/strands-agents/box/pull/690)
- sign an S3 request's path as it was sent (https://github.com/strands-agents/box/pull/691)
- mask secrets and their encoded forms in every uploaded file (https://github.com/strands-agents/box/pull/843)
- raise the open-file limit for every box (https://github.com/strands-agents/box/pull/844)
- record a permitted host that fails to resolve as a failed connect, not a deny (https://github.com/strands-agents/box/pull/846)
- judge an MCP resource uri literal against the spelling a decision reads (https://github.com/strands-agents/box/pull/856)
- count a failed connect as a net:connect response (https://github.com/strands-agents/box/pull/854)
- allow risk label jobs to update pull requests (https://github.com/strands-agents/box/pull/873)
- check the path that a reference completes in a secret source's command (https://github.com/strands-agents/box/pull/814)
- use the recorded home directory for file policy (https://github.com/strands-agents/box/pull/871)
- say "request" when a request body is over the limit (https://github.com/strands-agents/box/pull/552)

## Other
- report pull requests ready for human review (https://github.com/strands-agents/box/pull/837)
- clarify change types and design trade-offs in pull requests (https://github.com/strands-agents/box/pull/838)
- run the full suite in a merge queue (https://github.com/strands-agents/box/pull/864)
- expect kiro's unresolvable hosts as failed connects (https://github.com/strands-agents/box/pull/863)
- clarify the pull request summary and risk rating (https://github.com/strands-agents/box/pull/872)
- apply Box maintainer requests from Slack (https://github.com/strands-agents/box/pull/849)
- report same-day human approvals for Box pull requests (https://github.com/strands-agents/box/pull/882)
- bump cross-spawn from 7.0.6 to 7.1.2 in /test-corpus/fixtures/repo-eslint-prettier (https://github.com/strands-agents/box/pull/833)
- bump actions/setup-go from 7.0.0 to 7.1.0 (https://github.com/strands-agents/box/pull/828)
- measure the latency growth tests once more before failing (https://github.com/strands-agents/box/pull/857)
