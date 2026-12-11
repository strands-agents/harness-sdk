Defined in: [src/models/model.ts:450](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L450)

Options for counting tokens in a set of messages.

## Properties

### systemPrompt?

```ts
systemPrompt?: SystemPrompt;
```

Defined in: [src/models/model.ts:455](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L455)

System prompt to guide the model’s behavior. Can be a simple string or an array of content blocks for advanced caching.

---

### toolSpecs?

```ts
toolSpecs?: ToolSpec[];
```

Defined in: [src/models/model.ts:460](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L460)

Array of tool specifications to include in the count.