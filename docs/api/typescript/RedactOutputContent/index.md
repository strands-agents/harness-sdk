Defined in: [src/models/streaming.ts:324](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L324)

Information about output content redaction. May include the original content if captured during streaming.

## Properties

### redactedContent?

```ts
redactedContent?: string;
```

Defined in: [src/models/streaming.ts:329](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L329)

The original content that was blocked by guardrails. May not be available for all providers.

---

### replaceContent

```ts
replaceContent: string;
```

Defined in: [src/models/streaming.ts:334](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L334)

The content to replace the redacted output with.