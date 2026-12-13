# Evaluation-gated iterative agent configuration optimization

**Date**: 2026-12-13

AI-assisted draft for human review. Related upstream issue: #7100.

## Overview

Provide a small, opt-in configuration evaluation and promotion contract that complements existing optimization workflows. Repeated experiments improve a configuration only after independent evaluation and explicit approval; no production agent is mutated by the experiment.

## Problem

Teams evaluating changes to agent prompts and model routing need reproducible baselines, regression gates, configuration versions, and rollback. These requirements recur across enterprise applications but do not belong in the agent event loop itself.

### Current State

Strands exposes hooks, agent configuration and evaluation/optimization tooling. Applications can compose these with their own storage and deployment workflow. A shared, optional contract would help connect experimental results to versioned configuration proposals. This proposal does not assume an existing optimizer must be replaced.

## Proposal

### Recommended: Explicit offline configuration proposal lifecycle

Introduce an extension outside the core event loop, initially Python-only. An immutable configuration artifact includes a schema version, parent artifact ID, prompt and allowlisted model-routing settings. The application owns the agent factory, candidate generation and evaluator. Evaluation runs against isolated fixtures with no production credentials or side-effectful tools.

A deterministic gate compares a candidate with a frozen baseline on a held-out dataset. Require minimum quality and maximum regression thresholds, finite iteration and evaluation budgets, and an explicit approval bound to the candidate digest and baseline version. Promotion creates a new version via compare-and-set; stale approvals cannot overwrite a newer baseline. Rollback selects a previously approved artifact. The runtime never edits executable source code, tool permissions or safety settings.

**Pros:** Small core impact; reproducible experiments; auditable configuration changes.

**Cons:** Application-owned evaluators and deployment adapters are required; evaluation quality depends on fixture quality.

### Alternative: Application-only optimizer

Keep all promotion logic in an external service. This avoids a new SDK API but duplicates versioning and gate semantics across integrations. Existing optimizers can remain candidate producers in either option.

## Developer Experience

Illustrative API only:

```python
report = await evaluate_candidate(
    baseline=baseline,
    candidate=candidate,
    evaluator=offline_evaluator,
    policy=policy,
)
# A separate human approval step is mandatory.
# The application deploys only the approved artifact.
```

## Additional Details

<details>
<summary>Implementation milestones and acceptance tests</summary>

1. Immutable artifact schema and validation; reject unknown or permission-changing fields.
2. Evaluator protocol and deterministic gate; reject non-finite scores and missing metrics.
3. Bounded offline iteration; enforce budget before evaluation, cancel cleanly, preserve baseline on failure.
4. Approval and version store interfaces; test stale approval, changed digest, concurrent promotion and rollback.
5. Offline mock integration example; demonstrate no production side effects.

Do not enable by default. No autonomous production promotion, self-editing source, or permission escalation. Public API names are illustrative and require maintainer review.

</details>
