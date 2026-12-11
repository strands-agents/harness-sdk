```ts
type BedrockCacheTTL = CacheTTL;
```

Defined in: [src/models/bedrock.ts:269](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts#L269)

TTL durations accepted by Bedrock for prompt-cache checkpoints.

Bedrock accepts `'5m'` (default) and `'1h'`, and validates the value server-side, rejecting unsupported values with `ValidationException`.

Bedrock also requires checkpoint TTLs to be **non-increasing** across `toolConfig` → system → messages. See [CacheConfig.ttl](/docs/api/typescript/CacheConfig/index.md#ttl) for how the cache sections are kept in that order.

## See

[https://docs.aws.amazon.com/bedrock/latest/APIReference/API\_runtime\_CachePointBlock.html](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_CachePointBlock.html)