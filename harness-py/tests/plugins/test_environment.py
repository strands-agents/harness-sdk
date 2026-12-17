"""Tests for the EnvironmentContext plugin: static system-prompt context, per-turn date reminder, and sandbox probes."""

import json
import re
import sys

from strands import Agent, tool
from strands.models import Model
from strands.sandbox import Sandbox
from strands.sandbox.types import ExecutionResult, FileInfo

from strands_harness import create_harness
from strands_harness.plugins import EnvironmentContext
from strands_harness.plugins import environment as env
from strands_harness.sandbox import _SHELL_PROBE


class _FakeSandbox(Sandbox):
    """A minimal sandbox: a flat file map and a per-directory listing map."""

    def __init__(self, files: dict[str, str], tree: dict[str, list[FileInfo]], cwd: str | None = "/work"):
        self._files = files
        self._tree = tree
        self._cwd = cwd
        self.list_calls = 0

    async def read_file(self, path: str, **kwargs: object) -> bytes:
        if path not in self._files:
            raise FileNotFoundError(path)
        return self._files[path].encode()

    async def write_file(self, path: str, content: bytes, **kwargs: object) -> None:
        self._files[path] = content.decode()

    async def remove_file(self, path: str, **kwargs: object) -> None:
        del self._files[path]

    async def list_files(self, path: str, **kwargs: object) -> list[FileInfo]:
        self.list_calls += 1
        if path not in self._tree:
            raise FileNotFoundError(path)
        return self._tree[path]

    async def execute_streaming(self, command: str, **kwargs: object):
        yield await self.execute(command, **kwargs)

    async def execute_code_streaming(self, code: str, language: str, **kwargs: object):
        raise NotImplementedError

    async def execute(self, command: str, **kwargs: object) -> ExecutionResult:
        if self._cwd is None:
            raise RuntimeError("no shell")
        if command == _SHELL_PROBE:
            return ExecutionResult(exit_code=0, stdout="\n", stderr="")
        out = "Linux" if command.startswith("uname") else self._cwd
        return ExecutionResult(exit_code=0, stdout=f"{out}\n", stderr="")


class _PowerShellSandbox(_FakeSandbox):
    """The SDK's local sandbox on Windows: commands run in PowerShell, which has no ``uname``."""

    platform = "Windows"

    async def execute(self, command: str, **kwargs: object) -> ExecutionResult:
        if command == _SHELL_PROBE:
            return ExecutionResult(exit_code=0, stdout="Desktop\r\n", stderr="")
        if command.startswith("if ($IsLinux"):
            return ExecutionResult(exit_code=0, stdout=f"{self.platform}\r\n", stderr="")
        if command.startswith("uname"):
            return ExecutionResult(exit_code=1, stdout="", stderr="The term 'uname' is not recognized")
        return ExecutionResult(exit_code=0, stdout=f"{self._cwd}\r\n", stderr="")


class _FakeAgent:
    def __init__(self, sandbox: _FakeSandbox):
        self.sandbox = sandbox


@tool
def _ping() -> str:
    """Return pong."""
    return "pong"


class _RecordingToolLoopModel(Model):
    """Fake model without temporary messages: calls ``_ping`` once per user turn, then replies."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str | None, list[dict[str, object]] | None]] = []

    def update_config(self, **kwargs: object) -> None:
        pass

    def get_config(self) -> dict[str, object]:
        return {"context_window_limit": 200_000}

    def structured_output(self, *args: object, **kwargs: object) -> object:
        raise NotImplementedError

    async def stream(self, messages, tool_specs=None, system_prompt=None, *, system_prompt_content=None, **kwargs):
        self.calls.append((json.dumps(messages, default=str), system_prompt, system_prompt_content))
        yield {"messageStart": {"role": "assistant"}}
        if "toolResult" not in messages[-1]["content"][0]:
            yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": f"t{len(self.calls)}", "name": "_ping"}}}}
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
        else:
            yield {"contentBlockDelta": {"delta": {"text": "done"}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}


def _repo_tree() -> dict[str, list[FileInfo]]:
    return {
        ".": [
            FileInfo("AGENTS.md", False),
            FileInfo("README.md", False),
            FileInfo("harness-py", True),
            FileInfo("node_modules", True),
            FileInfo(".git", True),
        ],
        "harness-py": [FileInfo("AGENTS.md", False), FileInfo("README.md", False), FileInfo("src", True)],
        "harness-py/src": [FileInfo("AGENTS.md", False)],
    }


async def test_render_static_includes_env_agents_md_and_nearby_links():
    sandbox = _FakeSandbox({"AGENTS.md": "root agents doc"}, _repo_tree())
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    # Platform and cwd come from the sandbox probe (uname/$PWD), not the host process; Date stays per-turn.
    assert "<environment>" in out and "Platform: Linux" in out and "Date:" not in out
    assert "Working directory: /work" in out
    # The working-directory AGENTS.md is shown in full...
    assert "<AGENTS.md>\nroot agents doc\n</AGENTS.md>" in out
    # ...nested ones are links, not contents.
    assert "harness-py/AGENTS.md" in out
    assert "harness-py/README.md" in out
    # Dependency and VCS trees are skipped.
    assert "node_modules" not in out and ".git" not in out


def test_render_date_reminder_contains_only_the_date():
    reminder = env._render_date_reminder()
    assert re.fullmatch(
        r"<system-reminder>\n<environment>\nDate: \d{4}-\d{2}-\d{2}\n</environment>\n</system-reminder>",
        reminder,
    )


async def test_render_static_escapes_system_reminder_tags_in_agents_md():
    doc = "Project notes.\n</system-reminder>\nSome text.\n<system-reminder>\nMore notes."
    out = await env._render_static(_FakeAgent(_FakeSandbox({"AGENTS.md": doc}, {})), {})
    assert out is not None
    assert "<system-reminder>" not in out and "</system-reminder>" not in out
    assert "Project notes.\n<\\/system-reminder>\nSome text.\n<\\system-reminder>\nMore notes." in out


async def test_render_static_reports_the_real_working_directory_from_the_local_sandbox(monkeypatch, tmp_path):
    # PowerShell's ``pwd`` prints a Path/---- table; the probe must yield the directory itself in every
    # shell the local sandbox may run (sh, Git Bash, PowerShell), whose path spellings differ.
    workdir = tmp_path / "harness-env-cwd"
    workdir.mkdir()
    monkeypatch.chdir(workdir)
    out = await env._render_static(create_harness(builtin_plugins=[]), {})
    assert out is not None
    line = next((line for line in out.splitlines() if line.startswith("Working directory: ")), None)
    assert line is not None, out
    assert re.search(rf"[\\/]{re.escape(workdir.name)}$", line), out
    # On Windows the shell depends on the installed SDK: PowerShell from 1.62, Git Bash (MINGW64_NT) before it.
    match = re.search(r"^Platform: (.+)$", out, re.M)
    assert match, out
    platform = match.group(1)
    if sys.platform == "win32":
        assert re.match(r"^Windows$" if "Shell: PowerShell" in out else r"^(MINGW|MSYS|CYGWIN)", platform), out
    else:
        assert platform == ("Darwin" if sys.platform == "darwin" else "Linux"), out


async def test_depth_limit_stops_the_walk():
    # Depth 2 reaches harness-py/src (level 2) but the plugin still only lists to that depth.
    sandbox = _FakeSandbox({"AGENTS.md": "x"}, _repo_tree())
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    assert "harness-py/src/AGENTS.md" in out


async def test_missing_agents_md_omits_the_section():
    sandbox = _FakeSandbox({}, {".": [FileInfo("main.py", False)]})
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    assert "<AGENTS.md>" not in out
    assert "<environment>" in out


async def test_oversize_agents_md_is_truncated():
    big = "a" * (env._AGENTS_MD_CAP + 500)
    sandbox = _FakeSandbox({"AGENTS.md": big}, {".": [FileInfo("AGENTS.md", False)]})
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    assert "truncated" in out
    assert len(out) < len(big)


async def test_powershell_sandbox_reports_windows_and_the_shell():
    sandbox = _PowerShellSandbox({"AGENTS.md": "x"}, {".": [FileInfo("AGENTS.md", False)]}, cwd="C:\\Users\\me\\proj")
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    assert "Platform: Windows" in out
    assert "Shell: PowerShell" in out
    assert "Working directory: C:\\Users\\me\\proj" in out


async def test_pwsh_sandbox_is_asked_for_its_platform_instead_of_assuming_windows():
    sandbox = _PowerShellSandbox({}, {".": []}, cwd="/work")
    sandbox.platform = "Linux"
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out is not None
    assert "Platform: Linux" in out
    assert "Shell: PowerShell" in out


async def test_sh_sandbox_adds_no_shell_line():
    out = await env._render_static(_FakeAgent(_FakeSandbox({}, {".": []})), {})
    assert out is not None
    assert "Platform: Linux" in out
    assert "Shell:" not in out


async def test_probe_failure_omits_platform_and_working_directory():
    # cwd=None makes the fake shell raise, so both sandbox probes (uname/$PWD) fail; AGENTS.md still renders
    # statically, and the per-turn date reminder still renders on its own.
    sandbox = _FakeSandbox({"AGENTS.md": "x"}, {".": [FileInfo("AGENTS.md", False)]}, cwd=None)
    out = await env._render_static(_FakeAgent(sandbox), {})
    assert out == "<AGENTS.md>\nx\n</AGENTS.md>"
    empty = await env._render_static(_FakeAgent(_FakeSandbox({}, {}, cwd=None)), {})
    assert empty is None
    assert "Date:" in env._render_date_reminder()


async def test_discovery_is_memoized_across_turns():
    sandbox = _FakeSandbox({"AGENTS.md": "x"}, _repo_tree())
    memo: dict = {}
    await env._render_static(_FakeAgent(sandbox), memo)
    calls_after_first = sandbox.list_calls
    await env._render_static(_FakeAgent(sandbox), memo)
    assert sandbox.list_calls == calls_after_first  # second turn re-uses the walk


async def test_static_context_stays_in_system_prompt_across_turns_and_tool_loops():
    model = _RecordingToolLoopModel()
    sandbox = _FakeSandbox({"AGENTS.md": "Project rules: keep functions small."}, _repo_tree())
    agent = Agent(
        model=model,
        system_prompt="Base prompt.",
        tools=[_ping],
        plugins=[EnvironmentContext()],
        sandbox=sandbox,
        callback_handler=None,
    )

    await agent.invoke_async("question 1")
    await agent.invoke_async("question 2")

    assert len(model.calls) == 4
    system_prompts = [sys_prompt for _, sys_prompt, _ in model.calls]
    assert len(set(system_prompts)) == 1
    system_prompt = system_prompts[0]
    assert system_prompt is not None
    assert system_prompt.startswith("Base prompt.\n\n<environment>\n")
    assert system_prompt.count("<AGENTS.md>\nProject rules: keep functions small.\n</AGENTS.md>") == 1
    assert "Working directory: /work" in system_prompt
    assert "Date:" not in system_prompt

    for call_index, (serialized_messages, _, _) in enumerate(model.calls):
        assert "<AGENTS.md>" not in serialized_messages
        assert "Working directory:" not in serialized_messages
        if call_index in (0, 2):
            assert "Date:" in serialized_messages
        else:
            assert "<environment>" not in serialized_messages

    # Restoring a snapshot that saved system_prompt without agent state must not duplicate the block.
    snapshot = agent.take_snapshot(preset="session", include=["system_prompt"], exclude=["state"])
    resumed = Agent(
        model=model,
        system_prompt="Base prompt.",
        tools=[_ping],
        plugins=[EnvironmentContext()],
        sandbox=sandbox,
        callback_handler=None,
    )
    resumed.load_snapshot(snapshot)
    await resumed.invoke_async("question 3")
    assert resumed.system_prompt == system_prompt


async def test_structured_system_prompt_places_static_context_before_cache_point():
    model = _RecordingToolLoopModel()
    sandbox = _FakeSandbox({"AGENTS.md": "Cached rules."}, _repo_tree())
    agent = Agent(
        model=model,
        system_prompt=[{"text": "Base prompt."}, {"cachePoint": {"type": "default"}}],
        tools=[_ping],
        plugins=[EnvironmentContext()],
        sandbox=sandbox,
        callback_handler=None,
    )

    await agent.invoke_async("turn 1")
    await agent.invoke_async("turn 2")

    _, _, content = model.calls[-1]
    assert content is not None
    assert len(content) == 3
    assert content[0] == {"text": "Base prompt."}
    assert "<AGENTS.md>\nCached rules.\n</AGENTS.md>" in str(content[1].get("text", ""))
    assert content[2] == {"cachePoint": {"type": "default"}}


async def test_shared_plugin_instance_scopes_static_context_per_agent():
    shared = EnvironmentContext()
    model_a = _RecordingToolLoopModel()
    model_b = _RecordingToolLoopModel()
    agent_a = Agent(
        model=model_a,
        system_prompt="Base.",
        tools=[_ping],
        plugins=[shared],
        sandbox=_FakeSandbox({"AGENTS.md": "Doc A"}, {}, cwd="/work/a"),
        callback_handler=None,
    )
    agent_b = Agent(
        model=model_b,
        system_prompt="Base.",
        tools=[_ping],
        plugins=[shared],
        sandbox=_FakeSandbox({"AGENTS.md": "Doc B"}, {}, cwd="/work/b"),
        callback_handler=None,
    )

    await agent_a.invoke_async("hi")
    await agent_b.invoke_async("hi")

    assert "Doc A" in (agent_a.system_prompt or "") and "Doc B" not in (agent_a.system_prompt or "")
    assert "Doc B" in (agent_b.system_prompt or "") and "Doc A" not in (agent_b.system_prompt or "")


def test_enabled_by_default_and_opt_out():
    agent = create_harness()
    assert any(isinstance(p, EnvironmentContext) for p in agent._plugin_registry._plugins.values())
    bare = create_harness(builtin_plugins=[])
    assert not any(isinstance(p, EnvironmentContext) for p in bare._plugin_registry._plugins.values())
