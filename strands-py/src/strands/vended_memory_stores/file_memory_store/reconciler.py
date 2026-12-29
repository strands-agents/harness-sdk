"""Finds duplicate and conflicting records in a storage backend and proposes or applies cleanup changes."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

from ...decisions.decision_model import DecisionModel
from ...decisions.llm_decision_model import LLMDecisionModel
from ...decisions.types import Question, Uncertain
from ...models.model import Model
from ...storage.storage import Storage

logger = logging.getLogger(__name__)

_SYSTEM_PROMPT = """You review stored memory records and find two kinds of problems.

- duplicate: records (or repeated lines within one record) that say the same thing. Keep one record; provide updated
  content when details should be merged or repeated lines removed inside a single record.
- conflict: records (or lines within one record) that cannot all be true or followed at once. Keep the winner, or
  provide updated content with the contradicted lines removed.

Only report real problems; most records are fine. Report at most one finding for any group of related records — never
put the same record in both a duplicate and a conflict. Refer to records by their labels."""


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


@dataclass
class MemoryChange:
    """A proposed cleanup change found by :meth:`MemoryReconciler.reconcile`.

    Attributes:
        kind: ``"duplicate"`` or ``"conflict"``.
        delete: Keys to delete.
        keep: Key that remains.
        reason: Why the agent proposed the change.
        confident: Result of ``decision_model`` gating when configured (``True`` only when the decision model
            confirmed the change, ``False`` when rejected or uncertain), or ``None`` when no ``decision_model`` was
            provided.
        reviewed: The bytes each key held when reviewed; :meth:`MemoryReconciler.apply` checks against them.
        content: Replacement UTF-8 text to write to ``keep`` before deleting ``delete``, or ``None`` to leave ``keep``
            unchanged.
    """

    kind: Literal["duplicate", "conflict"]
    delete: list[str]
    keep: str
    reason: str
    confident: bool | None
    reviewed: dict[str, bytes] = field(repr=False)
    content: str | None = None


def _to_decision_model(decision_model: DecisionModel | Model | None) -> DecisionModel | None:
    """Wrap a plain model in an LLMDecisionModel; pass a DecisionModel or None through."""
    if decision_model is None or isinstance(decision_model, DecisionModel):
        return decision_model
    if isinstance(decision_model, Model):
        return LLMDecisionModel(decision_model)
    raise TypeError("decision_model must be a DecisionModel or Model")


class MemoryReconciler:
    """Finds duplicate and conflicting records in a :class:`~strands.storage.Storage` and applies approved cleanups.

    Works on any :class:`~strands.storage.Storage` or a
    :class:`~strands.vended_memory_stores.file_memory_store.FileMemoryStore` via ``store.storage``.

    Example:
        ```python
        reconciler = MemoryReconciler(
            store.storage,
            decision_model=decision_model,
            instructions="Facts about a software team.",
        )
        changes = await reconciler.reconcile()
        await reconciler.apply(change for change in changes if change.confident)
        ```
    """

    def __init__(
        self,
        storage: Storage,
        *,
        model: Model | None = None,
        decision_model: DecisionModel | Model | None = None,
        tools: list[Any] | None = None,
        instructions: str = "",
    ) -> None:
        """Create a reconciler.

        Args:
            storage: The records to reconcile. Values are read as UTF-8 text.
            model: Model that reviews the records. Defaults to the default :class:`~strands.agent.Agent` model.
            decision_model: Optional :class:`~strands.decisions.DecisionModel` or :class:`~strands.models.Model`
                (wrapped in :class:`~strands.decisions.LLMDecisionModel`) used to gate each proposed change and
                populate ``MemoryChange.confident``. When omitted, ``confident`` is ``None``.
            tools: Tools the reviewing agent may call to check a finding, such as a search over source code.
            instructions: What the records are, added to the review prompt.

        Raises:
            TypeError: If ``decision_model`` is not a ``DecisionModel``, ``Model``, or ``None``.
        """
        self._storage = storage
        self._model = model
        self._decision_model = _to_decision_model(decision_model)
        self._tools = tools or []
        self._instructions = instructions

    async def reconcile(self, prefix: str = "", *, keys: Iterable[str] | None = None) -> list[MemoryChange]:
        """Review a group of records in one agent call and propose cleanup changes. Modifies nothing.

        Pass ``prefix`` to review every key under that prefix, or pass ``keys`` to supply your own group (for example,
        a similarity cluster or a filtered subset).

        Args:
            prefix: Key prefix of the records to review together.
            keys: Explicit keys to review together. Mutually exclusive with a non-empty ``prefix``.

        Returns:
            The proposed changes.

        Raises:
            ValueError: If both ``prefix`` and ``keys`` are provided.
            RuntimeError: If the agent returns no review.
        """
        if prefix and keys is not None:
            raise ValueError("Pass either prefix or keys, not both")

        target_keys = list(keys) if keys is not None else await self._storage.list(prefix)
        records = await self._read(target_keys)
        if not self._needs_review(records):
            return []

        labels = {f"R{index}": key for index, key in enumerate(records, start=1)}
        review = await self._review(labels, records)
        changes = [self._change(finding, labels, records) for finding in review.findings]
        valid = [change for change in changes if change is not None]

        if self._decision_model is not None and valid:
            decision_model = self._decision_model
            confidences = await asyncio.gather(*(self._evaluate_confidence(decision_model, change) for change in valid))
            for change, confident in zip(valid, confidences, strict=True):
                change.confident = confident

        return valid

    async def apply(self, changes: Iterable[MemoryChange]) -> list[MemoryChange]:
        """Apply approved changes by writing any updated ``keep`` content and deleting ``delete`` keys.

        Writes happen before deletes so an interrupted run never drops content. A change is skipped when any of its
        records changed since review, its kept record is gone, or it would delete a record that another of the given
        changes keeps.

        Args:
            changes: Changes from :meth:`reconcile`, usually filtered by the caller.

        Returns:
            The changes that were applied.
        """
        changes = list(changes)
        kept = {change.keep for change in changes}
        applied: list[MemoryChange] = []
        for change in changes:
            if kept.intersection(change.delete):
                logger.info("keep=<%s> | memory reconciler skipped change, it deletes a kept record", change.keep)
                continue
            if not await self._unchanged(change):
                logger.info("keep=<%s> | memory reconciler skipped change, records changed since review", change.keep)
                continue
            if change.content is not None:
                await self._storage.write(change.keep, change.content.encode("utf-8"))
            for key in change.delete:
                await self._storage.delete(key)
            applied.append(change)
        return applied

    def _needs_review(self, records: dict[str, bytes]) -> bool:
        if len(records) >= 2:
            return True
        if not records:
            return False
        only_text = next(iter(records.values())).decode("utf-8", errors="replace")
        return len([line for line in only_text.splitlines() if line.strip()]) >= 2

    async def _read(self, keys: list[str]) -> dict[str, bytes]:
        values = await asyncio.gather(*(self._storage.read(key) for key in keys))
        return {key: data for key, data in zip(keys, values, strict=True) if data is not None}

    async def _review(self, labels: dict[str, str], records: dict[str, bytes]) -> _Review:
        from ...agent.agent import Agent  # Locally imported to avoid circular reference

        system_prompt = _SYSTEM_PROMPT + (f"\n\n{self._instructions}" if self._instructions else "")
        agent = Agent(model=self._model, tools=self._tools, system_prompt=system_prompt, callback_handler=None)
        listing = "\n\n".join(
            f"{label}:\n{records[key].decode('utf-8', errors='replace')}" for label, key in labels.items()
        )
        result = await agent.invoke_async(f"Records:\n{listing}", structured_output_model=_Review)
        if not isinstance(result.structured_output, _Review):
            raise RuntimeError("MemoryReconciler: agent returned no review")
        return result.structured_output

    def _change(self, finding: _Finding, labels: dict[str, str], records: dict[str, bytes]) -> MemoryChange | None:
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
        content = (
            finding.content
            if finding.content is not None and finding.content.encode("utf-8") != records[keep_key]
            else None
        )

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

    async def _evaluate_confidence(self, decision_model: DecisionModel, change: MemoryChange) -> bool:
        record_blocks = [f"{key}:\n{data.decode('utf-8', errors='replace')}" for key, data in change.reviewed.items()]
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

    async def _unchanged(self, change: MemoryChange) -> bool:
        for key, data in change.reviewed.items():
            current = await self._storage.read(key)
            if current is None and key in change.delete:
                continue
            if current != data:
                return False
        return True
