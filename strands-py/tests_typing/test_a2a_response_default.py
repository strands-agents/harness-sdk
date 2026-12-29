"""Typing contract for the documented 1.x `A2AResponse` reading under a checker with no `A2A_V1` configuration.

Such a checker cannot tell which a2a-sdk line is installed and reads both branches of `_compat`. pyright selects the
explicit `TypeAlias` declaration and mypy keeps the first one; both are the 1.x `StreamResponse`, so the reading the
docs show, ``HasField`` on a `StreamResponse`, checks clean with no checker configuration.
"""

from strands.types.a2a import A2AResponse


def artifact_texts(update: A2AResponse) -> list[str]:
    """Read the reply text from an artifact update, as the A2A streaming docs show."""
    if update.HasField("artifact_update"):
        return [part.text for part in update.artifact_update.artifact.parts]
    return []
