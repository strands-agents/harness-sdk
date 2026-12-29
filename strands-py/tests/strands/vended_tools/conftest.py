"""Collection rules for vended tool tests."""

try:
    from strands.multiagent.a2a._compat import A2A_V1
except ImportError:  # the `a2a` extra is not installed
    A2A_V1 = None

# The A2A test modules build a2a-sdk objects of one major line, and only one line is installed: `*_v0_3.py` runs on
# a2a-sdk 0.3, its unsuffixed twin on 1.x.
if A2A_V1 is not None:
    collect_ignore = ["test_a2a_client_v0_3.py" if A2A_V1 else "test_a2a_client.py"]
