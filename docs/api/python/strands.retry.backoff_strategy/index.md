Backoff strategies for computing delay between retry attempts.

A `BackoffStrategy` is pure delay math: given a `BackoffContext`, it returns how long to wait before the next attempt. Policy concerns (whether to retry, max attempts, time budgets) live in the retry strategy, not here.

#### JitterKind

Supported jitter modes.

-   `none`: return the raw delay unchanged
-   `full`: uniform random in `[0, raw]`
-   `equal`: `raw/2 + uniform(0, raw/2)` (half fixed, half random)
-   `decorrelated`: `uniform(base_delay, last_delay * 3)`, capped at `max_delay`; falls back to `full` on the first retry when `last_delay` is unavailable

For jitter outside these modes, implement `BackoffStrategy` directly.

## BackoffContext

```python
@dataclass(frozen=True, kw_only=True)
class BackoffContext()
```

Defined in: [src/strands/retry/backoff\_strategy.py:29](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L29)

Context passed to a `BackoffStrategy` for each retry decision.

Treated as an additive-only contract: new optional fields may be added over time, but existing fields will not be removed or repurposed.

**Attributes**:

-   `attempt` - 1-based count of the failures the retry strategy has retried, including the one that just failed. Retries requested by other hooks do not advance it.
-   `elapsed` - Seconds elapsed since the first retryable failure in the current retry budget.
-   `last_delay` - Previously computed delay in seconds. None before the first retry.

## BackoffStrategy

```python
class BackoffStrategy(Protocol)
```

Defined in: [src/strands/retry/backoff\_strategy.py:47](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L47)

Computes the delay before the next retry attempt.

#### next\_delay

```python
def next_delay(context: BackoffContext) -> float
```

Defined in: [src/strands/retry/backoff\_strategy.py:50](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L50)

Return the delay in seconds before the next attempt.

Must be a non-negative finite number. Implementations should treat `context.attempt < 1` as a programmer error.

**Arguments**:

-   `context` - State for the current retry decision.

**Returns**:

Delay in seconds.

## ConstantBackoff

```python
class ConstantBackoff()
```

Defined in: [src/strands/retry/backoff\_strategy.py:100](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L100)

Constant backoff: returns the same delay for every retry.

#### \_\_init\_\_

```python
def __init__(*, delay: float = 1) -> None
```

Defined in: [src/strands/retry/backoff\_strategy.py:103](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L103)

Initialize the backoff.

**Arguments**:

-   `delay` - Delay in seconds returned for every retry. Defaults to 1.

**Raises**:

-   `ValueError` - If `delay` is negative or not finite.

#### next\_delay

```python
def next_delay(context: BackoffContext) -> float
```

Defined in: [src/strands/retry/backoff\_strategy.py:115](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L115)

Return the configured delay.

**Arguments**:

-   `context` - State for the current retry decision.

**Returns**:

Delay in seconds.

## LinearBackoff

```python
class LinearBackoff()
```

Defined in: [src/strands/retry/backoff\_strategy.py:128](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L128)

Linear backoff: delay grows as `base_delay * attempt`, capped at `max_delay`, then jittered.

#### \_\_init\_\_

```python
def __init__(*,
             base_delay: float = 1,
             max_delay: float = 30,
             jitter: JitterKind = "full") -> None
```

Defined in: [src/strands/retry/backoff\_strategy.py:131](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L131)

Initialize the backoff.

**Arguments**:

-   `base_delay` - Base delay in seconds. Defaults to 1.
-   `max_delay` - Upper bound in seconds applied before jitter; `math.inf` disables the cap. Defaults to 30.
-   `jitter` - Jitter mode. Defaults to `"full"`.

**Raises**:

-   `ValueError` - If `jitter` is not a supported mode, `base_delay` is negative or not finite, or `max_delay` is negative or NaN.

#### next\_delay

```python
def next_delay(context: BackoffContext) -> float
```

Defined in: [src/strands/retry/backoff\_strategy.py:151](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L151)

Return the linear delay for the attempt.

**Arguments**:

-   `context` - State for the current retry decision.

**Returns**:

Delay in seconds.

## ExponentialBackoff

```python
class ExponentialBackoff()
```

Defined in: [src/strands/retry/backoff\_strategy.py:165](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L165)

Exponential backoff: delay grows as `base_delay * multiplier^(attempt-1)`, capped at `max_delay`.

The capped delay is then jittered.

#### \_\_init\_\_

```python
def __init__(*,
             base_delay: float = 1,
             max_delay: float = 30,
             multiplier: float = 2,
             jitter: JitterKind = "full") -> None
```

Defined in: [src/strands/retry/backoff\_strategy.py:171](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L171)

Initialize the backoff.

**Arguments**:

-   `base_delay` - Base delay in seconds. Defaults to 1.
-   `max_delay` - Upper bound in seconds applied before jitter; `math.inf` disables the cap. Defaults to 30.
-   `multiplier` - Growth factor per attempt. Defaults to 2.
-   `jitter` - Jitter mode. Defaults to `"full"`.

**Raises**:

-   `ValueError` - If `jitter` is not a supported mode, `base_delay` or `multiplier` is negative or not finite, or `max_delay` is negative or NaN.

#### next\_delay

```python
def next_delay(context: BackoffContext) -> float
```

Defined in: [src/strands/retry/backoff\_strategy.py:201](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py#L201)

Return the exponential delay for the attempt.

**Arguments**:

-   `context` - State for the current retry decision.

**Returns**:

Delay in seconds.