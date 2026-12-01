# Evals v1.13.0

Released 2026-11-25
Release: https://github.com/strands-agents/evals/releases/tag/v1.13.0 · Package: https://pypi.org/project/strands-agents-evals/1.13.0/

## Features
- tune skills and wrap Python agents in a tunable factory in optimize [cli] (https://github.com/strands-agents/evals/pull/665)
- report the run's cost by role and phase [core] (https://github.com/strands-agents/evals/pull/618)

## Fixes
- detect OpenInference spans by span.kind attribute [tracing] (https://github.com/strands-agents/evals/pull/478)
- cancel the function when an interrupt lands during thread startup [core] (https://github.com/strands-agents/evals/pull/667)
- keep full trajectories and drop attempt spans early [tracing] (https://github.com/strands-agents/evals/pull/606)
- store each transcript message once and drop trajectories from the optimizer's trial records [core] (https://github.com/strands-agents/evals/pull/608)
- give JsonField numbers and booleans typed keys [core] (https://github.com/strands-agents/evals/pull/599)
- compact result.json with transcripts referenced by hash [core] (https://github.com/strands-agents/evals/pull/610)

## Other
- compare a resumed run's effects with a float tolerance [chaos] (https://github.com/strands-agents/evals/pull/673)
- renamed sections (https://github.com/strands-agents/evals/pull/675)
- improved style and cleanups (https://github.com/strands-agents/evals/pull/676)
- move to strands-agents 1.67's context manager and stop using conversation managers (https://github.com/strands-agents/evals/pull/677)
