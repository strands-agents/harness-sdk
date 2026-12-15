# Strands Software Factory: Automated Triggers and Code Review

**Status**: Proposed

**Date**: 2026-12-09

## Decisions

1. Humans keep two gates: triage decides what we do, and review, merge, and release decide what ships. The software factory does everything in between.
2. Strandly pre-triages every new issue, and a human still makes the triage call.
3. Triaged bugs, small fixes, docs follow-ups, cross-SDK ports, and security reports start agent work automatically.
4. Required human approvals follow the risk of a change and who wrote it: zero or one, plus API bar raising for public API changes.
5. An agent's approval never counts as a human's.
6. A tenured maintainer's ordinary PR, or an agent PR one started, merges without a second reviewer when the review agent is green. Newer maintainers keep one required review.
7. One required check enforces the approval rules and replaces the blanket CODEOWNER approval, once our security reviewers agree.
8. A circuit breaker adds an approval back to any tier whose follow-up-fix rate rises.
9. Ports merge with no extra approval when they match the source PR apart from existing divergences and language idioms, and the shared conformance tests pass. Divergences that users would notice go to maintainers.
10. PRs stay small, and unrelated work becomes a new issue instead of a bigger PR.
11. Review loops run up to 20 rounds, and agents escalate only hard-to-undo choices.
12. The review agent improves against a benchmark built from our own PRs, which gates every change to it, including changes it proposes for itself.
13. The build work runs in parallel, and we open less-reviewed merging at three checkpoints: docs and dependencies, then ports, then bug fixes and ordinary changes.
14. Release automation, specs, v2 on a TypeScript reference, and Lean run alongside. Only conformance tests gate a checkpoint, the one for ports.

## Overview

When agents write most of the code, the expensive question stops being "how do we build this?" and becomes "should we build this at all, and did we build it right?" This proposal puts human attention on those two questions and hands the rest to automated software development, which we call the Strands software factory. It's a process, not a single system. Its agents run on Strands Factory, the runtime Strandly already uses, but the two are separate efforts.

We keep two gates:

1. **Triage decides what we do.** A human decides whether an issue belongs in the SDK, fits our vision, and is worth doing. A spec approval, when the work needs one, is part of this gate. It matters more now, not less: once implementation is cheap, every "yes" at triage turns into code, ports, docs, and maintenance. Strandly does the legwork first. It reproduces the issue, checks that it's valid, finds duplicates, and flags prompt injection, so the maintainer decides with context in hand.
2. **Review, merge, and release decide what ships.** A human clicks merge and approves each release. How much review a PR needs depends on what it changes and who wrote it. An agent's approval never counts as a human's.

Everything between the gates belongs to the software factory: breaking work into issues, implementing, self-checking, review rounds, ports, docs follow-ups, and release busywork. Kiro's factory team landed on the same shape: triage settles what to do, so no PR gets opened "wondering whether to do it at all", and the factory "asks for a person only where one is needed."

## Problem

Review is our bottleneck, and the review we do goes to the wrong places. How many approvals a PR gets depends on who wrote it, not what it changes. In a 452-PR sample, agent-authored PRs got two or more human approvals 71% of the time. Maintainer PRs got that 10% of the time. PRs touching public API, CI, release, or security paths got it 17% of the time, less often than ordinary changes (24%).

Meanwhile the work that's easy to verify waits. Ports are our slowest PRs to merge, yet none of the 50 we merged this quarter had a detected follow-up fix. Docs updates, small fixes, and release follow-ups still wait on a human to start them, even though they're mechanical once the source change lands.

### Current State

Numbers cover 2026-09-10 to 2026-12-09: 1,871 harness-sdk PRs, and 1,510 PRs across 11 other public repositories, including `strands-labs/strands-decider`.

- **Authoring is partly automated.** `strandly-the-agent` wrote 21.5% of merged harness-sdk PRs.
- **Review is human-gated and noisy.** The `main` ruleset requires one CODEOWNER approval and `CI Gate`. `bot-pr-review-gate.yml` (two approvals for bot PRs) and `api-review-label.yml` run but aren't required, so they don't block anything. The Strands Command reviewer re-reviews every push, including merges from `main`. In box and shell it requests changes at the same rate on every tier (26%, 28%, 30% of verdicts).
- **The backlog is external.** As of 2026-12-09, 279 of 425 open harness-sdk PRs come from external contributors, and 189 of those are older than 30 days. Half of external PRs close without merging.
- **Ports are safe but slow.** Median 81 hours to merge against 32 for other code, and changes requested on 28% of 18 sampled. None had a detected follow-up fix.
- **Releases are manual.** Each release takes eight `workflow_dispatch` runs, a hand-merged changelog PR, and a manual docs deploy. We write Homebrew formula bumps by hand.
- **Reverts are rare.** None landed on `main` in any repository this quarter. 49 merged PRs had a detected follow-up fix within 14 days (26 in harness-sdk, 23 elsewhere, both lower bounds).

## Proposal

The software factory does the work between our two gates, and we change code review so humans spend attention only where it counts. Here's what changes:

| What | Today | Proposed |
|---|---|---|
| New issues | Wait for a maintainer to read and reproduce them | Strandly pre-triages every issue: it reproduces the problem, checks validity, finds duplicates, and flags prompt injection. It notifies maintainers on Slack or Discord about high-priority issues. A human still triages |
| Bugs and small fixes | Wait for someone to pick them up | Once triaged and labeled, an agent opens the fix with tests and proof it works |
| Security reports | Handled by hand | A report becomes a private fix PR and a Slack or Discord ping to maintainers, never a public issue |
| Ports | Daily parity batch; slowest PRs to review (81 h median) | A merge in one SDK opens ports in the others, which merge through a fast lane |
| Docs | A follow-up when someone remembers | A merge that changes public behavior opens the docs PR |
| Stale external PRs | 189 open longer than 30 days | An agent summarizes each one and recommends land or close |
| Review | One CODEOWNER approval for everyone, two gates that don't block, and a noisy bot | Required approvals follow risk and author (zero or one, plus API bar raising), enforced by one check. PRs stay small, review loops stay bounded, and the review agent improves against a benchmark built from our own PRs |

Three rules hold everywhere. Humans keep triage and the merge and release click. An agent's approval never counts as a human's. PRs stay small enough for a person to hold in their head.

Below, Triggers covers how the automated work starts, and Code Review covers how it gets checked. Repository Updates covers the supporting changes: release automation, specs, conformance tests, v2, and Lean. Those make more of this safe to automate, but none of them blocks it. Keeping today's process is the only alternative, and it doesn't scale with how much code agents now write.

### Triggers

Every row in the table above is an event that starts Strandly on Strands Factory: an issue opening, a label, a merge, a security report, a schedule. Each trigger runs with a spend cap per run and per day, and each repository caps how many agent PRs can be open at once. Issue and PR content is untrusted input, so it never widens what the agent may do. When pre-triage finds something worth sharing, it posts one short comment a human can read, with the agent's full findings collapsed in `<details>`. Even when it posts nothing, the maintainer who picks up the issue gets its context. An auto-triggered PR has no human requester, so review treats it more strictly than work a maintainer started.

The new-work triggers are 32% of the merged PRs humans authored in harness-sdk this quarter, but only 3.4% of the lines they changed. What we get back is fewer context switches, not authoring time.

### Code Review

#### Required approvals follow risk

Every PR gets a tier based on what it changes. Deterministic path rules and a per-repository rubric set the tier. An LLM classifier can raise a tier but never lower it, because path rules miss security changes without obvious names (#6254, symlink hardening, came out T1).

| Tier | What lands here | Share of merged harness-sdk PRs |
|---|---|---|
| T0 | Docs only, tests only, dependency patch and minor bumps, bot changelog and release chores | 24% |
| T1 | Ordinary fixes and features | 48% |
| T2 | Public API, CI, release, auth, credentials, sandbox, model-provider request shaping, and very large diffs | 28% |

The tier and the author together set how many human approvals a PR needs. The author's own approval doesn't count, but the person who merges can be the approver:

| Author | T0 | T1 | T2 |
|---|---|---|---|
| External contributor | 1 | 1 | 1 |
| Tenured maintainer | 0 | 0 | 1 |
| Newer maintainer | 0 | 1 | 1 |
| Agent, started by a tenured maintainer | 0 | 0 (the requester merges) | 1, not the requester |
| Agent, started by a newer maintainer | 0 | 1 | 1, not the requester |
| Agent, auto-triggered | 0 | 1 | 1 |
| Dependabot | 0 with a `safe` dependabot-review verdict | 1 | 1 |

A tenured maintainer is one who has maintained long enough to be aligned with how the team works. Newer maintainers keep one required review on T1 until they get there. Public API changes also need API bar raising. If the approver is an API bar raiser, that one approval covers both. CI and release changes always need a human other than the author. One required check enforces the table, counting only human approvals on the current commit. With it in place, the ruleset's own approval count drops to zero and the two gates that never blocked go away. A human still decides every merge, which keeps us inside the AI Usage Policy.

A circuit breaker watches how often each tier needs a follow-up fix: today 0.4% for T0 and about 2.3% for T1. If a tier drifts above its baseline, it needs one more approval until we understand why. A maintainer audits a sample of zero-approval merges each week.

#### Ports get a fast lane

The source PR already settled the API and developer experience, so a port shouldn't be reviewed as new design. Path rules put 20 of 50 ports in T2 only because adding the same API in another language touches export files and makes a big diff. A port is rarely a straight copy. The SDKs already diverge in places, and each language has its own idioms, so the agent accounts for those as it ports. A port merges with zero extra approvals when the source PR is merged and reviewed, the port matches it apart from those existing differences, its tests pass, and the shared conformance tests pass. When a port has to keep, close, or add a divergence that changes behavior users would notice, the agent notifies maintainers, and the port gets normal review. Anything else that doesn't fit the lane falls back to the normal table too.

The port lane depends on the conformance tests, so it opens at the ports checkpoint, once they exist. Without them, the agent ports both the code and the tests, so it can port both the same wrong way. Spotify ranks that as the worst failure of its background agents: a PR that passes CI and is functionally wrong.

#### PRs stay small, and loops stay bounded

A PR a person can't hold in their head doesn't get reviewed, it gets skimmed. Agents keep PRs to a few hundred lines of non-test source. Past that budget, they split the change into stacked PRs or explain why it can't be split. When an agent spots unrelated work, such as a neighboring bug or a refactor it wants, it files an issue instead of growing the PR. The review agent flags scope creep as a finding. Spotify's LLM judge vetoes about 25% of its agent sessions, mostly for exactly this.

Agent-to-agent review loops get to converge rather than hit an early cap. The review agent re-reviews only the new diff, skips pushes that only merge `main`, and never repeats a finding. The authoring agent settles reversible choices itself and states the choice and the alternative at the top of the PR. It escalates only choices that are hard to undo: public interfaces, persisted data, and security behavior. Kiro's factory tried escalating whenever review rounds stopped converging, and work stalled. A guard of 20 rounds, plus the spend cap, stops a runaway loop. One Anthropic PR ran more than 50 rounds overnight, mostly re-flagging old code.

#### A review agent that improves over time

The review agent gets quieter first. It posts one review per commit, with the summary and inline comments together. It drops style and nit findings, and saying nothing is a fine result. It scales with tier: a light pass on T0, and on T2 parallel bug hunters plus a verifier that has to cite `file:line` evidence before anything posts. Every review ends with a verdict and a risk line, as box and shell already do. The same agent runs on devtools and evals. devtools has no reviewer today, even though 15 of its 23 PRs this quarter were security-sensitive.

The review agent moves from Strands Command into Strands Factory, so one self-contained system triggers, authors, reviews, and follows up end to end, and improvements ship in one place. Reviews still run in a fresh context, separate from the agent that wrote the code, because a reviewer that doesn't share the author's context catches what the author talks itself past. The gating Strands Command does today carries over: PRs from people without triage access, and drafts, still wait for a maintainer before the agent runs on them.

**A benchmark built from our own PRs.** We measure the review agent against our history instead of tuning it by feel. Cases come from four sources:

- **Bugs that shipped.** PRs that later needed a follow-up fix. The review agent should have caught the bug.
- **What humans caught.** Findings from human review comments, verified as real issues. In an early sample of 72 human comments on 15 PRs, the bot raised the same issue twice and partly raised it nine more times. That gap is what we want to close.
- **Planted bugs.** Known defects injected into real diffs, so we control the ground truth.
- **Clean PRs.** Merged PRs with no later fix, used to measure noise.

Each case replays the review at the PR's original commit. We score how many must-catch issues the agent finds and how much noise it adds on clean PRs, using a frozen LLM judge that humans spot-check. Cases split by time, and the newest slice is held out. Every change to the review agent has to hold or beat its held-out score before it ships: a new prompt, model, skill, or a change the agent proposes for itself through recursive self-improvement. The held-out set is what keeps self-improvement from overfitting to its own tests. Every new miss that a human catches in review becomes a case automatically, so the benchmark grows with use. In production, we also track the share of the agent's findings that get fixed before merge.

The benchmark runs on Harbor or Strands Evals, whichever fits. Harbor fits running the review agent as a task in a sandbox with the repo checked out at the right commit, many trials in parallel, and results we can query later. Strands Evals fits the judging: evaluators, LLM judges, and experiments that compare variants. The likely shape is Harbor tasks scored by Strands Evals judges. We'll settle the details when we build it.

### Tradeoffs

**Pros:**

- Human attention goes to triage and to risky changes: design, public API, security, and external contributions.
- Ports, docs, and fixes stop waiting on someone to start them.
- The gates we think we have become gates we actually have.
- Every reduction in review comes with a measured rollback trigger, and every review agent change comes with a score.

**Cons:**

- Maintainer T1 PRs merge without a second human. We're betting the review agent plus the circuit breaker catches what a second human would. Follow-up fixes are rare enough (about 2.3% in T1) that it takes a while to know whether the bet is paying off.
- The approval check becomes a single point of failure for merge policy, so changes to it are T2.
- The port lane waits for the conformance tests, so ports keep normal review until the ports checkpoint.
- Agent spend goes up. Caps bound it, but they don't remove it.

## Repository Updates

These change what lives in the repository rather than how the software factory runs. It works without them, but each one makes more of it safe to automate.

### Release automation

One workflow replaces the eight per-package release runs. It proposes versions, runs integ tests and evals, drafts release notes with examples it has run, and stops for one human approval. Then it publishes, merges the changelog, smoke-tests fresh installs from PyPI and npm, and opens downstream PRs (Homebrew tap, harness CLI, docs, samples). If the smoke test fails, it opens a rollback issue and pages the releaser. We also lock every release tag prefix and pin devtools actions to a commit, as shell already does.

### Specs

Each area gets one short spec page, mostly tables of states, transitions, and invariants, with an index linking them. Implementation PRs point at the spec section they implement, and the review agent checks code against it. A weekly job turns recurring review comments into spec lines, rules, or lints. Spec edits don't need a separate human gate. The review agent decides when a spec change is big enough to ask a person, the same way it escalates any hard-to-undo choice. Box shows why the pages stay short. Its two decision logs reached about 55,000 words, its agent guidance hit 11,500 lines before #696 cut 5,000, and its own README says the docs lag the code.

### Conformance tests shared across SDKs

One set of scenarios, written once and run against every SDK with a scripted fake model. Each checks the behavior that drifts today: hook and event order, what gets sent to the model, retries and interrupts, and final state. An SDK can lag on a known list without breaking CI. Tests written separately in each language can't catch divergence. `strands-rs/conformance` only checks data shapes, and Python isn't in it. The port lane requires them, so they have to exist before the ports checkpoint.

### v2 on one TypeScript reference

We rebuild every SDK on TypeScript's behavior, as one workstream. First, TypeScript catches up on the Python-only features we want to keep, worked in parallel through the port lane. Then we freeze it, record its behavior as the first conformance tests, and port Python v2 against them module by module. Python keeps its idioms (`@tool`, sync calls, keyword arguments), as design 0022 did for Rust. v1 takes fixes only while this runs, and the last 1.x release carries deprecations and a migration guide. 47 directional `[PORT]` items are open today (30 Python to TypeScript, 17 the other way), and Rust already uses TypeScript as its reference. This is also the biggest job the port lane will see, which makes it the best test of the factory.

### Lean model of the loop core

After the specs and reference tests exist, we model the pure loop core in Lean and have agents prove its properties. Every SDK is then checked against that model through the same conformance tests. Agents now prove Lean obligations well: Claude Code with Opus 5 solves all 100 tasks in a VeriSoftBench subset ([arXiv 2610.00885](https://arxiv.org/html/2610.00885)). That benchmark supplies the theorems, though. Writing the right theorems and tying one model to three SDKs is the hard part. Cedar points the same way: proofs found 4 bugs, and testing against its Lean model found 21.

## Smaller Improvements

These aren't core to the proposal, but they remove daily friction and make the rest work better.

- **Test and CI hardening.** Between 2026-11-25 and 2026-12-09, 171 of 952 `CI` runs on harness-sdk were re-run, and 108 of those passed with no code change. We measure the flake rate, then fix or quarantine flaky tests. This comes before we enforce the approval rules, because fewer human approvals only pays off if a green run means something.
- **PR babysitting.** An agent keeps open PRs mergeable. It resolves merge conflicts, retries a known flake once, and files flaky tests as issues. A merge queue tests each PR against the latest `main`, and a push that only resolves conflicts keeps its approvals.

## Developer Experience

For a maintainer, a normal day looks like this.

You merge a Python feature. Within the hour, Strandly opens the TypeScript and Rust ports. Each one shows the API mapping, the test mapping, and passing conformance tests, and the approval check reports something like this (illustrative):

```
review-gate: port lane, 0 additional approvals required
  source: #7012 (merged, reviewed)
  api mapping: 4/4 symbols match, 0 new
  tests: 23/23 source tests mapped, integ green
```

You skim it and merge.

A new issue arrives overnight. By morning, Strandly has reproduced it, linked a likely duplicate, and pinged maintainers on Slack because it affects Bedrock streaming. You read its comment, ask one question, and label it for an agent. The fix PR follows.

For an external contributor, little changes. They still get a human reviewer. They get a quieter first-pass review sooner, and if the PR goes stale, a summary that helps a maintainer land or close it.

## Rollout

The build work runs in parallel. What we sequence is how much merges with less review. We open that one kind of change at a time, at three checkpoints, so the team isn't absorbing everything at once. Until a checkpoint opens a kind of change, it keeps today's review: one human approval.

**Tasks, all in parallel:**

- Test and CI hardening, and PR babysitting
- The approval check
- The review agent, moved into Strands Factory, with its prompts benchmarked against our past PRs
- Triggers: issue pre-triage, docs follow-ups, ports on merge, agent bug fixes, and private security fixes
- Conformance tests, and TypeScript catch-up toward v2
- Release automation
- Lean, once specs and v2's reference tests exist

**Checkpoints:**

| Checkpoint | What starts merging with less review | Opens when |
|---|---|---|
| 1. Docs and dependencies | Docs-only and test-only PRs, dependency patch and minor bumps, and bot changelogs (T0) | CI is green without manual re-runs, the approval check is in place, security has signed off, and the review agent scores well enough on the benchmark |
| 2. Ports | Cross-SDK ports through the port lane | Conformance tests exist, and T0 merges have caused no follow-up fixes |
| 3. Bug fixes and ordinary changes | Agent fixes for triaged bugs, and T1 PRs from tenured maintainers and agents they started | Ports need follow-up fixes no more often than today. From here, the circuit breaker decides |

## Additional Details

<details>
<summary>How other teams do this</summary>

Almost everyone keeps a human on the merge. Agents write and check the code, deterministic CI gates it, and a person approves.

- **Anthropic, Claude Code team** ([Oct 2026](https://claude.dev/blog/solving-code-review-at-anthropic/)). This is the closest model to this proposal. A risk tier based on the change, not the author, sets whether a PR needs zero, one, or two humans. "An agent's approval never counts as a person's." Parallel bug hunters post only after verifiers vote. Loops cap at three rounds. Revert and incident rates are the guardrail. Merged PRs doubled while the share of reverts fell more than 40%.
- **Meta, RADAR** ([arXiv 2605.30208](https://arxiv.org/abs/2605.30208)). Auto-lands low-risk diffs using an ML risk score: 331,000 landed, with a third of the revert rate. The diffs are pre-selected as low risk, which explains part of that.
- **OpenAI, harness engineering** ([Feb 2026](https://openai.com/index/harness-engineering/)). Agents review and merge their own PRs, and recurring agents clean up docs and code. The team calls this irresponsible outside a high-throughput internal setting. Their large `AGENTS.md` "failed in predictable ways", so they cut it to a short table of contents.
- **Stripe, Minions; Spotify, Honk; Uber, uReview; Shopify; Ramp.** All keep human merge. Stripe caps CI retries at two. Spotify's LLM judge vetoes about 25% of sessions, mostly for scope creep. Uber suppresses whole categories of low-value comments. Shopify turns each day's review comments into skill updates.
- **GitHub, agentic workflows.** The agent holds no secrets. Writes go through a separate job with a narrow scope. Each run and each day has a spend cap.
- **Kiro, factory around human attention** ([Nov 2026](https://kiro.dev/blog/software-factory-human-attention/)). Stages run from discover to triage, design, implement, release, monitor, and learn. Each step checks itself and asks a person only when a choice is hard to undo. Escalating every time review rounds stopped converging stalled work, and too many decisions spread across the lifecycle felt like "a homework generator for humans." About 85% of open items already have a PR. Twice as many items wait on required review as on factory-flagged decisions. Main still gets human review on every change, and they're gathering evidence for which kinds of change could skip a reviewer.
- **Kiro Crew** ([Sep 2026](https://kiro.dev/blog/software-factory-1000-prs/)). 1,000 PRs merged in a week, all through CI and review. Issue labels work as the queue, with one session type per label. Permissions are "enforced by the host, not requested politely in a prompt," and the audit trail lives where agents can't edit it. No merge, revert, or failure rates are published.
- **StrongDM.** The one public "no human writes or reviews code" factory. It replaces review with holdout scenarios and has published no quality data.

Patterns we took: tier by change, not author. Agents never approve. Authors attach proof before review. Precision beats recall. Escalate on hard-to-undo choices, not on round counts. Measure outcomes, not reactions. Turn recurring comments into rules. Keep instruction files short.

</details>

<details>
<summary>PR classification method and data</summary>

We classified every harness-sdk PR merged, closed, or open between 2026-09-10 and 2026-12-09, and the same window for every other non-archived strands-agents repository plus `strands-labs/strands-decider`. Type comes from the conventional-commit prefix, labels, and paths. Author class comes from association and write access. Tier comes from path rules. Hand-checks put type at 39/40 and tier at 38/40 for harness-sdk, and tier at 24/30 elsewhere.

harness-sdk merged PRs by type: bugfix 374, docs 193, feature 173, deps 81, port 50, test 39, release chore 30, CI 26, other 37.

Follow-up fixes are lower bounds, because we only detect fixes whose PR body points back at the cause. Approval counts come from a 452-PR subset. Path rules put 61% of box PRs in T2, because nearly every box change touches sandbox or policy paths. That's why each repository gets its own rubric (box already has `.github/strands/pr-risk.md`).

</details>
