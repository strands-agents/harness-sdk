# Testing guidelines - Strands Rust SDK

The TS test suites (`strands-ts/src/**/__tests__`, `harness-ts/test`) in this checkout are the behavioural spec.
Every in-scope TS `it(...)` has a Rust test with the same intent; [PARITY.md](PARITY.md) holds the map.

## Layout

- Unit tests live in their own file, mirroring TS `__tests__/` next to the module: `foo.rs` ends with
  `#[cfg(test)] mod tests;` and the tests go in `foo/tests.rs`, not in an inline `mod tests { ... }` block. Move an
  existing inline module in its own PR. The test module's doc comment names the TS spec file it ports.
- Each test keeps the snake_case form of the TS `it(...)` title. Where a `describe` nests, prefix with the describe stem
  only when needed to disambiguate.
- Cross-module behaviour (agent loop with tools, hooks and plugins) goes in `strands/tests/`.
- `strands::testing` (public module) ships the fixtures that integration tests and downstream crates use.
- Compile-fail tests for the macros use `trybuild` under `strands/tests/ui/`.
- Live provider tests are `#[ignore]`, named `live_*`, and skip with a message when their credentials are missing. They
  live in `tests/live_bedrock.rs`, `live_anthropic.rs`, `live_openai.rs`, `live_bedrock_mantle.rs` and
  `live_interventions.rs`. Bedrock and Mantle use the default AWS credential chain (for example `AWS_PROFILE` and
  `AWS_REGION`); Anthropic and OpenAI read `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. Set the variables for the providers
  you want and run: `ANTHROPIC_API_KEY=... OPENAI_API_KEY=... cargo test -p strands --all-features -- --ignored live_`
- Tests that need a feature carry `#[cfg(feature = "...")]`: the provider tests (`bedrock`, `anthropic`, `openai`,
  `mantle`), the MCP client tests (`mcp`, against the in-process and stdio servers in `tests/support/mcp_server.rs`),
  the exported-span and provider-setup telemetry tests (`otel`, through an in-memory exporter) and the Cedar tests
  (`cedar`). `--all-features` runs them all; `--no-default-features` checks the crate without any.
- Doc examples are compiled doctests; `no_run` marks those that would call a model, and `ignore` only fragments that
  need credentials. The README's Rust blocks compile as doctests too (`ReadmeDoctests` in `lib.rs`).
- Every example in `strands/examples/` declares `required-features` and builds in the gates
  (`cargo build --workspace --examples --all-features`).

## Fixtures

| Fixture                              | Use                                                                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `testing::MockModel`                 | Scripted model: give it assistant turns (text, tool uses, errors, throttles, delays); it emits the stream events                                                                       |
| `testing::HookRecorder`              | Registers for every hook event and records the order they fired                                                                                                                        |
| `testing::test_agent()`              | An `Agent` with a mock model, no printer and empty registries                                                                                                                          |
| `conformance/fixtures/*.json`        | TS-produced wire shapes; round-trip byte-identically                                                                                                                                   |
| `conformance/fixtures/session-tree/` | A TS-written `LocalFileStorage` session tree that `tests/session_interop.rs` restores; `STRANDS_CONFORMANCE_TS=1` also runs `conformance/check-session-tree.ts` on a Rust-written tree |
| `tempfile::tempdir()`                | Storage and session tests                                                                                                                                                              |
| `tests/support/mcp_server.rs`        | A local MCP server (in-memory duplex, stdio through the `mcp_test_server` example, streamable HTTP and legacy SSE)                                                                     |

## Rules

- Async tests use `#[tokio::test]`. Never `block_on` inside a tokio test.
- Never sleep for real. Retry, backoff and timers take an injectable sleeper or clock, or use `tokio::time::pause`.
- Assert wire shapes with `serde_json::json!` literals, not `Debug` output.
- Assert exact error text wherever TS tests or cross-SDK tests check it (`assert_eq!(err.to_string(), "...")`).
- Unit tests make no network calls. Provider unit tests exercise request formatting and response parsing with
  constructed inputs or a local mock server.
- Keep tests deterministic: seed RNGs where jitter is involved, or assert ranges.

## Running

```bash
cargo test --workspace --all-features              # everything, doctests included
cargo test --workspace --no-default-features       # without providers
cargo test -p strands --all-features context_manager # by name filter
cargo test -p strands --all-features --doc         # doctests only
python3 strands-rs/docs/parity-sweep.py --write    # check PARITY.md against the TS specs, refresh its totals
```

## Parity map

[PARITY.md](PARITY.md) tracks how close each strands-ts spec file is to fully ported, unit (`src/**/__tests__/`) and
integration (`test/integ/`). It goes away once the in-scope specs have nothing left to port; lasting differences
belong in [DIVERGENCES.md](DIVERGENCES.md). A section has only these fields:

```markdown
### `src/vended-tools/edit/__tests__/edit.test.node.ts`

- Rust tests: `strands/src/vended_tools/edit.rs`
- Ported / total: 27 / 30
- Not ported yet: "rejects a path whose parent segment is URL-encoded"
- Won't port: "bound sandbox does not require context" and "unbound sandbox requires context" (a Rust tool always has
  a context)
```

- `Rust tests`: the files that hold the port.
- `Ported / total`: TS cases with a Rust test of the same intent, over all TS cases (an `it.each` table counts once).
  An out-of-scope spec says `out of scope` and gives a `Reason`, linking the RFC decision
  (`team/designs/0022-rust-sdk.md`) where there is one.
- `Not ported yet`: the TS case names still to port, grouped by feature when there are many. When few cases are
  ported, `every case except "..."` names the ported ones instead.
- `Won't port`: the TS case names Rust can't or won't have, with one short reason per group.

Leave out anything else: how a Rust test is built (a comment in the test, if it matters), Rust-only tests, and which
Rust test ports which TS case (the Rust test keeps the snake_case TS name, so a search finds it). Rename a Rust test
whose name has drifted from its TS case instead of recording the mapping.

Counts follow strands-ts in the same checkout; there is no pinned TS commit. After porting, run the sweep from the repo
root:

```bash
python3 strands-rs/docs/parity-sweep.py --write
```

It needs only Python 3 and reads `strands-ts` in this checkout (or `--ts-root`/`$STRANDS_TS_ROOT`). For each section
it prints a `stale:` line when the section's total differs from the TS case count, and a `warning:` line for a TS spec
with no section. Recount the sections your change touches, so TS cases added since they were last counted go into the
total and the ones still missing are listed under `Not ported yet`. Leave the other listed sections to whoever next
ports them. Don't add notes about cases being "not counted". When a total deliberately differs from the sweep's count
(`it.each` rows counted one by one, a looped case counted per run), add ` (hand count, N call sites)` after it, with N
the count the sweep reports; the sweep then lists the section as stale when N changes.

The sweep exits 1 on mistakes in PARITY.md: a spec with two sections, a malformed count, ported above total, ported
below total with neither `Not ported yet` nor `Won't port`, an out-of-scope section with no `Reason`, or a field the
format doesn't have. `--harness` checks [`harness-rs/docs/PARITY.md`](../../harness-rs/docs/PARITY.md) against
`harness-ts/test` the same way. CI runs both on PRs that touch either map or the TS specs they count. `--write`
refreshes the totals at the top of the file.
