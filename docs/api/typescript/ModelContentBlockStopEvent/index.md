Defined in: [src/models/streaming.ts:189](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L189)

Event emitted when a content block completes.

## Implements

-   `ModelContentBlockStopEventData`

## Constructors

### Constructor

```ts
new ModelContentBlockStopEvent(_data): ModelContentBlockStopEvent;
```

Defined in: [src/models/streaming.ts:195](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L195)

#### Parameters

| Parameter | Type |
| --- | --- |
| `_data` | `ModelContentBlockStopEventData` |

#### Returns

`ModelContentBlockStopEvent`

## Properties

### type

```ts
readonly type: "modelContentBlockStopEvent";
```

Defined in: [src/models/streaming.ts:193](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L193)

Discriminator for content block stop events.

#### Implementation of

`ModelContentBlockStopEventData.type`