# Box v0.3.2

Released 2026-11-25
Release: https://github.com/strands-agents/box/releases/tag/v0.3.2 · Package: https://github.com/strands-agents/box/releases/tag/v0.3.2

## Features
- write every Box Core stderr message in one coded format (https://github.com/strands-agents/box/pull/600)
- let a cloudwatch\_traces target name its log group and stream (https://github.com/strands-agents/box/pull/629)
- add box-wide log-only mode (https://github.com/strands-agents/box/pull/621)
- keep the npm, go, and cargo caches in tool storage (https://github.com/strands-agents/box/pull/694)
- declare incoming filesystem mounts (https://github.com/strands-agents/box/pull/580)
- support local telemetry capture in ordinary builds (https://github.com/strands-agents/box/pull/713)
- pick the Bedrock region from a list that narrows as you type (https://github.com/strands-agents/box/pull/714)

## Fixes
- count records a full queue refuses (https://github.com/strands-agents/box/pull/479)
- count a run as launched only once its workload starts (https://github.com/strands-agents/box/pull/693)
- refuse paths that can escape a backend prefix (https://github.com/strands-agents/box/pull/551)
- refuse non-canonical egress hosts (https://github.com/strands-agents/box/pull/553)
- address a credsd credential by its name, not by an environment (https://github.com/strands-agents/box/pull/639)
- code a macOS file monitor's shutdown failure on drop (https://github.com/strands-agents/box/pull/705)
- run npm scripts with /bin/sh, granted once in @box/node (https://github.com/strands-agents/box/pull/711)
- keep try-build's box home short enough for the socket path (https://github.com/strands-agents/box/pull/715)
- answer a busy relay slot with 503 and Retry-After (https://github.com/strands-agents/box/pull/704)

## Other
- name each agent's project files that run code outside the box (https://github.com/strands-agents/box/pull/626)
- add a credentials page with the credentials daemon (https://github.com/strands-agents/box/pull/697)
- verify log-only parity and cover its remaining boundaries (https://github.com/strands-agents/box/pull/698)
- trim down agent.md files (https://github.com/strands-agents/box/pull/696)
- propose direct storage mount propagation (https://github.com/strands-agents/box/pull/560)
