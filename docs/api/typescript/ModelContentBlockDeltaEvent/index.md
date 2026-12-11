Defined in: [src/models/streaming.ts:139](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L139)

Event emitted when there is new content in a content block.

## Implements

-   [`ModelContentBlockDeltaEventData`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md)
-   `JSONSerializable`<`Serialized`<[`ModelContentBlockDeltaEventData`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md)\>>

## Constructors

### Constructor

```ts
new ModelContentBlockDeltaEvent(data): ModelContentBlockDeltaEvent;
```

Defined in: [src/models/streaming.ts:157](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L157)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`ModelContentBlockDeltaEventData`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md) |

#### Returns

`ModelContentBlockDeltaEvent`

## Properties

### type

```ts
readonly type: "modelContentBlockDeltaEvent";
```

Defined in: [src/models/streaming.ts:145](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L145)

Discriminator for content block delta events.

#### Implementation of

[`ModelContentBlockDeltaEventData`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md).[`type`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md#type)

---

### contentBlockIndex?

```ts
readonly contentBlockIndex?: number;
```

Defined in: [src/models/streaming.ts:150](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L150)

Index of the content block being updated.

---

### delta

```ts
readonly delta: ContentBlockDelta;
```

Defined in: [src/models/streaming.ts:155](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L155)

The incremental content update.

#### Implementation of

[`ModelContentBlockDeltaEventData`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md).[`delta`](/docs/api/typescript/ModelContentBlockDeltaEventData/index.md#delta)

## Methods

### toJSON()

```ts
toJSON(): {
  type: "modelContentBlockDeltaEvent";
  delta:   | {
     type: "textDelta";
     text: string;
   }
     | {
     type: "toolUseInputDelta";
     input: string;
   }
     | {
     type: "reasoningContentDelta";
     text?: string;
     signature?: string;
     redactedContent?: string;
     providerData?: {
        provider: string;
        modelId: string;
        data: {
         [key: string]:
           | string
           | number
           | boolean
           | {
         [key: string]: string | number | boolean | { [x: string]: string | number | boolean | ... | (string | number | boolean | ... | (string | number | boolean | ... | (string | number | boolean | ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | ...;
         }
           | string | number | boolean | { [x: string]: string | number | boolean | ... | (string | number | boolean | ... | (string | number | boolean | ... | (string | number | boolean | ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | (string | ... 3 more ... | ...[];
        };
     };
   }
     | {
     type: "citationsDelta";
     citations: {
        location:   | {
           type: "documentChar";
           documentIndex: number;
           start: number;
           end: number;
         }
           | {
           type: "documentPage";
           documentIndex: number;
           start: number;
           end: number;
         }
           | {
           type: "documentChunk";
           documentIndex: number;
           start: number;
           end: number;
         }
           | {
           type: "searchResult";
           searchResultIndex: number;
           start: number;
           end: number;
         }
           | {
           type: "web";
           url: string;
           domain?: string;
         };
        source: string;
        sourceContent: {
           text: string;
        }[];
        title: string;
     }[];
     content: {
        text: string;
     }[];
   };
};
```

Defined in: [src/models/streaming.ts:167](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L167)

Serializes the event to a JSON-compatible object, encoding any binary `redactedContent` in `reasoningContentDelta` as a base64 string without mutating the original delta. Called automatically by JSON.stringify().

#### Returns

| Name | Type | Description | Defined in |
| --- | --- | --- | --- |
| `type` | `"modelContentBlockDeltaEvent"` | Discriminator for content block delta events. | [src/models/streaming.ts:128](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L128) |
| `delta` | | { `type`: `"textDelta"`; `text`: `string`; } | { `type`: `"toolUseInputDelta"`; `input`: `string`; } | { `type`: `"reasoningContentDelta"`; `text?`: `string`; `signature?`: `string`; `redactedContent?`: `string`; `providerData?`: { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; }; } | { `type`: `"citationsDelta"`; `citations`: { `location`: | { `type`: `"documentChar"`; `documentIndex`: `number`; `start`: `number`; `end`: `number`; } | { `type`: `"documentPage"`; `documentIndex`: `number`; `start`: `number`; `end`: `number`; } | { `type`: `"documentChunk"`; `documentIndex`: `number`; `start`: `number`; `end`: `number`; } | { `type`: `"searchResult"`; `searchResultIndex`: `number`; `start`: `number`; `end`: `number`; } | { `type`: `"web"`; `url`: `string`; `domain?`: `string`; }; `source`: `string`; `sourceContent`: { `text`: `string`; }\[\]; `title`: `string`; }\[\]; `content`: { `text`: `string`; }\[\]; } | The incremental content update. | [src/models/streaming.ts:133](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L133) |

#### Implementation of

`JSONSerializable.toJSON`