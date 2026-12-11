Defined in: [src/models/streaming.ts:102](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L102)

Event emitted when a new content block starts in the stream.

## Implements

-   [`ModelContentBlockStartEventData`](/docs/api/typescript/ModelContentBlockStartEventData/index.md)

## Constructors

### Constructor

```ts
new ModelContentBlockStartEvent(data): ModelContentBlockStartEvent;
```

Defined in: [src/models/streaming.ts:114](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L114)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`ModelContentBlockStartEventData`](/docs/api/typescript/ModelContentBlockStartEventData/index.md) |

#### Returns

`ModelContentBlockStartEvent`

## Properties

### type

```ts
readonly type: "modelContentBlockStartEvent";
```

Defined in: [src/models/streaming.ts:106](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L106)

Discriminator for content block start events.

#### Implementation of

[`ModelContentBlockStartEventData`](/docs/api/typescript/ModelContentBlockStartEventData/index.md).[`type`](/docs/api/typescript/ModelContentBlockStartEventData/index.md#type)

---

### start?

```ts
readonly start?: ToolUseStart;
```

Defined in: [src/models/streaming.ts:112](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L112)

Information about the content block being started. Only present for tool use blocks.

#### Implementation of

[`ModelContentBlockStartEventData`](/docs/api/typescript/ModelContentBlockStartEventData/index.md).[`start`](/docs/api/typescript/ModelContentBlockStartEventData/index.md#start)