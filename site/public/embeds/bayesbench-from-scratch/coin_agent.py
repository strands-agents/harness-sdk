import itertools

import numpy as np

FACTORS = {
    "effort": ["medium", "low", "high"],
    "context": ["auto", "agentic"],
    "planner": ["off", "on"],
    "memory": ["off", "on"],
}
BONUS = {
    "effort": {"low": -0.06, "high": 0.05},
    "context": {"agentic": 0.04},
    "planner": {"on": 0.03},
    "memory": {"on": -0.02},
}

rng = np.random.default_rng(190)
tasks = [f"task{k:02d}" for k in range(50)]
hard = dict(zip(tasks, rng.normal(0, 0.15, len(tasks))))
cells = list(itertools.product(*FACTORS.values()))
quirk = dict(zip(cells, rng.normal(0, 0.04, len(cells))))
luck = {(cell, task): rng.random() for cell in cells for task in tasks}
baseline = ("medium", "auto", "off", "off")
name = "/".join


def bonus(cell):
    return sum(BONUS[factor].get(option, 0) for factor, option in zip(FACTORS, cell))


def p_true(cell, task):
    return float(np.clip(0.50 + bonus(cell) + quirk[cell] + hard[task], 0.02, 0.98))


def run_agent(cell, task):
    return "pass" if luck[cell, task] < p_true(cell, task) else "fail"


def true_rate(cell):
    return float(np.mean([p_true(cell, task) for task in tasks]))
