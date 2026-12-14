Retry strategy for model invocations.

Retry strategies implement the HookProvider protocol and register callbacks for AfterModelCallEvent to determine when and how to retry failed model calls.

## ModelRetryStrategy

```python
class ModelRetryStrategy(HookProvider)
```

Defined in: [src/strands/retry/model\_retry\_strategy.py:39](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py#L39)

Default retry strategy for model throttling and network failures.

Retries model calls on retryable exceptions (`ModelThrottledException` and `ModelNetworkException` by default), waiting between attempts for the delay computed by `backoff`. Without `backoff`, delay doubles after each attempt: initial\_delay, initial\_delay*2, initial\_delay*4, etc., capped at max\_delay. State resets after successful calls.

With defaults (initial\_delay=4, max\_delay=240, max\_attempts=6), delays are: 4s → 8s → 16s → 32s → 64s (5 retries before giving up on the 6th attempt).

The attempt budget counts only failures this strategy retries; retries requested by other hooks do not consume it.

An instance holds per-invocation retry state, so it should back a single agent at a time. Sharing one instance across agents that run concurrently is unsupported; create one instance per agent.

Extension points:

-   Override `is_retryable` to expand or narrow the set of retryable exceptions.
-   Pass a `BackoffStrategy` to change the delay between retries.
-   Override `compute_retry_decision` for full control over whether and how long to wait.

**Arguments**:

-   `max_attempts` - Total model attempts before re-raising the exception.
-   `initial_delay` - Base delay in seconds for the default exponential backoff.
-   `max_delay` - Upper bound in seconds for the default exponential backoff.
-   `backoff` - Strategy that computes the delay between retries.

#### \_\_init\_\_

```python
def __init__(*,
             max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
             initial_delay: float | None = None,
             max_delay: float | None = None,
             backoff: BackoffStrategy | None = None)
```

Defined in: [src/strands/retry/model\_retry\_strategy.py:69](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py#L69)

Initialize the retry strategy.

**Arguments**:

-   `max_attempts` - Total model attempts before re-raising the exception. Defaults to 6.
-   `initial_delay` - Base delay in seconds for the default exponential backoff; used for the first retry, then doubles. Defaults to 4.
-   `max_delay` - Upper bound in seconds for the default exponential backoff. Defaults to 240.
-   `backoff` - Strategy that computes the delay between retries. Defaults to a jitter-free `ExponentialBackoff` built from `initial_delay` and `max_delay`. Note that the built-in backoffs default to `jitter="full"` when constructed directly; pass `jitter="none"` to keep the deterministic default schedule.

**Raises**:

-   `ValueError` - If `backoff` is combined with `initial_delay` or `max_delay`.

#### is\_retryable

```python
def is_retryable(exception: Exception) -> bool
```

Defined in: [src/strands/retry/model\_retry\_strategy.py:111](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py#L111)

Whether the exception should be retried.

**Arguments**:

-   `exception` - The exception raised by the model call.

**Returns**:

True if the exception should trigger a retry, False otherwise.

#### compute\_retry\_decision

```python
async def compute_retry_decision(event: AfterModelCallEvent) -> RetryDecision
```

Defined in: [src/strands/retry/model\_retry\_strategy.py:122](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py#L122)

Decide whether to retry the failed model call, and how long to wait first.

Called only for failed model calls that no other hook has already marked for retry.

Each call for a retryable exception consumes one attempt from the `max_attempts` budget. An override that returns its own `RetryDecision` without calling `super()` neither consumes nor is bounded by that budget, so it must enforce its own limit.

**Arguments**:

-   `event` - The AfterModelCallEvent for the failed model call.

**Returns**:

`RetryDecision(retry=False)` to let the exception propagate, or `RetryDecision(retry=True, wait=...)` to retry after sleeping for `wait` seconds.

#### register\_hooks

```python
def register_hooks(registry: HookRegistry, **kwargs: Any) -> None
```

Defined in: [src/strands/retry/model\_retry\_strategy.py:172](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py#L172)

Register callbacks for AfterModelCallEvent and AfterInvocationEvent.

**Arguments**:

-   `registry` - The hook registry to register callbacks with.
-   `**kwargs` - Additional keyword arguments for future extensibility.