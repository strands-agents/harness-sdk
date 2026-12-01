Defined in: [src/models/model.ts:324](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L324)

Options for [Model.summarize](/docs/api/typescript/Model/index.md#summarize).

## Properties

### systemPrompt?

```ts
systemPrompt?: SystemPrompt;
```

Defined in: [src/models/model.ts:328](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L328)

The request’s system prompt.

---

### toolSpecs?

```ts
toolSpecs?: ToolSpec[];
```

Defined in: [src/models/model.ts:333](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L333)

The request’s tool specifications.

---

### instructions?

```ts
instructions?: string;
```

Defined in: [src/models/model.ts:339](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L339)

Summarization instructions replacing the default ones, which `undefined` or `''` keeps. The base implementation’s instruction not to act on the request or call tools is always sent.

---

### cancelSignal?

```ts
cancelSignal?: AbortSignal;
```

Defined in: [src/models/model.ts:344](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L344)

Signal that aborts the call.

---

### agentMetadata?

```ts
agentMetadata?: AgentMetadata;
```

Defined in: [src/models/model.ts:350](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L350)

Metadata of the invoking agent, as passed to `stream()`. A provider may consult it to derive a prompt-cache routing key, so a replay can share the agent’s cache.