Defined in: [src/types/messages.ts:911](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L911)

Data for a summary block.

## Properties

### provider?

```ts
provider?: string;
```

Defined in: [src/types/messages.ts:915](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L915)

Name of the provider that wrote the summary server-side, for example `'anthropic'`.

---

### signature?

```ts
signature?: string;
```

Defined in: [src/types/messages.ts:920](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L920)

Signature the provider returned with the summary, sent back unchanged.

---

### text

```ts
text: string;
```

Defined in: [src/types/messages.ts:925](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L925)

The summary text.