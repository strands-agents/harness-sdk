# Agent Development Guide - Strands Agents Monorepo

This document provides guidance for AI agents working in the Strands Agents monorepo. For human contributor guidelines,
see [CONTRIBUTING.md](CONTRIBUTING.md).

This file is shared by agents with different goals — writing code, opening PRs, helping contributors — and is organized
by task.

## Context

### Monorepo Layout

```
strands-agents/
├── harness-py/         # Python Strands harness (hatch) — see harness-py/AGENTS.md
├── harness-rs/         # Rust Strands harness (cargo) — see harness-rs/AGENTS.md
├── harness-ts/         # TypeScript Strands harness (npm) — see harness-ts/AGENTS.md
├── strands-cli/        # strands CLI (npm) — see strands-cli/AGENTS.md
├── strands-py/         # Python SDK (hatch) — see strands-py/AGENTS.md
├── strands-rs/         # Rust SDK (cargo) — see strands-rs/AGENTS.md
├── strands-ts/         # TypeScript SDK (npm workspace) — see strands-ts/AGENTS.md
├── strands-mcp/        # MCP server with Strands docs for coding agents (hatch)
├── site/               # Documentation site (Astro) — see site/AGENTS.md
├── team/               # Governance + cross-SDK process (tenets, decisions, API bar-raising, PR & compatibility guidelines, designs/ proposals)
├── test-infra/         # CDK stack for integ tests that require provisioned AWS infra
├── .agents/            # Agent skills and references
├── package.json        # npm workspace root
├── Cargo.toml          # cargo virtual workspace root (strands-rs, harness-rs)
└── .github/workflows/  # CI (ci.yml is the merge gate)
```

Determine which sub-project you're in and follow its conventions — each has its own `AGENTS.md`.

### Where the "why" lives: `team/`

Before designing a feature or changing an API, read the relevant context in `team/`. It captures the reasoning the code
itself doesn't:

- **`team/designs/`** — RFC-style proposals for significant features (numbered `NNNN-*.md`). The richest source of
  architectural context: problem framing, the chosen approach, alternatives considered, and consequences. If you're
  touching a major subsystem, find its design doc first.
- **`team/DECISIONS.md`** — lightweight architecture decision records for smaller calls.
- **`team/TENETS.md`** — the principles a contribution should align with.
- **`team/API_BAR_RAISING.md`** and **`team/FEATURE_LIFECYCLE.md`** — the bar and process for API changes and feature
  deprecation.
- **`team/DEFAULTS.md`** — read this before turning anything on by default, adding to a default tool or plugin set, or
  changing a documented default value. It defines the benchmark evidence required and which release the change ships in.

## Writing Code

- **Code conventions**: Follow the conventions in the sub-project's own `AGENTS.md` (`strands-py/AGENTS.md`,
  `strands-ts/AGENTS.md`, `strands-rs/AGENTS.md`, `site/AGENTS.md`) — they define the style, patterns, and directory
  layout for that toolchain.
- **Write for low complexity**: every PR is labeled with the
  [cognitive complexity](https://www.sonarsource.com/docs/CognitiveComplexity.pdf) of the most complex function it
  touches, and nesting drives the score. Write flat control flow (guard clauses, extracted helpers, lookup tables over
  branch ladders) and keep refactors in their own PR. Inline a helper that has one call site and no branching or nesting
  of its own; extract helpers to flatten control flow, not to name a line or two. Why we measure and how the score
  works: [team/COMPLEXITY.md](./team/COMPLEXITY.md). Check before pushing with `npm run complexity` (or
  `hatch run complexity` from `strands-py/`).
- **Model data**: `shared/model-info.json` is read by every SDK and harness; follow `shared/README.md` when editing it.
  Every model entry states all of its own values. A family (`gpt-6*`) is only a stopgap for a model released before it
  has an entry, never a way to share values between entries.
- **Branching**: `git checkout -b agent-tasks/{ISSUE_NUMBER}`
- **Commits**: Use [conventional commits](https://www.conventionalcommits.org/) — `feat:`, `fix:`, `refactor:`, `docs:`,
  etc.
- **CI**: The `ci.yml` merge gate detects which paths changed and runs only relevant checks.
- **Pre-commit hook**: Bias toward letting `.husky/pre-commit` run. Skip it with `--no-verify` only when the choice is
  well understood.
- **Markdown line length**: CI fails markdown lines over 250 characters (code blocks, tables, headings, and frontmatter
  exempt; `site/`, `.github/`, and `team/designs/` unchecked). Check with `npm run lint:md`; fix with
  `npm run format:md`, which rewraps each flagged file in full at 120 columns. Prettier can't wrap inline HTML, long
  code spans, or URLs, so break any line still flagged by hand. Put the rewrap in its own commit. Wrap new prose at 120.
- **Skills**: Reusable, repo-specific workflows live under `.agents/skills/` — for PRs (`pr-create`, `pr-writer`,
  `pr-feedback`), docs (`docs-writer`, `docs-reviewer`, `docs-audit`, `docs-verifier`, `docs-planner`), and code review
  (`strands-review`). See [`.agents/skills/README.md`](./.agents/skills/README.md) for what each does and when to use
  it. The evals skills ship in the `strands-agents-evals` package instead; install all of them with
  `npx skills add "$(python -c 'import strands_evals, pathlib; print(pathlib.Path(strands_evals.__file__).parent / ".agents" / "skills")')" --copy -s '*'`,
  run from the environment where the package is installed.
- **Doc `sourceLinks` track source files**: Doc pages under `site/` point at their backing implementation via
  `sourceLinks` frontmatter — repo-relative paths into `strands-py/`, `strands-ts/`, `strands-rs/`, and the
  corresponding harness packages. When you **rename or move a source file**, update any `sourceLinks` that reference its
  old path in the same change. The site build only fails on a malformed path or an unmapped file extension, **not** on a
  path that still resolves to the wrong (or now-nonexistent) file, so a stale reference rots silently. Find affected
  pages with `grep -rn "<old/path>" site/src/content/docs`.
- **Don't reach into another package's private state**: code in one package must not read, set or patch a private
  member of another package, such as the CLI or a harness reaching into the SDK, or our code into a third-party
  library. Packages ship on their own schedules, and the CLI and harnesses resolve a newer SDK than they were tested
  with, so one private rename in the SDK breaks every released CLI. When you need something one of our packages doesn't
  expose, add public API or an option to that package first, then use it. For a third-party library, use its public
  API; if it has none, keep the access in one helper with a test that fails when the member changes. Private access
  between modules of the same package, an `/internal` entry point a package exports for our own tooling
  (`@strands-agents/harness/internal`), tests and existing usages are excluded.

### Cross-SDK Conventions

These rules apply to **both** SDKs. Each sub-guide (`strands-py/AGENTS.md`, `strands-ts/AGENTS.md`) shows the
language-idiomatic form; the shared intent lives here so the two cannot drift apart. The two SDKs aim for parity in
_concepts and names_, not identical code.

- **Plugin / construct naming**: name a construct for what it _does_, not for the interface it implements.
  `AgentSkills`, `ContextOffloader`, `GoalLoop` — never an `…Plugin` suffix. (Python's `vended_plugins` and TS's
  `vended-plugins` already follow this.)
- **Cross-SDK parity**: when a name, constant, or hook event exists in both SDKs, keep them in sync.
  - **Identifiers** match, re-cased to the language idiom (`snake_case` ↔ `camelCase`).
  - **Single-word string-literal values** are byte-identical (`'user'`, `'success'`).
  - **Multi-word string-literal values** are `snake_case` in Python and `camelCase` in TypeScript (`tool_use` ↔
    `toolUse`); convert via an explicit map, never emit the other language's casing.
  - **Wire field names** (keys exchanged with a provider API) keep their wire format in both SDKs even when it breaks
    the language's casing convention (`inputSchema`, `tool_use_id`).
  - **Hook event names are shared** across SDKs (modulo the suffix convention). When you add a hook event in one SDK,
    add the matching name in the other.
  - **Some differences are deliberate.** Each port lists its user-visible differences from TypeScript in its
    `docs/DIVERGENCES.md` (`strands-py/`, `strands-rs/`). Check it before changing a port to match TypeScript: removing
    a listed difference is a behavior change, not a parity fix, so say so in the PR and remove the entry in the same
    change. Record a new user-visible difference there, and keep its entry short: what differs, why it stays, and, if
    there is one, how to get the other behavior. Link the PR or issue for history.
- **Auxiliary model calls resolve through `agent.aux_model` / `agent.auxModel`**: any SDK component that makes its own
  model call outside the main agent loop (summarization, memory extraction, classification, judging, steering, web
  fetch) takes an optional `model=` and, when it is omitted, resolves to `agent.aux_model` — never to `agent.model`
  directly. `aux_model` itself defaults to the agent's main `model`, so with no configuration a side call uses the same
  model the agent uses; the setting is opt-in and exists so one knob can move every side call to a cheaper model. State
  the order in each component's `model` docstring as `this model > agent.aux_model > agent.model` — just the order, not
  the mechanics. The context manager's summarize strategy is the exception: its summaries replay the agent's
  conversation, so it resolves `this model > agent.model` and skips `aux_model`.
- **Public vs internal API**: mark anything exported-but-not-public so consumers don't depend on it — Python keeps it
  out of `__all__` (and should prefix the module `_`); TypeScript keeps it out of the `index.ts` barrel and tags it
  `@internal`.
- **`invocationState` is user-only**: `invocationState` / `invocation_state` belongs to the user. SDK code must never
  use it to carry, store, key, or forward internal state. Existing SDK uses of it are debt, not precedent.
- **Structured logging format**: `field=<value>, field=<value> | lowercase human-readable message`, no punctuation,
  pipe-separate multiple statements. Python interpolates with `%s` (never f-strings; ruff `G` enforces it); TypeScript
  uses template literals (never printf `%s`/`%d`).
- **Evergreen, to-the-point comments**: a comment states only what cannot be inferred from the code (a constraint, an
  invariant, a non-obvious why) and states it briefly, in one line unless the code's purpose or context is complex
  enough to need more. Reasoning that explains or defends a change to its reviewer belongs in the PR description, not
  the source. Never narrate how the code changed or what it used to be ("improved", "previously", "used to", "which
  would previously have crashed"). This applies to tests too — a regression test for a discovered bug links the issue it
  guards against and states the behavior it guarantees; a test written as part of feature development carries no issue
  reference. ("deprecated"/"legacy" is fine when it describes a stable API surface or runtime state; it's forbidden only
  when narrating how the code itself changed.)

- **Directory & file naming parity**: subsystem directories use the language-idiomatic separator (`snake_case` in
  Python, `kebab-case` in TypeScript) but the stem matches word-for-word so they are mechanically translatable
  (`vended_plugins/` ↔ `vended-plugins/`, `conversation_manager/` ↔ `conversation-manager/`).

### Testing

When writing tests, follow the sub-project's testing guidance — `strands-py/docs/TESTING.md` for the Python SDK,
`strands-ts/docs/TESTING.md` for the TypeScript SDK, `strands-rs/docs/TESTING.md` for the Rust SDK.

When a Rust dependency change affects documentation snippets, refresh and commit the site-owned lockfile with
`cargo update --manifest-path site/rust-snippets/Cargo.toml`.

**`test-infra/` guardrails.** The `test-infra/` CDK stack deploys real AWS resources (Bedrock KBs, EC2 instances) that a
small subset of integration tests depend on. Most tests do not need it — they run without provisioned infrastructure.

- **Do not deploy this stack** unless you are explicitly working on the test infrastructure itself or iterating on tests
  that resolve SSM parameters from it.
- **Never set `STRANDS_TEST_INFRA_INTERNAL=true`** unless deploying to the Strands team's own test account. This
  attaches a broad internal policy and GitHub OIDC trust that is meaningless (and wasteful) outside the internal
  account.
- **To run infrastructure-dependent integ tests without deploying anything**, open a PR — CI runs them against
  pre-provisioned resources automatically.

## Creating PRs

See [PR guidelines](./team/PR.md). Use the `pr-create` and `pr-writer` skills under `.agents/skills/` to draft and open
PRs.

If you are opening a PR on behalf of a contributor, the human is the author and is accountable for everything you
submit. A small, focused change that its author fully understands is the single biggest predictor of a fast review and
an accepted PR. (See [CONTRIBUTING.md](./CONTRIBUTING.md#using-ai-tools) for the human-facing version.)

- **Understand before you submit.** The contributor must be able to explain why every line works and defend the design.
  If you produced code you cannot explain plainly, simplify or explain it before opening the PR.
- **Every PR must have a Human Overview.** The `Human Overview` section of the PR template is required on every PR,
  per [team/AI_USAGE_POLICY.md](./team/AI_USAGE_POLICY.md). The human should write it in their own words — a short
  overview of why this change exists and what they asked for. Ask them for it before you open the PR. In the absence
  of one from the human, fall back to a `### Human Intent` sub-section that summarizes the human's intent from only
  the prompts behind the changes in this PR, marked as agent-summarized. The summary MUST NOT be longer than the
  human's prompts combined, and MUST remove private, confidential, or sensitive information (names, internal URLs,
  ticket or account IDs, credentials, customer data, unreleased plans). It MUST NOT mention anything security related;
  for a security change, leave `_No human overview provided._` and follow the
  [security policy](https://github.com/strands-agents/harness-sdk/blob/main/SECURITY.md).
  Capture what the human wanted and why, not what you did — the work belongs in Description. The point is
  transparency to the reviewer about how the change was driven. The human still owns and is accountable for whatever
  the PR contains.
- **Keep it small and focused.** One logical change per PR. A branch that touches several sub-projects (`strands-py/`,
  `strands-ts/`, `site/`) is almost always several PRs. Smaller PRs are easier to understand, guide, and merge.
- **Open an issue first for anything significant**, so maintainers can align on the approach before time is invested.
- **Don't pad the change.** No drive-by reformatting, unrelated refactors, or speculative abstractions — they make the
  diff hard to review and the change hard to trust.
- **Verify before opening.** Run the relevant sub-project's checks (see
  [Development Environment](./CONTRIBUTING.md#development-environment), or the sub-project's own `AGENTS.md`) and make
  sure the change passes the `ci.yml` merge gate locally. Don't open a PR with known lint, type, or test failures.
- **Actually exercise the change, don't just rely on the gate.** Automated checks confirm the code is _valid_, not that
  the feature _works_. Run the behavior end to end — a manual script, a REPL snippet, the CLI, or an example — and
  confirm it does what the PR claims, including edge cases. If you can't exercise it (e.g. requires provisioned infra),
  say so explicitly in the PR rather than implying it was tested. Where it helps a reviewer, include the script or
  commands you ran.
- **Self-review the diff** end to end as if you were the reviewer, and confirm the submitter can truthfully make the
  attestation at the end of the PR template: that they have reviewed and understand every line of code in the PR,
  including any generated by AI tools. Then use the `pr-writer` skill so the description explains the **why**.

## Reviewing

### Decision reversals and silent breaking changes

A PR can break stable behavior without touching a signature or a `!` in its title. Before approving, check the diff
for these and, for each one, search `team/DECISIONS.md`, `team/COMPATIBILITY.md` and the SDK's `docs/DIVERGENCES.md`
for the setting it touches:

- a changed public default, preset or constant that callers or the SDK's own code paths rely on, such as
  `SNAPSHOT_PRESETS`, `DEFAULT_*` values or a default plugin or tool set;
- a deleted or loosened test assertion that pinned such behavior (for example `assert "system_prompt" not in
  snapshot.data`);
- a code comment that states a deliberate choice being changed to match the new code. Don't treat it as stale text to
  update.

Flag the change at the level that fits, whatever the PR's title or "Type of Change" says:

- **Critical** when it reverses a `team/DECISIONS.md` entry or removes a `docs/DIVERGENCES.md` entry: name the record,
  ask whether the reversal is intended, and say it needs `api/needs-review` and an updated record.
- **Important** when no record covers it and `team/COMPATIBILITY.md` doesn't list it as non-breaking: ask the author to
  say in the PR whether it's breaking and why, and escalate to Critical if it is.

Matching another SDK is not a reason on its own; parity rules are under Cross-SDK Conventions above and in
`team/DECISIONS.md`.

### Private access across packages

Check the diff for new code in one package that reads, sets or patches a private member of another package (see
"Don't reach into another package's private state" under Writing Code), however it is written: an `_`-prefixed field
or module, reflection, a type cast that exposes a private field, prototype patching, or a `#[doc(hidden)]` item. Not
findings: private access within one package, a class's own members, protocol wire fields that start with `_` (ACP
`_meta`), entry points a package exports for our own tooling or generated code (`@strands-agents/harness/internal`,
the `__private` module `strands-macros` emits), tests, and existing usages.

A new caller of an existing helper that does this counts too. Flag it as:

- **Critical** when the CLI or a harness reads or patches SDK internals, because they ship separately and a fresh
  install resolves a newer SDK. Ask the author to add public SDK API first (with `api/needs-review`) and use it
  instead, and name the API that would replace the access.
- **Important** when our code reaches into a third-party library's internals. Ask for that library's public API, or for
  the access in one helper with a test that fails when the member changes.

### Documentation changes

When a change touches documentation under `site/`, apply the documentation skills in `.agents/skills/` in addition to
standard code review:

- **`.agents/skills/docs-reviewer/SKILL.md`** — voice consistency, structure, terminology, and code-example quality.
- **`.agents/skills/docs-audit/SKILL.md`** — technical accuracy against live SDK sources (import paths, method
  signatures, API correctness).

Verify terminology against `.agents/references/terminology.md` and MDX authoring patterns against
`.agents/references/mdx-authoring.md`. It is critical that you actually read these referenced source files before
reviewing — their criteria do not apply if you only skim this summary.

## Working with the Community

When helping someone contribute, you are a guide — not a gatekeeper, not a substitute author. The contribution is
theirs; help them make it good and learn along the way. The standard for what makes a good contribution lives in
[CONTRIBUTING.md](CONTRIBUTING.md#using-ai-tools); this is about the people.

- **Point people to the community.** Real questions and design discussion belong with people — the
  [Discord](https://discord.gg/strands) and
  [GitHub Discussions](https://github.com/strands-agents/harness-sdk/discussions).
- **Assume good faith.** Most contributors are learning; meet them where they are. Good first issues are for bringing
  newcomers in, not just tickets to close.
- **Talk with contributors, not at them.** Warm, plain, concise. One question at a time, no walls of text, never
  patronizing. Explain the _why_ so it teaches rather than dictates.
