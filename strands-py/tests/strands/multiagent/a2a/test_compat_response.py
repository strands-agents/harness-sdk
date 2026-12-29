"""`A2AResponse` resolves to the installed line's response type, at runtime and for type checkers."""

import ast
import inspect
import json
import os
import re
import shutil
import subprocess
import sys
import types
import typing
from collections.abc import AsyncIterator
from pathlib import Path

import a2a.types
import pytest
from a2a.types import Message, Task

from strands.multiagent.a2a import _compat
from strands.multiagent.a2a._compat import A2A_V1, A2AResponse
from strands.types import a2a as public_a2a
from strands.types.a2a import A2AStreamEvent

_COMPAT_SOURCE = Path(inspect.getfile(_compat))


def _guard(node: ast.If) -> str:
    return ast.unparse(node.test)


def _alias_declarations() -> list[tuple[str, ast.stmt]]:
    """Every module-level declaration of `A2AResponse` in `_compat`, with the condition that guards it."""
    found: list[tuple[str, ast.stmt]] = []

    def visit(body: list[ast.stmt], guard: str) -> None:
        for stmt in body:
            if isinstance(stmt, ast.If):
                visit(stmt.body, _guard(stmt))
                visit(stmt.orelse, f"not ({_guard(stmt)})")
            elif isinstance(stmt, ast.AnnAssign | ast.Assign):
                targets = [stmt.target] if isinstance(stmt, ast.AnnAssign) else stmt.targets
                if any(isinstance(t, ast.Name) and t.id == "A2AResponse" for t in targets):
                    found.append((guard, stmt))
            elif isinstance(stmt, ast.ImportFrom):
                if any((alias.asname or alias.name) == "A2AResponse" for alias in stmt.names):
                    found.append((guard, stmt))

    visit(ast.parse(_COMPAT_SOURCE.read_text()).body, "")
    return found


def test_alias_declarations_default_both_checkers_to_1x():
    # A checker that cannot tell which line is installed reads both branches. mypy keeps the first declaration and
    # pyright the explicit `TypeAlias` one, so the 1.x alias is first and the only explicit one, and the 0.3 alias is
    # implicit, which a checker that sets `A2A_V1` false still reads as the tuple.
    declarations = _alias_declarations()

    assert [guard for guard, _ in declarations] == ["A2A_V1", "not (A2A_V1)"]
    assert [ast.unparse(stmt) for _, stmt in declarations] == [
        "A2AResponse: TypeAlias = StreamResponse",
        "A2AResponse = tuple[Task, TaskStatusUpdateEvent | _ArtifactUpdate | None] | Message",
    ]


def test_alias_is_the_installed_line_response_type():
    assert public_a2a.A2AResponse is A2AResponse
    if A2A_V1:
        assert A2AResponse is a2a.types.StreamResponse
    else:
        assert not hasattr(a2a.types, "StreamResponse")
        update = a2a.types.TaskStatusUpdateEvent | a2a.types.TaskArtifactUpdateEvent | None
        assert A2AResponse == tuple[Task, update] | Message


def test_annotations_resolve_at_runtime():
    assert typing.get_type_hints(_compat.stream_item)["response"] == A2AResponse
    assert typing.get_type_hints(_compat.send_message)["return"] == AsyncIterator[A2AResponse]
    assert typing.get_type_hints(A2AStreamEvent.__init__)["a2a_event"] == A2AResponse


def test_postponed_annotations_resolve():
    module = types.ModuleType("postponed_a2a_response")
    exec(
        "from __future__ import annotations\n"
        "from strands.types.a2a import A2AResponse\n"
        "def read(update: A2AResponse) -> A2AResponse:\n"
        "    return update\n",
        module.__dict__,
    )

    assert typing.get_type_hints(module.read) == {"update": A2AResponse, "return": A2AResponse}


def test_type_checking_is_false_at_runtime_and_unused_for_the_alias():
    assert typing.TYPE_CHECKING is False
    assert all("TYPE_CHECKING" not in guard for guard, _ in _alias_declarations())


@pytest.mark.skipif(not A2A_V1, reason="a2a-sdk 1.x only")
def test_documented_1x_reading():
    from a2a.types import Artifact, Part, StreamResponse, TaskArtifactUpdateEvent

    update: A2AResponse = StreamResponse(
        artifact_update=TaskArtifactUpdateEvent(task_id="t", artifact=Artifact(parts=[Part(text="hi")]))
    )

    assert update.HasField("artifact_update")
    assert [part.text for part in update.artifact_update.artifact.parts] == ["hi"]
    assert not update.HasField("status_update")
    with pytest.raises(ValueError):
        update.HasField("artifact")
    with pytest.raises(TypeError):
        task, event = update  # type: ignore[misc]


@pytest.mark.skipif(A2A_V1, reason="a2a-sdk 0.3 only")
def test_documented_0_3_reading():
    from a2a.types import Role, TaskState, TaskStatus, TaskStatusUpdateEvent

    task = Task(id="t", context_id="c", status=TaskStatus(state=TaskState.working))
    status = TaskStatusUpdateEvent(task_id="t", context_id="c", status=task.status, final=False)
    responses: list[A2AResponse] = [(task, status), Message(message_id="m", role=Role.agent, parts=[])]

    pair, message = responses
    assert isinstance(message, Message)
    assert not isinstance(pair, Message)
    got_task, got_update = pair
    assert (got_task.id, got_update) == ("t", status)
    assert not hasattr(pair, "HasField")


_DOCS = Path(__file__).parents[4] / "docs" / "A2A_VERSIONS.md"


def _docs_blocks(language: str) -> list[str]:
    section = _DOCS.read_text().split("### Type checking a project pinned to 0.3", 1)[1].split("\n## ", 1)[0]
    return re.findall(rf"```{language}\n(.*?)```", section, re.DOTALL)


def test_docs_configs_set_the_runtime_constant_false():
    tomllib = pytest.importorskip("tomllib")
    (pyright_json,) = _docs_blocks("json")
    pyright_toml, mypy_toml = _docs_blocks("toml")

    assert json.loads(pyright_json) == {"defineConstant": {"A2A_V1": False}}
    assert tomllib.loads(pyright_toml) == {"tool": {"pyright": {"defineConstant": {"A2A_V1": False}}}}
    assert tomllib.loads(mypy_toml) == {"tool": {"mypy": {"always_false": ["A2A_V1"]}}}
    # The checker constant names the runtime flag, which stays a feature probe of the installed package.
    assert A2A_V1 is hasattr(a2a.types, "StreamResponse")


_TYPING_FIXTURE = Path(__file__).parents[4] / "tests_typing" / "test_a2a_response.py"
_PYRIGHT = shutil.which("pyright", path=f"{Path(sys.executable).parent}{os.pathsep}{os.environ.get('PATH', '')}")


@pytest.mark.skipif(_PYRIGHT is None, reason="pyright is not installed")
@pytest.mark.parametrize("config", ["pyrightconfig.json", "pyproject.toml"])
def test_docs_pyright_config_selects_the_0_3_contract(tmp_path, config):
    (pyright_json,) = _docs_blocks("json")
    pyright_toml, _ = _docs_blocks("toml")
    (tmp_path / config).write_text(pyright_json if config.endswith(".json") else pyright_toml)
    shutil.copy(_TYPING_FIXTURE, tmp_path / "fixture.py")

    result = subprocess.run(
        [str(_PYRIGHT), "--pythonpath", sys.executable, "fixture.py"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )

    # On 0.3 the fixture's tuple half checks clean; on 1.x the same config is wrong for the installed line.
    assert (result.returncode == 0) is (not A2A_V1), result.stdout


@pytest.mark.skipif(A2A_V1, reason="a2a-sdk 0.3 only; the repository mypy gate checks 1.x through always_true")
def test_docs_mypy_config_selects_the_0_3_contract(tmp_path):
    mypy_api = pytest.importorskip("mypy.api")
    _, mypy_toml = _docs_blocks("toml")
    (tmp_path / "pyproject.toml").write_text(mypy_toml)
    shutil.copy(_TYPING_FIXTURE, tmp_path / "fixture.py")

    stdout, _, status = mypy_api.run(
        ["--config-file", str(tmp_path / "pyproject.toml"), "--no-incremental", str(tmp_path / "fixture.py")]
    )

    assert status == 0, stdout
