The optimizer picks whatever scores best on the objective you give it, within the constraints you set and the budget you allow. This page covers how to say what “better” means, how to rule candidates out, and how much a run costs.

## Metrics you can optimize

A metric is either an evaluator from your experiment or a usage number measured from the agent’s traces.

-   **Evaluators**, by name with or without the `Evaluator` suffix: `"Helpfulness"` and `"HelpfulnessEvaluator"` are the same metric. An evaluator’s range is its `score_range` attribute, or 0 to 1 when it has none.
-   **Usage**: `tokens`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `model_calls`, and `seconds`. With a factory, these count the agent it built and every agent under it; with a task function, every model call in the trial. They never count the judges.

An unknown name fails when you build the optimizer, before any rollout.

## Choose an objective

Without an objective, the optimizer maximizes the mean of your evaluators, the same number a plain evaluation run reports. To aim at one metric, use `Maximize` or `Minimize`:

```python
from strands_evals.optimization import Maximize

objective = Maximize("Helpfulness")
```

To trade two things off, combine them in a `WeightedSum`:

```python
from strands_evals.optimization import Maximize, Minimize, WeightedSum

objective = WeightedSum(
    Maximize("Helpfulness", weight=2),
    Minimize("tokens", scale=1000),
)
```

`scale` is the size of a meaningful change, and `weight` is how much that change counts. Here Helpfulness has weight 2, so its whole range counts twice as much as 1,000 tokens. An evaluator’s scale defaults to its range, so you only set it for usage metrics, which have no upper bound.

When you can’t name an exchange rate between quality and cost, use `Pareto` with the same terms. The optimizer still picks one champion, but it validates and tests up to five members of the front of trade-offs (or `n_finalists`, if larger) so you can pick another from `result.front`:

```python
from strands_evals.optimization import Maximize, Minimize, Pareto

objective = Pareto(Maximize("Helpfulness"), Minimize("tokens", scale=1000))
```

## Rule candidates out with constraints

A constraint is a line the champion must not cross. Its limit is a fixed number, or is set from your current agent’s score, which is usually what you want for a limit that keeps quality from dropping:

```python
from strands_evals.optimization import AtLeast, AtMost

constraints = [
    AtMost("seconds", 30),
    AtLeast("Correctness", 0.8),  # a hard requirement
    AtLeast("Helpfulness", baseline_offset=-0.05),  # at most 0.05 below your agent today
    AtMost("tokens", baseline_ratio=1.2),  # at most 20% more than your agent today
]
```

Each constraint takes one of `bound` (a number, by position or keyword), `baseline_offset` (added to your current agent’s mean; negative for below it), or `baseline_ratio` (multiplies its mean; above 0, for metrics whose mean is above 0).

During the search, constraints only rank: candidates likely to meet every constraint come first, and the others become parents only when none is likely to meet them. At the end, only a candidate that meets every constraint on validation can be the champion, and “meets” means the model puts the chance of meeting it, P(met), at `feasibility_threshold` or more (0.9 by default; `--feasibility-threshold` on the command line). When no candidate qualifies, your current agent stays the champion.

### Set a limit from your current agent

The search sets the limit from your current agent’s mean on the train cases. The final pick sets it again from its mean on the validation cases, so the champion is compared with your current agent on the same cases. The run’s summary shows each limit it set, such as `HelpfulnessEvaluator >= 0.75 (baseline 0.8 - 0.05)`, with an `On validation:` line when the final pick’s limit differs.

A constraint keeps the champion from getting worse; it doesn’t make the search raise a score. A limit your current agent misses today, whether fixed or set from it like `baseline+0.1`, becomes a target instead: until a candidate meets it, the search ranks candidates by how far they miss it and ignores the objective, and when none meets it on validation, your current agent stays the champion though it misses the limit too. To raise a score, put it in the objective.

Leave room for noise. A limit at your current agent’s score gives it a P(met) of about 0.5, below the threshold, so the model counts it as missing the limit, and a candidate has to clear the limit by a margin to reach the threshold. A limit within your current agent’s noise of its score has the same problem, to a lesser degree. The optimizer warns at setup when a limit sits within your current agent’s noise, or when your current agent misses it.

Prefer a constraint over a cost term when you have a hard limit. A weighted cost term buys quality with tokens at a fixed rate; a constraint says “never above this”.

## Set the budget

The budget is counted in **rollouts**: one case run once by the agent. A run stops when its budget is spent, and every such stop still runs the end phase, because the end phase’s share is held back from the start. A run that stops on an error or an interrupt skips the end phase and can be resumed.

```python
from strands_evals.optimization import Budget

budget = Budget(max_rollouts=300, max_iterations=20)
```

The default is 500 rollouts and no iteration cap.

### How many rollouts a run needs

A run spends its budget in four parts. The two reserves are held back before the search starts, so the search can never spend them:

```text
baseline            num_train_cases x num_runs
each search step    num_proposals x num_train_cases x num_runs
validation reserve  (num_finalists + 1) x (num_validation_cases x num_runs + headroom)
test reserve        2 x (num_test_cases x num_runs + headroom)

headroom            num_rerun_passes x (5% x num_split_cases x num_runs, rounded up)
```

`num_runs` is the `Optimizer`’s `runs_per_candidate`, `num_proposals` its `proposals_per_iteration`, `num_finalists` its `FinalPick(n_finalists=...)`, and `num_rerun_passes` its `rerun_passes`. `num_split_cases` is the validation or test cases, for the reserve the headroom belongs to.

The headroom is extra room, for each candidate scored in the end phase, to run a trial again when it fails on an outage. With 6 validation cases and 1 run, 5% is 0.3, which rounds up to 1, so the 2 default re-run passes add 2 rollouts per candidate. Under a `Pareto` objective, both reserves cover at least 5 finalists plus the baseline, because every member of the front is validated and tested.

The quickstart’s run works out like this, with 20 cases split 8 / 6 / 6 and the defaults (4 proposals, up to 3 finalists, 1 run per candidate, 2 re-run passes):

| Part | Rollouts |
| --- | --- |
| Baseline | 8 |
| Each search step | 4 x 8 = 32 |
| Validation reserve | 4 x (6 + 2) = 32 |
| Test reserve | 2 x (6 + 2) = 16 |

The minimum budget is the baseline plus both reserves, 56 here, and a smaller budget fails at construction with that number. The minimum leaves nothing for the search, so a budget below 56 + 32 = 88 warns that it can’t pay for one step. With `max_rollouts=120`, the search gets the other 64, which pays for two steps. The run then spent 108 of its 120 rollouts: it needed no re-runs, so the headroom went unused.

The budget counts the agent’s rollouts only. These model calls aren’t counted against it, and the result reports each one’s tokens (see [What the run cost](/docs/user-guide/evals-sdk/optimization/results/index.md#what-the-run-cost)):

-   **Judges**: every LLM evaluator call. On short answers, judges often use more tokens than the agent.
-   **Proposers**: the text rewriter’s own model calls, which can exceed the agent’s and the judges’ spend together.
-   **Other agents**: agents in the rollout that your factory didn’t build, such as a simulated user.

A retried attempt’s tokens count in the role that spent them. Retries inside a model call (throttling, timeouts, server errors) are free. A trial that fails on an outage or expired credentials is run again by the optimizer, and each re-run costs a rollout.

## Other settings that change the pick

| Setting | `Optimizer` argument | CLI flag | Default | Change it when |
| --- | --- | --- | --- | --- |
| Split | `split=Split(train=0.5, validation=0.25, test=0.25)` | `--split 0.5,0.25,0.25` | 40% train, 30% validation, 30% test | You need specific cases in a split, or more in the search |
| Runs per candidate | `runs_per_candidate=3` | `--runs-per-candidate 3` | 1 | Your agent is noisy and each case needs repeats |
| Proposals per step | `proposals_per_iteration=2` | `--proposals-per-iteration 2` | 4 | You want wider or narrower steps |
| Agent failure score | `agent_failure_score=None` | `--agent-failure-score none` | `"worst"` | A crash should count as missing data, not as the worst score |
| Final pick rule | `final_pick=FinalPick(rule=LowerBound(q=0.1))` | `--final-pick MODULE:ATTR` | `Mean()` | You’d rather pick cautiously, ranking by the pessimistic end |

`Split`, `FinalPick`, and `LowerBound` import from `strands_evals.optimization`.

A crashed rollout scores each evaluator’s worst value by default, so a candidate that crashes can’t look good by skipping its hard cases. Throttling, outages, and expired credentials are never scored: those trials are run again.

## Set them from the command line

Every setting has a flag on `strands-evals optimize run`:

```bash
strands-evals optimize run experiment.json --agent agent.py:create_agent \
  --objective maximize:Helpfulness:weight=2 \
  --objective minimize:tokens:scale=1000 \
  --constraint 'seconds<=30' \
  --constraint 'Helpfulness>=baseline-0.05' \
  --max-rollouts 300 \
  --split 0.5,0.25,0.25
```

Several `--objective` flags make a weighted sum; add `--pareto` for a front. A `--constraint` limit can be set from your current agent as `baseline`, `baseline-D`, `baseline+D`, or `baseline*R`, such as `'tokens<=baseline*1.2'`; `baseline` alone puts the limit at today’s score, which needs room for noise (see [Set a limit from your current agent](#set-a-limit-from-your-current-agent)). Run `strands-evals optimize run --help` for every flag.

To keep a long command in a file, see [Save a command as a run file](/docs/user-guide/evals-sdk/optimization/entry_routes/index.md#save-a-command-as-a-run-file).

## Next steps

-   [Reading the results](/docs/user-guide/evals-sdk/optimization/results/index.md): See what the objective picked and how sure the run is
-   [Declaring what can change](/docs/user-guide/evals-sdk/optimization/tunables/index.md): Widen or narrow what the search may touch

## Related pages

- [Context Injector](/docs/user-guide/sdk/plugins/context-injector/index.md) (1 shared tag)
- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)
- [Todos](/docs/user-guide/sdk/plugins/todos/index.md) (1 shared tag)
- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (1 shared tag)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (1 shared tag)
- [Context management](/docs/user-guide/sdk/context-management/index.md) (1 shared tag)
- [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) (1 shared tag)
- [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) (1 shared tag)
- [Declaring what can change](/docs/user-guide/evals-sdk/optimization/tunables/index.md) (1 shared tag)
- [Skills](/docs/user-guide/sdk/plugins/skills/index.md) (1 shared tag)
