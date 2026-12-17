import asyncio
import copy
import json
import logging
import os
import re
import sys
import threading
import time
import traceback
import unittest.mock
import warnings
from unittest.mock import ANY

import boto3
import pydantic
import pytest
from botocore import UNSIGNED
from botocore.config import Config as BotocoreConfig
from botocore.exceptions import ClientError, EventStreamError
from botocore.serialize import create_serializer
from botocore.session import Session as BotocoreSession

import strands
from strands import _exception_notes
from strands._context_manager.placeholder import offload_placeholder
from strands._context_manager.retrieval_tool import _create_retrieval_tool
from strands.event_loop.streaming import process_stream
from strands.models import BedrockModel, CacheConfig, CacheToolsConfig, ModelCapabilities, ModelInfo, ModelLimits
from strands.models._model_info import lookup_model_info
from strands.models.bedrock import (
    DEFAULT_BEDROCK_MODEL_ID,
    DEFAULT_BEDROCK_REGION,
    DEFAULT_READ_TIMEOUT,
    _clear_skip_count_tokens_cache,
    _converse_cache_model_info,
    _converse_limits_cache_points,
    _next_stream_event,
    _suppress_task_exception,
)
from strands.tools import convert_pydantic_to_tool_spec
from strands.tools.tools import normalize_tool_spec
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException
from strands.types.tools import ToolSpec
from strands.vended_tools.graph.graph import make_graph
from strands.vended_tools.swarm.swarm import make_swarm
from tests.fixtures.say_tool import say

FORMATTED_DEFAULT_MODEL_ID = DEFAULT_BEDROCK_MODEL_ID


# cache_tools is deprecated in favor of CacheConfig(tools_ttl=...); tests that deliberately exercise the
# backward-compat path emit its config-time DeprecationWarning, and assert it explicitly where relevant.
pytestmark = pytest.mark.filterwarnings("ignore:cache_tools is deprecated:DeprecationWarning")


@pytest.fixture
def session_cls():
    # Mock the creation of a Session so that we don't depend on environment variables or profiles
    with unittest.mock.patch.object(strands.models.bedrock.boto3, "Session") as mock_session_cls:
        mock_session = unittest.mock.Mock()
        mock_session.region_name = None
        mock_session_cls.return_value = mock_session
        yield mock_session_cls


@pytest.fixture(autouse=True)
def cache_points_refused(monkeypatch):
    """Isolate the cache point refusals each test records from the process-global registry."""
    monkeypatch.setattr(strands.models.bedrock, "_CACHE_POINTS_REFUSED", {})


@pytest.fixture
def mock_client_method(session_cls):
    # the boto3.Session().client(...) method
    return session_cls.return_value.client


@pytest.fixture
def bedrock_client(session_cls):
    mock_client = session_cls.return_value.client.return_value
    mock_client.meta = unittest.mock.MagicMock()
    mock_client.meta.region_name = "us-west-2"
    mock_client.meta.service_model.shape_for.return_value.enum = ["png", "jpeg"]
    yield mock_client


@pytest.fixture
def model_id():
    return "m1"


@pytest.fixture
def model(bedrock_client, model_id):
    _ = bedrock_client

    return BedrockModel(model_id=model_id)


@pytest.fixture
def thinking_messages():
    return [
        {"role": "user", "content": [{"text": "hi"}]},
        {
            "role": "assistant",
            "content": [
                {"reasoningContent": {"reasoningText": {"text": "thought", "signature": "sig"}}},
                {"text": "yo"},
            ],
        },
        {"role": "user", "content": [{"text": "test"}]},
    ]


@pytest.fixture
def tool_result_turn_messages():
    return [
        {"role": "user", "content": [{"text": "Create structured output"}]},
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "tool-1", "name": "Result", "input": {"value": 1}}}],
        },
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "tool-1", "content": [{"text": "Validated"}]}}],
        },
        {"role": "user", "content": [{"text": "Create another result"}]},
    ]


@pytest.fixture
def separated_tool_result_turn_messages(tool_result_turn_messages):
    return [
        *tool_result_turn_messages[:3],
        {"role": "assistant", "content": [{"text": "Tool result received."}]},
        tool_result_turn_messages[3],
    ]


@pytest.fixture
def system_prompt():
    return "s1"


@pytest.fixture
def additional_request_fields():
    return {"a": 1}


@pytest.fixture
def additional_response_field_paths():
    return ["p1"]


@pytest.fixture
def guardrail_config():
    return {
        "guardrail_id": "g1",
        "guardrail_version": "v1",
        "guardrail_stream_processing_mode": "async",
        "guardrail_trace": "enabled",
    }


@pytest.fixture
def inference_config():
    return {
        "max_tokens": 1,
        "stop_sequences": ["stop"],
        "temperature": 1,
        "top_p": 1,
    }


@pytest.fixture
def tool_spec() -> ToolSpec:
    return {
        "description": "description",
        "name": "name",
        "inputSchema": {"key": "val"},
    }


@pytest.fixture
def cache_type():
    return "default"


@pytest.fixture
def test_output_model_cls():
    class TestOutputModel(pydantic.BaseModel):
        name: str
        age: int

    return TestOutputModel


def test__init__default_model_id(bedrock_client):
    """Test that BedrockModel uses DEFAULT_MODEL_ID when no model_id is provided."""
    _ = bedrock_client
    model = BedrockModel()

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = FORMATTED_DEFAULT_MODEL_ID

    assert tru_model_id == exp_model_id


def test__init__with_default_region(session_cls, mock_client_method):
    """Test that BedrockModel uses the provided region."""
    with unittest.mock.patch.object(os, "environ", {}):
        BedrockModel()
        session_cls.return_value.client.assert_called_with(
            region_name=DEFAULT_BEDROCK_REGION, config=ANY, service_name=ANY, endpoint_url=None
        )


def test__init__with_session_region(session_cls, mock_client_method):
    """Test that BedrockModel uses the provided region."""
    session_cls.return_value.region_name = "eu-blah-1"

    BedrockModel()

    mock_client_method.assert_called_with(region_name="eu-blah-1", config=ANY, service_name=ANY, endpoint_url=None)


def test__init__with_custom_region(mock_client_method):
    """Test that BedrockModel uses the provided region."""
    custom_region = "us-east-1"
    BedrockModel(region_name=custom_region)
    mock_client_method.assert_called_with(region_name=custom_region, config=ANY, service_name=ANY, endpoint_url=None)


def test__init__with_default_environment_variable_region(mock_client_method):
    """Test that BedrockModel uses the AWS_REGION since we code that in."""
    with unittest.mock.patch.object(os, "environ", {"AWS_REGION": "eu-west-2"}):
        BedrockModel()

    mock_client_method.assert_called_with(region_name="eu-west-2", config=ANY, service_name=ANY, endpoint_url=None)


def test__init__region_precedence(mock_client_method, session_cls):
    """Test that BedrockModel uses the correct ordering of precedence when determining region."""
    with unittest.mock.patch.object(os, "environ", {"AWS_REGION": "us-environment-1"}) as mock_os_environ:
        session_cls.return_value.region_name = "us-session-1"

        # specifying a region always wins out
        BedrockModel(region_name="us-specified-1")
        mock_client_method.assert_called_with(
            region_name="us-specified-1", config=ANY, service_name=ANY, endpoint_url=None
        )

        # other-wise uses the session's
        BedrockModel()
        mock_client_method.assert_called_with(
            region_name="us-session-1", config=ANY, service_name=ANY, endpoint_url=None
        )

        # environment variable next
        session_cls.return_value.region_name = None
        BedrockModel()
        mock_client_method.assert_called_with(
            region_name="us-environment-1", config=ANY, service_name=ANY, endpoint_url=None
        )

        mock_os_environ.pop("AWS_REGION")
        session_cls.return_value.region_name = None  # No session region
        BedrockModel()
        mock_client_method.assert_called_with(
            region_name=DEFAULT_BEDROCK_REGION, config=ANY, service_name=ANY, endpoint_url=None
        )


def test__init__with_endpoint_url(mock_client_method):
    """Test that BedrockModel uses the provided endpoint_url for VPC endpoints."""
    custom_endpoint = "https://vpce-12345-abcde.bedrock-runtime.us-west-2.vpce.amazonaws.com"
    with unittest.mock.patch.object(os, "environ", {}):
        BedrockModel(endpoint_url=custom_endpoint)
        mock_client_method.assert_called_with(
            region_name=DEFAULT_BEDROCK_REGION, config=ANY, service_name=ANY, endpoint_url=custom_endpoint
        )


def test__init__with_region_and_session_raises_value_error():
    """Test that BedrockModel raises ValueError when both region and session are provided."""
    with pytest.raises(ValueError):
        _ = BedrockModel(region_name="us-east-1", boto_session=boto3.Session(region_name="us-east-1"))


def test__init__default_user_agent(session_cls, bedrock_client):
    """Set user agent when no boto_client_config is provided."""
    _ = BedrockModel()

    # Verify the client was created with the correct config
    client = session_cls.return_value.client
    client.assert_called_once()
    args, kwargs = client.call_args
    assert kwargs["service_name"] == "bedrock-runtime"
    assert isinstance(kwargs["config"], BotocoreConfig)
    assert kwargs["config"].user_agent_extra == "strands-agents"
    assert kwargs["config"].read_timeout == DEFAULT_READ_TIMEOUT


def test__init__default_read_timeout(session_cls, bedrock_client):
    """Set default read timeout when no boto_client_config is provided."""

    _ = BedrockModel()

    # Verify the client was created with the correct read timeout
    client = session_cls.return_value.client
    client.assert_called_once()
    args, kwargs = client.call_args
    assert isinstance(kwargs["config"], BotocoreConfig)
    assert kwargs["config"].read_timeout == DEFAULT_READ_TIMEOUT


def test__init__with_custom_boto_client_config_no_user_agent(session_cls, bedrock_client):
    """Set user agent when boto_client_config is provided without user_agent_extra."""
    custom_config = BotocoreConfig(read_timeout=900)

    _ = BedrockModel(boto_client_config=custom_config)

    # Verify the client was created with the correct config
    client = session_cls.return_value.client
    client.assert_called_once()
    args, kwargs = client.call_args
    assert kwargs["service_name"] == "bedrock-runtime"
    assert isinstance(kwargs["config"], BotocoreConfig)
    assert kwargs["config"].user_agent_extra == "strands-agents"
    assert kwargs["config"].read_timeout == 900


def test__init__with_custom_boto_client_config_with_user_agent(session_cls, bedrock_client):
    """Append to existing user agent when boto_client_config is provided with user_agent_extra."""
    custom_config = BotocoreConfig(user_agent_extra="existing-agent", read_timeout=900)

    _ = BedrockModel(boto_client_config=custom_config)

    # Verify the client was created with the correct config
    client = session_cls.return_value.client
    client.assert_called_once()
    args, kwargs = client.call_args
    assert kwargs["service_name"] == "bedrock-runtime"
    assert isinstance(kwargs["config"], BotocoreConfig)
    assert kwargs["config"].user_agent_extra == "existing-agent strands-agents"
    assert kwargs["config"].read_timeout == 900


def test__init__with_custom_boto_client_config_without_read_timeout(session_cls, bedrock_client):
    """Apply the default read timeout when boto_client_config does not set one (#4394)."""
    custom_config = BotocoreConfig(retries={"max_attempts": 3, "mode": "standard"})

    _ = BedrockModel(boto_client_config=custom_config)

    client = session_cls.return_value.client
    _, kwargs = client.call_args
    assert kwargs["config"].read_timeout == DEFAULT_READ_TIMEOUT
    assert kwargs["config"].retries == {"max_attempts": 3, "mode": "standard"}
    assert kwargs["config"].user_agent_extra == "strands-agents"


def test__init__with_custom_boto_client_config_explicit_none_read_timeout(session_cls, bedrock_client):
    """Keep an explicit read_timeout of None so the caller can disable the timeout."""
    custom_config = BotocoreConfig(read_timeout=None)

    _ = BedrockModel(boto_client_config=custom_config)

    client = session_cls.return_value.client
    _, kwargs = client.call_args
    assert kwargs["config"].read_timeout is None


def test__init__with_api_key_configures_bearer_auth(session_cls, bedrock_client):
    """Use unsigned requests and a bearer authorization hook for an API key (#1238)."""
    model = BedrockModel(
        api_key="br-test-key", boto_client_config=BotocoreConfig(read_timeout=900, signature_version="v4")
    )

    client = session_cls.return_value.client
    _, kwargs = client.call_args
    assert kwargs["config"].signature_version == UNSIGNED
    assert kwargs["config"].read_timeout == 900
    assert model.get_config().get("api_key") is None

    bedrock_client.meta.events.register.assert_called_once_with("before-send.bedrock-runtime.*", ANY)
    auth_handler = bedrock_client.meta.events.register.call_args.args[1]
    request = unittest.mock.Mock(headers={"Authorization": "AWS4-HMAC-SHA256 ..."})

    auth_handler(request)

    assert request.headers == {"Authorization": "Bearer br-test-key"}


def test__init__without_api_key_does_not_register_bearer_auth(session_cls, bedrock_client):
    """Keep the default IAM-signing path when no API key is provided."""
    _ = BedrockModel()

    _, kwargs = session_cls.return_value.client.call_args
    assert kwargs["config"].signature_version is None
    bedrock_client.meta.events.register.assert_not_called()


def test__init__model_config(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(max_tokens=1)

    tru_max_tokens = model.get_config().get("max_tokens")
    exp_max_tokens = 1

    assert tru_max_tokens == exp_max_tokens


@pytest.mark.parametrize(
    "guardrail_config",
    [
        {"guardrail_id": "g1"},
        {"guardrail_version": "v1"},
        {"guardrail_id": "", "guardrail_version": "v1"},
        {"guardrail_id": "g1", "guardrail_version": ""},
    ],
)
def test__init__partial_guardrail_config_raises_value_error(bedrock_client, guardrail_config):
    """Reject partial guardrail configuration (#4204)."""
    with pytest.raises(ValueError, match="guardrail_id and guardrail_version must be set together"):
        BedrockModel(model_id="m1", **guardrail_config)


def test__init__context_window_limit(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(context_window_limit=200_000)

    assert model.get_config().get("context_window_limit") == 200_000
    assert model.context_window_limit == 200_000


def test__init__auto_populates_context_window_limit(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6")

    assert model.get_config().get("context_window_limit") == 1_000_000


def test__init__auto_populates_context_window_limit_cross_region(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="us.anthropic.claude-sonnet-4-6")

    assert model.get_config().get("context_window_limit") == 1_000_000


def test__init__auto_populates_context_window_limit_default_model(bedrock_client):
    _ = bedrock_client

    model = BedrockModel()

    assert model.get_config().get("context_window_limit") == 1_000_000


def test__init__auto_populates_context_window_limit_from_the_model_info_override(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(
        model_id="anthropic.claude-sonnet-4-6", model_info=ModelInfo(limits=ModelLimits(context_window=500_000))
    )

    assert model.get_config().get("context_window_limit") == 500_000
    assert model.model_info.limits.context_window == 500_000


def test__init__explicit_context_window_limit_not_overridden(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6", context_window_limit=100_000)

    assert model.get_config().get("context_window_limit") == 100_000


def test__init__unknown_model_no_context_window_limit(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="unknown.model-v1:0")

    assert model.get_config().get("context_window_limit") is None


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert tru_model_id == exp_model_id


@pytest.mark.parametrize(
    "guardrail_config",
    [
        {"guardrail_id": "g1"},
        {"guardrail_version": "v1"},
        {"guardrail_id": "", "guardrail_version": "v1"},
        {"guardrail_id": "g1", "guardrail_version": ""},
    ],
)
def test_update_config_partial_guardrail_config_raises_value_error(model, guardrail_config):
    """Reject updating only one guardrail setting (#4204)."""
    with pytest.raises(ValueError, match="guardrail_id and guardrail_version must be set together"):
        model.update_config(**guardrail_config)


def test_cache_key_round_trips_through_config(model):
    """Bedrock accepts and preserves cache_config.cache_key through update_config/get_config."""
    model.update_config(cache_config=CacheConfig(strategy="anthropic", cache_key="tenant-42"))

    assert model.get_config()["cache_config"].cache_key == "tenant-42"


def test_cache_key_does_not_change_request_shape(bedrock_client, messages):
    """Bedrock ignores cache_key: two configs differing only in cache_key format identically."""
    _ = bedrock_client
    without_key = BedrockModel(model_id="m1", cache_config=CacheConfig(strategy="anthropic"))
    with_key = BedrockModel(model_id="m1", cache_config=CacheConfig(strategy="anthropic", cache_key="tenant-42"))

    assert with_key.format_request(messages) == without_key.format_request(messages)


def test_format_request_default(model, messages, model_id):
    tru_request = model.format_request(messages)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_additional_request_fields(model, messages, model_id, additional_request_fields):
    model.update_config(additional_request_fields=additional_request_fields)
    tru_request = model.format_request(messages)
    exp_request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_additional_response_field_paths(model, messages, model_id, additional_response_field_paths):
    model.update_config(additional_response_field_paths=additional_response_field_paths)
    tru_request = model.format_request(messages)
    exp_request = {
        "additionalModelResponseFieldPaths": additional_response_field_paths,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_guardrail_config(model, messages, model_id, guardrail_config):
    model.update_config(**guardrail_config)
    tru_request = model.format_request(messages)
    exp_request = {
        "guardrailConfig": {
            "guardrailIdentifier": guardrail_config["guardrail_id"],
            "guardrailVersion": guardrail_config["guardrail_version"],
            "trace": guardrail_config["guardrail_trace"],
            "streamProcessingMode": guardrail_config["guardrail_stream_processing_mode"],
        },
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_guardrail_config_without_trace_or_stream_processing_mode(model, messages, model_id):
    model.update_config(
        **{
            "guardrail_id": "g1",
            "guardrail_version": "v1",
        }
    )
    tru_request = model.format_request(messages)
    exp_request = {
        "guardrailConfig": {
            "guardrailIdentifier": "g1",
            "guardrailVersion": "v1",
            "trace": "enabled",
        },
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_with_service_tier(model, messages, model_id):
    model.update_config(service_tier="flex")
    tru_request = model.format_request(messages)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "serviceTier": {"type": "flex"},
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_with_request_metadata(model, messages, model_id):
    model.update_config(request_metadata={"team": "orchestrator", "environment": "prod"})
    tru_request = model.format_request(messages)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "requestMetadata": {"team": "orchestrator", "environment": "prod"},
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_without_request_metadata(model, messages, model_id):
    tru_request = model.format_request(messages)
    assert "requestMetadata" not in tru_request


def test_format_request_inference_config(model, messages, model_id, inference_config):
    model.update_config(**inference_config)
    tru_request = model.format_request(messages)
    exp_request = {
        "inferenceConfig": {
            "maxTokens": inference_config["max_tokens"],
            "stopSequences": inference_config["stop_sequences"],
            "temperature": inference_config["temperature"],
            "topP": inference_config["top_p"],
        },
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_defaults_max_tokens_to_the_model_info_output_limit(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6")

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 128_000}


@pytest.mark.parametrize(
    "model_id", ["us.anthropic.claude-sonnet-4-6", "us.openai.gpt-6.2-astra", "global.openai.gpt-6.2-sol"]
)
def test_format_request_defaults_max_tokens_for_a_cross_region_model_id(bedrock_client, messages, model_id):
    _ = bedrock_client
    model = BedrockModel(model_id=model_id)

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 128_000}


def test_format_request_defaults_max_tokens_for_the_default_model(bedrock_client, messages):
    _ = bedrock_client

    assert BedrockModel().format_request(messages)["inferenceConfig"] == {"maxTokens": 128_000}


def test_format_request_defaults_max_tokens_from_the_model_info_override(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="m1", model_info=ModelInfo(limits=ModelLimits(max_output_tokens=2_000)))

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 2_000}


def test_format_request_leaves_max_tokens_unset_for_an_unknown_model(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="unknown.model-v1:0")

    assert model.model_info.limits.max_output_tokens is None
    assert model.format_request(messages)["inferenceConfig"] == {}


def test_format_request_explicit_max_tokens_wins_over_the_model_info_output_limit(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6", max_tokens=1)

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 1}


def test_format_request_explicit_none_max_tokens_opts_out_of_the_default(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6", max_tokens=None)

    assert model.format_request(messages)["inferenceConfig"] == {}


def test_format_request_merges_additional_args_inference_config_over_the_default_max_tokens(bedrock_client, messages):
    """https://github.com/strands-agents/harness-sdk/issues/5753"""
    _ = bedrock_client
    model = BedrockModel(
        model_id="anthropic.claude-sonnet-4-6", additional_args={"inferenceConfig": {"stopSequences": ["ZZQXJ"]}}
    )

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 128_000, "stopSequences": ["ZZQXJ"]}


def test_format_request_additional_args_inference_config_keys_win_over_typed_options(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(
        model_id="anthropic.claude-sonnet-4-6",
        max_tokens=1,
        temperature=0.5,
        additional_args={"inferenceConfig": {"maxTokens": 2}, "performanceConfig": {"latency": "optimized"}},
    )

    request = model.format_request(messages)

    assert request["inferenceConfig"] == {"maxTokens": 2, "temperature": 0.5}
    assert request["performanceConfig"] == {"latency": "optimized"}


@pytest.mark.parametrize(
    "config",
    [
        {"model_id": "anthropic.claude-sonnet-4-5-20250929-v1:0"},
        {"model_id": "anthropic.claude-sonnet-4-5-20250929-v1:0", "context_window_limit": 100_000},
    ],
    ids=["200k-window model", "user-set context_window_limit"],
)
def test_format_request_does_not_cap_the_default_max_tokens_by_the_context_window(bedrock_client, messages, config):
    _ = bedrock_client
    model = BedrockModel(**config)

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 64_000}


@pytest.mark.parametrize(
    ("config", "exp_config"),
    [
        (
            {"model_id": "anthropic.claude-sonnet-4-6"},
            {
                "model_id": "anthropic.claude-sonnet-4-6",
                "include_tool_result_status": "auto",
                "context_window_limit": 1_000_000,
                "max_tokens": 128_000,
            },
        ),
        (
            {"model_id": "anthropic.claude-sonnet-4-6", "max_tokens": None},
            {
                "model_id": "anthropic.claude-sonnet-4-6",
                "include_tool_result_status": "auto",
                "context_window_limit": 1_000_000,
                "max_tokens": None,
            },
        ),
        (
            {"model_id": "unknown.model-v1:0"},
            {"model_id": "unknown.model-v1:0", "include_tool_result_status": "auto"},
        ),
    ],
    ids=["listed model", "explicit None", "unknown model"],
)
def test_get_config_surfaces_the_default_max_tokens(bedrock_client, config, exp_config):
    _ = bedrock_client

    assert BedrockModel(**config).get_config() == exp_config


def test_format_request_re_resolves_the_default_max_tokens_when_model_id_changes(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(model_id="anthropic.claude-sonnet-4-6")

    model.update_config(model_id="anthropic.claude-haiku-4-5-20251001-v1:0")

    assert model.format_request(messages)["inferenceConfig"] == {"maxTokens": 64_000}


def test_format_request_system_prompt(model, messages, model_id, system_prompt):
    tru_request = model.format_request(messages, system_prompt_content=[{"text": system_prompt}])
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [{"text": system_prompt}],
    }

    assert tru_request == exp_request


def test_format_request_system_prompt_content(model, messages, model_id):
    """Test format_request with SystemContentBlock input."""
    system_prompt_content = [{"text": "You are a helpful assistant."}, {"cachePoint": {"type": "default"}}]

    tru_request = model.format_request(messages, system_prompt_content=system_prompt_content)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": system_prompt_content,
    }

    assert tru_request == exp_request


def test_format_request_system_prompt_content_with_cache_prompt_config(model, messages, model_id):
    """Test format_request with SystemContentBlock and cache_prompt config (backwards compatibility)."""
    system_prompt_content = [{"text": "You are a helpful assistant."}]
    model.update_config(cache_prompt="default")

    with pytest.warns(UserWarning, match="cache_prompt is deprecated"):
        tru_request = model.format_request(messages, system_prompt_content=system_prompt_content)

    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [{"text": "You are a helpful assistant."}, {"cachePoint": {"type": "default"}}],
    }

    assert tru_request == exp_request


def test_format_request_empty_system_prompt_content(model, messages, model_id):
    """Test format_request with empty SystemContentBlock list."""
    tru_request = model.format_request(messages, system_prompt_content=[])
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
    }

    assert tru_request == exp_request


def test_format_request_tool_specs(model, messages, model_id, tool_spec):
    tru_request = model.format_request(messages, tool_specs=[tool_spec])
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    assert tru_request == exp_request


def test_format_request_strict_tools_injects_strict_and_closes_schema(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"param": {"type": "string"}},
                    "required": ["param"],
                }
            },
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=True)
    request = model.format_request(messages, tool_specs=tool_specs)
    tool_spec_result = request["toolConfig"]["tools"][0]["toolSpec"]

    assert tool_spec_result == {
        "name": "my_tool",
        "description": "A tool",
        "inputSchema": {
            "json": {
                "type": "object",
                "properties": {"param": {"type": "string"}},
                "required": ["param"],
                "additionalProperties": False,
            }
        },
        "strict": True,
    }


def test_format_request_strict_tools_does_not_mutate_original(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"param": {"type": "string"}},
                    "required": ["param"],
                }
            },
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=True)
    model.format_request(messages, tool_specs=tool_specs)

    assert "additionalProperties" not in tool_specs[0]["inputSchema"]["json"]


def test_format_request_strict_tools_preserves_additional_properties_true(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"param": {"type": "string"}},
                    "required": ["param"],
                    "additionalProperties": True,
                }
            },
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=True)
    with pytest.warns(UserWarning, match="tool=<my_tool>, keywords=<additionalProperties>"):
        request = model.format_request(messages, tool_specs=tool_specs)
    schema = request["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"]["json"]

    assert schema["additionalProperties"] is True


def test_format_request_strict_tools_nested_objects(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "config": {
                            "type": "object",
                            "properties": {"value": {"type": "integer"}},
                        }
                    },
                    "required": ["config"],
                }
            },
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=True)
    request = model.format_request(messages, tool_specs=tool_specs)
    schema = request["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"]["json"]

    assert schema == {
        "type": "object",
        "properties": {
            "config": {
                "type": "object",
                "properties": {"value": {"type": "integer"}},
                "additionalProperties": False,
            }
        },
        "required": ["config"],
        "additionalProperties": False,
    }


def test_format_request_strict_tools_default_no_strict(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"param": {"type": "string"}},
                    "required": ["param"],
                }
            },
        }
    ]
    model = BedrockModel(model_id=model_id)
    request = model.format_request(messages, tool_specs=tool_specs)
    tool_spec_result = request["toolConfig"]["tools"][0]["toolSpec"]

    assert "strict" not in tool_spec_result
    assert tool_spec_result["inputSchema"]["json"] == {
        "type": "object",
        "properties": {"param": {"type": "string"}},
        "required": ["param"],
    }


def test_format_request_strict_tools_false_no_strict(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {"json": {"type": "object", "properties": {"x": {"type": "string"}}}},
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=False)
    request = model.format_request(messages, tool_specs=tool_specs)
    tool_spec_result = request["toolConfig"]["tools"][0]["toolSpec"]

    assert "strict" not in tool_spec_result


def test_format_request_strict_tools_none_no_strict(bedrock_client, model_id, messages):
    tool_specs = [
        {
            "name": "my_tool",
            "description": "A tool",
            "inputSchema": {"json": {"type": "object", "properties": {"x": {"type": "string"}}}},
        }
    ]
    model = BedrockModel(model_id=model_id, strict_tools=None)
    request = model.format_request(messages, tool_specs=tool_specs)
    tool_spec_result = request["toolConfig"]["tools"][0]["toolSpec"]

    assert "strict" not in tool_spec_result


def test_format_request_strict_tools_applies_to_all_tools(bedrock_client, model_id, messages):
    tool_specs = [
        {"name": "tool_a", "description": "Tool A", "inputSchema": {"json": {"type": "object", "properties": {}}}},
        {"name": "tool_b", "description": "Tool B", "inputSchema": {"json": {"type": "object", "properties": {}}}},
    ]
    model = BedrockModel(model_id=model_id, strict_tools=True)
    request = model.format_request(messages, tool_specs=tool_specs)

    for tool in request["toolConfig"]["tools"]:
        if "toolSpec" in tool:
            assert tool["toolSpec"]["strict"] is True
            assert tool["toolSpec"]["inputSchema"]["json"]["additionalProperties"] is False


def test_format_request_tool_choice_auto(model, messages, model_id, tool_spec):
    tool_choice = {"auto": {}}
    tru_request = model.format_request(messages, [tool_spec], tool_choice=tool_choice)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": tool_choice,
        },
    }

    assert tru_request == exp_request


def test_format_request_tool_choice_any(model, messages, model_id, tool_spec):
    tool_choice = {"any": {}}
    tru_request = model.format_request(messages, [tool_spec], tool_choice=tool_choice)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": tool_choice,
        },
    }

    assert tru_request == exp_request


def test_format_request_tool_choice_tool(model, messages, model_id, tool_spec):
    tool_choice = {"tool": {"name": "test_tool"}}
    tru_request = model.format_request(messages, [tool_spec], tool_choice=tool_choice)
    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": tool_choice,
        },
    }

    assert tru_request == exp_request


def test_format_request_cache(model, messages, model_id, tool_spec, cache_type):
    model.update_config(cache_prompt=cache_type, cache_tools=cache_type)

    with pytest.warns(UserWarning, match="cache_prompt is deprecated"):
        tru_request = model.format_request(messages, tool_specs=[tool_spec])

    exp_request = {
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [{"cachePoint": {"type": cache_type}}],
        "toolConfig": {
            "tools": [
                {"toolSpec": tool_spec},
                {"cachePoint": {"type": cache_type}},
            ],
            "toolChoice": {"auto": {}},
        },
    }

    assert tru_request == exp_request


@pytest.mark.asyncio
async def test_stream_same_index_reasoning_survives_agent_tool_loop(bedrock_client):
    """Keep both signed blocks in the next serialized ConverseStream request (#5498)."""
    tool = say
    first_turn = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "first"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"signature": "SIG"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"signature": "1"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "second"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"signature": "SIG2"}}}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"text": "Looking up."}}},
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {
            "contentBlockStart": {
                "contentBlockIndex": 2,
                "start": {"toolUse": {"toolUseId": "tool-1", "name": tool.tool_name}},
            }
        },
        {"contentBlockDelta": {"contentBlockIndex": 2, "delta": {"toolUse": {"input": '{"input":"world"}'}}}},
        {"contentBlockStop": {"contentBlockIndex": 2}},
        {"messageStop": {"stopReason": "tool_use"}},
    ]
    last_turn = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "Done."}}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    serialized_requests = []
    turns = iter([first_turn, last_turn])
    operation = BotocoreSession().get_service_model("bedrock-runtime").operation_model("ConverseStream")
    serializer = create_serializer("rest-json")

    def converse_stream(**request):
        serialized = serializer.serialize_to_request(request, operation)
        serialized_requests.append(json.loads(serialized["body"]))
        return {"stream": iter(next(turns))}

    bedrock_client.converse_stream.side_effect = converse_stream
    agent = strands.Agent(model=BedrockModel(model_id="anthropic.claude-test"), tools=[tool], callback_handler=None)
    result = await agent.invoke_async("Look it up.")

    assert len(serialized_requests) == 2
    exp_assistant = {
        "role": "assistant",
        "content": [
            {"reasoningContent": {"reasoningText": {"text": "first", "signature": "SIG1"}}},
            {"reasoningContent": {"reasoningText": {"text": "second", "signature": "SIG2"}}},
            {"text": "Looking up."},
            {"toolUse": {"toolUseId": "tool-1", "name": tool.tool_name, "input": {"input": "world"}}},
        ],
    }
    tru_assistant = serialized_requests[1]["messages"][1]
    assert tru_assistant == exp_assistant
    tag = {"provider": "anthropic", "modelId": "anthropic.claude-test", "data": {}}
    stored = [
        {"reasoningContent": {**block["reasoningContent"], "providerData": tag}}
        for block in exp_assistant["content"][:2]
    ]
    assert agent.messages[1] == {
        **exp_assistant,
        "content": [*stored, *exp_assistant["content"][2:]],
        "metadata": ANY,
        "tracking_id": ANY,
    }
    assert serialized_requests[1]["messages"][0] == serialized_requests[0]["messages"][0]
    tru_tool_result = serialized_requests[1]["messages"][2]["content"][0]["toolResult"]["toolUseId"]
    assert tru_tool_result == "tool-1"
    tru_message = result.message
    exp_message = {"role": "assistant", "content": [{"text": "Done."}], "metadata": ANY, "tracking_id": ANY}
    assert tru_message == exp_message


@pytest.mark.asyncio
async def test_stream_throttling_exception_from_event_stream_error(bedrock_client, model, messages, alist):
    error_message = "Rate exceeded"
    bedrock_client.converse_stream.side_effect = EventStreamError(
        {"Error": {"Message": error_message, "Code": "ThrottlingException"}}, "ConverseStream"
    )

    with pytest.raises(ModelThrottledException) as excinfo:
        await alist(model.stream(messages))

    assert error_message in str(excinfo.value)
    bedrock_client.converse_stream.assert_called_once_with(
        modelId="m1", messages=messages, system=[], inferenceConfig={}
    )


def _converse_stream_failing_with(events, code, message):
    """A Converse event stream that yields events, then fails the way botocore does mid-stream."""
    yield from events
    raise EventStreamError({"Error": {"Code": code, "Message": message}}, "ConverseStream")


_CONTENT_FILTER_MESSAGE = (
    "The model returned the following errors: Mantle streaming error for requestId "
    "00000000-0000-0000-0000-000000000000: Output blocked by content filtering policy"
)


@pytest.mark.asyncio
async def test_stream_content_filter_error_ends_with_content_filtered(bedrock_client, model, messages, alist):
    events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "partial"}, "contentBlockIndex": 0}},
    ]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", _CONTENT_FILTER_MESSAGE)
    }

    tru_chunks = await alist(model.stream(messages))
    exp_chunks = [
        *events,
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "content_filtered"}},
    ]
    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_content_filter_error_keeps_partial_text(bedrock_client, model, messages, alist):
    events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "first "}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"text": "second"}, "contentBlockIndex": 0}},
    ]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", _CONTENT_FILTER_MESSAGE)
    }

    stop_event = (await alist(process_stream(model.stream(messages))))[-1]
    tru_stop = (stop_event.stop_reason, stop_event.message)
    exp_stop = ("content_filtered", {"role": "assistant", "content": [{"text": "first second"}]})
    assert tru_stop == exp_stop


@pytest.mark.asyncio
async def test_stream_content_filter_error_drops_unfinished_tool_use(bedrock_client, model, messages, alist):
    events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "Let me check."}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {
            "contentBlockStart": {
                "start": {"toolUse": {"toolUseId": "t1", "name": "lookup"}},
                "contentBlockIndex": 1,
            }
        },
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"query": "par'}}, "contentBlockIndex": 1}},
    ]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", _CONTENT_FILTER_MESSAGE)
    }

    stop_event = (await alist(process_stream(model.stream(messages))))[-1]
    tru_stop = (stop_event.stop_reason, stop_event.message)
    exp_stop = ("content_filtered", {"role": "assistant", "content": [{"text": "Let me check."}]})
    assert tru_stop == exp_stop


@pytest.mark.asyncio
async def test_stream_content_filter_error_after_citation_keeps_cited_text(bedrock_client, model, messages, alist):
    citation = {"location": {"documentChar": {"documentIndex": 0, "start": 0, "end": 5}}, "title": "Doc"}
    events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "cited "}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"citation": citation}, "contentBlockIndex": 0}},
    ]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", _CONTENT_FILTER_MESSAGE)
    }

    stop_event = (await alist(process_stream(model.stream(messages))))[-1]
    tru_stop = (stop_event.stop_reason, stop_event.message)
    exp_stop = (
        "content_filtered",
        {
            "role": "assistant",
            "content": [{"citationsContent": {"citations": [citation], "content": [{"text": "cited "}]}}],
        },
    )
    assert tru_stop == exp_stop


@pytest.mark.asyncio
async def test_stream_content_filter_error_at_tool_use_start_drops_tool_use(bedrock_client, model, messages, alist):
    events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "Let me check."}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {
            "contentBlockStart": {
                "start": {"toolUse": {"toolUseId": "t1", "name": "lookup"}},
                "contentBlockIndex": 1,
            }
        },
    ]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", _CONTENT_FILTER_MESSAGE)
    }

    stop_event = (await alist(process_stream(model.stream(messages))))[-1]
    tru_stop = (stop_event.stop_reason, stop_event.message)
    exp_stop = ("content_filtered", {"role": "assistant", "content": [{"text": "Let me check."}]})
    assert tru_stop == exp_stop


@pytest.mark.asyncio
async def test_stream_other_validation_error_mid_stream_raises(bedrock_client, model, messages, alist):
    events = [{"messageStart": {"role": "assistant"}}]
    bedrock_client.converse_stream.return_value = {
        "stream": _converse_stream_failing_with(events, "validationException", "Malformed input request")
    }

    with pytest.raises(EventStreamError, match="Malformed input request"):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_stream_with_invalid_content_throws(bedrock_client, model, alist):
    # We used to hang on None, so ensure we don't regress: https://github.com/strands-agents/harness-sdk/issues/642
    messages = [{"role": "user", "content": None}]

    with pytest.raises(TypeError):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_stream_cancellation_consumes_orphaned_task_exception(bedrock_client, model, messages):
    """Orphaned background task exception is consumed when stream generator is cancelled."""

    def slow_converse_stream(**kwargs):
        time.sleep(0.1)
        raise RuntimeError("simulated boto3 timeout")

    bedrock_client.converse_stream.side_effect = slow_converse_stream

    loop = asyncio.get_running_loop()
    captured: list[dict] = []
    loop.set_exception_handler(lambda _loop, ctx: captured.append(ctx))

    gen = model.stream(messages)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(gen.__anext__(), timeout=0.01)

    await gen.aclose()

    # Allow the background thread to finish and the done-callback to fire
    await asyncio.sleep(0.2)

    assert not captured, f"orphaned task exception was not consumed: {captured}"


@pytest.mark.asyncio
async def test_stream_throttling_exception_from_general_exception(bedrock_client, model, messages, alist):
    error_message = "ThrottlingException: Rate exceeded for ConverseStream"
    bedrock_client.converse_stream.side_effect = ClientError(
        {"Error": {"Message": error_message, "Code": "ThrottlingException"}}, "Any"
    )

    with pytest.raises(ModelThrottledException) as excinfo:
        await alist(model.stream(messages))

    assert error_message in str(excinfo.value)
    bedrock_client.converse_stream.assert_called_once_with(
        modelId="m1", messages=messages, system=[], inferenceConfig={}
    )


@pytest.mark.asyncio
async def test_stream_throttling_exception_lowercase(bedrock_client, model, messages, alist):
    """Test that lowercase throttlingException is converted to ModelThrottledException."""
    error_message = "throttlingException: Rate exceeded for ConverseStream"
    bedrock_client.converse_stream.side_effect = ClientError(
        {"Error": {"Message": error_message, "Code": "throttlingException"}}, "Any"
    )

    with pytest.raises(ModelThrottledException) as excinfo:
        await alist(model.stream(messages))

    assert error_message in str(excinfo.value)
    bedrock_client.converse_stream.assert_called_once_with(
        modelId="m1", messages=messages, system=[], inferenceConfig={}
    )


@pytest.mark.asyncio
async def test_stream_throttling_exception_lowercase_non_streaming(bedrock_client, messages, alist):
    """Test that lowercase throttlingException is converted to ModelThrottledException in non-streaming mode."""
    error_message = "throttlingException: Rate exceeded for Converse"
    bedrock_client.converse.side_effect = ClientError(
        {"Error": {"Message": error_message, "Code": "throttlingException"}}, "Any"
    )

    model = BedrockModel(model_id="test-model", streaming=False)
    with pytest.raises(ModelThrottledException) as excinfo:
        await alist(model.stream(messages))

    assert error_message in str(excinfo.value)
    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_retries_with_separated_tool_result_turns(
    bedrock_client,
    alist,
    streaming,
    tool_result_turn_messages,
    separated_tool_result_turn_messages,
):
    """Tool-result turns are separated when Bedrock reports the incompatibility from issue #1223."""
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.3.content: "
                    "Conversation blocks and tool result blocks cannot be provided in the same turn."
                ),
            }
        },
        "ConverseStream" if streaming else "Converse",
    )
    response = (
        {"stream": []}
        if streaming
        else {
            "output": {"message": {"role": "assistant", "content": [{"text": "Done"}]}},
            "stopReason": "end_turn",
        }
    )
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = [validation_error, response]
    model = BedrockModel(
        model_id="us.meta.llama4-maverick-17b-instruct-v1:0",
        streaming=streaming,
        use_native_token_count=True,
    )

    await alist(model.stream(tool_result_turn_messages))

    tru_first_messages = converse_method.call_args_list[0].kwargs["messages"]
    assert tru_first_messages == tool_result_turn_messages

    tru_retry_messages = converse_method.call_args_list[1].kwargs["messages"]
    assert tru_retry_messages == separated_tool_result_turn_messages
    assert model._tool_result_turn_separation_model_id == "us.meta.llama4-maverick-17b-instruct-v1:0"


@pytest.mark.asyncio
async def test_stream_falls_back_to_unary_converse_when_streaming_rejects_tool_use(
    bedrock_client, alist, messages, test_output_model_cls
):
    """Streaming tool-use rejections fall back to unary Converse with the same structured output request.

    Guards against https://github.com/strands-agents/harness-sdk/issues/5445.
    """
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "This model doesn't support tool use in streaming mode.",
            }
        },
        "ConverseStream",
    )
    bedrock_client.converse_stream.side_effect = validation_error
    bedrock_client.converse.return_value = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "toolUse": {
                            "toolUseId": "tool123",
                            "name": "test_tool",
                            "input": {"input": "value"},
                        }
                    }
                ],
            }
        },
        "stopReason": "tool_use",
    }

    # Auto rewrites the forced request, so a retry that drops structured output sends a different request.
    model = BedrockModel(
        model_id="us.meta.llama4-scout-17b-instruct-v1:0",
        model_info=ModelInfo(capabilities=ModelCapabilities(forced_tool_choice=False, native_structured_output=False)),
    )
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)

    tru_events = await alist(
        model.stream(
            messages,
            [tool_spec],
            tool_choice={"tool": {"name": tool_spec["name"]}},
            structured_output_model=test_output_model_cls,
        )
    )

    bedrock_client.converse_stream.assert_called_once()
    bedrock_client.converse.assert_called_once()
    assert bedrock_client.converse.call_args.kwargs == bedrock_client.converse_stream.call_args.kwargs
    assert _mechanism(bedrock_client.converse.call_args.kwargs) == "auto"
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "tool123", "name": "test_tool"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"input": "value"}'}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use", "additionalModelResponseFields": None}},
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_stream_does_not_fall_back_on_other_validation_errors(bedrock_client, alist, messages):
    """Only the streaming tool-use rejection triggers the unary fallback."""
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "Some other validation problem.",
            }
        },
        "ConverseStream",
    )
    bedrock_client.converse_stream.side_effect = validation_error

    model = BedrockModel(model_id="us.meta.llama4-scout-17b-instruct-v1:0")
    with pytest.raises(ClientError):
        await alist(model.stream(messages))

    bedrock_client.converse_stream.assert_called_once()
    bedrock_client.converse.assert_not_called()


@pytest.mark.asyncio
async def test_stream_does_not_retry_streaming_tool_use_rejection_from_unary_converse(bedrock_client, alist, messages):
    """A unary request rejected for streaming tool use propagates instead of retrying forever."""
    bedrock_client.converse.side_effect = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "This model doesn't support tool use in streaming mode.",
            }
        },
        "Converse",
    )

    model = BedrockModel(model_id="us.meta.llama4-scout-17b-instruct-v1:0", streaming=False)
    with pytest.raises(ClientError):
        await alist(model.stream(messages))

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_remembers_streaming_tool_use_rejection_per_model(bedrock_client, alist, messages):
    """After one fallback, later turns on the same model skip streaming.

    Guards against https://github.com/strands-agents/harness-sdk/issues/5445 —
    every turn on an affected model paid one failed streamed call before this.
    """
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "This model doesn't support tool use in streaming mode.",
            }
        },
        "ConverseStream",
    )
    bedrock_client.converse_stream.side_effect = validation_error
    bedrock_client.converse.return_value = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [{"text": "done"}],
            }
        },
        "stopReason": "end_turn",
    }

    model = BedrockModel(model_id="us.meta.llama4-scout-17b-instruct-v1:0")

    await alist(model.stream(messages))
    assert model._streaming_tool_use_unsupported_model_id == "us.meta.llama4-scout-17b-instruct-v1:0"

    await alist(model.stream(messages))

    bedrock_client.converse_stream.assert_called_once()
    assert bedrock_client.converse.call_count == 2


@pytest.mark.parametrize("first_rejection", ["streaming_tool_use", "turn_separation"])
@pytest.mark.asyncio
async def test_stream_composes_streaming_and_turn_separation_fallbacks(
    bedrock_client,
    alist,
    first_rejection,
    tool_result_turn_messages,
    separated_tool_result_turn_messages,
):
    """Both ValidationException fallbacks compose within a single call, in either order.

    Guards against https://github.com/strands-agents/harness-sdk/issues/5445 and
    https://github.com/strands-agents/harness-sdk/issues/1223 applying to the same
    model: the first fallback's retry can surface the second rejection, and both
    memos must still be recorded.
    """
    streaming_tool_use_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "This model doesn't support tool use in streaming mode.",
            }
        },
        "ConverseStream",
    )
    turn_separation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.3.content: "
                    "Conversation blocks and tool result blocks cannot be provided in the same turn."
                ),
            }
        },
        "ConverseStream",
    )
    unary_response = {
        "output": {"message": {"role": "assistant", "content": [{"text": "Done"}]}},
        "stopReason": "end_turn",
    }
    if first_rejection == "streaming_tool_use":
        bedrock_client.converse_stream.side_effect = [streaming_tool_use_error]
        bedrock_client.converse.side_effect = [turn_separation_error, unary_response]
    else:
        bedrock_client.converse_stream.side_effect = [turn_separation_error, streaming_tool_use_error]
        bedrock_client.converse.side_effect = [unary_response]
    model = BedrockModel(model_id="us.meta.llama4-maverick-17b-instruct-v1:0")

    await alist(model.stream(tool_result_turn_messages))

    assert model._streaming_tool_use_unsupported_model_id == "us.meta.llama4-maverick-17b-instruct-v1:0"
    assert model._tool_result_turn_separation_model_id == "us.meta.llama4-maverick-17b-instruct-v1:0"
    if first_rejection == "streaming_tool_use":
        bedrock_client.converse_stream.assert_called_once()
        assert bedrock_client.converse.call_count == 2
    else:
        assert bedrock_client.converse_stream.call_count == 2
        bedrock_client.converse.assert_called_once()
    tru_final_messages = bedrock_client.converse.call_args.kwargs["messages"]
    assert tru_final_messages == separated_tool_result_turn_messages


@pytest.mark.asyncio
async def test_stream_propagates_rejection_after_both_fallbacks_are_spent(
    bedrock_client,
    alist,
    tool_result_turn_messages,
):
    """A rejection neither fallback can fix propagates, and the failed separation is not remembered.

    Guards against https://github.com/strands-agents/harness-sdk/issues/5445 and
    https://github.com/strands-agents/harness-sdk/issues/1223: once streaming has
    flipped to unary and the turns are already separated, a further rejection has
    no fallback left and must surface.
    """
    streaming_tool_use_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "This model doesn't support tool use in streaming mode.",
            }
        },
        "ConverseStream",
    )
    turn_separation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.3.content: "
                    "Conversation blocks and tool result blocks cannot be provided in the same turn."
                ),
            }
        },
        "Converse",
    )
    bedrock_client.converse_stream.side_effect = [streaming_tool_use_error]
    bedrock_client.converse.side_effect = [turn_separation_error, turn_separation_error]
    model = BedrockModel(model_id="us.meta.llama4-maverick-17b-instruct-v1:0")

    with pytest.raises(ClientError):
        await alist(model.stream(tool_result_turn_messages))

    assert model._streaming_tool_use_unsupported_model_id == "us.meta.llama4-maverick-17b-instruct-v1:0"
    assert model._tool_result_turn_separation_model_id is None
    bedrock_client.converse_stream.assert_called_once()
    assert bedrock_client.converse.call_count == 2


def test_format_request_separates_tool_result_turns_for_remembered_model(
    bedrock_client,
    tool_result_turn_messages,
    separated_tool_result_turn_messages,
):
    """Remembered model formatting separates incompatible user turns."""
    _ = bedrock_client
    model = BedrockModel(model_id="us.meta.llama4-maverick-17b-instruct-v1:0")
    model._tool_result_turn_separation_model_id = "us.meta.llama4-maverick-17b-instruct-v1:0"

    tru_messages = model.format_request(tool_result_turn_messages)["messages"]

    assert tru_messages == separated_tool_result_turn_messages


@pytest.mark.asyncio
async def test_count_tokens_separates_tool_result_turns_for_remembered_model(
    bedrock_client,
    tool_result_turn_messages,
    separated_tool_result_turn_messages,
):
    """Native token counting uses the same separated request as invocation."""
    bedrock_client.count_tokens.return_value = {"inputTokens": 42}
    model = BedrockModel(
        model_id="us.meta.llama4-maverick-17b-instruct-v1:0",
        use_native_token_count=True,
    )
    model._tool_result_turn_separation_model_id = "us.meta.llama4-maverick-17b-instruct-v1:0"

    await model.count_tokens(tool_result_turn_messages)

    tru_messages = bedrock_client.count_tokens.call_args.kwargs["input"]["converse"]["messages"]
    assert tru_messages == separated_tool_result_turn_messages


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_uses_separated_tool_result_turns_for_remembered_model(
    bedrock_client,
    alist,
    streaming,
    tool_result_turn_messages,
    separated_tool_result_turn_messages,
):
    """Remembered models skip the failing canonical request."""
    response = (
        {"stream": []}
        if streaming
        else {
            "output": {"message": {"role": "assistant", "content": [{"text": "Done"}]}},
            "stopReason": "end_turn",
        }
    )
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.return_value = response
    model = BedrockModel(
        model_id="us.meta.llama4-maverick-17b-instruct-v1:0",
        streaming=streaming,
    )
    model._tool_result_turn_separation_model_id = "us.meta.llama4-maverick-17b-instruct-v1:0"

    await alist(model.stream(tool_result_turn_messages))

    converse_method.assert_called_once()
    tru_messages = converse_method.call_args.kwargs["messages"]
    assert tru_messages == separated_tool_result_turn_messages


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_does_not_retry_when_tool_result_turns_cannot_be_separated(
    bedrock_client,
    alist,
    streaming,
    messages,
):
    """The targeted validation error is re-raised when no transform applies."""
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.3.content: "
                    "Conversation blocks and tool result blocks cannot be provided in the same turn."
                ),
            }
        },
        "ConverseStream" if streaming else "Converse",
    )
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = validation_error
    model = BedrockModel(model_id="us.meta.llama4-maverick-17b-instruct-v1:0", streaming=streaming)

    with pytest.raises(ClientError):
        await alist(model.stream(messages))

    converse_method.assert_called_once()


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_does_not_remember_separation_when_retry_fails(
    bedrock_client,
    alist,
    streaming,
    tool_result_turn_messages,
):
    """Tool-result separation is remembered only after Bedrock accepts the retry."""
    validation_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.3.content: "
                    "Conversation blocks and tool result blocks cannot be provided in the same turn."
                ),
            }
        },
        "ConverseStream" if streaming else "Converse",
    )
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = [validation_error, validation_error]
    model = BedrockModel(
        model_id="us.meta.llama4-maverick-17b-instruct-v1:0",
        streaming=streaming,
    )

    with pytest.raises(ClientError):
        await alist(model.stream(tool_result_turn_messages))

    assert model._tool_result_turn_separation_model_id is None

    converse_method.reset_mock(side_effect=True)
    converse_method.return_value = (
        {"stream": []}
        if streaming
        else {
            "output": {"message": {"role": "assistant", "content": [{"text": "Done"}]}},
            "stopReason": "end_turn",
        }
    )

    await alist(model.stream(tool_result_turn_messages))

    converse_method.assert_called_once()
    assert converse_method.call_args.kwargs["messages"] == tool_result_turn_messages


def test_separate_tool_result_turns_ignores_conversation_only_user_turns():
    """Adjacent conversation-only user turns do not gain a separator."""
    messages = [
        {"role": "user", "content": [{"text": "First"}]},
        {"role": "user", "content": [{"text": "Second"}]},
    ]

    assert BedrockModel._separate_tool_result_turns(messages) == messages


THINKING = {"type": "adaptive"}
DROP_BLOCK_THINKING = {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}


def _thinking_binding_error(operation_name):
    return ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": (
                    "messages.1.content.0: Invalid `signature` in `thinking` block. "
                    "The block is bound to a different conversation."
                ),
            }
        },
        operation_name,
    )


def _converse_response(streaming):
    if streaming:
        return {"stream": []}
    return {"output": {"message": {"role": "assistant", "content": [{"text": "Done"}]}}, "stopReason": "end_turn"}


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_retries_with_drop_block_on_thinking_binding_error(
    bedrock_client, alist, thinking_messages, streaming, caplog
):
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = [
        _thinking_binding_error("ConverseStream" if streaming else "Converse"),
        _converse_response(streaming),
    ]
    model = BedrockModel(
        model_id="m1",
        streaming=streaming,
        additional_request_fields={"thinking": THINKING, "anthropic_beta": ["other-beta"]},
    )

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        await alist(model.stream(thinking_messages))

    tru_fields = [call.kwargs["additionalModelRequestFields"] for call in converse_method.call_args_list]
    exp_fields = [
        {"thinking": THINKING, "anthropic_beta": ["other-beta"]},
        {"thinking": DROP_BLOCK_THINKING, "anthropic_beta": ["other-beta", "thinking-binding-controls-2026-08-01"]},
    ]
    assert tru_fields == exp_fields
    assert "retrying with drop_block" in caplog.text

    converse_method.reset_mock(side_effect=True)
    converse_method.return_value = _converse_response(streaming)

    await alist(model.stream(thinking_messages))

    converse_method.assert_called_once()
    assert converse_method.call_args.kwargs["additionalModelRequestFields"] == exp_fields[1]

    # A history without the stale blocks, like another conversation's or a compacted one, goes out unchanged.
    other_conversation = copy.deepcopy(thinking_messages)
    other_conversation[1]["content"][0]["reasoningContent"]["reasoningText"]["signature"] = "other-sig"
    converse_method.return_value = _converse_response(streaming)

    await alist(model.stream(other_conversation))

    assert converse_method.call_args.kwargs["additionalModelRequestFields"] == exp_fields[0]


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.asyncio
async def test_stream_retries_with_drop_block_without_thinking_config(
    bedrock_client, alist, thinking_messages, tool_spec, streaming
):
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = [
        _thinking_binding_error("ConverseStream" if streaming else "Converse"),
        _converse_response(streaming),
        _converse_response(streaming),
        _converse_response(streaming),
    ]
    model = BedrockModel(model_id="m1", streaming=streaming)

    await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages, [tool_spec], tool_choice={"any": {}}))

    tru_fields = [call.kwargs.get("additionalModelRequestFields") for call in converse_method.call_args_list]
    exp_retry_fields = {"anthropic_beta": ["thinking-binding-controls-2026-08-01"], "thinking": DROP_BLOCK_THINKING}
    assert tru_fields == [None, exp_retry_fields, exp_retry_fields, None]


@pytest.mark.asyncio
async def test_stream_drops_stale_thinking_set_in_additional_args(bedrock_client, alist, thinking_messages):
    bedrock_client.converse_stream.side_effect = [
        _thinking_binding_error("ConverseStream"),
        {"stream": []},
        {"stream": []},
    ]
    model = BedrockModel(model_id="m1", additional_args={"additionalModelRequestFields": {"thinking": THINKING}})

    await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages))

    tru_fields = [call.kwargs["additionalModelRequestFields"] for call in bedrock_client.converse_stream.call_args_list]
    exp_retry_fields = {"thinking": DROP_BLOCK_THINKING, "anthropic_beta": ["thinking-binding-controls-2026-08-01"]}
    assert tru_fields == [{"thinking": THINKING}, exp_retry_fields, exp_retry_fields]


@pytest.mark.parametrize(
    ("additional_request_fields", "tool_choice", "history"),
    [
        (
            {"thinking": {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "error"}}},
            None,
            "thinking_messages",
        ),
        (None, {"any": {}}, "thinking_messages"),
        ({"thinking": THINKING}, {"tool": {"name": "name"}}, "thinking_messages"),
        ({"thinking": THINKING}, None, "messages"),
    ],
)
@pytest.mark.asyncio
async def test_stream_does_not_retry_thinking_binding_error_without_drop_block(
    bedrock_client, alist, request, tool_spec, additional_request_fields, tool_choice, history
):
    bedrock_client.converse_stream.side_effect = _thinking_binding_error("ConverseStream")
    model = BedrockModel(model_id="m1", additional_request_fields=additional_request_fields)

    with pytest.raises(ClientError, match="bound to a different conversation"):
        await alist(model.stream(request.getfixturevalue(history), [tool_spec], tool_choice=tool_choice))

    bedrock_client.converse_stream.assert_called_once()
    assert not model._stale_thinking


@pytest.mark.asyncio
async def test_stream_does_not_retry_binding_message_on_non_validation_error(bedrock_client, alist, thinking_messages):
    error = _thinking_binding_error("ConverseStream")
    error.response["Error"]["Code"] = "InternalServerException"
    bedrock_client.converse_stream.side_effect = error
    model = BedrockModel(model_id="m1", additional_request_fields={"thinking": THINKING})

    with pytest.raises(ClientError, match="bound to a different conversation"):
        await alist(model.stream(thinking_messages))

    bedrock_client.converse_stream.assert_called_once()


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.parametrize(
    ("retry_error", "exp_exception"),
    [
        ({"Code": "ThrottlingException", "Message": "Rate exceeded"}, ModelThrottledException),
        (
            {"Code": "ValidationException", "Message": "Input is too long for requested model"},
            ContextWindowOverflowException,
        ),
        ({"Code": "ValidationException", "Message": "bound to a different conversation"}, ClientError),
    ],
)
@pytest.mark.asyncio
async def test_stream_maps_retry_error_to_sdk_exception(
    bedrock_client, alist, thinking_messages, streaming, retry_error, exp_exception
):
    operation_name = "ConverseStream" if streaming else "Converse"
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    converse_method.side_effect = [
        _thinking_binding_error(operation_name),
        ClientError({"Error": retry_error}, operation_name),
    ]
    model = BedrockModel(model_id="m1", streaming=streaming, additional_request_fields={"thinking": THINKING})

    with pytest.raises(exp_exception):
        await alist(model.stream(thinking_messages))

    assert converse_method.call_count == 2


@pytest.mark.asyncio
async def test_stream_does_not_keep_drop_block_after_rejected_retry(bedrock_client, alist, thinking_messages):
    temperature_error = ClientError(
        {"Error": {"Code": "ValidationException", "Message": "`temperature` may only be set to 1"}}, "ConverseStream"
    )
    bedrock_client.converse_stream.side_effect = [
        _thinking_binding_error("ConverseStream"),
        temperature_error,
        {"stream": []},
    ]
    model = BedrockModel(model_id="m1", temperature=0.2)

    with pytest.raises(ClientError, match="temperature"):
        await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages))

    assert "additionalModelRequestFields" not in bedrock_client.converse_stream.call_args.kwargs


@pytest.mark.asyncio
async def test_stream_drops_stale_thinking_only_for_remembered_model(bedrock_client, alist, thinking_messages):
    bedrock_client.converse_stream.return_value = {"stream": []}
    model = BedrockModel(model_id="m1", additional_request_fields={"thinking": THINKING})
    model._stale_thinking[("m1", "sig")] = None

    await alist(model.stream(thinking_messages))
    model.update_config(model_id="m2")
    await alist(model.stream(thinking_messages))

    tru_fields = [call.kwargs["additionalModelRequestFields"] for call in bedrock_client.converse_stream.call_args_list]
    exp_fields = [
        {"thinking": DROP_BLOCK_THINKING, "anthropic_beta": ["thinking-binding-controls-2026-08-01"]},
        {"thinking": THINKING},
    ]
    assert tru_fields == exp_fields


@pytest.mark.asyncio
async def test_general_exception_is_raised(bedrock_client, model, messages, alist):
    error_message = "Should be raised up"
    bedrock_client.converse_stream.side_effect = ValueError(error_message)

    with pytest.raises(ValueError) as excinfo:
        await alist(model.stream(messages))

    assert error_message in str(excinfo.value)
    bedrock_client.converse_stream.assert_called_once_with(
        modelId="m1", messages=messages, system=[], inferenceConfig={}
    )


@pytest.mark.asyncio
async def test_stream(bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist):
    bedrock_client.converse_stream.return_value = {"stream": ["e1", "e2"]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = ["e1", "e2"]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_with_system_prompt_content(bedrock_client, model, messages, alist):
    """Test stream method with system_prompt_content parameter."""
    bedrock_client.converse_stream.return_value = {"stream": ["e1", "e2"]}

    system_prompt_content = [{"text": "You are a helpful assistant."}, {"cachePoint": {"type": "default"}}]

    response = model.stream(messages, system_prompt_content=system_prompt_content)
    tru_chunks = await alist(response)
    exp_chunks = ["e1", "e2"]

    assert tru_chunks == exp_chunks

    # Verify the request was formatted with system_prompt_content
    expected_request = {
        "inferenceConfig": {},
        "modelId": "m1",
        "messages": messages,
        "system": system_prompt_content,
    }
    bedrock_client.converse_stream.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_backwards_compatibility_single_text_block(bedrock_client, model, messages, alist):
    """Test that single text block in system_prompt_content works with legacy system_prompt."""
    bedrock_client.converse_stream.return_value = {"stream": ["e1", "e2"]}

    system_prompt_content = [{"text": "You are a helpful assistant."}]

    response = model.stream(
        messages, system_prompt="You are a helpful assistant.", system_prompt_content=system_prompt_content
    )
    await alist(response)

    # Verify the request was formatted with system_prompt_content
    expected_request = {
        "inferenceConfig": {},
        "modelId": "m1",
        "messages": messages,
        "system": system_prompt_content,
    }
    bedrock_client.converse_stream.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_stream_input_guardrails(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "inputAssessment": {
                        "3e59qlue4hag": {
                            "wordPolicy": {
                                "customWords": [
                                    {
                                        "match": "CACTUS",
                                        "action": "BLOCKED",
                                        "detected": True,
                                    }
                                ]
                            }
                        }
                    }
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        metadata_event,
    ]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_stream_input_guardrails_full_trace(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    """Test guardrails are correctly detected also with guardrail_trace="enabled_full".
    In that case bedrock returns all filters, including those not detected/blocked."""
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "inputAssessment": {
                        "jrv9qlue4hag": {
                            "contentPolicy": {
                                "filters": [
                                    {
                                        "action": "NONE",
                                        "confidence": "NONE",
                                        "detected": False,
                                        "filterStrength": "HIGH",
                                        "type": "SEXUAL",
                                    },
                                    {
                                        "action": "BLOCKED",
                                        "confidence": "LOW",
                                        "detected": True,
                                        "filterStrength": "HIGH",
                                        "type": "VIOLENCE",
                                    },
                                    {
                                        "action": "NONE",
                                        "confidence": "NONE",
                                        "detected": False,
                                        "filterStrength": "HIGH",
                                        "type": "HATE",
                                    },
                                    {
                                        "action": "NONE",
                                        "confidence": "NONE",
                                        "detected": False,
                                        "filterStrength": "HIGH",
                                        "type": "INSULTS",
                                    },
                                    {
                                        "action": "NONE",
                                        "confidence": "NONE",
                                        "detected": False,
                                        "filterStrength": "HIGH",
                                        "type": "PROMPT_ATTACK",
                                    },
                                    {
                                        "action": "NONE",
                                        "confidence": "NONE",
                                        "detected": False,
                                        "filterStrength": "HIGH",
                                        "type": "MISCONDUCT",
                                    },
                                ]
                            }
                        }
                    }
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        metadata_event,
    ]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_stream_output_guardrails(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    model.update_config(guardrail_redact_input=False, guardrail_redact_output=True)
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "outputAssessments": {
                        "3e59qlue4hag": [
                            {
                                "wordPolicy": {
                                    "customWords": [
                                        {
                                            "match": "CACTUS",
                                            "action": "BLOCKED",
                                            "detected": True,
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [
        {"redactContent": {"redactAssistantContentMessage": "[Assistant output redacted.]"}},
        metadata_event,
    ]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_output_guardrails_redacts_input_and_output(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    model.update_config(guardrail_redact_output=True)
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "outputAssessments": {
                        "3e59qlue4hag": [
                            {
                                "wordPolicy": {
                                    "customWords": [
                                        {
                                            "match": "CACTUS",
                                            "action": "BLOCKED",
                                            "detected": True,
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        {"redactContent": {"redactAssistantContentMessage": "[Assistant output redacted.]"}},
        metadata_event,
    ]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_output_no_blocked_guardrails_doesnt_redact(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "outputAssessments": {
                        "3e59qlue4hag": [
                            {
                                "wordPolicy": {
                                    "customWords": [
                                        {
                                            "match": "CACTUS",
                                            "action": "NONE",
                                            "detected": True,
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [metadata_event]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_stream_guardrails_redacts_without_trace(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    """Redaction still occurs when guardrail_trace="disabled" returns no assessment.

    Bedrock reports a guardrail_intervened stop reason without a trace, so redaction keys off the
    stop reason. Guards against https://github.com/strands-agents/harness-sdk/issues/3612.
    """
    message_stop_event = {"messageStop": {"stopReason": "guardrail_intervened"}}
    metadata_event = {"metadata": {"usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}}}
    bedrock_client.converse_stream.return_value = {"stream": [message_stop_event, metadata_event]}

    model.update_config(additional_request_fields=additional_request_fields)
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [
        message_stop_event,
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        metadata_event,
    ]

    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_guardrails_redacts_without_trace_non_streaming(bedrock_client, alist, messages):
    """Non-streaming redaction keys off the guardrail_intervened stop reason when no trace is returned.

    Guards against https://github.com/strands-agents/harness-sdk/issues/3612.
    """
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "stopReason": "guardrail_intervened",
    }

    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "guardrail_intervened", "additionalModelResponseFields": None}},
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
    ]

    assert tru_events == exp_events
    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_guardrails_redacts_exactly_once_across_metadata_events(bedrock_client, model, messages, alist):
    """Redaction fires at most once even when Bedrock emits multiple metadata events.

    Exercises the redaction_emitted guard. Guards against
    https://github.com/strands-agents/harness-sdk/issues/3612.
    """
    message_stop_event = {"messageStop": {"stopReason": "guardrail_intervened"}}
    metadata_event = {"metadata": {"usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}}}
    bedrock_client.converse_stream.return_value = {"stream": [message_stop_event, metadata_event, metadata_event]}

    response = model.stream(messages)

    tru_chunks = await alist(response)
    exp_chunks = [
        message_stop_event,
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        metadata_event,
        metadata_event,
    ]

    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_non_guardrail_stop_reason_doesnt_redact(bedrock_client, model, messages, alist):
    """A non-guardrail_intervened stop reason with no trace must not trigger redaction.

    Guards against https://github.com/strands-agents/harness-sdk/issues/3612.
    """
    message_stop_event = {"messageStop": {"stopReason": "end_turn"}}
    metadata_event = {"metadata": {"usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}}}
    bedrock_client.converse_stream.return_value = {"stream": [message_stop_event, metadata_event]}

    response = model.stream(messages)

    tru_chunks = await alist(response)
    exp_chunks = [message_stop_event, metadata_event]

    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_guardrails_masked_content_does_not_redact(bedrock_client, model, messages, alist):
    """Bedrock reports guardrail_intervened even when a policy only ANONYMIZED (masked) content.

    The SDK must preserve the masked message rather than replacing it with the redaction placeholder,
    since Bedrock has already substituted the sensitive spans in place.
    """
    message_stop_event = {"messageStop": {"stopReason": "guardrail_intervened"}}
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "trace": {
                "guardrail": {
                    "outputAssessments": {
                        "8oi5sp73w4ca": [
                            {
                                "sensitiveInformationPolicy": {
                                    "regexes": [
                                        {
                                            "action": "ANONYMIZED",
                                            "detected": True,
                                            "match": "Hello",
                                            "name": "BLOCKING_HELLO",
                                            "regex": "Hello",
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [message_stop_event, metadata_event]}

    response = model.stream(messages)

    tru_chunks = await alist(response)
    exp_chunks = [message_stop_event, metadata_event]

    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_guardrails_masked_content_does_not_redact_non_streaming(bedrock_client, alist, messages):
    """Non-streaming: guardrail_intervened + ANONYMIZED-only trace must not trigger redaction."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "{BLOCKING_HELLO}! 👋"}]}},
        "stopReason": "guardrail_intervened",
        "trace": {
            "guardrail": {
                "outputAssessments": {
                    "8oi5sp73w4ca": [
                        {
                            "sensitiveInformationPolicy": {
                                "regexes": [
                                    {
                                        "action": "ANONYMIZED",
                                        "detected": True,
                                        "match": "Hello",
                                        "name": "BLOCKING_HELLO",
                                        "regex": "Hello",
                                    }
                                ]
                            },
                        }
                    ]
                }
            }
        },
    }

    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    assert not any("redactContent" in event for event in tru_events)


@pytest.mark.asyncio
async def test_stream_output_no_guardrail_redact(
    bedrock_client, model, messages, tool_spec, model_id, additional_request_fields, alist
):
    metadata_event = {
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 245},
            "trace": {
                "guardrail": {
                    "outputAssessments": {
                        "3e59qlue4hag": [
                            {
                                "wordPolicy": {
                                    "customWords": [
                                        {
                                            "match": "CACTUS",
                                            "action": "BLOCKED",
                                            "detected": True,
                                        }
                                    ]
                                },
                            }
                        ]
                    },
                }
            },
        }
    }
    bedrock_client.converse_stream.return_value = {"stream": [metadata_event]}

    request = {
        "additionalModelRequestFields": additional_request_fields,
        "inferenceConfig": {},
        "modelId": model_id,
        "messages": messages,
        "system": [],
        "toolConfig": {
            "tools": [{"toolSpec": tool_spec}],
            "toolChoice": {"auto": {}},
        },
    }

    model.update_config(
        additional_request_fields=additional_request_fields,
        guardrail_redact_output=False,
        guardrail_redact_input=False,
    )
    response = model.stream(messages, [tool_spec])

    tru_chunks = await alist(response)
    exp_chunks = [metadata_event]

    assert tru_chunks == exp_chunks
    bedrock_client.converse_stream.assert_called_once_with(**request)


@pytest.mark.asyncio
async def test_stream_with_streaming_false(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "stopReason": "end_turn",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn", "additionalModelResponseFields": None}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_with_streaming_false_and_tool_use(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [{"toolUse": {"toolUseId": "123", "name": "dummyTool", "input": {"hello": "world!"}}}],
            }
        },
        "stopReason": "tool_use",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "123", "name": "dummyTool"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"hello": "world!"}'}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use", "additionalModelResponseFields": None}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_with_streaming_false_and_reasoning(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "reasoningContent": {
                            "reasoningText": {"text": "Thinking really hard....", "signature": "123"},
                        }
                    }
                ],
            }
        },
        "stopReason": "tool_use",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Thinking really hard...."}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "123"}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use", "additionalModelResponseFields": None}},
    ]
    assert tru_events == exp_events

    # Verify converse was called
    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_and_reasoning_no_signature(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "reasoningContent": {
                            "reasoningText": {"text": "Thinking really hard...."},
                        }
                    }
                ],
            }
        },
        "stopReason": "tool_use",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Thinking really hard...."}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use", "additionalModelResponseFields": None}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_with_streaming_false_with_metrics_and_usage(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "usage": {"inputTokens": 1234, "outputTokens": 1234, "totalTokens": 2468},
        "metrics": {"latencyMs": 1234},
        "stopReason": "tool_use",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use", "additionalModelResponseFields": None}},
        {
            "metadata": {
                "usage": {"inputTokens": 1234, "outputTokens": 1234, "totalTokens": 2468},
                "metrics": {"latencyMs": 1234},
            }
        },
    ]
    assert tru_events == exp_events

    # Verify converse was called
    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_input_guardrails(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "trace": {
            "guardrail": {
                "inputAssessment": {
                    "3e59qlue4hag": {
                        "wordPolicy": {"customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]}
                    }
                }
            }
        },
        "stopReason": "end_turn",
    }

    # Create model and call stream
    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn", "additionalModelResponseFields": None}},
        {
            "metadata": {
                "trace": {
                    "guardrail": {
                        "inputAssessment": {
                            "3e59qlue4hag": {
                                "wordPolicy": {
                                    "customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]
                                }
                            }
                        }
                    }
                }
            }
        },
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_output_guardrails(bedrock_client, alist, messages):
    """Test stream method with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "trace": {
            "guardrail": {
                "outputAssessments": {
                    "3e59qlue4hag": [
                        {
                            "wordPolicy": {"customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]},
                        }
                    ]
                },
            }
        },
        "stopReason": "end_turn",
    }

    model = BedrockModel(model_id="test-model", streaming=False)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn", "additionalModelResponseFields": None}},
        {
            "metadata": {
                "trace": {
                    "guardrail": {
                        "outputAssessments": {
                            "3e59qlue4hag": [
                                {
                                    "wordPolicy": {
                                        "customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        },
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_output_guardrails_redacts_output(bedrock_client, alist, messages):
    """Test that output redaction is emitted for a blocked guardrail with streaming=False."""
    bedrock_client.converse.return_value = {
        "output": {"message": {"role": "assistant", "content": [{"text": "test"}]}},
        "trace": {
            "guardrail": {
                "outputAssessments": {
                    "3e59qlue4hag": [
                        {
                            "wordPolicy": {"customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]},
                        }
                    ]
                },
            }
        },
        "stopReason": "end_turn",
    }

    model = BedrockModel(model_id="test-model", streaming=False, guardrail_redact_output=True)
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "test"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn", "additionalModelResponseFields": None}},
        {
            "metadata": {
                "trace": {
                    "guardrail": {
                        "outputAssessments": {
                            "3e59qlue4hag": [
                                {
                                    "wordPolicy": {
                                        "customWords": [{"match": "CACTUS", "action": "BLOCKED", "detected": True}]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        },
        {"redactContent": {"redactUserContentMessage": "[User input redacted.]"}},
        {"redactContent": {"redactAssistantContentMessage": "[Assistant output redacted.]"}},
    ]
    assert tru_events == exp_events

    bedrock_client.converse.assert_called_once()
    bedrock_client.converse_stream.assert_not_called()


@pytest.mark.parametrize(
    "content_events",
    [
        [
            {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "123", "name": "TestOutputModel"}}}},
            {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"name": "John", "age": 30}'}}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "tool_use"}},
        ],
        [
            {"contentBlockDelta": {"delta": {"text": '{"name": "John", "age": 30}'}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ],
    ],
    ids=["tool_use", "native_json_text"],
)
@pytest.mark.asyncio
async def test_structured_output(native_output_client, model, test_output_model_cls, alist, content_events):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    native_output_client.converse_stream.return_value = {
        "stream": [{"messageStart": {"role": "assistant"}}, *content_events]
    }

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_output = events[-1]
    exp_output = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_output == exp_output


FORCED_TOOL_CHOICE_REJECTION = "This model doesn't support the toolConfig.toolChoice.tool field."
NATIVE_OUTPUT_REJECTION = "This model doesn't support the outputConfig field."


class Scores(pydantic.BaseModel):
    scores: dict[str, int]


def _validation_error(message):
    return ClientError({"Error": {"Code": "ValidationException", "Message": message}}, "ConverseStream")


def _mechanism(request):
    """The structured output mechanism a sent Converse request uses."""
    if "tool" in request["toolConfig"]["toolChoice"]:
        return "forced"
    return "native" if "outputConfig" in request else "auto"


@pytest.fixture
def native_output_client(bedrock_client):
    """A client whose botocore accepts the Converse outputConfig field."""
    bedrock_client.meta.service_model.operation_model.return_value.input_shape.members = {"outputConfig": {}}
    return bedrock_client


@pytest.fixture
def stream_structured_output(model, test_output_model_cls, alist):
    async def stream_structured_output(messages, output_model=None):
        output_model = output_model or test_output_model_cls
        tool_spec = convert_pydantic_to_tool_spec(output_model)
        await alist(
            model.stream(
                messages,
                [tool_spec],
                tool_choice={"tool": {"name": tool_spec["name"]}},
                structured_output_model=output_model,
            )
        )

    return stream_structured_output


@pytest.mark.parametrize(
    "model_id",
    [
        "us.anthropic.claude-opus-5-5",
        "global.anthropic.claude-haiku-5-5",  # accepts forcing; False on purpose so the retry keeps thinking (#6236)
    ],
)
@pytest.mark.asyncio
async def test_stream_structured_output_starts_at_native_when_the_model_info_forbids_forcing(
    native_output_client, test_output_model_cls, messages, alist, model_id
):
    """A model the shared model info says cannot be forced skips the forced request entirely."""
    native_output_client.converse_stream.return_value = {"stream": []}
    model = BedrockModel(model_id=model_id)
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)

    await alist(
        model.stream(
            messages,
            [tool_spec],
            tool_choice={"tool": {"name": tool_spec["name"]}},
            structured_output_model=test_output_model_cls,
        )
    )

    native_output_client.converse_stream.assert_called_once()
    assert _mechanism(native_output_client.converse_stream.call_args.kwargs) == "native"


@pytest.mark.asyncio
async def test_stream_structured_output_skips_native_when_the_model_info_override_lacks_it(
    native_output_client, test_output_model_cls, messages, alist
):
    native_output_client.converse_stream.side_effect = [_validation_error(FORCED_TOOL_CHOICE_REJECTION), {"stream": []}]
    model = BedrockModel(
        model_id="m1", model_info=ModelInfo(capabilities=ModelCapabilities(native_structured_output=False))
    )
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)

    await alist(
        model.stream(
            messages,
            [tool_spec],
            tool_choice={"tool": {"name": tool_spec["name"]}},
            structured_output_model=test_output_model_cls,
        )
    )

    tru_mechanisms = [_mechanism(call.kwargs) for call in native_output_client.converse_stream.call_args_list]
    assert tru_mechanisms == ["forced", "auto"]


@pytest.mark.parametrize(
    ("rejections", "exp_mechanisms"),
    [
        ([], ["forced"]),
        ([FORCED_TOOL_CHOICE_REJECTION], ["forced", "native"]),
        ([FORCED_TOOL_CHOICE_REJECTION, NATIVE_OUTPUT_REJECTION], ["forced", "native", "auto"]),
    ],
)
@pytest.mark.asyncio
async def test_stream_structured_output_falls_back_to_next_mechanism(
    native_output_client, stream_structured_output, messages, rejections, exp_mechanisms
):
    native_output_client.converse_stream.side_effect = [*map(_validation_error, rejections), {"stream": []}]

    await stream_structured_output(messages)

    tru_mechanisms = [_mechanism(call.kwargs) for call in native_output_client.converse_stream.call_args_list]
    assert tru_mechanisms == exp_mechanisms

    native_output_client.converse_stream.reset_mock(side_effect=True)
    native_output_client.converse_stream.return_value = {"stream": []}

    await stream_structured_output(messages)

    native_output_client.converse_stream.assert_called_once()
    assert _mechanism(native_output_client.converse_stream.call_args.kwargs) == exp_mechanisms[-1]


@pytest.mark.parametrize(
    ("supports_native_output", "output_model", "exp_warning"),
    [
        (True, Scores, r"cannot represent Scores \(dict fields\)"),
        (False, None, r"requires botocore>=1\.42\.42"),
    ],
    ids=["unrepresentable_schema", "old_botocore"],
)
@pytest.mark.asyncio
async def test_stream_structured_output_skips_native(
    bedrock_client, stream_structured_output, messages, supports_native_output, output_model, exp_warning
):
    members = {"outputConfig": {}} if supports_native_output else {}
    bedrock_client.meta.service_model.operation_model.return_value.input_shape.members = members
    bedrock_client.converse_stream.side_effect = [_validation_error(FORCED_TOOL_CHOICE_REJECTION), {"stream": []}]

    with pytest.warns(UserWarning, match=exp_warning):
        await stream_structured_output(messages, output_model)

    tru_mechanisms = [_mechanism(call.kwargs) for call in bedrock_client.converse_stream.call_args_list]
    assert tru_mechanisms == ["forced", "auto"]


@pytest.mark.asyncio
async def test_stream_structured_output_surfaces_unrelated_error(
    native_output_client, stream_structured_output, messages
):
    native_output_client.converse_stream.side_effect = _validation_error("Malformed input request")

    with pytest.raises(ClientError, match="Malformed input request"):
        await stream_structured_output(messages)

    native_output_client.converse_stream.assert_called_once()


@pytest.mark.asyncio
async def test_stream_structured_output_separates_tool_result_turns(
    native_output_client, stream_structured_output, tool_result_turn_messages, separated_tool_result_turn_messages
):
    native_output_client.converse_stream.side_effect = [
        _validation_error("Conversation blocks and tool result blocks cannot be provided in the same turn."),
        _validation_error(FORCED_TOOL_CHOICE_REJECTION),
        {"stream": []},
    ]

    await stream_structured_output(tool_result_turn_messages)

    tru_requests = [
        (_mechanism(call.kwargs), call.kwargs["messages"])
        for call in native_output_client.converse_stream.call_args_list
    ]
    exp_requests = [
        ("forced", tool_result_turn_messages),
        ("forced", separated_tool_result_turn_messages),
        ("native", separated_tool_result_turn_messages),
    ]
    assert tru_requests == exp_requests


@pytest.mark.parametrize(
    ("config", "exp_request_fields"),
    [
        ({"additional_request_fields": {"thinking": THINKING}}, {"thinking": THINKING}),
        (
            {
                "additional_request_fields": {"thinking": THINKING},
                "additional_args": {"additionalModelRequestFields": {"user": 1}},
            },
            {"user": 1},
        ),
    ],
    ids=["thinking_restored", "additional_args_wins"],
)
@pytest.mark.parametrize("mechanism", ["native", "auto"])
def test_structured_output_request_rebuilds_request_fields_for_auto_tool_choice(
    bedrock_client, messages, test_output_model_cls, config, exp_request_fields, mechanism
):
    model = BedrockModel(model_id="m1", **config)
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)
    forced_request = model.format_request(messages, [tool_spec], tool_choice={"tool": {"name": tool_spec["name"]}})

    tru_request = model._structured_output_request(forced_request, mechanism, test_output_model_cls)

    assert tru_request["toolConfig"]["toolChoice"] == {"auto": {}}
    assert tru_request["additionalModelRequestFields"] == exp_request_fields


def test_structured_output_request_native_keeps_output_config(bedrock_client, messages, test_output_model_cls):
    model = BedrockModel(model_id="m1", additional_args={"outputConfig": {"effort": "high"}})
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)
    forced_request = model.format_request(messages, [tool_spec], tool_choice={"tool": {"name": tool_spec["name"]}})

    tru_output_config = model._structured_output_request(forced_request, "native", test_output_model_cls)[
        "outputConfig"
    ]
    tru_schema = json.loads(tru_output_config["textFormat"]["structure"]["jsonSchema"].pop("schema"))
    exp_output_config = {
        "effort": "high",
        "textFormat": {"type": "json_schema", "structure": {"jsonSchema": {"name": "TestOutputModel"}}},
    }
    exp_schema = {
        "type": "object",
        "title": "TestOutputModel",
        "properties": {"name": {"type": "string", "title": "Name"}, "age": {"type": "integer", "title": "Age"}},
        "additionalProperties": False,
        "required": ["name", "age"],
    }
    assert tru_output_config == exp_output_config
    assert tru_schema == exp_schema


def test_structured_output_request_native_wraps_root_model(bedrock_client, messages):
    class Tags(pydantic.RootModel[list[str]]):
        """Tags for the page."""

    model = BedrockModel(model_id="m1")
    tool_spec = convert_pydantic_to_tool_spec(Tags)
    forced_request = model.format_request(messages, [tool_spec], tool_choice={"tool": {"name": tool_spec["name"]}})

    tru_output_config = model._structured_output_request(forced_request, "native", Tags)["outputConfig"]
    tru_schema = json.loads(tru_output_config["textFormat"]["structure"]["jsonSchema"]["schema"])
    exp_schema = {
        "type": "object",
        "description": "Tags for the page.",
        "title": "Tags",
        "properties": {"root": {"type": "array", "items": {"type": "string"}}},
        "additionalProperties": False,
        "required": ["root"],
    }
    assert tru_schema == exp_schema


@pytest.mark.skipif(sys.version_info < (3, 11), reason="This test requires Python 3.11 or higher (need add_note)")
@pytest.mark.asyncio
async def test_add_note_on_client_error(bedrock_client, model, alist, messages):
    """Test that add_note is called on ClientError with region and model ID information."""
    # Mock the client error response
    error_response = {"Error": {"Code": "ValidationException", "Message": "Some error message"}}
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

    # Call the stream method which should catch and add notes to the exception
    with pytest.raises(ClientError) as err:
        await alist(model.stream(messages))

    assert err.value.__notes__ == ["└ Bedrock region: us-west-2", "└ Model id: m1"]


@pytest.mark.asyncio
async def test_add_note_on_client_error_without_add_notes(bedrock_client, model, alist, messages):
    """Test that when add_note is not used, the region & model are still included in the error output."""
    with unittest.mock.patch.object(_exception_notes, "supports_add_note", False):
        # Mock the client error response
        error_response = {"Error": {"Code": "ValidationException", "Message": "Some error message"}}
        bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

        # Call the stream method which should catch and add notes to the exception
        with pytest.raises(ClientError) as err:
            await alist(model.stream(messages))

    error_str = "".join(traceback.format_exception(err.value))
    assert "└ Bedrock region: us-west-2" in error_str
    assert "└ Model id: m1" in error_str


@pytest.mark.asyncio
async def test_no_add_note_when_not_available(bedrock_client, model, alist, messages):
    """Verify that on any python version (even < 3.11 where add_note is not available, we get the right exception)."""
    # Mock the client error response
    error_response = {"Error": {"Code": "ValidationException", "Message": "Some error message"}}
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

    # Call the stream method which should catch and add notes to the exception
    with pytest.raises(ClientError):
        await alist(model.stream(messages))


@pytest.mark.skipif(sys.version_info < (3, 11), reason="This test requires Python 3.11 or higher (need add_note)")
@pytest.mark.asyncio
async def test_add_note_on_access_denied_exception(bedrock_client, model, alist, messages):
    """Test that add_note adds documentation link for AccessDeniedException."""
    # Mock the client error response for access denied
    error_response = {
        "Error": {
            "Code": "AccessDeniedException",
            "Message": "An error occurred (AccessDeniedException) when calling the ConverseStream operation: "
            "You don't have access to the model with the specified model ID.",
        }
    }
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

    # Call the stream method which should catch and add notes to the exception
    with pytest.raises(ClientError) as err:
        await alist(model.stream(messages))

    assert err.value.__notes__ == [
        "└ Bedrock region: us-west-2",
        "└ Model id: m1",
        "└ For more information see "
        "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#required-iam-permissions",
    ]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="This test requires Python 3.11 or higher (need add_note)")
@pytest.mark.asyncio
async def test_add_note_on_validation_exception_identifier(bedrock_client, model, alist, messages):
    """Test that add_note adds documentation link for ValidationException about invalid model identifier."""
    # Mock the client error response for invalid model identifier
    error_response = {
        "Error": {
            "Code": "ValidationException",
            "Message": "An error occurred (ValidationException) when calling the ConverseStream operation: "
            "The provided model identifier is invalid.",
        }
    }
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

    # Call the stream method which should catch and add notes to the exception
    with pytest.raises(ClientError) as err:
        await alist(model.stream(messages))

    assert err.value.__notes__ == [
        "└ Bedrock region: us-west-2",
        "└ Model id: m1",
        "└ For more information see "
        "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#model-identifier-is-invalid",
    ]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="This test requires Python 3.11 or higher (need add_note)")
@pytest.mark.asyncio
async def test_add_note_on_validation_exception_throughput(bedrock_client, model, alist, messages):
    """Test that add_note adds documentation link for ValidationException about on-demand throughput."""
    # Mock the client error response for validation exception
    error_response = {
        "Error": {
            "Code": "ValidationException",
            "Message": "An error occurred (ValidationException) when calling the ConverseStream operation: "
            "Invocation of model ID anthropic.claude-3-7-sonnet-20250219-v1:0 with on-demand throughput "
            "isn’t supported. Retry your request with the ID or ARN of an inference profile that contains "
            "this model.",
        }
    }
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConversationStream")

    # Call the stream method which should catch and add notes to the exception
    with pytest.raises(ClientError) as err:
        await alist(model.stream(messages))

    assert err.value.__notes__ == [
        "└ Bedrock region: us-west-2",
        "└ Model id: m1",
        "└ For more information see "
        "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#on-demand-throughput-isnt-supported",
    ]


@pytest.mark.parametrize(
    "overflow_message",
    [
        "Input is too long for requested model",
        "input length and `max_tokens` exceed context limit",
        "too many total text bytes",
        "prompt is too long: 903884 tokens > 200000 maximum",
        "This model's maximum context length is 202752 tokens.",
        # Nova wording (#5739)
        "Input Tokens Exceeded: Number of input tokens exceeds maximum length. Please update the input to try again.",
        # Media-limit wording (#6402)
        "Too much media: 0 document pages + 101 images > 100",
        "too many images and documents: 601 + 0 > 600",
        "Request contains 101 image inputs but this model supports at most 100.",
    ],
)
@pytest.mark.asyncio
async def test_stream_context_window_overflow(overflow_message, bedrock_client, model, alist, messages):
    """Test that ClientError with overflow messages raises ContextWindowOverflowException."""
    error_response = {
        "Error": {
            "Code": "ValidationException",
            "Message": f"An error occurred (ValidationException) when calling the ConverseStream operation: "
            f"The model returned the following errors: {overflow_message}",
        }
    }
    bedrock_client.converse_stream.side_effect = ClientError(error_response, "ConverseStream")

    with pytest.raises(ContextWindowOverflowException):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_agent_recovers_from_media_limit_error(bedrock_client):
    """Replace old tool result images and retry when Bedrock rejects the request for too much media (#6402)."""
    image = {"image": {"format": "png", "source": {"bytes": b"png"}}}
    history = [
        {"role": "user", "content": [{"text": "Take a screenshot."}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "screenshot", "input": {}}}]},
        {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "status": "success", "content": [image]}}]},
        {"role": "assistant", "content": [{"text": "Done."}]},
    ]
    media_limit_error = ClientError(
        {
            "Error": {
                "Code": "ValidationException",
                "Message": "The model returned the following errors: "
                "Too much media: 0 document pages + 101 images > 100",
            }
        },
        "ConverseStream",
    )
    answer = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "One."}}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    outcomes = iter([media_limit_error, answer])
    requests = []

    def converse_stream(**request):
        requests.append(copy.deepcopy(request))
        outcome = next(outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return {"stream": iter(outcome)}

    bedrock_client.converse_stream.side_effect = converse_stream
    agent = strands.Agent(model=BedrockModel(model_id="m1"), messages=copy.deepcopy(history), callback_handler=None)

    result = await agent.invoke_async("How many screenshots did you take?")

    assert result.stop_reason == "end_turn"
    assert len(requests) == 2
    prompt = {"role": "user", "content": [{"text": "How many screenshots did you take?"}]}

    def sent(tool_result_content):
        # The request omits the tool result status for this model.
        tool_result = {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "content": tool_result_content}}]}
        return [history[0], history[1], tool_result, history[3], prompt]

    assert requests[0]["messages"] == sent([image])
    assert requests[1]["messages"] == sent([{"text": "[image: png, 3 bytes]"}])


@pytest.mark.asyncio
async def test_stream_logging(bedrock_client, model, messages, caplog, alist):
    """Test that stream method logs debug messages at the expected stages."""

    # Set the logger to debug level to capture debug messages
    caplog.set_level(logging.DEBUG, logger="strands.models.bedrock")

    # Mock the response
    bedrock_client.converse_stream.return_value = {"stream": ["e1", "e2"]}

    # Execute the stream method
    response = model.stream(messages)
    await alist(response)

    # Check that the expected log messages are present
    log_text = caplog.text
    assert "formatting request" in log_text
    assert "request=<" in log_text
    assert "invoking model" in log_text
    assert "got response from model" in log_text
    assert "finished streaming response from model" in log_text


def test_format_request_cleans_tool_result_content_blocks(model, model_id):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"text": "Tool output"}],
                        "toolUseId": "tool123",
                        "status": "success",
                        "extraField": "should be removed",
                        "mcpMetadata": {"server": "test"},
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]
    expected = {"toolUseId": "tool123", "content": [{"text": "Tool output"}]}
    assert tool_result == expected
    assert "extraField" not in tool_result
    assert "mcpMetadata" not in tool_result
    assert "status" not in tool_result


def test_format_request_sends_json_and_xml_documents_as_txt_in_tool_results(model):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "tool123",
                        "content": [
                            {
                                "document": {
                                    "name": "record",
                                    "format": "json",
                                    "source": {"bytes": b'{"city":"Tokyo"}'},
                                }
                            },
                            {
                                "document": {
                                    "name": "city",
                                    "format": "xml",
                                    "source": {"location": {"type": "s3", "uri": "s3://bucket/city.xml"}},
                                }
                            },
                        ],
                    }
                }
            ],
        }
    ]

    tru_content = model.format_request(messages)["messages"][0]["content"][0]["toolResult"]["content"]
    exp_content = [
        {
            "document": {
                "name": "record",
                "format": "txt",
                "source": {"bytes": b'{"city":"Tokyo"}'},
            }
        },
        {
            "document": {
                "name": "city",
                "format": "txt",
                "source": {"s3Location": {"uri": "s3://bucket/city.xml"}},
            }
        },
    ]

    assert tru_content == exp_content


def test_format_request_message_content_normalizes_empty_tool_result_content(model, model_id):
    """Test that _format_request_message_content replaces empty toolResult content with a minimal text block.

    Some model providers (e.g., Nemotron) reject toolResult blocks with content: [] via the
    Converse API, while others (e.g., Claude) accept them. The SDK should normalize empty
    content arrays to ensure cross-model compatibility.

    See: https://github.com/strands-agents/harness-sdk/issues/2122
    """
    messages = [
        {"role": "user", "content": [{"text": "List tables"}]},
        {
            "role": "assistant",
            "content": [
                {"text": "Querying...\n"},
                {"toolUse": {"toolUseId": "tool_001", "name": "run_query", "input": {"sql": "SELECT 1"}}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "tool_001", "content": []}},
            ],
        },
    ]

    formatted_request = model.format_request(messages)

    tool_result = formatted_request["messages"][2]["content"][0]["toolResult"]
    assert tool_result["content"] == [{"text": ""}], "Empty toolResult content should be normalized to [{'text': ''}]"


@pytest.mark.parametrize("tool_input", [None, "", 0, False, [], "invalid", ["value"]])
def test_format_request_message_content_normalizes_non_dict_tool_use_input(model, tool_input):
    content = {
        "toolUse": {
            "toolUseId": "tool_001",
            "name": "run_query",
            "input": tool_input,
        }
    }

    assert model._format_request_message_content(content) == {
        "toolUse": {
            "input": {},
            "name": "run_query",
            "toolUseId": "tool_001",
        }
    }


@pytest.mark.parametrize(
    ("tool_input", "expected"),
    [
        ({"sql": "SELECT 1", "": None}, {"sql": "SELECT 1"}),
        ({"email": {"content": "<p>Hi</p>", "": None}}, {"email": {"content": "<p>Hi</p>"}}),
        ({"a": 1, " ": "x", "\t": "y"}, {"a": 1}),
        ({"keep": {"nested": {"ok": True, "": False}}}, {"keep": {"nested": {"ok": True}}}),
        ({"list": [{"": 1, "v": 2}, {"  ": 3}]}, {"list": [{"v": 2}, {}]}),
    ],
)
def test_format_request_message_content_strips_blank_tool_use_input_keys(model, tool_input, expected):
    content = {
        "toolUse": {
            "toolUseId": "tool_001",
            "name": "send_message",
            "input": tool_input,
        }
    }

    assert model._format_request_message_content(content) == {
        "toolUse": {
            "input": expected,
            "name": "send_message",
            "toolUseId": "tool_001",
        }
    }


def test_format_request_message_content_does_not_mutate_blank_tool_use_input_keys(model):
    tool_input = {"email": {"content": "<p>Hi</p>", "": None}}
    content = {
        "toolUse": {
            "toolUseId": "tool_001",
            "name": "send_message",
            "input": tool_input,
        }
    }

    model._format_request_message_content(content)

    assert "" in tool_input["email"], "Original tool input should not be mutated"


def test_format_request_message_content_strips_blank_tool_result_json_keys(model):
    tool_result_json = {"name": "widget", "": "x", "items": [{" ": 1, "id": 2}]}
    content = {
        "toolResult": {
            "toolUseId": "tool_001",
            "content": [{"json": tool_result_json}],
            "status": "success",
        }
    }

    formatted = model._format_request_message_content(content)

    assert formatted["toolResult"]["content"] == [{"json": {"name": "widget", "items": [{"id": 2}]}}]
    assert "" in tool_result_json, "Original tool result should not be mutated"


def test_format_request_message_content_does_not_mutate_empty_tool_result(model, model_id):
    """Test that normalizing empty toolResult content does not mutate the original messages."""
    messages = [
        {"role": "user", "content": [{"text": "List tables"}]},
        {
            "role": "assistant",
            "content": [
                {"toolUse": {"toolUseId": "tool_001", "name": "run_query", "input": {"sql": "SELECT 1"}}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "tool_001", "content": []}},
            ],
        },
    ]

    original_content = messages[2]["content"][0]["toolResult"]["content"]
    model.format_request(messages)

    assert original_content == [], "Original empty content list should not be mutated"


def test_format_request_message_content_empty_block_raises_type_error(model, model_id):
    messages = [{"role": "user", "content": [{}]}]

    with pytest.raises(TypeError, match="content_type=<None> \\| unsupported type"):
        model._format_bedrock_messages(messages)


def test_format_request_message_content_preserves_nonempty_tool_result_content(model, model_id):
    """Test that _format_request_message_content does not modify non-empty toolResult content."""
    messages = [
        {"role": "user", "content": [{"text": "List tables"}]},
        {
            "role": "assistant",
            "content": [
                {"text": "Querying...\n"},
                {"toolUse": {"toolUseId": "tool_001", "name": "run_query", "input": {"sql": "SELECT 1"}}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "tool_001", "content": [{"text": "some result"}]}},
            ],
        },
    ]

    formatted_request = model.format_request(messages)

    tool_result = formatted_request["messages"][2]["content"][0]["toolResult"]
    assert tool_result["content"] == [{"text": "some result"}]


def test_format_request_message_content_sends_an_offloaded_block_as_text(model, model_id):
    """Bedrock rejects unknown content block fields, so a placeholder reaches it as the text the model receives."""
    placeholder = offload_placeholder("drop", "[Dropped: ~1,200 tokens]", "tu-1", 1200)
    messages = [
        {
            "role": "user",
            "content": [
                placeholder,
                {"toolResult": {"toolUseId": "tu-1", "status": "success", "content": [placeholder]}},
            ],
        }
    ]

    formatted_messages = model._format_bedrock_messages(messages)

    assert formatted_messages[0]["content"] == [
        {"text": "[Dropped: ~1,200 tokens] [ref: tu-1]"},
        {"toolResult": {"toolUseId": "tu-1", "content": [{"text": "[Dropped: ~1,200 tokens] [ref: tu-1]"}]}},
    ]


def test_format_request_message_content_guard_content_without_qualifiers(model, model_id):
    """Test that _format_request_message_content accepts guardContent text blocks without qualifiers.

    The Bedrock GuardrailConverseTextBlock treats qualifiers as optional, so omitting it
    should not raise a KeyError.

    See: https://github.com/strands-agents/harness-sdk/issues/959
    """
    content = {"guardContent": {"text": {"text": "evaluate me"}}}

    formatted = model._format_request_message_content(content)

    assert formatted == {"guardContent": {"text": {"text": "evaluate me"}}}


def test_format_request_message_content_guard_content_with_qualifiers(model, model_id):
    """Test that _format_request_message_content forwards qualifiers when supplied."""
    content = {"guardContent": {"text": {"text": "evaluate me", "qualifiers": ["guard_content"]}}}

    formatted = model._format_request_message_content(content)

    assert formatted == {"guardContent": {"text": {"text": "evaluate me", "qualifiers": ["guard_content"]}}}


def test_format_request_removes_status_field_when_configured(model, model_id):
    model.update_config(include_tool_result_status=False)

    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"text": "Tool output"}],
                        "toolUseId": "tool123",
                        "status": "success",
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]
    expected = {"toolUseId": "tool123", "content": [{"text": "Tool output"}]}
    assert tool_result == expected
    assert "status" not in tool_result


def test_auto_behavior_anthropic_vs_non_anthropic(bedrock_client):
    model_anthropic = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")
    assert model_anthropic.get_config()["include_tool_result_status"] == "auto"

    model_non_anthropic = BedrockModel(model_id="amazon.titan-text-v1")
    assert model_non_anthropic.get_config()["include_tool_result_status"] == "auto"


def test_explicit_boolean_values_preserved(bedrock_client):
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", include_tool_result_status=True)
    assert model.get_config()["include_tool_result_status"] is True

    model2 = BedrockModel(model_id="amazon.titan-text-v1", include_tool_result_status=False)
    assert model2.get_config()["include_tool_result_status"] is False
    """Test that format_request keeps status field by default for anthropic.claude models."""
    # Default model is anthropic.claude, so should keep status
    model = BedrockModel()

    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"text": "Tool output"}],
                        "toolUseId": "tool123",
                        "status": "success",
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    # Verify toolResult contains status field by default
    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]
    expected = {"content": [{"text": "Tool output"}], "toolUseId": "tool123", "status": "success"}
    assert tool_result == expected
    assert "status" in tool_result


@pytest.mark.parametrize(
    ("model_id", "exp_status_sent"),
    [
        ("us.anthropic.claude-sonnet-4-6", True),
        ("us.amazon.nova-lite-v1:0", True),
        ("us.meta.llama4-scout-17b-instruct-v1:0", False),
        ("us.writer.palmyra-x5-v1:0", False),
    ],
)
def test_format_request_auto_sends_status_only_to_models_that_support_it(bedrock_client, model_id, exp_status_sent):
    """Guards https://github.com/strands-agents/harness-sdk/issues/5741: Nova supports the status field."""
    model = BedrockModel(model_id=model_id)
    messages = [
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "tool123", "status": "error", "content": [{"text": "boom"}]}}],
        }
    ]

    tool_result = model.format_request(messages)["messages"][0]["content"][0]["toolResult"]

    assert ("status" in tool_result) is exp_status_sent


def test_format_request_filters_sdk_unknown_member_content_blocks(model, model_id, caplog):
    """Test that format_request filters out SDK_UNKNOWN_MEMBER content blocks."""
    messages = [
        {
            "role": "assistant",
            "content": [
                {"text": "Hello"},
                {"SDK_UNKNOWN_MEMBER": {"name": "reasoningContent"}},
                {"text": "World"},
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    content = formatted_request["messages"][0]["content"]
    assert len(content) == 2
    assert content[0] == {"text": "Hello"}
    assert content[1] == {"text": "World"}

    for block in content:
        assert "SDK_UNKNOWN_MEMBER" not in block


def test_format_request_skips_an_injected_block_it_receives_with_a_warning(bedrock_client, caplog):
    _ = bedrock_client
    model = BedrockModel(
        model_id="us.anthropic.claude-opus-5-5",
        model_info=ModelInfo(capabilities=ModelCapabilities(temporary_messages=True)),
    )
    messages = [{"role": "user", "content": [{"text": "Hello"}, {"injected": {"text": "cwd: /repo", "source": "env"}}]}]

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        formatted_request = model.format_request(messages)

    assert formatted_request["messages"][0]["content"] == [{"text": "Hello"}]
    assert "block_type=<injected> | bedrock does not send injected blocks | skipping it" in caplog.text


@pytest.mark.asyncio
async def test_stream_deepseek_filters_reasoning_content(bedrock_client, alist):
    """Test that DeepSeek models filter reasoningContent from messages during streaming."""
    model = BedrockModel(model_id="us.deepseek.r1-v1:0")

    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {
            "role": "assistant",
            "content": [
                {"text": "Response"},
                {"reasoningContent": {"reasoningText": {"text": "Thinking..."}}},
            ],
        },
    ]

    bedrock_client.converse_stream.return_value = {"stream": []}

    await alist(model.stream(messages))

    # Verify the request was made with filtered messages (no reasoningContent)
    call_args = bedrock_client.converse_stream.call_args[1]
    sent_messages = call_args["messages"]

    assert len(sent_messages) == 2
    assert sent_messages[0]["content"] == [{"text": "Hello"}]
    assert sent_messages[1]["content"] == [{"text": "Response"}]


@pytest.mark.asyncio
async def test_stream_deepseek_skips_empty_messages(bedrock_client, alist):
    """Test that DeepSeek models skip messages that would be empty after filtering reasoningContent."""
    model = BedrockModel(model_id="us.deepseek.r1-v1:0")

    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"reasoningContent": {"reasoningText": {"text": "Only reasoning..."}}}]},
        {"role": "user", "content": [{"text": "Follow up"}]},
    ]

    bedrock_client.converse_stream.return_value = {"stream": []}

    await alist(model.stream(messages))

    # Verify the request was made with only non-empty messages
    call_args = bedrock_client.converse_stream.call_args[1]
    sent_messages = call_args["messages"]

    assert len(sent_messages) == 2
    assert sent_messages[0]["content"] == [{"text": "Hello"}]
    assert sent_messages[1]["content"] == [{"text": "Follow up"}]


SIGNED_REASONING = {"reasoningContent": {"reasoningText": {"text": "Claude thinking", "signature": "sig"}}}
UNSIGNED_REASONING = {"reasoningContent": {"reasoningText": {"text": "gpt-oss thinking"}}}
REDACTED_REASONING = {"reasoningContent": {"redactedContent": b"opaque"}}


@pytest.mark.parametrize(
    ("model_id", "exp_reasoning"),
    [
        # Non-Anthropic models reject the Anthropic-only signature; models with their own reasoning keep it unsigned.
        ("openai.gpt-oss-120b-1:0", [UNSIGNED_REASONING, REDACTED_REASONING]),
        ("moonshot.kimi-k2-thinking", [UNSIGNED_REASONING, REDACTED_REASONING]),
        ("minimax.minimax-m2.5", [UNSIGNED_REASONING, REDACTED_REASONING]),
        # Anthropic models require a signature on every reasoningText block.
        ("global.anthropic.claude-opus-5", [SIGNED_REASONING, REDACTED_REASONING]),
        (
            "arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-sonnet-4-5",
            [SIGNED_REASONING, REDACTED_REASONING],
        ),
        # Models that reject reasoningText outright; redactedContent is opaque and kept.
        ("us.amazon.nova-pro-v1:0", [REDACTED_REASONING]),
        ("us.meta.llama3-3-70b-instruct-v1:0", [REDACTED_REASONING]),
        ("openai.gpt-5.5", [REDACTED_REASONING]),
        ("openai.gpt-daybreak-blue-5.6-sol", [REDACTED_REASONING]),
        ("qwen.qwen3-coder-480b-a35b-v1:0", [REDACTED_REASONING]),
        # DeepSeek rejects reasoning content altogether.
        ("us.deepseek.r1-v1:0", []),
        # An ARN or bare inference profile ID can hide the vendor, so nothing is dropped.
        (
            "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123",
            [SIGNED_REASONING, UNSIGNED_REASONING, REDACTED_REASONING],
        ),
        ("abc123xyz", [SIGNED_REASONING, UNSIGNED_REASONING, REDACTED_REASONING]),
    ],
)
def test_format_request_drops_reasoning_the_model_rejects(bedrock_client, model_id, exp_reasoning):
    """Replaying history across Bedrock model families keeps only the reasoning blocks the target accepts.

    Guards against https://github.com/strands-agents/harness-sdk/issues/4779.
    """
    model = BedrockModel(model_id=model_id)
    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {
            "role": "assistant",
            "content": [SIGNED_REASONING, UNSIGNED_REASONING, REDACTED_REASONING, {"text": "Response"}],
        },
    ]

    tru_content = model.format_request(messages)["messages"][1]["content"]
    exp_content = [*exp_reasoning, {"text": "Response"}]
    assert tru_content == exp_content


@pytest.mark.parametrize(
    ("block_type", "block", "exp_block"),
    [
        (
            "image",
            {
                "format": "png",
                "source": {"bytes": b"image_data"},
                "detail": "low",
                "filename": "test.png",
                "metadata": {"size": 1024},
            },
            {"format": "png", "source": {"bytes": b"image_data"}},
        ),
        (
            "document",
            {
                "name": "test.pdf",
                "source": {"bytes": b"pdf_data"},
                "format": "pdf",
                "extraField": "should be removed",
                "metadata": {"pages": 10},
            },
            {"name": "test.pdf", "source": {"bytes": b"pdf_data"}, "format": "pdf"},
        ),
        (
            "video",
            {
                "format": "mp4",
                "source": {"bytes": b"video_data"},
                "duration": 120,
                "resolution": "1080p",
            },
            {"format": "mp4", "source": {"bytes": b"video_data"}},
        ),
    ],
    ids=["image", "document", "video"],
)
def test_format_request_filters_media_content_blocks(model, model_id, block_type, block, exp_block):
    """Test that format_request filters extra fields from image, document, and video content blocks."""
    messages = [{"role": "user", "content": [{block_type: block}]}]

    tru_block = model.format_request(messages)["messages"][0]["content"][0][block_type]

    assert tru_block == exp_block


def test_format_request_image_s3_location_only(model, model_id):
    """Test that image with only s3Location is properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "image": {
                        "format": "png",
                        "source": {
                            "location": {"type": "s3", "uri": "s3://my-bucket/image.png"},
                        },
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    image_source = formatted_request["messages"][0]["content"][0]["image"]["source"]

    assert image_source == {"s3Location": {"uri": "s3://my-bucket/image.png"}}


def test_format_request_image_bytes_only(model, model_id):
    """Test that image with only bytes source is properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "image": {
                        "format": "png",
                        "source": {"bytes": b"image_data"},
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    image_source = formatted_request["messages"][0]["content"][0]["image"]["source"]

    assert image_source == {"bytes": b"image_data"}


def test_format_request_audio_bytes_only(model, model_id):
    """Test that inline audio bytes are properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "audio": {
                        "format": "wav",
                        "source": {"bytes": b"audio_data"},
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    audio_block = formatted_request["messages"][0]["content"][0]["audio"]

    assert audio_block == {"format": "wav", "source": {"bytes": b"audio_data"}}


def test_format_request_audio_s3_location(model, model_id):
    """Test that an S3-backed audio block is properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "audio": {
                        "format": "wav",
                        "source": {
                            "location": {
                                "type": "s3",
                                "uri": "s3://my-bucket/audio.wav",
                                "bucketOwner": "123456789012",
                            }
                        },
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    audio_block = formatted_request["messages"][0]["content"][0]["audio"]

    assert audio_block == {
        "format": "wav",
        "source": {
            "s3Location": {
                "uri": "s3://my-bucket/audio.wav",
                "bucketOwner": "123456789012",
            }
        },
    }


def test_format_request_sends_json_and_xml_documents_as_txt(model):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "document": {
                        "name": "record",
                        "format": "json",
                        "source": {"bytes": b'{"city":"Tokyo"}'},
                        "citations": {"enabled": True},
                        "context": "Customer data",
                    }
                },
                {
                    "document": {
                        "name": "city",
                        "format": "xml",
                        "source": {
                            "location": {
                                "type": "s3",
                                "uri": "s3://my-bucket/city.xml",
                                "bucketOwner": "123456789012",
                            }
                        },
                    }
                },
                {
                    "document": {
                        "name": "report",
                        "format": "pdf",
                        "source": {"bytes": b"%PDF"},
                    }
                },
            ],
        }
    ]

    tru_content = model.format_request(messages)["messages"][0]["content"]
    exp_content = [
        {
            "document": {
                "name": "record",
                "format": "txt",
                "source": {"bytes": b'{"city":"Tokyo"}'},
                "citations": {"enabled": True},
                "context": "Customer data",
            }
        },
        {
            "document": {
                "name": "city",
                "format": "txt",
                "source": {
                    "s3Location": {
                        "uri": "s3://my-bucket/city.xml",
                        "bucketOwner": "123456789012",
                    }
                },
            }
        },
        {
            "document": {
                "name": "report",
                "format": "pdf",
                "source": {"bytes": b"%PDF"},
            }
        },
    ]

    assert tru_content == exp_content


def test_format_request_document_s3_location(model, model_id):
    """Test that document with s3Location is properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "document": {
                        "name": "report.pdf",
                        "format": "pdf",
                        "source": {
                            "location": {"type": "s3", "uri": "s3://my-bucket/report.pdf"},
                        },
                    }
                },
                {
                    "document": {
                        "name": "report.pdf",
                        "format": "pdf",
                        "source": {
                            "location": {
                                "type": "s3",
                                "uri": "s3://my-bucket/report.pdf",
                                "bucketOwner": "123456789012",
                            },
                        },
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    document = formatted_request["messages"][0]["content"][0]["document"]
    document_with_bucket_owner = formatted_request["messages"][0]["content"][1]["document"]

    assert document["source"] == {"s3Location": {"uri": "s3://my-bucket/report.pdf"}}

    assert document_with_bucket_owner["source"] == {
        "s3Location": {"uri": "s3://my-bucket/report.pdf", "bucketOwner": "123456789012"}
    }


def test_format_request_unsupported_location(model, caplog):
    """Test that document with s3Location is properly formatted."""

    caplog.set_level(logging.WARNING, logger="strands.models.bedrock")

    messages = [
        {
            "role": "user",
            "content": [
                {"text": "Hello!"},
                {
                    "document": {
                        "name": "report.pdf",
                        "format": "pdf",
                        "source": {
                            "location": {
                                "type": "other",
                            },
                        },
                    }
                },
                {
                    "video": {
                        "format": "mp4",
                        "source": {
                            "location": {
                                "type": "other",
                            },
                        },
                    }
                },
                {
                    "image": {
                        "format": "png",
                        "source": {
                            "location": {
                                "type": "other",
                            },
                        },
                    }
                },
                {
                    "audio": {
                        "format": "wav",
                        "source": {
                            "location": {
                                "type": "other",
                            },
                        },
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    assert len(formatted_request["messages"][0]["content"]) == 1
    assert "Non s3 location sources are not supported by Bedrock | skipping content block" in caplog.text


def test_format_request_video_s3_location(model, model_id):
    """Test that video with s3Location is properly formatted."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "video": {
                        "format": "mp4",
                        "source": {
                            "location": {"type": "s3", "uri": "s3://my-bucket/video.mp4"},
                        },
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    video_source = formatted_request["messages"][0]["content"][0]["video"]["source"]

    assert video_source == {"s3Location": {"uri": "s3://my-bucket/video.mp4"}}


@pytest.mark.parametrize("video_format", ["3gp", "3g2", "3gpp"])
def test_format_request_maps_3gp_video_formats(model, model_id, video_format):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "video": {
                        "format": video_format,
                        "source": {"bytes": b"video_data"},
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    video_block = formatted_request["messages"][0]["content"][0]["video"]
    assert video_block == {"format": "three_gp", "source": {"bytes": b"video_data"}}


@pytest.mark.parametrize("citations", [{"citations": {"enabled": True}}, {}], ids=["citations", "no_citations"])
@pytest.mark.parametrize("in_tool_result", [False, True], ids=["message", "tool_result"])
def test_format_request_filters_search_result_content_blocks(model, in_tool_result, citations):
    search_result = {
        "searchResult": {
            "source": "https://example.com/returns",
            "title": "Returns",
            "content": [{"text": "Opened items: 14 days.", "extraField": "should be removed"}],
            "metadata": {"score": 0.9},
            **citations,
        }
    }
    content = [{"toolResult": {"toolUseId": "t1", "content": [search_result]}}] if in_tool_result else [search_result]

    tru_content = model.format_request([{"role": "user", "content": content}])["messages"][0]["content"]
    exp_search_result = {
        "searchResult": {
            "source": "https://example.com/returns",
            "title": "Returns",
            "content": [{"text": "Opened items: 14 days."}],
            **citations,
        }
    }
    exp_content = (
        [{"toolResult": {"toolUseId": "t1", "content": [exp_search_result]}}] if in_tool_result else [exp_search_result]
    )
    assert tru_content == exp_content


def test_format_request_citations_content_sends_nonempty_sources(model):
    """Search result citations keep the source Bedrock requires on replay (#5609); an empty source is not sent."""
    messages = [
        {"role": "user", "content": [{"text": "Can I return an opened item?"}]},
        {
            "role": "assistant",
            "content": [
                {
                    "citationsContent": {
                        "content": [{"text": "Yes, within 14 days."}],
                        "citations": [
                            {
                                "location": {"searchResultLocation": {"searchResultIndex": 0, "start": 0, "end": 0}},
                                "source": "https://example.com/returns",
                                "sourceContent": [{"text": "Opened items: 14 days."}],
                                "title": "Returns",
                            },
                            {
                                "location": {"documentPage": {"documentIndex": 0, "start": 1, "end": 2}},
                                "source": "",
                                "sourceContent": [{"text": "Opened items: 14 days."}],
                                "title": "Policy",
                            },
                        ],
                    }
                }
            ],
        },
    ]

    tru_citations = model.format_request(messages)["messages"][1]["content"][0]["citationsContent"]["citations"]
    exp_citations = [
        {
            "location": {"searchResultLocation": {"searchResultIndex": 0, "start": 0, "end": 0}},
            "source": "https://example.com/returns",
            "sourceContent": [{"text": "Opened items: 14 days."}],
            "title": "Returns",
        },
        {
            "location": {"documentPage": {"documentIndex": 0, "start": 1, "end": 2}},
            "sourceContent": [{"text": "Opened items: 14 days."}],
            "title": "Policy",
        },
    ]
    assert tru_citations == exp_citations


def test_format_request_filters_nested_reasoning_content(model, model_id):
    """Test deep filtering of nested reasoningText fields."""
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "reasoningContent": {
                        "reasoningText": {"text": "thinking...", "signature": "abc123", "extraField": "filtered"}
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    reasoning_text = formatted_request["messages"][0]["content"][0]["reasoningContent"]["reasoningText"]

    assert reasoning_text == {"text": "thinking...", "signature": "abc123"}


def test_format_request_filters_cache_point_content_blocks(model, model_id):
    """Test that format_request filters extra fields from cachePoint content blocks."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "cachePoint": {
                        "type": "default",
                        "extraField": "should be removed",
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    cache_point_block = formatted_request["messages"][0]["content"][0]["cachePoint"]
    expected = {"type": "default"}
    assert cache_point_block == expected
    assert "extraField" not in cache_point_block


def test_format_request_preserves_cache_point_ttl(model, model_id):
    """Test that format_request preserves the ttl field in cachePoint content blocks."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "cachePoint": {
                        "type": "default",
                        "ttl": "1h",
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    cache_point_block = formatted_request["messages"][0]["content"][0]["cachePoint"]
    expected = {"type": "default", "ttl": "1h"}
    assert cache_point_block == expected
    assert cache_point_block["ttl"] == "1h"


# https://github.com/strands-agents/harness-sdk/issues/3759
@pytest.mark.parametrize("ttl", [None, ""])
def test_format_request_omits_falsy_cache_point_ttl(model, ttl):
    """Falsy caller TTLs are omitted before Bedrock validates the request."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "cachePoint": {
                        "type": "default",
                        "ttl": ttl,
                    }
                },
            ],
        }
    ]

    tru_cache_point = model.format_request(messages)["messages"][0]["content"][0]["cachePoint"]
    exp_cache_point = {"type": "default"}

    assert tru_cache_point == exp_cache_point


def test_format_request_cache_point_without_ttl(model, model_id):
    """Test that cache points work without ttl field (backward compatibility)."""
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "cachePoint": {
                        "type": "default",
                    }
                },
            ],
        }
    ]

    formatted_request = model.format_request(messages)

    cache_point_block = formatted_request["messages"][0]["content"][0]["cachePoint"]
    expected = {"type": "default"}
    assert cache_point_block == expected
    assert "ttl" not in cache_point_block


def test_config_validation_warns_on_unknown_keys(bedrock_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    BedrockModel(model_id="test-model", invalid_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_update_config_validation_warns_on_unknown_keys(model, captured_warnings):
    """Test that update_config warns on unknown keys."""
    model.update_config(wrong_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "wrong_param" in str(captured_warnings[0].message)


def test_tool_choice_supported_no_warning(model, messages, tool_spec, captured_warnings):
    """Test that toolChoice doesn't emit warning for supported providers."""
    tool_choice = {"auto": {}}
    model.format_request(messages, [tool_spec], tool_choice=tool_choice)

    non_deprecation_warnings = [w for w in captured_warnings if not issubclass(w.category, DeprecationWarning)]
    assert len(non_deprecation_warnings) == 0


def test_tool_choice_none_no_warning(model, messages, captured_warnings):
    """Test that None toolChoice doesn't emit warning."""
    model.format_request(messages, tool_choice=None)

    non_deprecation_warnings = [w for w in captured_warnings if not issubclass(w.category, DeprecationWarning)]
    assert len(non_deprecation_warnings) == 0


def test_get_default_model_with_warning_supported_regions_shows_no_warning(captured_warnings):
    """Test _get_default_model_with_warning doesn't warn for any region (global profile works everywhere)."""
    BedrockModel._get_default_model_with_warning("us-west-2")
    BedrockModel._get_default_model_with_warning("eu-west-2")
    assert all("does not support" not in str(w.message) for w in captured_warnings)


def test_get_default_model_returns_global_inference_profile(captured_warnings):
    """Default model id is the global inference profile regardless of region."""
    for region in ("us-east-1", "eu-west-1", "us-gov-west-1", "ap-southeast-1", "ca-central-1"):
        assert BedrockModel._get_default_model_with_warning(region) == DEFAULT_BEDROCK_MODEL_ID
    assert all("does not support" not in str(w.message) for w in captured_warnings)


def test_get_default_model_with_warning_unsupported_region_does_not_warn(captured_warnings):
    """Global inference profile works across all regions, so no region-support warning is emitted."""
    BedrockModel._get_default_model_with_warning("ca-central-1")
    region_warnings = [w for w in captured_warnings if "does not support" in str(w.message)]
    assert len(region_warnings) == 0


def test_get_default_model_with_warning_no_warning_with_custom_model_id(captured_warnings):
    """Test _get_default_model_with_warning doesn't warn when custom model_id provided."""
    model_config = {"model_id": "custom-model"}
    model_id = BedrockModel._get_default_model_with_warning("ca-central-1", model_config)

    assert model_id == "custom-model"
    assert len(captured_warnings) == 0


def test_init_with_unsupported_region_does_not_warn(session_cls, captured_warnings):
    """BedrockModel initialization does not warn for 'unsupported' regions when using the global profile."""
    BedrockModel(region_name="ca-central-1")

    region_warnings = [w for w in captured_warnings if "does not support" in str(w.message)]
    assert len(region_warnings) == 0


def test_init_with_unsupported_region_custom_model_no_warning(session_cls, captured_warnings):
    """Test BedrockModel initialization doesn't warn when custom model_id provided."""
    BedrockModel(region_name="ca-central-1", model_id="custom-model")
    assert len(captured_warnings) == 0


def test_override_default_model_id_uses_the_overriden_value(captured_warnings):
    with unittest.mock.patch("strands.models.bedrock.DEFAULT_BEDROCK_MODEL_ID", "custom-overridden-model"):
        model_id = BedrockModel._get_default_model_with_warning("us-east-1")
        assert model_id == "custom-overridden-model"


def test_default_model_sentinel_triggers_region_prefix_fallback(captured_warnings):
    """When DEFAULT_BEDROCK_MODEL_ID matches the sentinel template, the region-prefix fallback runs."""
    sentinel = "us.anthropic.claude-sonnet-4-6"
    with unittest.mock.patch("strands.models.bedrock.DEFAULT_BEDROCK_MODEL_ID", sentinel):
        model_id = BedrockModel._get_default_model_with_warning("eu-west-1")
        assert model_id == "eu.anthropic.claude-sonnet-4-6"


def test_caller_supplied_model_id_wins_over_global_default(captured_warnings):
    """Caller-supplied model_id in config takes precedence over the global default."""
    model_config = {"model_id": "caller-supplied-model"}
    model_id = BedrockModel._get_default_model_with_warning("us-east-1", model_config)
    assert model_id == "caller-supplied-model"


def test_default_model_sentinel_with_unsupported_region_warns(captured_warnings):
    """When the sentinel matches and the region is unknown, the region-unsupported warning fires."""
    sentinel = "us.anthropic.claude-sonnet-4-6"
    with unittest.mock.patch("strands.models.bedrock.DEFAULT_BEDROCK_MODEL_ID", sentinel):
        BedrockModel._get_default_model_with_warning("ca-central-1")
    region_warnings = [w for w in captured_warnings if "does not support" in str(w.message)]
    assert len(region_warnings) == 1


def test_default_model_id_is_global_inference_profile(captured_warnings):
    model_id = BedrockModel._get_default_model_with_warning("us-east-1")
    assert model_id == "global.anthropic.claude-sonnet-4-6"
    assert model_id == DEFAULT_BEDROCK_MODEL_ID
    assert all("does not support" not in str(w.message) for w in captured_warnings)


def test_custom_model_id_not_overridden_by_region_formatting(session_cls):
    """Test that custom model_id is not overridden by region formatting."""
    custom_model_id = "custom.model.id"

    model = BedrockModel(model_id=custom_model_id)
    model_id = model.get_config().get("model_id")

    assert model_id == custom_model_id


def test_format_request_filters_output_schema(model, messages, model_id):
    """Test that outputSchema is filtered out from tool specs in Bedrock requests."""
    tool_spec_with_output_schema = {
        "description": "Test tool with output schema",
        "name": "test_tool",
        "inputSchema": {"type": "object", "properties": {}},
        "outputSchema": {"type": "object", "properties": {"result": {"type": "string"}}},
    }

    request = model.format_request(messages, [tool_spec_with_output_schema])

    tool_spec = request["toolConfig"]["tools"][0]["toolSpec"]

    # Verify outputSchema is not included
    assert "outputSchema" not in tool_spec

    # Verify other fields are preserved
    assert tool_spec["name"] == "test_tool"
    assert tool_spec["description"] == "Test tool with output schema"
    assert tool_spec["inputSchema"] == {"type": "object", "properties": {}}


@pytest.mark.asyncio
async def test_stream_backward_compatibility_system_prompt(bedrock_client, model, messages, alist):
    """Test that system_prompt is converted to system_prompt_content when system_prompt_content is None."""
    bedrock_client.converse_stream.return_value = {"stream": ["e1", "e2"]}

    system_prompt = "You are a helpful assistant."

    response = model.stream(messages, system_prompt=system_prompt)
    await alist(response)

    # Verify the request was formatted with system_prompt converted to system_prompt_content
    expected_request = {
        "inferenceConfig": {},
        "modelId": "m1",
        "messages": messages,
        "system": [{"text": system_prompt}],
    }
    bedrock_client.converse_stream.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_citations_content_preserves_tagged_union_structure(bedrock_client, model, alist):
    """Test that citationsContent preserves AWS Bedrock's required tagged union structure for citation locations.

    This test verifies that when messages contain citationsContent with tagged union CitationLocation objects,
    the structure is preserved when sent to AWS Bedrock API. AWS Bedrock expects CitationLocation to be a
    tagged union with exactly one wrapper key (documentChar, documentPage, documentChunk, searchResultLocation, web)
    containing the location fields.
    """
    # Mock the Bedrock response
    bedrock_client.converse_stream.return_value = {"stream": []}

    # Messages with citationsContent using all tagged union CitationLocation types
    messages = [
        {"role": "user", "content": [{"text": "Analyze multiple sources"}]},
        {
            "role": "assistant",
            "content": [
                {
                    "citationsContent": {
                        "citations": [
                            {
                                "location": {"documentChar": {"documentIndex": 0, "start": 150, "end": 300}},
                                "sourceContent": [
                                    {"text": "Employee benefits include health insurance and retirement plans"}
                                ],
                                "title": "Benefits Section",
                            },
                            {
                                "location": {"documentPage": {"documentIndex": 0, "start": 2, "end": 3}},
                                "sourceContent": [{"text": "Vacation policy allows 15 days per year"}],
                                "title": "Vacation Policy",
                            },
                            {
                                "location": {"documentChunk": {"documentIndex": 1, "start": 5, "end": 8}},
                                "sourceContent": [{"text": "Company culture emphasizes work-life balance"}],
                                "title": "Culture Section",
                            },
                            {
                                "location": {
                                    "searchResultLocation": {
                                        "searchResultIndex": 0,
                                        "start": 25,
                                        "end": 150,
                                    }
                                },
                                "sourceContent": [{"text": "Search results show industry best practices"}],
                                "title": "Search Results",
                            },
                            {
                                "location": {
                                    "web": {
                                        "url": "https://example.com/hr-policies",
                                        "domain": "example.com",
                                    }
                                },
                                "sourceContent": [{"text": "External HR policy guidelines"}],
                                "title": "External Reference",
                            },
                        ],
                        "content": [{"text": "Based on multiple sources, the company offers comprehensive benefits."}],
                    }
                }
            ],
        },
    ]

    # Call the public stream method
    await alist(model.stream(messages))

    # Verify the request sent to Bedrock preserves the tagged union structure
    bedrock_client.converse_stream.assert_called_once()
    call_args = bedrock_client.converse_stream.call_args[1]

    # Extract the citationsContent from the formatted messages
    formatted_messages = call_args["messages"]
    citations_content = formatted_messages[1]["content"][0]["citationsContent"]

    # Verify the tagged union structure is preserved for all location types
    expected_citations = [
        {
            "location": {"documentChar": {"documentIndex": 0, "start": 150, "end": 300}},
            "sourceContent": [{"text": "Employee benefits include health insurance and retirement plans"}],
            "title": "Benefits Section",
        },
        {
            "location": {"documentPage": {"documentIndex": 0, "start": 2, "end": 3}},
            "sourceContent": [{"text": "Vacation policy allows 15 days per year"}],
            "title": "Vacation Policy",
        },
        {
            "location": {"documentChunk": {"documentIndex": 1, "start": 5, "end": 8}},
            "sourceContent": [{"text": "Company culture emphasizes work-life balance"}],
            "title": "Culture Section",
        },
        {
            "location": {
                "searchResultLocation": {
                    "searchResultIndex": 0,
                    "start": 25,
                    "end": 150,
                }
            },
            "sourceContent": [{"text": "Search results show industry best practices"}],
            "title": "Search Results",
        },
        {
            "location": {
                "web": {
                    "url": "https://example.com/hr-policies",
                    "domain": "example.com",
                }
            },
            "sourceContent": [{"text": "External HR policy guidelines"}],
            "title": "External Reference",
        },
    ]

    assert citations_content["citations"] == expected_citations, (
        "Citation location tagged union structure was not preserved. "
        "AWS Bedrock requires CitationLocation to have exactly one wrapper key "
        "(documentChar, documentPage, documentChunk, searchResultLocation, or web) "
        "with the location fields nested inside."
    )


@pytest.mark.asyncio
async def test_format_request_with_guardrail_latest_message(model):
    """Test that guardrail_latest_message wraps the latest user message with text and image."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"text": "First message"}]},
        {"role": "assistant", "content": [{"text": "First response"}]},
        {
            "role": "user",
            "content": [
                {"text": "Look at this image"},
                {"image": {"format": "png", "source": {"bytes": b"fake_image_data"}}},
            ],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    # All messages should be in the request
    assert len(formatted_messages) == 3

    # First user message should NOT be wrapped
    assert "text" in formatted_messages[0]["content"][0]
    assert formatted_messages[0]["content"][0]["text"] == "First message"

    # Assistant message should NOT be wrapped
    assert "text" in formatted_messages[1]["content"][0]
    assert formatted_messages[1]["content"][0]["text"] == "First response"

    # Latest user message text should be wrapped
    assert "guardContent" in formatted_messages[2]["content"][0]
    assert formatted_messages[2]["content"][0]["guardContent"]["text"]["text"] == "Look at this image"

    # Latest user message image should also be wrapped
    assert "guardContent" in formatted_messages[2]["content"][1]
    assert formatted_messages[2]["content"][1]["guardContent"]["image"]["format"] == "png"


@pytest.mark.asyncio
@pytest.mark.parametrize("blank_text", ["", "   ", "\n", " \t\n "])
async def test_format_request_guardrail_latest_message_skips_blank_text(model, blank_text):
    """Blank text must not be wrapped: Bedrock rejects a blank guardContent block."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    request = model.format_request([{"role": "user", "content": [{"text": blank_text}]}])
    content = request["messages"][0]["content"][0]

    assert "guardContent" not in content
    assert content == {"text": blank_text}


@pytest.mark.asyncio
async def test_format_request_guardrail_latest_message_blank_text_still_wraps_image(model):
    """A blank text block is skipped without suppressing the guardContent wrap on a sibling image."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {
            "role": "user",
            "content": [
                {"text": ""},
                {"image": {"format": "png", "source": {"bytes": b"fake_image_data"}}},
            ],
        }
    ]

    content = model.format_request(messages)["messages"][0]["content"]

    assert content[0] == {"text": ""}
    assert "guardContent" in content[1]


@pytest.mark.asyncio
async def test_format_request_guardrail_latest_message_wraps_text_with_surrounding_whitespace(model):
    """Only fully blank text is skipped; padded text is still screened, padding intact."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    request = model.format_request([{"role": "user", "content": [{"text": "  hello  "}]}])
    content = request["messages"][0]["content"][0]

    assert content["guardContent"]["text"]["text"] == "  hello  "


@pytest.mark.asyncio
async def test_format_request_with_guardrail_latest_message_uses_service_model_formats(model):
    """Test that guardContent image formats are read from the botocore service model."""
    model.client.meta.service_model.shape_for.return_value.enum = ["png", "jpeg", "webp"]
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {
            "role": "user",
            "content": [{"image": {"format": "webp", "source": {"bytes": b"fake_image_data"}}}],
        },
    ]

    request = model.format_request(messages)

    assert request["messages"][0]["content"][0]["guardContent"]["image"]["format"] == "webp"
    model.client.meta.service_model.shape_for.assert_called_once_with("GuardrailConverseImageFormat")


@pytest.mark.asyncio
@pytest.mark.parametrize("image_format", ["gif", "webp"])
async def test_format_request_with_guardrail_latest_message_unsupported_image_format(model, image_format, caplog):
    """Test that guardContent does not wrap image formats that Bedrock guardrails reject."""
    caplog.set_level(logging.WARNING, logger="strands.models.bedrock")

    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {
            "role": "user",
            "content": [
                {"text": "Look at this image"},
                {"image": {"format": image_format, "source": {"bytes": b"fake_image_data"}}},
            ],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    # Latest user message text should still be wrapped
    assert "guardContent" in formatted_messages[0]["content"][0]
    assert formatted_messages[0]["content"][0]["guardContent"]["text"]["text"] == "Look at this image"

    # GuardrailConverseImageBlock only accepts png and jpeg, so the image is left unwrapped
    assert "guardContent" not in formatted_messages[0]["content"][1]
    assert formatted_messages[0]["content"][1]["image"]["format"] == image_format
    assert f"image_format=<{image_format}> | format not supported by bedrock guardrails" in caplog.text


@pytest.mark.asyncio
async def test_format_request_with_guardrail_latest_message_after_tool_use(model):
    """Test that guardContent wraps the last user text message even when a toolResult follows it."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"text": "First message"}]},
        {"role": "assistant", "content": [{"text": "First response"}]},
        {"role": "user", "content": [{"text": "what is the standard deduction?"}]},
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "tool-1",
                        "name": "knowledge_base",
                        "input": {"query": "standard deduction"},
                    }
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "tool-1",
                        "content": [{"text": "The standard deduction for 2024 is $14,600."}],
                        "status": "success",
                    }
                }
            ],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    assert len(formatted_messages) == 5

    # Earlier user message should NOT be wrapped
    assert "text" in formatted_messages[0]["content"][0]
    assert formatted_messages[0]["content"][0]["text"] == "First message"

    # Last user message with text content should be wrapped, even though a toolResult comes after
    assert "guardContent" in formatted_messages[2]["content"][0]
    assert formatted_messages[2]["content"][0]["guardContent"]["text"]["text"] == "what is the standard deduction?"

    # toolResult-only user message should NOT be wrapped
    assert "toolResult" in formatted_messages[4]["content"][0]
    assert "guardContent" not in formatted_messages[4]["content"][0]


@pytest.mark.asyncio
async def test_format_request_with_guardrail_latest_message_wraps_final_user_text(model):
    """Test that guardContent wraps the last user message when it contains text content."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"text": "First message"}]},
        {"role": "assistant", "content": [{"text": "First response"}]},
        {"role": "user", "content": [{"text": "Tell me about taxes"}]},
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    assert "guardContent" in formatted_messages[2]["content"][0]
    assert formatted_messages[2]["content"][0]["guardContent"]["text"]["text"] == "Tell me about taxes"


@pytest.mark.asyncio
async def test_format_request_with_guardrail_multiple_sequential_tool_calls(model):
    """Test guardContent with multiple tool calls in sequence (no new user input between)."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"text": "First question"}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "tool1", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "Result 1"}], "status": "success"}}],
        },
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t2", "name": "tool2", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t2", "content": [{"text": "Result 2"}], "status": "success"}}],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    # Should wrap the first user text message, not the toolResults
    assert "guardContent" in formatted_messages[0]["content"][0]
    assert formatted_messages[0]["content"][0]["guardContent"]["text"]["text"] == "First question"

    # toolResults should not be wrapped
    assert "toolResult" in formatted_messages[2]["content"][0]
    assert "guardContent" not in formatted_messages[2]["content"][0]
    assert "toolResult" in formatted_messages[4]["content"][0]
    assert "guardContent" not in formatted_messages[4]["content"][0]


@pytest.mark.asyncio
async def test_format_request_with_guardrail_image_before_tool_result(model):
    """Test guardContent wraps image content even when toolResult follows."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"image": {"format": "png", "source": {"bytes": b"fake"}}}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "vision", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "I see a cat"}], "status": "success"}}],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    # Image should be wrapped even though toolResult comes after
    assert "guardContent" in formatted_messages[0]["content"][0]
    assert "image" in formatted_messages[0]["content"][0]["guardContent"]


@pytest.mark.asyncio
async def test_format_request_with_guardrail_multiple_tool_results_same_message(model):
    """Test guardContent with multiple parallel tool calls (multiple toolResults in one message)."""
    model.update_config(
        guardrail_id="test-guardrail",
        guardrail_version="DRAFT",
        guardrail_latest_message=True,
    )

    messages = [
        {"role": "user", "content": [{"text": "Question requiring multiple tools"}]},
        {
            "role": "assistant",
            "content": [
                {"toolUse": {"toolUseId": "t1", "name": "tool1", "input": {}}},
                {"toolUse": {"toolUseId": "t2", "name": "tool2", "input": {}}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "t1", "content": [{"text": "Result 1"}], "status": "success"}},
                {"toolResult": {"toolUseId": "t2", "content": [{"text": "Result 2"}], "status": "success"}},
            ],
        },
    ]

    request = model.format_request(messages)
    formatted_messages = request["messages"]

    # Should wrap the question
    assert "guardContent" in formatted_messages[0]["content"][0]
    assert formatted_messages[0]["content"][0]["guardContent"]["text"]["text"] == "Question requiring multiple tools"


def test_cache_strategy_auto_maps_claude_to_anthropic(bedrock_client):
    """Under strategy="auto", a Claude/Anthropic model id resolves to the anthropic strategy."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    assert model._cache_strategy == "anthropic"

    model2 = BedrockModel(model_id="anthropic.claude-3-haiku-20240307-v1:0", cache_config=CacheConfig(strategy="auto"))
    assert model2._cache_strategy == "anthropic"


def test_cache_strategy_auto_is_none_for_non_claude(bedrock_client):
    """Under strategy="auto", a model without automatic caching support resolves to None."""
    model = BedrockModel(model_id="meta.llama4-maverick-17b-instruct-v1:0", cache_config=CacheConfig(strategy="auto"))
    assert model._cache_strategy is None


def test_model_info_reads_cache_points_for_claude_from_the_shared_model_info(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="us.anthropic.claude-sonnet-4-6")

    assert model.model_info.capabilities.prompt_caching == "cache_points"


def test_model_info_accepts_json_and_xml_when_the_model_accepts_plain_text(bedrock_client):
    _ = bedrock_client
    model_id = "us.anthropic.claude-sonnet-4-6"
    shared_mime_types = lookup_model_info(model_id).capabilities.accepted_mime_types

    accepted_mime_types = BedrockModel(model_id=model_id).model_info.capabilities.accepted_mime_types

    assert shared_mime_types is not None
    assert accepted_mime_types == (*shared_mime_types, "application/json", "application/xml")


def test_model_info_does_not_accept_json_and_xml_for_a_text_only_model(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="amazon.nova-micro-v1:0")

    assert model.model_info.capabilities.accepted_mime_types == ()


def test_model_info_keeps_an_explicit_accepted_mime_types_override(bedrock_client):
    _ = bedrock_client
    accepted_mime_types = ("text/plain",)
    model = BedrockModel(
        model_id="us.anthropic.claude-sonnet-4-6",
        model_info=ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=accepted_mime_types)),
    )

    assert model.model_info.capabilities.accepted_mime_types == accepted_mime_types


def test_model_info_leaves_caching_unknown_for_other_model_ids(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="meta.llama4-maverick-17b-instruct-v1:0")

    assert model.model_info.capabilities.prompt_caching is None


def test_model_info_treats_a_non_string_model_id_as_unknown(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id=None)

    assert "context_window_limit" not in model.get_config()
    assert model.model_info == ModelInfo(
        capabilities=ModelCapabilities(server_side_summary=False, temporary_messages=False)
    )
    assert model.stateful is False


@pytest.mark.parametrize(
    "model_id",
    [
        "anthropic.claude-future-9",
        "arn:aws:bedrock:us-east-1:123456789012:default-prompt-router/anthropic.claude:1",
        "arn:aws:bedrock:us-east-1:123456789012:custom-model/anthropic.claude-sonnet-4-6/abc",
        "US.ANTHROPIC.CLAUDE-SONNET-4-6",
    ],
)
def test_cache_strategy_auto_falls_back_to_the_claude_name_test_for_ids_the_model_info_does_not_list(
    bedrock_client, model_id
):
    _ = bedrock_client

    model = BedrockModel(model_id=model_id, cache_config=CacheConfig(strategy="auto"))

    assert model.model_info.capabilities == ModelCapabilities(
        server_side_summary=False, temporary_messages=False, reasoning_provider="anthropic"
    )
    assert model._cache_strategy == "anthropic"


def test_cache_strategy_auto_is_none_for_an_unlisted_id_that_is_not_claude(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(
        model_id="arn:aws:bedrock:us-east-1:123456789012:custom-model/acme.foo/abc",
        cache_config=CacheConfig(strategy="auto"),
    )

    assert model.model_info.capabilities == ModelCapabilities(
        server_side_summary=False, temporary_messages=False, reasoning_provider="anthropic"
    )
    assert model._cache_strategy is None


@pytest.mark.parametrize("model_id", ["us.openai.gpt-5.5", "openai.gpt-5.4", "us.xai.grok-4.7"])
def test_model_info_reports_openai_gpt_and_xai_models_as_implicitly_cached(bedrock_client, model_id, caplog):
    """The listed cache points are for Bedrock's OpenAI-compatible APIs; Converse takes none for these models."""
    _ = bedrock_client

    model = BedrockModel(model_id=model_id, cache_config=CacheConfig(strategy="auto"))

    assert model.model_info.capabilities.prompt_caching == "auto"
    assert model._cache_strategy is None
    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "hi"}]}], system_prompt_content=[{"text": "sys"}]
        )
    assert "cachePoint" not in str(request)
    assert "does not support automatic caching" not in caplog.text


@pytest.mark.parametrize("model_id", ["openai.gpt-oss-120b-1:0", "us.openai.gpt-oss-20b-1:0"])
def test_gpt_oss_has_no_automatic_caching_and_warns(bedrock_client, model_id, caplog):
    _ = bedrock_client

    model = BedrockModel(model_id=model_id, cache_config=CacheConfig(strategy="auto"))

    assert model.model_info.capabilities.prompt_caching is None
    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "hi"}]}], system_prompt_content=[{"text": "sys"}]
        )
    assert "cachePoint" not in str(request)
    assert f"model_id=<{model_id}> | cache_config is enabled but this model does not support automatic caching" in (
        caplog.text
    )


def test_anthropic_strategy_places_cache_points_on_an_implicitly_cached_openai_model(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(model_id="us.openai.gpt-6-luna", cache_config=CacheConfig(strategy="anthropic"))

    request = model.format_request(
        [{"role": "user", "content": [{"text": "hi"}]}], system_prompt_content=[{"text": "sys"}]
    )

    assert request["system"] == [{"text": "sys"}, {"cachePoint": {"type": "default"}}]


@pytest.mark.parametrize(
    ("model_id", "prompt_caching"),
    [
        ("us.openai.gpt-5.6-luna", "auto"),
        ("us.openai.gpt-6-luna", "auto"),
        ("openai.gpt-6.1-sol", "auto"),
        ("us.openai.gpt-5.4", "auto"),
        ("us.xai.grok-4.7", "auto"),
        ("amazon.nova-pro-v1:0", "cache_points"),
        ("us.amazon.nova-lite-v1:0", "cache_points"),
        ("us.amazon.nova-micro-v1:0", "cache_points"),
        ("us.amazon.nova-2-lite-v1:0", "cache_points"),
        ("openai.gpt-oss-120b-1:0", None),
        ("us.openai.gpt-oss-20b-1:0", None),
        ("us.amazon.nova-premier-v1:0", None),
        ("us.amazon.nova-2-pro-preview-20251202-v1:0", None),
        ("global.anthropic.claude-sonnet-4-6", None),
        ("meta.llama4-maverick-17b-instruct-v1:0", None),
    ],
)
def test_converse_cache_model_info(model_id, prompt_caching):
    info = _converse_cache_model_info(model_id)

    assert (info.capabilities.prompt_caching if info else None) == prompt_caching


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("amazon.nova-pro-v1:0", True),
        ("us.amazon.nova-pro-v1:0", True),
        ("us.amazon.nova-lite-v1:0", True),
        ("us.amazon.nova-micro-v1:0", True),
        ("us.amazon.nova-2-lite-v1:0", True),
        ("arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0", True),
        ("us.amazon.nova-premier-v1:0", False),
        ("global.anthropic.claude-sonnet-4-6", False),
        ("us.openai.gpt-6-luna", False),
    ],
)
def test_converse_limits_cache_points(model_id, expected):
    assert _converse_limits_cache_points(model_id) is expected


NOVA = "us.amazon.nova-pro-v1:0"
NOVA_TTL_WARNING = f"model_id=<{NOVA}> | ttl is not supported by this model, using the default cache duration"
NOVA_TOOL_SPEC: ToolSpec = {"name": "calculator", "description": "Calculate", "inputSchema": {"json": {}}}
NOVA_TOOL_RESULT = {"toolResult": {"toolUseId": "id-1", "status": "success", "content": [{"text": "42"}]}}
NOVA_CACHE_POINT = {"cachePoint": {"type": "default"}}


def _nova_tool_turn():
    return [
        {"role": "user", "content": [{"text": "What is 6 x 7?"}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "id-1", "name": "calculator", "input": {}}}]},
    ]


def _all_cache_points(request):
    blocks = [
        *request.get("toolConfig", {}).get("tools", []),
        *request.get("system", []),
        *(block for message in request["messages"] for block in message["content"]),
    ]
    return [block["cachePoint"] for block in blocks if "cachePoint" in block]


def test_nova_caches_system_and_conversation_but_not_tools_without_a_warning(bedrock_client, caplog):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "Hello"}]}],
            tool_specs=[NOVA_TOOL_SPEC],
            system_prompt_content=[{"text": "Be helpful"}],
        )

    assert request["system"] == [{"text": "Be helpful"}, NOVA_CACHE_POINT]
    assert not any("cachePoint" in tool for tool in request["toolConfig"]["tools"])
    assert request["messages"][-1]["content"] == [{"text": "Hello"}, NOVA_CACHE_POINT]
    assert "does not support automatic caching" not in caplog.text


def test_nova_drops_a_configured_ttl_from_every_cache_point_and_warns(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto", ttl="1h"))

    with pytest.warns(UserWarning, match=re.escape(NOVA_TTL_WARNING)):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "Hello"}]}],
            tool_specs=[NOVA_TOOL_SPEC],
            system_prompt_content=[{"text": "Be helpful"}],
        )

    assert _all_cache_points(request) == [{"type": "default"}, {"type": "default"}]


def test_nova_drops_a_system_prompt_ttl_and_warns(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(system_prompt_ttl="1h"))

    with pytest.warns(UserWarning, match=re.escape(NOVA_TTL_WARNING)):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "Hello"}]}], system_prompt_content=[{"text": "Be helpful"}]
        )

    assert request["system"] == [{"text": "Be helpful"}, NOVA_CACHE_POINT]


def test_nova_does_not_warn_about_a_system_prompt_ttl_without_a_system_prompt(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(system_prompt_ttl="1h"))

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        request = model.format_request([{"role": "user", "content": [{"text": "Hello"}]}])

    assert request["system"] == []


def test_nova_drops_the_ttl_of_a_caller_placed_system_cache_point_and_warns(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig())

    with pytest.warns(UserWarning, match=re.escape(NOVA_TTL_WARNING)):
        request = model.format_request(
            [{"role": "user", "content": [{"text": "Hello"}]}],
            system_prompt_content=[{"text": "Be helpful"}, {"cachePoint": {"type": "default", "ttl": "5m"}}],
        )

    assert request["system"] == [{"text": "Be helpful"}, NOVA_CACHE_POINT]


def test_nova_warns_that_an_explicit_tools_ttl_has_no_effect(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(tools_ttl="1h"))

    with pytest.warns(
        UserWarning,
        match=re.escape(
            f"model_id=<{NOVA}>, tools_ttl=<1h> | this model accepts no tool-level cache point, tool definitions are"
            " cached only as part of the system prompt prefix"
        ),
    ):
        request = model.format_request([{"role": "user", "content": [{"text": "Hello"}]}], tool_specs=[NOVA_TOOL_SPEC])

    assert not any("cachePoint" in tool for tool in request["toolConfig"]["tools"])


def test_nova_places_no_tools_point_without_a_warning_when_tools_ttl_is_unset(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(system_prompt_ttl="1h"))

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        request = model.format_request([{"role": "user", "content": [{"text": "Hello"}]}], tool_specs=[NOVA_TOOL_SPEC])

    assert not any("cachePoint" in tool for tool in request["toolConfig"]["tools"])


def test_nova_drops_the_deprecated_cache_tools_point_and_warns(bedrock_client):
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(), cache_tools="default")

    with pytest.warns(UserWarning, match="this model accepts no tool-level cache point"):
        request = model.format_request([{"role": "user", "content": [{"text": "Hello"}]}], tool_specs=[NOVA_TOOL_SPEC])

    assert not any("cachePoint" in tool for tool in request["toolConfig"]["tools"])


def test_nova_rules_apply_under_the_anthropic_strategy(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    messages = [*_nova_tool_turn(), {"role": "user", "content": [NOVA_TOOL_RESULT]}]

    with pytest.warns(UserWarning, match=re.escape(NOVA_TTL_WARNING)):
        request = model.format_request(
            messages, tool_specs=[NOVA_TOOL_SPEC], system_prompt_content=[{"text": "Be helpful"}]
        )

    assert not any("cachePoint" in tool for tool in request["toolConfig"]["tools"])
    assert request["system"] == [{"text": "Be helpful"}, NOVA_CACHE_POINT]
    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert "cachePoint" not in str(request["messages"][-1])
    assert _all_cache_points(request) == [{"type": "default"}, {"type": "default"}]


def test_nova_keeps_the_conversation_cache_point_on_the_prompt_that_started_a_tool_loop(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    messages = [
        *_nova_tool_turn(),
        {"role": "user", "content": [NOVA_TOOL_RESULT]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "id-2", "name": "calculator", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "id-2", "status": "success", "content": [{"text": "84"}]}}],
        },
    ]

    request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC])

    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert _all_cache_points(request) == [{"type": "default"}]


def test_nova_keeps_the_conversation_cache_point_on_the_prompt_when_a_per_call_tail_follows_a_tool_result(
    bedrock_client,
):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    messages = [*_nova_tool_turn(), {"role": "user", "content": [NOVA_TOOL_RESULT, {"text": "per-call"}]}]

    request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC], dynamic_trailing_blocks=1)

    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert request["messages"][-1]["content"][-1] == {"text": "per-call"}
    assert _all_cache_points(request) == [{"type": "default"}]


def test_nova_moves_a_caller_placed_cache_point_with_no_text_ahead_of_it_to_the_prompt_and_warns(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig())
    image = {"image": {"format": "png", "source": {"bytes": b"1"}}}
    messages = [*_nova_tool_turn(), {"role": "user", "content": [NOVA_TOOL_RESULT, image, NOVA_CACHE_POINT]}]

    with pytest.warns(UserWarning, match="dropped a caller-placed cache point with no text ahead of it"):
        request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC])

    assert [next(iter(block)) for block in request["messages"][-1]["content"]] == ["toolResult", "image"]
    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert _all_cache_points(request) == [{"type": "default"}]


@pytest.mark.parametrize(
    "media",
    [
        [{"image": {"format": "png", "source": {"bytes": b"1"}}}],
        [{"document": {"name": "order", "format": "pdf", "source": {"bytes": b"1"}}}],
        [
            {"image": {"format": "png", "source": {"bytes": b"1"}}},
            {"document": {"name": "notes", "format": "txt", "source": {"bytes": b"1"}}},
        ],
        [{"video": {"format": "mp4", "source": {"bytes": b"1"}}}],
    ],
    ids=["image", "pdf", "image-then-txt", "video"],
)
def test_nova_places_the_cache_point_directly_after_the_text_ahead_of_media(bedrock_client, media):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))

    request = model.format_request([{"role": "user", "content": [{"text": "Describe"}, *media]}])

    content = request["messages"][-1]["content"]
    assert content[:2] == [{"text": "Describe"}, NOVA_CACHE_POINT]
    assert len(content) == 2 + len(media)
    assert _all_cache_points(request) == [{"type": "default"}]


def test_nova_moves_a_caller_placed_cache_point_after_an_image_back_to_the_text(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    image = {"image": {"format": "png", "source": {"bytes": b"1"}}}

    request = model.format_request([{"role": "user", "content": [{"text": "Describe"}, image, NOVA_CACHE_POINT]}])

    content = request["messages"][-1]["content"]
    assert content[:2] == [{"text": "Describe"}, NOVA_CACHE_POINT]
    assert "image" in content[2]
    assert len(content) == 3


def test_claude_keeps_the_cache_point_after_an_image(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    image = {"image": {"format": "png", "source": {"bytes": b"1"}}}

    request = model.format_request([{"role": "user", "content": [{"text": "Describe"}, image]}])

    assert request["messages"][-1]["content"][-1] == NOVA_CACHE_POINT


def test_nova_places_no_conversation_cache_point_when_the_only_user_text_is_guarded(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(
        model_id=NOVA,
        cache_config=CacheConfig(strategy="auto"),
        guardrail_id="g",
        guardrail_version="1",
        guardrail_latest_message=True,
    )

    request = model.format_request(
        [{"role": "user", "content": [{"text": "Hello"}]}], system_prompt_content=[{"text": "Be helpful"}]
    )

    assert request["messages"][-1]["content"] == [{"guardContent": {"text": {"text": "Hello"}}}]
    assert _all_cache_points(request) == [{"type": "default"}]


def test_nova_moves_a_caller_placed_cache_point_off_a_tool_result_back_to_the_prompt(bedrock_client):
    """The point only moves back: content after the caller's boundary never joins the cached prefix."""
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    messages = [
        *_nova_tool_turn(),
        {"role": "user", "content": [NOVA_TOOL_RESULT, NOVA_CACHE_POINT, {"text": "next"}]},
    ]

    with pytest.warns(UserWarning, match="dropped a caller-placed cache point with no text ahead of it"):
        request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC])

    assert [next(iter(block)) for block in request["messages"][-1]["content"]] == ["toolResult", "text"]
    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert _all_cache_points(request) == [{"type": "default"}]


def _nova_chat(*prompts):
    messages = []
    for prompt in prompts:
        messages += [
            {"role": "assistant", "content": [{"text": "Ok"}]},
            {"role": "user", "content": [{"text": prompt}]},
        ]
    return messages[1:]


def _user_content(request):
    return [message["content"] for message in request["messages"] if message["role"] == "user"]


def test_nova_keeps_the_earlier_prompts_cache_point_when_a_plain_text_user_message_follows_tool_calls(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    messages = [
        *_nova_tool_turn(),
        {"role": "user", "content": [NOVA_TOOL_RESULT]},
        {"role": "assistant", "content": [{"text": "42"}]},
        {"role": "user", "content": [{"text": "Thanks"}]},
    ]

    request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC])

    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert request["messages"][-1]["content"] == [{"text": "Thanks"}, NOVA_CACHE_POINT]
    assert _all_cache_points(request) == [{"type": "default"}] * 2


def test_nova_keeps_cache_points_on_the_last_three_user_messages_with_text(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))

    request = model.format_request(_nova_chat("One", "Two", "Three", "Four"))

    tru_content = _user_content(request)
    exp_content = [
        [{"text": "One"}],
        [{"text": "Two"}, NOVA_CACHE_POINT],
        [{"text": "Three"}, NOVA_CACHE_POINT],
        [{"text": "Four"}, NOVA_CACHE_POINT],
    ]
    assert tru_content == exp_content


def test_nova_keeps_its_cache_points_in_place_through_a_tool_loop(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    messages = [
        *_nova_chat("One", "Two"),
        {"role": "assistant", "content": [{"text": "Ok"}]},
        *_nova_tool_turn(),
        {"role": "user", "content": [NOVA_TOOL_RESULT]},
    ]

    request = model.format_request(messages, tool_specs=[NOVA_TOOL_SPEC])

    tru_content = _user_content(request)
    exp_content = [
        [{"text": "One"}, NOVA_CACHE_POINT],
        [{"text": "Two"}, NOVA_CACHE_POINT],
        [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT],
        [NOVA_TOOL_RESULT],
    ]
    assert tru_content == exp_content


@pytest.mark.parametrize(
    ("system_points", "exp_content"),
    [
        (
            1,
            [
                [{"text": "One"}, NOVA_CACHE_POINT],
                [{"text": "Two"}, NOVA_CACHE_POINT],
                [{"text": "Three"}, NOVA_CACHE_POINT],
            ],
        ),
        (2, [[{"text": "One"}], [{"text": "Two"}, NOVA_CACHE_POINT], [{"text": "Three"}, NOVA_CACHE_POINT]]),
        (3, [[{"text": "One"}], [{"text": "Two"}], [{"text": "Three"}, NOVA_CACHE_POINT]]),
        (4, [[{"text": "One"}], [{"text": "Two"}], [{"text": "Three"}]]),
    ],
)
def test_nova_fits_its_conversation_cache_points_in_the_four_converse_accepts(
    bedrock_client, system_points, exp_content
):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    system = [{"text": "Be helpful"}, NOVA_CACHE_POINT] * system_points

    request = model.format_request(_nova_chat("One", "Two", "Three"), system_prompt_content=system)

    tru_content = _user_content(request)
    assert tru_content == exp_content
    assert len(_all_cache_points(request)) <= 4


def test_nova_counts_the_deprecated_cache_prompt_point_against_the_four_converse_accepts(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_prompt="default", cache_config=CacheConfig(strategy="auto"))
    system = [{"text": "Be helpful"}, NOVA_CACHE_POINT]

    with pytest.warns(UserWarning, match="cache_prompt is deprecated"):
        request = model.format_request(_nova_chat("One", "Two", "Three"), system_prompt_content=system)

    tru_content = _user_content(request)
    exp_content = [[{"text": "One"}], [{"text": "Two"}, NOVA_CACHE_POINT], [{"text": "Three"}, NOVA_CACHE_POINT]]
    assert tru_content == exp_content


@pytest.mark.parametrize(
    ("system_points", "exp_content"),
    [
        (
            0,
            [
                [{"text": "One"}],
                [{"text": "Two"}, NOVA_CACHE_POINT],
                [{"text": "Three"}, NOVA_CACHE_POINT],
                [{"text": "Four"}, NOVA_CACHE_POINT, {"text": "per-call"}],
            ],
        ),
        (
            1,
            [
                [{"text": "One"}],
                [{"text": "Two"}, NOVA_CACHE_POINT],
                [{"text": "Three"}, NOVA_CACHE_POINT],
                [{"text": "Four"}, NOVA_CACHE_POINT, {"text": "per-call"}],
            ],
        ),
        (
            2,
            [
                [{"text": "One"}],
                [{"text": "Two"}],
                [{"text": "Three"}, NOVA_CACHE_POINT],
                [{"text": "Four"}, NOVA_CACHE_POINT, {"text": "per-call"}],
            ],
        ),
        (
            3,
            [
                [{"text": "One"}],
                [{"text": "Two"}],
                [{"text": "Three"}],
                [{"text": "Four"}, NOVA_CACHE_POINT, {"text": "per-call"}],
            ],
        ),
        (4, [[{"text": "One"}], [{"text": "Two"}], [{"text": "Three"}], [{"text": "Four"}, {"text": "per-call"}]]),
    ],
)
def test_nova_keeps_cache_points_on_earlier_user_messages_behind_a_caller_placed_one(
    bedrock_client, system_points, exp_content
):
    _ = bedrock_client
    model = BedrockModel(model_id=NOVA, cache_config=CacheConfig(strategy="auto"))
    system = [{"text": "Be helpful"}, NOVA_CACHE_POINT] * system_points
    messages = _nova_chat("One", "Two", "Three", "Four")
    messages[-1]["content"] = [{"text": "Four"}, NOVA_CACHE_POINT, {"text": "per-call"}]

    request = model.format_request(messages, system_prompt_content=system)

    tru_content = _user_content(request)
    assert tru_content == exp_content
    assert len(_all_cache_points(request)) <= 4


GPT_TOOL_SPEC: ToolSpec = {"name": "calculator", "description": "Calculate", "inputSchema": {"json": {}}}


def _gpt_tool_result(tool_use_id):
    return {"toolResult": {"toolUseId": tool_use_id, "status": "success", "content": [{"text": "42"}]}}


def _gpt_tool_use(tool_use_id):
    return {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": tool_use_id, "name": "calculator", "input": {}}}],
    }


def _gpt_tool_loop():
    return [
        {"role": "user", "content": [{"text": "What is 6 x 7?"}]},
        _gpt_tool_use("id-1"),
        {"role": "user", "content": [_gpt_tool_result("id-1")]},
        _gpt_tool_use("id-2"),
        {"role": "user", "content": [_gpt_tool_result("id-2")]},
    ]


@pytest.mark.parametrize("model_id", ["us.openai.gpt-6-luna", "us.openai.gpt-5.6-sol", "global.openai.gpt-6.2-astra"])
def test_gpt_caches_the_system_prompt_and_the_prompt_that_started_a_tool_loop_but_not_the_tools(
    bedrock_client, model_id, caplog
):
    _ = bedrock_client
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig())

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        request = model.format_request(
            _gpt_tool_loop(), tool_specs=[GPT_TOOL_SPEC], system_prompt_content=[{"text": "Be helpful"}]
        )

    assert model.model_info.capabilities.prompt_caching == "cache_points"
    assert request["system"] == [{"text": "Be helpful"}, NOVA_CACHE_POINT]
    assert request["toolConfig"]["tools"] == [{"toolSpec": ANY}]
    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert len(_all_cache_points(request)) == 2
    assert "does not support automatic caching" not in caplog.text


def test_gpt_keeps_per_call_text_after_a_tool_result_out_of_the_cached_prefix(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id="us.openai.gpt-6-luna", cache_config=CacheConfig())
    messages = [
        *_gpt_tool_loop()[:2],
        {"role": "user", "content": [_gpt_tool_result("id-1"), {"text": "<reminder>turn 2</reminder>"}]},
    ]

    request = model.format_request(messages, system_prompt_content=[{"text": "Be helpful"}], dynamic_trailing_blocks=1)

    assert request["messages"][0]["content"] == [{"text": "What is 6 x 7?"}, NOVA_CACHE_POINT]
    assert request["messages"][-1]["content"] == [
        {"toolResult": ANY},
        {"text": "<reminder>turn 2</reminder>"},
    ]


def test_gpt_drops_every_configured_ttl_and_warns(bedrock_client):
    _ = bedrock_client
    model_id = "us.openai.gpt-6-luna"
    model = BedrockModel(
        model_id=model_id, cache_config=CacheConfig(ttl="1h", messages_ttl="1h", system_prompt_ttl="1h")
    )

    with pytest.warns(
        UserWarning,
        match=re.escape(
            f"model_id=<{model_id}> | ttl is not supported by this model, using the default cache duration"
        ),
    ):
        request = model.format_request(
            _gpt_tool_loop(), tool_specs=[GPT_TOOL_SPEC], system_prompt_content=[{"text": "Be helpful"}]
        )

    assert _all_cache_points(request) == [{"type": "default"}, {"type": "default"}]


def test_gpt_warns_that_an_explicit_tools_ttl_has_no_effect(bedrock_client):
    _ = bedrock_client
    model_id = "us.openai.gpt-6-luna"
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig(tools_ttl="1h"))

    with pytest.warns(
        UserWarning,
        match=re.escape(
            f"model_id=<{model_id}>, tools_ttl=<1h> | this model accepts no tool-level cache point,"
            " tool definitions are cached only as part of the system prompt prefix"
        ),
    ):
        request = model.format_request(_gpt_tool_loop(), tool_specs=[GPT_TOOL_SPEC])

    assert request["toolConfig"]["tools"] == [{"toolSpec": ANY}]


@pytest.mark.parametrize(
    "model_id",
    ["openai.gpt-5.4", "us.openai.gpt-5.5", "openai.gpt-oss-120b-1:0", "us.xai.grok-4.7", "openai.gpt-5.6-cyber"],
)
def test_gpt_sends_no_cache_point_for_a_model_converse_does_not_take_them_for(bedrock_client, model_id):
    _ = bedrock_client
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig())

    request = model.format_request(
        _gpt_tool_loop(), tool_specs=[GPT_TOOL_SPEC], system_prompt_content=[{"text": "Be helpful"}]
    )

    assert _all_cache_points(request) == []


CACHE_POINTS_REFUSAL_MESSAGE = (
    "You invoked an unsupported model or your request did not allow prompt caching."
    " See the documentation for more information."
)


def _client_error(code, message):
    return ClientError({"Error": {"Code": code, "Message": message}}, "ConverseStream")


def _cache_points_refusal():
    return _client_error("AccessDeniedException", CACHE_POINTS_REFUSAL_MESSAGE)


FALLBACK_MESSAGES = [{"role": "user", "content": [{"text": "Hello"}]}]
FALLBACK_OPTIONS = {"tool_specs": [GPT_TOOL_SPEC], "system_prompt": "Be helpful"}


def _fallback_warning(model_id, region="us-west-2"):
    return f"model_id=<{model_id}>, region=<{region}> | converse rejected cache points for this model, sending none"


def _fallback_warnings(caplog, model_id):
    return [
        record.getMessage()
        for record in caplog.records
        if record.getMessage().startswith(f"model_id=<{model_id}>, region=")
    ]


def _mock_rejections(bedrock_client, streaming, *errors):
    """Mock the Converse method to raise each error in turn, then return a successful response."""
    converse_method = bedrock_client.converse_stream if streaming else bedrock_client.converse
    pending = list(errors)

    def send(**_):
        if pending:
            raise pending.pop(0)
        if streaming:
            return {
                "stream": [
                    {"messageStart": {"role": "assistant"}},
                    {"contentBlockDelta": {"delta": {"text": "Hi"}}},
                    {"messageStop": {"stopReason": "end_turn"}},
                ]
            }
        return {
            "output": {"message": {"role": "assistant", "content": [{"text": "Hi"}]}},
            "stopReason": "end_turn",
            "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
        }

    converse_method.side_effect = send
    return converse_method


def _sent_requests(converse_method):
    return [call.kwargs for call in converse_method.call_args_list]


def _cache_point_count(request):
    return len(_all_cache_points(request))


@pytest.mark.parametrize(
    ("config", "streaming"),
    [
        ({"model_id": "us.openai.gpt-6-sol"}, True),
        ({"model_id": "eu.openai.gpt-6-sol"}, False),
        (
            {
                "model_id": "us.openai.gpt-5.2",
                "model_info": ModelInfo(capabilities=ModelCapabilities(prompt_caching="cache_points")),
            },
            True,
        ),
    ],
)
@pytest.mark.asyncio
async def test_gpt_resends_without_cache_points_after_a_prompt_caching_refusal_and_keeps_them_off(
    bedrock_client, alist, caplog, config, streaming
):
    converse_method = _mock_rejections(bedrock_client, streaming, _cache_points_refusal())
    model = BedrockModel(**config, streaming=streaming, cache_config=CacheConfig())

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        events = await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

        assert any("messageStop" in event for event in events)
        rejected, resent = _sent_requests(converse_method)
        assert _cache_point_count(rejected) == 2
        assert resent == {
            **rejected,
            "system": [{"text": "Be helpful"}],
            "messages": [{"role": "user", "content": [{"text": "Hello"}]}],
        }

        caller_placed = [{"role": "user", "content": [{"text": "Hello"}, NOVA_CACHE_POINT]}]
        system_prompt_content = [{"text": "Be helpful"}, NOVA_CACHE_POINT]
        await alist(
            BedrockModel(**config, streaming=streaming, cache_config=CacheConfig()).stream(
                FALLBACK_MESSAGES, **FALLBACK_OPTIONS
            )
        )
        await alist(
            BedrockModel(**config, streaming=streaming).stream(
                caller_placed, system_prompt_content=system_prompt_content
            )
        )

    assert converse_method.call_count == 4
    assert [_cache_point_count(request) for request in _sent_requests(converse_method)[2:]] == [0, 0]
    assert _fallback_warnings(caplog, config["model_id"]) == [_fallback_warning(config["model_id"])]


@pytest.mark.asyncio
async def test_gpt_reports_implicit_caching_once_its_cache_points_are_refused(bedrock_client, alist):
    _mock_rejections(bedrock_client, True, _cache_points_refusal())
    model = BedrockModel(model_id="apac.openai.gpt-6-sol", cache_config=CacheConfig())

    await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    assert model.model_info.capabilities.prompt_caching == "auto"


CACHE_POINT_FIELD_REJECTION = "This model doesn't support the cachePoint field. Remove cachePoint and try again."
ASSISTANT_CACHE_POINT_FIELD_REJECTION = (
    "This model doesn't support the cachePoint field for assistant messages. Remove cachePoint and try again."
)


@pytest.mark.parametrize(
    ("message", "model_id", "streaming"),
    [
        (CACHE_POINT_FIELD_REJECTION, "us.openai.gpt-6.1-sol", True),
        (CACHE_POINT_FIELD_REJECTION, "eu.openai.gpt-6.1-sol", False),
        (ASSISTANT_CACHE_POINT_FIELD_REJECTION, "us.openai.gpt-6.2-astra", True),
        (ASSISTANT_CACHE_POINT_FIELD_REJECTION, "eu.openai.gpt-6.2-astra", False),
    ],
)
@pytest.mark.asyncio
async def test_gpt_raises_a_cache_point_field_rejection_without_resending_or_turning_cache_points_off(
    bedrock_client, alist, caplog, message, model_id, streaming
):
    converse_method = _mock_rejections(bedrock_client, streaming, _client_error("ValidationException", message))
    model = BedrockModel(model_id=model_id, streaming=streaming, cache_config=CacheConfig())

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        with pytest.raises(ClientError, match=re.escape(message)):
            await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))
        converse_method.assert_called_once()

        await alist(
            BedrockModel(model_id=model_id, streaming=streaming, cache_config=CacheConfig()).stream(
                FALLBACK_MESSAGES, **FALLBACK_OPTIONS
            )
        )

    assert [_cache_point_count(request) for request in _sent_requests(converse_method)] == [2, 2]
    assert _fallback_warnings(caplog, model_id) == []


@pytest.mark.parametrize(
    "config",
    [
        {"model_id": "us.anthropic.claude-sonnet-4-6", "cache_config": CacheConfig()},
        {"model_id": "us.meta.llama3-3-70b-instruct-v1:0", "cache_config": CacheConfig(strategy="anthropic")},
        {"model_id": "mistral.mistral-large-2407-v1:0", "cache_config": CacheConfig(strategy="anthropic")},
        {"model_id": "openai.gpt-oss-120b-1:0", "cache_config": CacheConfig(strategy="anthropic")},
    ],
)
@pytest.mark.asyncio
async def test_prompt_caching_refusal_is_raised_without_resending_or_turning_cache_points_off(
    bedrock_client, alist, caplog, config
):
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal())
    model = BedrockModel(**config)

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        with pytest.raises(ClientError, match=re.escape(CACHE_POINTS_REFUSAL_MESSAGE)):
            await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))
        converse_method.assert_called_once()

        await alist(BedrockModel(**config).stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    rejected, later = [_cache_point_count(request) for request in _sent_requests(converse_method)]
    assert rejected > 0
    assert later == rejected
    assert _fallback_warnings(caplog, config["model_id"]) == []


@pytest.mark.asyncio
async def test_gpt_keeps_cache_points_off_only_in_the_region_that_refused_them(bedrock_client, alist, caplog):
    model_id = "us.openai.gpt-5.6-luna"
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal())

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        for region in ["us-west-2", "us-east-1", "us-west-2"]:
            bedrock_client.meta.region_name = region
            model = BedrockModel(model_id=model_id, region_name=region, cache_config=CacheConfig())
            await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    assert converse_method.call_count == 4
    assert [_cache_point_count(request) for request in _sent_requests(converse_method)] == [2, 0, 2, 0]
    assert _fallback_warnings(caplog, model_id) == [_fallback_warning(model_id, "us-west-2")]


def _spy_on_formatted(monkeypatch, model):
    """Record the requests a model formats, before the fallback strips any cache point."""
    formatted = []
    format_request = model.format_request

    def spy(*args, **kwargs):
        formatted.append(format_request(*args, **kwargs))
        return formatted[-1]

    monkeypatch.setattr(model, "format_request", spy)
    return formatted


@pytest.mark.asyncio
async def test_gpt_formats_the_first_request_of_a_new_instance_in_a_refusing_region_without_cache_points(
    bedrock_client, alist, monkeypatch
):
    model_id = "apac.openai.gpt-6.2-sol"
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal())
    await alist(
        BedrockModel(model_id=model_id, cache_config=CacheConfig()).stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS)
    )
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig())
    formatted = _spy_on_formatted(monkeypatch, model)

    await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    assert converse_method.call_count == 3
    assert _cache_point_count(formatted[0]) == 0
    assert _cache_point_count(_sent_requests(converse_method)[2]) == 0
    assert model.model_info.capabilities.prompt_caching == "auto"


@pytest.mark.asyncio
async def test_gpt_strips_a_tools_cache_point_and_keeps_the_rest_of_the_tool_config(bedrock_client, alist, monkeypatch):
    model_id = "global.openai.gpt-5.6-terra"
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal())
    clock: ToolSpec = {"name": "clock", "description": "Tell the time", "inputSchema": {"json": {}}}
    options = {**FALLBACK_OPTIONS, "tool_specs": [GPT_TOOL_SPEC, clock], "tool_choice": {"any": {}}}
    await alist(BedrockModel(model_id=model_id, cache_config=CacheConfig()).stream(FALLBACK_MESSAGES, **options))
    # In a refusing region the GPT placement rules no longer apply, so an explicit strategy places a tools point.
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig(strategy="anthropic", tools_ttl=True))
    formatted = _spy_on_formatted(monkeypatch, model)

    await alist(model.stream(FALLBACK_MESSAGES, **options))

    assert converse_method.call_count == 3
    tool_config = {
        "tools": [
            {"toolSpec": unittest.mock.ANY},
            {"toolSpec": unittest.mock.ANY},
        ],
        "toolChoice": {"any": {}},
    }
    placed = formatted[0]["toolConfig"]
    assert placed == {**tool_config, "tools": [*tool_config["tools"], NOVA_CACHE_POINT]}
    assert [tool["toolSpec"]["name"] for tool in placed["tools"][:2]] == ["calculator", "clock"]
    sent = _sent_requests(converse_method)[2]
    assert _cache_point_count(sent) == 0
    assert sent["toolConfig"] == {**placed, "tools": placed["tools"][:2]}


@pytest.mark.asyncio
async def test_gpt_keeps_cache_points_on_when_the_resend_is_rejected(bedrock_client, alist, caplog):
    model_id = "us.openai.gpt-5.6-terra"
    throttle = _client_error("ThrottlingException", "Too many requests")
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal(), throttle)
    model = BedrockModel(model_id=model_id, cache_config=CacheConfig())

    with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
        with pytest.raises(ModelThrottledException, match="Too many requests"):
            await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))
        await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    assert [_cache_point_count(request) for request in _sent_requests(converse_method)] == [2, 0, 2]
    assert _fallback_warnings(caplog, model_id) == []


@pytest.mark.parametrize(
    ("error", "exp_exception"),
    [
        (_client_error("ValidationException", "Malformed input request"), ClientError),
        (_client_error("ThrottlingException", "Too many requests"), ModelThrottledException),
        (_client_error("ValidationException", CACHE_POINTS_REFUSAL_MESSAGE), ClientError),
    ],
    ids=["a different validation error", "a throttle", "the prompt caching message under another error code"],
)
@pytest.mark.asyncio
async def test_gpt_raises_other_errors_without_resending_or_turning_cache_points_off(
    bedrock_client, alist, error, exp_exception
):
    converse_method = _mock_rejections(bedrock_client, True, error)
    model = BedrockModel(model_id="us.openai.gpt-6-astra", cache_config=CacheConfig())

    with pytest.raises(exp_exception, match=re.escape(error.response["Error"]["Message"])):
        await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))
    converse_method.assert_called_once()

    await alist(model.stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))

    assert [_cache_point_count(request) for request in _sent_requests(converse_method)] == [2, 2]


@pytest.mark.asyncio
async def test_gpt_raises_a_cache_point_refusal_for_a_request_without_cache_points(bedrock_client, alist):
    model_id = "us.openai.gpt-6-astra"
    converse_method = _mock_rejections(bedrock_client, True, _cache_points_refusal())

    with pytest.raises(ClientError, match=re.escape(CACHE_POINTS_REFUSAL_MESSAGE)):
        await alist(BedrockModel(model_id=model_id).stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS))
    converse_method.assert_called_once()

    await alist(
        BedrockModel(model_id=model_id, cache_config=CacheConfig()).stream(FALLBACK_MESSAGES, **FALLBACK_OPTIONS)
    )

    assert [_cache_point_count(request) for request in _sent_requests(converse_method)] == [0, 2]


@pytest.mark.asyncio
async def test_gpt_keeps_the_structured_output_mechanism_when_cache_points_are_rejected(
    native_output_client, alist, test_output_model_cls
):
    converse_method = _mock_rejections(native_output_client, True, _cache_points_refusal())
    model = BedrockModel(model_id="us.openai.gpt-6.2-sol", cache_config=CacheConfig())
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)

    for _ in range(2):
        await alist(
            model.stream(
                FALLBACK_MESSAGES,
                [tool_spec],
                system_prompt="Be helpful",
                tool_choice={"tool": {"name": tool_spec["name"]}},
                structured_output_model=test_output_model_cls,
            )
        )

    assert converse_method.call_count == 3
    rejected, *resent = _sent_requests(converse_method)
    without_cache_points = {
        **rejected,
        "system": [{"text": "Be helpful"}],
        "messages": [{"role": "user", "content": [{"text": "Hello"}]}],
    }
    assert resent == [without_cache_points, without_cache_points]


def test_claude_keeps_the_tools_cache_point_and_ttl(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=True),
    )
    messages = [*_nova_tool_turn(), {"role": "user", "content": [NOVA_TOOL_RESULT]}]

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        request = model.format_request(
            messages, tool_specs=[NOVA_TOOL_SPEC], system_prompt_content=[{"text": "Be helpful"}]
        )

    one_hour = {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert request["toolConfig"]["tools"][-1] == one_hour
    assert request["system"] == [{"text": "Be helpful"}, one_hour]
    assert request["messages"][-1]["content"][-1] == one_hour
    assert not any("ttl is not supported" in str(warning.message) for warning in caught)


def test_model_info_override_wins_over_openai_implicit_caching(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(
        model_id="us.openai.gpt-6-luna",
        model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="cache_points")),
    )

    assert model.model_info.capabilities.prompt_caching == "cache_points"


def test_cache_strategy_auto_maps_to_anthropic_when_the_model_info_override_says_cache_points(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(
        model_id="meta.llama4-maverick-17b-instruct-v1:0",
        cache_config=CacheConfig(strategy="auto"),
        model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="cache_points")),
    )

    assert model._cache_strategy == "anthropic"


def test_cache_strategy_auto_is_none_when_the_model_info_override_marks_caching_unsupported(bedrock_client):
    _ = bedrock_client

    model = BedrockModel(
        model_id="us.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
        model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="unsupported")),
    )

    assert model._cache_strategy is None


def test_cache_strategy_is_none_without_cache_config(bedrock_client):
    """A caching-capable model still resolves to no strategy until cache_config turns caching on."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")
    assert model._cache_strategy is None


def test_inject_cache_point_keeps_only_the_first_of_several_placed_points(bedrock_client):
    """One boundary per message: extras would spend the provider's cache-point budget for nothing."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "durable ask"},
                {"cachePoint": {"type": "default"}},
                {"text": "per-call"},
                {"cachePoint": {"type": "default"}},
                {"text": "more per-call"},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [
        {"text": "durable ask"},
        {"cachePoint": {"type": "default"}},
        {"text": "per-call"},
        {"text": "more per-call"},
    ]
    assert tru_content == exp_content


def test_inject_cache_point_applies_ttl_to_the_first_of_several_placed_points(bedrock_client):
    """The surviving point is the first one, so the configured TTL lands on that one."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "durable ask"},
                {"cachePoint": {"type": "default"}},
                {"text": "per-call"},
                {"cachePoint": {"type": "default"}},
                {"text": "more per-call"},
                {"cachePoint": {"type": "default"}},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [
        {"text": "durable ask"},
        {"cachePoint": {"type": "default", "ttl": "1h"}},
        {"text": "per-call"},
        {"text": "more per-call"},
    ]
    assert tru_content == exp_content


def test_inject_cache_point_leaves_an_honored_point_after_a_pdf_document(bedrock_client):
    """Only non-PDF documents carry the adjacency restriction."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    pdf = {"document": {"format": "pdf", "name": "d", "source": {"bytes": b"x"}}}
    cleaned_messages = [{"role": "user", "content": [{"text": "ask"}, pdf, {"cachePoint": {"type": "default"}}]}]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, pdf, {"cachePoint": {"type": "default"}}]
    assert tru_content == exp_content


def test_inject_cache_point_relocates_over_the_adjacent_document_run_only(bedrock_client):
    """Only the run directly preceding the point blocks it; earlier documents stay in the prefix."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    earlier = {"document": {"format": "csv", "name": "earlier", "source": {"bytes": b"x"}}}
    adjacent = {"document": {"format": "csv", "name": "adjacent", "source": {"bytes": b"y"}}}
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "analyze these"},
                earlier,
                {"text": "notes"},
                adjacent,
                {"cachePoint": {"type": "default"}},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [
        {"text": "analyze these"},
        earlier,
        {"text": "notes"},
        {"cachePoint": {"type": "default"}},
        adjacent,
    ]
    assert tru_content == exp_content


def test_inject_cache_point_does_not_relocate_a_point_a_document_does_not_precede(bedrock_client):
    """The restriction is adjacency: moving further would evict the document from the cached prefix."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    doc = {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}}
    cleaned_messages = [
        {
            "role": "user",
            "content": [{"text": "analyze this"}, doc, {"text": "notes"}, {"cachePoint": {"type": "default"}}],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "analyze this"}, doc, {"text": "notes"}, {"cachePoint": {"type": "default"}}]
    assert tru_content == exp_content


def test_inject_cache_point_replaces_a_leading_caller_point_with_automatic_placement(bedrock_client):
    """Bedrock rejects a cache point with nothing ahead of it: "There is nothing available to cache"."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [{"role": "user", "content": [{"cachePoint": {"type": "default"}}, {"text": "durable ask"}]}]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "durable ask"}, {"cachePoint": {"type": "default"}}]
    assert tru_content == exp_content


def test_inject_cache_point_leaves_a_message_that_was_only_a_cache_point_empty(bedrock_client):
    """Re-adding a point to an emptied message would rebuild the request Bedrock just refused."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [{"role": "user", "content": [{"cachePoint": {"type": "default"}}]}]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = []
    assert tru_content == exp_content


def test_inject_cache_point_drops_an_explicit_none_ttl_from_a_caller_point(bedrock_client):
    """botocore refuses ``ttl: None`` outright, so it cannot survive to the request."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {"role": "user", "content": [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": None}}]}
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, {"cachePoint": {"type": "default"}}]
    assert tru_content == exp_content


def test_inject_cache_point_drops_an_empty_string_ttl_from_a_caller_point(bedrock_client):
    """Bedrock rejects "" against its TTL enum, so it must not reach the request."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    cleaned_messages = [{"role": "user", "content": [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": ""}}]}]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
    assert tru_content == exp_content


def test_inject_cache_point_applies_the_configured_ttl_over_an_explicit_none(bedrock_client):
    """An explicit None is not a caller TTL, so the configured one still applies."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    cleaned_messages = [
        {"role": "user", "content": [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": None}}]}
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
    assert tru_content == exp_content


def test_inject_cache_point_honors_a_point_in_the_last_user_message(bedrock_client):
    """A caller marks where its reusable prefix ends; moving the point would cache per-call content."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "durable ask"},
                {"cachePoint": {"type": "default"}},
                {"text": "<context-status>rebuilt each call</context-status>"},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = [next(iter(block)) for block in cleaned_messages[0]["content"]]
    exp_content = ["text", "cachePoint", "text"]
    assert tru_content == exp_content


def test_inject_cache_point_still_strips_points_in_earlier_messages(bedrock_client):
    """Points must not accumulate one per turn against the provider's cache-point budget."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {"role": "user", "content": [{"text": "old ask"}, {"cachePoint": {"type": "default"}}]},
        {"role": "assistant", "content": [{"text": "reply"}]},
        {"role": "user", "content": [{"text": "new ask"}, {"cachePoint": {"type": "default"}}]},
    ]

    model._inject_cache_point(cleaned_messages)

    tru_layout = [[next(iter(block)) for block in msg["content"]] for msg in cleaned_messages]
    exp_layout = [["text"], ["text"], ["text", "cachePoint"]]
    assert tru_layout == exp_layout


def test_inject_cache_point_applies_configured_ttl_to_an_honored_point(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    cleaned_messages = [
        {"role": "user", "content": [{"text": "ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}]}
    ]

    model._inject_cache_point(cleaned_messages)

    tru_point = cleaned_messages[0]["content"][1]
    exp_point = {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert tru_point == exp_point


def test_messages_ttl_false_disables_the_message_cache_point(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(
        model_id="us.anthropic.claude-haiku-4-5-20251001-v1:0", cache_config=CacheConfig(messages_ttl=False)
    )

    request = model.format_request([{"role": "user", "content": [{"text": "hi"}]}])

    assert request["messages"] == [{"role": "user", "content": [{"text": "hi"}]}]


def test_messages_ttl_string_sets_the_message_cache_point_ttl(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(
        model_id="us.anthropic.claude-haiku-4-5-20251001-v1:0",
        cache_config=CacheConfig(ttl="1h", messages_ttl="5m", system_prompt_ttl=False),
    )

    request = model.format_request([{"role": "user", "content": [{"text": "hi"}]}])

    assert request["messages"] == [
        {"role": "user", "content": [{"text": "hi"}, {"cachePoint": {"type": "default", "ttl": "5m"}}]}
    ]


def test_inject_cache_point_applies_messages_ttl_to_an_honored_point(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h", messages_ttl="5m"))
    cleaned_messages = [
        {"role": "user", "content": [{"text": "ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}]}
    ]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"][1] == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_inject_cache_point_normalizes_the_ttl_of_a_relocated_point(bedrock_client):
    """The relocation path must normalize too: a caller TTL there is just as capable of a rejection."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="5m"))
    doc = {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}}
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "analyze"},
                doc,
                {"cachePoint": {"type": "default", "ttl": "1h"}},
                {"text": "per-call"},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "analyze"}, {"cachePoint": {"type": "default", "ttl": "5m"}}, doc, {"text": "per-call"}]
    assert tru_content == exp_content


def test_inject_cache_point_normalizes_a_hand_placed_ttl_to_the_configured_one(bedrock_client):
    """A caller TTL can invalidate the request: Bedrock rejects a longer TTL after a shorter one."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    # A trailing block makes the honored POSITION observable: a strip-and-re-append would move the
    # point to the end, so this also fails against the behaviour this PR replaces.
    cleaned_messages = [
        {
            "role": "user",
            "content": [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": "5m"}}, {"text": "per-call"}],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"text": "per-call"}]
    assert tru_content == exp_content


def test_inject_cache_point_drops_a_hand_placed_ttl_when_none_is_configured(bedrock_client):
    """With no configured TTL there is nothing to normalize to, so the caller's TTL still goes."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    # A trailing block makes the honored POSITION observable: a strip-and-re-append would move the
    # point to the end, so this also fails against the behaviour this PR replaces.
    cleaned_messages = [
        {
            "role": "user",
            "content": [{"text": "ask"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"text": "per-call"}],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [{"text": "ask"}, {"cachePoint": {"type": "default"}}, {"text": "per-call"}]
    assert tru_content == exp_content


def test_inject_cache_point_relocates_an_honored_point_ahead_of_a_non_pdf_document(bedrock_client):
    """Bedrock rejects a cache point directly preceded by a non-PDF document."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "analyze this"},
                {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}},
                {"cachePoint": {"type": "default"}},
                {"text": "per-call"},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = cleaned_messages[0]["content"]
    exp_content = [
        {"text": "analyze this"},
        {"cachePoint": {"type": "default"}},
        {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}},
        {"text": "per-call"},
    ]
    assert tru_content == exp_content


def test_inject_cache_point_drops_an_honored_point_when_a_document_leads_the_message(bedrock_client):
    """Nothing precedes a leading document, so there is no prefix to cache."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}},
                {"cachePoint": {"type": "default"}},
            ],
        }
    ]

    model._inject_cache_point(cleaned_messages)

    tru_content = [next(iter(block)) for block in cleaned_messages[0]["content"]]
    exp_content = ["document"]
    assert tru_content == exp_content


def test_inject_cache_point_places_no_fallback_after_a_point_dropped_behind_a_leading_document(bedrock_client):
    """The blocks after a caller-placed point are per-call content, so no fallback point lands after them."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    document = {"document": {"format": "csv", "name": "d", "source": {"bytes": b"x"}}}
    cleaned_messages = [
        {"role": "user", "content": [document, {"cachePoint": {"type": "default"}}, {"text": "per-call"}]}
    ]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [document, {"text": "per-call"}]


def test_inject_cache_point_adds_to_last_user(bedrock_client):
    """Test that _inject_cache_point adds cache point to last user message."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"text": "Hi there!"}]},
        {"role": "user", "content": [{"text": "How are you?"}]},
    ]

    model._inject_cache_point(cleaned_messages)

    assert len(cleaned_messages[2]["content"]) == 2
    assert "cachePoint" in cleaned_messages[2]["content"][-1]
    assert cleaned_messages[2]["content"][-1]["cachePoint"]["type"] == "default"
    assert len(cleaned_messages[1]["content"]) == 1


def test_inject_cache_point_single_user_message(bedrock_client):
    """Test that _inject_cache_point adds cache point to single user message."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
    ]

    model._inject_cache_point(cleaned_messages)

    assert len(cleaned_messages) == 1
    assert len(cleaned_messages[0]["content"]) == 2
    assert "cachePoint" in cleaned_messages[0]["content"][-1]


def test_inject_cache_point_empty_messages(bedrock_client):
    """Test that _inject_cache_point handles empty messages list."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = []
    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages == []


def test_inject_cache_point_with_tool_result_last_user(bedrock_client):
    """Test that cache point is added to last user message even when it contains toolResult."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {"role": "user", "content": [{"text": "Use the tool"}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "test_tool", "input": {}}}]},
        {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "Result"}]}}]},
    ]

    model._inject_cache_point(cleaned_messages)

    assert len(cleaned_messages[2]["content"]) == 2
    assert "cachePoint" in cleaned_messages[2]["content"][-1]
    assert cleaned_messages[2]["content"][-1]["cachePoint"]["type"] == "default"
    assert len(cleaned_messages[0]["content"]) == 1


def test_inject_cache_point_skipped_for_non_claude(bedrock_client):
    """Test that cache point injection is skipped for non-Claude models."""
    model = BedrockModel(model_id="meta.llama4-maverick-17b-instruct-v1:0", cache_config=CacheConfig(strategy="auto"))

    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"text": "Response"}]},
    ]

    formatted = model._format_bedrock_messages(messages)

    assert len(formatted[0]["content"]) == 1
    assert "cachePoint" not in formatted[0]["content"][0]
    assert len(formatted[1]["content"]) == 1
    assert "cachePoint" not in formatted[1]["content"][0]


def test_format_bedrock_messages_does_not_mutate_original(bedrock_client):
    """Test that _format_bedrock_messages does not mutate original messages."""

    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    original_messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"text": "Hi there!"}]},
        {"role": "user", "content": [{"text": "How are you?"}]},
    ]

    messages_before = copy.deepcopy(original_messages)
    formatted = model._format_bedrock_messages(original_messages)

    assert original_messages == messages_before
    assert "cachePoint" not in original_messages[2]["content"][-1]
    assert "cachePoint" in formatted[2]["content"][-1]


def test_inject_cache_point_strips_existing_cache_points(bedrock_client):
    """Test that _inject_cache_point strips existing cache points and adds new one at correct position."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    # Messages with existing cache points in various positions
    cleaned_messages = [
        {"role": "user", "content": [{"text": "Hello"}, {"cachePoint": {"type": "default"}}]},
        {"role": "assistant", "content": [{"text": "First response"}, {"cachePoint": {"type": "default"}}]},
        {"role": "user", "content": [{"text": "Follow up"}]},
        {"role": "assistant", "content": [{"text": "Second response"}]},
    ]

    model._inject_cache_point(cleaned_messages)

    # All old cache points should be stripped
    assert len(cleaned_messages[0]["content"]) == 1  # first user: only text
    assert len(cleaned_messages[1]["content"]) == 1  # first assistant: only text
    assert len(cleaned_messages[3]["content"]) == 1  # last assistant: only text

    # New cache point should be at end of last user message
    assert len(cleaned_messages[2]["content"]) == 2
    assert "cachePoint" in cleaned_messages[2]["content"][-1]


def test_inject_cache_point_before_a_trailing_non_pdf_document(bedrock_client):
    """A cache point goes ahead of a trailing non-PDF document."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "Analyze this file"},
                {"document": {"format": "md", "name": "readme", "source": {"bytes": b"# Hello"}}},
            ],
        },
    ]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        {"text": "Analyze this file"},
        {"cachePoint": {"type": "default"}},
        {"document": {"format": "md", "name": "readme", "source": {"bytes": b"# Hello"}}},
    ]


def test_inject_cache_point_after_pdf_document(bedrock_client):
    """Test that cache point is appended at end when only PDF documents are present."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "Analyze this PDF"},
                {"document": {"format": "pdf", "name": "report", "source": {"bytes": b"%PDF-1.4"}}},
            ],
        },
    ]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        {"text": "Analyze this PDF"},
        {"document": {"format": "pdf", "name": "report", "source": {"bytes": b"%PDF-1.4"}}},
        {"cachePoint": {"type": "default"}},
    ]


def test_inject_cache_point_mixed_pdf_and_non_pdf_documents(bedrock_client):
    """A cache point goes ahead of the trailing run of non-PDF documents, after any PDF."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    cleaned_messages = [
        {
            "role": "user",
            "content": [
                {"text": "Analyze these files"},
                {"document": {"format": "pdf", "name": "report", "source": {"bytes": b"%PDF-1.4"}}},
                {"document": {"format": "csv", "name": "data", "source": {"bytes": b"a,b,c"}}},
            ],
        },
    ]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        {"text": "Analyze these files"},
        {"document": {"format": "pdf", "name": "report", "source": {"bytes": b"%PDF-1.4"}}},
        {"cachePoint": {"type": "default"}},
        {"document": {"format": "csv", "name": "data", "source": {"bytes": b"a,b,c"}}},
    ]


def test_inject_cache_point_before_a_trailing_run_of_non_pdf_documents(bedrock_client):
    """A cache point after any of them would be directly preceded by a document, which Bedrock rejects."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    first = {"document": {"format": "csv", "name": "first", "source": {"bytes": b"a,b,c"}}}
    second = {"document": {"format": "csv", "name": "second", "source": {"bytes": b"d,e,f"}}}

    cleaned_messages = [{"role": "user", "content": [{"text": "Analyze these files"}, first, second]}]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        {"text": "Analyze these files"},
        {"cachePoint": {"type": "default"}},
        first,
        second,
    ]


def test_inject_cache_point_after_text_that_follows_a_leading_non_pdf_document(bedrock_client):
    """Bedrock rejects a cache point only directly after a non-PDF document, so the end of the message is legal."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    document = {"document": {"format": "csv", "name": "data", "source": {"bytes": b"a,b,c"}}}

    cleaned_messages = [{"role": "user", "content": [document, {"text": "Analyze this file"}]}]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        document,
        {"text": "Analyze this file"},
        {"cachePoint": {"type": "default"}},
    ]


def test_inject_cache_point_after_text_that_follows_a_non_pdf_document(bedrock_client):
    """A document earlier in the message does not hold the point back from the end."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    document = {"document": {"format": "csv", "name": "data", "source": {"bytes": b"a,b,c"}}}

    cleaned_messages = [{"role": "user", "content": [{"text": "Here is a file"}, document, {"text": "Analyze it"}]}]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [
        {"text": "Here is a file"},
        document,
        {"text": "Analyze it"},
        {"cachePoint": {"type": "default"}},
    ]


def test_inject_cache_point_skipped_when_the_message_holds_only_non_pdf_documents(bedrock_client):
    """No position in the message has anything other than a non-PDF document directly ahead of it."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))
    document = {"document": {"format": "csv", "name": "data", "source": {"bytes": b"a,b,c"}}}

    cleaned_messages = [{"role": "user", "content": [document]}]

    model._inject_cache_point(cleaned_messages)

    assert cleaned_messages[0]["content"] == [document]


def test_inject_cache_point_anthropic_strategy_skips_model_check(bedrock_client):
    """Test that anthropic strategy injects cache point without model support check."""
    model = BedrockModel(
        model_id="arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6",
        cache_config=CacheConfig(strategy="anthropic"),
    )

    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"text": "Response"}]},
    ]

    formatted = model._format_bedrock_messages(messages)

    assert len(formatted[0]["content"]) == 2
    assert "cachePoint" in formatted[0]["content"][-1]
    assert formatted[0]["content"][-1]["cachePoint"]["type"] == "default"
    assert len(formatted[1]["content"]) == 1


def test_inject_cache_point_auto_strategy_resolves_to_anthropic_for_claude(bedrock_client):
    """Test that auto strategy resolves to anthropic strategy for Claude models."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(strategy="auto"))

    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
        {"role": "assistant", "content": [{"text": "Response"}]},
    ]

    formatted = model._format_bedrock_messages(messages)

    assert len(formatted[0]["content"]) == 2
    assert "cachePoint" in formatted[0]["content"][-1]
    assert len(formatted[1]["content"]) == 1


# Cache-point placement ahead of per-call trailing content. A point landing after per-call content
# writes a new entry every request and never reads one, which total token counts do not reveal, so
# only these placement assertions catch it.


def _content_keys(content: list[dict]) -> list[str]:
    return [next(iter(block)) for block in content]


def _document_block(fmt: str = "csv") -> dict:
    return {"document": {"format": fmt, "name": "d", "source": {"bytes": b"a,b"}}}


def test_dynamic_trailing_blocks_keeps_the_cache_point_ahead_of_per_call_content(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert _content_keys(formatted[0]["content"]) == ["text", "cachePoint", "text"]


def test_dynamic_trailing_blocks_covers_every_block_of_a_multi_block_tail(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "durable"}, {"text": "STATUS"}, {"text": "INJECTED"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=2)

    assert _content_keys(formatted[0]["content"]) == ["text", "cachePoint", "text", "text"]


def test_no_dynamic_trailing_blocks_appends_the_cache_point_at_the_end(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "durable ask"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=0)

    assert _content_keys(formatted[0]["content"]) == ["text", "cachePoint"]


def test_dynamic_trailing_blocks_skips_the_cache_point_when_every_block_is_per_call(bedrock_client):
    # Nothing durable ahead of the boundary, so there is no prefix worth caching.
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert _content_keys(formatted[0]["content"]) == ["text"]


def test_dynamic_trailing_blocks_steps_back_over_a_non_pdf_document(bedrock_client):
    # Bedrock rejects a point directly after a non-PDF document.
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "a"}, _document_block(), {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert _content_keys(formatted[0]["content"]) == ["text", "cachePoint", "document", "text"]


def test_dynamic_trailing_blocks_are_dropped_when_a_document_leads_the_message(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [_document_block(), {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert "cachePoint" not in _content_keys(formatted[0]["content"])


def test_dynamic_trailing_blocks_keeps_a_pdf_document_in_the_cached_prefix(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    messages = [{"role": "user", "content": [{"text": "a"}, _document_block("pdf"), {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert _content_keys(formatted[0]["content"]) == ["text", "document", "cachePoint", "text"]


def test_dynamic_trailing_blocks_carries_the_configured_ttl(bedrock_client):
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    messages = [{"role": "user", "content": [{"text": "durable"}, {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert formatted[0]["content"][1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_dynamic_trailing_blocks_emits_no_cache_point_without_cache_config(bedrock_client):
    model = BedrockModel()
    messages = [{"role": "user", "content": [{"text": "durable"}, {"text": "PER-CALL"}]}]

    formatted = model._format_bedrock_messages(messages, dynamic_trailing_blocks=1)

    assert "cachePoint" not in _content_keys(formatted[0]["content"])


def test_find_last_user_text_message_index_no_user_messages(bedrock_client):
    """Test _find_last_user_text_message_index returns None when no user text messages exist."""
    model = BedrockModel(model_id="test-model")

    messages = [
        {"role": "assistant", "content": [{"text": "hello"}]},
    ]

    assert model._find_last_user_text_message_index(messages) is None


def test_find_last_user_text_message_index_only_tool_results(bedrock_client):
    """Test _find_last_user_text_message_index returns None when user messages only have toolResult."""
    model = BedrockModel(model_id="test-model")

    messages = [
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "result"}]}}],
        },
    ]

    assert model._find_last_user_text_message_index(messages) is None


def test_find_last_user_text_message_index_returns_last_text_message(bedrock_client):
    """Test _find_last_user_text_message_index returns the index of the last user message with text."""
    model = BedrockModel(model_id="test-model")

    messages = [
        {"role": "user", "content": [{"text": "First question"}]},
        {"role": "assistant", "content": [{"text": "Response"}]},
        {"role": "user", "content": [{"text": "Second question"}]},
    ]

    assert model._find_last_user_text_message_index(messages) == 2


def test_find_last_user_text_message_index_skips_tool_result_messages(bedrock_client):
    """Test _find_last_user_text_message_index skips toolResult-only user messages."""
    model = BedrockModel(model_id="test-model")

    messages = [
        {"role": "user", "content": [{"text": "Question"}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "tool", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "Result"}]}}],
        },
    ]

    assert model._find_last_user_text_message_index(messages) == 0


def test_find_last_user_text_message_index_finds_image_message(bedrock_client):
    """Test _find_last_user_text_message_index finds user messages with image content."""
    model = BedrockModel(model_id="test-model")

    messages = [
        {"role": "user", "content": [{"image": {"format": "png", "source": {"bytes": b"fake"}}}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "vision", "input": {}}}]},
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "t1", "content": [{"text": "Result"}]}}],
        },
    ]

    assert model._find_last_user_text_message_index(messages) == 0


def test_find_last_user_text_message_index_empty_messages(bedrock_client):
    """Test _find_last_user_text_message_index returns None for empty message list."""
    model = BedrockModel(model_id="test-model")

    assert model._find_last_user_text_message_index([]) is None


def test_guardrail_latest_message_disabled_does_not_wrap(model):
    """Test that guardContent wrapping is skipped when guardrail_latest_message is not set."""
    messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
    ]

    request = model.format_request(messages)
    formatted = request["messages"][0]["content"][0]

    assert "text" in formatted
    assert "guardContent" not in formatted


@pytest.mark.asyncio
async def test_non_streaming_citations_with_missing_optional_fields(bedrock_client, model, alist):
    """Test that convert_non_streaming_to_streaming handles citations missing optional fields.

    Nova grounding returns citations with only url/domain but no title field. The conversion
    should not crash with KeyError when optional fields like title, location, or sourceContent
    are missing from the citation response.
    """
    # Simulate a non-streaming response with citations missing the 'title' field
    # This is what Nova grounding returns: url+domain in location, no title
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "citationsContent": {
                            "content": [{"text": "Top shoe brands include Nike and Adidas."}],
                            "citations": [
                                {
                                    "location": {
                                        "web": {
                                            "url": "https://example.com/shoes",
                                            "domain": "example.com",
                                        }
                                    },
                                },
                            ],
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 10, "outputTokens": 20},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    # Should have: messageStart, contentBlockDelta (text + citation), contentBlockStop, messageStop, metadata
    citation_deltas = [
        e for e in events if "contentBlockDelta" in e and "citation" in e.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(citation_deltas) == 1

    citation = citation_deltas[0]["contentBlockDelta"]["delta"]["citation"]
    # title should NOT be present since the source didn't have it
    assert "title" not in citation
    # location should be present
    assert "location" in citation
    # sourceContent should NOT be present since the source didn't have it
    assert "sourceContent" not in citation
    assert "source" not in citation


@pytest.mark.asyncio
async def test_non_streaming_citations_with_all_fields_present(bedrock_client, model, alist):
    """Test that convert_non_streaming_to_streaming correctly includes all fields when present."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "citationsContent": {
                            "content": [{"text": "Nike is a top shoe brand."}],
                            "citations": [
                                {
                                    "title": "Top Shoe Brands",
                                    "location": {
                                        "web": {
                                            "url": "https://example.com/shoes",
                                            "domain": "example.com",
                                        }
                                    },
                                    "source": "https://example.com/shoes",
                                    "sourceContent": [{"text": "Nike is a leading brand"}],
                                },
                            ],
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 10, "outputTokens": 20},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    citation_deltas = [
        e for e in events if "contentBlockDelta" in e and "citation" in e.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(citation_deltas) == 1

    citation = citation_deltas[0]["contentBlockDelta"]["delta"]["citation"]
    assert citation["title"] == "Top Shoe Brands"
    assert citation["location"] == {"web": {"url": "https://example.com/shoes", "domain": "example.com"}}
    assert citation["source"] == "https://example.com/shoes"
    assert citation["sourceContent"] == [{"text": "Nike is a leading brand"}]


@pytest.mark.asyncio
async def test_non_streaming_citations_with_only_location(bedrock_client, model, alist):
    """Test citations with only location field (no title, no sourceContent)."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "citationsContent": {
                            "citations": [
                                {
                                    "location": {
                                        "web": {
                                            "url": "https://example.com",
                                            "domain": "example.com",
                                        }
                                    },
                                },
                            ],
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 5, "outputTokens": 10},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    citation_deltas = [
        e for e in events if "contentBlockDelta" in e and "citation" in e.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(citation_deltas) == 1

    citation = citation_deltas[0]["contentBlockDelta"]["delta"]["citation"]
    assert citation["location"] == {"web": {"url": "https://example.com", "domain": "example.com"}}
    assert "title" not in citation
    assert "sourceContent" not in citation


def test_non_streaming_reasoning_content_with_reasoning_text(bedrock_client, model):
    """Test that convert_non_streaming_to_streaming handles reasoningContent with reasoningText."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "reasoningContent": {
                            "reasoningText": {
                                "text": "Let me think about this...",
                                "signature": "sig-abc123",
                            }
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 10, "outputTokens": 20},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    reasoning_deltas = [
        event
        for event in events
        if "contentBlockDelta" in event and "reasoningContent" in event.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(reasoning_deltas) == 2

    assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"] == {
        "text": "Let me think about this..."
    }
    assert reasoning_deltas[1]["contentBlockDelta"]["delta"]["reasoningContent"] == {"signature": "sig-abc123"}


def test_non_streaming_reasoning_content_without_signature(bedrock_client, model):
    """Test that convert_non_streaming_to_streaming handles reasoningContent without a signature."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "reasoningContent": {
                            "reasoningText": {
                                "text": "Let me think about this...",
                            }
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 10, "outputTokens": 20},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    reasoning_deltas = [
        event
        for event in events
        if "contentBlockDelta" in event and "reasoningContent" in event.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(reasoning_deltas) == 1
    assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"] == {
        "text": "Let me think about this..."
    }


def test_non_streaming_reasoning_content_with_empty_reasoning_text(bedrock_client, model):
    """Test that convert_non_streaming_to_streaming handles reasoningText without text or signature."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [{"reasoningContent": {"reasoningText": {}}}],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 5, "outputTokens": 10},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    reasoning_deltas = [
        event
        for event in events
        if "contentBlockDelta" in event and "reasoningContent" in event.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(reasoning_deltas) == 0


def test_non_streaming_reasoning_content_with_redacted_content(bedrock_client, model):
    """Test that convert_non_streaming_to_streaming handles reasoningContent with redactedContent."""
    non_streaming_response = {
        "output": {
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "reasoningContent": {
                            "redactedContent": b"redacted-bytes",
                        }
                    }
                ],
            }
        },
        "stopReason": "end_turn",
        "usage": {"inputTokens": 5, "outputTokens": 10},
    }

    events = list(model.convert_non_streaming_to_streaming(non_streaming_response))

    reasoning_deltas = [
        event
        for event in events
        if "contentBlockDelta" in event and "reasoningContent" in event.get("contentBlockDelta", {}).get("delta", {})
    ]
    assert len(reasoning_deltas) == 1
    assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"] == {
        "redactedContent": b"redacted-bytes"
    }


class TestCountTokens:
    """Tests for BedrockModel.count_tokens native token counting."""

    @pytest.fixture(autouse=True)
    def clean_cache(self):
        _clear_skip_count_tokens_cache()
        yield
        _clear_skip_count_tokens_cache()

    @pytest.fixture
    def model_with_client(self, bedrock_client, model_id):
        _ = bedrock_client
        return BedrockModel(model_id=model_id, use_native_token_count=True)

    @pytest.fixture
    def messages(self):
        return [{"role": "user", "content": [{"text": "hello"}]}]

    @pytest.fixture
    def tool_specs(self):
        return [
            {
                "name": "test_tool",
                "description": "A test tool",
                "inputSchema": {"json": {"type": "object", "properties": {}}},
            }
        ]

    @pytest.mark.asyncio
    async def test_native_count_tokens_success(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.return_value = {"inputTokens": 42}

        result = await model_with_client.count_tokens(messages=messages)

        assert result == 42
        bedrock_client.count_tokens.assert_called_once()
        call_kwargs = bedrock_client.count_tokens.call_args[1]
        assert "input" in call_kwargs
        assert "converse" in call_kwargs["input"]

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_system_prompt(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.return_value = {"inputTokens": 55}

        result = await model_with_client.count_tokens(messages=messages, system_prompt="Be helpful.")

        assert result == 55
        call_kwargs = bedrock_client.count_tokens.call_args[1]
        assert call_kwargs["input"]["converse"]["system"] == [{"text": "Be helpful."}]
        assert "toolConfig" not in call_kwargs["input"]["converse"]

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_tool_specs(self, model_with_client, bedrock_client, messages, tool_specs):
        bedrock_client.count_tokens.return_value = {"inputTokens": 100}

        result = await model_with_client.count_tokens(messages=messages, tool_specs=tool_specs)

        assert result == 100
        call_kwargs = bedrock_client.count_tokens.call_args[1]
        assert "toolConfig" in call_kwargs["input"]["converse"]

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_system_prompt_content(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.return_value = {"inputTokens": 60}

        result = await model_with_client.count_tokens(
            messages=messages,
            system_prompt_content=[{"text": "Be helpful."}, {"text": "Be concise."}],
        )

        assert result == 60
        call_kwargs = bedrock_client.count_tokens.call_args[1]
        assert call_kwargs["input"]["converse"]["system"] == [{"text": "Be helpful."}, {"text": "Be concise."}]

    @pytest.mark.asyncio
    async def test_native_count_tokens_strips_inference_config(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.return_value = {"inputTokens": 10}
        model_with_client.update_config(max_tokens=100)

        await model_with_client.count_tokens(messages=messages)

        call_kwargs = bedrock_client.count_tokens.call_args[1]
        converse = call_kwargs["input"]["converse"]
        assert "inferenceConfig" not in converse
        assert "additionalModelRequestFields" not in converse
        assert "guardrailConfig" not in converse

    @pytest.mark.asyncio
    async def test_fallback_on_api_error(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.side_effect = ClientError(
            {"Error": {"Code": "ValidationException", "Message": "Unsupported"}},
            "CountTokens",
        )

        result = await model_with_client.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_on_generic_exception(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.side_effect = RuntimeError("Connection failed")

        result = await model_with_client.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_on_none_input_tokens(self, model_with_client, bedrock_client, messages):
        bedrock_client.count_tokens.return_value = {}

        result = await model_with_client.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_logs_debug(self, model_with_client, bedrock_client, messages, caplog):
        bedrock_client.count_tokens.side_effect = RuntimeError("API down")

        with caplog.at_level(logging.DEBUG, logger="strands.models.bedrock"):
            await model_with_client.count_tokens(messages=messages)

        assert any("native token counting failed" in record.message for record in caplog.records)

    @pytest.mark.asyncio
    async def test_caches_model_id_when_count_tokens_unsupported(self, bedrock_client, messages):
        model = BedrockModel(model_id="unsupported-cache-test-model", use_native_token_count=True)
        bedrock_client.count_tokens.side_effect = ClientError(
            {"Error": {"Code": "ValidationException", "Message": "The provided model doesn't support counting tokens"}},
            "CountTokens",
        )

        # First call: hits API, gets error, caches
        await model.count_tokens(messages=messages)
        assert bedrock_client.count_tokens.call_count == 1

        # Second call: skips API entirely
        await model.count_tokens(messages=messages)
        assert bedrock_client.count_tokens.call_count == 1

    @pytest.mark.asyncio
    async def test_caches_model_id_when_access_denied(self, bedrock_client, messages):
        model = BedrockModel(model_id="access-denied-cache-test-model", use_native_token_count=True)
        bedrock_client.count_tokens.side_effect = ClientError(
            {
                "Error": {
                    "Code": "AccessDeniedException",
                    "Message": "User: arn:aws:sts::123456789012:assumed-role/role is not authorized"
                    " to perform: bedrock:CountTokens",
                }
            },
            "CountTokens",
        )

        # First call: hits API, gets error, caches
        await model.count_tokens(messages=messages)
        bedrock_client.count_tokens.assert_called_once()

        # Reset mock to clearly verify second call doesn't hit the API
        bedrock_client.count_tokens.reset_mock()

        # Second call: skips API entirely due to caching
        result = await model.count_tokens(messages=messages)
        bedrock_client.count_tokens.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_access_denied_logs_warning_with_full_error(
        self, model_with_client, bedrock_client, messages, caplog
    ):
        error_message = (
            "User: arn:aws:sts::123456789012:assumed-role/role is not authorized to perform: bedrock:CountTokens"
        )
        bedrock_client.count_tokens.side_effect = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": error_message}},
            "CountTokens",
        )

        with caplog.at_level(logging.WARNING, logger="strands.models.bedrock"):
            await model_with_client.count_tokens(messages=messages)

        warning_records = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warning_records) == 1
        assert "bedrock:CountTokens permission denied" in warning_records[0].message
        assert error_message in warning_records[0].message

    @pytest.mark.asyncio
    async def test_does_not_cache_model_id_for_other_errors(self, bedrock_client, messages):
        model = BedrockModel(model_id="transient-error-test-model", use_native_token_count=True)
        bedrock_client.count_tokens.side_effect = RuntimeError("Transient network error")

        await model.count_tokens(messages=messages)
        assert bedrock_client.count_tokens.call_count == 1

        # Second call should still attempt the API
        await model.count_tokens(messages=messages)
        assert bedrock_client.count_tokens.call_count == 2

    @pytest.mark.asyncio
    async def test_skip_native_api_when_use_native_token_count_false(self, bedrock_client, model_id, messages):
        _ = bedrock_client
        model = BedrockModel(model_id=model_id, use_native_token_count=False)

        result = await model.count_tokens(messages=messages)

        bedrock_client.count_tokens.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_skip_native_api_by_default(self, bedrock_client, model_id, messages):
        _ = bedrock_client
        model = BedrockModel(model_id=model_id)

        result = await model.count_tokens(messages=messages)

        bedrock_client.count_tokens.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0


def test_inject_cache_point_with_ttl(bedrock_client):
    """Test that _inject_cache_point includes TTL when cache_config has ttl set."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="5m"),
    )

    cleaned_messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
    ]

    model._inject_cache_point(cleaned_messages)

    cache_point = cleaned_messages[0]["content"][-1]["cachePoint"]
    assert cache_point["type"] == "default"
    assert cache_point["ttl"] == "5m"


def test_inject_cache_point_without_ttl(bedrock_client):
    """Test that _inject_cache_point omits TTL when cache_config has no ttl."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
    )

    cleaned_messages = [
        {"role": "user", "content": [{"text": "Hello"}]},
    ]

    model._inject_cache_point(cleaned_messages)

    cache_point = cleaned_messages[0]["content"][-1]["cachePoint"]
    assert cache_point["type"] == "default"
    assert "ttl" not in cache_point


def test_format_request_cache_tools_config_with_ttl(model, messages, model_id, tool_spec, cache_type):
    """Test that CacheToolsConfig propagates type and ttl into toolConfig cachePoint."""
    model.update_config(cache_tools=CacheToolsConfig(type=cache_type, ttl="5m"))

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    exp_cache_point = {"cachePoint": {"type": cache_type, "ttl": "5m"}}
    assert tru_request["toolConfig"]["tools"][-1] == exp_cache_point


def test_format_request_cache_tools_config_without_ttl(model, messages, model_id, tool_spec, cache_type):
    """Test that CacheToolsConfig without ttl produces a cachePoint with only type."""
    model.update_config(cache_tools=CacheToolsConfig(type=cache_type))

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    exp_cache_point = {"cachePoint": {"type": cache_type}}
    assert tru_request["toolConfig"]["tools"][-1] == exp_cache_point


def test_format_request_cache_tools_string_backward_compat(model, messages, model_id, tool_spec, cache_type):
    """Test that passing cache_tools as a string still produces a cachePoint with only type."""
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model.update_config(cache_tools=cache_type)

        tru_request = model.format_request(messages, tool_specs=[tool_spec])

    exp_cache_point = {"cachePoint": {"type": cache_type}}
    assert tru_request["toolConfig"]["tools"][-1] == exp_cache_point


def test_format_request_cache_tools_emits_deprecation_warning(model, messages, tool_spec):
    """cache_tools is deprecated in favor of CacheConfig(tools_ttl=...); setting it warns."""
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated. Use CacheConfig"):
        model.update_config(cache_tools="default")


def test_format_request_tools_ttl_true_derives_from_shared_ttl(bedrock_client, messages, tool_spec):
    """tools_ttl=True mirrors system_prompt_ttl: it derives the tools section duration from cache_config.ttl."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=True),
    )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_tools_ttl_string_sets_the_section_duration(bedrock_client, messages, tool_spec):
    """A tools_ttl string sets the tools section's own duration rather than deriving from the shared ttl."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl="5m"),
    )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_drops_the_tools_cache_point_over_the_limit(bedrock_client, messages, tool_spec):
    """Three caller-placed system points plus the tools and message points make five; Bedrock accepts four."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(tools_ttl=True))
    point = {"cachePoint": {"type": "default"}}
    system_blocks = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

    with pytest.warns(UserWarning, match=r"count=<1>, limit=<4> \| dropped the earliest cache points over the limit"):
        request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert [tool for tool in request["toolConfig"]["tools"] if "cachePoint" in tool] == []
    assert request["system"] == system_blocks
    assert sum("cachePoint" in block for message in request["messages"] for block in message["content"]) == 1
    assert system_blocks == [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]


def test_format_request_keeps_the_1h_tools_cache_point_over_the_limit(bedrock_client, messages, tool_spec):
    """The 1h tools point comes first, but dropping it would lose the 1h TTL, so the first system point goes."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(tools_ttl="1h"))
    point = {"cachePoint": {"type": "default"}}
    system_blocks = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

    request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert request["system"] == [{"text": "a"}, {"text": "b"}, point, {"text": "c"}, point]
    assert sum("cachePoint" in block for message in request["messages"] for block in message["content"]) == 1


def test_format_request_drops_message_cache_points_over_the_limit_without_tools_or_system(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")
    point = {"cachePoint": {"type": "default"}}
    messages = [{"role": "user", "content": [{"text": str(index)}, point]} for index in range(5)]

    request = model.format_request(messages)

    assert request["system"] == []
    assert [message["content"] for message in request["messages"]] == [
        [{"text": "0"}],
        *([{"text": str(index)}, point] for index in range(1, 5)),
    ]


def test_format_request_keeps_four_cache_points(bedrock_client, messages, tool_spec, captured_warnings):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(tools_ttl=True))
    point = {"cachePoint": {"type": "default"}}

    request = model.format_request(
        messages, tool_specs=[tool_spec], system_prompt_content=[{"text": "a"}, point, {"text": "b"}, point]
    )

    assert request["toolConfig"]["tools"][-1] == point
    assert not any("over the limit" in str(warning.message) for warning in captured_warnings)


def test_format_request_messages_ttl_raises_the_system_point_without_tools(bedrock_client, messages):
    """A longer messages_ttl lifts the inherited system TTL, so the system point does not sit at 5m ahead of 1h."""
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(messages_ttl="1h"))

    request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert request["system"] == [{"text": "static"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
    assert {"cachePoint": {"type": "default", "ttl": "1h"}} in request["messages"][-1]["content"]


def test_format_request_messages_ttl_raises_the_deprecated_cache_tools_point(bedrock_client, messages, tool_spec):
    """A cache_tools carrying no TTL of its own is lifted to a longer messages_ttl too."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(messages_ttl="1h"),
        cache_tools="default",
    )

    request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=[{"text": "static"}])

    assert request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert request["system"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_raises_an_unset_tools_ttl_to_the_system_prompt_ttl_without_a_warning(
    bedrock_client, messages, tool_spec
):
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(system_prompt_ttl="1h")
    )

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=[{"text": "static"}])

    assert request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_drops_the_default_tools_point_with_a_debug_log_when_caller_points_fill_the_limit(
    bedrock_client, messages, tool_spec, caplog
):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig())
    point = {"cachePoint": {"type": "default"}}
    system = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

    with warnings.catch_warnings(), caplog.at_level(logging.DEBUG, logger="strands.models._cache_points"):
        warnings.simplefilter("error")
        request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system)

    assert "dropped the default tools cache point over the limit" in caplog.text

    assert request["toolConfig"]["tools"] == [{"toolSpec": tool_spec}]
    assert request["system"] == system
    assert request["messages"][-1]["content"][-1] == point


def test_format_request_warns_when_dropping_a_tools_point_the_caller_asked_for(bedrock_client, messages, tool_spec):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_config=CacheConfig(tools_ttl=True))
    point = {"cachePoint": {"type": "default"}}
    system = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

    with pytest.warns(UserWarning, match=re.escape("count=<1>, limit=<4> | dropped the earliest cache points")):
        request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system)

    assert request["toolConfig"]["tools"] == [{"toolSpec": tool_spec}]


def test_format_request_tools_ttl_string_lowers_the_system_point(bedrock_client, messages, tool_spec):
    """A shorter tools_ttl lowers the inherited ttl of the auto system cache point to match."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl="5m"),
    )

    request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=[{"text": "static"}])

    assert request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "5m"}}
    assert {"cachePoint": {"type": "default", "ttl": "5m"}} in request["system"]


def test_format_request_tools_ttl_true_without_shared_ttl_stays_untimed(bedrock_client, messages, tool_spec):
    """With nothing to derive from, tools_ttl=True still caches the tools but at the provider default."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", tools_ttl=True),
    )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default"}}


def test_format_request_tools_ttl_false_disables_the_tools_cache_point(bedrock_client, messages, tool_spec):
    """tools_ttl=False disables tool caching even when the shared ttl is set."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=False),
    )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert not any("cachePoint" in tool for tool in tru_request["toolConfig"]["tools"])


def test_format_request_caches_the_tools_when_tools_ttl_is_unset(bedrock_client, messages, tool_spec):
    _ = bedrock_client
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h"),
    )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert tru_request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_tools_ttl_is_off_for_a_model_without_caching(bedrock_client, messages, tool_spec):
    """tools_ttl only reaches the wire under an active anthropic strategy, matching the tools point rule."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="meta.llama4-maverick-17b-instruct-v1:0",
        cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=True),
    )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert not any("cachePoint" in tool for tool in tru_request["toolConfig"]["tools"])


def test_format_request_tools_ttl_takes_precedence_over_deprecated_cache_tools(bedrock_client, messages, tool_spec):
    """An explicitly set tools_ttl wins over the deprecated cache_tools when both are set."""
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(
            model_id="global.anthropic.claude-sonnet-4-6",
            cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl="5m"),
            cache_tools=CacheToolsConfig(ttl="1h"),
        )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_tools_ttl_false_overrides_deprecated_cache_tools(bedrock_client, messages, tool_spec):
    """tools_ttl=False disables tool caching even when the deprecated cache_tools is set."""
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(
            model_id="global.anthropic.claude-sonnet-4-6",
            cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=False),
            cache_tools=CacheToolsConfig(ttl="1h"),
        )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert not any("cachePoint" in tool for tool in tru_request["toolConfig"]["tools"])


def test_format_request_auto_skips_tools_cache_point_for_a_model_without_caching(bedrock_client, messages, tool_spec):
    """cache_tools follows the resolved strategy: auto on a non-Anthropic model emits no tools cache point.

    Regression guard for https://github.com/strands-agents/harness-sdk/issues/4168.
    """
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(
            model_id="meta.llama4-maverick-17b-instruct-v1:0",
            cache_config=CacheConfig(strategy="auto"),
            cache_tools=CacheToolsConfig(ttl="1h"),
        )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert not any("cachePoint" in tool for tool in tru_request["toolConfig"]["tools"])


def test_format_request_auto_keeps_tools_cache_point_for_a_claude_model(bedrock_client, messages, tool_spec):
    """cache_config resolving to anthropic leaves the deprecated cache_tools point in place."""
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(
            model_id="global.anthropic.claude-sonnet-4-6",
            cache_config=CacheConfig(strategy="auto"),
            cache_tools=CacheToolsConfig(ttl="1h"),
        )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_auto_cache_tools_inherits_shared_ttl_for_a_claude_model(bedrock_client, messages, tool_spec):
    """A cache_tools point with no ttl of its own still inherits cache_config.ttl under an active strategy."""
    _ = bedrock_client
    with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
        model = BedrockModel(
            model_id="global.anthropic.claude-sonnet-4-6",
            cache_config=CacheConfig(strategy="auto", ttl="1h"),
            cache_tools=CacheToolsConfig(),
        )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_applies_the_configured_ttl_to_a_system_cache_point(bedrock_client, messages):
    """Bedrock rejects a TTL that exceeds an earlier checkpoint's, so a configured ttl that reached the
    message cache point but not the system point ahead of it would emit an invalid request.
    """
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    system_blocks = [{"text": "durable system prompt"}, {"cachePoint": {"type": "default"}}]

    tru_system = model.format_request(messages, system_prompt_content=system_blocks)["system"]

    exp_system = [{"text": "durable system prompt"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
    assert tru_system == exp_system


def test_format_request_falls_through_an_empty_system_cache_point_ttl_to_the_configured_one(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default", "ttl": ""}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    exp_point = {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert tru_point == exp_point


def test_format_request_leaves_a_system_cache_point_ttl_the_caller_wrote(bedrock_client, messages):
    """Two conflicting TTLs are the caller's to reconcile; only an absent one is filled in."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default", "ttl": "5m"}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    exp_point = {"cachePoint": {"type": "default", "ttl": "5m"}}
    assert tru_point == exp_point


def test_format_request_leaves_a_system_cache_point_alone_when_no_ttl_is_configured(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"))
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    exp_point = {"cachePoint": {"type": "default"}}
    assert tru_point == exp_point


def test_format_request_leaves_a_system_cache_point_alone_for_a_model_without_caching(bedrock_client, messages):
    """A config that never reaches the wire must not reach the system point either."""
    _ = bedrock_client
    model = BedrockModel(model_id="meta.llama3-70b-instruct-v1:0", cache_config=CacheConfig(ttl="1h"))
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    exp_point = {"cachePoint": {"type": "default"}}
    assert tru_point == exp_point


def test_format_request_does_not_mutate_the_system_blocks_the_caller_owns(bedrock_client, messages):
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    cache_point = {"type": "default"}
    system_blocks = [{"text": "s"}, {"cachePoint": cache_point}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert cache_point == {"type": "default"}


def test_format_request_fills_a_system_cache_point_with_the_ttl_lowered_to_a_shorter_tools_ttl(
    bedrock_client, messages, tool_spec
):
    """Bedrock rejects a TTL longer than an earlier checkpoint's, so the inherited ttl drops to the tools one."""
    _ = bedrock_client
    model = BedrockModel(
        cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl="5m")
    )
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert tru_request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "5m"}}
    assert tru_request["system"][1] == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_fills_the_configured_ttl_into_an_untimed_tools_cache_point(bedrock_client, messages, tool_spec):
    """The tools point is first in Bedrock's order, so an untimed one takes the provider default that a
    configured ttl on a later checkpoint would exceed. Filling it in keeps every checkpoint in step.
    """
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools="default")
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert tru_request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}
    assert tru_request["system"][1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_fills_the_configured_ttl_into_an_untimed_cache_tools_config(
    bedrock_client, messages, tool_spec
):
    """A CacheToolsConfig without a TTL is untimed just like the bare string, so it inherits the same fill-in."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig())

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_fills_an_empty_cache_tools_ttl_rather_than_shipping_it(bedrock_client, messages, tool_spec):
    """A falsy TTL is not a TTL, so an empty one is filled in rather than sent as "", which Bedrock rejects."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl=""))

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_leaves_a_tools_cache_point_ttl_the_caller_wrote(bedrock_client, messages, tool_spec):
    """A TTL the caller wrote on cache_tools is theirs; only an absent one is filled in."""
    _ = bedrock_client
    model = BedrockModel(
        cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl="5m")
    )

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_leaves_a_tools_cache_point_alone_for_a_model_without_caching(
    bedrock_client, messages, tool_spec
):
    """A config that never reaches the wire must not reach the tools point either."""
    _ = bedrock_client
    model = BedrockModel(
        model_id="meta.llama3-70b-instruct-v1:0", cache_config=CacheConfig(ttl="1h"), cache_tools="default"
    )

    tru_request = model.format_request(messages, tool_specs=[tool_spec])

    assert not any("cachePoint" in tool for tool in tru_request["toolConfig"]["tools"])


def test_format_request_leaves_a_tools_cache_point_alone_for_an_empty_configured_ttl(
    bedrock_client, messages, tool_spec
):
    """An empty configured ttl is unconfigured, so it does not fill the tools point in."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl=""), cache_tools="default")

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default"}}


def test_format_request_leaves_a_tools_cache_point_alone_when_no_ttl_is_configured(bedrock_client, messages, tool_spec):
    """Without a configured ttl there is nothing to inherit, so a bare cache_tools stays untimed."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic"), cache_tools="default")

    tru_point = model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][-1]

    assert tru_point == {"cachePoint": {"type": "default"}}


def test_format_request_applies_the_configured_ttl_behind_a_matching_tools_ttl(bedrock_client, messages, tool_spec):
    _ = bedrock_client
    model = BedrockModel(
        cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl="1h")
    )
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert tru_request["system"][1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_keeps_the_ttl_within_a_shorter_tools_ttl_without_tools(bedrock_client, messages):
    """The order is settled from the config, so a section's TTL does not change with the tools of one call."""
    _ = bedrock_client
    model = BedrockModel(
        cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl="5m")
    )
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    assert tru_point == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_drops_an_empty_system_cache_point_ttl_when_none_is_configured(bedrock_client, messages):
    """A falsy TTL is not a TTL: Bedrock validates ttl against an enum and rejects "".

    The fill-in does not apply here, so normalizing is the only thing standing between a caller's empty
    TTL and a rejected request.
    """
    _ = bedrock_client
    model = BedrockModel()
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default", "ttl": ""}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    assert tru_point == {"cachePoint": {"type": "default"}}


def test_format_request_fills_an_empty_system_cache_point_ttl_with_a_shorter_tools_ttl(
    bedrock_client, messages, tool_spec
):
    """A caller's empty TTL is filled with the system section's TTL, lowered to the shorter tools one."""
    _ = bedrock_client
    model = BedrockModel(
        cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools=CacheToolsConfig(ttl="5m")
    )
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default", "ttl": ""}}]

    tru_request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=system_blocks)

    assert tru_request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "5m"}}
    assert tru_request["system"][1] == {"cachePoint": {"type": "default", "ttl": "5m"}}


def test_format_request_drops_a_null_system_cache_point_ttl(bedrock_client, messages):
    """botocore rejects a null ttl before the request is even sent, so it is dropped like an empty one."""
    _ = bedrock_client
    model = BedrockModel()
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default", "ttl": None}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    assert tru_point == {"cachePoint": {"type": "default"}}


def test_format_request_does_not_mutate_a_system_cache_point_it_normalizes(bedrock_client, messages):
    """The caller owns the block, so dropping their empty TTL must not reach back into their own dict."""
    _ = bedrock_client
    model = BedrockModel()
    cache_point = {"type": "default", "ttl": ""}
    system_blocks = [{"text": "s"}, {"cachePoint": cache_point}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    assert tru_point == {"cachePoint": {"type": "default"}}
    assert cache_point == {"type": "default", "ttl": ""}


def test_format_request_passes_an_empty_system_cache_point_through(bedrock_client, messages):
    """An off-type cache point is the provider's to reject, not something to raise on while formatting."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    system_blocks = [{"text": "s"}, {"cachePoint": None}]

    tru_system = model.format_request(messages, system_prompt_content=system_blocks)["system"]

    assert tru_system == [{"text": "s"}, {"cachePoint": None}]


def test_format_request_applies_the_configured_ttl_to_every_system_cache_point(bedrock_client, messages):
    """Every checkpoint has to move together; a TTL on only the first would leave the rest behind it."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl="1h"))
    system_blocks = [
        {"text": "a"},
        {"cachePoint": {"type": "default"}},
        {"text": "b"},
        {"cachePoint": {"type": "default"}},
    ]

    tru_system = model.format_request(messages, system_prompt_content=system_blocks)["system"]

    exp_system = [
        {"text": "a"},
        {"cachePoint": {"type": "default", "ttl": "1h"}},
        {"text": "b"},
        {"cachePoint": {"type": "default", "ttl": "1h"}},
    ]
    assert tru_system == exp_system


def test_format_request_treats_an_empty_configured_ttl_as_unconfigured(bedrock_client, messages):
    """An empty TTL is not a TTL, so it must not reach the wire for the Bedrock enum to reject."""
    _ = bedrock_client
    model = BedrockModel(cache_config=CacheConfig(strategy="anthropic", ttl=""))
    system_blocks = [{"text": "s"}, {"cachePoint": {"type": "default"}}]

    tru_point = model.format_request(messages, system_prompt_content=system_blocks)["system"][1]

    exp_point = {"cachePoint": {"type": "default"}}
    assert tru_point == exp_point


def test_format_request_auto_appends_system_cache_point(bedrock_client, messages):
    """Auto mode appends a cachePoint after the system prompt for a Claude model.

    Regression guard for https://github.com/strands-agents/harness-sdk/issues/3144.
    """
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "you are helpful"}])

    assert tru_request["system"] == [
        {"text": "you are helpful"},
        {"cachePoint": {"type": "default"}},
    ]


def test_format_request_auto_system_cache_point_honors_ttl(bedrock_client, messages):
    """Auto mode carries cache_config.ttl into the appended system cache point."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h"),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_format_request_auto_skips_system_cache_point_when_empty(bedrock_client, messages):
    """Auto mode does not inject a system cache point when the system prompt is empty."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
    )

    tru_request = model.format_request(messages)

    assert tru_request["system"] == []


def test_format_request_auto_skips_system_cache_point_for_non_claude(bedrock_client, messages):
    """Auto mode does not inject a system cache point when the model has no auto strategy."""
    model = BedrockModel(
        model_id="meta.llama4-maverick-17b-instruct-v1:0",
        cache_config=CacheConfig(strategy="auto"),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"] == [{"text": "static"}]


def test_format_request_auto_preserves_caller_placed_system_cache_point(bedrock_client, messages):
    """Auto mode does not double-append when the caller already placed a trailing cachePoint."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
    )

    system_blocks = [{"text": "static"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
    tru_request = model.format_request(messages, system_prompt_content=system_blocks)

    assert tru_request["system"] == [
        {"text": "static"},
        {"cachePoint": {"type": "default", "ttl": "1h"}},
    ]


def test_format_request_no_cache_config_leaves_system_untouched(bedrock_client, messages):
    """With no cache_config, the system prompt is passed through unchanged."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"] == [{"text": "static"}]


def test_format_request_anthropic_strategy_appends_system_cache_point(bedrock_client, messages):
    """Explicit anthropic strategy also appends a system cache point, mirroring auto."""
    model = BedrockModel(
        model_id="arn:aws:bedrock:us-east-1:123:application-inference-profile/abc",
        cache_config=CacheConfig(strategy="anthropic"),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"][-1] == {"cachePoint": {"type": "default"}}


def test_format_request_auto_does_not_inject_system_cache_point_when_opted_out(bedrock_client, messages):
    """system_prompt_ttl=False disables only the auto-injected system point."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", system_prompt_ttl=False),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"] == [{"text": "static"}]


def test_format_request_auto_honors_a_caller_placed_system_cache_point_anywhere(bedrock_client, messages):
    """A caller point anywhere in the system prefix is honored; no second point is appended."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
    )

    system_blocks = [{"text": "static"}, {"cachePoint": {"type": "default"}}, {"text": "trailing"}]
    tru_request = model.format_request(messages, system_prompt_content=system_blocks)

    assert tru_request["system"] == [
        {"text": "static"},
        {"cachePoint": {"type": "default"}},
        {"text": "trailing"},
    ]


def test_format_request_auto_leaves_a_single_point_for_the_deprecated_cache_prompt(bedrock_client, messages):
    """The deprecated cache_prompt appends a point, so honor-anywhere must not add a second one."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto"),
        cache_prompt="default",
    )

    with pytest.warns(UserWarning, match="cache_prompt is deprecated"):
        tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"] == [{"text": "static"}, {"cachePoint": {"type": "default"}}]


def test_format_request_auto_lowers_the_system_cache_point_to_a_shorter_tools_ttl(bedrock_client, messages, tool_spec):
    """The auto-injected system point must not land a longer TTL behind a shorter tools checkpoint."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", ttl="1h"),
        cache_tools=CacheToolsConfig(ttl="5m"),
    )

    tru_request = model.format_request(messages, tool_specs=[tool_spec], system_prompt_content=[{"text": "static"}])

    assert tru_request["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default", "ttl": "5m"}}
    assert tru_request["system"] == [{"text": "static"}, {"cachePoint": {"type": "default", "ttl": "5m"}}]


def test_format_request_auto_system_prompt_ttl_string_sets_the_section_duration(bedrock_client, messages):
    """A system_prompt_ttl string sets the system section's own duration rather than deriving from the shared ttl."""
    model = BedrockModel(
        model_id="global.anthropic.claude-sonnet-4-6",
        cache_config=CacheConfig(strategy="auto", system_prompt_ttl="1h"),
    )

    tru_request = model.format_request(messages, system_prompt_content=[{"text": "static"}])

    assert tru_request["system"][-1] == {"cachePoint": {"type": "default", "ttl": "1h"}}


def test_init_rejects_a_system_prompt_ttl_longer_than_the_cache_tools_ttl(bedrock_client):
    """CacheConfig cannot see the model-level cache_tools, so the model checks the order when it is configured."""
    _ = bedrock_client
    with pytest.raises(ValueError, match="cache_tools=<5m> is shorter than cache_config.system_prompt_ttl=<1h>"):
        BedrockModel(
            model_id="global.anthropic.claude-sonnet-4-6",
            cache_config=CacheConfig(strategy="auto", ttl="5m", system_prompt_ttl="1h"),
            cache_tools=CacheToolsConfig(ttl="5m"),
        )


def test_update_config_rejects_a_cache_config_out_of_order_with_cache_tools_and_keeps_the_config(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_tools=CacheToolsConfig(ttl="5m"))

    with pytest.raises(ValueError, match="cache_tools=<5m> is shorter than cache_config.messages_ttl=<1h>"):
        model.update_config(cache_config=CacheConfig(messages_ttl="1h"))

    assert "cache_config" not in model.get_config()


def test_section_ttls_are_the_provider_default_without_a_cache_config(bedrock_client):
    _ = bedrock_client
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6", cache_tools="default")

    assert model._section_ttls() == (None, None, None)


def test_nova_model_converts_json_to_text_in_tool_result(bedrock_client):
    """Nova models should convert JSON content blocks to text in tool results."""
    model = BedrockModel(model_id="us.amazon.nova-pro-v1:0")
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"json": {"key": "value", "number": 42}}],
                        "toolUseId": "tool123",
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]

    assert len(tool_result["content"]) == 1
    assert "text" in tool_result["content"][0]
    assert "json" not in tool_result["content"][0]
    assert tool_result["content"][0]["text"] == '{"key": "value", "number": 42}'


def test_nova_model_converts_mixed_json_and_text_in_tool_result(bedrock_client):
    """Nova models should convert JSON blocks while preserving text blocks."""
    model = BedrockModel(model_id="amazon.nova-lite-v1:0")
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [
                            {"text": "Some text output"},
                            {"json": {"status": "ok"}},
                        ],
                        "toolUseId": "tool456",
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]

    assert len(tool_result["content"]) == 2
    assert tool_result["content"][0] == {"text": "Some text output"}
    assert tool_result["content"][1] == {"text": '{"status": "ok"}'}


def test_claude_model_preserves_json_in_tool_result(bedrock_client):
    """Claude models should preserve JSON content blocks as-is."""
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"json": {"key": "value"}}],
                        "toolUseId": "tool789",
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]

    assert len(tool_result["content"]) == 1
    assert "json" in tool_result["content"][0]
    assert tool_result["content"][0]["json"] == {"key": "value"}


@pytest.mark.parametrize(
    ("json_value", "expected"),
    [
        ([{"id": 1}, {"id": 2}], {"$value": [{"id": 1}, {"id": 2}]}),
        ([], {"$value": []}),
        ([{"id": 1, " ": "x"}], {"$value": [{"id": 1}]}),
        (5, {"$value": 5}),
        (3.14, {"$value": 3.14}),
        ("x", {"$value": "x"}),
        (None, {"$value": None}),
        (True, {"$value": True}),
        ({"key": "value"}, {"key": "value"}),
    ],
)
def test_bedrock_wraps_non_object_json_in_tool_result(bedrock_client, json_value, expected):
    """Only object-shaped json blocks pass through; everything else is wrapped.

    Bedrock's ToolResultContentBlock.json is a botocore Document structure and
    must be an object, so scalars are wrapped in {"$value": ...} just like
    lists, while dicts go through unchanged.

    Guards against https://github.com/strands-agents/harness-sdk/issues/4923.
    """
    model = BedrockModel(model_id="global.anthropic.claude-sonnet-4-6")
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"json": json_value}],
                        "toolUseId": "tool_scalar",
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    tru_tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]
    exp_tool_result = {"toolUseId": "tool_scalar", "content": [{"json": expected}]}
    assert tru_tool_result == exp_tool_result


def test_nova_model_handles_nested_json_in_tool_result(bedrock_client):
    """Nova models should handle deeply nested JSON structures."""
    model = BedrockModel(model_id="us.amazon.nova-pro-v1:0")
    nested_json = {
        "results": [
            {"id": 1, "data": {"nested": True}},
            {"id": 2, "data": {"nested": False}},
        ],
        "metadata": {"total": 2},
    }
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "content": [{"json": nested_json}],
                        "toolUseId": "tool_nested",
                    }
                }
            ],
        }
    ]

    formatted_request = model.format_request(messages)
    tool_result = formatted_request["messages"][0]["content"][0]["toolResult"]

    assert "text" in tool_result["content"][0]
    import json

    parsed = json.loads(tool_result["content"][0]["text"])
    assert parsed == nested_json


def test_should_convert_json_to_text_nova_variants(bedrock_client):
    """All Nova model ID variants should trigger JSON-to-text conversion."""
    nova_ids = [
        "amazon.nova-pro-v1:0",
        "us.amazon.nova-pro-v1:0",
        "amazon.nova-lite-v1:0",
        "amazon.nova-micro-v1:0",
    ]
    for model_id in nova_ids:
        model = BedrockModel(model_id=model_id)
        assert model._should_convert_json_to_text(), f"{model_id} should convert JSON to text"

    non_nova_ids = [
        "global.anthropic.claude-sonnet-4-6",
        "amazon.titan-text-v1",
        "us.meta.llama3-1-70b-instruct-v1:0",
    ]
    for model_id in non_nova_ids:
        model = BedrockModel(model_id=model_id)
        assert not model._should_convert_json_to_text(), f"{model_id} should NOT convert JSON to text"


class _FakeEventStream:
    """Stand-in for botocore's ``EventStream``: iterable, closable, one chunk per gate release."""

    def __init__(self, chunks, gate=None, on_chunk=None):
        self.chunks = list(chunks)
        self.gate = gate
        self.on_chunk = on_chunk
        self.emitted = []
        self.closed = False

    def __iter__(self):
        for chunk in self.chunks:
            if self.gate is not None:
                self.gate.wait()
                self.gate.clear()

            self.emitted.append(chunk)
            if self.on_chunk is not None:
                self.on_chunk(chunk)

            yield chunk

    def close(self):
        self.closed = True


async def _wait_until(predicate, timeout=5.0):
    deadline = time.time() + timeout
    while not predicate():
        assert time.time() < deadline, "condition was not met before the timeout"
        await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_stream_cancel_signal_closes_event_stream(bedrock_client, model, messages):
    """A cancellation signal closes the Bedrock event stream instead of reading it to the end."""
    gate = threading.Event()
    event_stream = _FakeEventStream([{"chunk": index} for index in range(5)], gate=gate)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}
    cancel_signal = threading.Event()

    chunks = []
    gate.set()
    async for chunk in model.stream(messages, cancel_signal=cancel_signal):
        chunks.append(chunk)
        cancel_signal.set()
        gate.set()

    await _wait_until(lambda: event_stream.closed)

    assert chunks == [{"chunk": 0}]
    # The chunk read at the cancellation boundary is dropped; the rest is never read.
    assert event_stream.emitted == [{"chunk": 0}, {"chunk": 1}]


@pytest.mark.asyncio
async def test_stream_cancel_signal_stops_in_flight_producer(bedrock_client, model, messages, alist):
    """Cancelling mid-transfer stops the producer rather than draining the response."""
    cancel_signal = threading.Event()
    event_stream = _FakeEventStream(
        [{"chunk": index} for index in range(100)],
        on_chunk=lambda chunk: cancel_signal.set() if chunk == {"chunk": 5} else None,
    )
    bedrock_client.converse_stream.return_value = {"stream": event_stream}

    chunks = await alist(model.stream(messages, cancel_signal=cancel_signal))

    assert event_stream.closed
    assert event_stream.emitted == [{"chunk": index} for index in range(6)]
    # The caller stops at or before the last chunk the producer forwarded.
    assert len(chunks) <= 5
    assert chunks == [{"chunk": index} for index in range(len(chunks))]


@pytest.mark.asyncio
async def test_stream_cancel_signal_returns_promptly_when_producer_stalls(bedrock_client, model, messages):
    """A stalled producer does not hold up the caller: the stream ends without waiting for it."""
    gate = threading.Event()
    event_stream = _FakeEventStream([{"chunk": 0}, {"chunk": 1}], gate=gate)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}
    cancel_signal = threading.Event()

    chunks = []

    async def consume():
        async for chunk in model.stream(messages, cancel_signal=cancel_signal):
            chunks.append(chunk)
            cancel_signal.set()

    gate.set()
    await asyncio.wait_for(consume(), timeout=10)

    assert chunks == [{"chunk": 0}]
    # The worker thread is still blocked in the transport, so the caller returned without it.
    assert not event_stream.closed

    gate.set()
    await _wait_until(lambda: event_stream.closed)


async def _release_until_stopped(gate, event_stream):
    while not event_stream.closed and len(event_stream.emitted) < len(event_stream.chunks):
        gate.set()
        await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_stream_cancel_signal_closes_event_stream_after_caller_clears_it(bedrock_client, model, messages):
    """The worker still closes the stream when the caller clears cancel_signal before the next chunk.

    The agent clears its signal as soon as the cancelled invocation returns. Regression test for #6724.
    """
    gate = threading.Event()
    event_stream = _FakeEventStream([{"chunk": index} for index in range(5)], gate=gate)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}
    cancel_signal = threading.Event()

    tru_chunks = []
    gate.set()
    async for chunk in model.stream(messages, cancel_signal=cancel_signal):
        tru_chunks.append(chunk)
        cancel_signal.set()
    cancel_signal.clear()

    await _release_until_stopped(gate, event_stream)

    exp_chunks = [{"chunk": 0}]
    assert tru_chunks == exp_chunks
    assert event_stream.closed
    tru_emitted = event_stream.emitted
    exp_emitted = [{"chunk": 0}, {"chunk": 1}]
    assert tru_emitted == exp_emitted


@pytest.mark.asyncio
async def test_stream_closes_event_stream_when_caller_stops_consuming(bedrock_client, model, messages):
    """Closing the stream generator early stops the worker instead of reading the response to the end.

    Regression test for #6724.
    """
    gate = threading.Event()
    event_stream = _FakeEventStream([{"chunk": index} for index in range(5)], gate=gate)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}

    gate.set()
    stream = model.stream(messages)
    tru_first = await anext(stream)
    exp_first = {"chunk": 0}
    assert tru_first == exp_first
    await stream.aclose()

    await _release_until_stopped(gate, event_stream)

    assert event_stream.closed
    tru_emitted = event_stream.emitted
    exp_emitted = [{"chunk": 0}, {"chunk": 1}]
    assert tru_emitted == exp_emitted


@pytest.mark.asyncio
async def test_stream_closes_event_stream_when_consumer_task_is_cancelled(bedrock_client, model, messages):
    """Cancelling the task consuming the stream stops the worker instead of reading the response to the end.

    Regression test for #6724.
    """
    gate = threading.Event()
    event_stream = _FakeEventStream([{"chunk": index} for index in range(5)], gate=gate)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}
    received = asyncio.Event()

    async def consume():
        async for _ in model.stream(messages):
            received.set()

    gate.set()
    consumer = asyncio.create_task(consume())
    await received.wait()
    consumer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await consumer

    await _release_until_stopped(gate, event_stream)

    assert event_stream.closed
    tru_emitted = event_stream.emitted
    exp_emitted = [{"chunk": 0}, {"chunk": 1}]
    assert tru_emitted == exp_emitted


@pytest.mark.asyncio
async def test_next_stream_event_consumer_cancellation_cancels_queue_get():
    """Cancelling the consumer mid-race also cancels the internal ``queue.get()`` task."""
    queue = asyncio.Queue()
    cancel_poll = asyncio.get_running_loop().create_future()

    consumer = asyncio.create_task(_next_stream_event(queue, cancel_poll))
    await asyncio.sleep(0.01)  # let the consumer block in asyncio.wait
    getter = next((task for task in asyncio.all_tasks() if task.get_coro().__qualname__ == "Queue.get"), None)
    assert getter is not None, "consumer did not create a queue.get() task"

    consumer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await consumer

    await asyncio.wait([getter], timeout=1)
    assert getter.cancelled()

    cancel_poll.cancel()


@pytest.mark.asyncio
async def test_suppress_task_exception_skips_cancelled_task():
    """The done-callback tolerates a cancelled task, where ``Task.exception()`` would raise."""
    task = asyncio.create_task(asyncio.sleep(1))
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    _suppress_task_exception(task)


@pytest.mark.asyncio
async def test_stream_cancel_signal_consumes_detached_task_exception(bedrock_client, model, messages):
    """A worker that fails after the caller detached it does not report to the event loop."""
    gate = threading.Event()
    cancel_signal = threading.Event()

    def on_chunk(chunk):
        if chunk == {"chunk": 1}:
            raise RuntimeError("producer failed after cancellation")

    event_stream = _FakeEventStream([{"chunk": 0}, {"chunk": 1}], gate=gate, on_chunk=on_chunk)
    bedrock_client.converse_stream.return_value = {"stream": event_stream}

    captured: list[dict] = []
    asyncio.get_running_loop().set_exception_handler(lambda _loop, context: captured.append(context))

    chunks = []
    gate.set()
    async for chunk in model.stream(messages, cancel_signal=cancel_signal):
        chunks.append(chunk)
        cancel_signal.set()

    # Release the worker before asserting so a failure reports instead of hanging at exit.
    gate.set()
    assert chunks == [{"chunk": 0}]

    # The detached worker now fails; its exception must be consumed, not reported to the loop.
    await asyncio.sleep(0.2)
    assert not captured, f"detached task exception was not consumed: {captured}"


@pytest.mark.asyncio
@pytest.mark.parametrize("streaming", [True, False])
async def test_stream_tags_claude_signed_and_redacted_reasoning(bedrock_client, alist, streaming):
    tag = {"provider": "anthropic", "modelId": "us.anthropic.claude-test", "data": {}}
    signed = {"reasoningText": {"text": "plan", "signature": "SIG"}}
    redacted = {"redactedContent": b"opaque"}
    if streaming:

        def delta(index, reasoning):
            return {"contentBlockDelta": {"contentBlockIndex": index, "delta": {"reasoningContent": reasoning}}}

        events = [
            {"messageStart": {"role": "assistant"}},
            delta(0, {"text": "plan"}),
            delta(0, {"signature": "SIG"}),
            {"contentBlockStop": {"contentBlockIndex": 0}},
            delta(1, {"redactedContent": b"opaque"}),
            {"contentBlockStop": {"contentBlockIndex": 1}},
        ]
        bedrock_client.converse_stream.return_value = {"stream": [*events, {"messageStop": {"stopReason": "end_turn"}}]}
    else:
        bedrock_client.converse.return_value = {
            "output": {
                "message": {
                    "role": "assistant",
                    "content": [{"reasoningContent": signed}, {"reasoningContent": redacted}],
                }
            },
            "stopReason": "end_turn",
            "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
            "metrics": {"latencyMs": 1},
        }
    model = BedrockModel(model_id="us.anthropic.claude-test", streaming=streaming)

    stream = strands.event_loop.streaming.process_stream(model.stream([{"role": "user", "content": [{"text": "go"}]}]))
    message = (await alist(stream))[-1]["stop"][1]

    reasoning = [block["reasoningContent"] for block in message["content"] if "reasoningContent" in block]
    assert reasoning == [{**signed, "providerData": tag}, {**redacted, "providerData": tag}]


def _strict_tool_spec(input_schema, name="bounded_tool"):
    return {"name": name, "description": "A tool", "inputSchema": {"json": input_schema}}


def _sent_schema(model, messages, tool_spec):
    return model.format_request(messages, tool_specs=[tool_spec])["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"][
        "json"
    ]


def test_format_request_strict_tools_moves_bounds_into_the_description(bedrock_client, model_id, messages):
    schema = {
        "type": "object",
        "properties": {
            "n": {"type": "integer", "minimum": 1, "maximum": 50},
            "xs": {"type": "array", "items": {"type": "string"}, "minItems": 2, "maxItems": 5},
        },
    }
    tool_spec = _strict_tool_spec(schema)

    strict_schema = _sent_schema(BedrockModel(model_id=model_id, strict_tools=True), messages, tool_spec)
    assert strict_schema == {
        "type": "object",
        "properties": {
            "n": {"type": "integer", "description": "{minimum: 1, maximum: 50}"},
            "xs": {"type": "array", "items": {"type": "string"}, "description": "{minItems: 2, maxItems: 5}"},
        },
        "additionalProperties": False,
    }

    # with strict_tools off the schema is sent as it is, and the tool's own schema is never changed
    assert _sent_schema(BedrockModel(model_id=model_id), messages, tool_spec) == schema
    assert schema["properties"]["n"] == {"type": "integer", "minimum": 1, "maximum": 50}


def test_format_request_strict_tools_drops_zod_safe_integer_bounds(bedrock_client, model_id, messages):
    # The schema an MCP server built on zod lists for `z.number().int().describe("Page")`.
    schema = {
        "type": "object",
        "properties": {
            "p": {"type": "integer", "minimum": -9007199254740991, "maximum": 9007199254740991, "description": "Page"}
        },
        "required": ["p"],
    }

    strict_schema = _sent_schema(
        BedrockModel(model_id=model_id, strict_tools=True), messages, _strict_tool_spec(schema)
    )

    assert strict_schema == {
        "type": "object",
        "properties": {"p": {"type": "integer", "description": "Page"}},
        "required": ["p"],
        "additionalProperties": False,
    }


# Written out here, not imported from the implementation, so the test checks the list too.
_STRICT_BOUND_KEYWORDS = {
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "maxItems",
}


def _bound_keywords(schema, found=None):
    """The keywords strict mode rejects that are left anywhere in a schema."""
    found = set() if found is None else found
    if isinstance(schema, dict):
        for key, value in schema.items():
            if key in _STRICT_BOUND_KEYWORDS:
                found.add(key)
            if key == "minItems" and value not in (0, 1):
                found.add(key)
            if key not in ("properties", "$defs", "definitions") or not isinstance(value, dict):
                _bound_keywords(value, found)
            else:
                for subschema in value.values():
                    _bound_keywords(subschema, found)
    elif isinstance(schema, list):
        for item in schema:
            _bound_keywords(item, found)
    return found


def test_format_request_strict_tools_sends_the_sdks_own_tools_without_bounds(bedrock_client, model_id, messages):
    specs = [
        _create_retrieval_tool(unittest.mock.MagicMock()).tool_spec,
        make_swarm().tool_spec,
        make_graph().tool_spec,
    ]
    specs = [normalize_tool_spec(spec) for spec in specs]
    assert all("json" in spec["inputSchema"] for spec in specs)

    model = BedrockModel(model_id=model_id, strict_tools=True)
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        for spec in specs:
            assert _bound_keywords(spec["inputSchema"]["json"]), f"{spec['name']} has no bounds to move"
            assert not _bound_keywords(_sent_schema(model, messages, spec)), spec["name"]


def test_format_request_strict_tools_warns_once_about_a_tuple(bedrock_client, model_id, messages):
    schema = {
        "type": "object",
        "properties": {
            "view_range": {
                "type": "array",
                "prefixItems": [{"type": "integer"}, {"type": "integer"}],
                "items": False,
                "minItems": 2,
                "maxItems": 2,
            }
        },
    }
    tool_spec = _strict_tool_spec(schema, name="tuple_tool")
    model = BedrockModel(model_id=model_id, strict_tools=True)

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("default")  # Python's default: once per message at a call site
        model.format_request(messages, tool_specs=[tool_spec])
        model.format_request(messages, tool_specs=[tool_spec])

    assert [str(warning.message) for warning in caught] == [
        "tool=<tuple_tool>, keywords=<prefixItems> | tool schema uses keywords bedrock strict mode rejects, "
        "request may fail"
    ]


def test_format_request_strict_tools_does_not_warn_about_bounds(bedrock_client, model_id, messages):
    schema = {"type": "object", "properties": {"n": {"type": "integer", "minimum": 1}}}
    model = BedrockModel(model_id=model_id, strict_tools=True)

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        model.format_request(messages, tool_specs=[_strict_tool_spec(schema)])
