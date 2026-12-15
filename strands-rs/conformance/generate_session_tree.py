"""Writes the session tree a strands-py ``SnapshotSessionManager`` leaves on disk.

Run from the repo root, with strands-py installed (``pip install -e '.[dev]'`` from ``strands-py/``)::

    python strands-rs/conformance/generate_session_tree.py

The tree lands in ``fixtures/python-session-tree/`` and is restored by
``strands/tests/session_interop.rs``. The agent deliberately sets no id, so the scope folder is
strands-py's ``default`` rather than the ``agent`` this SDK and strands-ts use — the pair of
defaults that made one session id address two folders
(https://github.com/strands-agents/harness-sdk/issues/6809).

The clock, the UUID v7 source and the per-message tracking ids are fixed before the agent runs, so
two runs write identical bytes.
"""

import asyncio
import itertools
import pathlib
import sys

import strands._identifier
import strands.types._snapshot
import strands.types.content
from strands import Agent, tool
from strands.session import SnapshotSessionManager
from strands.storage import LocalFileStorage

HERE = pathlib.Path(__file__).parent
REPO = HERE.parent.parent
TREE = HERE / "fixtures" / "python-session-tree"
SESSION_ID = "python-session"

FIXED_CREATED_AT = "2026-11-11T12:00:00.000000+00:00"
FIXED_SNAPSHOT_ID = "01a1ca7a-ae00-71a7-85b2-4aae2bc8222f"

sys.path.insert(0, str(REPO / "strands-py"))
from tests.fixtures.mocked_model_provider import MockedModelProvider  # noqa: E402

_tracking_ids = itertools.count(1)

strands.types._snapshot._utc_now_iso = lambda: FIXED_CREATED_AT
strands._identifier.new_uuid7 = lambda: FIXED_SNAPSHOT_ID
strands.types.content._generate_tracking_id = lambda: f"00000000-0000-4000-8000-{next(_tracking_ids):012d}"
# The session manager binds ``new_uuid7`` at import, so the module-level alias needs patching too.
sys.modules["strands.session.snapshot_session_manager"]._new_snapshot_id = lambda: FIXED_SNAPSHOT_ID


@tool
def get_weather(city: str) -> str:
    """Report the weather in a city.

    Args:
        city: The city to report on.
    """
    return "sunny"


def _model() -> MockedModelProvider:
    return MockedModelProvider(
        [
            {
                "role": "assistant",
                "content": [
                    {"toolUse": {"toolUseId": "tooluse-1", "name": "get_weather", "input": {"city": "Seattle"}}}
                ],
            },
            {"role": "assistant", "content": [{"text": "It is sunny in Seattle."}]},
        ]
    )


async def main() -> None:
    """Write the fixture tree from scratch."""
    if TREE.exists():
        for path in sorted(TREE.rglob("*"), reverse=True):
            path.rmdir() if path.is_dir() else path.unlink()
        TREE.rmdir()

    session_manager = SnapshotSessionManager(
        SESSION_ID,
        storage=LocalFileStorage(str(TREE)),
        snapshot_trigger=lambda **_: True,
    )
    agent = Agent(
        model=_model(),
        tools=[get_weather],
        system_prompt="You are a weather assistant.",
        session_manager=session_manager,
        callback_handler=None,
    )
    agent.state.set("units", "metric")
    await agent.invoke_async("What is the weather in Seattle?")

    written = sorted(str(path.relative_to(TREE)) for path in TREE.rglob("*.json"))
    print("\n".join(written))


if __name__ == "__main__":
    asyncio.run(main())
