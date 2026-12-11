"""LLM-based steering handler that uses an LLM to provide contextual guidance."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Literal, cast

from pydantic import BaseModel, Field

from .....agent.invocation_context import InvocationContext, _create_auxiliary_invocation_context
from .....middleware.stages import InvokeModelContext, InvokeModelStage
from .....models import Model
from .....types.tools import ToolUse
from ...context_providers.ledger_provider import LedgerProvider
from ...core.action import Guide, Interrupt, Proceed, ToolSteeringAction
from ...core.context import SteeringContextProvider
from ...core.handler import SteeringHandler
from .mappers import DefaultPromptMapper, LLMPromptMapper, _split_cacheable_instructions

if TYPE_CHECKING:
    from .....agent import Agent

logger = logging.getLogger(__name__)


# The class name is the provider-facing tool name. Nova strips a leading underscore, which breaks registry lookup.
class LLMSteering(BaseModel):
    """Structured output model for LLM steering decisions."""

    decision: Literal["proceed", "guide", "interrupt"] = Field(
        description="Steering decision: 'proceed' to continue, 'guide' to provide feedback, 'interrupt' for human input"
    )
    reason: str = Field(description="Clear explanation of the steering decision and any guidance provided")


def _cache_ahead_of_last_block(context: InvokeModelContext) -> InvokeModelContext:
    """Mark the prompt's last block as rebuilt on every call, so a model that caches puts its cache point before it.

    The model, not the prompt, decides whether to place one: a hand-placed ``cachePoint`` block would also reach
    models that take none.
    """
    if len(context.messages) != 1:  # a structured-output retry: its last message is not the steering prompt
        return context
    return context.replace(dynamic_trailing_blocks=1)


class LLMSteeringHandler(SteeringHandler):
    """Steering handler that uses an LLM to provide contextual guidance.

    Uses natural language prompts to evaluate tool calls and provide
    contextual steering guidance to help agents navigate complex workflows.
    """

    def __init__(
        self,
        system_prompt: str,
        prompt_mapper: LLMPromptMapper | None = None,
        model: Model | None = None,
        context_providers: list[SteeringContextProvider] | None = None,
    ):
        """Initialize the LLMSteeringHandler.

        Args:
            system_prompt: System prompt defining steering guidance rules
            prompt_mapper: Custom prompt mapper for evaluation prompts
            model: Model for steering evaluation. Resolution order: this ``model`` >
                ``agent.aux_model`` > ``agent.model``.
            context_providers: List of context providers for populating steering context.
                Defaults to [LedgerProvider()] if None. Pass an empty list to disable
                context providers.
        """
        providers: list[SteeringContextProvider] = (
            [LedgerProvider()] if context_providers is None else context_providers
        )
        super().__init__(context_providers=providers)
        self.system_prompt = system_prompt
        self.prompt_mapper = prompt_mapper or DefaultPromptMapper()
        self.model = model

    async def steer_before_tool(
        self,
        *,
        agent: Agent,
        tool_use: ToolUse,
        invocation_context: InvocationContext | None = None,
        **kwargs: Any,
    ) -> ToolSteeringAction:
        """Provide contextual guidance for tool usage.

        Args:
            agent: The agent instance
            tool_use: The tool use object with name and arguments
            invocation_context: The request this tool call belongs to; the steering call's usage
                adds to it.
            **kwargs: Additional keyword arguments for steering evaluation

        Returns:
            SteeringAction indicating how to guide the tool execution
        """
        # Generate steering prompt
        prompt = _split_cacheable_instructions(
            self.prompt_mapper.create_steering_prompt(self.steering_context, tool_use=tool_use)
        )

        # Create isolated agent for steering evaluation (no shared conversation state)
        from .....agent import Agent

        steering_agent = Agent(
            system_prompt=self.system_prompt, model=self.model or agent.aux_model, callback_handler=None
        )
        if isinstance(prompt, list):
            steering_agent.add_middleware(InvokeModelStage.Input, _cache_ahead_of_last_block)

        # Get LLM decision
        llm_result: LLMSteering = cast(
            LLMSteering,
            steering_agent(
                prompt,
                structured_output_model=LLMSteering,
                invocation_context=_create_auxiliary_invocation_context(invocation_context, "steering", agent),
            ).structured_output,
        )

        # Convert LLM decision to steering action
        match llm_result.decision:
            case "proceed":
                return Proceed(reason=llm_result.reason)
            case "guide":
                return Guide(reason=llm_result.reason)
            case "interrupt":
                return Interrupt(reason=llm_result.reason)
            case _:
                logger.warning("decision=<%s> | unknown llm decision, defaulting to proceed", llm_result.decision)  # type: ignore[unreachable]
                return Proceed(reason="Unknown LLM decision, defaulting to proceed")
