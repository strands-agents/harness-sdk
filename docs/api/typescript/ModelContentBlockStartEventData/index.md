Defined in: [src/models/streaming.ts:86](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L86)

Data for a content block start event.

## Properties

### type

```ts
type: "modelContentBlockStartEvent";
```

Defined in: [src/models/streaming.ts:90](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L90)

Discriminator for content block start events.

---

### start?

```ts
start?: ToolUseStart;
```

Defined in: [src/models/streaming.ts:96](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L96)

Information about the content block being started. Only present for tool use blocks.