Defined in: [src/types/media.ts:262](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L262)

Data for an image block.

## Properties

### format

```ts
format: "png" | "jpeg" | "jpg" | "gif" | "webp";
```

Defined in: [src/types/media.ts:266](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L266)

Image format.

---

### source

```ts
source: ImageSourceData;
```

Defined in: [src/types/media.ts:271](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L271)

Image source.

---

### detail?

```ts
detail?: ImageDetail;
```

Defined in: [src/types/media.ts:277](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L277)

Resolution the model processes the image at. Used by the OpenAI Chat Completions and Responses APIs; ignored by other providers.