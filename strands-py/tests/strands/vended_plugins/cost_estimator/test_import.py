"""Tests for importing the cost estimator when its optional dependency cannot be used."""

import importlib
import sys
import types

import pytest


@pytest.mark.parametrize(
    ("genai_prices", "exp_reason"),
    [
        (None, "requires the genai-prices package. Install with: pip install 'strands-agents[cost-estimator]'"),
        (
            types.ModuleType("genai_prices"),
            "supports genai-prices>=0.2.4,<0.3; the installed version is not compatible",
        ),
    ],
    ids=["package-missing", "package-incompatible"],
)
def test_import_error_says_what_to_change(genai_prices, exp_reason, monkeypatch):
    for module in ("strands.vended_plugins.cost_estimator", "strands.vended_plugins.cost_estimator.plugin"):
        monkeypatch.delitem(sys.modules, module, raising=False)
    monkeypatch.setitem(sys.modules, "genai_prices", genai_prices)

    with pytest.raises(ImportError) as error:
        importlib.import_module("strands.vended_plugins.cost_estimator")

    assert str(error.value) == f"strands.vended_plugins.cost_estimator {exp_reason}"
