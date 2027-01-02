"""Regression tests for #7660: per-call IDs must not multiply metric time series.

Scaled-down version of the issue's repro script: no model or cloud account
needed. By default ``event_loop_cycle_id`` and ``tool_use_id`` are exported as
metric attributes, so every call starts new time series; with
``STRANDS_OTEL_METRICS_INCLUDE_CALL_IDS=false`` the series count stays
constant no matter how often the agent runs.
"""

import uuid
from unittest import mock

import pytest
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader

from strands import Agent, tool
from strands.models import Model
from strands.telemetry import MetricsClient
from strands.telemetry import metrics_constants as constants


@pytest.fixture(autouse=True)
def moto_autouse(moto_env, moto_mock_aws):
    _ = moto_env
    _ = moto_mock_aws


@tool
def ping() -> str:
    """Reply with pong."""
    return "pong"


class FakeModel(Model):
    """Calls ping once, then answers "ok". No service is called."""

    def update_config(self, **kwargs):
        pass

    def get_config(self):
        return {}

    async def structured_output(self, *args, **kwargs):
        yield {}

    async def stream(self, messages, *args, **kwargs):
        done = any("toolResult" in block for block in messages[-1]["content"])
        start = {} if done else {"toolUse": {"name": "ping", "toolUseId": uuid.uuid4().hex}}
        delta = {"text": "ok"} if done else {"toolUse": {"input": "{}"}}
        yield {"messageStart": {"role": "assistant"}}
        yield {"contentBlockStart": {"start": start}}
        yield {"contentBlockDelta": {"delta": delta}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "end_turn" if done else "tool_use"}}


@pytest.fixture
def metric_reader(monkeypatch):
    """A real InMemoryMetricReader behind a fresh MetricsClient, per test."""
    monkeypatch.delenv("STRANDS_OTEL_METRICS_INCLUDE_CALL_IDS", raising=False)
    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader])
    MetricsClient._instance = None
    with mock.patch("strands.telemetry.metrics.metrics_api.get_meter_provider", return_value=provider):
        yield reader
    MetricsClient._instance = None


def _run_answers(count):
    for _ in range(count):
        Agent(model=FakeModel(), tools=[ping], callback_handler=None)("hi")


def _data_points(reader, name):
    for resource in reader.get_metrics_data().resource_metrics:
        for scope in resource.scope_metrics:
            for metric in scope.metrics:
                if metric.name == name:
                    return list(metric.data.data_points)
    return []


def _attribute_sets(reader, name):
    return {tuple(sorted(point.attributes.items())) for point in _data_points(reader, name)}


def test_default_exports_call_ids_as_metric_attributes(metric_reader):
    """Default (unchanged behavior): one time series per call, carrying the per-call IDs."""
    _run_answers(2)

    # Each answer runs more than one cycle (tool call, then final answer), so
    # every cycle starts its own series - that is the behavior #7660 reports.
    cycle_points = _data_points(metric_reader, constants.STRANDS_EVENT_LOOP_CYCLE_COUNT)
    assert len(cycle_points) >= 2
    cycle_ids = [point.attributes["event_loop_cycle_id"] for point in cycle_points]
    assert len(set(cycle_ids)) == len(cycle_ids)

    tool_points = _data_points(metric_reader, constants.STRANDS_TOOL_CALL_COUNT)
    assert tool_points
    for point in tool_points:
        assert "tool_use_id" in point.attributes


def test_knob_off_keeps_series_count_constant(metric_reader, monkeypatch):
    """The issue's expected behavior: series count no longer grows with calls."""
    monkeypatch.setenv("STRANDS_OTEL_METRICS_INCLUDE_CALL_IDS", "false")

    names = (
        constants.STRANDS_EVENT_LOOP_CYCLE_COUNT,
        constants.STRANDS_EVENT_LOOP_START_CYCLE,
        constants.STRANDS_EVENT_LOOP_END_CYCLE,
        constants.STRANDS_TOOL_CALL_COUNT,
    )

    _run_answers(2)
    before = {name: _attribute_sets(metric_reader, name) for name in names}

    _run_answers(3)
    after = {name: _attribute_sets(metric_reader, name) for name in names}

    assert after == before
    for name, sets in after.items():
        assert len(sets) == 1, f"{name} still fans out into multiple time series"
        for attrs in sets:
            keys = dict(attrs)
            assert "event_loop_cycle_id" not in keys
            assert "tool_use_id" not in keys
