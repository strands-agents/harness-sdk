Defined in: [src/types/media.ts:551](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L551)

Document content block.

## Implements

-   [`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md)
-   `JSONSerializable`<{ `document`: `Serialized`<[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md)\>; }>

## Constructors

### Constructor

```ts
new DocumentBlock(data): DocumentBlock;
```

Defined in: [src/types/media.ts:582](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L582)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md) |

#### Returns

`DocumentBlock`

## Properties

### type

```ts
readonly type: "documentBlock";
```

Defined in: [src/types/media.ts:555](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L555)

Discriminator for document content.

---

### name

```ts
readonly name: string;
```

Defined in: [src/types/media.ts:560](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L560)

Document name.

#### Implementation of

[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md).[`name`](/docs/api/typescript/DocumentBlockData/index.md#name)

---

### format

```ts
readonly format:
  | "pdf"
  | "csv"
  | "doc"
  | "docx"
  | "xls"
  | "xlsx"
  | "html"
  | "txt"
  | "md"
  | "json"
  | "xml";
```

Defined in: [src/types/media.ts:565](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L565)

Document format.

#### Implementation of

[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md).[`format`](/docs/api/typescript/DocumentBlockData/index.md#format)

---

### source

```ts
readonly source: DocumentSource;
```

Defined in: [src/types/media.ts:570](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L570)

Document source.

#### Implementation of

[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md).[`source`](/docs/api/typescript/DocumentBlockData/index.md#source)

---

### citations?

```ts
readonly citations?: {
  enabled: boolean;
};
```

Defined in: [src/types/media.ts:575](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L575)

Citation configuration.

#### enabled

```ts
enabled: boolean;
```

#### Implementation of

[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md).[`citations`](/docs/api/typescript/DocumentBlockData/index.md#citations)

---

### context?

```ts
readonly context?: string;
```

Defined in: [src/types/media.ts:580](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L580)

Context information for the document.

#### Implementation of

[`DocumentBlockData`](/docs/api/typescript/DocumentBlockData/index.md).[`context`](/docs/api/typescript/DocumentBlockData/index.md#context)

## Methods

### toJSON()

```ts
toJSON(): {
  document: {
     name: string;
     format:   | "pdf"
        | "csv"
        | "doc"
        | "docx"
        | "xls"
        | "xlsx"
        | "html"
        | "txt"
        | "md"
        | "json"
        | "xml";
     source:   | {
        bytes: string;
      }
        | {
        text: string;
      }
        | {
        content: {
           text: string;
        }[];
      }
        | {
        location: {
           type: "s3";
           uri: string;
           bucketOwner?: string;
        };
      };
     citations?: {
        enabled: boolean;
     };
     context?: string;
  };
};
```

Defined in: [src/types/media.ts:627](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L627)

Serializes the DocumentBlock to a JSON-compatible ContentBlockData object. Called automatically by JSON.stringify(). Uint8Array bytes are encoded as base64 string.

#### Returns

```ts
{
  document: {
     name: string;
     format:   | "pdf"
        | "csv"
        | "doc"
        | "docx"
        | "xls"
        | "xlsx"
        | "html"
        | "txt"
        | "md"
        | "json"
        | "xml";
     source:   | {
        bytes: string;
      }
        | {
        text: string;
      }
        | {
        content: {
           text: string;
        }[];
      }
        | {
        location: {
           type: "s3";
           uri: string;
           bucketOwner?: string;
        };
      };
     citations?: {
        enabled: boolean;
     };
     context?: string;
  };
}
```

| Name | Type | Description | Defined in |
| --- | --- | --- | --- |
| `document` | { `name`: `string`; `format`: | `"pdf"` | `"csv"` | `"doc"` | `"docx"` | `"xls"` | `"xlsx"` | `"html"` | `"txt"` | `"md"` | `"json"` | `"xml"`; `source`: | { `bytes`: `string`; } | { `text`: `string`; } | { `content`: { `text`: `string`; }\[\]; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; }; `citations?`: { `enabled`: `boolean`; }; `context?`: `string`; } | \- | [src/types/media.ts:627](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L627) |
| `document.name` | `string` | Document name. | [src/types/media.ts:525](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L525) |
| `document.format` | | `"pdf"` | `"csv"` | `"doc"` | `"docx"` | `"xls"` | `"xlsx"` | `"html"` | `"txt"` | `"md"` | `"json"` | `"xml"` | Document format. | [src/types/media.ts:530](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L530) |
| `document.source` | | { `bytes`: `string`; } | { `text`: `string`; } | { `content`: { `text`: `string`; }\[\]; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | Document source. | [src/types/media.ts:535](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L535) |
| `document.citations?` | { `enabled`: `boolean`; } | Citation configuration. | [src/types/media.ts:540](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L540) |
| `document.citations.enabled` | `boolean` | \- | [src/types/media.ts:540](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L540) |
| `document.context?` | `string` | Context information for the document. | [src/types/media.ts:545](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L545) |

#### Implementation of

`JSONSerializable.toJSON`

---

### fromJSON()

```ts
static fromJSON(data): DocumentBlock;
```

Defined in: [src/types/media.ts:656](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L656)

Creates a DocumentBlock instance from its wrapped data format. Base64-encoded bytes are decoded back to Uint8Array.

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `data` | { `document`: { `name`: `string`; `format`: | `"pdf"` | `"csv"` | `"doc"` | `"docx"` | `"xls"` | `"xlsx"` | `"html"` | `"txt"` | `"md"` | `"json"` | `"xml"`; `source`: | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `text`: `string`; } | { `content`: { `text`: `string`; }\[\]; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; }; `citations?`: { `enabled`: `boolean`; }; `context?`: `string`; }; } | Wrapped DocumentBlockData to deserialize (accepts both string and Uint8Array for bytes) |
| `data.document` | { `name`: `string`; `format`: | `"pdf"` | `"csv"` | `"doc"` | `"docx"` | `"xls"` | `"xlsx"` | `"html"` | `"txt"` | `"md"` | `"json"` | `"xml"`; `source`: | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `text`: `string`; } | { `content`: { `text`: `string`; }\[\]; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; }; `citations?`: { `enabled`: `boolean`; }; `context?`: `string`; } | \- |
| `data.document.name` | `string` | Document name. |
| `data.document.format` | | `"pdf"` | `"csv"` | `"doc"` | `"docx"` | `"xls"` | `"xlsx"` | `"html"` | `"txt"` | `"md"` | `"json"` | `"xml"` | Document format. |
| `data.document.source` | | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `text`: `string`; } | { `content`: { `text`: `string`; }\[\]; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | Document source. |
| `data.document.citations?` | { `enabled`: `boolean`; } | Citation configuration. |
| `data.document.citations.enabled` | `boolean` | \- |
| `data.document.context?` | `string` | Context information for the document. |

#### Returns

`DocumentBlock`

DocumentBlock instance