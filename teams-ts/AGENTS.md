# Agent Development Guide - Agent Teams TypeScript Package

This document provides context and conventions for AI coding assistants working on the Strands agent teams package
(`teams-ts/`). For human contributors, see [CONTRIBUTING.md](../CONTRIBUTING.md).

> **Cross-package rules live in the [root AGENTS.md](../AGENTS.md).** Construct naming, cross-SDK parity, public/internal
> API marking, the structured-logging format, and the evergreen-comment rule apply here too and are stated once there.
> The TypeScript-idiomatic form of each is in [`strands-ts/AGENTS.md`](../strands-ts/AGENTS.md) — this file covers only
> what is specific to this package.

## Overview

`@strands-agents/teams` makes one agent the lead of a team it staffs at runtime. It is a thin composition layer over
`@strands-agents/harness` and `@strands-agents/sdk`, and deliberately owns very little:

1. **Assembles harnesses.** The lead and every teammate is a `createHarness` agent built from the same options.
2. **Adds the shared-state plugins.** `Todos` (per-item mode) and `MessageBoard`, both over one `Storage` backend.
3. **Adds the tools that need a team.** The roster tools, `send_message`, and `leave_team`.

Anything a member can do without knowing a team exists belongs in an SDK plugin, not here. The task list and the board
both live in `strands-ts/src/vended-plugins/`; this package only points them at one backend. When a feature would be
useful to a single agent, add it there and let the team pick it up — that is the layering, and it is load-bearing.

## Directory Structure

```
teams-ts/
├── src/
│   ├── create-team.ts  # createTeam(): the one-call factory, plus teamOf()/shutdownTeam()
│   ├── team.ts         # Team: the roster and the turn loop that drives each teammate
│   ├── mailbox.ts      # Mailbox: per-member inboxes with wake-up support
│   ├── inbox.ts        # TeamInbox: mail delivery and the standing view of the team's shared work
│   ├── tools.ts        # The team-only tools (roster + directed messaging)
│   ├── logging.ts      # Local logger copy (the SDK keeps its own internal)
│   └── index.ts        # Public barrel
└── test/               # Unit tests (NOT co-located — this package mirrors harness-ts)
```

## Conventions specific to this package

- **Tests live in `test/`**, not `src/**/__tests__/` — this package follows `harness-ts`, not `strands-ts`.
- **Peer dependencies, not dependencies.** Both `@strands-agents/harness` and `@strands-agents/sdk` cross the API
  boundary (a consumer passes a `Model`, gets back an `Agent`), so they are peers. See
  [`strands-ts/docs/DEPENDENCIES.md`](../strands-ts/docs/DEPENDENCIES.md).
- **Only one SDK internal is in play.** `_resolveSpecs` and `_toSchemaProperties` come from
  `@strands-agents/sdk/internal`, which exists for first-party packages that build their own spawning tools. Do not
  reach for anything else internal; if you need it, export it there deliberately.
- **A teammate never gets `spawn_teammate`.** That is what keeps the lead the only coordinator, and what stops a team
  from recursively staffing itself. `createTeammateTools` is the enforcement point.
- **Membership is resolved per call, from `context.agent`.** One tool set and one `TeamInbox` serve the whole team;
  which member is acting — and whether the caller is one at all — comes from `Team.memberOf(context.agent)`. This is
  load-bearing twice over. It is how sender identity stays off the model's input, so no member can write as another.
  And it is the only thing standing between the team and the `subagent` delegates the harness rebuilds from a member's
  tools and plugins: a delegate holds the same tool objects but is not on the roster, so every tool refuses it and the
  inbox gives it nothing. Never key a team decision on a name the model supplied, and never bake one member's name into
  a tool.
- **Mail is delivered durably; standing context is not.** A message is said once and must stay said, so it rides a tool
  result (or the prompt of the next turn) and enters the conversation history. The roster, the task list, and the board
  index ride a `ContextInjector`, which replaces its block on every call — right for a current view, wrong for a
  message. Moving mail onto the injector is a regression; it would be visible for exactly one request.
- **The board's index rides on every model call; its bodies do not.** A standing reminder carries subject, author, and
  claim only, capped at the most recent entries. Anything that would put a teammate's prose into every other teammate's
  context window is a regression.
- **One plugin instance per team, not per member.** `Todos` and `MessageBoard` keep their state in the backend, so a
  second instance over the same key adds only a second write queue in front of it — which is how two members' concurrent
  writes lose one of them.

## Quality Gates

Run from `teams-ts/`:

```bash
npm run build        # Compile
npm run type-check   # Verify types
npm run lint         # Check code quality
npm run format:check # Check formatting
npm test             # Unit tests
npm run check        # All of the above, with coverage
```

Both peers resolve to published packages in a local install, so a change that depends on an unreleased SDK or harness
change will not type-check locally. CI builds the workspace together; say so explicitly rather than implying a local
pass.
