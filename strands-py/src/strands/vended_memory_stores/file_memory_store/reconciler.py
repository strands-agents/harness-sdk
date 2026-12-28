"""Finds duplicate and conflicting records in a storage backend and deletes the redundant ones."""

from __future__ import annotations

import logging
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

from ...models.model import Model
from ...storage.storage import Storage

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You review a set of stored memory records and find two kinds of problems.

- duplicate: two or more records that say the same thing. Keep the most complete one.
- conflict: records that cannot all be true or followed at once. Keep the one that should win.

Only report real problems; most records are fine. Set confident to false when you are not sure,
for example when a conflict depends on facts you cannot check. Refer to records by their labels."""


class _Finding(BaseModel):
    kind: Literal["duplicate", "conflict"]
    records: list[str] = Field(description="Labels of every record involved, including the one to keep.")
    keep: str = Field(description="Label of the record that should remain.")
    reason: str
    confident: bool


class _Review(BaseModel):
    findings: list[_Finding]


@dataclass
class MemoryChange:
    """A proposed deletion found by :meth:`MemoryReconciler.reconcile`.

    Attributes:
        kind: ``"duplicate"`` or ``"conflict"``.
        delete: Keys to delete.
        keep: Key that remains.
        reason: Why the agent proposed the change.
        confident: Whether the agent was sure. What to do with unsure changes is up to the caller.
        reviewed: The bytes each key held when reviewed; :meth:`MemoryReconciler.apply` checks against them.
    """

    kind: Literal["duplicate", "conflict"]
    delete: list[str]
    keep: str
    reason: str
    confident: bool
    reviewed: dict[str, bytes] = field(repr=False)


class MemoryReconciler:
    """Finds duplicate and conflicting records in a :class:`~strands.storage.Storage` and deletes the redundant ones.

    Example:
        ```python
        reconciler = MemoryReconciler(storage, instructions="Facts about a software team.")
        changes = await reconciler.reconcile("team/")
        await reconciler.apply(change for change in changes if change.confident)
        ```
    """

    def __init__(
        self,
        storage: Storage,
        *,
        model: Model | None = None,
        tools: list[Any] | None = None,
        instructions: str = "",
    ) -> None:
        """Create a reconciler.

        Args:
            storage: The records to reconcile. Values are read as UTF-8 text.
            model: Model that reviews the records. Defaults to the default :class:`~strands.agent.Agent` model.
            tools: Tools the reviewing agent may call to check a finding, such as a search over source code.
            instructions: What the records are, added to the review prompt.
        """
        self._storage = storage
        self._model = model
        self._tools = tools or []
        self._instructions = instructions

    async def reconcile(self, prefix: str = "") -> list[MemoryChange]:
        """Review every record under ``prefix`` in one agent call and propose deletions. Deletes nothing.

        Args:
            prefix: Key prefix of the records to review together. Keep each prefix small enough for one model call.

        Returns:
            The proposed changes.

        Raises:
            RuntimeError: If the agent returns no review.
        """
        records = await self._read(prefix)
        if len(records) < 2:
            return []

        labels = {f"R{index}": key for index, key in enumerate(records, start=1)}
        review = await self._review(labels, records)
        changes = [self._change(finding, labels, records) for finding in review.findings]
        return [change for change in changes if change is not None]

    async def apply(self, changes: Iterable[MemoryChange]) -> list[MemoryChange]:
        """Delete the records the changes name.

        A change is skipped when any of its records changed since review, its kept record is gone, or it would
        delete a record that another of the given changes keeps.

        Args:
            changes: Changes from :meth:`reconcile`, usually filtered by the caller.

        Returns:
            The changes that were applied.
        """
        changes = list(changes)
        kept = {change.keep for change in changes}
        applied = []
        for change in changes:
            if kept.intersection(change.delete):
                logger.info("keep=<%s> | memory reconciler skipped change, it deletes a kept record", change.keep)
                continue
            if not await self._unchanged(change):
                logger.info("keep=<%s> | memory reconciler skipped change, records changed since review", change.keep)
                continue
            for key in change.delete:
                await self._storage.delete(key)
            applied.append(change)
        return applied

    async def _read(self, prefix: str) -> dict[str, bytes]:
        records = {}
        for key in await self._storage.list(prefix):
            data = await self._storage.read(key)
            if data is not None:
                records[key] = data
        return records

    async def _review(self, labels: dict[str, str], records: dict[str, bytes]) -> _Review:
        from ...agent.agent import Agent  # Locally imported to avoid circular reference

        system_prompt = _SYSTEM_PROMPT + (f"\n\n{self._instructions}" if self._instructions else "")
        agent = Agent(model=self._model, tools=self._tools, system_prompt=system_prompt, callback_handler=None)
        listing = "\n".join(f"{label}: {records[key].decode(errors='replace')}" for label, key in labels.items())
        result = await agent.invoke_async(f"Records:\n{listing}", structured_output_model=_Review)
        if not isinstance(result.structured_output, _Review):
            raise RuntimeError("MemoryReconciler: agent returned no review")
        return result.structured_output

    def _change(self, finding: _Finding, labels: dict[str, str], records: dict[str, bytes]) -> MemoryChange | None:
        involved = set(finding.records) | {finding.keep}
        if not involved <= labels.keys() or len(involved) < 2:
            logger.warning("records=<%s> | memory reconciler dropped finding with unknown labels", finding.records)
            return None

        keys = [labels[label] for label in sorted(involved)]
        return MemoryChange(
            kind=finding.kind,
            delete=[key for key in keys if key != labels[finding.keep]],
            keep=labels[finding.keep],
            reason=finding.reason,
            confident=finding.confident,
            reviewed={key: records[key] for key in keys},
        )

    async def _unchanged(self, change: MemoryChange) -> bool:
        for key, data in change.reviewed.items():
            current = await self._storage.read(key)
            if current is None and key in change.delete:
                continue
            if current != data:
                return False
        return True
