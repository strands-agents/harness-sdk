# Durable tool execution reconciliation

**Date**: 2026-12-13

AI-assisted draft for human review. Related upstream issue: #7102.

## Problem

An external operation may succeed immediately before a process fails to persist its tool result. Recovery cannot safely infer the operation's outcome from a missing result, and blindly repeating a non-idempotent call can duplicate business actions.

### Current State

The provider-agnostic checkpointing design (#2510) records agent progress at model and tool boundaries. Checkpoints alone cannot resolve an external service's ambiguous outcome. Code-first durable workflow work (#3842) is related but does not remove the need for tool-specific reconciliation.

## Proposal

### Recommended: Optional tool recovery contract

Add an application-owned journal protocol with atomic create and conditional updates. Use a stable operation ID tied to the durable invocation and tool-call ID. Store execution intent before dispatch; store a completed result before allowing progress past the tool boundary. The journal must survive process failure and protect sensitive results according to application policy.

On recovery, load the existing record. A completed record returns the stored result. An unresolved intent requires an application-provided reconciler, which returns completed with result, definitely not executed, or uncertain. Only retry when the tool's explicit policy and reconciliation result permit it. Unknown outcomes suspend or fail explicitly for human resolution. For concurrent recovery, use journal version checks; external idempotency or fencing is still required for safe takeover.

No exactly-once claim is made for external effects. Preserve the existing checkpoint format or introduce a compatible versioned extension after maintainer review.

**Pros:** Explicit failure semantics; provider agnostic; avoids blind replay.

**Cons:** Requires durable storage and application-specific reconciliation; some systems cannot resolve unknown outcomes.

### Alternative: Per-tool idempotency only

Applications can handle recovery entirely inside tools using external idempotency keys. This is often sufficient, but does not standardize unknown outcome handling or recorded result reuse.

## Developer Experience

Illustrative configuration:

```python
recovery_policy = ToolRecoveryPolicy(
    journal=durable_journal,
    reconcile=application_reconciler,
)
```

Existing tools remain unchanged unless recovery is explicitly enabled. Unknown outcomes surface a structured recovery reason, never an automatic unsafe retry.

## Additional Details

<details>
<summary>Implementation milestones and acceptance tests</summary>

1. Define versioned record, conditional journal protocol, outcome types and recovery policy.
2. Integrate intent/result persistence with checkpoint recovery without adding provider dependencies.
3. Test crash before dispatch, crash after external success, result persistence failure, unknown outcome, duplicate recovery and stale ownership.
4. Test deterministic mock external idempotency, recovery without a reconciler, and backward compatibility.
5. Document limits of guarantees, retention and sensitive result storage.

The initial implementation is a contract and test adapter; production journal adapters belong in integrations.

</details>
