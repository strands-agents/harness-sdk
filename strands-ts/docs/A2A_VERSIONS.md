# A2A SDK 0.3 and 1.x Support

This page explains which major versions of `@a2a-js/sdk` the Strands TypeScript SDK supports, how to install each one,
and what differs between them. The A2A module (`@strands-agents/sdk/a2a`, `@strands-agents/sdk/a2a/express` and the
`a2a-client` vended tool) works on both.

## What changed in @a2a-js/sdk 1.0

`@a2a-js/sdk` 1.0 implements the [A2A protocol 1.0](https://a2a-protocol.org/latest/specification/). It is a breaking
release: its types are generated from protobuf, a part is a `content.$case` oneof instead of a `kind` union, task
states and roles are enums, streaming yields `StreamResponse` events, the agent card lists its endpoints in
`supportedInterfaces`, and errors moved to `@a2a-js/sdk/errors`. It also ships a compatibility layer for A2A 0.3 peers.
See the SDK's [migration guide](https://github.com/a2aproject/a2a-js/blob/main/docs/migration-guide.md).

## What Strands does about it

`src/a2a/compat.ts` detects the installed major by a feature that only 1.x has (the `TaskState` enum exported from
`@a2a-js/sdk`), never by a version string. The code for each major lives in its own file, `src/a2a/v1.ts` and
`src/a2a/v0-3.ts`, and is loaded with a dynamic import, because a module that imports a path that exists in one major
fails to load on the other. The rest of the A2A module goes through the protocol object that `compat.ts` returns.

`A2AAgent`, `A2AServer`, `A2AExpressServer`, `A2AExecutor` and `makeA2AClient` take the same options and behave the
same on both majors, apart from the differences below. Code that only uses the Strands API needs no change when the
installed major changes.

## Choosing a version

The optional peer range is `^0.3.10 || ^1.1.0`. A fresh `npm install @a2a-js/sdk` gets the newest 1.x release.

To stay on 0.3, pin it in your own project:

```bash
npm install @strands-agents/sdk "@a2a-js/sdk@^0.3.10"
```

CI covers both majors. The unit and integration tests run on 1.x, the devDependency. The "Test A2A on @a2a-js/sdk 0.3"
job and an integration step swap in 0.3.14 (pinned in the lockfile under the alias `@a2a-js/sdk-v0`) and run the A2A
tests again. Locally, `STRANDS_TEST_A2A_V0=1` selects the 0.3 test files once 0.3 is installed as `@a2a-js/sdk`.

## What differs between the majors

**The wire.**

- With 1.x installed, the server speaks A2A 1.0 and answers A2A 0.3 clients on the same routes, through the SDK's
  compat layer. `A2AAgent` reaches 1.0 and 0.3 agents. It also reaches servers whose pre-1.0 card declares 0.2.x, such
  as @strands-agents/sdk up to 1.29.0, by reading them as 0.3.
- With 0.3 installed, the server speaks 0.3 only, and `A2AAgent` reaches 0.3 agents only. A peer that speaks A2A 1.0
  only, such as the Strands Rust SDK, cannot talk to it.

**The raw protocol objects that pass through the Strands API** are those of the installed major:

- `A2AStreamUpdateEvent.event`: a 1.x `StreamResponse` (read `event.payload?.$case`, `'statusUpdate'` and so on), or a
  0.3 event (read `event.kind`, `'status-update'` and so on). The `A2AEventData` type is derived from the installed
  SDK's client, so it names the shape of that major.
- `A2AAgent.getAgentCard()` and `server.agentCard`: the card of the installed major. On 1.x the endpoints are in
  `supportedInterfaces`. On 0.3, its card also carries the top-level `url`, `protocolVersion`
  and `preferredTransport` that a 0.3 client reads.
- The `a2a-client` tool's `discover` operation returns that card as JSON.
- A custom `clientFactory`, `taskStore` or `userBuilder` comes from the installed `@a2a-js/sdk`. On 1.x, a custom
  `clientFactory` reaches 0.3 agents only when its card resolver and transport factories are created with
  `legacyCompat: { enabled: true }`; the default factory has it on.
- Stored tasks do not carry over when you switch majors. A custom JSON `taskStore` written on 0.3 holds task states as
  strings and parts with a `kind` field, which 1.x cannot read (it uses enum states and `content` parts), so start the
  new major with an empty store.

**Bundling with vite.** vite cannot bundle the A2A module while `@a2a-js/sdk` 0.3 is installed. It fails to resolve
`@a2a-js/sdk/errors`, a path only 1.x exports, even though Strands loads it only on 1.x. esbuild, and so CDK's
`NodejsFunction`, builds and runs on both majors. With vite, use 1.x.

**Raw file parts in browsers.** `@a2a-js/sdk` 1.x encodes bytes with the global `Buffer`, so a browser needs a `Buffer`
polyfill to send or receive images, audio, video or documents as bytes. Strands throws an error that names the missing
`Buffer`. 0.3 encodes bytes as base64 strings and needs no polyfill.

The interrupt round trip (an `input-required` task answered with an `interruptResponse` data part) works on both majors.
