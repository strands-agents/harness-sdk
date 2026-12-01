Defined in: [src/models/streaming.ts:540](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L540)

Performance metrics for a model invocation.

## Properties

### latencyMs

```ts
latencyMs: number;
```

Defined in: [src/models/streaming.ts:544](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L544)

Latency in milliseconds.

---

### timeToFirstByteMs?

```ts
timeToFirstByteMs?: number;
```

Defined in: [src/models/streaming.ts:550](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L550)

Time to first byte in milliseconds. Latency from sending the model request to receiving the first content chunk.