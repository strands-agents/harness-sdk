Defined in: [src/models/streaming.ts:431](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L431)

Text delta within a content block. Represents incremental text content from the model.

## Properties

### type

```ts
type: "textDelta";
```

Defined in: [src/models/streaming.ts:435](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L435)

Discriminator for text delta.

---

### text

```ts
text: string;
```

Defined in: [src/models/streaming.ts:440](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L440)

Incremental text content.