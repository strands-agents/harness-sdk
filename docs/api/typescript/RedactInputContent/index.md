Defined in: [src/models/streaming.ts:313](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L313)

Information about input content redaction. Does not include redactedContent since the original input is already available in the messages array from BeforeModelCallEvent.

## Properties

### replaceContent

```ts
replaceContent: string;
```

Defined in: [src/models/streaming.ts:317](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L317)

The content to replace the redacted input with.