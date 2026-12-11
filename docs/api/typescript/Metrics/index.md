Defined in: [src/models/streaming.ts:557](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L557)

Performance metrics for a model invocation.

## Properties

### latencyMs

```ts
latencyMs: number;
```

Defined in: [src/models/streaming.ts:561](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L561)

Latency in milliseconds.

---

### timeToFirstByteMs?

```ts
timeToFirstByteMs?: number;
```

Defined in: [src/models/streaming.ts:567](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L567)

Time to first byte in milliseconds. Latency from sending the model request to receiving the first content chunk.