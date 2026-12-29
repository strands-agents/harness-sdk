"""Finds duplicate and conflicting records in a memory store and applies approved cleanups."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

from ..decisions.decision_model import DecisionModel
from ..decisions.llm_decision_model import LLMDecisionModel
from ..decisions.types import Question, Uncertain, UncertaintyOptions
from ..models.model import Model
from .types import MemoryEntry, MemoryStore, _has_method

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

_DEFAULT_GATE_QUESTION = "Is this change clearly justified without losing valid information?"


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
        delete: Entry IDs to delete.
        keep: Entry ID that remains.
        reason: Why the agent proposed the change.
        reviewed: The text each entry ID held when reviewed; :meth:`MemoryReconciler.apply` checks against it before
            applying (using ``get()`` when available, or falling back to a single ``list()``).
        content: Replacement text to write to ``keep`` before deleting ``delete``, or ``None`` to leave ``keep``
            unchanged.
    """

    kind: Literal["duplicate", "conflict"]
    delete: list[str]
    keep: str
    reason: str
    reviewed: dict[str, str] = field(repr=False)
    content: str | None = None


@dataclass
class MemoryGateResult:
    """Outcome of gating proposed changes with :meth:`MemoryReconciler.gate`.

    Attributes:
        approved: Changes the decision model confirmed (safe to pass to :meth:`MemoryReconciler.apply`).
        uncertain: Changes the decision model declined to commit on (for human review or escalation).
        rejected: Changes the decision model rejected.
    """

    approved: list[MemoryChange]
    uncertain: list[MemoryChange]
    rejected: list[MemoryChange]


def _to_decision_model(decision_model: DecisionModel | Model) -> DecisionModel:
    """Wrap a plain model in an LLMDecisionModel; pass a DecisionModel through."""
    if isinstance(decision_model, DecisionModel):
        return decision_model
    if isinstance(decision_model, Model):
        return LLMDecisionModel(decision_model)
    raise TypeError("decision_model must be a DecisionModel or Model")


def _validate_store(store: MemoryStore) -> None:
    """Ensure ``store`` is a MemoryStore implementing at least list() and delete()."""
    is_store = (
        isinstance(getattr(store, "name", None), str)
        and isinstance(getattr(store, "writable", None), bool)
        and _has_method(store, "search")
    )
    if not is_store:
        raise TypeError("store must be a MemoryStore")
    if not (_has_method(store, "list") and _has_method(store, "delete")):
        raise TypeError("store must implement list() and delete()")


def _entries_to_records(entries: Iterable[MemoryEntry], store_name: str) -> dict[str, str]:
    """Map MemoryEntry objects to ``{entry.id: entry.content}``, rejecting missing, foreign, or duplicate IDs."""
    records: dict[str, str] = {}
    for entry in entries:
        if entry.id is None:
            raise ValueError("MemoryReconciler: every entry must have an id")
        if entry.store_name is not None and entry.store_name != store_name:
            raise ValueError(
                f"MemoryReconciler: entry '{entry.id}' belongs to store '{entry.store_name}', not '{store_name}'"
            )
        if entry.id in records:
            raise ValueError(f"MemoryReconciler: duplicate entry id '{entry.id}'")
        records[entry.id] = entry.content
    return records


class MemoryReconciler:
    """Finds duplicate and conflicting records in a memory store and applies approved cleanups.

    Works on any :class:`~strands.memory.MemoryStore` implementing ``list`` and ``delete`` (and optionally ``get`` and
    ``update``). For file- or S3-backed records on a :class:`~strands.storage.Storage`, wrap the storage in a
    :class:`~strands.vended_memory_stores.file_memory_store.FileMemoryStore`.

    Example:
        ```python
        reconciler = MemoryReconciler(
            store,
            instructions="Facts about a software team.",
        )
        deploy_entries = [e for e in await store.list() if (e.metadata or {}).get("area") == "deploy"]
        changes = await reconciler.reconcile(deploy_entries)

        # Gate proposals before applying (or inspect/filter `changes` directly).
        gated = await reconciler.gate(changes, decision_model)
        await reconciler.apply(gated.approved)
        ```
    """

    def __init__(
        self,
        store: MemoryStore,
        *,
        model: Model | None = None,
        tools: list[Any] | None = None,
        instructions: str = "",
    ) -> None:
        """Create a reconciler.

        Args:
            store: A :class:`~strands.memory.MemoryStore` implementing ``list`` and ``delete``, plus optionally
                ``get`` and ``update``. Read-only stores (``writable=False``) are allowed for dry-run
                :meth:`reconcile` calls, while :meth:`apply` requires ``writable=True``.
            model: Model that reviews the records. Resolution order: ``this model > default Agent model``.
            tools: Tools the reviewing agent may call to check a finding, such as a search over source code.
            instructions: What the records are, added to the review prompt.

        Raises:
            TypeError: If ``store`` is not a capable ``MemoryStore``.
        """
        _validate_store(store)
        self._store = store
        self._supports_get = _has_method(store, "get")
        self._supports_update = _has_method(store, "update")
        self._model = model
        self._tools = tools or []
        self._instructions = instructions

    async def reconcile(
        self,
        entries: Iterable[MemoryEntry] | None = None,
        *,
        keys: Iterable[str] | None = None,
    ) -> list[MemoryChange]:
        """Review an explicit group of records in one agent call and propose cleanup changes. Modifies nothing.

        Supply either ``entries`` (full record content, e.g. from ``store.list()`` or ``store.get()``) or ``keys``
        (entry IDs to fetch from the store). Grouping is always explicit so callers control batch size.

        When grouping from ``store.search()`` on a backend whose search results return excerpts or reformatted text
        rather than full stored records, pass ``keys=[entry.id for entry in results if entry.id]`` instead of
        ``entries`` so staleness validation in :meth:`apply` compares against the full stored content.

        Args:
            entries: Full entries to review together. Every entry must carry a unique non-``None`` ``id`` and belong
                to this store (when ``store_name`` is set).
            keys: Explicit entry IDs to fetch and review together. Mutually exclusive with ``entries``.

        Returns:
            The proposed changes.

        Raises:
            ValueError: If neither or both of ``entries`` and ``keys`` are provided, or if an entry has no ``id``,
                repeats an ``id``, or belongs to another store.
            RuntimeError: If the agent returns no review.
        """
        if entries is not None and keys is not None:
            raise ValueError("Pass either entries or keys, not both")
        if entries is None and keys is None:
            raise ValueError("Pass entries or keys to reconcile")

        records = (
            _entries_to_records(entries, self._store.name)
            if entries is not None
            else await self._read_records(list(dict.fromkeys(keys or [])))
        )
        if not self._needs_review(records):
            return []

        labels = {f"R{index}": entry_id for index, entry_id in enumerate(records, start=1)}
        review = await self._review(labels, records)
        changes = [self._change(finding, labels, records) for finding in review.findings]
        return [change for change in changes if change is not None]

    async def gate(
        self,
        changes: Iterable[MemoryChange],
        decision_model: DecisionModel | Model,
        *,
        question: str = _DEFAULT_GATE_QUESTION,
        uncertainty: bool | UncertaintyOptions = True,
    ) -> MemoryGateResult:
        """Evaluate proposed changes with a decision model and partition them into approved, uncertain, and rejected.

        If a single decision-model call raises an exception (for example due to throttling), it is logged and that
        change is routed to ``uncertain`` rather than failing the rest of the batch.

        Args:
            changes: Proposed changes from :meth:`reconcile`.
            decision_model: A :class:`~strands.decisions.DecisionModel` or :class:`~strands.models.Model`
                (wrapped in :class:`~strands.decisions.LLMDecisionModel`).
            question: Boolean question posed to the decision model for each change.
            uncertainty: Passed through to :class:`~strands.decisions.Question` (e.g. ``True``, ``False``, or
                ``{"min_confidence": 0.9}``).

        Returns:
            A :class:`MemoryGateResult` partitioning ``changes`` into ``approved``, ``uncertain``, and ``rejected``.

        Raises:
            TypeError: If ``decision_model`` is not a ``DecisionModel`` or ``Model``.
        """
        resolved = _to_decision_model(decision_model)
        change_list = list(changes)
        if not change_list:
            return MemoryGateResult(approved=[], uncertain=[], rejected=[])

        answers = await asyncio.gather(
            *(self._evaluate_change(resolved, change, question, uncertainty) for change in change_list)
        )
        approved: list[MemoryChange] = []
        uncertain: list[MemoryChange] = []
        rejected: list[MemoryChange] = []
        for change, answer in zip(change_list, answers, strict=True):
            if isinstance(answer, Uncertain):
                uncertain.append(change)
            elif answer is True:
                approved.append(change)
            else:
                rejected.append(change)
        return MemoryGateResult(approved=approved, uncertain=uncertain, rejected=rejected)

    async def _evaluate_change(
        self,
        decision_model: DecisionModel,
        change: MemoryChange,
        question: str,
        uncertainty: bool | UncertaintyOptions,
    ) -> bool | str | Uncertain:
        record_blocks = [f"{entry_id}:\n{text}" for entry_id, text in change.reviewed.items()]
        action_lines = [
            f"Proposed change ({change.kind}):",
            f"- keep: {change.keep}",
            f"- delete: {', '.join(change.delete) if change.delete else '(none)'}",
            f"- reason: {change.reason}",
        ]
        if change.content is not None:
            action_lines.append(f"- updated content for {change.keep}:\n{change.content}")
        state = "Records:\n" + "\n\n".join(record_blocks) + "\n\n" + "\n".join(action_lines)

        try:
            result = await decision_model.ask(
                state,
                {"apply": Question(question=question, choices="boolean", uncertainty=uncertainty)},
            )
        except Exception as error:
            logger.warning(
                "keep=<%s>, error=<%s> | memory reconciler gate failed, routing change to uncertain",
                change.keep,
                error,
            )
            return Uncertain(str(error))
        return result.answers["apply"]

    async def apply(self, changes: Iterable[MemoryChange]) -> list[MemoryChange]:
        """Apply approved changes by writing any updated ``keep`` content and deleting ``delete`` IDs.

        Writes happen before deletes so an interrupted run never drops content. Staleness validation uses optimistic
        concurrency (non-atomic check-and-mutate): a change is skipped if any of its reviewed records changed or was
        deleted since review, if it requires an update the store does not support, or if it would delete a record that
        another of the given changes keeps.

        Args:
            changes: Changes from :meth:`reconcile`, usually filtered by the caller.

        Returns:
            The changes that were applied.

        Raises:
            ValueError: If the store is not writable.
        """
        if not self._store.writable:
            raise ValueError("MemoryReconciler: store is not writable. Set writable=True to apply changes.")
        changes = list(changes)
        if not changes:
            return []
        kept = {change.keep for change in changes}
        snapshot = None if self._supports_get else await self._list_all()
        applied: list[MemoryChange] = []
        for change in changes:
            if not await self._can_apply(change, kept, snapshot):
                continue
            await self._apply_one(change, snapshot)
            applied.append(change)
        return applied

    async def _list_all(self) -> dict[str, str]:
        entries = await self._store.list()
        return {entry.id: entry.content for entry in entries if entry.id is not None}

    async def _read_record(self, entry_id: str) -> str | None:
        entry = await self._store.get(entry_id)
        return entry.content if entry is not None else None

    async def _read_records(self, entry_ids: list[str]) -> dict[str, str]:
        if not self._supports_get:
            all_records = await self._list_all()
            return {entry_id: all_records[entry_id] for entry_id in entry_ids if entry_id in all_records}
        values = await asyncio.gather(*(self._read_record(entry_id) for entry_id in entry_ids))
        return {entry_id: text for entry_id, text in zip(entry_ids, values, strict=True) if text is not None}

    async def _apply_one(self, change: MemoryChange, snapshot: dict[str, str] | None) -> None:
        if change.content is not None:
            await self._store.update(change.keep, change.content)
        for entry_id in change.delete:
            await self._store.delete(entry_id)
        if snapshot is None:
            return
        if change.content is not None:
            snapshot[change.keep] = change.content
        for entry_id in change.delete:
            snapshot.pop(entry_id, None)

    async def _can_apply(self, change: MemoryChange, kept: set[str], snapshot: dict[str, str] | None) -> bool:
        if kept.intersection(change.delete):
            logger.info("keep=<%s> | memory reconciler skipped change, it deletes a kept record", change.keep)
            return False
        if change.content is not None and not self._supports_update:
            logger.info("keep=<%s> | memory reconciler skipped change, store does not support updates", change.keep)
            return False
        if not await self._unchanged(change, snapshot):
            logger.info("keep=<%s> | memory reconciler skipped change, records changed since review", change.keep)
            return False
        return True

    def _needs_review(self, records: dict[str, str]) -> bool:
        if len(records) >= 2:
            return True
        if not records or not self._supports_update:
            return False
        only_text = next(iter(records.values()))
        return len([line for line in only_text.splitlines() if line.strip()]) >= 2

    async def _review(self, labels: dict[str, str], records: dict[str, str]) -> _Review:
        from ..agent.agent import Agent  # Locally imported to avoid circular reference

        parts = [_SYSTEM_PROMPT]
        if not self._supports_update:
            parts.append(_NO_UPDATE_INSTRUCTION)
        if self._instructions:
            parts.append(self._instructions)
        system_prompt = "\n\n".join(parts)
        agent = Agent(model=self._model, tools=self._tools, system_prompt=system_prompt, callback_handler=None)
        listing = "\n\n".join(f"{label}:\n{records[entry_id]}" for label, entry_id in labels.items())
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

        keep_id = labels[finding.keep]
        entry_ids = [labels[label] for label in sorted(involved)]
        delete = [entry_id for entry_id in entry_ids if entry_id != keep_id]
        content = finding.content if finding.content is not None and finding.content != records[keep_id] else None

        if content is not None and not self._supports_update:
            logger.warning(
                "keep=<%s> | memory reconciler dropped finding requiring update on store without update support",
                keep_id,
            )
            return None

        if not delete and content is None:
            logger.warning("records=<%s> | memory reconciler dropped no-op finding", finding.records)
            return None

        return MemoryChange(
            kind=finding.kind,
            delete=delete,
            keep=keep_id,
            reason=finding.reason,
            reviewed={entry_id: records[entry_id] for entry_id in entry_ids},
            content=content,
        )

    async def _unchanged(self, change: MemoryChange, snapshot: dict[str, str] | None) -> bool:
        affected = {change.keep, *change.delete}
        if not affected <= change.reviewed.keys():
            return False
        for entry_id, text in change.reviewed.items():
            current = snapshot.get(entry_id) if snapshot is not None else await self._read_record(entry_id)
            if current != text:
                return False
        return True
