Defined in: [src/retry/backoff-strategy.ts:177](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L177)

Exponential backoff: delay grows as `baseMs * multiplier^(attempt-1)`, capped at `maxMs`, then jittered.

## Implements

-   [`BackoffStrategy`](/docs/api/typescript/BackoffStrategy/index.md)

## Constructors

### Constructor

```ts
new ExponentialBackoff(opts?): ExponentialBackoff;
```

Defined in: [src/retry/backoff-strategy.ts:188](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L188)

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `opts?` | [`ExponentialBackoffOptions`](/docs/api/typescript/ExponentialBackoffOptions/index.md) | Delay configuration. |

#### Returns

`ExponentialBackoff`

#### Throws

Error when `jitter` is not a supported mode, `baseMs` or `multiplier` is negative or not finite, or `maxMs` is negative or NaN.

## Methods

### nextDelay()

```ts
nextDelay(ctx): number;
```

Defined in: [src/retry/backoff-strategy.ts:204](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L204)

Returns the delay in milliseconds before the next attempt.

Must be a non-negative finite number. Implementations should treat `ctx.attempt < 1` as a programmer error.

#### Parameters

| Parameter | Type |
| --- | --- |
| `ctx` | [`BackoffContext`](/docs/api/typescript/BackoffContext/index.md) |

#### Returns

`number`

#### Implementation of

[`BackoffStrategy`](/docs/api/typescript/BackoffStrategy/index.md).[`nextDelay`](/docs/api/typescript/BackoffStrategy/index.md#nextdelay)