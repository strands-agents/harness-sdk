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
from strands.memory import MemoryChange, MemoryEntry, MemoryGateResult, MemoryReconciler, MemoryStore
from strands.models.model import Model
from strands.storage import InMemoryStorage
from strands.vended_memory_stores.file_memory_store import FileMemoryStore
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


class _DeleteOnlyStore(MemoryStore):
    """Minimal MemoryStore implementing only list() and delete() (no get() or update())."""

    def __init__(self, entries: dict[str, str], *, writable: bool = True) -> None:
        self.name = "delete-only"
        self.description = None
        self.max_search_results = None
        self.writable = writable
        self.extraction = None
        self._entries = dict(entries)
        self.list_calls = 0

    async def search(self, query: str, options: Any = None) -> list[MemoryEntry]:
        return []

    async def list(self) -> list[MemoryEntry]:
        self.list_calls += 1
        return [MemoryEntry(content=text, id=entry_id) for entry_id, text in self._entries.items()]

    async def delete(self, entry_id: str) -> None:
        self._entries.pop(entry_id, None)


class _NoGetUpdatableStore(_DeleteOnlyStore):
    """MemoryStore implementing list(), update(), and delete() (no get())."""

    async def update(self, entry_id: str, content: str, metadata: Any = None) -> None:
        self._entries[entry_id] = content


class _CapturingModelProvider(MockedModelProvider):
    """MockedModelProvider that records system prompts passed to stream()."""

    def __init__(self, agent_responses: list[Any]) -> None:
        super().__init__(agent_responses)
        self.system_prompts: list[str | None] = []

    async def stream(
        self,
        messages: Any,
        tool_specs: Any = None,
        system_prompt: str | None = None,
        tool_choice: Any = None,
        **kwargs: Any,
    ) -> AsyncGenerator[Any, None]:
        self.system_prompts.append(system_prompt)
        async for event in super().stream(
            messages, tool_specs=tool_specs, system_prompt=system_prompt, tool_choice=tool_choice, **kwargs
        ):
            yield event


class _SearchOnlyStore(MemoryStore):
    """MemoryStore without list() or delete()."""

    def __init__(self) -> None:
        self.name = "search-only"
        self.description = None
        self.max_search_results = None
        self.writable = False
        self.extraction = None

    async def search(self, query: str, options: Any = None) -> list[MemoryEntry]:
        return []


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
    await storage.write("memory/team/a.md", b"Deploys happen on Tuesdays.")
    await storage.write("memory/team/b.md", b"The team deploys every Tuesday.")
    await storage.write("memory/team/c.md", b"Reviews need two approvals.")
    return FileMemoryStore(name="team", storage=storage)


def _reconciler(store, *findings, **kwargs):
    return MemoryReconciler(store, model=MockedModelProvider([_review(*findings)]), **kwargs)


def test_init_rejects_incapable_stores_and_raw_storage():
    with pytest.raises(TypeError, match="store must implement list\\(\\) and delete\\(\\)"):
        MemoryReconciler(_SearchOnlyStore())

    with pytest.raises(TypeError, match="store must be a MemoryStore"):
        MemoryReconciler(InMemoryStorage())  # type: ignore[arg-type]

    with pytest.raises(TypeError, match="store must be a MemoryStore"):
        MemoryReconciler("not-a-store")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_reconcile_maps_labels_to_keys_and_modifies_nothing(file_store):
    entries = await file_store.list()
    tru_changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(entries)
    exp_changes = [
        MemoryChange(
            kind="duplicate",
            delete=["a.md"],
            keep="b.md",
            reason="same fact",
            reviewed={
                "a.md": "Deploys happen on Tuesdays.",
                "b.md": "The team deploys every Tuesday.",
            },
            content=None,
        )
    ]

    assert tru_changes == exp_changes
    assert [entry.id for entry in await file_store.list()] == ["a.md", "b.md", "c.md"]


@pytest.mark.asyncio
async def test_reconcile_validates_entries_and_keys_arguments(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(keys=["a.md", "b.md"])
    assert [(change.delete, change.keep) for change in changes] == [(["a.md"], "b.md")]

    reconciler = MemoryReconciler(file_store)
    with pytest.raises(ValueError, match="Pass entries or keys"):
        await reconciler.reconcile()

    with pytest.raises(ValueError, match="either entries or keys"):
        await reconciler.reconcile(await file_store.list(), keys=["a.md"])

    with pytest.raises(ValueError, match="every entry must have an id"):
        await reconciler.reconcile([MemoryEntry(content="No id.")])

    with pytest.raises(ValueError, match="belongs to store 'other', not 'team'"):
        await reconciler.reconcile([MemoryEntry(content="Foreign.", id="a.md", store_name="other")])

    with pytest.raises(ValueError, match="duplicate entry id 'a.md'"):
        await reconciler.reconcile([MemoryEntry(content="One.", id="a.md"), MemoryEntry(content="Two.", id="a.md")])

    # Entries carrying this store's own store_name are accepted.
    own_entries = [
        MemoryEntry(content="Deploys happen on Tuesdays.", id="a.md", store_name="team"),
        MemoryEntry(content="The team deploys every Tuesday.", id="b.md", store_name="team"),
    ]
    own_changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(own_entries)
    assert [(change.delete, change.keep) for change in own_changes] == [(["a.md"], "b.md")]


@pytest.mark.asyncio
async def test_reconcile_drops_invalid_blank_and_noop_findings(file_store):
    tru_changes = await _reconciler(
        file_store,
        _finding(["R1", "R9"], "R1"),
        _finding(["R3"], "R3"),
        _finding(["R3"], "R3", content="   "),
        _finding(["R3"], "R3", content="Reviews need two approvals."),
    ).reconcile(await file_store.list())

    assert tru_changes == []


@pytest.mark.asyncio
async def test_reconcile_skips_model_for_empty_or_single_line_group():
    store = FileMemoryStore(name="solo", storage=InMemoryStorage())
    assert await MemoryReconciler(store, model=MockedModelProvider([])).reconcile([]) == []

    key = await store.add("Only one line.")
    assert await MemoryReconciler(store, model=MockedModelProvider([])).reconcile(keys=[key]) == []


@pytest.mark.asyncio
async def test_reconcile_and_apply_on_file_memory_store():
    store = FileMemoryStore(name="team", storage=InMemoryStorage())
    await store.add("# Deploys\nDeploys happen on Tuesdays.")
    await store.add("# Deploys\nNever deploy on Tuesdays.")

    cleaned = "# Deploys\nNever deploy on Tuesdays."
    reconciler = _reconciler(
        store,
        _finding(["R1"], "R1", kind="conflict", content=cleaned, reason="contradictory lines"),
    )
    changes = await reconciler.reconcile(await store.list())

    assert len(changes) == 1
    assert changes[0].keep == "deploys.md"
    assert changes[0].delete == []
    assert changes[0].content == cleaned

    applied = await reconciler.apply(changes)
    assert applied == changes
    entry = await store.get("deploys.md")
    assert entry is not None
    assert entry.content == cleaned


@pytest.mark.asyncio
async def test_reconcile_and_apply_on_test_memory_store():
    store = TestMemoryStore(name="rules", persist=False)
    first = await store.add("Deploys happen on Tuesdays.", metadata={"area": "deploy"})
    second = await store.add("The team deploys every Tuesday.", metadata={"area": "deploy"})
    third = await store.add("Reviews need two approvals.", metadata={"area": "review"})

    deploy_entries = [entry for entry in await store.list() if (entry.metadata or {}).get("area") == "deploy"]
    reconciler = _reconciler(
        store,
        _finding(["R1", "R2"], "R1", content="Deploys happen every Tuesday."),
    )
    changes = await reconciler.reconcile(deploy_entries)
    applied = await reconciler.apply(changes)

    assert len(applied) == 1
    remaining = await store.list()
    assert [entry.id for entry in remaining] == [first.id, third.id]
    assert remaining[0].content == "Deploys happen every Tuesday."
    assert await store.get(second.id) is None


@pytest.mark.asyncio
async def test_read_only_store_allows_reconcile_but_refuses_apply():
    storage = InMemoryStorage()
    await storage.write("memory/ro/a.md", b"Deploys on Tuesdays.")
    await storage.write("memory/ro/b.md", b"Team deploys Tuesdays.")
    store = FileMemoryStore(name="ro", storage=storage, writable=False)

    reconciler = _reconciler(store, _finding(["R1", "R2"], "R1"))
    changes = await reconciler.reconcile(await store.list())
    assert len(changes) == 1

    with pytest.raises(ValueError, match="not writable"):
        await reconciler.apply(changes)

    # Even an empty apply fails fast on a read-only store.
    with pytest.raises(ValueError, match="not writable"):
        await reconciler.apply([])

    assert [entry.id for entry in await store.list()] == ["a.md", "b.md"]


@pytest.mark.asyncio
async def test_reconcile_and_apply_on_delete_only_memory_store():
    store = _DeleteOnlyStore({"id-1": "Deploys on Tuesdays.", "id-2": "Team deploys Tuesdays."})
    model = _CapturingModelProvider([_review(_finding(["R1", "R2"], "R1"))])
    reconciler = MemoryReconciler(store, model=model)

    changes = await reconciler.reconcile(keys=["id-1", "id-2"])
    assert len(changes) == 1
    assert changes[0].content is None
    assert model.system_prompts[0] is not None
    assert "does not support updating records in place" in model.system_prompts[0]

    applied = await reconciler.apply(changes)
    assert applied == changes
    assert [entry.id for entry in await store.list()] == ["id-1"]

    # Hand-constructed update against a delete-only store is skipped cleanly.
    rewrite = MemoryChange("duplicate", [], "id-1", "merge", {"id-1": "Deploys on Tuesdays."}, content="Updated")
    assert await reconciler.apply([rewrite]) == []


@pytest.mark.asyncio
async def test_reconcile_drops_update_findings_on_delete_only_store_instead_of_deleting():
    store = _DeleteOnlyStore(
        {
            "id-1": "Deploys on Tuesdays.",
            "id-2": "Deploys on Tuesdays and requires two approvals.",
        }
    )
    entries = await store.list()
    reconciler = _reconciler(
        store,
        _finding(["R1", "R2"], "R1", content="Deploys on Tuesdays and requires two approvals."),
    )

    changes = await reconciler.reconcile(entries)
    assert changes == []

    # Echoing the kept record's existing text unchanged is not an update and still applies as a verbatim keep.
    verbatim = _reconciler(store, _finding(["R1", "R2"], "R1", content="Deploys on Tuesdays."))
    verbatim_changes = await verbatim.reconcile(entries)
    assert len(verbatim_changes) == 1
    assert verbatim_changes[0].delete == ["id-2"]
    assert verbatim_changes[0].content is None


@pytest.mark.asyncio
async def test_apply_validates_staleness_via_list_fallback_when_get_is_absent():
    store = _DeleteOnlyStore(
        {
            "id-1": "Deploys on Tuesdays.",
            "id-2": "Team deploys Tuesdays.",
            "id-3": "Reviews need two approvals.",
            "id-4": "Two approvals required for reviews.",
        }
    )
    reconciler = _reconciler(
        store,
        _finding(["R1", "R2"], "R1"),
        _finding(["R3", "R4"], "R3"),
    )
    changes = await reconciler.reconcile(await store.list())
    assert len(changes) == 2

    # Mutating a reviewed record skips that change via list() fallback.
    store._entries["id-2"] = "Team deploys Thursdays."
    store.list_calls = 0
    applied = await reconciler.apply(changes)

    assert store.list_calls == 1
    assert [change.keep for change in applied] == ["id-3"]
    assert set(store._entries) == {"id-1", "id-2", "id-3"}

    # Empty apply does not call list().
    store.list_calls = 0
    assert await reconciler.apply([]) == []
    assert store.list_calls == 0


@pytest.mark.asyncio
async def test_apply_list_fallback_tracks_in_batch_updates_and_missing_keep():
    store = _NoGetUpdatableStore(
        {
            "id-1": "Deploys on Tuesdays.",
            "id-2": "Team deploys Tuesdays.",
            "id-3": "Deploys happen Tuesday mornings.",
        }
    )
    reconciler = MemoryReconciler(store)
    first = MemoryChange(
        kind="duplicate",
        delete=["id-2"],
        keep="id-1",
        reason="merge",
        reviewed={"id-1": "Deploys on Tuesdays.", "id-2": "Team deploys Tuesdays."},
        content="Deploys happen every Tuesday.",
    )
    second = MemoryChange(
        kind="duplicate",
        delete=["id-3"],
        keep="id-1",
        reason="stale merge against pre-update id-1",
        reviewed={"id-1": "Deploys on Tuesdays.", "id-3": "Deploys happen Tuesday mornings."},
    )

    store.list_calls = 0
    applied = await reconciler.apply([first, second])

    assert store.list_calls == 1
    assert applied == [first]
    assert store._entries == {
        "id-1": "Deploys happen every Tuesday.",
        "id-3": "Deploys happen Tuesday mornings.",
    }

    # Deleting the kept record before apply prevents deleting the other record.
    del store._entries["id-1"]
    missing_keep = MemoryChange(
        kind="duplicate",
        delete=["id-3"],
        keep="id-1",
        reason="duplicate",
        reviewed={"id-1": "Deploys happen every Tuesday.", "id-3": "Deploys happen Tuesday mornings."},
    )
    assert await reconciler.apply([missing_keep]) == []
    assert "id-3" in store._entries


@pytest.mark.asyncio
async def test_gate_partitions_approved_uncertain_and_rejected(file_store):
    decision_model = _StubDecisionModel(True, False, Uncertain("cannot verify"))
    reconciler = _reconciler(
        file_store,
        _finding(["R1", "R2"], "R2", kind="duplicate", content="Deploys happen every Tuesday."),
        _finding(["R2", "R3"], "R3", kind="conflict"),
        _finding(["R1", "R3"], "R3", kind="conflict"),
    )

    changes = await reconciler.reconcile(await file_store.list())
    gated = await reconciler.gate(
        changes,
        decision_model,
        question="Confirm this cleanup?",
        uncertainty={"min_confidence": 0.9},
    )

    assert gated == MemoryGateResult(approved=[changes[0]], uncertain=[changes[2]], rejected=[changes[1]])
    assert len(decision_model.states) == 3
    assert "updated content for b.md" in str(decision_model.states[0])
    assert decision_model.questions[0]["apply"]["question"] == "Confirm this cleanup?"
    assert decision_model.questions[0]["apply"]["uncertainty"] == {"min_confidence": 0.9}

    # Empty changes returns empty buckets without invoking the decision model.
    assert await reconciler.gate([], decision_model) == MemoryGateResult(approved=[], uncertain=[], rejected=[])


@pytest.mark.asyncio
async def test_gate_accepts_plain_model_and_rejects_invalid_decision_model(file_store):
    reconciler = _reconciler(file_store, _finding(["R1", "R2"], "R2"))
    changes = await reconciler.reconcile(await file_store.list())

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
    changes = await reconciler.reconcile(await file_store.list())

    gated = await reconciler.gate(changes, decision_model)
    assert gated == MemoryGateResult(approved=[changes[0]], uncertain=[changes[1]], rejected=[])


@pytest.mark.asyncio
async def test_apply_writes_merged_content_before_deleting(file_store):
    merged = "Deploys happen on Tuesdays and require two approvals."
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2", content=merged)).reconcile(
        await file_store.list()
    )

    applied = await MemoryReconciler(file_store).apply(changes)

    assert applied == changes
    assert [entry.id for entry in await file_store.list()] == ["b.md", "c.md"]
    updated = await file_store.get("b.md")
    assert updated is not None
    assert updated.content == merged


@pytest.mark.asyncio
async def test_apply_deletes_and_returns_applied(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(await file_store.list())

    applied = await MemoryReconciler(file_store).apply(changes)

    assert applied == changes
    assert [entry.id for entry in await file_store.list()] == ["b.md", "c.md"]


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_records_changed(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(await file_store.list())
    await file_store.update("a.md", "Deploys moved to Thursdays.")

    assert await MemoryReconciler(file_store).apply(changes) == []
    entry = await file_store.get("a.md")
    assert entry is not None
    assert entry.content == "Deploys moved to Thursdays."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_delete_target_was_already_deleted(file_store):
    # A merge that folds a.md into b.md must not run if a.md was intentionally deleted after review.
    merged = "Deploys happen on Tuesdays and notify #ops."
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2", content=merged)).reconcile(
        await file_store.list()
    )
    await file_store.delete("a.md")

    assert await MemoryReconciler(file_store).apply(changes) == []
    kept = await file_store.get("b.md")
    assert kept is not None
    assert kept.content == "The team deploys every Tuesday."


@pytest.mark.asyncio
async def test_apply_skips_a_change_whose_kept_record_is_gone(file_store):
    changes = await _reconciler(file_store, _finding(["R1", "R2"], "R2")).reconcile(await file_store.list())
    await file_store.delete("b.md")

    assert await MemoryReconciler(file_store).apply(changes) == []
    assert await file_store.get("a.md") is not None


@pytest.mark.asyncio
async def test_apply_skips_a_change_with_incomplete_reviewed_snapshot(file_store):
    incomplete = MemoryChange(
        "duplicate",
        ["b.md"],
        "a.md",
        "missing b.md in reviewed",
        {"a.md": "Deploys happen on Tuesdays."},
    )

    assert await MemoryReconciler(file_store).apply([incomplete]) == []
    assert [entry.id for entry in await file_store.list()] == ["a.md", "b.md", "c.md"]


@pytest.mark.asyncio
async def test_apply_skips_a_change_that_deletes_a_record_another_change_keeps(file_store):
    duplicate = MemoryChange(
        "duplicate",
        ["b.md"],
        "a.md",
        "",
        {"a.md": "Deploys happen on Tuesdays.", "b.md": "The team deploys every Tuesday."},
    )
    conflict = MemoryChange(
        "conflict",
        ["a.md"],
        "c.md",
        "",
        {"a.md": "Deploys happen on Tuesdays.", "c.md": "Reviews need two approvals."},
    )

    assert await MemoryReconciler(file_store).apply([duplicate, conflict]) == [duplicate]
    assert [entry.id for entry in await file_store.list()] == ["a.md", "c.md"]
