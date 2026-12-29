from collections.abc import AsyncGenerator
from typing import Any

import pytest
import pytest_asyncio

from strands.decisions import (
    DecisionInput,
    DecisionMetadata,
    DecisionModel,
    DecisionResult,
    Question,
    Uncertain,
)
from strands.models.model import Model
from strands.storage import InMemoryStorage
from strands.vended_memory_stores.file_memory_store import (
    FileMemoryStore,
    MemoryChange,
    MemoryGateResult,
    MemoryReconciler,
)
from strands.vended_memory_stores.test_memory_store import TestMemoryStore
from tests.fixtures.mocked_model_provider import MockedModelProvider


class _StubDecisionModel(DecisionModel):
    """Decision model that returns a pre-configured sequence of answers or raises exceptions."""

    def __init__(self, *answers: bool | Uncertain | Exception) -> None:
        self._answers = iter(answers)
        self.states: list[DecisionInput] = []
        self.questions: list[dict[str, Question]] = []

    async def _ask(self, state: DecisionInput, questions: dict[str, Question], **kwargs: Any) -> DecisionResult:
        self.states.append(state)
        self.questions.append(questions)
        answer = next(self._answers)
        if isinstance(answer, Exception):
            raise answer
        return DecisionResult(answers={"apply": answer}, metadata=DecisionMetadata(latency_ms=1))


class _StructuredOutputModel(Model):
    """Minimal Model stub whose structured_output yields a canned answer."""

    def __init__(self, answer: str) -> None:
        self._answer = answer

    def get_config(self) -> Any:
        return {}

    def update_config(self, **model_config: Any) -> None:
        pass

    async def structured_output(
        self, output_model: Any, prompt: Any, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, Any], None]:
        yield {"output": output_model(apply={"answer": self._answer})}

    async def stream(self, *args: Any, **kwargs: Any) -> AsyncGenerator[Any, None]:
        raise NotImplementedError
        yield  # pragma: no cover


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
async def file_store():
    storage = InMemoryStorage()
    await storage.write("memory/team/team/a.md", b"Deploys happen on Tuesdays.")
    await storage.write("memory/team/team/b.md", b"The team deploys every Tuesday.")
    await storage.write("memory/team/team/c.md", b"Reviews need two approvals.")
    return FileMemoryStore(name="team", storage=storage)


def _reconciler(store, *findings, **kwargs):
    return MemoryReconciler(store, model=MockedModelProvider([_review(*findings)]), **kwargs)


def test_init_rejects_non_file_memory_stores():
    with pytest.raises(TypeError, match="store must be a FileMemoryStore"):
        MemoryReconciler(InMemoryStorage())  # type: ignore[arg-type]

    with pytest.raises(TypeError, match="store must be a FileMemoryStore"):
        MemoryReconciler(TestMemoryStore(name="rules", persist=False))  # type: ignore[arg-type]

    with pytest.raises(TypeError, match="store must be a FileMemoryStore"):
        MemoryReconciler("not-a-store")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_reconcile_maps_labels_to_keys_and_modifies_nothing(file_store):
    tru_changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile("team/")
    exp_changes = [
        MemoryChange(
            kind="duplicate",
            delete=["team/a.md"],
            keep="team/b.md",
            reason="same fact",
            reviewed={
                "team/a.md": "Deploys happen on Tuesdays.",
                "team/b.md": "The team deploys every Tuesday.",
            },
            content=None,
        )
    ]

    assert tru_changes == exp_changes
    assert await file_store._storage.list("team/") == ["team/a.md", "team/b.md", "team/c.md"]


@pytest.mark.asyncio
async def test_reconcile_accepts_explicit_keys(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(
        keys=["team/a.md", "team/b.md", "team/a.md"]
    )
    assert [(change.delete, change.keep) for change in changes] == [(["team/a.md"], "team/b.md")]

    with pytest.raises(ValueError, match="either prefix or keys"):
        await MemoryReconciler(file_store).reconcile("team/", keys=["team/a.md"])


@pytest.mark.asyncio
async def test_reconcile_drops_invalid_blank_and_noop_findings(file_store):
    tru_changes = await _reconciler(
        file_store,
        _finding(["R1", "R9"], "R1"),
        _finding(["R3"], "R3"),
        _finding(["R3"], "R3", content="   "),
        _finding(["R3"], "R3", content="Reviews need two approvals."),
    ).reconcile("team/")

    assert tru_changes == []


@pytest.mark.asyncio
async def test_reconcile_skips_model_for_empty_or_single_line_prefix():
    store = FileMemoryStore(name="solo", storage=InMemoryStorage())
    assert await MemoryReconciler(store, model=MockedModelProvider([])).reconcile("empty/") == []

    key = await store.add("Only one line.")
    assert await MemoryReconciler(store, model=MockedModelProvider([])).reconcile(keys=[key]) == []


@pytest.mark.asyncio
async def test_reconcile_and_apply_cleans_multiline_file():
    store = FileMemoryStore(name="team", storage=InMemoryStorage())
    await store.add("# Deploys\nDeploys happen on Tuesdays.")
    await store.add("# Deploys\nNever deploy on Tuesdays.")

    cleaned = "# Deploys\nNever deploy on Tuesdays."
    reconciler = _reconciler(
        store,
        _finding(["R1"], "R1", kind="conflict", content=cleaned, reason="contradictory lines"),
    )
    changes = await reconciler.reconcile()

    assert len(changes) == 1
    assert changes[0].keep == "deploys.md"
    assert changes[0].delete == []
    assert changes[0].content == cleaned

    applied = await reconciler.apply(changes)
    assert applied == changes
    assert await store._storage.read("deploys.md") == cleaned.encode("utf-8")


@pytest.mark.asyncio
async def test_read_only_store_allows_reconcile_but_refuses_apply():
    storage = InMemoryStorage()
    await storage.write("memory/ro/a.md", b"Deploys on Tuesdays.")
    await storage.write("memory/ro/b.md", b"Team deploys Tuesdays.")
    store = FileMemoryStore(name="ro", storage=storage, writable=False)

    reconciler = _reconciler(store, _finding(["R1", "R2"], "R1"))
    changes = await reconciler.reconcile()
    assert len(changes) == 1

    with pytest.raises(ValueError, match="not writable"):
        await reconciler.apply(changes)

    with pytest.raises(ValueError, match="not writable"):
        await reconciler.apply([])

    assert await store._storage.list("") == ["a.md", "b.md"]


@pytest.mark.asyncio
async def test_gate_partitions_approved_uncertain_and_rejected(file_store):
    decision_model = _StubDecisionModel(True, False, Uncertain("cannot verify"))
    reconciler = _reconciler(
        file_store,
        _finding(["R1", "R2"], "R2", kind="duplicate", content="Deploys happen every Tuesday."),
        _finding(["R2", "R3"], "R3", kind="conflict"),
        _finding(["R1", "R3"], "R3", kind="conflict"),
    )

    changes = await reconciler.reconcile("team/")
    gated = await reconciler.gate(
        changes,
        decision_model,
        question="Confirm this cleanup?",
        uncertainty={"min_confidence": 0.9},
    )

    assert gated == MemoryGateResult(approved=[changes[0]], uncertain=[changes[2]], rejected=[changes[1]])
    assert len(decision_model.states) == 3
    assert "updated content for team/b.md" in str(decision_model.states[0])
    assert decision_model.questions[0]["apply"]["question"] == "Confirm this cleanup?"
    assert decision_model.questions[0]["apply"]["uncertainty"] == {"min_confidence": 0.9}

    assert await reconciler.gate([], decision_model) == MemoryGateResult(approved=[], uncertain=[], rejected=[])


@pytest.mark.asyncio
async def test_gate_accepts_plain_model_and_rejects_invalid_decision_model(file_store):
    reconciler = _reconciler(file_store, _finding(["R1", "R2"], "R2"))
    changes = await reconciler.reconcile("team/")

    gated = await reconciler.gate(changes, _StructuredOutputModel("true"))
    assert gated == MemoryGateResult(approved=changes, uncertain=[], rejected=[])

    with pytest.raises(TypeError, match="decision_model must be a DecisionModel or Model"):
        await reconciler.gate([], "not-a-model")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_gate_routes_failed_decision_call_to_uncertain_without_failing_batch(file_store):
    decision_model = _StubDecisionModel(True, RuntimeError("throttled"))
    reconciler = _reconciler(
        file_store,
        _finding(["R1", "R2"], "R2"),
        _finding(["R2", "R3"], "R3", kind="conflict"),
    )
    changes = await reconciler.reconcile("team/")

    gated = await reconciler.gate(changes, decision_model)
    assert gated == MemoryGateResult(approved=[changes[0]], uncertain=[changes[1]], rejected=[])


@pytest.mark.asyncio
async def test_apply_writes_merged_content_before_deleting(file_store):
    merged = "Deploys happen on Tuesdays and require two approvals."
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2", content=merged)).reconcile("team/")

    applied = await MemoryReconciler(file_store).apply(changes)

    assert applied == changes
    assert await file_store._storage.list("team/") == ["team/b.md", "team/c.md"]
    assert await file_store._storage.read("team/b.md") == merged.encode("utf-8")


@pytest.mark.asyncio
async def test_apply_deletes_and_returns_applied(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile("team/")

    applied = await MemoryReconciler(file_store).apply(changes)

    assert applied == changes
    assert await file_store._storage.list("team/") == ["team/b.md", "team/c.md"]
    assert await MemoryReconciler(file_store).apply([]) == []


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_records_changed(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile("team/")
    await file_store._storage.write("team/a.md", b"Deploys moved to Thursdays.")

    assert await MemoryReconciler(file_store).apply(changes) == []
    assert await file_store._storage.read("team/a.md") == b"Deploys moved to Thursdays."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_delete_target_was_already_deleted(file_store):
    merged = "Deploys happen on Tuesdays and notify #ops."
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2", content=merged)).reconcile("team/")
    await file_store._storage.delete("team/a.md")

    assert await MemoryReconciler(file_store).apply(changes) == []
    assert await file_store._storage.read("team/b.md") == b"The team deploys every Tuesday."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_kept_record_is_gone(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile("team/")
    await file_store._storage.delete("team/b.md")

    assert await MemoryReconciler(file_store).apply(changes) == []
    assert await file_store._storage.read("team/a.md") is not None


@pytest.mark.asyncio
async def test_apply_skips_a_change_with_incomplete_reviewed_snapshot(file_store):
    incomplete = MemoryChange(
        "duplicate",
        ["team/b.md"],
        "team/a.md",
        "missing team/b.md in reviewed",
        {"team/a.md": "Deploys happen on Tuesdays."},
    )

    assert await MemoryReconciler(file_store).apply([incomplete]) == []
    assert await file_store._storage.list("team/") == ["team/a.md", "team/b.md", "team/c.md"]


@pytest.mark.asyncio
async def test_apply_skips_a_change_that_deletes_a_record_another_change_keeps(file_store):
    duplicate = MemoryChange(
        "duplicate",
        ["team/b.md"],
        "team/a.md",
        "",
        {"team/a.md": "Deploys happen on Tuesdays.", "team/b.md": "The team deploys every Tuesday."},
    )
    conflict = MemoryChange(
        "conflict",
        ["team/a.md"],
        "team/c.md",
        "",
        {"team/a.md": "Deploys happen on Tuesdays.", "team/c.md": "Reviews need two approvals."},
    )

    assert await MemoryReconciler(file_store).apply([duplicate, conflict]) == [duplicate]
    assert await file_store._storage.list("team/") == ["team/a.md", "team/c.md"]
