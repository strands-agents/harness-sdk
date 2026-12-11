```ts
type VideoSourceData =
  | {
  bytes: Uint8Array;
}
  | {
  location: S3LocationData;
};
```

Defined in: [src/types/media.ts:389](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L389)

Source for a video (Data version).