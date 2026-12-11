Riley’s wording may vary from turn to turn, but order normalization, known status, and escalation rules must not. Draw a test boundary around the business behavior the support team is promising.

**In this lesson**

-   Probabilistic versus deterministic behavior
-   Offline contract tests
-   Stable fixtures and normalization

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Exercise the shared support functions without credentials, network access, or a model call. Verify friendly order IDs normalize correctly, ORD-123 resolves to the known fixture, and the stable checkpoint summary contains the promised status and delivery.

```python
"""Lesson 5: verify deterministic workshop behavior without model or network access."""

from workshop_support import checkpoint_summary, lookup_order, normalize_order_id


def main() -> None:
    assert normalize_order_id("ord 123") == "ORD-123"
    assert lookup_order("ORD-123")["status"] == "in transit"
    assert checkpoint_summary("ORD-123") == "ORD-123 is in transit and is expected Friday."
    print("All deterministic Build a Support Agent, End to End checks passed.")


if __name__ == "__main__":
    main()
```

## Run and verify

```bash
python 05_test_your_agent.py
```

Run the lesson and the language’s full test command with network access disabled. Change the fixture status temporarily and observe which assertion catches the contract change.

**Checkpoint:** The deterministic support contract passes without a model or network.

**Take it further:** Add tests for an unknown order and a blank support-case reason so the failure paths are as explicit as the happy path.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/05_test_your_agent.py)
