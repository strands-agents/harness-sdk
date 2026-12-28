"""Finds duplicate and conflicting records in a storage backend and proposes or applies cleanup changes."""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

from ...decisions.decision_model import DecisionModel
from ...decisions.types import Question, Uncertain
from ...models.model import Model
from ...storage.storage import Storage

logger = logging.getLogger(__name__)

_DEFAULT_MAX_TOKENS = 8_000
_READ_CONCURRENCY = 32

_SYSTEM_PROMPT = """You review stored memory records and find two kinds of problems.

- duplicate: records (or repeated lines within one record) that say the same thing. Keep one record; provide updated
  content when details should be merged or repeated lines removed inside a single record.
- conflict: records (or lines within one record) that cannot all be true or followed at once. Keep the winner, or
  provide updated content with the contradicted lines removed.

Only report real problems; most records are fine. Report at most one finding for any group of related records — never
put the same record in both a duplicate and a conflict (if two duplicates both conflict with a winning record, report a
single conflict keeping the winner and deleting both duplicates). Refer to records by their labels."""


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


def _estimate_tokens(text: str) -> int:
    """Estimate token count with the SDK's dependency-free chars/4 heuristic."""
    return max(1, (len(text) + 3) // 4)


def _needs_review(batch: list[str], texts: dict[str, str]) -> bool:
    """Return whether a batch can contain duplicates or conflicts (2+ records or a multi-line record)."""
    if len(batch) >= 2:
        return True
    if not batch:
        return False
    non_empty_lines = [line for line in texts[batch[0]].splitlines() if line.strip()]
    return len(non_empty_lines) >= 2


def _pack_batches(keys: list[str], token_counts: dict[str, int], max_tokens: int) -> list[list[str]]:
    """Pack keys sequentially into token-bounded batches, keeping at least one key per batch."""
    batches: list[list[str]] = []
    current: list[str] = []
    used = 0
    for key in keys:
        cost = token_counts[key]
        if current and used + cost > max_tokens:
            batches.append(current)
            current = []
            used = 0
        current.append(key)
        used += cost
    if current:
        batches.append(current)
    return batches


def _subsumed_by_conflict(change: MemoryChange, conflicts: list[MemoryChange], deleted_keys: set[str]) -> bool:
    """Return whether a duplicate finding is fully covered by an uncontested conflict."""
    if change.kind != "duplicate":
        return False
    covered = {change.keep, *change.delete}
    return any(conflict.keep not in deleted_keys and covered <= set(conflict.delete) for conflict in conflicts)


def _drop_subsumed(changes: list[MemoryChange]) -> list[MemoryChange]:
    """Drop duplicate findings fully covered by an uncontested conflict."""
    all_deleted = {key for change in changes for key in change.delete}
    conflicts = [change for change in changes if change.kind == "conflict"]
    candidates = [change for change in changes if not _subsumed_by_conflict(change, conflicts, all_deleted)]
    if len(candidates) < len(changes):
        logger.info(
            "skipped=<%d> | memory reconciler skipped duplicates subsumed by conflicts",
            len(changes) - len(candidates),
        )
    return candidates


def _conflicting_keys(changes: list[MemoryChange]) -> tuple[set[str], set[str]]:
    """Return keys that are both kept and deleted, and keys rewritten more than once."""
    kept = {change.keep for change in changes}
    deleted = {key for change in changes for key in change.delete}
    rewrite_counts = Counter(change.keep for change in changes if change.content is not None)
    double_written = {key for key, count in rewrite_counts.items() if count > 1}
    return kept & deleted, double_written


def _filter_conflicts(changes: list[MemoryChange]) -> list[MemoryChange]:
    """Drop duplicate findings subsumed by a conflict and skip remaining mutually incompatible changes."""
    candidates = _drop_subsumed(changes)
    contested, double_written = _conflicting_keys(candidates)

    safe: list[MemoryChange] = []
    for change in candidates:
        overlaps_contested = bool({change.keep, *change.delete} & contested)
        overlaps_rewrite = change.content is not None and change.keep in double_written
        if overlaps_contested or overlaps_rewrite:
            logger.info("keep=<%s> | memory reconciler skipped change due to overlapping changes", change.keep)
            continue
        safe.append(change)
    return safe


class MemoryReconciler:
    """Finds duplicate and conflicting records in a :class:`~strands.storage.Storage` and applies approved cleanups.

    Works directly on any :class:`~strands.storage.Storage` or a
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
        decision_model: DecisionModel | None = None,
        tools: list[Any] | None = None,
        instructions: str = "",
        max_tokens: int = _DEFAULT_MAX_TOKENS,
    ) -> None:
        """Create a reconciler.

        Args:
            storage: The records to reconcile. Values are read as UTF-8 text.
            model: Model that reviews the records. Defaults to the default :class:`~strands.agent.Agent` model.
            decision_model: Optional :class:`~strands.decisions.DecisionModel` used to gate each proposed change and
                populate ``MemoryChange.confident``. When omitted, ``confident`` is ``None``.
            tools: Tools the reviewing agent may call to check a finding, such as a search over source code.
            instructions: What the records are, added to the review prompt.
            max_tokens: Approximate token budget per review batch. When records under a prefix exceed this budget,
                they are grouped by similarity through ``storage.search()``.

        Raises:
            ValueError: If ``max_tokens`` is not positive.
        """
        if max_tokens <= 0:
            raise ValueError("max_tokens must be positive")
        self._storage = storage
        self._model = model
        self._decision_model = decision_model
        self._tools = tools or []
        self._instructions = instructions
        self._max_tokens = max_tokens

    async def reconcile(self, prefix: str = "") -> list[MemoryChange]:
        """Review records under ``prefix`` and propose cleanup changes. Modifies nothing.

        When the records fit within ``max_tokens``, they are reviewed in one agent call. Larger prefixes are grouped
        into token-bounded batches using ``storage.search()`` so similar records are reviewed together.

        Args:
            prefix: Key prefix of the records to review together.

        Returns:
            The proposed changes.

        Raises:
            RuntimeError: If the agent returns no review.
        """
        records = await self._read(prefix)
        if not records:
            return []

        texts = {key: data.decode("utf-8", errors="replace") for key, data in records.items()}
        batches = await self._batches(records, texts)

        changes: list[MemoryChange] = []
        for batch in batches:
            changes.extend(await self._review_batch(batch, texts, records))

        await self._gate_confidence(changes)
        return changes

    async def _review_batch(
        self,
        batch: list[str],
        texts: dict[str, str],
        records: dict[str, bytes],
    ) -> list[MemoryChange]:
        if not _needs_review(batch, texts):
            return []
        labels = {f"R{index}": key for index, key in enumerate(batch, start=1)}
        review = await self._review(labels, texts)
        changes = [self._change(finding, labels, records) for finding in review.findings]
        return [change for change in changes if change is not None]

    async def _gate_confidence(self, changes: list[MemoryChange]) -> None:
        if self._decision_model is None or not changes:
            return
        decision_model = self._decision_model
        confidences = await asyncio.gather(*(self._evaluate_confidence(decision_model, change) for change in changes))
        for change, confident in zip(changes, confidences, strict=True):
            change.confident = confident

    async def apply(self, changes: Iterable[MemoryChange]) -> list[MemoryChange]:
        """Apply approved changes by writing any updated ``keep`` content and deleting ``delete`` keys.

        Writes happen before deletes so an interrupted run never drops content. A duplicate finding that is fully
        subsumed by an uncontested conflict is dropped so the conflict can apply. Any remaining changes that disagree
        on a key (keep vs. delete, or multiple rewrites to the same key), or whose reviewed records changed since
        review, are skipped.

        Args:
            changes: Changes from :meth:`reconcile`, usually filtered by the caller.

        Returns:
            The changes that were applied.
        """
        candidates = _filter_conflicts(list(changes))
        applied: list[MemoryChange] = []
        for change in candidates:
            if not await self._unchanged(change):
                logger.info("keep=<%s> | memory reconciler skipped change, records changed since review", change.keep)
                continue
            if change.content is not None:
                await self._storage.write(change.keep, change.content.encode("utf-8"))
            for key in change.delete:
                await self._storage.delete(key)
            applied.append(change)
        return applied

    async def _read(self, prefix: str) -> dict[str, bytes]:
        keys = await self._storage.list(prefix)
        semaphore = asyncio.Semaphore(_READ_CONCURRENCY)

        async def read_one(key: str) -> bytes | None:
            async with semaphore:
                return await self._storage.read(key)

        values = await asyncio.gather(*(read_one(key) for key in keys))
        return {key: data for key, data in zip(keys, values, strict=True) if data is not None}

    async def _batches(self, records: dict[str, bytes], texts: dict[str, str]) -> list[list[str]]:
        token_counts = {key: _estimate_tokens(text) for key, text in texts.items()}
        if sum(token_counts.values()) <= self._max_tokens:
            return [list(records)]

        remaining = set(records)
        batches: list[list[str]] = []
        for seed in records:
            if seed not in remaining:
                continue
            cluster = await self._neighbor_batch(seed, remaining, texts, token_counts)
            if len(cluster) >= 2:
                remaining.difference_update(cluster)
                batches.append(cluster)

        leftovers = [key for key in records if key in remaining]
        batches.extend(_pack_batches(leftovers, token_counts, self._max_tokens))
        return batches

    async def _neighbor_batch(
        self,
        seed: str,
        remaining: set[str],
        texts: dict[str, str],
        token_counts: dict[str, int],
    ) -> list[str]:
        batch = [seed]
        seen = {seed}
        used = token_counts[seed]
        for hit in await self._storage.search(texts[seed]):
            if hit.key not in remaining or hit.key in seen:
                continue
            cost = token_counts[hit.key]
            if used + cost > self._max_tokens:
                continue
            batch.append(hit.key)
            seen.add(hit.key)
            used += cost
        return batch

    async def _review(self, labels: dict[str, str], texts: dict[str, str]) -> _Review:
        from ...agent.agent import Agent  # Locally imported to avoid circular reference

        system_prompt = _SYSTEM_PROMPT + (f"\n\n{self._instructions}" if self._instructions else "")
        agent = Agent(model=self._model, tools=self._tools, system_prompt=system_prompt, callback_handler=None)
        listing = "\n\n".join(f"{label}:\n{texts[key]}" for label, key in labels.items())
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
