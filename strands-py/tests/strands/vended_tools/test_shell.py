"""Tests for the shell tool.

The shell tool routes commands through the agent's sandbox (or a bound one).
Each call runs in a fresh shell; state does not persist across calls. These
spawn ``sh`` and require POSIX, so they are skipped on Windows.
"""

import asyncio
import json
import sys
from types import SimpleNamespace

import pytest

from strands import Agent
from strands.sandbox.errors import SandboxAbortError, SandboxTimeoutError
from strands.sandbox.not_a_sandbox_local_environment import NotASandboxLocalEnvironment
from strands.types.tools import ToolContext
from strands.vended_tools.shell import make_shell, shell
from strands.vended_tools.shell.types import (
    SANDBOX_SHELL_DESCRIPTION,
    SANDBOX_SHELL_STDIO_DESCRIPTION,
    ShellExecutionError,
)
from tests.fixtures.mocked_model_provider import MockedModelProvider

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell required")


def _tool_context(sandbox: NotASandboxLocalEnvironment | None = None) -> ToolContext:
    """Build a ToolContext whose agent exposes a sandbox (or a fresh one)."""
    agent = SimpleNamespace(sandbox=sandbox or NotASandboxLocalEnvironment())
    return ToolContext(tool_use={"name": "shell", "toolUseId": "id", "input": {}}, agent=agent, invocation_state={})


class TestMakeShell:
    """Tests for a shell tool with a sandbox bound at creation."""

    @pytest.fixture
    def sandbox_shell(self):
        return make_shell(sandbox=NotASandboxLocalEnvironment())

    @pytest.mark.asyncio
    async def test_executes_command_via_sandbox(self, sandbox_shell):
        result = await sandbox_shell(command='echo "hello sandbox"', tool_context=_tool_context())
        assert "hello sandbox" in result["output"]
        assert result["error"] == ""
        assert result["exit_code"] == 0

    @pytest.mark.asyncio
    async def test_captures_stderr_via_sandbox(self, sandbox_shell):
        result = await sandbox_shell(command='echo "oops" >&2', tool_context=_tool_context())
        assert "oops" in result["error"]
        assert result["exit_code"] == 0

    @pytest.mark.asyncio
    async def test_reports_nonzero_exit_code(self, sandbox_shell):
        result = await sandbox_shell(command="exit 42", tool_context=_tool_context())
        assert result["exit_code"] == 42

    @pytest.mark.asyncio
    async def test_does_not_persist_state_between_calls(self, sandbox_shell):
        await sandbox_shell(command="export MY_VAR=hello", tool_context=_tool_context())
        result = await sandbox_shell(command='echo "${MY_VAR:-empty}"', tool_context=_tool_context())
        assert result["output"].strip() == "empty"

    @pytest.mark.asyncio
    async def test_respects_timeout(self, sandbox_shell):
        with pytest.raises(SandboxTimeoutError):
            await sandbox_shell(command="sleep 10", tool_context=_tool_context(), timeout=0.1)

    @pytest.mark.asyncio
    async def test_timeout_error_carries_partial_output_with_success_field_names(self, sandbox_shell):
        with pytest.raises(SandboxTimeoutError) as exc_info:
            await sandbox_shell(
                command="echo partial; echo warn >&2; sleep 5", tool_context=_tool_context(), timeout=0.3
            )
        partial = {"output": "partial\n", "error": "warn\n", "exit_code": 124}
        assert str(exc_info.value) == f"Execution timed out after 0.3 seconds\n{json.dumps(partial)}"

    @pytest.mark.asyncio
    async def test_stops_the_command_when_the_tool_call_is_cancelled(self, sandbox_shell):
        ctx = _tool_context()
        asyncio.get_event_loop().call_later(0.3, ctx.cancel_signal.set)
        # SandboxAbortError, not ShellExecutionError: cancellation is not a shell failure.
        with pytest.raises(SandboxAbortError) as exc_info:
            await sandbox_shell(command="echo partial; echo warn >&2; sleep 60", tool_context=ctx)
        partial = {"output": "partial\n", "error": "warn\n", "exit_code": 130}
        assert str(exc_info.value) == f"Execution aborted\n{json.dumps(partial)}"

    @pytest.mark.asyncio
    async def test_wraps_sandbox_error_as_shell_execution_error(self):
        class _BoomSandbox(NotASandboxLocalEnvironment):
            async def execute(self, *args, **kwargs):
                raise ValueError("boom")

        t = make_shell(sandbox=_BoomSandbox())
        with pytest.raises(ShellExecutionError, match="boom"):
            await t(command="echo hi", tool_context=_tool_context())

    @pytest.mark.asyncio
    async def test_execution_error_is_still_a_runtime_error(self):
        class _BoomSandbox(NotASandboxLocalEnvironment):
            async def execute(self, *args, **kwargs):
                raise ValueError("boom")

        t = make_shell(sandbox=_BoomSandbox())
        with pytest.raises(RuntimeError, match="boom"):
            await t(command="echo hi", tool_context=_tool_context())


class TestStdioResultKeys:
    """Tests for ``result_keys="stdout_stderr"``."""

    @pytest.fixture
    def stdio_shell(self):
        return make_shell(sandbox=NotASandboxLocalEnvironment(), result_keys="stdout_stderr")

    @pytest.mark.asyncio
    async def test_returns_stdout_stderr_exit_code(self, stdio_shell):
        result = await stdio_shell(command="echo out; echo warn >&2; exit 3", tool_context=_tool_context())
        assert result == {"stdout": "out\n", "stderr": "warn\n", "exit_code": 3}

    @pytest.mark.asyncio
    async def test_timeout_partial_uses_stdio_keys(self, stdio_shell):
        with pytest.raises(SandboxTimeoutError) as exc_info:
            await stdio_shell(command="echo partial; echo warn >&2; sleep 5", tool_context=_tool_context(), timeout=0.3)
        partial = {"stdout": "partial\n", "stderr": "warn\n", "exit_code": 124}
        assert str(exc_info.value) == f"Execution timed out after 0.3 seconds\n{json.dumps(partial)}"

    @pytest.mark.asyncio
    async def test_returns_stdio_keys_for_a_successful_command(self, stdio_shell):
        result = await stdio_shell(command="echo out", tool_context=_tool_context())
        assert result == {"stdout": "out\n", "stderr": "", "exit_code": 0}

    @pytest.mark.asyncio
    async def test_keeps_large_output_on_both_streams_apart(self, stdio_shell):
        command = "head -c 300000 /dev/zero | tr '\\0' o; head -c 200000 /dev/zero | tr '\\0' e >&2"
        result = await stdio_shell(command=command, tool_context=_tool_context())
        assert result == {"stdout": "o" * 300000, "stderr": "e" * 200000, "exit_code": 0}

    @pytest.mark.asyncio
    async def test_cancel_partial_uses_stdio_keys(self, stdio_shell):
        ctx = _tool_context()
        asyncio.get_event_loop().call_later(0.3, ctx.cancel_signal.set)
        with pytest.raises(SandboxAbortError) as exc_info:
            await stdio_shell(command="echo partial; echo warn >&2; sleep 60", tool_context=ctx)
        partial = {"stdout": "partial\n", "stderr": "warn\n", "exit_code": 130}
        assert str(exc_info.value) == f"Execution aborted\n{json.dumps(partial)}"

    # Pins the result that existing callers read: the opt-in must not change it.
    @pytest.mark.parametrize("kwargs", [{}, {"result_keys": "output_error"}])
    @pytest.mark.asyncio
    async def test_default_keys_are_unchanged(self, kwargs):
        tool = make_shell(sandbox=NotASandboxLocalEnvironment(), **kwargs)
        result = await tool(command="echo out; echo warn >&2; exit 3", tool_context=_tool_context())
        assert result == {"output": "out\n", "error": "warn\n", "exit_code": 3}
        assert tool.tool_spec["description"] == SANDBOX_SHELL_DESCRIPTION

    def test_default_description_matches_keys(self, stdio_shell):
        assert stdio_shell.tool_spec["description"] == SANDBOX_SHELL_STDIO_DESCRIPTION

    def test_rejects_unknown_result_keys(self):
        with pytest.raises(ValueError, match="result_keys must be"):
            make_shell(result_keys="stdout")  # type: ignore[arg-type]

    def test_custom_description_wins(self):
        tool = make_shell(result_keys="stdout_stderr", description="custom desc")
        assert tool.tool_spec["description"] == "custom desc"


class TestDefaultShell:
    """Tests for the default unbound ``shell`` instance (reads sandbox from agent context)."""

    @pytest.mark.asyncio
    async def test_reads_sandbox_from_agent_context(self):
        result = await shell(command="echo via-context", tool_context=_tool_context())
        assert "via-context" in result["output"]


class TestAgentCancel:
    @pytest.mark.asyncio
    async def test_agent_cancel_stops_a_running_command(self):
        tool_use = {"toolUseId": "t1", "name": "shell", "input": {"command": "sleep 60"}}
        model = MockedModelProvider([{"role": "assistant", "content": [{"toolUse": tool_use}]}])
        agent = Agent(model=model, tools=[shell], callback_handler=None)

        asyncio.get_event_loop().call_later(0.5, agent.cancel)
        result = await asyncio.wait_for(agent.invoke_async("go"), timeout=30)

        assert result.stop_reason == "cancelled"
        partial = json.dumps({"output": "", "error": "", "exit_code": 130})
        error = {"text": f"Error: SandboxAbortError - Execution aborted\n{partial}"}
        assert agent.messages[-1]["content"] == [
            {"toolResult": {"toolUseId": "t1", "status": "error", "content": [error]}}
        ]


class TestToolMetadata:
    """Tests for tool names, descriptions, and input schemas."""

    def test_default_name(self):
        assert shell.tool_name == "shell"

    def test_custom_name(self):
        assert make_shell(name="sandbox_shell").tool_name == "sandbox_shell"

    def test_default_description(self):
        assert make_shell().tool_spec["description"] == SANDBOX_SHELL_DESCRIPTION

    def test_custom_description(self):
        assert make_shell(description="custom desc").tool_spec["description"] == "custom desc"

    def test_schema_excludes_context(self):
        props = shell.tool_spec["inputSchema"]["json"]["properties"]
        assert "command" in props
        assert "timeout" in props
        assert "tool_context" not in props

    @pytest.mark.parametrize(("tool", "exp_default"), [(shell, 120), (make_shell(default_timeout=300), 300)])
    def test_timeout_schema(self, tool, exp_default):
        tru_timeout = tool.tool_spec["inputSchema"]["json"]["properties"]["timeout"]
        exp_timeout = {
            "type": "integer",
            "default": exp_default,
            "description": "Optional per-execution timeout in seconds.",
        }
        assert tru_timeout == exp_timeout

    @pytest.mark.parametrize("default_timeout", [0, -1, float("inf"), float("nan")])
    def test_default_timeout_must_be_positive_and_finite(self, default_timeout):
        with pytest.raises(ValueError, match="default_timeout must be a positive finite number"):
            make_shell(default_timeout=default_timeout)


class TestDefaultTimeout:
    """``default_timeout`` is what reaches the sandbox when the model omits ``timeout``."""

    class _RecordingSandbox(NotASandboxLocalEnvironment):
        def __init__(self):
            super().__init__()
            self.timeouts: list[int] = []

        async def execute(self, command, *, timeout=None, **kwargs):
            self.timeouts.append(timeout)
            return await super().execute(command, timeout=timeout, **kwargs)

    @pytest.mark.asyncio
    async def test_custom_default_reaches_sandbox(self):
        sandbox = self._RecordingSandbox()
        await make_shell(sandbox=sandbox, default_timeout=300)(command="true", tool_context=_tool_context())
        assert sandbox.timeouts == [300]

    @pytest.mark.asyncio
    async def test_explicit_timeout_wins_over_default(self):
        sandbox = self._RecordingSandbox()
        await make_shell(sandbox=sandbox, default_timeout=300)(command="true", tool_context=_tool_context(), timeout=7)
        assert sandbox.timeouts == [7]


class TestDeprecatedBashAliases:
    """The ``bash`` aliases are retained until v2.0.0, warn, and keep the pre-rename name.

    Keeping ``tool_name == "bash"`` is what makes the alias backwards compatible:
    consumers key registries, hooks, and defaults lists on the runtime name, so an
    alias that returned a tool named ``shell`` would still break them.
    """

    def test_bash_alias_warns_and_keeps_its_name(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="bash is deprecated"):
            tool = vended_tools.bash
        assert tool.tool_name == "bash"

    def test_bash_alias_returns_the_same_instance_each_time(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="bash is deprecated"):
            first = vended_tools.bash
        with pytest.deprecated_call(match="bash is deprecated"):
            second = vended_tools.bash
        assert first is second

    def test_bash_alias_matches_shell_apart_from_the_name(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="bash is deprecated"):
            tool = vended_tools.bash
        assert tool.tool_spec == {**shell.tool_spec, "name": "bash"}

    def test_make_bash_alias_warns_and_builds_a_bash_named_tool(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="make_bash is deprecated"):
            tool = vended_tools.make_bash()
        assert tool.tool_name == "bash"

    def test_make_bash_alias_forwards_arguments(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="make_bash is deprecated"):
            tool = vended_tools.make_bash(name="sandbox_shell", description="custom desc")
        assert tool.tool_name == "sandbox_shell"
        assert tool.tool_spec["description"] == "custom desc"

    def test_make_bash_alias_forwards_result_keys(self):
        import strands.vended_tools as vended_tools

        with pytest.deprecated_call(match="make_bash is deprecated"):
            tool = vended_tools.make_bash(result_keys="stdout_stderr")
        assert tool.tool_spec["description"] == SANDBOX_SHELL_STDIO_DESCRIPTION

    def test_make_bash_is_marked_deprecated_for_static_analysis(self):
        import strands.vended_tools as vended_tools

        assert "make_shell" in vended_tools.make_bash.__deprecated__

    def test_make_bash_deprecation_message_is_a_literal(self):
        """PEP 702 checkers only honor @deprecated when the argument is a string literal.

        An f-string over _RENAME_RATIONALE keeps the runtime warning and __deprecated__
        attribute working while mypy silently reports nothing, so guard the source.
        """
        import ast
        import inspect

        import strands.vended_tools._bash as _bash

        tree = ast.parse(inspect.getsource(_bash))
        decorators = [
            decorator
            for node in ast.walk(tree)
            if isinstance(node, ast.FunctionDef) and node.name == "make_bash"
            for decorator in node.decorator_list
            if isinstance(decorator, ast.Call) and getattr(decorator.func, "id", None) == "deprecated"
        ]

        assert len(decorators) == 1
        assert isinstance(decorators[0].args[0], ast.Constant)

    def test_unknown_attribute_still_raises(self):
        import strands.vended_tools as vended_tools

        with pytest.raises(AttributeError):
            _ = vended_tools.not_a_real_tool
