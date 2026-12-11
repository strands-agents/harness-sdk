Defined in: [src/types/messages.ts:702](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L702)

Provider-native reasoning that only a model whose model info names its `provider` tag can replay.

Written by an SDK model provider; every other model receives only the block’s text. For a signature that is every model of the signing vendor.

## Properties

### provider

```ts
provider: string;
```

Defined in: [src/types/messages.ts:707](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L707)

The format tag of the provider that wrote it: `'openai_responses'`, or the vendor that signed it (`'anthropic'`, `'google'`).

---

### modelId

```ts
modelId: string;
```

Defined in: [src/types/messages.ts:712](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L712)

The model that produced the reasoning.

---

### data

```ts
data: {
[key: string]: JSONValue;
};
```

Defined in: [src/types/messages.ts:718](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L718)

The provider’s own JSON payload; private to that provider and not a stable shape. Empty when the block’s own fields already hold everything, as for a signature.

#### Index Signature

```ts
[key: string]: JSONValue
```