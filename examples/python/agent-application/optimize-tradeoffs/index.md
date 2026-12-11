The router works, but choosing names such as fast and quality does not prove that the policy serves Riley well. Measure each candidate against the support contract and select the route that meets quality within the operating budget.

**In this lesson**

-   Scenario-based quality checks
-   Latency and cost budgets
-   Policy selection from measured results

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Evaluate candidate results against deterministic support requirements, record observed latency and estimated usage cost, and reject any route below the quality threshold. The SDK supplies results and metrics. A custom Strands Evals task can call the shared HTTP contract across all three language services.

```python
"""Lesson 25: evaluate quality, latency, and cost before choosing a model."""

from __future__ import annotations

import json
import os
from dataclasses import asdict
from time import perf_counter

from pydantic import BaseModel, Field

from agent_factory import build_agent, default_model_id
from agent_tools import get_order_status
from production_support import (
    CandidateEvaluation,
    EvaluationCriteria,
    ModelProfile,
    evaluate_candidate,
    meets_criteria,
    select_best_evaluation,
)
from workshop_support import lookup_order


class SupportAnswer(BaseModel):
    customer: str = Field(description="Customer name")
    order_id: str = Field(description="Normalized order id")
    status: str = Field(description="Current order status")
    next_action: str = Field(description="Exact next action from the order record")


profiles = {
    "fast": ModelProfile(
        name="fast",
        model_id=os.getenv("FAST_MODEL_ID", default_model_id("fast")),
        input_cost_per_million=float(os.getenv("FAST_INPUT_COST", "1")),
        output_cost_per_million=float(os.getenv("FAST_OUTPUT_COST", "5")),
    ),
    "quality": ModelProfile(
        name="quality",
        model_id=os.getenv("QUALITY_MODEL_ID", default_model_id("quality")),
        input_cost_per_million=float(os.getenv("QUALITY_INPUT_COST", "3")),
        output_cost_per_million=float(os.getenv("QUALITY_OUTPUT_COST", "15")),
    ),
}

criteria = EvaluationCriteria(
    min_quality_score=float(os.getenv("MIN_QUALITY_SCORE", "0.9")),
    max_latency_ms=float(os.getenv("MAX_LATENCY_MS", "2500")),
    max_cost_usd=float(os.getenv("MAX_COST_USD", "0.012")),
)

expected = lookup_order("ORD-123")

# These fixtures make the policy reproducible without a model call. Replace
# them with measurements from a representative evaluation set.
fixture_evaluations = [
    evaluate_candidate(
        profiles["fast"],
        answer={
            "order_id": "ORD-123",
            "status": "in transit",
            "next_action": "Contact support now.",
        },
        expected=expected,
        latency_ms=700,
        input_tokens=1_000,
        output_tokens=500,
    ),
    evaluate_candidate(
        profiles["quality"],
        answer=expected,
        expected=expected,
        latency_ms=1_800,
        input_tokens=1_000,
        output_tokens=500,
    ),
]


def print_evaluation(
    evaluation: CandidateEvaluation,
    *,
    label: str,
) -> None:
    payload = asdict(evaluation)
    payload["meets_criteria"] = meets_criteria(evaluation, criteria)
    print(f"{label}: {json.dumps(payload, sort_keys=True)}")


def run_live_evaluation(profile: ModelProfile) -> CandidateEvaluation:
    """Measure one live invocation against the same deterministic contract."""

    agent = build_agent(
        model_id=profile.model_id,
        instructions=(
            "Use the order-status tool. Copy the order id, status, and next action "
            "exactly from the tool result."
        ),
        tools=[get_order_status],
    )

    started = perf_counter()
    result = agent(
        "Return the support record for Riley and ORD-123.",
        structured_output_model=SupportAnswer,
    )
    latency_ms = (perf_counter() - started) * 1_000
    answer = result.structured_output
    if answer is None:
        raise RuntimeError("The live evaluation did not return structured output.")

    usage = result.metrics.get_summary()["accumulated_usage"]
    return evaluate_candidate(
        profile,
        answer=answer.model_dump(),
        expected=expected,
        latency_ms=latency_ms,
        input_tokens=int(usage.get("inputTokens", 0)),
        output_tokens=int(usage.get("outputTokens", 0)),
    )


for fixture in fixture_evaluations:
    print_evaluation(fixture, label="fixture")

selected = select_best_evaluation(fixture_evaluations, criteria)
print(f"selected profile: {selected.profile}")

if os.getenv("RUN_LIVE_EVALUATION") == "1":
    live = run_live_evaluation(profiles[selected.profile])
    print_evaluation(live, label="live")
```

## Run and verify

```bash
python 25_optimize_tradeoffs.py
```

Run the supplied candidate measurements and inspect why one route wins. Treat the result as a workshop measurement, not a production benchmark.

**Checkpoint:** The final routing policy selects only candidates that satisfy explicit quality, latency, and cost objectives.

**Take it further:** Replace the fixed fixture with a versioned evaluation set, run it against all three language services through the shared API, and persist the evidence used for the release decision.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/25_optimize_tradeoffs.py)
