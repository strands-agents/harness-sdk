Defined in: [src/models/streaming.ts:341](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L341)

Data for a redact event. Emitted when guardrails block content and redaction is enabled.

## Properties

### type

```ts
type: "modelRedactionEvent";
```

Defined in: [src/models/streaming.ts:345](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L345)

Discriminator for redact events.

---

### inputRedaction?

```ts
inputRedaction?: RedactInputContent;
```

Defined in: [src/models/streaming.ts:350](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L350)

Input redaction information (when input is blocked).

---

### outputRedaction?

```ts
outputRedaction?: RedactOutputContent;
```

Defined in: [src/models/streaming.ts:355](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L355)

Output redaction information (when output is blocked).