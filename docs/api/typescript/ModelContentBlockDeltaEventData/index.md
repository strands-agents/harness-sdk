Defined in: [src/models/streaming.ts:124](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L124)

Data for a content block delta event.

## Properties

### type

```ts
type: "modelContentBlockDeltaEvent";
```

Defined in: [src/models/streaming.ts:128](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L128)

Discriminator for content block delta events.

---

### delta

```ts
delta: ContentBlockDelta;
```

Defined in: [src/models/streaming.ts:133](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L133)

The incremental content update.