Defined in: [src/models/bedrock.ts:280](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L280)

Redaction configuration for Bedrock guardrails. Controls whether and how blocked content is replaced.

## Properties

### input?

```ts
input?: boolean;
```

Defined in: [src/models/bedrock.ts:282](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L282)

Redact input when blocked.

#### Default Value

```ts
true
```

---

### inputMessage?

```ts
inputMessage?: string;
```

Defined in: [src/models/bedrock.ts:285](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L285)

Replacement message for redacted input.

#### Default Value

```ts
'[User input redacted.]'
```

---

### output?

```ts
output?: boolean;
```

Defined in: [src/models/bedrock.ts:288](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L288)

Redact output when blocked.

#### Default Value

```ts
false
```

---

### outputMessage?

```ts
outputMessage?: string;
```

Defined in: [src/models/bedrock.ts:291](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L291)

Replacement message for redacted output.

#### Default Value

```ts
'[Assistant output redacted.]'
```