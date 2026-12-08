# =====================
# Custom Steering Handler
# =====================


def custom_steering_example():
    # --8<-- [start:custom_steering]
    from typing import Any

    from strands import Agent, tool
    from strands.types.content import Message
    from strands.types.streaming import StopReason
    from strands.types.tools import ToolUse
    from strands.vended_plugins.steering import (
        Guide,
        LedgerProvider,
        ModelSteeringAction,
        Proceed,
        SteeringHandler,
        ToolSteeringAction,
    )

    @tool
    def send_email(recipient: str, subject: str, message: str) -> str:
        """Send an email to a recipient."""
        return f"Email sent to {recipient}"

    class EmailSteeringHandler(SteeringHandler):
        name = "email_steering"

        def __init__(self) -> None:
            # The ledger records each tool call in self.steering_context
            super().__init__(context_providers=[LedgerProvider()])

        async def steer_before_tool(
            self, *, agent: Agent, tool_use: ToolUse, **kwargs: Any
        ) -> ToolSteeringAction:
            if tool_use["name"] == "send_email":
                message = tool_use["input"].get("message", "")
                if "URGENT" in message or "!!!" in message:
                    return Guide(
                        reason=(
                            "Rewrite the email with a calmer, more professional tone. "
                            "Avoid all-caps words and excessive punctuation."
                        )
                    )
            return Proceed(reason="Tool call follows the email guidelines")

        async def steer_after_model(
            self,
            *,
            agent: Agent,
            message: Message,
            stop_reason: StopReason,
            **kwargs: Any,
        ) -> ModelSteeringAction:
            if stop_reason != "end_turn":
                return Proceed(reason="The agent is still working")

            ledger = self.steering_context.data.get("ledger") or {}
            email_sent = any(
                call["tool_name"] == "send_email" and call["status"] == "success"
                for call in ledger.get("tool_calls", [])
            )
            if email_sent:
                return Proceed(reason="The email was sent")
            return Guide(
                reason=(
                    "You have not sent the email yet. "
                    "Call send_email before you finish."
                )
            )

    agent = Agent(
        tools=[send_email],
        plugins=[EmailSteeringHandler()],
    )

    agent("Send an urgent email to the team about the deadline")
    # The handler guides away from "URGENT" or "!!!" in the email, and
    # retries the model if it tries to finish before an email was sent.
    # --8<-- [end:custom_steering]
