Defined in: [src/types/messages.ts:749](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L749)

Reasoning content block within a message.

## Implements

-   [`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md)
-   `JSONSerializable`<{ `reasoning`: `Serialized`<[`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md)\>; }>

## Constructors

### Constructor

```ts
new ReasoningBlock(data): ReasoningBlock;
```

Defined in: [src/types/messages.ts:777](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L777)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md) |

#### Returns

`ReasoningBlock`

## Properties

### type

```ts
readonly type: "reasoningBlock";
```

Defined in: [src/types/messages.ts:755](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L755)

Discriminator for reasoning content.

---

### text?

```ts
readonly text?: string;
```

Defined in: [src/types/messages.ts:760](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L760)

The text content of the reasoning process.

#### Implementation of

[`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md).[`text`](/docs/api/typescript/ReasoningBlockData/index.md#text)

---

### signature?

```ts
readonly signature?: string;
```

Defined in: [src/types/messages.ts:765](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L765)

A cryptographic signature for verification purposes.

#### Implementation of

[`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md).[`signature`](/docs/api/typescript/ReasoningBlockData/index.md#signature)

---

### redactedContent?

```ts
readonly redactedContent?: Uint8Array;
```

Defined in: [src/types/messages.ts:770](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L770)

The redacted content of the reasoning process.

#### Implementation of

[`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md).[`redactedContent`](/docs/api/typescript/ReasoningBlockData/index.md#redactedcontent)

---

### providerData?

```ts
readonly providerData?: ReasoningProviderData;
```

Defined in: [src/types/messages.ts:775](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L775)

Provider-native reasoning, sent only to models that take it back.

#### Implementation of

[`ReasoningBlockData`](/docs/api/typescript/ReasoningBlockData/index.md).[`providerData`](/docs/api/typescript/ReasoningBlockData/index.md#providerdata)

## Methods

### toJSON()

```ts
toJSON(): {
  reasoning: {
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
  };
};
```

Defined in: [src/types/messages.ts:797](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L797)

Serializes the ReasoningBlock to a JSON-compatible ContentBlockData object. Called automatically by JSON.stringify(). Uint8Array redactedContent is encoded as base64 string.

#### Returns

```ts
{
  reasoning: {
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
  };
}
```

| Name | Type | Description | Defined in |
| --- | --- | --- | --- |
| `reasoning` | { `text?`: `string`; `signature?`: `string`; `redactedContent?`: `string`; `providerData?`: { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; }; } | \- | [src/types/messages.ts:797](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L797) |
| `reasoning.text?` | `string` | The text content of the reasoning process. | [src/types/messages.ts:728](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L728) |
| `reasoning.signature?` | `string` | A cryptographic signature for verification purposes. | [src/types/messages.ts:733](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L733) |
| `reasoning.redactedContent?` | `string` | The redacted content of the reasoning process. | [src/types/messages.ts:738](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L738) |
| `reasoning.providerData?` | { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; } | Provider-native reasoning, sent only to models that take it back. | [src/types/messages.ts:743](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L743) |
| `reasoning.providerData.provider` | `string` | The format tag of the provider that wrote it: `'openai_responses'`, or the vendor that signed it (`'anthropic'`, `'google'`). | [src/types/messages.ts:707](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L707) |
| `reasoning.providerData.modelId` | `string` | The model that produced the reasoning. | [src/types/messages.ts:712](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L712) |
| `reasoning.providerData.data` | { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; } | The provider’s own JSON payload; private to that provider and not a stable shape. Empty when the block’s own fields already hold everything, as for a signature. | [src/types/messages.ts:718](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L718) |

#### Implementation of

`JSONSerializable.toJSON`

---

### fromJSON()

```ts
static fromJSON(data): ReasoningBlock;
```

Defined in: [src/types/messages.ts:815](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L815)

Creates a ReasoningBlock instance from its wrapped data format. Base64-encoded redactedContent is decoded back to Uint8Array.

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `data` | { `reasoning`: { `text?`: `string`; `signature?`: `string`; `redactedContent?`: `string` | `Uint8Array`<`ArrayBufferLike`\>; `providerData?`: { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; }; }; } | Wrapped ReasoningBlockData to deserialize (accepts both string and Uint8Array for redactedContent) |
| `data.reasoning` | { `text?`: `string`; `signature?`: `string`; `redactedContent?`: `string` | `Uint8Array`<`ArrayBufferLike`\>; `providerData?`: { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; }; } | \- |
| `data.reasoning.text?` | `string` | The text content of the reasoning process. |
| `data.reasoning.signature?` | `string` | A cryptographic signature for verification purposes. |
| `data.reasoning.redactedContent?` | `string` | `Uint8Array`<`ArrayBufferLike`\> | The redacted content of the reasoning process. |
| `data.reasoning.providerData?` | { `provider`: `string`; `modelId`: `string`; `data`: { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; }; } | Provider-native reasoning, sent only to models that take it back. |
| `data.reasoning.providerData.provider` | `string` | The format tag of the provider that wrote it: `'openai_responses'`, or the vendor that signed it (`'anthropic'`, `'google'`). |
| `data.reasoning.providerData.modelId` | `string` | The model that produced the reasoning. |
| `data.reasoning.providerData.data` | { \[`key`: `string`\]: | `string` | `number` | `boolean` | { \[`key`: `string`\]: string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …; } | string | number | boolean | { \[x: string\]: string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | number | boolean | … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | (string | … 3 more … | …\[\]; } | The provider’s own JSON payload; private to that provider and not a stable shape. Empty when the block’s own fields already hold everything, as for a signature. |

#### Returns

`ReasoningBlock`

ReasoningBlock instance