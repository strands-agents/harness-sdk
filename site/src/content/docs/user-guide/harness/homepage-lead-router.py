from strands import tool
from strands_harness import create_harness


@tool
def classify_lead(email: str, company: str) -> str:
    """Score a lead using sample data."""
    return f"lead_id={email}, company={company}, score=87"


@tool
def route_to_rep(lead_id: str, region: str) -> str:
    """Simulate assigning a lead to a regional sales representative."""
    return f"{lead_id} assigned to {region} rep"


agent = create_harness(tools=[classify_lead, route_to_rep])
agent("Score and route jane@example.com from Example Corp in US-West.")
