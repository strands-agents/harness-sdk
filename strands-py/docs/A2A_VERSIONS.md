# a2a-sdk 0.3 and 1.x Support

This page explains which major versions of the `a2a-sdk` package the Strands Python SDK supports, how to install each
one, and what differs between them. The A2A guide itself is
[Agent-to-Agent (A2A) Protocol](https://strandsagents.com/docs/user-guide/sdk/multi-agent/agent-to-agent/).

## What changed in a2a-sdk 1.0

`a2a-sdk` 1.0 implements the A2A protocol 1.0 and is a breaking release. The changes that affect Strands:

- The A2A types are protobuf messages instead of Pydantic models. A part is `Part(text=...)` instead of
  `Part(root=TextPart(text=...))`, task states are `TaskState.TASK_STATE_COMPLETED` instead of `TaskState.completed`,
  and an agent card lists its endpoints in `supported_interfaces` instead of a `url` field.
- The client stream yields one `StreamResponse` type instead of `(Task, update)` tuples and bare `Message` objects.
- The JSON-RPC methods are `SendMessage` and `SendStreamingMessage` instead of `message/send` and `message/stream`.
  An `a2a-sdk` 1.x server can also answer the 0.3 methods, and a 1.x client can also call a 0.3 agent.
- Server errors are raised directly (`InvalidParamsError`) instead of wrapped in `ServerError`, and the server
  applications (`A2AStarletteApplication`) were replaced by route factories.

## What Strands does about it

The SDK ships a compatibility layer (`src/strands/multiagent/a2a/_compat.py`). It detects the installed line by a
feature, the `StreamResponse` type that only 1.x has, and builds and reads A2A objects for that line. `A2AServer`,
`A2AAgent`, `StrandsA2AExecutor` and the `a2a_client` tool take the same arguments and behave the same on both lines,
apart from the differences below. Code that only uses the Strands API needs no change when the installed `a2a-sdk`
line changes.

## Choosing a version

The dependency range is `a2a-sdk>=0.3.0,!=1.0.*,<2.0.0`, which means 0.3, or 1.1 and later. A fresh install resolves to
the newest 1.x release in that range.

To stay on 0.3, pin it in your own project:

```bash
pip install 'strands-agents[a2a]' 'a2a-sdk<1'
```

### Type checking a project pinned to 0.3

`A2AResponse`, the type of the raw event in `A2AAgent.stream_async`, follows the installed line at runtime. A type
checker cannot see which line is installed, so it defaults to 1.x, the line a fresh install resolves to: pyright and
mypy both read `A2AResponse` as the 1.x `StreamResponse`. A project pinned to 0.3 sets the `A2A_V1` constant to false
in its type checker configuration to get the 0.3 shape, a `(Task, update)` tuple or a `Message`. The constant only
selects branches for the checker; at runtime the SDK still detects the line from the installed package.

For pyright, in `pyrightconfig.json`:

```json
{
  "defineConstant": {
    "A2A_V1": false
  }
}
```

or in `pyproject.toml`:

```toml
[tool.pyright]
defineConstant = { A2A_V1 = false }
```

For mypy, in `pyproject.toml`:

```toml
[tool.mypy]
always_false = ["A2A_V1"]
```

CI covers both lines on every PR that touches the Python SDK: the regular test matrix resolves `a2a-sdk` 1.x, and the
"A2A 0.3 Compat" job force-installs 0.3 and runs the A2A unit suites against it. Integration tests split the same way:
the main scope runs on 1.x, and the a2a-0.3 scope forces 0.3.

## What differs between the two lines

The wire:

- With 1.x installed, `A2AServer` speaks A2A 1.0 and 0.3. Its agent card lists the JSON-RPC endpoint for both
  protocol versions, and `A2AAgent` calls agents that speak either version.
  A 1.x client also reaches servers whose pre-1.0 card declares 0.2.x, such as `@strands-agents/sdk` up to 1.29.0, by
  reading them as 0.3.
- With 0.3 installed, `A2AServer` speaks A2A 0.3 only and serves a 0.3 agent card, and `A2AAgent` reaches 0.3 agents
  only. A peer that speaks A2A 1.0 only, such as a Strands Rust agent, cannot call it or be called by it.
- Both lines serve the agent card at `/.well-known/agent-card.json` and at `/.well-known/agent.json`.

The raw A2A objects that pass through the Strands API follow the installed line:

- `A2AAgent.stream_async` yields `{"type": "a2a_stream", "event": ...}` with a `StreamResponse` on 1.x, and with a
  `(Task, update)` tuple or a `Message` on 0.3.
- `A2AAgent.get_agent_card()` and `A2AServer.public_agent_card` return the installed line's `AgentCard`, and
  `AgentSkill`, `ClientConfig` and the task store, queue manager and push notification types are the installed line's
  own.
- The `a2a_client` tool's `discover` returns the card as that line's JSON: `supportedInterfaces` on 1.x, `url` on 0.3.

Behavior:

- An agent without a `name` or `description` raises `ValueError` when you create the `A2AServer` on 1.x, and when you
  build its app (`to_starlette_app()`, `to_fastapi_app()` or `serve()`) on 0.3.
- Numbers in data parts, such as an interrupt answer: 1.x carries every number as a double, and the server turns
  whole numbers back into ints, so a peer's `3` and `3.0` both arrive as `3`. On 0.3 a number arrives as the JSON
  gave it. A double holds every integer exactly only up to 2^53, so on 1.x a larger integer arrives rounded:
  `2**53 + 1` arrives as the int `9007199254740992`, and `2**63 + 1` as the float `9.223372036854776e+18`. This
  follows from A2A 1.0, whose data parts are protobuf `Value`s, so send such numbers as strings.
- Key order in data parts: a 1.x data part is a protobuf `Struct`, which keeps no key order. The server sorts the keys
  at every level when it reads the part, so the text it gives the model and an interrupt answer have the same order in
  every server process. Keys sort by code point and stay strings, and lists keep the order the peer sent. On 0.3 the
  keys keep the order the peer sent.
- A refused interrupt answer comes back as a JSON-RPC error with code `-32602` on both lines, and the task stays
  `input-required`. On 1.x the task keeps its status message; on 0.3 the refused message moves that status message
  into the task's `history`, so keep the interrupt ids from the reply that parked the task.
- Error codes for A2A 0.3 clients on `a2a-sdk` 1.1 and 1.2: the server's 0.3 JSON-RPC methods (`message/send`,
  `message/stream`, `tasks/get`, `tasks/cancel` and the rest) answer every A2A error with `-32603` (internal error)
  and keep its message. A refused interrupt answer comes back as `-32603` instead of `-32602`, and an unknown task as
  `-32603` with `Task not found` instead of `-32001`. A client of the 0.3 `a2a-sdk` raises `A2AClientJSONRPCError`
  with that code. The A2A 1.0 methods (`SendMessage`, `GetTask` and the rest) are not affected, and `a2a-sdk` 1.3.0
  and later answer the 0.3 methods with the right codes.
- Push notifications on 1.x: the webhook receives the A2A 1.0 `StreamResponse` JSON that the `a2a-sdk` 1.x push
  sender posts, with `task`, `statusUpdate` or `artifactUpdate` at the top, and not the 0.3 `Task` JSON, so a 0.3
  receiver that parses the body with `Task.model_validate` fails. The 0.3 server posts the 0.3 `Task`.
- Push notification configs: a `push_config_store` turns push notifications on, on both lines. The card then says
  `pushNotifications: true` and the `tasks/pushNotificationConfig/*` methods, and on 1.x their 1.0 counterparts,
  reach the store. A store needs a `push_sender` that reads the same configs, so `A2AServer` raises `ValueError` for
  a store without a sender. Without a store the card leaves push out and those methods answer with an error, `-32003`
  on 1.3 and later, `-32603` on 1.1 and 1.2, and `-32603` or `-32004` on 0.3. A sender alone still gets every task
  event. `server.capabilities` must keep the flag the store set: the 1.x request handler keeps the card it got when
  `A2AServer` was created, so building the app raises `ValueError` when the two disagree.
- `app_kwargs`: the `rpc_url`, `agent_card_url` and `routes` keys place the routes on both lines. On 0.3 they are
  passed to the SDK's own `build()`, which also serves `extended_agent_card_url` when the card supports an extended
  card; 1.x accepts that key and adds no route.

The compatibility layer only covers the Strands API. If you build A2A messages, parts or agent cards yourself, or use
the `a2a-sdk` client or server directly, that code uses `a2a-sdk` directly and follows the installed line.

## Upgrading a database task store

`a2a-sdk` 1.x changed the schema of `DatabaseTaskStore`: the `tasks` table gains `owner`, `last_updated` and
`protocol_version` columns, and the `push_notification_configs` table gains `owner` and `protocol_version`. A 1.x server
that opens a database written on 0.3 fails every task call with `-32603` and `no such column: tasks.owner`.

Migrate the schema with the `a2a-db` tool from the `a2a-sdk[db-cli]` extra before the 1.x server starts, as the
[a2a-sdk database migration guide](https://github.com/a2aproject/a2a-python/blob/main/docs/migrations/v1_0/database/README.md)
describes. Back up the database first:

```bash
pip install 'a2a-sdk[db-cli]'
a2a-db --database-url 'sqlite+aiosqlite:///tasks.db' upgrade
```

The migration keeps the 0.3 rows, and the 1.x store reads them, but it gives each one the owner
`legacy_v03_no_user_info`. A 1.x server looks a task up under the owner of the request, and a request without
authentication has the empty owner, so the old tasks answer `Task not found` (`-32001`). The tool's
`--add_columns_owner_last_updated-default-owner` flag sets another owner, but an empty value falls back to
`legacy_v03_no_user_info`. To keep the old tasks reachable without authentication, set their owner after the
migration:

```sql
UPDATE tasks SET owner = '' WHERE owner = 'legacy_v03_no_user_info';
```
