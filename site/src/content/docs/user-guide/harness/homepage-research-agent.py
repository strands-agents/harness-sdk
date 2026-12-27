from strands_harness import create_harness

agent = create_harness(instructions="Research the goal, fetch sources, cite them.")
agent("Summarize recent advances in solid-state batteries from Wikipedia.")
