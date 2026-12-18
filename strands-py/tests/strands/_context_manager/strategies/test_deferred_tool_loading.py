import json
import logging
import unittest.mock
import warnings
from typing import Any

import pydantic
import pytest

from strands import Agent, tool
from strands._context_manager.strategies.offload import Offload
from strands._context_manager.types import ContextState
from strands.hooks import BeforeToolCallEvent
from strands.models import ModelCapabilities, ModelInfo, ModelLimits, ModelRouter
from strands.models._model_proxy import _count_request_tokens
from strands.models.model import _heuristic_estimate_json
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
SCHEMA_TOKENS = 3 * _heuristic_estimate_json(shell.tool_spec["inputSchema"]["json"])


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
        (
            ["nope", "retrieve_context", "other"],
            "retrieve_context is shown in full, so call it directly; nope, other are not tools",
        ),
    ],
    ids=["a name that is not a tool", "a tool shown in full", "both"],
)
def test_loads_nothing_when_the_call_asks_for(names, reason):
    agent, _ = make_agent("native", [tool_use("load_tools", "load-1", {"names": names}), text("done")])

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
            lambda spec: {**spec, "inputSchema": {"json": {"type": "object"}}},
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
    assert count_tokens.call_args.kwargs["tool_specs"] == tool_specs
    assert counted == await model.count_tokens([], tool_specs, agent.system_prompt)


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


def test_sends_every_spec_without_the_loader_on_a_model_that_can_not_defer_tools():
    agent, model = make_agent("unsupported", [text("ok")])
    model.update_config(model_id="never-defers")

    with pytest.warns(UserWarning) as caught:
        agent("Hi.")

    assert deferred_names(model) == []
    assert "load_tools" not in [spec["name"] for spec in sent_tool_specs(model)[0]]
    assert "model_id=<never-defers> | model or its config can not defer tool schemas | sending every tool spec" in [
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
