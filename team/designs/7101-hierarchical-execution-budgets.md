# Hierarchical multi-agent execution budgets

**Date**: 2026-12-13

AI-assisted draft for human review. Related upstream issue: #7101.

## Problem

Concurrent agent branches can each comply with their own limits while exceeding an aggregate workflow budget. Applications need a shared accounting boundary across nested agents without changing default invocation behavior.

### Current State

Individual invocation limits and usage metrics are available. A parent Graph or Swarm can coordinate agents, but applications needing shared reservations must coordinate model calls, cancellation and usage accounting themselves. This proposal extends existing limits (see #2124), rather than introducing competing per-agent settings.

## Proposal

### Recommended: Invocation-scoped budget ledger

Propagate an optional budget handle via the existing invocation context. All descendants share a root ledger; child allocations are ceilings, not independently minted resources. Start with token accounting and invocation count. Under a short in-process lock, check and reserve estimated input and maximum output before dispatch, including retry attempts. Reconcile each unique reservation once using provider-reported usage; release only resources known not to have been consumed. If usage is missing or actual consumption exceeds the estimate, retain conservative accounting and deny further reservations where necessary.

Use a monotonic deadline for duration. Cost estimates are optional and cannot promise an exact currency ceiling unless pricing and provider behavior are known. Keep distributed storage and currency accounting outside the initial core implementation. Expose structured exhaustion through existing stop semantics and metrics.

**Pros:** Consistent across concurrent descendants; opt-in; no external dependency.

**Cons:** Conservative reservations may reduce concurrency; model usage and estimates can vary.

### Alternative: Hook-based external accounting

An application can use a centralized hook and external counter. This is flexible and useful for cross-process limits, but must reproduce reservation lifecycle and context propagation. It remains an extension option.

## Developer Experience

Illustrative API:

```python
budget = ExecutionBudget(max_total_tokens=100_000)
result = await graph.invoke_async(task, budget=budget)
```

When a reservation is denied, do not dispatch the model call. Return the existing limit-stop behavior with an explicit budget reason. No change for callers without a budget.

## Additional Details

<details>
<summary>Implementation milestones and acceptance tests</summary>

1. Ledger types and unit tests for nonnegative values, duplicate settlement, concurrent reservations, and overrun accounting.
2. Propagate handle through invocation context and nested Graph/Swarm/subagent calls.
3. Integrate at a common model dispatch boundary, including retries and cancellation.
4. Add metrics for reservation, consumption and denial; avoid high-cardinality labels.
5. Test parallel contention, failed dispatch, unknown usage, cancellation and default compatibility.

A provider hard limit is distinct from estimated budget enforcement. Pricing support requires an application estimator and explicit uncertainty semantics.

</details>
