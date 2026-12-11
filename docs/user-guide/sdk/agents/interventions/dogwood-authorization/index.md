Dogwood Authorization evaluates a [Dogwood](https://github.com/dogwood-policy/dogwood) policy set before each tool call. Dogwood is Cedar with temporal conditions, so a policy can decide based on what the agent already did in this session, not only on the call in front of it. Approve a refund after a fraud check ran. Allow a delete once the record was read.

For access control that depends only on the current call, use [Cedar Authorization](/docs/user-guide/sdk/agents/interventions/cedar-authorization/index.md) instead: the same policy language without the temporal conditions, and without Dogwood’s extra dependency.

## How it works

The handler spans both halves of a tool call. Before the call it submits a `request` event and enforces the verdict. After the call it records a `response` event, or an `error` event if the tool threw, which is what later temporal rules match against.

| Dogwood concept | Maps to | Example |
| --- | --- | --- |
| **Principal** | User identity | `User::"alice"` |
| **Action** | Tool name | `Action::"search"` |
| **Resource** | The agent itself | `Resource::"agent"` |
| **context.input** | Tool arguments | `{ query: "quarterly report" }` |
| **Event history** | Calls and results so far | `formerly within 1h …::response{}` |

A generated schema declares its actions and entities at the top level, so policies name `Action::"search"` and the default principal is `User::"anonymous"`. Pass `namespace="Acme"``namespace: 'Acme'``namespace: Some("Acme".into())` to declare them under your own domain instead, which every rule then qualifies as `Acme::Action::"search"`. A hand-written `action_schema``actionSchema``action_schema` declares its own namespace, so the option is only valid with `tools`.

Policies are default deny: a tool with no matching `permit` is blocked, and the agent receives the denial reason as feedback.

## Basic usage

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.vended_interventions.dogwood import (
    DogwoodAuthorization,
)

@tool
def search(query: str) -> str:
    """Search for information."""
    return f"Results for: {query}"

@tool
def delete_record(record_id: str) -> str:
    """Delete a record by ID."""
    return f"Deleted {record_id}"

dogwood = DogwoodAuthorization(
    policies=(
        'permit(principal, action == Action::"search",'
        " resource);"
    ),
    tools=[search, delete_record],
)

agent = Agent(
    tools=[search, delete_record],
    interventions=[dogwood],
)

agent("Search for quarterly reports, then delete record 42")
# search runs; delete_record is denied, no permit matches it
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { DogwoodAuthorization } from '@strands-agents/sdk/vended-interventions/dogwood'
import { z } from 'zod'

const dogwood = new DogwoodAuthorization({
  policies: 'permit(principal, action == Action::"search", resource);',
  tools: [searchTool, deleteTool],
})

const agent = new Agent({
  tools: [searchTool, deleteTool],
  interventions: [dogwood],
})

await agent.invoke('Search for quarterly reports, then delete record 42')
// search runs; delete_record is denied because no permit matches it
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::types::ToolSpec;
use strands::vended_interventions::dogwood::{
    DogwoodAuthorization,
    DogwoodAuthorizationConfig,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let search = ToolSpec::new("search", "Search for information");
    let dogwood = DogwoodAuthorization::new(
        DogwoodAuthorizationConfig {
            policies: r#"
                permit(
                    principal,
                    action == Action::"search",
                    resource
                );
            "#
            .into(),
            tools: Some(vec![search]),
            ..DogwoodAuthorizationConfig::default()
        },
    )?;
    let agent = Agent::builder()
        .interventions([dogwood])
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Passing `tools` generates the Cedar action schema from your tool specs, and the constructor type-checks the policy set against it. A misspelled tool name, in a `permit` or inside a temporal predicate, throws immediately rather than leaving the rule silently unenforced. Pass `action_schema``actionSchema``action_schema` instead when you maintain the schema yourself.

Generated action ids are the tool names verbatim, so every tool name must be a legal Cedar identifier. A name containing `-`, `.`, or a space fails schema generation and throws.

A hand-written `action_schema``actionSchema``action_schema` must declare the entity types the handler actually sends: `Resource` for the resource, which is always `Resource::"agent"` under whatever namespace the schema declares, and `User` for the default principal. A policy that names an entity type the schema does not declare fails validation in the constructor.

A condition compares the tool arguments as the model emitted them, and a generated schema is typed to match: write `context.input.method == "DELETE"` for an enum-constrained string, whose constraint is dropped so the value stays a plain string. A misspelled enum value is just another string, so it fails to match rather than failing to compile. Reading a parameter the tool does not mark required needs a `has` guard, `context has input.retries && context.input.retries == 3`, or the constructor throws.

Number parameters are typed for what each SDK’s Dogwood binding accepts, so a comparison on one is written differently in each.

In Python, a `float` parameter is a Cedar `decimal`, which has no `<` or `>`: write `context.input.amount.lessThan(decimal("10.0"))`. A whole number the model sends is widened to match, so `{"amount": 2}` compares equal to `decimal("2.0")`, and an argument carrying more than the four decimal places Cedar holds is denied before any policy runs. An `int` parameter is a `Long` and takes the ordering operators directly.

In TypeScript and Rust, a JSON Schema `number` parameter is declared as a whole number, so `context.input.retries > 3` works, and comparing a fractional argument with `<`, `>`, `<=`, or `>=` is an evaluation error that denies the call. Equality is unaffected: `== 3` simply does not match `3.5`. See the [Dogwood language reference](https://github.com/dogwood-policy/dogwood) for the full type rules.

## Rules that depend on history

`when temporal` conditions match against the event history the handler accumulates:

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.tools.executors import SequentialToolExecutor
from strands.vended_interventions.dogwood import (
    DogwoodAuthorization,
)

@tool
def search(query: str) -> str:
    """Search for information."""
    return f"Results for: {query}"

@tool
def delete_record(record_id: str) -> str:
    """Delete a record by ID."""
    return f"Deleted {record_id}"

dogwood = DogwoodAuthorization(
    policies="""
      permit(principal, action == Action::"search", resource);

      permit(
        principal,
        action == Action::"delete_record",
        resource
      )
      when temporal {
        formerly within 1h Action::"search"::response{}
      };
    """,
    tools=[search, delete_record],
)

agent = Agent(
    tools=[search, delete_record],
    interventions=[dogwood],
    # The default concurrent executor decides every call in a
    # turn before recording any result, so the rule above
    # would not see the search when the model emits both
    # calls at once.
    tool_executor=SequentialToolExecutor(),
)

# Denied: nothing has been searched yet in this session
agent("Delete record 42")

# Permitted: the search completed less than an hour ago
agent("Find record 42, then delete it")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { DogwoodAuthorization } from '@strands-agents/sdk/vended-interventions/dogwood'
import { z } from 'zod'

const dogwood = new DogwoodAuthorization({
  policies: `
    permit(principal, action == Action::"search", resource);

    permit(principal, action == Action::"delete_record", resource)
    when temporal {
      formerly within 1h Action::"search"::response{}
    };
  `,
  tools: [searchTool, deleteTool],
})

const agent = new Agent({
  tools: [searchTool, deleteTool],
  interventions: [dogwood],
  // The default concurrent executor decides every call in a turn before recording
  // any result, so the rule above would not see the search when the model emits
  // both calls at once.
  toolExecutor: 'sequential',
})

// Denied: nothing has been searched yet in this session
await agent.invoke('Delete record 42')

// Permitted: the search completed less than an hour ago
await agent.invoke('Find record 42, then delete it')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::types::ToolSpec;
use strands::vended_interventions::dogwood::{
    DogwoodAuthorization,
    DogwoodAuthorizationConfig,
};
use strands::{Agent, SequentialToolExecutor};

fn main() -> strands::Result<()> {
    let tools = vec![
        ToolSpec::new("search", "Search for information"),
        ToolSpec::new("delete_record", "Delete a record"),
    ];
    let dogwood = DogwoodAuthorization::new(
        DogwoodAuthorizationConfig {
            policies: r#"
                permit(
                    principal,
                    action == Action::"search",
                    resource
                );
                permit(
                    principal,
                    action == Action::"delete_record",
                    resource
                ) when temporal {
                    formerly within 1h
                        Action::"search"::response{}
                };
            "#
            .into(),
            tools: Some(tools),
            ..DogwoodAuthorizationConfig::default()
        },
    )?;
    let agent = Agent::builder()
        .interventions([dogwood])
        .tool_executor(SequentialToolExecutor::new())
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Match on `response` events for rules that mean “this already happened and finished”, and on `error` events for “this failed”. Dogwood records an event into history before deciding it, so a rule written against `request` events also matches the call being decided and satisfies itself on the first call.

A rule that unlocks one tool with another’s `response` needs the calls ordered. The default concurrent tool executor decides every call in a turn before recording any result, so the rule above does not fire when the model emits both calls at once. Set the agent’s `tool_executor``toolExecutor``tool_executor` to the [sequential executor](/docs/user-guide/sdk/tools/executors/index.md), as the example does, and each call is decided after the previous one has been recorded.

Each recorded event carries the action, the principal, and the tool’s arguments, so a temporal predicate can key on an argument, as in `response{ input.query: "audit" }`. It does **not** carry the tool’s return value: a predicate on a result field, such as `response{ output.hits: 0 }`, type-checks cleanly against a tool that declares an `outputSchema` and then never matches, so the rule looks enforced and silently is not. The same holds for the `requestId` and `sessionId` fields the default event schema declares. Write `response{}` or `error{}`, optionally narrowed by `input.*`.

Dogwood itself supports result-keyed rules; this handler not recording `output` is the limitation, because a tool result is arbitrary content rather than a value shaped like the declared `outputSchema`.

An `error` event is recorded when the tool threw, and nothing at all is recorded for a call a later handler blocked, because that tool never ran. The SDKs differ on a tool that catches its own failure and returns an error result, including an MCP tool returning `isError: true`: Python records an `error` event for it, while TypeScript and Rust record nothing, because an error status with no thrown error is also how the executor reports a blocked call. A rule matching `error{}` therefore fires in Python for a failure the tool handled itself, but in TypeScript and Rust only for one that threw.

## Identity and session fields

Multi-tenant agents resolve the principal per request, and policies often need fields the tool arguments do not carry:

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.vended_interventions.dogwood import (
    DogwoodAuthorization,
)

@tool
def search(query: str) -> str:
    """Search for information."""
    return f"Results for: {query}"

@tool
def delete_record(record_id: str) -> str:
    """Delete a record by ID."""
    return f"Deleted {record_id}"

dogwood = DogwoodAuthorization(
    policies="""
      permit(principal == User::"alice", action, resource);

      permit(
        principal == User::"bob",
        action == Action::"search",
        resource
      );
    """,
    tools=[search, delete_record],
    principal_resolver=lambda state: (
        {"type": "User", "id": str(state["user_id"])}
        if state.get("user_id")
        else None
    ),
)

agent = Agent(
    tools=[search, delete_record],
    interventions=[dogwood],
)

agent(
    "Delete record 42",
    invocation_state={"user_id": "alice"},
)

# Denied: bob may only search
agent(
    "Delete record 42",
    invocation_state={"user_id": "bob"},
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { DogwoodAuthorization } from '@strands-agents/sdk/vended-interventions/dogwood'
import { z } from 'zod'

const dogwood = new DogwoodAuthorization({
  policies: `
    permit(principal == User::"alice", action, resource);

    permit(principal == User::"bob", action == Action::"search", resource);
  `,
  tools: [searchTool, deleteTool],
  principalResolver: (state) =>
    state.userId ? { type: 'User', id: String(state.userId) } : undefined,
})

const agent = new Agent({
  tools: [searchTool, deleteTool],
  interventions: [dogwood],
})

await agent.invoke('Delete record 42', {
  invocationState: { userId: 'alice' },
})

// Denied: bob may only search
await agent.invoke('Delete record 42', {
  invocationState: { userId: 'bob' },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::agent::InvocationState;
use strands::types::{JsonObject, ToolSpec};
use strands::vended_interventions::dogwood::{
    ContextEnricher,
    ContextEnricherInput,
    DogwoodAuthorization,
    DogwoodAuthorizationConfig,
    EntityRef,
    PrincipalResolver,
};

#[derive(Clone)]
struct UserId(String);

#[derive(Clone)]
struct Role(String);

fn main() -> strands::Result<()> {
    let principal = PrincipalResolver::new(
        |state: &InvocationState| {
            Ok(
                state
                    .get::<UserId>()
                    .map(|user| EntityRef::new("User", user.0)),
            )
        },
    );
    let context = ContextEnricher::new(
        |input: &ContextEnricherInput<'_>| {
            let mut session = JsonObject::new();
            let role = input
                .invocation_state
                .get::<Role>()
                .map_or_else(|| "none".into(), |role| role.0);
            session.insert("role".into(), role.into());
            Ok(session)
        },
    );
    let dogwood = DogwoodAuthorization::new(
        DogwoodAuthorizationConfig {
            policies: "permit(principal, action, resource);".into(),
            tools: Some(vec![ToolSpec::new("search", "Search")]),
            principal_resolver: Some(principal),
            context_enricher: Some(context),
            ..DogwoodAuthorizationConfig::default()
        },
    )?;
    let _ = dogwood;
    Ok(())
}
```
(( /tab "Rust" ))

When `principal_resolver``principalResolver``principal_resolver` returns `None``undefined``None`, the handler denies the call. No identity, no access.

Correlating history by principal needs nothing beyond the resolver. Every temporal predicate is pinned to the principal being decided, so one handler instance serves many users without their histories mixing: a search alice ran never unlocks a delete for bob.

A generated schema declares `User` as its only principal type, qualified by `namespace`, so a resolver returning any other type denies the call and a static `principal` of another type throws at construction. An undeclared type is not an error to Dogwood: a rule that scopes the principal simply never matches, so a `forbid` would silently not apply.

A policy that needs a field the tool arguments do not carry reads it from the `session` context group, which `context_enricher``contextEnricher``context_enricher` fills from `invocation_state``invocationState``invocation_state`: the policy reads it as `context.session.<field>`. Those fields reach the `when { … }` condition only, because the event schema declares a tool’s arguments and nothing else, so a temporal predicate cannot reference an enriched field.

Enriched fields need a declared schema in Python

Dogwood checks a request’s context against the action’s declared context type, and a generated schema cannot declare the enricher’s group. Python’s `context_enricher` therefore requires an `action_schema` that declares a `session` group on every tool action, and the constructor raises when it does not. TypeScript’s `contextEnricher` and Rust’s `context_enricher` are accepted against a generated schema.

## Policies in files

`policies` and `action_schema``actionSchema``action_schema` each take either source text or a path. A value ending in `.dw` or `.cedarschema` is read from disk:

(( tab "Python" ))
```python
from strands.vended_interventions.dogwood import (
    DogwoodAuthorization,
)

dogwood = DogwoodAuthorization(
    policies="./policies/agent.dw",
    action_schema="./policies/agent.cedarschema",
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { DogwoodAuthorization } from '@strands-agents/sdk/vended-interventions/dogwood'

const dogwood = new DogwoodAuthorization({
  policies: './policies/agent.dw',
  actionSchema: './policies/agent.cedarschema',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::vended_interventions::dogwood::{
    DogwoodAuthorization,
    DogwoodAuthorizationConfig,
};

fn main() -> strands::Result<()> {
    let dogwood = DogwoodAuthorization::new(
        DogwoodAuthorizationConfig {
            policies: "policies/agent.dw".into(),
            action_schema: Some(
                "policies/agent.cedarschema".into(),
            ),
            ..DogwoodAuthorizationConfig::default()
        },
    )?;
    let _ = dogwood;
    Ok(())
}
```
(( /tab "Rust" ))

The extension is what selects file over text, so a path with any other suffix is read as source and fails to parse rather than reporting a missing file.

Files are read, parsed, and validated in the constructor. There is no re-read at runtime, so an edited policy file takes effect the next time the handler is constructed.

## History and memory

History is never pruned; it grows with every call the handler decides. `reset()` drops it and keeps the handler deciding:

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.vended_interventions.dogwood import (
    DogwoodAuthorization,
)

@tool
def search(query: str) -> str:
    """Search for information."""
    return f"Results for: {query}"

# One agent per session: reset() clears every principal
dogwood = DogwoodAuthorization(
    policies=(
        'permit(principal, action == Action::"search",'
        " resource);"
    ),
    tools=[search],
    principal={"type": "User", "id": "alice"},
)

agent = Agent(tools=[search], interventions=[dogwood])

agent("Search for quarterly reports")

# The session is over: forget what the agent did, keep the
# policy set
dogwood.reset()
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The wasm engine uses roughly 1.7 KB per event.

```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { DogwoodAuthorization } from '@strands-agents/sdk/vended-interventions/dogwood'
import { z } from 'zod'

// One agent per session, because reset() clears every principal's history
const dogwood = new DogwoodAuthorization({
  policies: 'permit(principal, action == Action::"search", resource);',
  tools: [searchTool],
  principal: { type: 'User', id: 'alice' },
})

const agent = new Agent({ tools: [searchTool], interventions: [dogwood] })

await agent.invoke('Search for quarterly reports')

// The session is over: forget what the agent did, keep the policy set
dogwood.reset()
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::Arc;

use strands::types::ToolSpec;
use strands::vended_interventions::dogwood::{
    DogwoodAuthorization,
    DogwoodAuthorizationConfig,
    EntityRef,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let dogwood = Arc::new(DogwoodAuthorization::new(
        DogwoodAuthorizationConfig {
            policies: r#"
                permit(
                    principal,
                    action == Action::"search",
                    resource
                );
            "#
            .into(),
            tools: Some(vec![ToolSpec::new("search", "Search")]),
            principal: Some(EntityRef::new("User", "alice")),
            ..DogwoodAuthorizationConfig::default()
        },
    )?);
    let agent = Agent::builder()
        .interventions([Arc::clone(&dogwood)])
        .printer(false)
        .build()?;
    let _ = agent;
    dogwood.reset();
    Ok(())
}
```
(( /tab "Rust" ))

Calling `reset()` means holding the handler in a variable, as the example does, rather than constructing it inline in the `interventions` array: an agent exposes no way to reach an intervention back once it is built.

`reset()` clears every principal the instance has decided for, not one user’s history. A multi-tenant handler that resets when one session ends discards everyone else’s, and interventions are fixed at construction, so isolating histories means one agent per session rather than one handler per session.

History lives in memory only. It does not survive a process restart, and it is not part of an agent’s session state, so a resumed conversation starts with an empty history and a rule waiting on an earlier call will not fire.

## When a decision fails closed

Dogwood forces a deny on any evaluation error and clears the determining rules, so an error means something went wrong rather than the policy saying no. The handler reports the two cases with different denial reasons.

Tool arguments come from the model, so a request event can be malformed by a prompt. A decision that throws is treated as no decision and denies, naming the mismatch so the model can act on it when it retries. In Python the schema is enforced before any policy runs, so an argument the tool does not declare — or a required one the model left out — denies the call rather than reaching the tool.

A binding that can no longer be trusted to decide fails closed for good. In TypeScript a wasm trap, and in Rust a panic in the native engine, denies that call and every call after it. In Python a panic in the native binding ends the run rather than returning a verdict, and the handler denies every call after it.

The `on_error``onError``on_error` option controls what happens when the handler itself throws, for example when `principal_resolver``principalResolver``principal_resolver` raises:

-   `'throw'``'throw'``OnError::Throw` (default): rethrows to the caller
-   `'deny'``'deny'``OnError::Deny`: treats the failure as a denial
-   `'proceed'``'proceed'``OnError::Proceed`: runs the tool with no authorization check

Fail-open on handler errors

With `'proceed'``'proceed'``OnError::Proceed`, an exception from your resolver or enricher lets the tool call run unchecked. Use `'deny'``'deny'``OnError::Deny` when the agent relies on Dogwood to enforce access. A failed Dogwood decision denies regardless of this setting.

## Installation

Dogwood evaluation runs through an optional dependency:

(( tab "Python" ))
```bash
pip install strands-agents[dogwood]
```

The handler imports `dogwood` at module load, so importing `strands.vended_interventions.dogwood` raises an `ImportError` naming the extra when the package is missing.
(( /tab "Python" ))

(( tab "TypeScript" ))
```bash
npm install @strands-agents/sdk @aws/dogwood-wasm
```

The handler imports `@aws/dogwood-wasm` at module load, so the import throws when the package is missing. The module is about 9.4 MB on disk (2.9 MB gzipped).
(( /tab "TypeScript" ))

(( tab "Rust" ))
Enable the native Dogwood engine:

```bash
cargo add strands --features dogwood
```
(( /tab "Rust" ))

[Dogwood](https://github.com/dogwood-policy/dogwood)’s authors describe the implementation as a reference interpreter rather than a production one, and the published bindings inherit that, so treat this handler as experimental.

## Dogwood policy syntax

For the temporal operators, information providers, and event schema DSL, see the [Dogwood language reference](https://github.com/dogwood-policy/dogwood).

## Related pages

- [Cedar Authorization](/docs/user-guide/sdk/agents/interventions/cedar-authorization/index.md) (3 shared tags)
- [Approve before your agent acts](/docs/user-guide/sdk/agents/approve-before-acting/index.md) (2 shared tags)
- [Human in the loop](/docs/user-guide/sdk/agents/interventions/human-in-the-loop/index.md) (2 shared tags)
- [Interventions](/docs/user-guide/sdk/agents/interventions/index.md) (2 shared tags)
- [Creating a Custom Model Provider](/docs/user-guide/sdk/model-providers/custom_model_provider/index.md) (1 shared tag)
- [Run tools in the background](/docs/user-guide/sdk/tools/background-tasks/index.md) (1 shared tag)
- [Attack strategies](/docs/user-guide/evals-sdk/red-teaming/strategies/index.md) (1 shared tag)
- [Harmfulness evaluator](/docs/user-guide/evals-sdk/evaluators/harmfulness_evaluator/index.md) (1 shared tag)
- [Reading the report](/docs/user-guide/evals-sdk/red-teaming/reading_the_report/index.md) (1 shared tag)
- [Red teaming](/docs/user-guide/evals-sdk/red-teaming/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/vended_interventions/dogwood/dogwood.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_interventions/dogwood/dogwood.py)

### TypeScript

- [harness-sdk/strands-ts/src/vended-interventions/dogwood/dogwood.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/vended-interventions/dogwood/dogwood.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/vended_interventions/dogwood/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/vended_interventions/dogwood/mod.rs)
