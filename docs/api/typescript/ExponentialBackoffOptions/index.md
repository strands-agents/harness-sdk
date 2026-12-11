Defined in: [src/retry/backoff-strategy.ts:159](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L159)

Options for [ExponentialBackoff](/docs/api/typescript/ExponentialBackoff/index.md).

## Properties

### baseMs?

```ts
baseMs?: number;
```

Defined in: [src/retry/backoff-strategy.ts:161](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L161)

Base delay in ms. Delay grows as `baseMs * multiplier^(attempt-1)`. Default 1000.

---

### maxMs?

```ts
maxMs?: number;
```

Defined in: [src/retry/backoff-strategy.ts:166](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L166)

Upper bound applied before jitter; `Infinity` disables the cap. Default 30\_000. A single wait of a retry strategy is still limited to the largest timer delay (2^31 - 1 ms, about 24.8 days).

---

### multiplier?

```ts
multiplier?: number;
```

Defined in: [src/retry/backoff-strategy.ts:168](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L168)

Growth factor per attempt. Default 2.

---

### jitter?

```ts
jitter?: JitterKind;
```

Defined in: [src/retry/backoff-strategy.ts:170](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L170)

Jitter mode. Default ‘full’.