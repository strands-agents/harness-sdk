Defined in: [src/models/summarize.ts:34](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/summarize.ts#L34)

Result of a [Model.summarize](/docs/api/typescript/Model/index.md#summarize) call.

## Properties

### content

```ts
content: ContentBlock[];
```

Defined in: [src/models/summarize.ts:39](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/summarize.ts#L39)

The summary as `summaryBlock`s, empty when the model wrote none. Every built-in implementation returns at most one block; a caller that places one summary uses the first.

---

### usage?

```ts
usage?: Usage;
```

Defined in: [src/models/summarize.ts:45](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/summarize.ts#L45)

Token usage of the calls made for the summary, `undefined` when an implementation reports none. The base implementation always reports usage, with zero counts when the provider sent none.