Defined in: [src/models/streaming.ts:396](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L396)

Information about a tool use that is starting.

## Properties

### type

```ts
type: "toolUseStart";
```

Defined in: [src/models/streaming.ts:400](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L400)

Discriminator for tool use start.

---

### name

```ts
name: string;
```

Defined in: [src/models/streaming.ts:405](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L405)

The name of the tool being used.

---

### toolUseId

```ts
toolUseId: string;
```

Defined in: [src/models/streaming.ts:410](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L410)

Unique identifier for this tool use.

---

### reasoningSignature?

```ts
reasoningSignature?: string;
```

Defined in: [src/models/streaming.ts:416](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L416)

Reasoning signature from thinking models (e.g., Gemini). Must be preserved and sent back to the model for multi-turn tool use.