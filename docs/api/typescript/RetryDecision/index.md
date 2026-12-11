```ts
type RetryDecision =
  | {
  retry: false;
}
  | {
  retry: true;
  waitMs: number;
};
```

Defined in: [src/retry/retry-strategy.ts:26](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/retry-strategy.ts#L26)

Decision returned by a retry strategy’s per-event `compute*RetryDecision` method.

Discriminated union: `retry: true` carries the wait duration the framework will sleep for before re-invoking the failed operation. `retry: false` carries nothing — the error propagates to the caller. A `waitMs` above the largest timer delay (2^31 - 1 ms, about 24.8 days) is waited as that limit.

Shared across retry kinds (model retries today; tool retries and others later) so all strategies speak the same decision shape.