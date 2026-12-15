from strands_evals import Case, Experiment
from strands_evals.evaluators import Contains


def replay_answer(_: Case) -> str:
    return "Paris is the capital of France."


case = Case(name="capital", input="What is the capital of France?")
experiment = Experiment(cases=[case], evaluators=[Contains("Paris")])
report = experiment.run_evaluations(replay_answer)
assert report.overall_score == 1.0
