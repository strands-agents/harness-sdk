Defined in: [src/models/streaming.ts:447](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L447)

Tool use input delta within a content block. Represents incremental tool input being generated.

## Properties

### type

```ts
type: "toolUseInputDelta";
```

Defined in: [src/models/streaming.ts:451](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L451)

Discriminator for tool use input delta.

---

### input

```ts
input: string;
```

Defined in: [src/models/streaming.ts:456](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L456)

Partial JSON string representing the tool input.