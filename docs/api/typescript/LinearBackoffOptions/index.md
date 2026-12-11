Defined in: [src/retry/backoff-strategy.ts:111](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L111)

Options for [LinearBackoff](/docs/api/typescript/LinearBackoff/index.md).

## Properties

### baseMs?

```ts
baseMs?: number;
```

Defined in: [src/retry/backoff-strategy.ts:113](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L113)

Base delay in ms. Delay grows as `baseMs * attempt`. Default 1000.

---

### maxMs?

```ts
maxMs?: number;
```

Defined in: [src/retry/backoff-strategy.ts:118](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L118)

Upper bound applied before jitter; `Infinity` disables the cap. Default 30\_000. A single wait of a retry strategy is still limited to the largest timer delay (2^31 - 1 ms, about 24.8 days).

---

### jitter?

```ts
jitter?: JitterKind;
```

Defined in: [src/retry/backoff-strategy.ts:120](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts#L120)

Jitter mode. Default ‘full’.