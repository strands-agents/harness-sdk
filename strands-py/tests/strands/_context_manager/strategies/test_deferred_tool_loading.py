import json
import logging
import re
import threading
import unittest.mock
import warnings
from types import SimpleNamespace
from typing import Any

import pydantic
import pytest

from strands import Agent, tool
from strands._context_manager.strategies.deferred_tool_loading import _heuristic_json
from strands._context_manager.strategies.offload import Offload
from strands._context_manager.types import ContextState
from strands.context_manager import KeywordToolSearchStrategy, ToolSearchContext
from strands.hooks import BeforeToolCallEvent
from strands.models import ModelCapabilities, ModelInfo, ModelLimits, ModelRouter
from strands.models._model_proxy import _count_request_tokens
from strands.tools.structured_output._structured_output_tool import StructuredOutputTool
from strands.types._snapshot import Snapshot
from strands.vended_plugins.context_offloader import ContextOffloader
from tests.fixtures.mocked_model_provider import ConfiguredModelProvider

NOT_RUN = "Not run: shell was called before its parameters were loaded. They are loaded now; call it again."
STUB_HINT = "\nCall load_tools with this name for its parameters first."


def make_tool(name: str) -> Any:
    def run(value: str) -> str:
        return f"{name}:{value}"

    return tool(name=name, description=f"Run {name}.")(run)


shell, read, write = make_tool("shell"), make_tool("read"), make_tool("write")


class Answer(pydantic.BaseModel):
    text: str


SCHEMA_TOKENS = 3 * _heuristic_json(shell.tool_spec["inputSchema"]["json"])


def test_estimates_schema_tokens_from_compact_json_in_utf16_units():
    schema = {"type": "object", "properties": {"city": {"type": "string", "description": "Ville où 🌍"}}}

    # JSON.stringify(schema).length is 85: compact separators, and the emoji is two UTF-16 units.
    assert _heuristic_json(schema) == 43
    assert _heuristic_json({"default": object()}) == 0


def tool_use(name: str, tool_use_id: str, tool_input: Any) -> dict:
    return {
        "role": "assistant",
        "content": [{"toolUse": {"name": name, "toolUseId": tool_use_id, "input": tool_input}}],
    }


def text(value: str) -> dict:
    return {"role": "assistant", "content": [{"text": value}]}


def capabilities(deferred_tool_loading: str | None, **extra: Any) -> ModelInfo:
    return ModelInfo(capabilities=ModelCapabilities(deferred_tool_loading=deferred_tool_loading, **extra))


class _PickSecond:
    async def select(self, context: Any, **kwargs: Any) -> Any:
        return context.candidates[1]


def make_agent(
    deferred_tool_loading: str | None = None,
    responses: list | None = None,
    *,
    strategy: Any = None,
    tools: list | None = None,
    background_tasks: Any = None,
    plugins: list | None = None,
    router_default: str | None = None,
    **agent_kwargs: Any,
) -> tuple[Agent, ConfiguredModelProvider]:
    """An agent whose model has this capability; ``router_default`` puts it behind a router whose default has that."""
    model = ConfiguredModelProvider(responses or [], model_info=capabilities(deferred_tool_loading))
    routed: Any = model
    if router_default is not None:
        default = ConfiguredModelProvider([], model_info=capabilities(router_default))
        routed = ModelRouter([default, model], strategy=_PickSecond())
    agent = Agent(
        model=routed,
        tools=tools if tools is not None else [shell, read, write],
        context_manager={"strategies": [strategy if strategy is not None else Offload.defer("tool_specs")]},
        background_tasks=background_tasks,
        plugins=plugins,
        callback_handler=None,
        **agent_kwargs,
    )
    return agent, model


async def counted_with(model: Any, call: Any, tool_specs: list) -> int:
    """What the model counts for a ``count_tokens`` call's request with these tool specs and none deferred."""
    kwargs = {k: v for k, v in call.kwargs.items() if k not in ("deferred_tools", "tool_search", "tool_specs")}
    return await model.count_tokens(*call.args, tool_specs=tool_specs, **kwargs)


def sent_tool_specs(model: ConfiguredModelProvider) -> list[list[dict]]:
    """The tool specs the model received on each call."""
    return [call["tool_specs"] or [] for call in model.calls]


def deferred_names(model: ConfiguredModelProvider, call: int = 0) -> list[str]:
    """The tools a model call defers, in the order of its tool specs."""
    deferred = model.calls[call].get("deferred_tools", frozenset())
    return [spec["name"] for spec in model.calls[call]["tool_specs"] or [] if spec["name"] in deferred]


def tool_result(agent: Agent, index: int) -> dict:
    return agent.messages[index]["content"][0]["toolResult"]


def resume_call(
    calls: list[tuple[str, Any]], deferred_tool_loading: str = "native", **options: Any
) -> tuple[dict, Any]:
    """Run the model's tool calls, interrupting the last one, then approve it on a restored agent before its first call.

    Returns:
        The interrupted call's result, and the restored agent's model.
    """
    interrupted = calls[-1][0]

    def approve(event: BeforeToolCallEvent) -> None:
        if event.tool_use["name"] != interrupted:
            return
        if event.interrupt("approve", reason="Run this tool?") != "yes":
            event.cancel_tool = "not approved"

    responses = [tool_use(name, f"call-{index}", tool_input) for index, (name, tool_input) in enumerate(calls)]
    agent, _ = make_agent(deferred_tool_loading, responses, **options)
    agent.hooks.add_callback(BeforeToolCallEvent, approve)
    first = agent("List the files.")
    assert first.stop_reason == "interrupt"
    snapshot = Snapshot.from_dict(json.loads(json.dumps(agent.take_snapshot(preset="session").to_dict())))

    restored, restored_model = make_agent(deferred_tool_loading, [text("done")], **options)
    restored.hooks.add_callback(BeforeToolCallEvent, approve)
    restored.load_snapshot(snapshot)
    restored([{"interruptResponse": {"interruptId": first.interrupts[0].id, "response": "yes"}}])
    tool_use_id = f"call-{len(calls) - 1}"
    result = next(
        block["toolResult"]
        for message in restored.messages
        for block in message["content"]
        if "toolResult" in block and block["toolResult"]["toolUseId"] == tool_use_id
    )
    return result, restored_model


def test_defers_every_tool_spec_but_the_sdk_ones_on_a_native_model_keeps_the_tools_list_fixed_and_loads_through_load_tools():  # noqa: E501
    agent, model = make_agent(
        "native",
        [
            tool_use("load_tools", "load-1", {"names": ["shell"]}),
            tool_use("shell", "shell-1", {"value": "ls"}),
            text("done"),
        ],
    )

    agent("List the files.")

    first, *later = sent_tool_specs(model)
    assert later == [first, first]
    assert [deferred_names(model, call) for call in range(3)] == [["shell", "read", "write"]] * 3
    assert [spec["name"] for spec in first] == ["shell", "read", "write", "retrieve_context", "load_tools"]
    reference = {"toolReference": {"name": "shell"}}
    assert tool_result(agent, 2)["content"] == [reference]
    assert model.calls[1]["messages"][2]["content"][0]["toolResult"]["content"] == [reference]


@pytest.mark.parametrize(
    ("names", "reason"),
    [
        (["shell", "nope"], "nope is not a tool"),
        (["shell", "retrieve_context"], "retrieve_context is shown in full, so call it directly"),
        (["shell", "Answer"], "Answer is shown in full, so call it directly"),
        (
            ["nope", "retrieve_context", "other"],
            "retrieve_context is shown in full, so call it directly; nope, other are not tools",
        ),
    ],
    ids=["a name that is not a tool", "a tool shown in full", "a dynamic tool such as structured output", "both"],
)
def test_loads_nothing_when_the_call_asks_for(names, reason):
    agent, _ = make_agent("native", [tool_use("load_tools", "load-1", {"names": names}), text("done")])
    agent.tool_registry.dynamic_tools["Answer"] = StructuredOutputTool(Answer)

    agent("List the files.")

    load_result = tool_result(agent, 2)
    assert load_result["status"] == "error"
    assert load_result["content"] == [
        {"text": f"Error: Nothing loaded: {reason}. Load only tools whose parameters are not shown."}
    ]


def test_loads_each_tool_once_when_the_call_names_it_twice():
    agent, _ = make_agent("native", [tool_use("load_tools", "load-1", {"names": ["shell", "shell"]}), text("done")])

    agent("List the files.")

    assert tool_result(agent, 2)["content"] == [{"toolReference": {"name": "shell"}}]


def test_loads_nothing_and_reports_an_error_when_the_call_names_no_tool():
    agent, model = make_agent("native", [tool_use("load_tools", "load-1", {"names": []}), text("done")])

    agent("List the files.")

    assert tool_result(agent, 2)["status"] == "error"
    load_spec = next(spec for spec in sent_tool_specs(model)[0] if spec["name"] == "load_tools")
    assert load_spec["inputSchema"]["json"]["properties"]["names"]["minItems"] == 1


def test_keeps_the_context_offloaders_retrieval_tool_which_its_previews_tell_the_model_to_call_out_of_the_deferred_tools():  # noqa: E501
    agent, model = make_agent("native", [text("ok")], plugins=[ContextOffloader()])

    agent("Hi.")

    assert "retrieve_offloaded_content" in [spec["name"] for spec in sent_tool_specs(model)[0]]
    assert deferred_names(model) == ["shell", "read", "write"]


def test_keeps_the_agent_skills_skills_tool_which_the_skills_listing_tells_the_model_to_call_out_of_the_deferred_tools():  # noqa: E501
    # Protected by name, so a tool with the name AgentSkills gives its tool stands in for the plugin, which reads files.
    agent, model = make_agent("native", [text("ok")], tools=[shell, read, write, make_tool("skills")])

    agent("Hi.")

    assert "skills" in [spec["name"] for spec in sent_tool_specs(model)[0]]
    assert deferred_names(model) == ["shell", "read", "write"]


@pytest.mark.parametrize(
    ("config", "tool_name"),
    [({}, "strands_manage_background_task"), ({"manage_tool_name": "tasks"}, "tasks")],
    ids=["its default name", "a manage_tool_name"],
)
def test_keeps_the_background_tasks_manage_tool_out_of_the_deferred_tools(config, tool_name):
    agent, model = make_agent("native", [text("ok")], background_tasks=config)

    agent("Hi.")

    assert tool_name in [spec["name"] for spec in sent_tool_specs(model)[0]]
    assert deferred_names(model) == ["shell", "read", "write"]


def test_sends_stubs_that_point_at_load_tools_and_answers_a_call_made_before_the_load_with_the_schema():
    calls = []

    @tool(name="shell", description="Run shell.")
    def guarded(value: str) -> str:
        calls.append(value)
        return f"shell:{value}"

    agent, model = make_agent(
        "stubs",
        [tool_use("shell", "early", {}), tool_use("shell", "loaded", {"value": "ls"}), text("done")],
        tools=[guarded],
    )

    agent("List the files.")

    assert next(spec for spec in sent_tool_specs(model)[0] if spec["name"] == "shell") == {
        "name": "shell",
        "description": f"Run shell.{STUB_HINT}",
        "inputSchema": {"json": {"type": "object"}},
    }
    assert tool_result(agent, 2) == {
        "toolUseId": "early",
        "status": "error",
        "content": [{"text": NOT_RUN}, {"toolReference": {"name": "shell"}}],
    }
    schema = json.dumps(guarded.tool_spec["inputSchema"]["json"], separators=(",", ":"))
    assert model.calls[1]["messages"][2]["content"][0]["toolResult"]["content"] == [
        {"text": NOT_RUN},
        {"text": f"shell parameters: {schema}"},
    ]
    assert calls == ["ls"]


def test_answers_a_call_to_a_natively_deferred_tool_made_before_its_load_and_runs_a_tool_kept_in_full():
    agent, _ = make_agent(
        "native",
        [tool_use("shell", "early", {"value": "ls"}), tool_use("read", "direct", {"value": "notes"}), text("done")],
        strategy=Offload.defer(["!read"]).when(tool_count=1),
    )

    agent("List the files.")

    assert tool_result(agent, 2)["content"][0] == {"text": NOT_RUN}
    assert tool_result(agent, 4) == {"toolUseId": "direct", "status": "success", "content": [{"text": "read:notes"}]}


@pytest.mark.parametrize("invoked", [False, True], ids=["before any model call", "after a model call"])
@pytest.mark.parametrize("delivery", ["native", "stubs"])
def test_runs_a_direct_call_to_a_deferred_tool(delivery, invoked):
    agent, _ = make_agent(delivery, [text("done")])
    if invoked:
        agent("Hi.")

    result = agent.tool.shell(value="ls", record_direct_tool_call=False)

    assert result == {"toolUseId": result["toolUseId"], "status": "success", "content": [{"text": "shell:ls"}]}


def test_answers_an_early_call_on_the_model_a_model_router_picked_though_its_default_model_can_not_defer_tools():
    agent, _ = make_agent("stubs", [tool_use("shell", "early", {}), text("done")], router_default="unsupported")

    agent("List the files.")

    assert tool_result(agent, 2)["content"][0] == {"text": NOT_RUN}


def test_keeps_deferring_when_a_later_call_model_defers_another_way():
    agent, model = make_agent("native", [text("one"), text("two")])

    agent("First.")
    model.update_config(model_info=capabilities("stubs"))
    agent("Second.")

    first, second = sent_tool_specs(model)
    assert next(spec for spec in first if spec["name"] == "shell") == shell.tool_spec
    assert next(spec for spec in second if spec["name"] == "shell")["inputSchema"] == {"json": {"type": "object"}}
    assert deferred_names(model, 1) == ["shell", "read", "write"]


def test_defers_a_tool_registered_after_the_first_call():
    agent, model = make_agent("native", [text("one"), text("two")])

    agent("First.")
    agent.tool_registry.process_tools([make_tool("late")])
    agent("Second.")

    assert deferred_names(model) == ["shell", "read", "write"]
    assert deferred_names(model, 1) == ["shell", "read", "write", "late"]


def test_starts_deferring_on_the_first_call_whose_tools_meet_the_conditions_and_logs_the_change_once(caplog):
    agent, model = make_agent(
        "native", [text("one"), text("two"), text("three")], strategy=Offload.defer("tool_specs").when(tool_count=6)
    )

    with caplog.at_level(logging.DEBUG, logger="strands._context_manager.strategies.deferred_tool_loading"):
        agent("First.")
        agent.tool_registry.process_tools([make_tool("late")])
        agent("Second.")
        agent("Third.")

    first, second, _ = sent_tool_specs(model)
    assert deferred_names(model) == []
    assert "load_tools" not in [spec["name"] for spec in first]
    assert deferred_names(model, 1) == ["shell", "read", "write", "late"]
    assert "load_tools" in [spec["name"] for spec in second]
    changes = [record.getMessage() for record in caplog.records if "deferred tools changed" in record.getMessage()]
    assert changes == ["model_id=<None>, deferred=<4> | deferred tools changed"]


def test_runs_load_tools_in_the_foreground_when_background_tasks_are_on():
    agent, _ = make_agent(
        "native",
        [tool_use("load_tools", "load-1", {"names": ["shell"]}), text("done")],
        background_tasks={"always": ["*"]},
    )

    agent("List the files.")

    assert tool_result(agent, 2)["content"] == [{"toolReference": {"name": "shell"}}]


def test_sends_the_same_tools_list_after_a_session_restore_with_nothing_saved_for_it():
    agent, model = make_agent("native", [text("one")])
    agent("First.")
    snapshot = agent.take_snapshot(preset="session")

    restored, restored_model = make_agent("native", [text("two")])
    restored.load_snapshot(snapshot)
    restored("Second.")

    assert snapshot.data["state"] == {}
    assert sent_tool_specs(restored_model) == sent_tool_specs(model)
    assert deferred_names(restored_model) == deferred_names(model)


@pytest.mark.parametrize(
    "options",
    [
        {},
        {
            "strategy": Offload.defer("tool_specs").when(schema_tokens=SCHEMA_TOKENS + 1),
            "background_tasks": {},
        },
        {"router_default": "unsupported"},
    ],
    ids=[
        "the target covers",
        "the call defers once background tasks add to the schemas schema_tokens measures",
        "the call defers on the model a router picks over a default that can not defer tools",
    ],
)
def test_loads_a_tool_when_an_interrupted_load_resumes_on_a_restored_agent_before_its_first_model_call(options):
    result, model = resume_call([("load_tools", {"names": ["shell"]})], **options)

    assert result["content"] == [{"toolReference": {"name": "shell"}}]
    assert deferred_names(model) == ["shell", "read", "write"]


@pytest.mark.parametrize("deferred_tool_loading", ["native", "stubs"])
def test_answers_a_call_to_an_unloaded_deferred_tool_when_the_interrupted_call_resumes_on_a_restored_agent(
    deferred_tool_loading,
):
    result, _ = resume_call([("shell", {"value": "ls"})], deferred_tool_loading)

    assert result == {
        "toolUseId": "call-0",
        "status": "error",
        "content": [{"text": NOT_RUN}, {"toolReference": {"name": "shell"}}],
    }


@pytest.mark.parametrize(
    ("options", "deferred_tool_loading"),
    [({"strategy": "deferred_tool_loading"}, "native"), ({}, "unsupported")],
    ids=["its tools are below the conditions", "its model can not defer tools"],
)
def test_runs_an_approved_call_that_resumes_on_a_restored_agent_when_nothing_was_deferred(
    options, deferred_tool_loading
):
    result, _ = resume_call([("shell", {"value": "ls"})], deferred_tool_loading, **options)

    assert result == {"toolUseId": "call-0", "status": "success", "content": [{"text": "shell:ls"}]}


def test_runs_a_resumed_call_on_a_restored_agent_to_a_tool_its_conversation_loaded():
    result, _ = resume_call([("load_tools", {"names": ["shell"]}), ("shell", {"value": "ls"})])

    assert result == {"toolUseId": "call-1", "status": "success", "content": [{"text": "shell:ls"}]}


def test_loads_no_tool_the_target_keeps_in_full_when_an_interrupted_load_resumes_on_a_restored_agent():
    result, _ = resume_call([("load_tools", {"names": ["read"]})], strategy=Offload.defer(["!read"]))

    assert result["content"] == [
        {
            "text": "Error: Nothing loaded: read is shown in full, so call it directly. Load only tools whose "
            "parameters are not shown."
        }
    ]


@pytest.mark.parametrize(
    ("deferred_tool_loading", "sent", "deferred", "unloaded"),
    [
        (
            "native",
            ["shell", "read", "write", "retrieve_context", "load_tools"],
            ["shell", "read", "write"],
            lambda spec: {"name": spec["name"], "description": spec["description"]},
        ),
        (
            "stubs",
            ["shell", "read", "write", "retrieve_context", "load_tools"],
            ["shell", "read", "write"],
            lambda spec: {
                **spec,
                "description": f"{spec['description']}{STUB_HINT}",
                "inputSchema": {"json": {"type": "object"}},
            },
        ),
        ("unsupported", ["shell", "read", "write", "retrieve_context"], [], None),
    ],
    ids=[
        "counts each deferred tool by its name and description",
        "counts each deferred tool as its stub on a model that takes stubs",
        "counts every tool the request sends in full on a model that can not defer tools",
    ],
)
@pytest.mark.asyncio
async def test_counts_tools_when_the_context_manager_measures_the_next_request(
    deferred_tool_loading, sent, deferred, unloaded
):
    agent, model = make_agent(deferred_tool_loading)

    with unittest.mock.patch.object(model, "count_tokens", wraps=model.count_tokens) as count_tokens:
        counted = await _count_request_tokens(agent, agent.messages)

    registered = {spec["name"]: spec for spec in agent.tool_registry.get_all_tool_specs()}
    tool_specs = [unloaded(registered[name]) if name in deferred else registered[name] for name in sent]
    assert counted == await counted_with(model, count_tokens.call_args, tool_specs)


@pytest.mark.asyncio
async def test_keeps_the_order_sort_tools_gives_in_the_model_call_and_when_the_context_manager_measures_the_next_request():  # noqa: E501
    agent, model = make_agent("stubs", [text("ok")], tools=[write, shell, read], sort_tools=True)

    with unittest.mock.patch.object(model, "count_tokens", wraps=model.count_tokens) as count_tokens:
        await agent.invoke_async("Hi.")
        await _count_request_tokens(agent, agent.messages)

    exp_names = ["load_tools", "read", "retrieve_context", "shell", "write"]
    assert [spec["name"] for spec in sent_tool_specs(model)[0]] == exp_names
    assert [spec["name"] for spec in count_tokens.call_args.kwargs["tool_specs"]] == exp_names


@pytest.mark.asyncio
async def test_counts_a_loaded_tool_by_its_full_schema_when_the_context_manager_measures_the_next_request():
    agent, model = make_agent("native", [tool_use("load_tools", "load-1", {"names": ["shell"]}), text("done")])
    await agent.invoke_async("List the files.")

    with unittest.mock.patch.object(model, "count_tokens", wraps=model.count_tokens) as count_tokens:
        await _count_request_tokens(agent, agent.messages)

    messages = count_tokens.call_args.args[0]
    assert messages[2]["content"][0]["toolResult"]["content"] == [{"json": shell.tool_spec["inputSchema"]["json"]}]


@pytest.mark.parametrize(
    ("search", "model_id"), [(None, "never-defers"), ("auto", "never-defers-auto")], ids=["", "with search auto"]
)
def test_sends_every_spec_without_the_loader_on_a_model_that_can_not_defer_tools(search, model_id):
    agent, model = make_agent("unsupported", [text("ok")], strategy=Offload.defer("tool_specs", {"search": search}))
    model.update_config(model_id=model_id)

    with pytest.warns(UserWarning) as caught:
        agent("Hi.")

    names = [spec["name"] for spec in sent_tool_specs(model)[0]]
    assert deferred_names(model) == []
    assert "load_tools" not in names
    assert "search_tools" not in names
    assert f"model_id=<{model_id}> | model or its config can not defer tool schemas | sending every tool spec" in [
        str(warning.message) for warning in caught
    ]


@pytest.mark.parametrize(
    ("deferred_tool_loading", "model_id", "warned"),
    [(None, "unlisted-a", 1), ("stubs", "unlisted-b", 0), (None, "gpt-5.4", 0)],
    ids=[
        "warns once when it sends stubs to a model the shared model info does not list",
        "does not warn when the model config chose stubs",
        "does not warn when the shared model info lists the model",
    ],
)
def test_warns_about_stubs_for_an_unlisted_model(deferred_tool_loading, model_id, warned):
    agent, model = make_agent(deferred_tool_loading, [text("one"), text("two")])
    model.update_config(model_id=model_id)

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("default")
        agent("First.")
        agent("Second.")

    assert model.model_info.capabilities.deferred_tool_loading == "stubs"
    assert [str(warning.message) for warning in caught if "not in the shared model info" in str(warning.message)] == [
        f"model_id=<{model_id}> | model is not in the shared model info | sending deferred tools as stubs, set "
        "model_info.capabilities.deferred_tool_loading to unsupported if it calls them badly"
    ] * warned


def test_sends_every_spec_without_the_loader_when_a_later_call_model_can_not_defer_tools():
    agent, model = make_agent("native", [text("one"), text("two")])

    agent("First.")
    model.update_config(model_info=capabilities("unsupported"))
    agent("Second.")

    assert deferred_names(model, 1) == []
    assert "load_tools" not in [spec["name"] for spec in sent_tool_specs(model)[1]]


@pytest.mark.filterwarnings("ignore:model_id=<None> | model or its config can not defer")
def test_defers_tools_on_a_later_call_whose_model_can_after_a_first_call_on_a_model_that_can_not():
    agent, model = make_agent("unsupported", [text("one"), text("two")])

    agent("First.")
    model.update_config(model_info=capabilities("native"))
    agent("Second.")

    assert deferred_names(model, 1) == ["shell", "read", "write"]
    assert "load_tools" in [spec["name"] for spec in sent_tool_specs(model)[1]]


class TestTarget:
    @pytest.mark.parametrize(
        ("target", "expected"),
        [
            (["!shell"], ["read", "write"]),
            (["!tool::shell", "!read"], ["write"]),
            (["shell"], ["shell"]),
            (["tool::shell", "read", "!read"], ["shell"]),
        ],
    )
    def test_defers_the_tools_it_names_and_sends_the_other_tools_in_full(self, target, expected):
        agent, model = make_agent("native", [text("ok")], strategy=Offload.defer(target))

        agent("Hi.")

        assert deferred_names(model) == expected

    def test_never_defers_an_sdk_tool_the_target_names(self):
        agent, model = make_agent(
            "native", [text("ok")], strategy=Offload.defer(["shell", "load_tools", "retrieve_context"])
        )

        agent("Hi.")

        assert deferred_names(model) == ["shell"]

    @pytest.mark.parametrize(
        "background_tasks", [None, {}], ids=["", "with background tasks adding a parameter to every schema in the call"]
    )
    def test_never_defers_a_tool_that_takes_no_parameters_so_a_call_to_it_runs_without_a_load(self, background_tasks):
        @tool(name="ping", description="Ping the service.")
        def ping() -> str:
            return "pong"

        agent, model = make_agent(
            "stubs",
            [tool_use("ping", "ping-1", {}), text("done")],
            tools=[shell, ping],
            background_tasks=background_tasks,
        )

        agent("Ping it.")

        assert deferred_names(model) == ["shell"]
        assert next(spec for spec in sent_tool_specs(model)[0] if spec["name"] == "ping")["description"] == (
            "Ping the service."
        )
        assert tool_result(agent, 2)["toolUseId"] == "ping-1"
        assert tool_result(agent, 2)["status"] == "success"

    @pytest.mark.parametrize(
        ("input_schema", "deferred"),
        [
            ({"type": "object"}, False),
            ({"type": "object", "properties": {}, "required": [], "additionalProperties": False, "title": "P"}, False),
            ({"type": "object", "properties": {"host": {"type": "string"}}}, True),
            ({"type": "object", "additionalProperties": {"type": "string"}}, True),
            ({"type": "object", "oneOf": [{"required": ["host"]}, {"required": ["ip"]}]}, True),
        ],
    )
    def test_defers_a_tool_by_its_input_schema(self, input_schema, deferred):
        def run() -> str:
            return "ok"

        target = tool(name="target", description="Run target.", inputSchema=input_schema)(run)
        agent, model = make_agent("native", [text("ok")], tools=[target])

        agent("Hi.")

        assert deferred_names(model) == (["target"] if deferred else [])

    @pytest.mark.parametrize(
        ("target", "message"),
        [
            ([], "Empty array target matches nothing — provide at least one target"),
            (
                ["shell", "!shell"],
                'Tool target ["shell", "!shell"] excludes every tool it includes, so it matches nothing',
            ),
            (
                ["tool_specs", "!shell"],
                'Offload.defer target ["tool_specs", "!shell"] lists \'tool_specs\', which is not a tool name: use '
                "'tool_specs' alone, or list only the tools to keep in full, such as ['!shell']",
            ),
            (
                "tool_results",
                "Offload.defer target \"tool_results\" is invalid: expected 'tool_specs' or a list of tool names",
            ),
        ],
    )
    def test_rejects(self, target, message):
        with pytest.raises(ValueError) as error:
            Offload.defer(target)

        assert str(error.value) == message


def test_warns_once_per_process_when_the_strategy_has_no_conditions():
    agents = [make_agent()[0] for _ in range(3)]

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("default")
        Offload.defer(["write"]).init(agents[0])
        Offload.defer(["write"]).init(agents[1])
        Offload.defer(["write"]).when(tool_count=1).init(agents[2])

    assert [str(warning.message) for warning in caught] == [
        'strategy=<offload:defer>, target=<["write"]> | strategy has no conditions, so it defers every tool it targets '
        "at any tool count | use .when() to set tool_count or schema_tokens"
    ]


class TestConditions:
    # The call holds 5 tools: the 3 below, retrieve_context and load_tools.
    @pytest.mark.parametrize(
        ("conditions", "expected"),
        [
            ({}, 3),
            ({"tool_count": 5}, 3),
            ({"tool_count": 6}, 0),
            ({"schema_tokens": SCHEMA_TOKENS}, 3),
            ({"schema_tokens": SCHEMA_TOKENS + 1}, 0),
            ({"tool_count": 6, "schema_tokens": SCHEMA_TOKENS}, 3),
            ({"tool_count": 5, "schema_tokens": SCHEMA_TOKENS + 1}, 3),
            ({"tool_count": 6, "schema_tokens": SCHEMA_TOKENS + 1}, 0),
        ],
    )
    def test_defers_tools_under_conditions(self, conditions, expected):
        agent, model = make_agent("native", [text("ok")], strategy=Offload.defer("tool_specs").when(**conditions))

        agent("Hi.")

        assert len(deferred_names(model)) == expected

    @pytest.mark.parametrize(
        ("conditions", "expected"),
        [({"tool_count": 5}, ["read", "write"]), ({"schema_tokens": SCHEMA_TOKENS}, [])],
        ids=[
            "tool_count counts a tool kept in full and the sdk tools",
            "schema_tokens measures only the tools it would defer",
        ],
    )
    def test_measures_conditions(self, conditions, expected):
        agent, model = make_agent("native", [text("ok")], strategy=Offload.defer(["!shell"]).when(**conditions))

        agent("Hi.")

        assert deferred_names(model) == expected

    def test_tool_count_leaves_out_the_structured_output_tool_so_an_invocation_with_structured_output_defers_the_same_tools(  # noqa: E501
        self,
    ):
        class Answer(pydantic.BaseModel):
            answer: str

        agent, model = make_agent(
            "native",
            [text("one"), tool_use("Answer", "out-1", {"answer": "two"}), text("three")],
            strategy=Offload.defer("tool_specs").when(tool_count=6),
        )

        agent("First.")
        agent("Second.", structured_output_model=Answer)
        agent("Third.")

        first, second, third = sent_tool_specs(model)
        assert "Answer" in [spec["name"] for spec in second]
        assert [deferred_names(model, call) for call in range(3)] == [[], [], []]
        assert third == first

    @pytest.mark.parametrize(("share", "expected"), [("1%", 3), ("2%", 0)])
    def test_defers_tools_with_schema_tokens_as_a_share_of_the_context_window(self, share, expected):
        agent, model = make_agent(
            "native", [text("ok")], strategy=Offload.defer("tool_specs").when(schema_tokens=share)
        )
        model.update_config(
            model_info=ModelInfo(
                capabilities=ModelCapabilities(deferred_tool_loading="native"),
                limits=ModelLimits(context_window=100 * SCHEMA_TOKENS),
            )
        )

        agent("Hi.")

        assert len(deferred_names(model)) == expected

    @pytest.mark.parametrize(
        ("conditions", "message"),
        [
            ({"tool_count": 0}, "tool_count=0 is invalid: expected a whole tool count above 0"),
            ({"tool_count": "20"}, 'tool_count="20" is invalid: expected a whole tool count above 0'),
            (
                {"schema_tokens": "100%"},
                'schema_tokens="100%" is invalid: expected a "N%" string below "100%" or a whole token count above 0',
            ),
        ],
    )
    def test_rejects(self, conditions, message):
        with pytest.raises(ValueError) as error:
            Offload.defer("tool_specs").when(**conditions)

        assert str(error.value) == message

    def test_rejects_an_unknown_condition(self):
        from strands._context_manager.strategies.deferred_tool_loading import DeferredToolLoadingStrategy

        with pytest.raises(ValueError, match='unknown condition "min_tools": expected tool_count or schema_tokens'):
            DeferredToolLoadingStrategy("tool_specs", {"min_tools": 20})  # type: ignore[typeddict-unknown-key]


@pytest.mark.parametrize(
    ("deferred_tool_loading", "tool_names", "deferred"),
    [
        ("native", ["shell", "read", "write", "retrieve_context", "load_tools"], frozenset({"shell", "read", "write"})),
        ("unsupported", ["shell", "read", "write", "retrieve_context"], None),
    ],
    ids=["defers tools", "can not defer tools"],
)
@pytest.mark.asyncio
@pytest.mark.filterwarnings("ignore::UserWarning")
async def test_replays_the_tools_of_the_first_model_call_in_a_summary_before_and_after_it(
    deferred_tool_loading, tool_names, deferred
):
    summarize = Offload.summarize("*").when(context_utilization="80%", preserve_recent=1)
    model = ConfiguredModelProvider(
        [text("a summary"), text("ok"), text("another summary")], model_info=capabilities(deferred_tool_loading)
    )
    agent = Agent(
        model=model,
        tools=[shell, read, write],
        messages=[
            {"role": "assistant" if index % 2 else "user", "content": [{"text": value}]}
            for index, value in enumerate(["task", "old", "more", "older"])
        ],
        context_manager={"strategies": [Offload.defer("tool_specs"), summarize]},
        callback_handler=None,
    )

    with unittest.mock.patch.object(model, "summarize", wraps=model.summarize) as summarize_spy:
        assert await summarize.apply(ContextState(messages=agent.messages, agent=agent, utilization=0.9)) is True
        await agent.invoke_async("next")
        sent = model.calls[-1]
        assert await summarize.apply(ContextState(messages=agent.messages, agent=agent, utilization=0.9)) is True

    assert [spec["name"] for spec in sent["tool_specs"]] == tool_names
    assert sent.get("deferred_tools") == deferred
    replays = [(call.kwargs["tool_specs"], call.kwargs.get("deferred_tools")) for call in summarize_spy.call_args_list]
    assert replays == [(sent["tool_specs"], sent.get("deferred_tools"))] * 2


@pytest.mark.parametrize(("count", "expected"), [(17, 0), (18, 18)])
def test_the_deferred_tool_loading_preset_counting_load_tools_and_retrieve_context_defers_from_20_tools(
    count, expected
):
    tools = [make_tool(f"tool_{index}") for index in range(count)]
    agent, model = make_agent("native", [text("ok")], strategy="deferred_tool_loading", tools=tools)

    agent("Hi.")

    assert len(deferred_names(model)) == expected


def weather_tool(name: str, description: str) -> Any:
    def run(city: str) -> str:
        return "ok"

    return tool(name=name, description=description)(run)


WEATHER_TOOLS = [
    weather_tool("get_weather", "Get the current weather for a city."),
    weather_tool("get_forecast", "Get the weather forecast for the next days."),
    weather_tool("create_ticket", "Create a support ticket."),
    weather_tool("weather", "Look up weather station data."),
]

SEARCH_RESULT = {
    "serverTool": {
        "loadedTools": ["shell"],
        "providerData": {
            "provider": "anthropic",
            "modelId": "claude-haiku-4-5",
            "data": {"type": "tool_search_tool_result"},
        },
    }
}


def searched_shell(calls: list[str]) -> Any:
    def run(value: str) -> str:
        calls.append(value)
        return "ok"

    return tool(name="shell", description="Run shell.")(run)


def schema_text(spec: dict) -> str:
    return f"{spec['name']} parameters: {json.dumps(spec['inputSchema']['json'], separators=(',', ':'))}"


class _Strategy:
    """A search strategy whose ``search`` is the given coroutine function, recording each context."""

    def __init__(self, search: Any) -> None:
        self._search = search
        self.contexts: list[Any] = []

    async def search(self, context: Any) -> Any:
        self.contexts.append(context)
        return await self._search(context)


class TestSearch:
    @staticmethod
    def searching(search: str = "client") -> Any:
        return Offload.defer("tool_specs", {"search": search})

    def search_result(self, tool_input: Any, tools: list | None = None) -> dict:
        """The result of the model's one search_tools call with this input."""
        agent, _ = make_agent(
            "native",
            [tool_use("search_tools", "search-1", tool_input), text("done")],
            tools=tools or WEATHER_TOOLS,
            strategy=self.searching(),
        )
        agent("Find the tools.")
        return tool_result(agent, 2)

    def searched_by(self, search_strategy: Any, tool_input: Any) -> dict:
        """The model's one search_tools call with this input, searched by this search strategy."""
        strategy = Offload.defer("tool_specs", {"search": "client", "search_strategy": search_strategy}).when(
            tool_count=1
        )
        agent, _ = make_agent(
            "native",
            [tool_use("search_tools", "search-1", tool_input), text("done")],
            tools=WEATHER_TOOLS,
            strategy=strategy,
        )
        self.agent = agent
        agent("Find the tools.")
        return tool_result(agent, 2)

    @pytest.mark.parametrize(
        ("search", "loader", "other"),
        [(None, "load_tools", "search_tools"), ("client", "search_tools", "load_tools")],
        ids=["load_tools without search", "search_tools with search"],
    )
    def test_registers(self, search, loader, other):
        agent, model = make_agent("native", [text("ok")], strategy=Offload.defer("tool_specs", {"search": search}))

        agent("Hi.")

        names = [spec["name"] for spec in sent_tool_specs(model)[0]]
        assert loader in names
        assert other not in names

    @pytest.mark.parametrize(
        ("tool_input", "expected"),
        [
            ({"query": "weather"}, ["weather", "get_weather", "get_forecast"]),
            ({"query": "weather", "limit": 2}, ["weather", "get_weather"]),
            ({"query": "support tickets"}, ["create_ticket"]),
            ({"names": ["create_ticket"], "query": "forecast"}, ["create_ticket", "get_forecast"]),
        ],
    )
    def test_loads_an_exact_name_first_then_the_best_keyword_matches(self, tool_input, expected):
        assert self.search_result(tool_input)["content"] == [{"toolReference": {"name": name}} for name in expected]

    def test_rejects_a_query_asking_for_more_than_20_tools(self):
        result = self.search_result({"query": "weather", "limit": 21})

        assert result == {
            "toolUseId": "search-1",
            "status": "error",
            "content": [{"text": "Error: limit=21 is invalid: expected a whole number from 1 to 20"}],
        }

    @pytest.mark.parametrize(
        ("tool_input", "reason"),
        [
            ({"query": "weather", "limit": "2"}, 'limit="2" is invalid: expected a whole number from 1 to 20'),
            ({"query": "weather", "limit": True}, "limit=true is invalid: expected a whole number from 1 to 20"),
            ({"query": "weather", "limit": None}, "limit=null is invalid: expected a whole number from 1 to 20"),
            ({"query": None, "names": ["get_weather"]}, "query=null is invalid: leave it out instead"),
            ({"query": "weather", "names": None}, "names=null is invalid: leave it out instead"),
        ],
        ids=["a limit as a string", "a limit as a boolean", "a null limit", "a null query", "null names"],
    )
    def test_rejects_input_the_schema_does_not_allow(self, tool_input, reason):
        assert self.search_result(tool_input) == {
            "toolUseId": "search-1",
            "status": "error",
            "content": [{"text": f"Error: {reason}"}],
        }

    def test_takes_a_whole_limit_sent_as_a_float(self):
        result = self.search_result({"query": "weather", "limit": 2.0})

        assert result["content"] == [{"toolReference": {"name": "weather"}}, {"toolReference": {"name": "get_weather"}}]

    def test_search_strategy_loads_what_it_picks_without_tools_it_may_not_return_or_repeats_and_at_most_the_limit(
        self,
    ):
        lookalike = make_tool("get_forecast")

        async def pick(context: Any) -> list:
            named = {candidate.tool_name: candidate for candidate in context.tools}
            return [lookalike, named["get_forecast"], named["get_forecast"], named["get_weather"], named["weather"]]

        strategy = _Strategy(pick)
        with pytest.warns(UserWarning, match="search strategy returned tools it was not given or repeated a tool"):
            result = self.searched_by(strategy, {"query": "rain", "limit": 2})

        assert result == {
            "toolUseId": "search-1",
            "status": "success",
            "content": [{"toolReference": {"name": "get_forecast"}}, {"toolReference": {"name": "get_weather"}}],
        }
        context = strategy.contexts[0]
        assert context == ToolSearchContext(query="rain", tools=WEATHER_TOOLS, limit=2, agent=self.agent)
        assert isinstance(context.cancel_signal, threading.Event)

    def test_search_strategy_may_return_a_generator(self):
        async def pick(context: Any) -> Any:
            return (candidate for candidate in context.tools if candidate.tool_name == "get_forecast")

        result = self.searched_by(_Strategy(pick), {"query": "rain"})

        assert result == {
            "toolUseId": "search-1",
            "status": "success",
            "content": [{"toolReference": {"name": "get_forecast"}}],
        }

    def test_search_strategy_searches_only_the_tools_the_call_does_not_name(self):
        async def pick(context: Any) -> list:
            return [candidate for candidate in context.tools if candidate.tool_name == "get_forecast"]

        strategy = _Strategy(pick)
        result = self.searched_by(strategy, {"names": ["create_ticket"], "query": "rain"})

        assert result["content"] == [
            {"toolReference": {"name": "create_ticket"}},
            {"toolReference": {"name": "get_forecast"}},
        ]
        assert "create_ticket" not in [candidate.tool_name for candidate in strategy.contexts[0].tools]

    def test_search_strategy_leaves_the_search_to_the_keywords_when_it_declines(self):
        async def decline(context: Any) -> None:
            return None

        result = self.searched_by(_Strategy(decline), {"query": "weather"})

        assert result["content"] == [
            {"toolReference": {"name": name}} for name in ["weather", "get_weather", "get_forecast"]
        ]

    def test_search_strategy_answers_the_call_with_its_error_when_it_throws(self):
        async def fail(context: Any) -> None:
            raise RuntimeError("index offline")

        result = self.searched_by(_Strategy(fail), {"query": "rain"})

        assert result["status"] == "error"
        assert result["content"] == [{"text": "Error: RuntimeError - index offline"}]

    @pytest.mark.parametrize(
        ("config", "message"),
        [
            (
                {"search_strategy": _Strategy(None)},
                "search_strategy never runs with no search, where the model loads by name",
            ),
            (
                {"search": "server", "search_strategy": _Strategy(None)},
                "search_strategy never runs with search 'server'",
            ),
            (
                {"search": "client", "search_strategy": object()},
                "search_strategy is invalid: expected an object with an async search method",
            ),
            (
                {"search": "client", "search_strategy": SimpleNamespace(search=lambda context: [])},
                "search_strategy is invalid: expected an object with an async search method",
            ),
            (
                {"search": "client", "search_strategy": KeywordToolSearchStrategy},
                "search_strategy is invalid: expected an object with an async search method",
            ),
        ],
        ids=[
            "without search",
            "with search server",
            "without a search method",
            "with a sync search method",
            "with a class instead of an instance",
        ],
    )
    def test_search_strategy_rejects(self, config, message):
        with pytest.raises(ValueError, match=re.escape(message)):
            Offload.defer("tool_specs", config)

    @pytest.mark.parametrize(
        ("tool_input", "reason"),
        [
            ({"query": "pizza"}, 'no tool matches "pizza". Search with other words, or name the tools.'),
            ({"query": "  "}, "name the tools to load, or search for them with a query."),
            ({}, "name the tools to load, or search for them with a query."),
        ],
    )
    def test_loads_nothing_and_says_why(self, tool_input, reason):
        assert self.search_result(tool_input)["content"] == [{"text": f"Error: Nothing loaded: {reason}"}]

    @pytest.mark.parametrize(
        ("search", "delivery"),
        [("auto", "native"), ("server", "native"), ("client", "native"), ("auto", "stubs"), ("client", "stubs")],
    )
    def test_passes_search_on_as_the_calls_tool_search(self, search, delivery):
        agent, model = make_agent(delivery, [text("ok")], strategy=self.searching(search))

        agent("Hi.")

        assert model.calls[0]["tool_search"] == search
        assert deferred_names(model) == ["shell", "read", "write"]

    def test_points_each_stub_at_search_tools(self):
        agent, model = make_agent("stubs", [text("ok")], strategy=self.searching("auto"))

        agent("Hi.")

        shell_stub = next(spec for spec in sent_tool_specs(model)[0] if spec["name"] == "shell")
        assert shell_stub["description"] == "Run shell.\nCall search_tools with this name for its parameters first."

    @pytest.mark.parametrize("delivery", ["stubs", "unsupported"])
    @pytest.mark.filterwarnings("ignore::UserWarning")
    def test_throws_with_search_server_on_a_model_which_has_no_provider_tool_search(self, delivery):
        agent, model = make_agent(delivery, [text("ok")], strategy=self.searching("server"))
        model.update_config(model_id="test-model")

        with pytest.raises(ValueError) as error:
            agent("Hi.")

        assert str(error.value) == (
            "Offload.defer search 'server' needs the provider's tool search, which model test-model doesn't have: "
            "set search to 'auto' or 'client'"
        )

    def test_sends_a_model_that_can_not_take_stubs_only_the_tools_it_searched_for_under_client_in_full_in_load_order(
        self,
    ):
        agent, model = make_agent(
            "unsupported",
            [
                tool_use("search_tools", "search-1", {"names": ["write"]}),
                tool_use("search_tools", "search-2", {"names": ["shell"]}),
                tool_use("shell", "shell-1", {"value": "ls"}),
                text("done"),
            ],
            strategy=self.searching("client"),
        )

        agent("List the files.")

        sent = sent_tool_specs(model)
        assert [[spec["name"] for spec in specs] for specs in sent] == [
            ["retrieve_context", "search_tools"],
            ["retrieve_context", "search_tools", "write"],
            ["retrieve_context", "search_tools", "write", "shell"],
            ["retrieve_context", "search_tools", "write", "shell"],
        ]
        registered = {spec["name"]: spec for spec in agent.tool_registry.get_all_tool_specs()}
        assert sent[2][-1] == registered["shell"]
        listings = [
            next(spec for spec in specs if spec["name"] == "search_tools")["description"].split(
                "Tools you can load:\n"
            )[1]
            for specs in sent[:3]
        ]
        assert listings == [
            "- shell: Run shell.\n- read: Run read.\n- write: Run write.",
            "- shell: Run shell.\n- read: Run read.",
            "- read: Run read.",
        ]
        assert [call.get("deferred_tools", frozenset()) for call in model.calls] == [frozenset()] * 4
        assert tool_result(agent, 6)["toolUseId"] == "shell-1"
        assert tool_result(agent, 6)["status"] == "success"

    def test_answers_a_call_to_a_tool_a_model_that_can_not_take_stubs_has_not_searched_for_and_loads_it(self):
        agent, model = make_agent(
            "unsupported",
            [tool_use("shell", "early", {"value": "ls"}), text("done")],
            strategy=self.searching("client"),
        )

        agent("List the files.")

        assert tool_result(agent, 2)["content"] == [{"text": NOT_RUN}, {"toolReference": {"name": "shell"}}]
        assert [spec["name"] for spec in sent_tool_specs(model)[1]] == ["retrieve_context", "search_tools", "shell"]

    @pytest.mark.parametrize("search", [None, "auto"], ids=["the model loads by name", "search is auto"])
    @pytest.mark.filterwarnings("ignore:model_id=<None> | model or its config can not defer")
    def test_sends_every_full_spec_without_a_loader_to_a_model_that_can_not_take_stubs(self, search):
        agent, model = make_agent(
            "unsupported",
            [tool_use("shell", "shell-1", {"value": "ls"}), text("done")],
            strategy=Offload.defer("tool_specs", {"search": search}),
        )

        agent("List the files.")

        registered = {spec["name"]: spec for spec in agent.tool_registry.get_all_tool_specs()}
        assert sent_tool_specs(model)[0][:3] == [registered[name] for name in ["shell", "read", "write"]]
        assert [spec["name"] for spec in sent_tool_specs(model)[0]] == ["shell", "read", "write", "retrieve_context"]
        assert tool_result(agent, 2)["status"] == "success"

    def test_runs_a_call_to_a_tool_the_providers_own_search_loaded(self):
        calls: list[str] = []
        agent, _ = make_agent(
            "native",
            [
                {
                    "role": "assistant",
                    "content": [SEARCH_RESULT, tool_use("shell", "shell-1", {"value": "ls"})["content"][0]],
                },
                text("done"),
            ],
            tools=[searched_shell(calls), read, write],
            strategy=self.searching("auto"),
        )

        agent("List the files.")

        assert calls == ["ls"]

    def test_runs_an_approved_call_on_a_restored_agent_to_a_tool_the_providers_search_loaded_in_the_same_response(
        self,
    ):
        calls: list[str] = []
        response = {
            "role": "assistant",
            "content": [SEARCH_RESULT, tool_use("shell", "shell-1", {"value": "ls"})["content"][0]],
        }

        def build(responses: list) -> Agent:
            agent, _ = make_agent(
                "native", responses, tools=[searched_shell(calls), read, write], strategy=self.searching("auto")
            )
            agent.hooks.add_callback(BeforeToolCallEvent, approve)
            return agent

        def approve(event: BeforeToolCallEvent) -> None:
            if event.interrupt("approve", reason="Run this tool?") != "yes":
                event.cancel_tool = "no"

        agent = build([response])
        first = agent("List the files.")
        snapshot = Snapshot.from_dict(json.loads(json.dumps(agent.take_snapshot(preset="session").to_dict())))
        restored = build([text("done")])
        restored.load_snapshot(snapshot)

        restored([{"interruptResponse": {"interruptId": first.interrupts[0].id, "response": "yes"}}])

        assert calls == ["ls"]

    @pytest.mark.parametrize(
        ("other_capabilities", "runs"),
        [
            ({"deferred_tool_loading": "stubs"}, 1),
            ({"deferred_tool_loading": "native", "reasoning_provider": "openai_responses"}, 0),
        ],
        ids=[
            "runs the call of a model that takes stubs, which gets the load as text",
            "answers the call of another provider's native model with the schema, since it never loaded the tool",
        ],
    )
    def test_after_claudes_search_loaded_a_tool(self, other_capabilities, runs):
        calls: list[str] = []
        searched = searched_shell(calls)
        claude = ConfiguredModelProvider(
            [{"role": "assistant", "content": [SEARCH_RESULT, {"text": "Which directory?"}]}],
            model_info=capabilities("native", reasoning_provider="anthropic"),
        )
        other = ConfiguredModelProvider(
            [tool_use("shell", "shell-1", {"value": "ls"}), text("done")],
            model_info=ModelInfo(capabilities=ModelCapabilities(**other_capabilities)),
        )

        class _FirstThenSecond:
            picked = 0

            async def select(self, context: Any, **kwargs: Any) -> Any:
                self.picked += 1
                return context.candidates[0 if self.picked == 1 else 1]

        agent = Agent(
            model=ModelRouter([claude, other], strategy=_FirstThenSecond()),
            tools=[searched, read, write],
            context_manager={"strategies": [self.searching("auto")]},
            callback_handler=None,
        )

        agent("List the files.")
        agent("The current one.")

        registered = {spec["name"]: spec for spec in agent.tool_registry.get_all_tool_specs()}
        assert other.calls[0]["messages"][1]["content"] == [
            {"text": schema_text(registered["shell"])},
            {"text": "Which directory?"},
        ]
        assert len(calls) == runs

    @pytest.mark.parametrize(
        ("delivery", "search", "warned"),
        [("native", "auto", 1), ("stubs", "auto", 0), ("native", "client", 0)],
        ids=[
            "warns once that the search strategy won't run on a model with its own tool search",
            "does not warn on a model that takes stubs, where the search strategy runs",
            "does not warn under client, where the search strategy runs on every model",
        ],
    )
    def test_warns_about_an_unused_search_strategy(self, delivery, search, warned):
        async def decline(context: Any) -> None:
            return None

        strategy = Offload.defer("tool_specs", {"search": search, "search_strategy": _Strategy(decline)})
        agent, model = make_agent(delivery, [text("one"), text("two")], strategy=strategy)
        # The warning is once per process and model, so each case has a model id no other test uses.
        model_id = f"unused-search-strategy-{delivery}-{search}"
        model.update_config(model_id=model_id)

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("default")
            agent("First.")
            agent("Second.")

        assert [
            str(warning.message) for warning in caught if "search_strategy does not run" in str(warning.message)
        ] == [
            f"model_id=<{model_id}> | search_strategy does not run under search 'auto' on a model with its own tool "
            "search | use search 'client' to run it on every model"
        ] * warned

    def test_keeps_the_config_when_when_sets_conditions(self):
        agent, model = make_agent(
            "native", [text("ok")], strategy=Offload.defer("tool_specs", {"search": "client"}).when(tool_count=1)
        )

        agent("Hi.")

        assert "search_tools" in [spec["name"] for spec in sent_tool_specs(model)[0]]

    def test_rejects_a_search_it_does_not_know(self):
        with pytest.raises(ValueError) as error:
            Offload.defer("tool_specs", {"search": "hosted"})  # type: ignore[typeddict-item]

        assert str(error.value) == "search=\"hosted\" is invalid: expected 'auto', 'client' or 'server'"

    def test_rejects_a_search_that_is_not_json(self):
        strategy = KeywordToolSearchStrategy()

        with pytest.raises(ValueError) as error:
            Offload.defer("tool_specs", {"search": strategy})  # type: ignore[typeddict-item]

        assert (
            str(error.value) == f"search={json.dumps(repr(strategy))} is invalid: expected 'auto', 'client' or 'server'"
        )

    def test_rejects_an_unknown_config_key(self):
        with pytest.raises(ValueError, match='unknown config "searchStrategy": expected search or search_strategy'):
            Offload.defer("tool_specs", {"searchStrategy": _Strategy(None)})  # type: ignore[typeddict-unknown-key]


def test_runs_an_approved_call_on_a_restored_agent_behind_a_router_whose_default_takes_stubs_when_the_providers_search_loaded_the_tool_in_the_same_response():  # noqa: E501
    calls: list[str] = []
    response = {
        "role": "assistant",
        "content": [SEARCH_RESULT, tool_use("shell", "shell-1", {"value": "ls"})["content"][0]],
    }

    def approve(event: BeforeToolCallEvent) -> None:
        if event.interrupt("approve", reason="Run this tool?") != "yes":
            event.cancel_tool = "no"

    def build(responses: list) -> Agent:
        agent, _ = make_agent("native", responses, tools=[searched_shell(calls), read, write], router_default="stubs")
        agent.hooks.add_callback(BeforeToolCallEvent, approve)
        return agent

    agent = build([response])
    first = agent("List the files.")
    snapshot = Snapshot.from_dict(json.loads(json.dumps(agent.take_snapshot(preset="session").to_dict())))
    restored = build([text("done")])
    restored.load_snapshot(snapshot)

    restored([{"interruptResponse": {"interruptId": first.interrupts[0].id, "response": "yes"}}])

    assert calls == ["ls"]


@pytest.mark.parametrize(
    ("deferred_tool_loading", "reasoning_provider", "counted"),
    [
        ("native", "anthropic", lambda spec: spec),
        ("native", "openai_responses", lambda spec: {"name": "shell", "description": "Run shell."}),
        (
            "stubs",
            "anthropic",
            lambda spec: {
                "name": "shell",
                "description": f"Run shell.{STUB_HINT}",
                "inputSchema": {"json": {"type": "object"}},
            },
        ),
    ],
    ids=[
        "in full on a native model of the provider that searched",
        "as still deferred on another provider's native model",
        "as its stub on a model that only got the stub",
    ],
)
@pytest.mark.asyncio
async def test_counts_a_tool_the_providers_search_loaded_when_the_context_manager_measures_the_next_request(
    deferred_tool_loading, reasoning_provider, counted
):
    agent, model = make_agent(
        deferred_tool_loading, [{"role": "assistant", "content": [SEARCH_RESULT, {"text": "Which directory?"}]}]
    )
    model.update_config(model_info=capabilities(deferred_tool_loading, reasoning_provider=reasoning_provider))
    await agent.invoke_async("List the files.")

    with unittest.mock.patch.object(model, "count_tokens", wraps=model.count_tokens) as count_tokens:
        total = await _count_request_tokens(agent, agent.messages)

    call = count_tokens.call_args
    deferred = call.kwargs.get("deferred_tools", frozenset())
    tool_specs = [
        counted(spec)
        if spec["name"] == "shell"
        else {"name": spec["name"], "description": spec["description"]}
        if spec["name"] in deferred
        else spec
        for spec in call.kwargs["tool_specs"]
    ]
    assert total == await counted_with(model, call, tool_specs)


def test_exports_the_search_types_from_strands_context_manager():
    from strands.context_manager import (
        DeferConfig,
        KeywordToolSearchStrategy,
        ToolSearchContext,
        ToolSearchMode,
        ToolSearchStrategy,
    )

    config: DeferConfig = {"search": "client", "search_strategy": KeywordToolSearchStrategy()}
    mode: ToolSearchMode = config["search"]

    assert Offload.defer("tool_specs", config).loader().tool_name == "search_tools"
    assert mode == "client"
    assert ToolSearchContext.__dataclass_fields__.keys() >= {"query", "tools", "limit", "agent"}
    assert "search" in dir(ToolSearchStrategy)
