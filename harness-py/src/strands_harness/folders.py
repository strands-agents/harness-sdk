"""Checks on the folders the harness keeps its own state in."""

import os


def _refuse_linked_folder(kind: str, path: str) -> None:
    """Raise when a symbolic link lies on the way to ``path``, one of the harness's own folders.

    The walk starts at the working directory when ``path`` is inside it, because a cloned project there can ship
    links, and otherwise at ``path``, which the caller chose and may itself be a link. It stops at the first part that
    does not exist yet.
    """
    cwd = os.getcwd()
    target = os.path.abspath(path)
    current = cwd if target.startswith(os.path.join(cwd, "")) else target
    for part in os.path.relpath(target, current).split(os.sep):
        if part == os.curdir:
            continue
        current = os.path.join(current, part)
        if not os.path.lexists(current):
            return
        if os.path.islink(current):
            raise ValueError(f"Refusing to use {kind} folder {path}: {current} is a symbolic link.")
