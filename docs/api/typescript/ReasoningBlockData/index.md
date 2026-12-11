Defined in: [src/types/messages.ts:724](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L724)

Data for a reasoning block.

## Properties

### text?

```ts
text?: string;
```

Defined in: [src/types/messages.ts:728](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L728)

The text content of the reasoning process.

---

### signature?

```ts
signature?: string;
```

Defined in: [src/types/messages.ts:733](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L733)

A cryptographic signature for verification purposes.

---

### redactedContent?

```ts
redactedContent?: Uint8Array;
```

Defined in: [src/types/messages.ts:738](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L738)

The redacted content of the reasoning process.

---

### providerData?

```ts
providerData?: ReasoningProviderData;
```

Defined in: [src/types/messages.ts:743](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L743)

Provider-native reasoning, sent only to models that take it back.