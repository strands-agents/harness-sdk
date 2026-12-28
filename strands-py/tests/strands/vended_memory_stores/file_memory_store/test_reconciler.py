import pytest
import pytest_asyncio

from strands.storage import InMemoryStorage
from strands.vended_memory_stores.file_memory_store import MemoryChange, MemoryReconciler
from tests.fixtures.mocked_model_provider import MockedModelProvider


def _review(*findings):
    return {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "t1", "name": "_Review", "input": {"findings": list(findings)}}}],
    }


def _finding(records, keep, kind="duplicate", confident=True):
    return {"kind": kind, "records": records, "keep": keep, "reason": "same fact", "confident": confident}


@pytest_asyncio.fixture
async def storage():
    storage = InMemoryStorage()
    await storage.write("team/a", b"Deploys happen on Tuesdays.")
    await storage.write("team/b", b"The team deploys every Tuesday.")
    await storage.write("team/c", b"Reviews need two approvals.")
    return storage


def _reconciler(storage, *findings):
    return MemoryReconciler(storage, model=MockedModelProvider([_review(*findings)]))


@pytest.mark.asyncio
async def test_reconcile_maps_labels_to_keys_and_deletes_nothing(storage):
    changes = await _reconciler(storage, _finding(["R1", "R2"], "R2")).reconcile("team/")

    assert [(change.kind, change.delete, change.keep) for change in changes] == [("duplicate", ["team/a"], "team/b")]
    assert changes[0].reviewed == {
        "team/a": b"Deploys happen on Tuesdays.",
        "team/b": b"The team deploys every Tuesday.",
    }
    assert await storage.list("team/") == ["team/a", "team/b", "team/c"]


@pytest.mark.asyncio
async def test_reconcile_drops_findings_with_unknown_labels(storage):
    changes = await _reconciler(storage, _finding(["R1", "R9"], "R1"), _finding(["R3"], "R3")).reconcile("team/")

    assert changes == []


@pytest.mark.asyncio
async def test_reconcile_skips_the_model_with_fewer_than_two_records():
    storage = InMemoryStorage()
    await storage.write("solo/a", b"Only one.")

    assert await MemoryReconciler(storage, model=MockedModelProvider([])).reconcile("solo/") == []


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
