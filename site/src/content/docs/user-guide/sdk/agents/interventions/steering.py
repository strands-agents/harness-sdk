from typing import Any

from strands import Agent, tool
from strands.types.tools import ToolUse
from strands.vended_plugins.steering import (
    Guide,
    LLMSteeringHandler,
    Proceed,
    SteeringHandler,
    ToolSteeringAction,
)

# =====================
# Custom Steering Handler
# =====================


def custom_steering_example():
    # --8<-- [start:custom_steering]
    @tool
    def send_email(recipient: str, subject: str, message: str) -> str:
        """Send an email to a recipient."""
        return f"Email sent to {recipient}"

    class ToneSteeringHandler(SteeringHandler):
        name = "tone-steering"

        async def steer_before_tool(
            self, *, agent: Agent, tool_use: ToolUse, **kwargs: Any
        ) -> ToolSteeringAction:
            if tool_use["name"] == "send_email":
                message = tool_use["input"].get("message", "")
                if "URGENT" in message or "!!!" in message:
                    return Guide(
                        reason="Rewrite the email with a calmer, more professional tone. "
                        "Avoid all-caps words and excessive punctuation."
                    )
            return Proceed(reason="Tone is fine")

    agent = Agent(
        tools=[send_email],
        plugins=[ToneSteeringHandler()],
    )

    agent("Send an urgent email to the team about the deadline")
    # The handler sees "URGENT" and cancels the call, and its reason comes back
    # to the model as the tool result. The model retries with calmer wording.
    # --8<-- [end:custom_steering]


# =====================
# Error Handling
# =====================


def error_handling_example():
    # --8<-- [start:error_handling]
    # Fail closed: if the steering model errors, cancel the tool call
    class StrictEmailSteering(LLMSteeringHandler):
        on_error = "deny"

    handler = StrictEmailSteering(
        system_prompt="Only allow emails to @example.com recipients."
    )
    # --8<-- [end:error_handling]
    return handler
