Defined in: [src/types/media.ts:283](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L283)

Image content block.

## Implements

-   [`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md)
-   `JSONSerializable`<{ `image`: `Serialized`<[`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md)\>; }>

## Constructors

### Constructor

```ts
new ImageBlock(data): ImageBlock;
```

Defined in: [src/types/media.ts:304](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L304)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | [`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md) |

#### Returns

`ImageBlock`

## Properties

### type

```ts
readonly type: "imageBlock";
```

Defined in: [src/types/media.ts:287](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L287)

Discriminator for image content.

---

### format

```ts
readonly format: "png" | "jpeg" | "jpg" | "gif" | "webp";
```

Defined in: [src/types/media.ts:292](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L292)

Image format.

#### Implementation of

[`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md).[`format`](/docs/api/typescript/ImageBlockData/index.md#format)

---

### source

```ts
readonly source: ImageSource;
```

Defined in: [src/types/media.ts:297](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L297)

Image source.

#### Implementation of

[`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md).[`source`](/docs/api/typescript/ImageBlockData/index.md#source)

---

### detail?

```ts
readonly detail?: ImageDetail;
```

Defined in: [src/types/media.ts:302](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L302)

Resolution the model processes the image at.

#### Implementation of

[`ImageBlockData`](/docs/api/typescript/ImageBlockData/index.md).[`detail`](/docs/api/typescript/ImageBlockData/index.md#detail)

## Methods

### toJSON()

```ts
toJSON(): {
  image: {
     format: "png" | "jpeg" | "jpg" | "gif" | "webp";
     source:   | {
        bytes: string;
      }
        | {
        location: {
           type: "s3";
           uri: string;
           bucketOwner?: string;
        };
      }
        | {
        url: string;
      };
     detail?: ImageDetail;
  };
};
```

Defined in: [src/types/media.ts:339](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L339)

Serializes the ImageBlock to a JSON-compatible ContentBlockData object. Called automatically by JSON.stringify(). Uint8Array bytes are encoded as base64 string.

#### Returns

```ts
{
  image: {
     format: "png" | "jpeg" | "jpg" | "gif" | "webp";
     source:   | {
        bytes: string;
      }
        | {
        location: {
           type: "s3";
           uri: string;
           bucketOwner?: string;
        };
      }
        | {
        url: string;
      };
     detail?: ImageDetail;
  };
}
```

| Name | Type | Description | Defined in |
| --- | --- | --- | --- |
| `image` | { `format`: `"png"` | `"jpeg"` | `"jpg"` | `"gif"` | `"webp"`; `source`: | { `bytes`: `string`; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | { `url`: `string`; }; `detail?`: [`ImageDetail`](/docs/api/typescript/ImageDetail/index.md); } | \- | [src/types/media.ts:339](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L339) |
| `image.format` | `"png"` | `"jpeg"` | `"jpg"` | `"gif"` | `"webp"` | Image format. | [src/types/media.ts:266](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L266) |
| `image.source` | | { `bytes`: `string`; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | { `url`: `string`; } | Image source. | [src/types/media.ts:271](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L271) |
| `image.detail?` | [`ImageDetail`](/docs/api/typescript/ImageDetail/index.md) | Resolution the model processes the image at. Used by the OpenAI Chat Completions and Responses APIs; ignored by other providers. | [src/types/media.ts:277](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L277) |

#### Implementation of

`JSONSerializable.toJSON`

---

### fromJSON()

```ts
static fromJSON(data): ImageBlock;
```

Defined in: [src/types/media.ts:364](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L364)

Creates an ImageBlock instance from its wrapped data format. Base64-encoded bytes are decoded back to Uint8Array.

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `data` | { `image`: { `format`: `"png"` | `"jpeg"` | `"jpg"` | `"gif"` | `"webp"`; `source`: | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | { `url`: `string`; }; `detail?`: [`ImageDetail`](/docs/api/typescript/ImageDetail/index.md); }; } | Wrapped ImageBlockData to deserialize (accepts both string and Uint8Array for bytes) |
| `data.image` | { `format`: `"png"` | `"jpeg"` | `"jpg"` | `"gif"` | `"webp"`; `source`: | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | { `url`: `string`; }; `detail?`: [`ImageDetail`](/docs/api/typescript/ImageDetail/index.md); } | \- |
| `data.image.format` | `"png"` | `"jpeg"` | `"jpg"` | `"gif"` | `"webp"` | Image format. |
| `data.image.source` | | { `bytes`: `string` | `Uint8Array`<`ArrayBufferLike`\>; } | { `location`: { `type`: `"s3"`; `uri`: `string`; `bucketOwner?`: `string`; }; } | { `url`: `string`; } | Image source. |
| `data.image.detail?` | [`ImageDetail`](/docs/api/typescript/ImageDetail/index.md) | Resolution the model processes the image at. Used by the OpenAI Chat Completions and Responses APIs; ignored by other providers. |

#### Returns

`ImageBlock`

ImageBlock instance