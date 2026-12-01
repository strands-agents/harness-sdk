Defined in: [src/models/streaming.ts:477](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L477)

Citations content delta within a content block. Represents a citations content block from the model.

## Properties

### type

```ts
type: "citationsDelta";
```

Defined in: [src/models/streaming.ts:481](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L481)

Discriminator for citations content delta.

---

### citations

```ts
citations: Citation[];
```

Defined in: [src/models/streaming.ts:486](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L486)

Array of citations linking generated content to source locations.

---

### content

```ts
content: CitationGeneratedContent[];
```

Defined in: [src/models/streaming.ts:491](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L491)

The generated content associated with these citations.