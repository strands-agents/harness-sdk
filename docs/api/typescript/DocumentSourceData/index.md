```ts
type DocumentSourceData =
  | {
  bytes: Uint8Array;
}
  | {
  text: string;
}
  | {
  content: DocumentContentBlockData[];
}
  | {
  location: S3LocationData;
};
```

Defined in: [src/types/media.ts:503](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L503)

Source for a document (Data version). Supports multiple formats including structured content.