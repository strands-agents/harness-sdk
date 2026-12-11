# Evals v1.13.1

Released 2026-11-25
Release: https://github.com/strands-agents/evals/releases/tag/v1.13.1 · Package: https://pypi.org/project/strands-agents-evals/1.13.1/

## Features
- report one anonymous event per invocation [cli] (https://github.com/strands-agents/evals/pull/672)
- save runs under optimization/runs in the working directory [core, devx] (https://github.com/strands-agents/evals/pull/680)
- ask for the max rollouts and leave steps unlimited by default in optimize [cli] (https://github.com/strands-agents/evals/pull/681)

## Fixes
- show optimizer runs' real status, and keep the Runs tab in a folder with none [cli] (https://github.com/strands-agents/evals/pull/682)
- count every rollout of an optimization run, the baseline and the end phase included (https://github.com/strands-agents/evals/pull/683)
