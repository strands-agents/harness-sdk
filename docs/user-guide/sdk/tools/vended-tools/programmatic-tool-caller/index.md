Lets the model orchestrate the agent’s other tools by writing Python, instead of making one tool call per model round trip. The model calls the tool with a single `code` string. The code runs in a [Monty](https://github.com/pydantic/monty) sandbox with every other registered tool exposed as an `async` function, and only the text it prints returns to the model.

Add it when a task takes many tool calls that the model can plan up front (read twenty files, call an API once per row, fan out to subagents), or when intermediate results are large. A tool’s return value stays in the code’s scope unless the code prints it, so the bulk never enters the context window.

*Supported in: Node.js (TypeScript); Python; Rust.*

Install required

(( tab "Python" ))
`programmatic_tool_caller` requires the optional `programmatic-tool-caller` extra, which installs `pydantic-monty`:

```bash
pip install 'strands-agents[programmatic-tool-caller]'
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The sandbox requires the `@pydantic/monty` package, version 1.6 or later, which the SDK does not install for you:

```bash
npm install @pydantic/monty@^1.6.0
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The tool ships in the `strands-harness` crate and works with a plain `strands` agent:

```bash
cargo add strands-harness strands
```

To isolate interpreter crashes and hard-cap its memory, also install the worker version the crate pins. Without it, the interpreter runs in your process with a warning:

```bash
cargo install monty-runtime --version 1.5.0 --locked
```
(( /tab "Rust" ))

## Usage

Register the tool next to the tools the code should call:

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { programmaticToolCaller } from '@strands-agents/sdk/vended-tools/programmatic-tool-caller'
import { read } from '@strands-agents/sdk/vended-tools/read'

const agent = new Agent({ tools: [programmaticToolCaller, read] })
await agent.invoke(
  'Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py'
)
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
from strands import Agent
from strands.vended_tools import programmatic_tool_caller, read

agent = Agent(tools=[programmatic_tool_caller, read])
agent("Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py")
```
(( /tab "Python" ))

(( tab "Rust" ))
```rust
use strands::vended_tools::read::read;
use strands::{Agent, tool_list};
use strands_harness::tools::programmatic_tool_caller::{ProgrammaticToolCallerConfig, programmatic_tool_caller};

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let caller = programmatic_tool_caller(ProgrammaticToolCallerConfig::default());
    let mut agent = Agent::builder().tools(tool_list![caller, read()]).build()?;
    agent
        .invoke("Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py")
        .await?;
    Ok(())
}
```
(( /tab "Rust" ))

## What the code can do

The tool description tells the model how to write the code:

-   **Call tools.** Each exposed tool is an `async` function that takes keyword arguments only: `await tool_name(key=value)`. `asyncio.gather` runs calls concurrently. A run that ends with calls still unfinished (not awaited, or left behind by a failed `asyncio.gather`) cancels them and returns an error naming those tools. In Rust, such calls are dropped without an error.
-   **Print what matters.** Only text sent to `print()` returns to the model.
-   **Use results as data.** Structured content and JSON text (an object or array) arrive parsed, as a `dict` or `list`. Anything else arrives as a string.
-   **Catch failures.** A tool that fails raises a `RuntimeError`, which the code can catch.
-   **Use aliases for awkward names.** A tool whose name is not a valid Python identifier, such as `fetch-url` or `ns.fetch`, is also available with those characters replaced by underscores: `fetch_url`, `ns_fetch`. No alias is created when it would collide with another tool’s name or alias.

For the prompt above, the model might write:

```python
import asyncio

paths = ["/app/src/agent.py", "/app/src/tools.py", "/app/src/hooks.py"]
try:
    files = await asyncio.gather(*[read(path=path) for path in paths])
except RuntimeError as error:
    print(f"read failed: {error}")
else:
    for path, text in zip(paths, files):
        print(path, text.count("TODO"))
```

The model receives one short line per file. The file contents never enter the context window.

Monty implements a subset of Python. The default description lists the standard library modules the code can import (`asyncio`, `json`, `re`, `math`, `datetime`, and a few more) and the features that are missing: generators, class inheritance, and `del`.

## Stream the output

In Python and TypeScript, while the code runs, the tool emits what it prints as [tool stream events](/docs/user-guide/sdk/tools/custom-tools/index.md#tool-streaming), so an application can show progress before the run ends. The data of each event is an object with `type` set to `print` and the printed `text`:

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import {
  programmaticToolCaller,
  type ProgrammaticToolCallerPrintEvent,
} from '@strands-agents/sdk/vended-tools/programmatic-tool-caller'
import { read } from '@strands-agents/sdk/vended-tools/read'

const agent = new Agent({ tools: [programmaticToolCaller, read], printer: false })
const prompt =
  'Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py'
for await (const event of agent.stream(prompt)) {
  if (event.type === 'toolStreamUpdateEvent') {
    const data = event.event.data as ProgrammaticToolCallerPrintEvent | undefined
    if (data?.type === 'print') {
      process.stdout.write(data.text)
    }
  }
}
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
import asyncio

from strands import Agent
from strands.vended_tools import programmatic_tool_caller, read

agent = Agent(tools=[programmatic_tool_caller, read], callback_handler=None)


async def main():
    prompt = "Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py"
    async for event in agent.stream_async(prompt):
        data = event.get("tool_stream_event", {}).get("data")
        if isinstance(data, dict) and data.get("type") == "print":
            print(data["text"], end="")


asyncio.run(main())
```
(( /tab "Python" ))

(( tab "Rust" ))
The Rust tool does not stream what the code prints. The output arrives once, as the tool result.
(( /tab "Rust" ))

-   The text arrives as it was printed, newlines included. One event can carry several `print()` calls, and streaming stops at the [output limit](#limits).
-   The model does not see these events. It receives the whole output once, as the tool result.
-   Only the code’s own output is streamed. Stream events from the tools the code calls are not forwarded.
-   In Python, the last stream event of a call carries the tool result instead of a print, so check `type` before reading `text`.
-   In TypeScript on the WebAssembly fallback (see [Limits](#limits)), events arrive when the code awaits a tool or ends, not while it computes.

## Configuration

`make_programmatic_tool_caller``makeProgrammaticToolCaller``make_programmatic_tool_caller` creates a tool with its own settings:

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { makeProgrammaticToolCaller } from '@strands-agents/sdk/vended-tools/programmatic-tool-caller'
import { read } from '@strands-agents/sdk/vended-tools/read'
import { write } from '@strands-agents/sdk/vended-tools/write'

const programmaticToolCaller = makeProgrammaticToolCaller({
  allowedTools: ['read'], // the code can read files, but not write them
  timeout: 300_000, // 5 minutes for the whole run
  toolTimeout: 60_000, // 1 minute for each tool call the code makes
})
const agent = new Agent({ tools: [programmaticToolCaller, read, write] })
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
from strands import Agent
from strands.vended_tools import make_programmatic_tool_caller, read, write

programmatic_tool_caller = make_programmatic_tool_caller(
    allowed_tools=["read"],  # the code can read files, but not write them
    timeout=300,  # 5 minutes for the whole run
    tool_timeout=60,  # 1 minute for each tool call the code makes
)
agent = Agent(tools=[programmatic_tool_caller, read, write])
```
(( /tab "Python" ))

(( tab "Rust" ))
```rust
use std::time::Duration;

use strands::vended_tools::{read::read, write::write};
use strands::{Agent, tool_list};
use strands_harness::tools::programmatic_tool_caller::{
    MakeProgrammaticToolCallerOptions, make_programmatic_tool_caller,
};

fn agent() -> strands::Result<Agent> {
    let caller = make_programmatic_tool_caller(
        MakeProgrammaticToolCallerOptions::builder()
            .allowed_tools(vec!["read".to_owned()]) // the code can read files, but not write them
            .timeout(Some(Duration::from_secs(300))) // 5 minutes for the whole run
            .build(),
    );
    Agent::builder().tools(tool_list![caller, read(), write()]).build()
}
```

See [`MakeProgrammaticToolCallerOptions`](/docs/api/rust/reference/strands_harness/tools/programmatic_tool_caller/struct.MakeProgrammaticToolCallerOptions.html) for every option.
(( /tab "Rust" ))

-   `allowed_tools``allowedTools``allowed_tools`: registry names of the tools the code can call. Defaults to every other registered tool.
-   `timeout`: wall-clock ceiling for one run, tool calls included. Defaults to 60 minutes (15 minutes in Rust). When it expires, the run stops and the model receives an error, along with anything the code already printed.
-   `tool_timeout` (Python) or `toolTimeout` (TypeScript): wall-clock ceiling for one tool call made by the code. Defaults to 30 minutes. An expired call raises a `RuntimeError` that the code can catch. The tool is asked to cancel, but one that cannot be interrupted may still finish. Rust has no per-call timeout; only `timeout` bounds the run.
-   `name` and `description`: the tool name (`programmatic_tool_caller` by default) and the description shown to the model.
-   `isolation` (Rust only): where the interpreter runs. The default, `Isolation::Auto`, uses the worker from `MONTY_BIN` or `PATH` when it finds one and otherwise runs in-process. `Isolation::Subprocess(path)` names the worker, and `Isolation::InProcess` skips it.

Timeouts are in seconds in Python (defaults `3600` and `1800`) and in milliseconds in TypeScript (defaults `3_600_000` and `1_800_000`). Pass `None``Infinity``None` to disable one. In Python and TypeScript any other value must be a positive, finite number, and in TypeScript a whole number of at most 2,147,483,647 ms (about 24.8 days), or the tool cannot be created. In Rust the timeout is a `Duration`, set with `.timeout(Some(duration))`.

The defaults are long on purpose, so the code can drive slow tools such as subagents. Lower them when you want tighter bounds.

## Limits

Every run has fixed limits that are separate from the timeouts:

-   **Compute:** 60 seconds of interpreter time. The clock pauses while a tool call is in flight, so slow tools do not count against it.
-   **Memory:** 256 MiB. In Rust this is a hard cap only when the interpreter runs in the worker. In-process, it bounds each allocation, not the total.
-   **Suspensions:** 1,000 per run, which is roughly 500 to 1,000 tool calls. Calls made with `asyncio.gather` cost more than calls awaited one at a time, except in Rust, where they cost less.
-   **Sleep:** `time.sleep` and `asyncio.sleep` wait for at most 10 seconds each (no cap in Rust). A sleep is one suspension and does not count as compute, so the run timeout is what bounds code that sleeps in a loop.
-   **Concurrency:** 10 tool calls in flight at once. Further calls wait for a free slot.
-   **Output:** 200,000 characters. Longer output is truncated.

In TypeScript, the tool falls back to a WebAssembly build of Monty when the native addon cannot load, for example on Alpine Linux or a glibc older than 2.38 (Amazon Linux 2023 and earlier, Ubuntu 22.04). That build has the same limits but runs the code more slowly, and a run that times out or is cancelled while the code is computing loses what it printed since its last tool call.

Also in TypeScript, a run that times out or is cancelled while the code is computing returns at once, but its interpreter keeps running in the background until the compute limit ends it, and the Node.js process does not exit before then.

## Hooks and interventions

Tool calls made by the code fire the agent’s `BeforeToolCallEvent` and `AfterToolCallEvent` [hooks](/docs/user-guide/sdk/agents/hooks/index.md), so [interventions](/docs/user-guide/sdk/agents/interventions/index.md) and other policies apply to them:

-   A call that a policy denies raises a `RuntimeError` in the code.
-   A call that needs approval through an [interrupt](/docs/user-guide/sdk/interrupts/index.md) is refused the same way, because a call made from code cannot prompt. The error tells the model to make that call as a normal tool call instead.

These calls go through the agent’s tool executor, like the calls the model makes, so tool [middleware](/docs/user-guide/sdk/agents/middleware/index.md) and `AfterToolCallEvent.retry` apply to them too.

A programmatic tool caller is never exposed to the code: not itself, and not another instance, even when its name is in `allowed_tools``allowedTools``allowed_tools`.

## Security

Monty is a language-level sandbox, not an OS-level one. The code has no filesystem, network, environment, or subprocess access of its own, but it reaches exactly what the agent’s tools reach: with a shell tool registered, the code can run shell commands. Narrow what the code can call with `allowed_tools``allowedTools``allowed_tools`. For an OS boundary around the tools themselves, run the agent in a [sandbox](/docs/user-guide/sdk/sandbox/index.md).

Full API reference: [TypeScript](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/vended-tools/programmatic-tool-caller/README.md)

## Related pages

- [A2A Client](/docs/user-guide/sdk/tools/vended-tools/a2a-client/index.md) (1 shared tag)
- [Attach and invoke tools](/docs/user-guide/sdk/tools/using-tools/index.md) (1 shared tag)
- [Bash / shell](/docs/user-guide/sdk/tools/vended-tools/shell/index.md) (1 shared tag)
- [Create custom tools](/docs/user-guide/sdk/tools/custom-tools/index.md) (1 shared tag)
- [Edit](/docs/user-guide/sdk/tools/vended-tools/edit/index.md) (1 shared tag)
- [File editor](/docs/user-guide/sdk/tools/vended-tools/file-editor/index.md) (1 shared tag)
- [Graph](/docs/user-guide/sdk/tools/vended-tools/graph/index.md) (1 shared tag)
- [Handoff to User](/docs/user-guide/sdk/tools/vended-tools/handoff-to-user/index.md) (1 shared tag)
- [HTTP request](/docs/user-guide/sdk/tools/vended-tools/http-request/index.md) (1 shared tag)
- [MCP Router](/docs/user-guide/sdk/tools/vended-tools/mcp-router/index.md) (1 shared tag)


## Implementation

### TypeScript

- [harness-sdk/strands-ts/src/vended-tools/programmatic-tool-caller/programmatic-tool-caller.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/vended-tools/programmatic-tool-caller/programmatic-tool-caller.ts)

### Python

- [harness-sdk/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/tools/programmatic_tool_caller.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/tools/programmatic_tool_caller.rs)
