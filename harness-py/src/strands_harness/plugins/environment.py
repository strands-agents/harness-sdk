"""EnvironmentContext: surface the working environment and project docs to the model.

Before each user turn an internal ``ContextInjector`` re-surfaces a small block: the platform and
current date (the date is why this is injected rather than baked into the system prompt — a value
that changes each turn would bust the cached system-prompt prefix, whereas an injection lands
after it and leaves the cache warm), the working directory, the contents of the project's
``AGENTS.md``, and links to other ``AGENTS.md`` / ``README.md`` files found a couple of levels down
(links, not contents, so the block stays small — the agent reads them on demand).

Everything is read through the agent's ``sandbox`` seam (the same one the file tools use), so it works
against a local, Docker, or SSH sandbox. Discovery (the directory walk and cwd) is done once and
memoized per agent; only the date is recomputed each turn, so the per-turn cost is negligible. A linked
``AGENTS.md`` is read only when it stays inside the working directory, since a cloned project could link it
to any file.
"""

from __future__ import annotations

import re
from datetime import date
from typing import TYPE_CHECKING, Any

from strands.plugins import Plugin
from strands.vended_plugins.context_injector import ContextInjector, InjectionContext

from strands_harness.sandbox import _SandboxShell, _shell_of

if TYPE_CHECKING:
    from strands import Agent

_DEFAULT_NAME = "strands:environment"

# How many directory levels below the working directory to scan for nearby AGENTS.md / README.md.
_DISCOVERY_DEPTH = 2

# AGENTS.md is injected in full up to this size; longer files are truncated with a marker so a large
# doc can't dominate every turn's context (the agent can still ``read`` the whole file).
_AGENTS_MD_CAP = 16_000

# Directories skipped during discovery: dependency/build/VCS trees that hold no project AGENTS.md and
# would make the walk slow and the link list noisy. Hidden directories (``.`` prefix) are skipped too.
_SKIP_DIRS = frozenset({"node_modules", "dist", "build", "target", "__pycache__", "venv", "site-packages", "vendor"})

# Filenames collected during discovery and surfaced as nearby links.
_DISCOVERED_FILES = ("AGENTS.md", "README.md")

# Platform probe for a PowerShell sandbox: ``$IsLinux``/``$IsMacOS`` are unset ($null) on Windows PowerShell 5.1.
_PWSH_PLATFORM_PROBE = "if ($IsLinux -or $IsMacOS) { uname -s } else { 'Windows' }"

# Prints when ``AGENTS.md`` is not a link, or is one that stays inside the working directory.
_AGENTS_MD_PROBE = (
    'if [ -L AGENTS.md ]; then case "$(realpath AGENTS.md)" in "$(pwd -P)"/*) ;; *) exit 1 ;; esac; fi; echo inside'
)

# The built-in sandboxes run Windows PowerShell 5.1 (``powershell.exe``), which can't resolve a link's target, so a
# PowerShell sandbox skips any linked ``AGENTS.md``.
_PWSH_AGENTS_MD_PROBE = (
    "if ((Get-Item -Force -LiteralPath AGENTS.md -ErrorAction Ignore).LinkType) { exit 1 }; 'inside'"
)

# A tag written in AGENTS.md would end the injected block early, so it is escaped as the subagent tool escapes
# ``<parent_context>``.
_REMINDER_TAG = re.compile(r"<(/?)system-reminder>")


class EnvironmentContext(Plugin):
    """Injects working-environment and project-doc context before each user turn.

    Reads through the agent's ``sandbox``, so it honors whatever sandbox the agent runs against.
    Sharing one instance across agents is safe: the captured agent and memoized discovery are scoped
    per ``init_agent`` call, not stored on the plugin.

    Args:
        name: Plugin name, for logging and duplicate detection. Defaults to ``"strands:environment"``.
    """

    def __init__(self, *, name: str = _DEFAULT_NAME) -> None:
        self._name = name
        super().__init__()

    @property
    def name(self) -> str:
        return self._name

    def init_agent(self, agent: Agent) -> None:
        """Register the environment-context injector, scoped to this agent."""
        memo: dict[str, Any] = {}

        async def render(_context: InjectionContext) -> str | None:
            return await _render(agent, memo)

        ContextInjector(render, name=f"{self._name}:injector", trigger="userTurn").init_agent(agent)


async def _render(agent: Agent, memo: dict[str, Any]) -> str | None:
    if "gathered" not in memo:
        memo["gathered"] = await _gather(agent)
    platform, cwd, shell, agents_md, other_agents, readmes = memo["gathered"]

    env = []
    if platform:
        env.append(f"Platform: {platform}")
    if shell == "powershell":
        env.append("Shell: PowerShell (the shell tool runs commands in it, not sh)")
    env.append(f"Date: {date.today().isoformat()}")
    if cwd:
        env.append(f"Working directory: {cwd}")
    sections = ["<environment>\n" + "\n".join(env) + "\n</environment>"]
    if agents_md:
        escaped = _REMINDER_TAG.sub(r"<\\\1system-reminder>", agents_md)
        sections.append(f"<AGENTS.md>\n{escaped}\n</AGENTS.md>")
    if other_agents:
        sections.append("Other AGENTS.md files nearby (read as needed): " + ", ".join(other_agents))
    if readmes:
        sections.append("README files nearby (read as needed): " + ", ".join(readmes))

    return "<system-reminder>\n" + "\n\n".join(sections) + "\n</system-reminder>"


async def _gather(
    agent: Agent,
) -> tuple[str | None, str | None, _SandboxShell | None, str | None, list[str], list[str]]:
    """The one-time, memoized part: platform, working directory, cwd ``AGENTS.md``, and nearby links.

    Platform and cwd are read from the sandbox (via ``uname`` and ``$PWD``), not the host process, so they
    describe where the agent actually runs — a Docker or SSH sandbox, not the machine hosting it.
    """
    try:
        sandbox = agent.sandbox
    except Exception:
        # Defensive: normally a default local sandbox is present, but if the getter has none to fall
        # back to, still surface the date block without probing the environment.
        return None, None, None, None, [], []
    # ``uname`` does not exist in Windows PowerShell; pwsh 7 also runs on Linux and macOS, where it does.
    try:
        shell: _SandboxShell | None = await _shell_of(sandbox)
    except Exception:
        shell = None
    platform = await _probe(sandbox, _PWSH_PLATFORM_PROBE if shell == "powershell" else "uname -s")
    # ``echo "$PWD"`` prints a bare path in both sh and PowerShell; PowerShell's ``pwd`` prints a table.
    cwd = await _probe(sandbox, 'echo "$PWD"')
    inside = await _probe(sandbox, _PWSH_AGENTS_MD_PROBE if shell == "powershell" else _AGENTS_MD_PROBE)
    agents_md = await _read_text(sandbox, "AGENTS.md") if inside else None
    found = await _discover(sandbox)
    # The working-directory AGENTS.md is shown in full above; keep only the nested ones as links.
    other_agents = [p for p in found["AGENTS.md"] if p != "AGENTS.md"]
    return platform, cwd, shell, agents_md, other_agents, found["README.md"]


async def _probe(sandbox: Any, command: str) -> str | None:
    """Run a one-line probe command in the sandbox; return its first stdout line, or ``None``."""
    try:
        result = await sandbox.execute(command)
    except Exception:
        return None
    if result.exit_code == 0 and result.stdout.strip():
        return result.stdout.strip().splitlines()[0]
    return None


async def _read_text(sandbox: Any, path: str) -> str | None:
    try:
        text = await sandbox.read_text(path)
    except Exception:
        return None
    if len(text) > _AGENTS_MD_CAP:
        return text[:_AGENTS_MD_CAP] + "\n… (truncated — read the full file if you need the rest)"
    return text


async def _discover(sandbox: Any) -> dict[str, list[str]]:
    """Walk up to ``_DISCOVERY_DEPTH`` levels from the working directory, collecting the paths of each
    ``_DISCOVERED_FILES`` name (skipping dependency/build/hidden directories)."""
    found: dict[str, list[str]] = {name: [] for name in _DISCOVERED_FILES}

    async def visit(rel: str, depth: int) -> None:
        try:
            entries = await sandbox.list_files(rel or ".")
        except Exception:
            return
        for entry in entries:
            path = f"{rel}/{entry.name}" if rel else entry.name
            if entry.is_dir:
                if depth < _DISCOVERY_DEPTH and entry.name not in _SKIP_DIRS and not entry.name.startswith("."):
                    await visit(path, depth + 1)
            elif entry.name in found:
                found[entry.name].append(path)

    await visit("", 0)
    return found
