"""Finds duplicate and conflicting records in a memory store or storage backend and applies approved cleanups."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from pydantic import BaseModel, Field

from ..decisions.decision_model import DecisionModel
from ..decisions.llm_decision_model import LLMDecisionModel
from ..decisions.types import Question, Uncertain
from ..models.model import Model
from ..storage.storage import Storage
from .types import MemoryStore, _has_method

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You review stored memory records and find two kinds of problems.

- duplicate: records (or repeated lines within one record) that say the same thing. Keep one record; provide updated
  content when details should be merged or repeated lines removed inside a single record.
- conflict: records (or lines within one record) that cannot all be true or followed at once. Keep the winner, or
  provide updated content with the contradicted lines removed.

Only report real problems; most records are fine. Report at most one finding for any group of related records — never
put the same record in both a duplicate and a conflict. Refer to records by their labels."""

_NO_UPDATE_INSTRUCTION = (
    "This store does not support updating records in place: always omit content and only report findings where an "
    "existing record can be kept verbatim without losing information."
)


class _Finding(BaseModel):
    kind: Literal["duplicate", "conflict"]
    records: list[str] = Field(description="Labels of every record involved, including the one to keep.")
    keep: str = Field(description="Label of the record that should remain.")
    content: str | None = Field(
        default=None,
        description=(
            "Updated full text for the kept record when merging details or cleaning duplicates/conflicts inside one "
            "record. Omit or set null when keeping the record as-is."
        ),
    )
    reason: str


class _Review(BaseModel):
    findings: list[_Finding]


class _Backend(Protocol):
    supports_get: bool
    supports_update: bool

    async def list_prefix(self, prefix: str) -> dict[str, str]: ...
    async def read(self, key: str) -> str | None: ...
    async def read_many(self, keys: list[str]) -> dict[str, str]: ...
    async def write(self, key: str, content: str) -> None: ...
    async def delete(self, key: str) -> None: ...


class _StorageBackend:
    supports_get = True
    supports_update = True

    def __init__(self, storage: Storage) -> None:
        self._storage = storage

    async def list_prefix(self, prefix: str) -> dict[str, str]:
        return await self.read_many(await self._storage.list(prefix))

    async def read(self, key: str) -> str | None:
        data = await self._storage.read(key)
        return data.decode("utf-8", errors="replace") if data is not None else None

    async def read_many(self, keys: list[str]) -> dict[str, str]:
        values = await asyncio.gather(*(self.read(key) for key in keys))
        return {key: text for key, text in zip(keys, values, strict=True) if text is not None}

    async def write(self, key: str, content: str) -> None:
        await self._storage.write(key, content.encode("utf-8"))

    async def delete(self, key: str) -> None:
        await self._storage.delete(key)


class _StoreBackend:
    def __init__(self, store: MemoryStore) -> None:
        self._store = store
        self.supports_get = _has_method(store, "get")
        self.supports_update = _has_method(store, "update")

    async def list_prefix(self, prefix: str) -> dict[str, str]:
        entries = await self._store.list()
        return {entry.id: entry.content for entry in entries if entry.id is not None and entry.id.startswith(prefix)}

    async def read(self, key: str) -> str | None:
        entry = await self._store.get(key)
        return entry.content if entry is not None else None

    async def read_many(self, keys: list[str]) -> dict[str, str]:
        if not self.supports_get:
            all_records = await self.list_prefix("")
            return {key: all_records[key] for key in keys if key in all_records}
        values = await asyncio.gather(*(self.read(key) for key in keys))
        return {key: text for key, text in zip(keys, values, strict=True) if text is not None}

    async def write(self, key: str, content: str) -> None:
        await self._store.update(key, content)

    async def delete(self, key: str) -> None:
        await self._store.delete(key)


@dataclass
class MemoryChange:
    """A proposed cleanup change found by :meth:`MemoryReconciler.reconcile`.

    Attributes:
        kind: ``"duplicate"`` or ``"conflict"``.
        delete: Entry IDs or storage keys to delete.
        keep: Entry ID or storage key that remains.
        reason: Why the agent proposed the change.
        confident: Result of ``decision_model`` gating when configured (``True`` only when the decision model
            confirmed the change, ``False`` when rejected or uncertain), or ``None`` when no ``decision_model`` was
            provided.
        reviewed: The text each key held when reviewed; :meth:`MemoryReconciler.apply` checks against it before
            applying (using point reads when available, or falling back to a single listing).
        content: Replacement text to write to ``keep`` before deleting ``delete``, or ``None`` to leave ``keep``
            unchanged.
    """

    kind: Literal["duplicate", "conflict"]
    delete: list[str]
    keep: str
    reason: str
    confident: bool | None
    reviewed: dict[str, str] = field(repr=False)
    content: str | None = None


def _to_backend(target: MemoryStore | Storage) -> _Backend:
    """Adapt a Storage or a MemoryStore implementing list() and delete() to the reconciler backend."""
    if isinstance(target, Storage):
        return _StorageBackend(target)
    if _has_method(target, "list") and _has_method(target, "delete"):
        return _StoreBackend(target)
    raise TypeError("target must be a Storage or a MemoryStore implementing list() and delete()")


def _to_decision_model(decision_model: DecisionModel | Model | None) -> DecisionModel | None:
    """Wrap a plain model in an LLMDecisionModel; pass a DecisionModel or None through."""
    if decision_model is None or isinstance(decision_model, DecisionModel):
        return decision_model
    if isinstance(decision_model, Model):
        return LLMDecisionModel(decision_model)
    raise TypeError("decision_model must be a DecisionModel or Model")


class MemoryReconciler:
    """Finds duplicate and conflicting records in a memory store or storage backend and applies approved cleanups.

    Works on any :class:`~strands.memory.MemoryStore` (implementing ``list`` and ``delete``) or
    :class:`~strands.storage.Storage`.

    Example:
        ```python
        reconciler = MemoryReconciler(
            store,
            decision_model=decision_model,
            instructions="Facts about a software team.",
        )
        changes = await reconciler.reconcile()
        await reconciler.apply(change for change in changes if change.confident)
        ```
    """

    def __init__(
        self,
        target: MemoryStore | Storage,
        *,
        model: Model | None = None,
        decision_model: DecisionModel | Model | None = None,
        tools: list[Any] | None = None,
        instructions: str = "",
    ) -> None:
        """Create a reconciler.

        Args:
            target: A :class:`~strands.memory.MemoryStore` (implementing ``list`` and ``delete``, plus optionally
                ``get`` and ``update``) or a :class:`~strands.storage.Storage` (values read as UTF-8 text).
            model: Model that reviews the records. Defaults to the default :class:`~strands.agent.Agent` model.
            decision_model: Optional :class:`~strands.decisions.DecisionModel` or :class:`~strands.models.Model`
                (wrapped in :class:`~strands.decisions.LLMDecisionModel`) used to gate each proposed change and
                populate ``MemoryChange.confident``. When omitted, ``confident`` is ``None``.
            tools: Tools the reviewing agent may call to check a finding, such as a search over source code.
            instructions: What the records are, added to the review prompt.

        Raises:
            TypeError: If ``target`` is not a ``Storage`` or capable ``MemoryStore``, or if ``decision_model`` is not
                a ``DecisionModel``, ``Model``, or ``None``.
        """
        self._backend = _to_backend(target)
        self._model = model
        self._decision_model = _to_decision_model(decision_model)
        self._tools = tools or []
        self._instructions = instructions

    async def reconcile(self, prefix: str = "", *, keys: Iterable[str] | None = None) -> list[MemoryChange]:
        """Review a group of records in one agent call and propose cleanup changes. Modifies nothing.

        Pass ``prefix`` to review matching keys/IDs, or pass ``keys`` to supply your own group (for example, a
        similarity cluster or entries grouped by metadata).

        Args:
            prefix: Key/ID prefix of the records to review together.
            keys: Explicit keys/IDs to review together. Mutually exclusive with a non-empty ``prefix``.

        Returns:
            The proposed changes.

        Raises:
            ValueError: If both ``prefix`` and ``keys`` are provided.
            RuntimeError: If the agent returns no review.
        """
        if prefix and keys is not None:
            raise ValueError("Pass either prefix or keys, not both")

        records = (
            await self._backend.read_many(list(keys)) if keys is not None else await self._backend.list_prefix(prefix)
        )
        if not self._needs_review(records):
            return []

        labels = {f"R{index}": key for index, key in enumerate(records, start=1)}
        review = await self._review(labels, records)
        changes = [self._change(finding, labels, records) for finding in review.findings]
        valid = [change for change in changes if change is not None]

        await self._gate_confidence(valid)
        return valid

    async def apply(self, changes: Iterable[MemoryChange]) -> list[MemoryChange]:
        """Apply approved changes by writing any updated ``keep`` content and deleting ``delete`` keys.

        Writes happen before deletes so an interrupted run never drops content. A change is skipped when any of its
        records changed since review, its kept record is gone, it requires an update the backend does not support, or
        it would delete a record that another of the given changes keeps.

        Args:
            changes: Changes from :meth:`reconcile`, usually filtered by the caller.

        Returns:
            The changes that were applied.
        """
        changes = list(changes)
        if not changes:
            return []
        kept = {change.keep for change in changes}
        snapshot = None if self._backend.supports_get else await self._backend.list_prefix("")
        applied: list[MemoryChange] = []
        for change in changes:
            if not await self._can_apply(change, kept, snapshot):
                continue
            await self._apply_one(change, snapshot)
            applied.append(change)
        return applied

    async def _apply_one(self, change: MemoryChange, snapshot: dict[str, str] | None) -> None:
        if change.content is not None:
            await self._backend.write(change.keep, change.content)
        for key in change.delete:
            await self._backend.delete(key)
        if snapshot is None:
            return
        if change.content is not None:
            snapshot[change.keep] = change.content
        for key in change.delete:
            snapshot.pop(key, None)

    async def _can_apply(self, change: MemoryChange, kept: set[str], snapshot: dict[str, str] | None) -> bool:
        if kept.intersection(change.delete):
            logger.info("keep=<%s> | memory reconciler skipped change, it deletes a kept record", change.keep)
            return False
        if change.content is not None and not self._backend.supports_update:
            logger.info("keep=<%s> | memory reconciler skipped change, backend does not support updates", change.keep)
            return False
        if not await self._unchanged(change, snapshot):
            logger.info("keep=<%s> | memory reconciler skipped change, records changed since review", change.keep)
            return False
        return True

    def _needs_review(self, records: dict[str, str]) -> bool:
        if len(records) >= 2:
            return True
        if not records or not self._backend.supports_update:
            return False
        only_text = next(iter(records.values()))
        return len([line for line in only_text.splitlines() if line.strip()]) >= 2

    async def _review(self, labels: dict[str, str], records: dict[str, str]) -> _Review:
        from ..agent.agent import Agent  # Locally imported to avoid circular reference

        parts = [_SYSTEM_PROMPT]
        if not self._backend.supports_update:
            parts.append(_NO_UPDATE_INSTRUCTION)
        if self._instructions:
            parts.append(self._instructions)
        system_prompt = "\n\n".join(parts)
        agent = Agent(model=self._model, tools=self._tools, system_prompt=system_prompt, callback_handler=None)
        listing = "\n\n".join(f"{label}:\n{records[key]}" for label, key in labels.items())
        result = await agent.invoke_async(f"Records:\n{listing}", structured_output_model=_Review)
        if not isinstance(result.structured_output, _Review):
            raise RuntimeError("MemoryReconciler: agent returned no review")
        return result.structured_output

    def _change(self, finding: _Finding, labels: dict[str, str], records: dict[str, str]) -> MemoryChange | None:
        involved = set(finding.records) | {finding.keep}
        if not involved <= labels.keys():
            logger.warning("records=<%s> | memory reconciler dropped finding with unknown labels", finding.records)
            return None

        if finding.content is not None and not finding.content.strip():
            logger.warning("keep=<%s> | memory reconciler dropped finding with blank content", finding.keep)
            return None

        keep_key = labels[finding.keep]
        keys = [labels[label] for label in sorted(involved)]
        delete = [key for key in keys if key != keep_key]
        content = finding.content if finding.content is not None and finding.content != records[keep_key] else None

        if content is not None and not self._backend.supports_update:
            logger.warning(
                "keep=<%s> | memory reconciler dropped finding requiring update on backend without update support",
                keep_key,
            )
            return None

        if not delete and content is None:
            logger.warning("records=<%s> | memory reconciler dropped no-op finding", finding.records)
            return None

        return MemoryChange(
            kind=finding.kind,
            delete=delete,
            keep=keep_key,
            reason=finding.reason,
            confident=None,
            reviewed={key: records[key] for key in keys},
            content=content,
        )

    async def _gate_confidence(self, changes: list[MemoryChange]) -> None:
        if self._decision_model is None or not changes:
            return
        decision_model = self._decision_model
        confidences = await asyncio.gather(*(self._evaluate_confidence(decision_model, change) for change in changes))
        for change, confident in zip(changes, confidences, strict=True):
            change.confident = confident

    async def _evaluate_confidence(self, decision_model: DecisionModel, change: MemoryChange) -> bool:
        record_blocks = [f"{key}:\n{text}" for key, text in change.reviewed.items()]
        action_lines = [
            f"Proposed change ({change.kind}):",
            f"- keep: {change.keep}",
            f"- delete: {', '.join(change.delete) if change.delete else '(none)'}",
            f"- reason: {change.reason}",
        ]
        if change.content is not None:
            action_lines.append(f"- updated content for {change.keep}:\n{change.content}")
        state = "Records:\n" + "\n\n".join(record_blocks) + "\n\n" + "\n".join(action_lines)

        result = await decision_model.ask(
            state,
            {
                "apply": Question(
                    question="Is this change clearly justified without losing valid information?",
                    choices="boolean",
                    uncertainty=True,
                )
            },
        )
        answer = result.answers["apply"]
        return not isinstance(answer, Uncertain) and answer is True

    async def _unchanged(self, change: MemoryChange, snapshot: dict[str, str] | None) -> bool:
        for key, text in change.reviewed.items():
            current = snapshot.get(key) if snapshot is not None else await self._backend.read(key)
            if current is None and key in change.delete:
                continue
            if current != text:
                return False
        return True
