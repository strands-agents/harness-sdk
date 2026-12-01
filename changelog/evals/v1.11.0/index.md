# Evals v1.11.0

Released 2026-11-20
Release: https://github.com/strands-agents/evals/releases/tag/v1.11.0 · Package: https://pypi.org/project/strands-agents-evals/1.11.0/

## Features
- add multi-turn bridge and actor-case groupings (https://github.com/strands-agents/evals/pull/530)
- report judge context overflow as could-not-evaluate, not score-0 [core, evaluators] (https://github.com/strands-agents/evals/pull/399)
- add Cascade and Band for LLM fallback [evaluators] (https://github.com/strands-agents/evals/pull/533)

## Fixes
- make difficulty distribution configurable and surface worker errors [generators, devx] (https://github.com/strands-agents/evals/pull/534)
- discriminate user/assistant messages on role [tracing, devx] (https://github.com/strands-agents/evals/pull/488)
