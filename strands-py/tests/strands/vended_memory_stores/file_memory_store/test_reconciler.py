from typing import Any

import pytest
import pytest_asyncio

from strands.decisions import DecisionInput, DecisionMetadata, DecisionModel, DecisionResult, Question, Uncertain
from strands.storage import InMemoryStorage
from strands.vended_memory_stores.file_memory_store import FileMemoryStore, MemoryChange, MemoryReconciler
from tests.fixtures.mocked_model_provider import MockedModelProvider


class _StubDecisionModel(DecisionModel):
    """Decision model that returns a pre-configured sequence of answers."""

    def __init__(self, *answers: bool | Uncertain) -> None:
        self._answers = iter(answers)
        self.states: list[DecisionInput] = []

    async def _ask(self, state: DecisionInput, questions: dict[str, Question], **kwargs: Any) -> DecisionResult:
        self.states.append(state)
        answer = next(self._answers)
        return DecisionResult(answers={"apply": answer}, metadata=DecisionMetadata(latency_ms=1))


def _review(*findings):
    return {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "t1", "name": "_Review", "input": {"findings": list(findings)}}}],
    }


def _finding(records, keep, *, kind="duplicate", content=None, reason="same fact"):
    finding = {"kind": kind, "records": records, "keep": keep, "reason": reason}
    if content is not None:
        finding["content"] = content
    return finding


@pytest_asyncio.fixture
async def storage():
    storage = InMemoryStorage()
    await storage.write("team/a", b"Deploys happen on Tuesdays.")
    await storage.write("team/b", b"The team deploys every Tuesday.")
    await storage.write("team/c", b"Reviews need two approvals.")
    return storage


def _reconciler(storage, *reviews, **kwargs):
    return MemoryReconciler(storage, model=MockedModelProvider(list(reviews)), **kwargs)


def test_init_rejects_non_positive_max_tokens(storage):
    with pytest.raises(ValueError, match="max_tokens must be positive"):
        MemoryReconciler(storage, max_tokens=0)


@pytest.mark.asyncio
async def test_reconcile_maps_labels_to_keys_and_modifies_nothing(storage):
    tru_changes = await _reconciler(storage, _review(_finding(["R1", "R2"], "R2"))).reconcile("team/")
    exp_changes = [
        MemoryChange(
            kind="duplicate",
            delete=["team/a"],
            keep="team/b",
            reason="same fact",
            confident=None,
            reviewed={
                "team/a": b"Deploys happen on Tuesdays.",
                "team/b": b"The team deploys every Tuesday.",
            },
            content=None,
        )
    ]

    assert tru_changes == exp_changes
    assert await storage.list("team/") == ["team/a", "team/b", "team/c"]


@pytest.mark.asyncio
async def test_reconcile_drops_invalid_blank_and_noop_findings(storage):
    review = _review(
        _finding(["R1", "R9"], "R1"),
        _finding(["R3"], "R3"),
        _finding(["R3"], "R3", content="   "),
        _finding(["R3"], "R3", content="Reviews need two approvals."),
    )
    tru_changes = await _reconciler(storage, review).reconcile("team/")

    assert tru_changes == []


@pytest.mark.asyncio
async def test_reconcile_skips_model_for_empty_or_single_line_prefix():
    storage = InMemoryStorage()
    assert await MemoryReconciler(storage, model=MockedModelProvider([])).reconcile("empty/") == []

    await storage.write("solo/a", b"Only one line.")
    assert await MemoryReconciler(storage, model=MockedModelProvider([])).reconcile("solo/") == []


@pytest.mark.asyncio
async def test_reconcile_and_apply_rewrite_within_file_memory_store():
    store = FileMemoryStore(name="team", storage=InMemoryStorage())
    await store.add("# Deploys\nDeploys happen on Tuesdays.")
    await store.add("# Deploys\nNever deploy on Tuesdays.")

    cleaned = "# Deploys\nNever deploy on Tuesdays."
    reconciler = _reconciler(
        store.storage,
        _review(_finding(["R1"], "R1", kind="conflict", content=cleaned, reason="contradictory lines")),
    )
    changes = await reconciler.reconcile()

    assert len(changes) == 1
    assert changes[0].keep == "deploys.md"
    assert changes[0].delete == []
    assert changes[0].content == cleaned

    applied = await reconciler.apply(changes)
    assert applied == changes
    assert await store.storage.read("deploys.md") == cleaned.encode("utf-8")


@pytest.mark.asyncio
async def test_apply_writes_merged_content_before_deleting(storage):
    merged = "Deploys happen on Tuesdays and require two approvals."
    changes = await _reconciler(
        storage,
        _review(_finding(["R1", "R2"], "R2", content=merged)),
    ).reconcile("team/")

    applied = await MemoryReconciler(storage).apply(changes)

    assert applied == changes
    assert await storage.list("team/") == ["team/b", "team/c"]
    assert await storage.read("team/b") == merged.encode("utf-8")


@pytest.mark.asyncio
async def test_reconcile_batches_large_prefix_by_similarity():
    storage = InMemoryStorage()
    await storage.write("rules/a", b"Production deploys happen every Tuesday morning.")
    await storage.write("rules/b", b"Code reviews require two maintainer approvals.")
    await storage.write("rules/c", b"Production deploys are scheduled every Tuesday.")
    await storage.write("rules/d", b"Code reviews need two approvals before merge.")
    await storage.write("rules/e", b"Alpha apple.")
    await storage.write("rules/f", b"Beta banana.")
    await storage.write("rules/g", b"Gamma cherry.")

    # Budget fits two records per batch: search() clusters deploys (a, c) and reviews (b, d),
    # while isolated leftovers are packed into token-bounded batches without singleton model calls.
    reconciler = _reconciler(
        storage,
        _review(_finding(["R1", "R2"], "R1", reason="duplicate deploy rule")),
        _review(_finding(["R1", "R2"], "R1", reason="duplicate review rule")),
        _review(),
        max_tokens=28,
    )
    changes = await reconciler.reconcile("rules/")

    tru_pairs = {(change.keep, tuple(change.delete)) for change in changes}
    exp_pairs = {("rules/a", ("rules/c",)), ("rules/b", ("rules/d",))}
    assert tru_pairs == exp_pairs


@pytest.mark.asyncio
async def test_reconcile_gates_confidence_with_decision_model(storage):
    decision_model = _StubDecisionModel(True, False, Uncertain("cannot verify"))
    review = _review(
        _finding(["R1", "R2"], "R2", kind="duplicate", content="Deploys happen every Tuesday."),
        _finding(["R2", "R3"], "R3", kind="conflict"),
        _finding(["R1", "R3"], "R3", kind="conflict"),
    )
    reconciler = _reconciler(storage, review, decision_model=decision_model)

    changes = await reconciler.reconcile("team/")

    assert [change.confident for change in changes] == [True, False, False]
    assert len(decision_model.states) == 3
    assert "updated content for team/b" in str(decision_model.states[0])


@pytest.mark.asyncio
async def test_apply_deletes_and_returns_applied(storage):
    changes = await _reconciler(storage, _review(_finding(["R1", "R2"], "R2"))).reconcile("team/")

    applied = await MemoryReconciler(storage).apply(changes)

    assert applied == changes
    assert await storage.list("team/") == ["team/b", "team/c"]


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_records_changed(storage):
    changes = await _reconciler(storage, _review(_finding(["R1", "R2"], "R2"))).reconcile("team/")
    await storage.write("team/a", b"Deploys moved to Thursdays.")

    assert await MemoryReconciler(storage).apply(changes) == []
    assert await storage.read("team/a") == b"Deploys moved to Thursdays."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_kept_record_is_gone(storage):
    changes = await _reconciler(storage, _review(_finding(["R1", "R2"], "R2"))).reconcile("team/")
    await storage.delete("team/b")

    assert await MemoryReconciler(storage).apply(changes) == []
    assert await storage.read("team/a") is not None


@pytest.mark.asyncio
async def test_apply_lets_conflict_subsume_duplicate(storage):
    duplicate = MemoryChange(
        kind="duplicate",
        delete=["team/b"],
        keep="team/a",
        reason="both say Tuesday",
        confident=True,
        reviewed={
            "team/a": b"Deploys happen on Tuesdays.",
            "team/b": b"The team deploys every Tuesday.",
        },
    )
    conflict = MemoryChange(
        kind="conflict",
        delete=["team/a", "team/b"],
        keep="team/c",
        reason="supersedes both",
        confident=True,
        reviewed={
            "team/a": b"Deploys happen on Tuesdays.",
            "team/b": b"The team deploys every Tuesday.",
            "team/c": b"Reviews need two approvals.",
        },
    )

    applied = await MemoryReconciler(storage).apply([duplicate, conflict])

    assert applied == [conflict]
    assert await storage.list("team/") == ["team/c"]


@pytest.mark.asyncio
async def test_apply_skips_both_on_partial_or_double_write_overlap(storage):
    duplicate = MemoryChange(
        kind="duplicate",
        delete=["team/b"],
        keep="team/a",
        reason="",
        confident=True,
        reviewed={"team/a": b"Deploys happen on Tuesdays.", "team/b": b"The team deploys every Tuesday."},
    )
    partial_conflict = MemoryChange(
        kind="conflict",
        delete=["team/a"],
        keep="team/c",
        reason="",
        confident=True,
        reviewed={"team/a": b"Deploys happen on Tuesdays.", "team/c": b"Reviews need two approvals."},
    )
    assert await MemoryReconciler(storage).apply([duplicate, partial_conflict]) == []
    assert await storage.list("team/") == ["team/a", "team/b", "team/c"]

    rewrite_a = MemoryChange(
        kind="duplicate",
        delete=[],
        keep="team/a",
        reason="",
        confident=True,
        reviewed={"team/a": b"Deploys happen on Tuesdays."},
        content="Version 1",
    )
    rewrite_b = MemoryChange(
        kind="conflict",
        delete=[],
        keep="team/a",
        reason="",
        confident=True,
        reviewed={"team/a": b"Deploys happen on Tuesdays."},
        content="Version 2",
    )
    assert await MemoryReconciler(storage).apply([rewrite_a, rewrite_b]) == []
    assert await storage.read("team/a") == b"Deploys happen on Tuesdays."
