Defined in: [src/models/streaming.ts:248](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L248)

Data for a metadata event.

## Properties

### type

```ts
type: "modelMetadataEvent";
```

Defined in: [src/models/streaming.ts:252](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L252)

Discriminator for metadata events.

---

### usage?

```ts
usage?: Usage;
```

Defined in: [src/models/streaming.ts:257](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L257)

Token usage information.

---

### metrics?

```ts
metrics?: Metrics;
```

Defined in: [src/models/streaming.ts:262](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L262)

Performance metrics.

---

### trace?

```ts
trace?: unknown;
```

Defined in: [src/models/streaming.ts:267](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L267)

Trace information for observability.