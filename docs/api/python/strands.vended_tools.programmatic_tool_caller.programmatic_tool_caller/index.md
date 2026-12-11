`programmatic_tool_caller`: let the agent orchestrate its other tools with Python code.

The model calls this tool with a `code` string; the code runs in a `Monty <https://github.com/pydantic/monty>`\_ sandbox with every other registered tool exposed as an `async` function, so the model can chain, loop over, filter, and parallelize tool calls in a single turn instead of one tool call per model round-trip. Only text the code sends to `print()` is returned to the model; a tool’s return value stays in the code’s local scope unless printed, which keeps large intermediate payloads out of the context window.

Security posture: Monty is a Python interpreter written in Rust that performs no host operations itself. It has no network, FFI, or process access, and it hands filesystem and environment calls to the host, which refuses them because this tool mounts no directory and installs no OS handler. The interpreter runs in a separate worker process with memory/time/recursion limits enforced by the VM. The only way out of the sandbox is the tool functions handed in here, so the sandbox reaches exactly what the agent’s own tools reach. This is a language-level sandbox, not an OS-level one; for an OS boundary around the *tools*, run the agent under a Docker/SSH sandbox.

Interventions apply to the tool calls the code makes: inner calls run through the agent’s normal executor with the parent call’s `invocation_state`, so an autonomous policy (Cedar, a natural-language risk policy) that denies a call blocks it and the code sees a catchable `RuntimeError`. Interrupt-based human approval cannot prompt from inside a direct call, so a call gated that way raises a catchable error instead of pausing.

## ProgrammaticToolCallerPrintEvent

```python
class ProgrammaticToolCallerPrintEvent(TypedDict)
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:82](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L82)

Data of the tool stream events the tool emits while the code runs: output as the code prints it.

## \_Run

```python
class _Run()
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:251](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L251)

What the tool functions of one run share: the concurrency slots and the calls not yet finished.

#### cancel\_calls

```python
async def cancel_calls() -> list[str]
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:258](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L258)

Cancel the calls the sandbox left queued or in flight when the code ended; return their tool names.

## \_Output

```python
class _Output()
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:328](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L328)

Collects the code’s `print()` output, capped at `_MAX_OUTPUT_CHARS`.

The sandbox calls it from its own thread; `on_print` runs there after each chunk is buffered.

#### take

```python
def take() -> str
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:349](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L349)

Return what was printed since the last call, stopping at the cap.

#### with\_error

```python
def with_error(message: str) -> str
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:360](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L360)

Return the error message, preceded by whatever the code printed before failing.

Both share the cap (a traceback can carry a huge exception message): the error keeps at least half, the output the rest.

#### make\_programmatic\_tool\_caller

```python
def make_programmatic_tool_caller(
    *,
    allowed_tools: list[str] | None = None,
    name: str = "programmatic_tool_caller",
    description: str = DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION,
    timeout: float | None = _DEFAULT_TIMEOUT,
    tool_timeout: float | None = _DEFAULT_TOOL_TIMEOUT
) -> DecoratedFunctionTool
```

Defined in: [src/strands/vended\_tools/programmatic\_tool\_caller/programmatic\_tool\_caller.py:424](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_tools/programmatic_tool_caller/programmatic_tool_caller.py#L424)

Create a programmatic-tool-caller tool.

The returned tool executes agent-authored Python code in a Monty sandbox in which the agent’s other tools are exposed as `async` functions (`await tool_name(...)`). Only `print()` output is returned. While the code runs, the tool also streams that output as tool stream events whose data is `\{"type": "print", "text": "..."}`.

**Arguments**:

-   `allowed_tools` - Registry names of the tools to expose to the code. `None` (the default) exposes every other registered tool. No programmatic tool caller is ever exposed, this one or another instance, even if named here.
-   `name` - Tool name. Defaults to `"programmatic_tool_caller"`.
-   `description` - Tool description shown to the model.
-   `timeout` - Wall-clock ceiling in seconds for a run, tool calls included, or `None` to disable it. Defaults to 3600 (60 minutes). When it expires, tool calls in flight are cancelled and the run returns once they have unwound. The code’s own compute time is bounded separately by the sandbox.
-   `tool_timeout` - Wall-clock ceiling in seconds for one tool call made by the code, or `None` to disable it. Defaults to 1800 (30 minutes). A call that exceeds it raises a `RuntimeError` the code can catch. The tool is cancelled, but one that cannot be interrupted, such as a synchronous tool, may still finish.

**Returns**:

A decorated tool that runs code with access to the agent’s other tools.

**Raises**:

-   `ValueError` - If `timeout` or `tool_timeout` is not a positive, finite number or `None`.

#### programmatic\_tool\_caller

Default programmatic tool caller. Exposes every other registered tool.