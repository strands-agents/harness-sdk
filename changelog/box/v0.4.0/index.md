# Box v0.4.0

Released 2026-12-04
Release: https://github.com/strands-agents/box/releases/tag/v0.4.0 · Package: https://github.com/strands-agents/box/releases/tag/v0.4.0

## Features
- add case-insensitive and negated tool grammar patterns (https://github.com/strands-agents/box/pull/435)
- report the message code of Core's failure on the shutdown event (https://github.com/strands-agents/box/pull/737)
- add @box/stash, a tool pack for the Stash CLI (https://github.com/strands-agents/box/pull/787)
- let a tool or MCP server use named Mach services on macOS (https://github.com/strands-agents/box/pull/769)
- batch Box history writes in every build (https://github.com/strands-agents/box/pull/809)

## Fixes
- refresh credsd tokens in the background, back off on failure, and keep the failure kind (https://github.com/strands-agents/box/pull/751)
- permit Linux identity queries (https://github.com/strands-agents/box/pull/753)
- fix the broken main build after #435 moved like into patterns (https://github.com/strands-agents/box/pull/763)
- accept free-form MCP object arguments (https://github.com/strands-agents/box/pull/758)
- refuse a path literal that is relative or holds a dot segment (https://github.com/strands-agents/box/pull/762)
- truncate and create the file when open() asks for it (https://github.com/strands-agents/box/pull/767)
- judge a path literal inside a record, a set, or a set method (https://github.com/strands-agents/box/pull/780)
- find the program of an npm install of Codex (https://github.com/strands-agents/box/pull/609)
- record a failed Python-door write as an error when the open fails (https://github.com/strands-agents/box/pull/784)
- open the policy history when a first run stores the record (https://github.com/strands-agents/box/pull/797)
- refuse two mcp servers whose names fold to one policy namespace (https://github.com/strands-agents/box/pull/785)
- skip native guards for disabled callback configurations (https://github.com/strands-agents/box/pull/598)
- refuse the macOS firmlink spelling of the operator home (https://github.com/strands-agents/box/pull/781)
- read Box's coded messages, scrub the guide log, and restore shipped files between guide cells (https://github.com/strands-agents/box/pull/731)
- let box run claude start with managed settings by dropping a file grant its folder covers (https://github.com/strands-agents/box/pull/733)
- isolate remote tool catalogs by source (https://github.com/strands-agents/box/pull/465)

## Other
- keep the WebSocket handshake rules in one module (https://github.com/strands-agents/box/pull/745)
- bump websocket-driver from 0.8.2 to 0.9.1 in /test-corpus/fixtures/rails-new (https://github.com/strands-agents/box/pull/808)
- give each fixture its own listed file (https://github.com/strands-agents/box/pull/796)
- fix six flaky tests on macOS and Linux (https://github.com/strands-agents/box/pull/725)
- standardize pull request descriptions (https://github.com/strands-agents/box/pull/836)
- guide authors toward short, self-contained PR summaries (https://github.com/strands-agents/box/pull/839)
