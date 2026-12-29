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


def _reconciler(storage, *findings, **kwargs):
    return MemoryReconciler(storage, model=MockedModelProvider([_review(*findings)]), **kwargs)


@pytest.mark.asyncio
async def test_reconcile_maps_labels_to_keys_and_modifies_nothing(storage):
    tru_changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile("team/")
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
async def test_reconcile_accepts_explicit_keys(storage):
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile(keys=["team/a", "team/b"])

    assert [(change.delete, change.keep) for change in changes] == [(["team/a"], "team/b")]

    with pytest.raises(ValueError, match="either prefix or keys"):
        await MemoryReconciler(storage).reconcile("team/", keys=["team/a"])


@pytest.mark.asyncio
async def test_reconcile_drops_invalid_blank_and_noop_findings(storage):
    tru_changes = await _reconciler(
        storage,
        _finding(["R1", "R9"], "R1"),
        _finding(["R3"], "R3"),
        _finding(["R3"], "R3", content="   "),
        _finding(["R3"], "R3", content="Reviews need two approvals."),
    ).reconcile("team/")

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
        _finding(["R1"], "R1", kind="conflict", content=cleaned, reason="contradictory lines"),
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
async def test_reconcile_gates_confidence_with_decision_model(storage):
    decision_model = _StubDecisionModel(True, False, Uncertain("cannot verify"))
    reconciler = _reconciler(
        storage,
        _finding(["R1", "R2"], "R2", kind="duplicate", content="Deploys happen every Tuesday."),
        _finding(["R2", "R3"], "R3", kind="conflict"),
        _finding(["R1", "R3"], "R3", kind="conflict"),
        decision_model=decision_model,
    )

    changes = await reconciler.reconcile("team/")

    assert [change.confident for change in changes] == [True, False, False]
    assert len(decision_model.states) == 3
    assert "updated content for team/b" in str(decision_model.states[0])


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


@pytest.mark.asyncio
async def test_reconcile_accepts_plain_model_as_decision_model(storage):
    reconciler = _reconciler(storage, _finding(["R1", "R2"], "R2"), decision_model=_StructuredOutputModel("true"))

    changes = await reconciler.reconcile("team/")

    assert [change.confident for change in changes] == [True]

    with pytest.raises(TypeError, match="decision_model must be a DecisionModel or Model"):
        MemoryReconciler(storage, decision_model="not-a-model")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_apply_writes_merged_content_before_deleting(storage):
    merged = "Deploys happen on Tuesdays and require two approvals."
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2", content=merged)).reconcile("team/")

    applied = await MemoryReconciler(storage).apply(changes)

    assert applied == changes
    assert await storage.list("team/") == ["team/b", "team/c"]
    assert await storage.read("team/b") == merged.encode("utf-8")


@pytest.mark.asyncio
async def test_apply_deletes_and_returns_applied(storage):
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile("team/")

    applied = await MemoryReconciler(storage).apply(changes)

    assert applied == changes
    assert await storage.list("team/") == ["team/b", "team/c"]


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_records_changed(storage):
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile("team/")
    await storage.write("team/a", b"Deploys moved to Thursdays.")

    assert await MemoryReconciler(storage).apply(changes) == []
    assert await storage.read("team/a") == b"Deploys moved to Thursdays."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_kept_record_is_gone(storage):
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile("team/")
    await storage.delete("team/b")

    assert await MemoryReconciler(storage).apply(changes) == []
    assert await storage.read("team/a") is not None


@pytest.mark.asyncio
async def test_apply_skips_a_change_that_deletes_a_record_another_change_keeps(storage):
    duplicate = MemoryChange("duplicate", ["team/b"], "team/a", "", True, {"team/a": b"Deploys happen on Tuesdays."})
    conflict = MemoryChange("conflict", ["team/a"], "team/c", "", True, {"team/c": b"Reviews need two approvals."})

    assert await MemoryReconciler(storage).apply([duplicate, conflict]) == [duplicate]
    assert await storage.list("team/") == ["team/a", "team/c"]
