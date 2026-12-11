Defined in: [src/models/streaming.ts:494](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L494)

Citations content delta within a content block. Represents a citations content block from the model.

## Properties

### type

```ts
type: "citationsDelta";
```

Defined in: [src/models/streaming.ts:498](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L498)

Discriminator for citations content delta.

---

### citations

```ts
citations: Citation[];
```

Defined in: [src/models/streaming.ts:503](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L503)

Array of citations linking generated content to source locations.

---

### content

```ts
content: CitationGeneratedContent[];
```

Defined in: [src/models/streaming.ts:508](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L508)

The generated content associated with these citations.