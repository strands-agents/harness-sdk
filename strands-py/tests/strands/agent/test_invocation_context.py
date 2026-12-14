"""Tests for the InvocationContext handle."""

import sys
import threading
import time

import pytest

from strands import InvocationContext, ModelUsage
from strands.agent import invocation_context as invocation_context_module
from strands.agent.invocation_context import (
    _create_auxiliary_invocation_context,
    _create_invocation_context,
    _invocation_context_kwargs,
    _reached_limit,
)


def test_rejects_direct_construction():
    with pytest.raises(TypeError, match="created by the SDK"):
        InvocationContext()


@pytest.fixture
def frequent_thread_switches():
    switch_interval = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    yield
    sys.setswitchinterval(switch_interval)


@pytest.mark.usefixtures("frequent_thread_switches")
def test_records_every_update_made_from_concurrent_threads():
    request = _create_invocation_context()
    nested = _create_invocation_context({"turns": 100_000}, request)
    usage = {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2, "cacheReadInputTokens": 1}

    def record() -> None:
        for _call_number in range(20_000):
            nested._record_usage(usage)
            nested._take_turn()

    threads = [threading.Thread(target=record) for _thread_number in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert request.usage == {
        "turns_taken": 80_000,
        "inputTokens": 80_000,
        "outputTokens": 80_000,
        "totalTokens": 160_000,
        "cacheReadInputTokens": 80_000,
    }


def _summed(usages):
    keys = ("inputTokens", "outputTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens")
    return {key: sum(usage.get(key, 0) for usage in usages) for key in keys}


def test_usage_by_model_keeps_one_record_per_provider_name_and_model_id():
    request = _create_invocation_context()
    call = {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4}

    request._record_usage(call, "bedrock", "model-a")
    request._record_usage({**call, "cacheReadInputTokens": 2}, "bedrock", "model-a")
    request._record_usage(call, "openai", "model-a")
    request._record_usage(call, "bedrock", "model-b")

    assert request.usage_by_model == [
        ModelUsage(
            provider_name="bedrock",
            model_id="model-a",
            usage={"inputTokens": 6, "outputTokens": 2, "totalTokens": 8, "cacheReadInputTokens": 2},
        ),
        ModelUsage(provider_name="openai", model_id="model-a", usage=call),
        ModelUsage(provider_name="bedrock", model_id="model-b", usage=call),
    ]


def test_usage_by_model_keeps_usage_of_an_unknown_model_apart():
    request = _create_invocation_context()
    call = {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4}

    request._record_usage(call)
    request._record_usage(call, "bedrock")
    request._record_usage(call, "bedrock", "model-a")

    assert request.usage_by_model == [
        ModelUsage(provider_name=None, model_id=None, usage=call),
        ModelUsage(provider_name="bedrock", model_id=None, usage=call),
        ModelUsage(provider_name="bedrock", model_id="model-a", usage=call),
    ]


def test_usage_by_model_adds_up_to_usage_in_the_context_and_every_parent():
    request = _create_invocation_context()
    nested = _create_invocation_context({"turns": 5}, request)
    auxiliary = _create_auxiliary_invocation_context(nested)

    request._record_usage({"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}, "bedrock", "model-a")
    nested._record_usage({"inputTokens": 10, "outputTokens": 1, "totalTokens": 11}, "bedrock", "model-a")
    nested._record_usage(
        {
            "inputTokens": 5,
            "outputTokens": 5,
            "totalTokens": 20,
            "cacheWriteInputTokens": 10,
            "cacheWriteInputTokensByTtl": {"1h": 6, "5m": 4},
        }
    )
    nested._record_usage(
        {
            "inputTokens": 1,
            "outputTokens": 1,
            "totalTokens": 5,
            "cacheWriteInputTokens": 3,
            "cacheWriteInputTokensByTtl": {"5m": 3},
        }
    )
    auxiliary._record_usage({"inputTokens": 100, "outputTokens": 1, "totalTokens": 101}, "openai", "model-b")

    assert [len(context.usage_by_model) for context in (request, nested, auxiliary)] == [3, 3, 1]
    for context in (request, nested, auxiliary):
        tru_usage = _summed([record.usage for record in context.usage_by_model])
        exp_usage = _summed([context.usage])
        assert tru_usage == exp_usage
    for context in (request, nested):
        assert context.usage["cacheWriteInputTokensByTtl"] == {"1h": 6, "5m": 7}
        [unknown_model] = [record for record in context.usage_by_model if record.model_id is None]
        assert unknown_model.usage["cacheWriteInputTokensByTtl"] == {"1h": 6, "5m": 7}


def test_usage_by_model_returns_a_copy():
    request = _create_invocation_context()
    call = {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4, "cacheWriteInputTokensByTtl": {"5m": 2}}
    request._record_usage(call, "bedrock", "model-a")

    snapshot = request.usage_by_model
    snapshot[0].usage["inputTokens"] = 99
    snapshot[0].usage["cacheWriteInputTokensByTtl"]["5m"] = 99
    snapshot.clear()
    request._record_usage(call, "bedrock", "model-a")

    assert request.usage_by_model == [
        ModelUsage(
            provider_name="bedrock",
            model_id="model-a",
            usage={"inputTokens": 6, "outputTokens": 2, "totalTokens": 8, "cacheWriteInputTokensByTtl": {"5m": 4}},
        )
    ]
    with pytest.raises(AttributeError):
        request.usage_by_model[0].model_id = "model-b"


def test_model_usage_records_that_are_equal_hash_equal():
    usage = {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4}

    tru_records = {
        ModelUsage(provider_name="bedrock", model_id="model-a", usage=usage),
        ModelUsage(provider_name="bedrock", model_id="model-a", usage=dict(usage)),
        ModelUsage(provider_name="bedrock", model_id="model-a", usage={**usage, "inputTokens": 4}),
    }

    assert len(tru_records) == 2


@pytest.mark.usefixtures("frequent_thread_switches")
def test_usage_by_model_records_every_update_made_from_concurrent_threads():
    request = _create_invocation_context()
    nested = _create_invocation_context({"turns": 5}, request)
    usage = {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}
    reads = []

    def record(thread_number: int) -> None:
        for _call_number in range(5_000):
            nested._record_usage(usage, "bedrock", f"model-{thread_number % 2}")
            reads.append(len(request.usage_by_model))

    threads = [threading.Thread(target=record, args=(thread_number,)) for thread_number in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    exp_usage = {"inputTokens": 10_000, "outputTokens": 10_000, "totalTokens": 20_000}
    assert request.usage_by_model == [
        ModelUsage(provider_name="bedrock", model_id="model-0", usage=exp_usage),
        ModelUsage(provider_name="bedrock", model_id="model-1", usage=exp_usage),
    ]
    assert set(reads) <= {1, 2}


def test_lets_concurrent_threads_take_no_more_turns_than_the_limit(monkeypatch):
    check_limits = invocation_context_module._reached_limit

    def check_limits_then_yield_to_other_threads(invocation_context):
        limit_stop_reason = check_limits(invocation_context)
        time.sleep(0.0001)
        return limit_stop_reason

    monkeypatch.setattr(invocation_context_module, "_reached_limit", check_limits_then_yield_to_other_threads)
    request = _create_invocation_context({"turns": 200})
    turns_taken_per_thread = [0] * 4

    def take_turns(thread_number: int) -> None:
        for _attempt in range(200):
            if request._take_turn() is None:
                turns_taken_per_thread[thread_number] += 1

    threads = [threading.Thread(target=take_turns, args=(thread_number,)) for thread_number in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert (sum(turns_taken_per_thread), request.usage["turns_taken"]) == (200, 200)


def test_counts_structured_output_failures_toward_limiting_parents_but_not_through_auxiliary_calls():
    request = _create_invocation_context({"structured_output_attempts": 2})
    nested = _create_invocation_context({"turns": 5}, request)
    auxiliary = _create_auxiliary_invocation_context(request)

    nested._record_structured_output_failure()
    auxiliary._record_structured_output_failure()

    assert request._structured_output_failures == 1
    assert _reached_limit(nested) is None
    nested._record_structured_output_failure()
    assert _reached_limit(nested) == "limit_structured_output_attempts"


def test_has_limit_sees_limits_of_limiting_parents_only():
    request = _create_invocation_context({"structured_output_attempts": 2})

    assert _create_invocation_context({"turns": 5}, request)._has_limit("structured_output_attempts")
    assert not _create_auxiliary_invocation_context(request)._has_limit("structured_output_attempts")
    assert not _create_invocation_context({"turns": 5})._has_limit("structured_output_attempts")


class _Overrides:
    def with_keyword_arguments(self, agent, **kwargs):
        pass

    def with_invocation_context(self, agent, invocation_context=None):
        pass

    def without_invocation_context(self, agent):
        pass


@pytest.mark.parametrize(
    ("method_name", "exp_kwargs_keys"),
    [
        ("with_keyword_arguments", ["invocation_context"]),
        ("with_invocation_context", ["invocation_context"]),
        ("without_invocation_context", []),
    ],
)
def test_passes_invocation_context_only_to_overrides_that_accept_it(method_name, exp_kwargs_keys):
    request = _create_invocation_context()

    tru_kwargs = _invocation_context_kwargs(getattr(_Overrides(), method_name), request)

    assert list(tru_kwargs) == exp_kwargs_keys
    assert all(value is request for value in tru_kwargs.values())
