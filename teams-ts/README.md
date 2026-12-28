<div align="center">
  <div>
    <a href="https://strandsagents.com">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://strandsagents.com/latest/assets/wordmark-github-dark.svg">
        <img src="https://strandsagents.com/latest/assets/wordmark-github-light.svg" alt="Strands" width="320">
      </picture>
    </a>
  </div>

  <h1>
    Strands agent teams
  </h1>

  <h2>
    A lead agent that staffs long-lived teammates, built on the Strands harness.
  </h2>

  <div align="center">
    <a href="https://github.com/strands-agents/harness-sdk/issues"><img alt="GitHub open issues" src="https://img.shields.io/github/issues/strands-agents/harness-sdk"/></a>
    <a href="https://github.com/strands-agents/harness-sdk/blob/main/LICENSE.APACHE"><img alt="License" src="https://img.shields.io/github/license/strands-agents/harness-sdk"/></a>
    <a href="https://www.npmjs.com/package/@strands-agents/teams"><img alt="npm version" src="https://img.shields.io/npm/v/%40strands-agents%2Fteams"/></a>
    <a href="https://discord.gg/strands"><img alt="Strands Discord" src="https://img.shields.io/badge/Discord-Strands-5865F2?logo=discord&logoColor=white"/></a>
  </div>

  <p>
    <a href="https://github.com/strands-agents/harness-sdk">Strands Harness SDK</a>
    ◆ <a href="https://strandsagents.com/">Documentation</a>
    ◆ <a href="https://discord.gg/strands">Discord</a>
  </p>
</div>

`@strands-agents/teams` turns one agent into the lead of a team it staffs at runtime. A teammate is
a full agent with its own context window, kept alive across turns. Unlike a subagent, it does not
return a value to whoever started it — it messages the lead and its peers, picks work off a shared
task list, and keeps running until it leaves. Subagents report back; teammates talk to each other.

```bash
npm install @strands-agents/teams @strands-agents/harness @strands-agents/sdk
```

```typescript
import { createTeam, shutdownTeam } from '@strands-agents/teams'

const lead = await createTeam({ model: 'anthropic/claude-opus-5' })

await lead.invoke(
  'Spawn three teammates to review src/auth — one on security, one on performance, one on test ' +
    'coverage. Have them report, then synthesize what they found.'
)

await shutdownTeam(lead)
```

## What it is

The construct is deliberately thin. It does three things:

1. **Assembles harnesses.** The lead and every teammate is a [`createHarness`](../harness-ts) agent
   built from the same options, so each one brings the harness's built-in tools, sandbox,
   interventions, and MCP servers. Configure the model once and the whole team runs on it.
2. **Adds the plugins that make state shared.** Every member carries `Todos` in per-item mode and
   `MessageBoard`, both pointed at one storage backend — so the task list a teammate reads is the
   list the lead wrote, and a post by one member is readable by all of them.
3. **Adds the tools that need a team.** `spawn_teammate`, `await_team`, `shutdown_teammate`, and
   `team_status` for the lead; `send_message` for everyone; `leave_team` for a teammate.

Nothing else about a member is special. A teammate is a harness agent whose turns happen to be
driven by its inbox.

## The two channels

A team gets both, because they fail in different ways:

- **`send_message` — directed.** One recipient per call. It reaches a busy teammate mid-task and
  starts a turn on an idle one. Use it when you need that member to act: ask a question, challenge a
  conclusion, hand work over.
- **`board_post` / `board_read` — shared.** A post is addressed to a *subject* rather than a
  recipient, so telling the whole team something costs one call instead of one per peer, and the
  post still reaches a teammate spawned an hour later. Reading takes nothing off the board.

Members see only the board's **index** — subject, author, claim — in their standing reminder; the
body arrives when someone asks for that subject with `board_read`. That is what keeps one teammate's
prose off every other teammate's turn.

## Shared task list

Members coordinate work through `task_create`, `task_update`, and `task_list`. A task carries an
owner and optional `dependsOn` ids, and a claim can state what the caller read:

```typescript
task_update({ id: 'task-3', assignee: 'reviewer', expectAssignee: 'unassigned' })
```

If a peer claimed `task-3` since the list was read, the call is refused and returns the current
list, rather than quietly taking the task off them.

## Cost

Teams cost significantly more tokens than one session — each teammate is a separate agent with its
own context window, and every member carries its own standing reminders. They pay off on work that
genuinely parallelizes (independent modules, competing hypotheses, review from several angles) and
lose to a single agent on sequential work or same-file edits. Give each teammate a distinct set of
files.

## Configuration

Every [`HarnessAgentOptions`](../harness-ts) field applies to the whole team. The `team` option
configures the team itself:

```typescript
const lead = await createTeam({
  model: 'anthropic/claude-opus-5',
  team: {
    leadName: 'lead',
    maxTeammates: 8,
    awaitTimeoutSeconds: 300,
    storage: new LocalFileStorage({ dir: '.team' }),
  },
})
```

| Option                | Default           | What it does                                           |
| --------------------- | ----------------- | ------------------------------------------------------ |
| `leadName`            | `'lead'`          | Name teammates address the lead by                     |
| `maxTeammates`        | `8`               | Roster size; spawning past it throws                   |
| `awaitTimeoutSeconds` | `300`             | Default `await_team` wait                              |
| `presets`             | one generic role  | Named roles the lead selects via `agent_type`          |
| `storage`             | `InMemoryStorage` | Backend for the shared task list and board             |

## License

Apache-2.0. See [LICENSE](./LICENSE).
