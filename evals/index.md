# Strands Evals

Score agent behavior, simulate users and tools, and trace failures to the steps that caused them.

## Check an agent response

Run a deterministic evaluator on a recorded answer. The check passes when the answer contains Paris.

```sh
pip install strands-agents-evals
```

```python
from strands_evals import Case, Experiment
from strands_evals.evaluators import Contains


def replay_answer(_: Case) -> str:
    return "Paris is the capital of France."


case = Case(name="capital", input="What is the capital of France?")
experiment = Experiment(cases=[case], evaluators=[Contains("Paris")])
report = experiment.run_evaluations(replay_answer)
assert report.overall_score == 1.0
```

## Capabilities

- **Measure output and tool use.** Use exact checks for objective criteria and model-based evaluators for qualities such as helpfulness. [Explore evaluators](https://strandsagents.com/docs/user-guide/evals-sdk/evaluators/).
- **Exercise multi-turn behavior.** Simulate how users respond and how tools behave so you can evaluate more than a single answer. [Explore simulators](https://strandsagents.com/docs/user-guide/evals-sdk/simulators/).
- **Trace failures to their cause.** Detect failures in an agent run and inspect the steps that contributed to them. [Explore detectors](https://strandsagents.com/docs/user-guide/evals-sdk/detectors/).

## Content

- [From 60% to 99% task success: Introducing harness optimization in Strands Evals](https://strandsagents.com/blog/introducing-harness-optimization-strands-evals/) (Strands Blog, November 30, 2026): Harness optimization tunes your agent's prompts, tool descriptions, skills and settings against your own tasks. On τ²-bench telecom it raised Claude Haiku 5.5's task success rate from 60% to 99% and cut its token cost per task by 16%.
- [Red team your harness before your customers do, with Strands Evals](https://strandsagents.com/blog/red-team-your-agent-strands-evals/) (Strands Blog, October 26, 2026): Red teaming in Strands Evals 1.7.0 runs adversarial conversations against your agent or harness. Attack a refund agent with GOAT, then check its tool calls, not just the score.
- [Evaluating structured agent output, field by field, with Strands Evals](https://strandsagents.com/blog/structured-output-similarity-strands-evals/) (Strands Blog, October 20, 2026): StructuredOutputSimilarity scores structured agent output field by field with Stickler: deterministic, per-field accuracy with no LLM judge in the default path.

## Start with Strands Evals

- [Run the quickstart](https://strandsagents.com/docs/user-guide/evals-sdk/quickstart/)
- [See how evaluation works](https://strandsagents.com/docs/user-guide/evals-sdk/how-evaluation-works/)
- [Run evaluations from the CLI](https://strandsagents.com/docs/user-guide/evals-sdk/cli/)
