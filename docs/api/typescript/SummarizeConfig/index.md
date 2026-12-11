Defined in: [src/context-manager/strategies/offload/summarize.ts:55](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/summarize.ts#L55)

Configuration for the summarize strategy.

## Properties

### model?

```ts
model?: Model;
```

Defined in: [src/context-manager/strategies/offload/summarize.ts:57](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/summarize.ts#L57)

Model used for summarization. Resolution order: `this model > agent.model`.

---

### systemPrompt?

```ts
systemPrompt?: string;
```

Defined in: [src/context-manager/strategies/offload/summarize.ts:60](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/summarize.ts#L60)

Summarization instructions closing each summary request, replacing the default ones.