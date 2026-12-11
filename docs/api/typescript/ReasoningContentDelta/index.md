Defined in: [src/models/streaming.ts:463](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L463)

Reasoning content delta within a content block. Represents incremental reasoning or thinking content.

## Properties

### type

```ts
type: "reasoningContentDelta";
```

Defined in: [src/models/streaming.ts:467](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L467)

Discriminator for reasoning delta.

---

### text?

```ts
text?: string;
```

Defined in: [src/models/streaming.ts:472](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L472)

Incremental reasoning text.

---

### signature?

```ts
signature?: string;
```

Defined in: [src/models/streaming.ts:477](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L477)

Incremental signature data.

---

### redactedContent?

```ts
redactedContent?: Uint8Array;
```

Defined in: [src/models/streaming.ts:482](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L482)

Incremental redacted content data.

---

### providerData?

```ts
providerData?: ReasoningProviderData;
```

Defined in: [src/models/streaming.ts:487](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L487)

Provider-native reasoning for the block, sent only to models that take it back.