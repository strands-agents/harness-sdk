"""Sandbox helpers shared by the harness tools and plugins. Internal: nothing here is public API.

``_shell_of`` tells which shell dialect a sandbox runs commands in. The Sandbox contract names none, so it
asks: PowerShell prints its edition (``Desktop`` or ``Core``), bash prints its version, and a POSIX ``sh``
such as dash expands both unset variables to nothing. Probed once per sandbox.
"""

from __future__ import annotations

import weakref
from typing import Literal

from strands.sandbox import Sandbox

_SandboxShell = Literal["sh", "bash", "powershell"]

_SHELL_PROBE = 'echo "${PSEdition}|${BASH_VERSION}"'
_shells: weakref.WeakKeyDictionary[Sandbox, _SandboxShell] = weakref.WeakKeyDictionary()


async def _shell_of(sandbox: Sandbox) -> _SandboxShell:
    """Return ``"powershell"``, ``"bash"`` or ``"sh"`` for ``sandbox``, probing it the first time."""
    if sandbox not in _shells:
        # A cold powershell.exe start on a loaded Windows host can take longer than 10 s.
        result = await sandbox.execute(_SHELL_PROBE, timeout=30)
        # A failed probe is inconclusive: answer ``sh`` for this call but probe again next time.
        if result.exit_code != 0:
            return "sh"
        _shells[sandbox] = _dialect(result.stdout)
    return _shells[sandbox]


def _dialect(probe_output: str) -> _SandboxShell:
    edition, _, bash_version = probe_output.strip().partition("|")
    if edition in ("Desktop", "Core"):
        return "powershell"
    return "bash" if bash_version else "sh"
