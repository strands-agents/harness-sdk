Defined in: [src/models/model.ts:96](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L96)

Configuration for prompt caching.

Providers consume only the fields they support.

## Properties

### strategy?

```ts
strategy?: "auto" | "anthropic";
```

Defined in: [src/models/model.ts:105](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L105)

Whether to skip caching for models that do not support it.

-   “auto”: cache only when the model is known to support it
-   “anthropic”: cache without that check, for model identifiers it cannot inspect (an application inference profile, for example)

#### Default Value

```ts
'auto'
```

---

### ttl?

```ts
ttl?: CacheTTL;
```

Defined in: [src/models/model.ts:120](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L120)

TTL for every cache point, overridden by a per-section TTL. Provider default when omitted.

Anthropic and Bedrock read checkpoints in the order tools, system prompt, messages, and reject a longer TTL that follows a shorter one. A section that inherits this TTL (or the provider default) therefore bends to fit the TTLs set on other sections, with a warning: `{ messagesTTL: '1h' }` sends `'1h'` on the tools and system prompt checkpoints too, and `{ ttl: '1h', toolsTTL: '5m' }` sends `'5m'` on every checkpoint. TTLs set on two sections that put a longer one after a shorter one, such as `{ toolsTTL: '5m', messagesTTL: '1h' }`, throw when the model is configured.

The system prompt section’s TTL also fills in for a cache point placed by hand in the system prompt that carries none of its own. A TTL written on such a point is left as written.

---

### toolsTTL?

```ts
toolsTTL?: boolean | CacheTTL;
```

Defined in: [src/models/model.ts:127](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L127)

Cache the tool definitions. A TTL sets this section’s duration; `false` disables it.

#### Default Value

```ts
true
```

---

### systemPromptTTL?

```ts
systemPromptTTL?: boolean | CacheTTL;
```

Defined in: [src/models/model.ts:136](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L136)

Cache the system prompt, auto-injecting a cache point at its end so repeated calls with the same static system prefix hit the cache. A TTL sets this section’s duration; `true` (the default) reads the value from `ttl`; `false` disables systemPrompt cache injection.

#### Default Value

```ts
true
```

---

### messagesTTL?

```ts
messagesTTL?: boolean | CacheTTL;
```

Defined in: [src/models/model.ts:144](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L144)

Cache the conversation prefix, on the last user message. A TTL sets this section’s duration; `false` disables it.

#### Default Value

```ts
true
```

---

### cacheKey?

```ts
cacheKey?: string | false;
```

Defined in: [src/models/model.ts:154](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/model.ts#L154)

Stable identity a prompt-cache-routing provider (OpenAI, LiteLLM) uses as its cache key. Left unset, it is derived per request as `strands-<sessionId>` whenever the agent has a session manager, so repeat runs of a session share a cache prefix with no key management. Set it to a string to pin your own key; set it to `false` to opt out of routing entirely. The resolved key (whether set or derived from the session id) is transmitted to the provider. Because the derived key is resolved per request, it is not reflected in `getConfig()`.