Defined in: [src/mcp/client.ts:88](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L88)

OAuth client credentials for machine-to-machine authentication.

## Properties

### clientId

```ts
clientId: string;
```

Defined in: [src/mcp/client.ts:89](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L89)

---

### clientSecret

```ts
clientSecret: string;
```

Defined in: [src/mcp/client.ts:90](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L90)

---

### scopes?

```ts
scopes?: string[];
```

Defined in: [src/mcp/client.ts:92](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L92)

OAuth scopes to request. Joined with spaces before sending to the token endpoint.

---

### issuer?

```ts
issuer?: string;
```

Defined in: [src/mcp/client.ts:94](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L94)

Issuer URL of the authorization server the credentials belong to. When set, they are only sent there.