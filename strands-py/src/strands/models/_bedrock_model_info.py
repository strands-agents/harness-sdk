"""Model facts specific to Amazon Bedrock routes."""

import re

from ._model_info import ModelInfo, ModelLimits

# Bedrock caps Sonnet 4.6 at 64K output tokens while the Claude API accepts 128K.
# https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html
_BEDROCK_OUTPUT_LIMITS = {"claude-sonnet-4-6": 64_000}


def bedrock_model_info(model_id: object) -> ModelInfo | None:
    """Return facts that differ between Amazon Bedrock and the model's other providers."""
    if not isinstance(model_id, str):
        return None
    normalized = model_id.lower()
    for model_name, max_output_tokens in _BEDROCK_OUTPUT_LIMITS.items():
        if _matches_model(normalized, model_name):
            return ModelInfo(limits=ModelLimits(max_output_tokens=max_output_tokens))
    return None


def _matches_model(model_id: str, model_name: str) -> bool:
    """Whether an ID or inference-profile ARN names this model without matching a longer model name."""
    return any(
        segment == model_name
        or (segment.startswith(model_name) and segment[len(model_name) :].startswith(("-", "@", ":")))
        for segment in re.split(r"[./]", model_id)
    )
