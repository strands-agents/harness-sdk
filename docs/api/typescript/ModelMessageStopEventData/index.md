Defined in: [src/models/streaming.ts:201](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L201)

Data for a message stop event.

## Properties

### type

```ts
type: "modelMessageStopEvent";
```

Defined in: [src/models/streaming.ts:205](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L205)

Discriminator for message stop events.

---

### stopReason

```ts
stopReason: StopReason;
```

Defined in: [src/models/streaming.ts:210](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L210)

Reason why generation stopped.

---

### additionalModelResponseFields?

```ts
additionalModelResponseFields?: JSONValue;
```

Defined in: [src/models/streaming.ts:215](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/streaming.ts#L215)

Additional provider-specific response fields.