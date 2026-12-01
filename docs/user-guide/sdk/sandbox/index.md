Agents are most effective when they can perform real actions rather than being constrained to text-only reasoning: executing shell commands, running code, and reading and writing files. But giving an agent unrestricted access to your host machine, especially the ability to run model-generated code, is a serious security risk.

A `Sandbox` gives the agent an execution environment for these operations while keeping the agent’s core process (model calls, hooks, state) decoupled. Now, the agent can run shell commands, write and execute code, and access a filesystem without compromising the host or its own runtime.

## How sandboxes work

There are two ways to think about sandboxed agents: running the entire agent *inside* a sandbox (a deployment concern, not an SDK feature), or giving the agent a sandbox *to use* for execution while the agent itself stays in your trusted infrastructure.

Strands implements the second pattern. The agent process runs on your host and handles model calls, tools, hooks, and state. The sandbox is a pluggable backend that receives only execution operations via a standard interface.

> **Diagram:** The agent runtime and the sandbox. On your infrastructure, the agent handles model calls, hooks, and state, and calls the sandbox tools, such as the shell and file editor tools that the Docker and SSH sandboxes vend. Only execution operations, meaning shell commands, code, and file reads and writes, cross into the sandbox, an environment you provision such as Docker, SSH, or a custom backend. The sandbox sends the output back to the tools: stdout, stderr, and the exit code.

All Sandbox implementations share the same abstract interface:

-   `execute_streaming``executeStreaming``execute_streaming`: run a shell command and stream output.
-   `execute_code_streaming``executeCodeStreaming``execute_code_streaming`: run code through an interpreter and stream output.
-   `read_file``readFile``read_file`: read bytes.
-   `write_file``writeFile``write_file`: write bytes.
-   `remove_file``removeFile``remove_file`: delete a file.
-   `list_files``listFiles``list_files`: list a directory.

The execution methods accept timeout, working-directory, environment, and cancellation options:

(( tab "Python" ))
`timeout` is measured in seconds and raises `SandboxTimeoutError` when it elapses. `cancel_signal` accepts a `threading.Event` and raises `SandboxAbortError` when the event is set.
(( /tab "Python" ))

(( tab "TypeScript" ))
`timeout` is measured in seconds and throws `SandboxTimeoutError` when it elapses. `signal` accepts an `AbortSignal` and throws `SandboxAbortError` when the signal fires.
(( /tab "TypeScript" ))

(( tab "Rust" ))
`ExecuteOptions::timeout` accepts a `Duration` and returns `SandboxTimeoutError` when it elapses. `ExecuteOptions::signal` accepts a `CancelSignal` and returns `SandboxAbortError` when the signal fires.
(( /tab "Rust" ))

## Getting started

Pass a sandbox to an agent through the `sandbox` parameter, and the agent’s commands and file operations will execute inside it.

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { DockerSandbox } from '@strands-agents/sdk/sandbox/docker'

const agent = new Agent({
  sandbox: new DockerSandbox({ container: 'my-container-id' }),
})

// The agent's sandbox_shell and sandbox_file_editor tools execute inside the container
await agent.invoke('List all files inside the current directory')
```

Pass `sandbox: false` to opt out explicitly and keep that intent stable if the default changes:

```typescript
const agent = new Agent({ sandbox: false })
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
agent = Agent(sandbox=DockerSandbox("my-container-id"))

# The agent's sandbox_shell and sandbox_file_editor tools execute inside the container
agent("List all files inside the current directory")
```
(( /tab "Python" ))

(( tab "Rust" ))
`Sandbox` supports custom backends. This example explicitly selects the host environment, which provides no isolation:

```rust
use strands::sandbox::NotASandboxLocalEnvironment;
use strands::Agent;

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .sandbox(NotASandboxLocalEnvironment::new())
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

The default is not a sandbox

The default backend runs sandbox operations directly on the host with the full permissions of the agent process. Treat it as convenience for trusted, local development only. For untrusted input or production runs, pass an explicit sandbox.

See [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md) for Docker and SSH configuration options, programmatic access, and streaming output.

## Using tools with sandboxes

### Default tools

(( tab "Python" ))
When a sandbox is configured, the agent automatically registers two tools so the model can operate in the sandboxed environment without additional setup:

-   **`sandbox_shell`** — Executes shell commands and returns output (stdout), error (stderr), and exit\_code (non-zero means the command failed). Each call runs in a fresh shell; state such as variables and the working directory does not persist across calls.
-   **`sandbox_file_editor`** — Views, creates, and edits files using absolute paths. Supports view (with line ranges), create, string replace, and insert operations.

If a tool with the same name is already registered on the agent, the sandbox-vended version is skipped. This lets you override a vended tool with a stricter variant:

```python
from strands.vended_tools import make_shell

sandbox = DockerSandbox("agent-workspace")

locked_shell = make_shell(
    sandbox=sandbox,
    name="sandbox_shell",
    description="Run read-only shell commands. Do not modify files.",
)

# The agent keeps locked_shell; the sandbox's own sandbox_shell is skipped
agent = Agent(sandbox=sandbox, tools=[locked_shell])
```

Custom implementations can override `get_tools()` to vend their own tools.
(( /tab "Python" ))

(( tab "TypeScript" ))
When a sandbox is configured, the agent automatically registers `sandbox_shell` and `sandbox_file_editor`. Register a tool with either name before sandbox initialization to replace the vended version:

```typescript
import { Agent } from '@strands-agents/sdk'
import { DockerSandbox } from '@strands-agents/sdk/sandbox/docker'
import { makeShell } from '@strands-agents/sdk/vended-tools/shell'

const sandbox = new DockerSandbox({ container: 'agent-workspace' })

const lockedShell = makeShell(sandbox, {
  name: 'sandbox_shell',
  description: 'Run read-only shell commands. Do not modify files.',
})

// The agent keeps lockedShell; the sandbox's own sandbox_shell is skipped
const agent = new Agent({ sandbox, tools: [lockedShell] })
```

Custom implementations can override `getTools()` to vend their own tools.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The base `Sandbox` and `PosixShellSandbox` implementations vend no tools. The following example registers a focused shell tool; register `read`, `write`, and `edit` the same way, or override `get_tools()` in a custom sandbox to vend your own set:

```rust
use strands::{tool, Agent, ToolError};

#[tool(description = "Run read-only shell commands. Do not modify files.")]
async fn sandbox_shell(command: String) -> Result<String, ToolError> {
    Ok(format!("Approved command: {command}"))
}

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .tools([SandboxShell])
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

### Custom tools

You can add your own tools by creating a tool that reads the sandbox from its context and passing it in the agent’s `tools` array:

(( tab "TypeScript" ))
```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { DockerSandbox } from '@strands-agents/sdk/sandbox/docker'
import { z } from 'zod'

const lint = tool({
  name: 'lint',
  description: 'Lint a file and return structured errors',
  inputSchema: z.object({
    path: z.string().describe('File path to lint'),
  }),
  callback: async (input, context) => {
    const result = await context!.agent.sandbox.execute(
      `eslint --format json ${input.path}`
    )
    const issues = JSON.parse(result.stdout)
    return issues.flatMap((f: any) => f.messages)
  },
})

const agent = new Agent({
  sandbox: new DockerSandbox({ container: 'my-dev-env' }),
  tools: [lint],
})
// Agent now has: sandbox_shell, sandbox_file_editor (vended) + lint (yours)
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
@tool(context="tool_context")
async def lint(path: str, tool_context: ToolContext) -> list:
    """Lint a file and return structured errors.

    Args:
        path: File path to lint.
        tool_context: Injected by the framework.
    """
    result = await tool_context.agent.sandbox.execute(f"eslint --format json {path}")
    issues = json.loads(result.stdout)
    return [msg for file in issues for msg in file["messages"]]


agent = Agent(
    sandbox=DockerSandbox("my-dev-env"),
    tools=[lint],
)
# Agent now has: sandbox_shell, sandbox_file_editor (vended) + lint (yours)
```
(( /tab "Python" ))

(( tab "Rust" ))
```rust
use strands::{tool, Agent, ToolContext, ToolError};

#[tool(description = "Run a command in the agent's sandbox.")]
async fn run_command(
    command: String,
    #[tool(context)] context: &ToolContext,
) -> Result<String, ToolError> {
    let result = context
        .agent()
        .sandbox()
        .execute(&command, Default::default())
        .await
        .map_err(ToolError::new)?;
    Ok(result.stdout)
}

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .tools([RunCommand])
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

Your custom tools use the same configured sandbox as the other sandbox-routed tools.

## Using plugins with sandboxes

The following vended plugins route their file I/O through the agent’s sandbox when one is configured:

-   **[Agent Skills](/docs/user-guide/sdk/plugins/skills/index.md)**: Skill files loaded from filesystem paths are read through the agent’s sandbox. Skills stored inside a container or on a remote host are accessible without copying them to the host. URL and inline skill sources are sandbox-independent.
-   **[Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md)**: When using `FileStorage` as the storage backend, offloaded artifacts are written to and read from the sandbox’s filesystem rather than the host. The plugin binds to the agent’s sandbox during initialization; no explicit wiring is needed.

## Next steps

-   [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md): the built-in Docker and SSH backends, programmatic access, and streaming
-   [Building a Custom Sandbox](/docs/user-guide/sdk/sandbox/custom-sandbox/index.md): target a backend the built-ins do not cover
-   [Vended Tools](/docs/user-guide/sdk/tools/vended-tools/index.md): the `sandbox_shell` and `sandbox_file_editor` tools

## Related pages

- [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md) (2 shared tags)
- [Building a Custom Sandbox](/docs/user-guide/sdk/sandbox/custom-sandbox/index.md) (2 shared tags)
- [Creating a Custom Model Provider](/docs/user-guide/sdk/model-providers/custom_model_provider/index.md) (1 shared tag)
- [Run tools in the background](/docs/user-guide/sdk/tools/background-tasks/index.md) (1 shared tag)
- [Tools](/docs/user-guide/sdk/bidi/tools/index.md) (1 shared tag)
- [Middleware](/docs/user-guide/sdk/agents/middleware/index.md) (1 shared tag)
- [Tool Executors](/docs/user-guide/sdk/tools/executors/index.md) (1 shared tag)
- [Approve before your agent acts](/docs/user-guide/sdk/agents/approve-before-acting/index.md) (1 shared tag)
- [Human in the loop](/docs/user-guide/sdk/agents/interventions/human-in-the-loop/index.md) (1 shared tag)
- [Agents as tools](/docs/user-guide/sdk/multi-agent/agents-as-tools/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/sandbox/base.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/sandbox/base.py)

### TypeScript

- [harness-sdk/strands-ts/src/sandbox/base.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/sandbox/base.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/sandbox/base.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/sandbox/base.rs)
