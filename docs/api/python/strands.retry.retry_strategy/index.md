Shared retry primitives.

## RetryDecision

```python
@dataclass(frozen=True, kw_only=True)
class RetryDecision()
```

Defined in: [src/strands/retry/retry\_strategy.py:8](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/retry_strategy.py#L8)

Decision returned by a retry strategy’s `compute_retry_decision` method.

**Attributes**:

-   `retry` - Whether to retry the failed operation. When False, the error propagates to the caller.
-   `wait` - Seconds to wait before retrying. Required when `retry` is True; ignored otherwise.

#### \_\_post\_init\_\_

```python
def __post_init__() -> None
```

Defined in: [src/strands/retry/retry\_strategy.py:19](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/retry_strategy.py#L19)

Validate the delay for a retry decision.

**Raises**:

-   `ValueError` - If `retry` is True and `wait` is missing, negative, or not finite.