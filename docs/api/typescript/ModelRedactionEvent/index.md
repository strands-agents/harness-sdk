Defined in: [src/models/streaming.ts:361](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L361)

Event emitted when guardrails block content and trigger redaction.

## Implements

-   [`ModelRedactionEventData`](/docs/api/typescript/ModelRedactionEventData/index.md)

## Constructors

### Constructor

```ts
new ModelRedactionEvent(data): ModelRedactionEvent;
```

Defined in: [src/models/streaming.ts:377](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L377)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`ModelRedactionEventData`](/docs/api/typescript/ModelRedactionEventData/index.md) |

#### Returns

`ModelRedactionEvent`

## Properties

### type

```ts
readonly type: "modelRedactionEvent";
```

Defined in: [src/models/streaming.ts:365](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L365)

Discriminator for redact events.

#### Implementation of

[`ModelRedactionEventData`](/docs/api/typescript/ModelRedactionEventData/index.md).[`type`](/docs/api/typescript/ModelRedactionEventData/index.md#type)

---

### inputRedaction?

```ts
readonly inputRedaction?: RedactInputContent;
```

Defined in: [src/models/streaming.ts:370](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L370)

Input redaction information (when input is blocked).

#### Implementation of

[`ModelRedactionEventData`](/docs/api/typescript/ModelRedactionEventData/index.md).[`inputRedaction`](/docs/api/typescript/ModelRedactionEventData/index.md#inputredaction)

---

### outputRedaction?

```ts
readonly outputRedaction?: RedactOutputContent;
```

Defined in: [src/models/streaming.ts:375](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L375)

Output redaction information (when output is blocked).

#### Implementation of

[`ModelRedactionEventData`](/docs/api/typescript/ModelRedactionEventData/index.md).[`outputRedaction`](/docs/api/typescript/ModelRedactionEventData/index.md#outputredaction)