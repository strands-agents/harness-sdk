import itertools
import json
import logging
import multiprocessing
import os
import sys
import tempfile

import numpy as np
from strands_evals import Case, Experiment
from strands_evals.evaluators import Evaluator
from strands_evals.optimization import Budget, Maximize, OneOf, Optimizer, tunable
from strands_evals.types import EvaluationOutput

from coin_agent import BONUS, FACTORS

logging.getLogger("strands_evals").setLevel(logging.ERROR)

CELLS = list(itertools.product(*FACTORS.values()))
_searches = {}


class TaskSuccess(Evaluator):
    async def evaluate_async(self, data):
        passed = data.actual_output == "pass"
        return [EvaluationOutput(score=float(passed), test_pass=passed, reason="")]


class World:
    def __init__(self, seed):
        rng = np.random.default_rng(seed)
        self.tasks = [f"task{k:02d}" for k in range(50)]
        self._hard = dict(zip(self.tasks, rng.normal(0, 0.15, len(self.tasks))))
        self._quirk = dict(zip(CELLS, rng.normal(0, 0.04, len(CELLS))))
        self._luck = {(cell, task): rng.random() for cell in CELLS for task in self.tasks}

    def _chance(self, cell, task):
        bonus = sum(BONUS[factor].get(option, 0) for factor, option in zip(FACTORS, cell))
        return float(np.clip(0.50 + bonus + self._quirk[cell] + self._hard[task], 0.02, 0.98))

    def true_rate(self, cell):
        return float(np.mean([self._chance(cell, task) for task in self.tasks]))

    def run_agent(self, cell, task):
        return "pass" if self._luck[cell, task] < self._chance(cell, task) else "fail"


def _optimize(world, search, steps):
    @tunable(
        effort=OneOf("low", "medium", "high", default="medium"),
        context=OneOf("auto", "agentic", default="auto"),
        planner=OneOf("off", "on", default="off"),
        memory=OneOf("off", "on", default="off"),
    )
    def create_agent(effort, context, planner, memory):
        return lambda task: world.run_agent((effort, context, planner, memory), task)

    return Optimizer(
        Experiment(
            cases=[Case(name=task, input=task) for task in world.tasks], evaluators=[TaskSuccess()]
        ),
        create_agent,
        objective=Maximize("TaskSuccess"),
        search=search,
        budget=Budget(max_iterations=steps),
        rollout_fn=lambda agent_factory, case: agent_factory()(case.name),
        base_dir=tempfile.mkdtemp(),
        max_workers=80,
    ).run()


def _one_world(job):
    label, seed, steps = job
    world = World(seed)
    result = _optimize(world, _searches[label](), steps)

    def cell_of(values):
        return tuple(values[factor] for factor in FACTORS)

    log = [json.loads(line) for line in (result.run_dir / "events.jsonl").read_text().splitlines()]
    later = [
        cell_of(result.candidates[event["candidate_id"]].values)
        for event in log
        if event["event"] == "propose" and event["iteration"] >= 2
    ]
    tried = float(np.mean([world.true_rate(cell) for cell in later]))
    return label, seed, tried, world.true_rate(cell_of(result.best.values))


def race(searches, worlds, steps):
    _searches.clear()
    _searches.update(searches)
    jobs = [(label, seed, steps) for label in searches for seed in range(worlds)]
    if sys.platform == "linux":
        with multiprocessing.get_context("fork").Pool(min(16, os.cpu_count() or 1)) as pool:
            rows = pool.map(_one_world, jobs, chunksize=2)
    else:
        rows = [_one_world(job) for job in jobs]
    table = {}
    for label, seed, tried, shipped in rows:
        table.setdefault(label, {})[seed] = (tried, shipped)
    return {
        label: np.array([by_seed[seed] for seed in range(worlds)])
        for label, by_seed in table.items()
    }
