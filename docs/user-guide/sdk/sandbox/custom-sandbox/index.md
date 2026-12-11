Looking for something beyond the built-in implementations? Build a custom sandbox when your execution environment is not a local Docker container or an SSH host: a microVM, a cloud code-execution API, or a managed runtime. The agent loop, model, and vended tools all stay the same; you only implement the methods that run commands and access files in your backend.

## Extending PosixShellSandbox

`PosixShellSandbox` reduces the implementation burden to one method. Implement `execute_streaming``executeStreaming``execute_streaming` to run a shell command through your backend and stream its output, and you get everything else for free:

-   Code execution via base64-encoded heredoc piped to the interpreter
-   File read/write via base64 encoding over the shell
-   Directory listing via `ls`

Both `DockerSandbox` and `SshSandbox` extend `PosixShellSandbox`.

(( tab "TypeScript" ))
```typescript
import { spawn } from 'node:child_process'
import { PosixShellSandbox } from '@strands-agents/sdk/sandbox'
import type {
  ExecuteOptions,
  StreamChunk,
  ExecutionResult,
} from '@strands-agents/sdk/sandbox'

class FirecrackerSandbox extends PosixShellSandbox {
  constructor(private readonly vmId: string) {
    super()
  }

  async *executeStreaming(
    command: string,
    options?: ExecuteOptions
  ): AsyncGenerator<StreamChunk | ExecutionResult, void, undefined> {
    const proc = spawn('fc-exec', [this.vmId, 'sh', '-c', command])

    let stdout = ''
    let stderr = ''
    for await (const data of proc.stdout) {
      const text = data.toString()
      stdout += text
      yield { type: 'streamChunk', data: text, streamType: 'stdout' }
    }
    for await (const data of proc.stderr) {
      const text = data.toString()
      stderr += text
      yield { type: 'streamChunk', data: text, streamType: 'stderr' }
    }
    const exitCode: number = await new Promise((resolve) =>
      proc.on('close', (code) => resolve(code ?? 0))
    )
    yield { type: 'executionResult', exitCode, stdout, stderr, outputFiles: [] }
  }
```
(( /tab "TypeScript" ))

(( tab "Python" ))
```python
import asyncio
from collections.abc import AsyncGenerator
from typing import Any

from strands.sandbox import PosixShellSandbox
from strands.sandbox.types import ExecutionResult, StreamChunk


class FirecrackerSandbox(PosixShellSandbox):
    """Run commands in a Firecracker microVM addressed by id."""

    def __init__(self, vm_id: str) -> None:
        self.vm_id = vm_id

    async def execute_streaming(
        self,
        command: str,
        *,
        timeout: float | None = None,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[StreamChunk | ExecutionResult, None]:
        proc = await asyncio.create_subprocess_exec(
            "fc-exec", self.vm_id, "sh", "-c", command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        if stdout:
            yield StreamChunk(data=stdout.decode(), stream_type="stdout")
        if stderr:
            yield StreamChunk(data=stderr.decode(), stream_type="stderr")
        yield ExecutionResult(
            exit_code=proc.returncode or 0,
            stdout=stdout.decode(),
            stderr=stderr.decode(),
        )
```
(( /tab "Python" ))

(( tab "Rust" ))
The Rust example uses the `futures` crate:

```bash
cargo add futures
```

```rust
use futures::stream;
use strands::sandbox::{
    ExecuteOptions,
    ExecutionResult,
    ExecutionStream,
    PosixShellSandbox,
};

struct RemoteShell;

impl PosixShellSandbox for RemoteShell {
    fn execute_streaming(
        &self,
        command: &str,
        _options: ExecuteOptions,
    ) -> ExecutionStream {
        let result = ExecutionResult::new(
            0,
            format!("remote output for {command}"),
            "",
        );
        Box::pin(stream::iter([Ok(result.into())]))
    }
}
```
(( /tab "Rust" ))

## Vending tools from a custom sandbox

(( tab "TypeScript" ))
Override `getTools()` to vend `sandbox_shell` and `sandbox_file_editor` from your custom sandbox:

```typescript
import type { Tool } from '@strands-agents/sdk'
import { makeShell } from '@strands-agents/sdk/vended-tools/shell'
import { makeFileEditor } from '@strands-agents/sdk/vended-tools/file-editor'

override getTools(): Tool[] {
  return [
    makeFileEditor(this, { name: 'sandbox_file_editor' }),
    makeShell(this, { name: 'sandbox_shell' }),
  ]
}
```
(( /tab "TypeScript" ))

(( tab "Python" ))
Override `get_tools()` to vend `sandbox_shell` and `sandbox_file_editor` from your custom sandbox:

```python
from strands.types.tools import AgentTool
from strands.vended_tools import make_file_editor, make_shell


# Inside your custom sandbox class:
def get_tools(self) -> list[AgentTool]:
    return [
        make_file_editor(sandbox=self, name="sandbox_file_editor"),
        make_shell(sandbox=self, name="sandbox_shell"),
    ]
```
(( /tab "Python" ))

(( tab "Rust" ))
The base implementations vend no tools. Return the focused tools you want the agent to receive from your sandbox’s `get_tools()` method. This helper builds `shell`, `read`, `write`, and `edit`; each resolves the calling agent’s sandbox:

```rust
use std::sync::Arc;

use strands::vended_tools::edit::edit;
use strands::vended_tools::read::read;
use strands::vended_tools::shell::{
    make_shell,
    MakeShellOptions,
};
use strands::vended_tools::write::write;
use strands::Tool;

fn get_tools() -> Vec<Arc<dyn Tool>> {
    let shell = make_shell(MakeShellOptions::default())
        .expect("default shell options are valid");
    vec![
        Arc::new(shell),
        Arc::new(read()),
        Arc::new(write()),
        Arc::new(edit()),
    ]
}
```
(( /tab "Rust" ))

## Extend the base interface directly

For environments with native API access, implement `Sandbox` directly: `execute_streaming``executeStreaming``execute_streaming`, `execute_code_streaming``executeCodeStreaming``execute_code_streaming`, `read_file``readFile``read_file`, `write_file``writeFile``write_file`, `remove_file``removeFile``remove_file`, and `list_files``listFiles``list_files`.

Prefer the shell base whenever your backend can run `sh -c`. Reach for the raw interface only when shaping every operation as a shell command would be a worse fit than calling your backend’s native API.

## Security

A custom sandbox is a boundary only when the environment behind it is isolated. The interface routes operations; it does not confine them. Whatever the agent can reach through your `execute_streaming` implementation (the method that runs commands in your environment), it can reach.

A container running as root with the host filesystem mounted is not a boundary, even though it uses the same `Sandbox` interface as a locked-down container. The security comes from the environment you provision, not from the interface itself. Scope the environment to the least privilege the task needs, and treat that configuration as the actual control.

## Next steps

-   [Sandbox Overview](/docs/user-guide/sdk/sandbox/index.md): what a sandbox is, the tools it vends, and plugin compatibility
-   [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md): the built-in Docker and SSH backends
-   [Vended Tools](/docs/user-guide/sdk/tools/vended-tools/index.md): ready-made shell and file tools

## Related pages

- [Available Sandboxes](/docs/user-guide/sdk/sandbox/available-sandboxes/index.md) (2 shared tags)
- [Sandbox](/docs/user-guide/sdk/sandbox/index.md) (2 shared tags)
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

- [harness-sdk/strands-py/src/strands/sandbox/posix_shell.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/sandbox/posix_shell.py)

### TypeScript

- [harness-sdk/strands-ts/src/sandbox/posix-shell.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/sandbox/posix-shell.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/sandbox/base.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/sandbox/base.rs)
- [harness-sdk/strands-rs/strands/src/sandbox/posix_shell.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/sandbox/posix_shell.rs)
