from strands import tool
from strands_harness import create_harness


@tool
def lookup_refund_policy() -> str:
    """Read the sample refund policy."""
    return "Orders can be refunded within 30 days of purchase."


@tool
def issue_refund(order_id: str, amount: float) -> str:
    """Simulate a customer refund."""
    return f"Simulated ${amount:.2f} refund for {order_id}"


agent = create_harness(
    instructions="Use the refund policy tool to answer support questions.",
    tools=[lookup_refund_policy, issue_refund],
    interventions="Ask before issuing any refund.",
)
agent("Can you refund $40 for order A1234, placed 10 days ago?")
