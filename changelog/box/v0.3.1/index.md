# Box v0.3.1

Released 2026-11-24
Release: https://github.com/strands-agents/box/releases/tag/v0.3.1 · Package: https://github.com/strands-agents/box/releases/tag/v0.3.1

## Features
- add log-only mode to the policy engine (https://github.com/strands-agents/box/pull/617)
- set TCP\_NODELAY on the ingress relay and the OTLP receiver (https://github.com/strands-agents/box/pull/464)
- show the box runs history command in the banner's full view (https://github.com/strands-agents/box/pull/623)
- relay WebSocket, deciding each handshake with websocket:connect (https://github.com/strands-agents/box/pull/476)
- record workload\_started and end startup latency there (https://github.com/strands-agents/box/pull/625)

## Fixes
- always ask a detected starter question at a terminal (https://github.com/strands-agents/box/pull/619)
- send User-Agent box/\<version\> on every telemetry request (https://github.com/strands-agents/box/pull/616)
- permit listing extended attribute names on Linux (https://github.com/strands-agents/box/pull/543)
- give a host binary the stdin of its command (https://github.com/strands-agents/box/pull/548)
- stop the profile wizard flickering and hiding choices (https://github.com/strands-agents/box/pull/624)
- fetch AWS credentials again after a VM snapshot restore (https://github.com/strands-agents/box/pull/628)

## Other
- add the egress WebSocket design (https://github.com/strands-agents/box/pull/250)
- correct stale facts in agent instruction files (https://github.com/strands-agents/box/pull/631)
- attest every release asset with build provenance (https://github.com/strands-agents/box/pull/678)
