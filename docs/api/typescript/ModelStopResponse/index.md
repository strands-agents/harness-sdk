Defined in: [src/hooks/events.ts:502](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L502)

Response from a model invocation containing the message and stop reason.

## Properties

### message

```ts
readonly message: Message;
```

Defined in: [src/hooks/events.ts:506](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L506)

The message returned by the model.

---

### stopReason

```ts
readonly stopReason: StopReason;
```

Defined in: [src/hooks/events.ts:510](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L510)

The reason the model stopped generating.

---

### redaction?

```ts
readonly redaction?: Redaction;
```

Defined in: [src/hooks/events.ts:516](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L516)

Optional redaction info when guardrails blocked input. When present, indicates the last user message was redacted. The redacted message is available in `agent.messages` (last message).