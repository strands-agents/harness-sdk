"""Execute an authored Python agent; only terminal commands cross the process boundary."""

import ast
import asyncio
import base64
import concurrent.futures
import contextlib
import contextvars
import datetime
import functools
import hashlib
import importlib
import importlib.abc
import importlib.machinery
import importlib.util
import inspect
import json
import logging
import math
import os
import re
import signal
import sys
import threading
import tokenize
import weakref
from decimal import Decimal
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath
from typing import Literal
from uuid import UUID, uuid4

import strands_harness
from botocore.credentials import Credentials
from botocore.exceptions import NoCredentialsError
from botocore.session import Session
from strands import Agent, tool
from strands.event_loop.streaming import stream_messages
from strands.hooks import HookOrder
from strands.hooks.events import (
    AfterInvocationEvent,
    AfterToolsEvent,
    BeforeModelCallEvent,
    BeforeToolCallEvent,
    MessageAddedEvent,
)
from strands.interventions import Deny, InterventionHandler, Proceed
from strands.models import Model
from strands.session import FileSessionManager, S3SessionManager, SnapshotSessionManager
from strands.storage import InMemoryStorage, LocalFileStorage, S3Storage
from strands.storage import storage as storage_types
from strands.tools import PythonAgentTool
from strands.tools.mcp import MCPClient
from strands.types.tools import ToolContext
from strands.vended_memory_stores.file_memory_store import FileMemoryStore
from strands.vended_plugins.context_offloader import ContextOffloader
from strands.vended_plugins.context_offloader import storage as offloader_storage
from strands.vended_plugins.skills import AgentSkills, Skill
from strands_harness import define_harness_agent_config, harness_agent_kwargs_from_config
from strands_harness.defaults import DEFAULT_MODEL

try:
    from strands.middleware import ExecuteToolStage
    from strands.types.events import ToolResultEvent
except ImportError:  # SDK 1.61 and older
    ExecuteToolStage = None
try:
    from strands.tools.structured_output._structured_output_tool import StructuredOutputTool
except ImportError:
    try:  # SDK 1.69 and older
        from strands.tools.structured_output.structured_output_tool import StructuredOutputTool
    except ImportError:
        StructuredOutputTool = None


class TurnCancelled(PermissionError):
    """Answers a question that the user did not answer."""

    def __init__(self):
        super().__init__("The turn was cancelled.")


channel = os.fdopen(3, "w", buffering=1)
commands = os.fdopen(4, encoding="utf-8")
pending_permissions = {}
pending_tools = {}
# Whether the chat is open, once the host has told. Until then nobody can answer.
interactive = None
cancelled = threading.Event()
DROPPED_CALL = "The last run stopped before a tool call that asked for approval had ended. That call may have run."
DROPPED_CALL_OF_CLOSED_CHAT = (
    "The last run stopped while a tool call waited for approval. That call did not finish. "
    "Other calls of that turn may have run."
)
STOPPED_TURN = "The turn stopped here, because the model provider did not accept the credentials."
NO_RESULT = "No result. The run stopped before this call ended. It may have run."
# For each agent, the results of its last tool calls. The SDK adds them to the history only when all of the calls ended.
last_tool_results = weakref.WeakKeyDictionary()
APPROVED_CALL = "_strands_cli_approved_call"
# The agents of the chat itself. Their last hook asks for permission, after the hooks of their plugins.
main_agents = weakref.WeakSet()
# For each agent, the last decision about each tool call id: whether it may run, the call, and whether an intervention asked.
judged_calls = weakref.WeakKeyDictionary()
# For each MCP client whose server did not start, what to tell the user.
missing_servers = weakref.WeakKeyDictionary()
# How long after its start limit a server can take to list its tools or to close.
MCP_GRACE_SECONDS = 5
COMPACT_PRESERVE_RECENT_MESSAGES = 2
SESSION_FOLDER_FILE = "cli-folder.json"
MAX_SAFE_INTEGER = 9_007_199_254_740_991
# Their repr shows the whole value.
PLAIN_TYPES = (
    bytes,
    datetime.date,
    datetime.datetime,
    datetime.time,
    datetime.timedelta,
    Decimal,
    type(Path()),
    PurePosixPath,
    PureWindowsPath,
    UUID,
)


def encode(value):
    if isinstance(value, bytes):
        return {"$bytes": base64.b64encode(value).decode("ascii")}
    raise TypeError(f"Cannot send {type(value).__name__} to the terminal")


def decode(value):
    if set(value) == {"$bytes"}:
        return base64.b64decode(value["$bytes"])
    return value


def describe(value):
    try:
        return str(value) if isinstance(value, PurePath) else repr(value)
    except Exception:
        return f"<{type(value).__name__}>"


def readable(value, parents=()):
    """The value with a description for each part that JSON has no form for."""
    if value is None or isinstance(value, (str, int, bytes)) or (isinstance(value, float) and math.isfinite(value)):
        return value
    if not isinstance(value, (dict, list, tuple)):
        return describe(value)
    if any(parent is value for parent in parents):
        return "..."
    parents = (*parents, value)
    if isinstance(value, dict):
        # A key that only reads like a text key must not hide that one.
        names = sorted(value, key=lambda key: isinstance(key, str))
        return {key if isinstance(key, str) else describe(key): readable(value[key], parents) for key in names}
    return [readable(item, parents) for item in value]


def send(message):
    try:
        text = json.dumps(message, default=encode, allow_nan=False)
    except (TypeError, ValueError):
        text = json.dumps(readable(message), default=encode)
    channel.write(text + "\n")


def emit(event):
    send({"type": "event", "event": event})


def compacted_tokens(reported, estimated_before, estimated_after):
    """Offline token estimates can overcount the system prompt and tool specs by a wide margin, so a
    model-reported size minus the estimated reduction tracks the next reported size more closely."""
    if reported is None or estimated_before is None or estimated_after is None:
        return estimated_after
    return max(0, reported - max(0, estimated_before - estimated_after))


async def estimate_context_categories(context):
    system = context.system_prompt
    estimates = {
        "systemPrompt": await Model.count_tokens(
            context.model,
            [],
            system_prompt=system if isinstance(system, str) else None,
            system_prompt_content=system if isinstance(system, list) else None,
        ),
        "tools": await Model.count_tokens(context.model, [], tool_specs=context.tool_specs),
    }
    grouped = {kind: [] for kind in ("userMessages", "assistantMessages", "toolResults", "injectedContext")}
    last_user = next(
        (index for index in range(len(context.messages) - 1, -1, -1) if context.messages[index]["role"] == "user"),
        -1,
    )
    trailing = max(0, getattr(context, "dynamic_trailing_blocks", 0))
    for index, message in enumerate(context.messages):
        content = message["content"]
        for block_index, block in enumerate(content):
            if index == last_user and block_index >= len(content) - trailing:
                kind = "injectedContext"
            elif "toolResult" in block:
                kind = "toolResults"
            else:
                kind = "assistantMessages" if message["role"] == "assistant" else "userMessages"
            grouped[kind].append({"role": message["role"], "content": [block]})
    for kind, messages in grouped.items():
        estimates[kind] = await Model.count_tokens(context.model, messages)
    return estimates


def context_breakdown(estimates, current_tokens, projected_tokens):
    if estimates is None or any(
        type(value) is not int or value < 0 or value > MAX_SAFE_INTEGER
        for value in (current_tokens, projected_tokens, *estimates.values())
    ):
        return None
    if projected_tokens < current_tokens:
        return None
    total = sum(estimates.values())
    tokens = {
        kind: value * current_tokens // total if total > current_tokens else value
        for kind, value in estimates.items()
    }
    tokens["other"] = current_tokens - sum(tokens.values())
    tokens["assistantMessages"] += projected_tokens - current_tokens
    return {"categories": [{"kind": kind, "tokens": value} for kind, value in tokens.items() if value > 0]}


def context_model_usage(usage):
    if not isinstance(usage, dict) or any(key not in usage for key in ("inputTokens", "outputTokens", "totalTokens")):
        return None
    numeric = {
        key: usage.get(key, 0)
        for key in ("inputTokens", "outputTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens")
    }
    if any(type(value) is not int or value < 0 or value > MAX_SAFE_INTEGER for value in numeric.values()):
        return None
    return numeric if any(numeric.values()) else None


async def authorization_request(event):
    tool_use = event.tool_use
    tool_input = tool_use.get("input", {})
    if not isinstance(tool_input, dict):
        tool_input = {"input": tool_input}
    request = {"type": "authorize", "name": tool_use["name"], "input": tool_input, "pathInWorkspace": False}
    path = tool_input.get("path")
    if isinstance(path, (str, PurePath)):
        try:
            resolved = Path(path).resolve()
            request["pathInWorkspace"] = resolved.is_relative_to(Path.cwd().resolve())
            if tool_use["name"] in ("write", "edit"):
                request["before"] = await event.agent.sandbox.read_text(path)
        except FileNotFoundError:
            if tool_use["name"] == "write":
                request["before"] = ""
        except Exception:
            pass
    return request


async def authorize_tool(event):
    # An intervention that refused the call decided it.
    if event.cancel_tool:
        record(event, False)
    elif (reason := await judge(event)) is not None:
        event.cancel_tool = f"DENIED: {reason}"


async def judge(event):
    """Returns why the call may not run, or None."""
    asked = getattr(event, APPROVED_CALL, None) is not None
    reason = await refusal(authorized(event))
    record(event, reason is None, asked)
    return reason


async def refusal(decision):
    try:
        return None if await decision else "Tool call denied by the user"
    except PermissionError as error:
        return str(error)


def record(event, allowed, asked=False):
    """Remembers the decision for the check right before the tool runs."""
    calls = judged_calls.get(event.agent)
    if calls is None:
        # Outside the chat, only an approval or a refusal says more than that the call may run.
        if ExecuteToolStage is None or not (interactive or asked or not allowed):
            return
        calls = judged_calls[event.agent] = {}
        # Added at the first call, so that it is inside the middleware of the agent's plugins.
        event.agent.add_middleware(ExecuteToolStage, run_judged_call)
    calls[event.tool_use["toolUseId"]] = allowed, final_calls(event), asked


async def run_judged_call(context, run):
    """Hooks and middleware can still change a call after the last gate, so it is compared right before it runs."""
    tool_use = context.tool_use
    reason = await refusal(may_run(context))
    if reason is None:
        async for event in run(context):
            yield event
        return
    content = [{"text": f"DENIED: {reason}"}]
    yield ToolResultEvent({"toolUseId": tool_use["toolUseId"], "status": "error", "content": content})


async def may_run(context):
    event = BeforeToolCallEvent(
        agent=context.agent,
        selected_tool=context.tool,
        tool_use=context.tool_use,
        invocation_state=context.invocation_state,
    )
    allowed, calls, asked = judged_calls[context.agent].get(context.tool_use["toolUseId"], (False, (), False))
    if tool_call_key(event) in calls:
        return allowed
    if asked:
        approve(event, "another call")
    allowed = await authorized(event)
    if context.cancel_signal.is_set():
        raise TurnCancelled
    return allowed


async def authorized(event):
    """Asks for the chat's permission, unless the user approved this same call for an intervention."""
    # The agents inside the SDK only give structured output, which does nothing outside the agent. Its exact class
    # counts, because any other tool can call itself the same.
    if type(event.selected_tool) is StructuredOutputTool:
        return True
    call = tool_call_key(event)
    approved = getattr(event, APPROVED_CALL, None)
    if approved is None:
        if not interactive:
            return True
        allowed = await permission(await authorization_request(event))
    elif approved != call:
        allowed = await confirm_tool(event, "The call changed after you approved it.")
    else:
        # A saved deny rule still refuses it.
        allowed = not interactive or await permission({**await authorization_request(event), "approved": True})
    if not allowed or tool_call_key(event) != call:
        return False
    approve(event, call)
    return True


def approve(event, call):
    # Hook events refuse new attributes, but the approval has to end with the event.
    object.__setattr__(event, APPROVED_CALL, call)


def comparable(value, opaque, parents=()):
    """A form of the value that is the same only for the same value. `opaque` stands in for a value of another kind."""
    kind = type(value)
    if value is None or kind in (str, int, float, bool):
        return value
    if kind in PLAIN_TYPES:
        return [kind.__name__, repr(value)]
    if kind not in (dict, list, tuple, set, frozenset):
        return [kind.__name__, opaque(value)]
    for depth, parent in enumerate(parents):
        if parent is value:
            return ["parent", depth]
    parents = (*parents, value)
    items = value.items() if kind is dict else value
    parts = [comparable(item, opaque, parents) for item in items]
    return [kind.__name__, parts if kind in (list, tuple) else sorted(parts, key=json.dumps)]


def tool_call_key(event, opaque=id):
    tool_input = event.tool_use.get("input")
    if isinstance(tool_input, dict):
        # The SDK takes its own flag out of the input before the tool runs.
        tool_input = {key: value for key, value in tool_input.items() if key != "_background_execution"}
    call = json.dumps(comparable({**event.tool_use, "input": tool_input}, opaque))
    return id(event.selected_tool), hashlib.sha256(call.encode()).hexdigest()


def final_calls(event):
    """The call as the tool will get it. The SDK looks the tool up again if a hook gave the call another name."""
    # An object that cannot be compared can change unseen, so a call with one never counts as the same.
    selected, call = tool_call_key(event, lambda _: str(uuid4()))
    return (selected, call), (id(event.agent.tool_registry.registry.get(event.tool_use["name"])), call)


def intervention_reason(prompt, tool_use):
    """The SDK's human-in-the-loop prompt repeats the tool and its input around the reason."""
    try:
        start, end = f'Approve "{tool_use["name"]}"', f"?\n  Input: {json.dumps(tool_use['input'])}"
    except (TypeError, ValueError):
        return prompt
    if not prompt.startswith(start) or not prompt.endswith(end):
        return prompt
    return prompt[len(start):-len(end)].removeprefix(" \u2014 ") or "The interventions setting asks about this call."


async def confirm_tool(event, reason):
    if interactive:
        return await permission({**await authorization_request(event), "reason": reason})
    call = event.tool_use
    return await ask_client(str(uuid4()), call["name"], call["input"], toolUseId=call["toolUseId"], reason=reason)


async def ask_client(request_id, tool_name, tool_input, **details):
    """Asks through the events of the turn, which the client answers without the chat's permission rules."""
    request = {
        "id": request_id,
        "toolName": tool_name,
        "input": tool_input,
        **details,
        "options": [
            {"id": "allow", "label": "Allow", "kind": "allow_once"},
            {"id": "deny", "label": "Deny", "kind": "reject_once"},
        ],
    }
    return await permission({"id": request_id, "type": "event", "event": {"type": "permission", "request": request}})


async def decide_tool(handler, event, **kwargs):
    action = await decision_of(handler, event, **kwargs)
    if getattr(action, "type", None) == "deny":
        # No later intervention sees the call.
        record(event, False)
    return action


async def decision_of(handler, event, **kwargs):
    """Asks the user where the intervention would pause the agent."""
    action = handler.before_tool_call(event, **kwargs)
    if inspect.isawaitable(action):
        action = await action
    if interactive is None or getattr(action, "type", None) != "confirm" or action.response is not None:
        return action
    try:
        call = tool_call_key(event)
        if not await confirm_tool(event, intervention_reason(action.prompt, event.tool_use)):
            return Deny(reason="Tool call denied by the user")
        if action.evaluate is not None and not action.evaluate(True):
            return Deny(reason=f"The approval check of {handler.name} does not accept a plain yes.")
        approve(event, call)
        return Proceed()
    except TurnCancelled as error:
        return Deny(reason=str(error))
    except Exception as error:
        # The handler's own on_error could let the call run without an answer.
        return Deny(reason=f"The approval failed: {error}")


def asking(handler):
    """Stands in for an intervention, because the methods of a frozen handler cannot be replaced."""

    def overrides(method):
        return getattr(type(handler), method, None) is not getattr(InterventionHandler, method)

    if getattr(handler, "asks_here", False) or not overrides("before_tool_call"):
        return handler
    methods = {
        method: lambda self, event, method=method, **kwargs: getattr(handler, method)(event, **kwargs)
        for method in ("before_invocation", "after_tool_call", "before_model_call", "after_model_call")
        if overrides(method)
    }
    methods["before_tool_call"] = lambda self, event, **kwargs: decide_tool(handler, event, **kwargs)
    attributes = {"name": handler.name, "on_error": handler.on_error, "asks_here": True}
    return type("AskingHandler", (InterventionHandler,), attributes | methods)()


class ToolPermissions(InterventionHandler):
    """Holds subagents to the chat's permissions. Runs after their interventions, so it judges the call that runs."""

    name = "strands-cli:permissions"
    on_error = "deny"

    async def before_tool_call(self, event, **kwargs):
        if interactive is None or event.agent in main_agents:
            return Proceed()
        reason = await judge(event)
        return Proceed() if reason is None else Deny(reason=reason)


def ask_in_every_agent():
    """Makes every agent ask the user: for its interventions, and for the chat's permissions."""
    build = Agent.__init__

    @functools.wraps(build)
    def build_asking(self, *args, interventions=None, **kwargs):
        others = [asking(handler) for handler in interventions or [] if not isinstance(handler, ToolPermissions)]
        build(self, *args, interventions=[*others, ToolPermissions()], **kwargs)

    Agent.__init__ = build_asking


class RenewedCredentials(Credentials):
    """Loads the AWS credentials again after a failure. Clients keep one object for as long as they live."""

    failures = 0

    def __init__(self, loaded, load):
        self._loaded = loaded
        self._load = load
        self._failures = self.failures
        self.method = loaded.method

    def get_frozen_credentials(self):
        if self._failures != RenewedCredentials.failures:
            loaded = self._load()
            if loaded is None:
                raise NoCredentialsError
            self._loaded, self._failures = loaded, RenewedCredentials.failures
        return self._loaded.get_frozen_credentials()

    access_key = property(lambda self: self.get_frozen_credentials().access_key)
    secret_key = property(lambda self: self.get_frozen_credentials().secret_key)
    token = property(lambda self: self.get_frozen_credentials().token)
    account_id = property(lambda self: self.get_frozen_credentials().account_id)


def renew_aws_credentials():
    """botocore reads the AWS files once per session, and waits up to ten minutes after a renewal that failed."""
    get_credentials = Session.get_credentials

    def renewed(self):
        def load():
            session = Session()
            for name, value in self.instance_variables().items():
                session.set_config_variable(name, value)
            # A profile that assumes a role asks for it in this region if it names none.
            session._last_client_region_used = getattr(self, "_last_client_region_used", None)
            return get_credentials(session)

        if self._credentials is None and (loaded := get_credentials(self)):
            self._credentials = RenewedCredentials(loaded, load)
        return self._credentials

    Session.get_credentials = renewed


def limit_mcp_start():
    """The SDK waits without end for a server that never answers, also after its start limit."""
    build, load_tools = MCPClient.__init__, MCPClient.load_tools
    parameters = inspect.signature(build)
    limits = weakref.WeakKeyDictionary()
    silent = weakref.WeakSet()

    @functools.wraps(build)
    def build_limited(self, *args, **kwargs):
        build(self, *args, **kwargs)
        arguments = parameters.bind(self, *args, **kwargs)
        arguments.apply_defaults()
        limits[self] = arguments.arguments["startup_timeout"]

    @functools.wraps(load_tools)
    async def load_limited(self, **kwargs):
        if self in silent:
            return []
        limit = limits[self]
        send({"type": "starting", "seconds": limit})
        loaded = concurrent.futures.Future()
        context = contextvars.copy_context()

        def load():
            try:
                loaded.set_result(context.run(asyncio.run, load_tools(self, **kwargs)))
            except BaseException as error:
                loaded.set_exception(error)

        threading.Thread(target=load, daemon=True).start()
        server = f'The MCP server "{self.client_name}"' if self.client_name else "An MCP server"
        try:
            tools = loaded.result(limit + MCP_GRACE_SECONDS)
        except concurrent.futures.TimeoutError:
            failure = f"{server} did not start within {limit:g} seconds"
            if not self.continue_on_error:
                raise RuntimeError(f"{failure}.") from None
            silent.add(self)
            tools = []
        else:
            failure = f"{server} could not be reached" if self.connection_failed else None
        if failure:
            missing_servers[self] = f"{failure}. The agent runs without its tools."
        return tools

    MCPClient.__init__ = build_limited
    MCPClient.load_tools = load_limited


async def call_host(name, tool_input):
    request_id = str(uuid4())
    future = asyncio.get_running_loop().create_future()
    pending_tools[request_id] = future
    try:
        send({"type": "tool", "id": request_id, "name": name, "input": tool_input})
        return await future
    finally:
        pending_tools.pop(request_id, None)


def host_tool(spec):
    async def call(tool_use, **_):
        ok, text = await call_host(spec["name"], tool_use.get("input", {}))
        return {"toolUseId": tool_use["toolUseId"], "status": "success" if ok else "error", "content": [{"text": text}]}

    return PythonAgentTool(
        spec["name"],
        {"name": spec["name"], "description": spec["description"], "inputSchema": {"json": spec["inputSchema"]}},
        call,
    )


def skills_plugin(agent):
    return next((plugin for plugin in agent._plugin_registry._plugins.values() if isinstance(plugin, AgentSkills)), None)


def extension_skill(spec):
    if "url" not in spec:
        return Skill(**spec)
    try:
        return Skill.from_url(spec["url"])
    except (RuntimeError, ValueError) as error:
        logging.getLogger(__name__).warning("url=<%s> | failed to load skill from URL: %s", spec["url"], error)
        return None


def replace_instructions(agent, instructions):
    if not instructions:
        return
    heading = instructions.split("\n", 1)[0]
    kept = [block for block in agent.system_prompt_content or [] if not block.get("text", "").startswith(heading)]
    agent.system_prompt = [*kept, {"text": instructions}]


def settle(future, value):
    def set_result():
        if future.done():
            return
        if isinstance(value, Exception):
            future.set_exception(value)
        else:
            future.set_result(value)

    # A subagent can wait in the event loop of another thread, which may have ended.
    with contextlib.suppress(RuntimeError):
        future.get_loop().call_soon_threadsafe(set_result)


def stop_asking():
    cancelled.set()
    for future in list(pending_permissions.values()):
        settle(future, TurnCancelled())


def read_commands(loop, queue):
    """Settles approvals outside the event loop, which a tool can block while it waits for another agent."""
    with contextlib.suppress(RuntimeError):
        try:
            for line in commands:
                command = json.loads(line, object_hook=decode)
                if command["type"] in ("cancel", "close"):
                    stop_asking()
                if command["type"] != "permission":
                    loop.call_soon_threadsafe(queue.put_nowait, command)
                elif future := pending_permissions.get(command["requestId"]):
                    error = command.get("error")
                    settle(future, PermissionError(error) if error else command["approved"])
        finally:
            stop_asking()
            loop.call_soon_threadsafe(queue.put_nowait, None)


async def permission(request):
    request_id = request.get("id", str(uuid4()))
    future = asyncio.get_running_loop().create_future()
    pending_permissions[request_id] = future
    try:
        if cancelled.is_set():
            raise TurnCancelled
        send({**request, "id": request_id})
        return await future
    finally:
        pending_permissions.pop(request_id, None)
        # An agent that ends takes its open question with it.
        if future.cancelled() or not future.done():
            with contextlib.suppress(OSError, ValueError):
                send({"type": "withdraw", "id": request_id})


def keep_tool_results(event):
    last_tool_results[event.agent] = event.message["content"]


async def close_dropped_turn(agent, text):
    """Adds the results of a dropped turn to the history, so that the model knows what ran."""
    last = agent.messages[-1] if agent.messages else {"role": "assistant", "content": []}
    ids = [block["toolUse"]["toolUseId"] for block in last["content"] if "toolUse" in block]
    messages = []
    if ids:
        known = {block["toolResult"]["toolUseId"]: block["toolResult"] for block in last_tool_results[agent]}
        missing = {"status": "error", "content": [{"text": NO_RESULT}]}
        content = [{"toolResult": known.get(id) or {"toolUseId": id, **missing}} for id in ids]
        messages.append({"role": "user", "content": content})
    if ids or last["role"] == "user":
        messages.append({"role": "assistant", "content": [{"text": text}]})
    for message in messages:
        agent.messages.append(message)
        # A session that is saved message by message takes them from this event.
        await agent.hooks.invoke_callbacks_async(MessageAddedEvent(agent=agent, message=message))


async def drop_pending_interrupt(agent):
    """Drops a question that a closed or older chat left open. Returns what to tell the user, if there was one."""
    text = DROPPED_CALL if agent in last_tool_results else DROPPED_CALL_OF_CLOSED_CHAT
    last_tool_results.setdefault(agent, [])
    idle = Agent(model=agent.model, callback_handler=None).take_snapshot(include=["interrupt_state"])
    if agent.take_snapshot(include=["interrupt_state"]).data == idle.data:
        return None
    agent.load_snapshot(idle)
    await close_dropped_turn(agent, text)
    return text


def merge_assigned_option(authored, converted, paths, path):
    if any(path == assigned or path.startswith(assigned + ".") for assigned in paths) or not isinstance(converted, dict):
        return converted
    if path == "builtinTools" and isinstance(authored, list):
        authored = {"*": False, **dict.fromkeys(authored, True)}
    merged: dict[str, object] = dict(authored) if isinstance(authored, dict) else {}
    for name in {assigned[len(path) + 1:].split(".")[0] for assigned in paths if assigned.startswith(path + ".")}:
        key = name if name in converted else re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), name)
        merged[key] = merge_assigned_option(merged.get(key), converted.get(key), paths, f"{path}.{name}")
    return merged


def overrides_from_config(partial, authored, assignments):
    if not partial:
        return {}
    config = define_harness_agent_config(partial)
    options = harness_agent_kwargs_from_config(config)
    # These values are normally omitted by the config loader when equal to defaults.
    for key in ("builtinTools", "builtinPlugins", "caching", "description", "instructions"):
        if key in partial:
            options.setdefault(re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), key), config[key])
    aliases = {
        "subagents": "tools",
        "modelModule": "model",
        "memoryStores": "memory",
        "interventionModules": "interventions",
    }
    keys = {aliases.get(key, re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), key)) for key in partial}
    keys.update(partial.get("agentConfig", {}))
    keys.update(partial.get("agentConfigModules", {}))
    for key, empty in {"tools": [], "plugins": [], "mcp_servers": {}, "interventions": None, "sandbox": None}.items():
        if key in keys:
            options.setdefault(key, empty)
    paths = [assignment.split("=", 1)[0] for assignment in assignments]
    for field in partial:
        if field in aliases or field == "agentConfigModules":
            continue
        fields = partial[field] if field == "agentConfig" else [field]
        for name in fields:
            path = f"agentConfig.{name}" if field == "agentConfig" else name
            key = name if field == "agentConfig" else re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), name)
            if key in partial.get("agentConfigModules", {}) or any(
                alias in partial and option == key for alias, option in aliases.items()
            ):
                continue
            if not any(assigned.startswith(path + ".") for assigned in paths):
                continue
            value = authored.get(key)
            if key == "mcp_servers" and isinstance(value, str):
                with open(value) as source:
                    document = json.load(source)
                value = document.get("mcpServers", document)
            options[key] = merge_assigned_option(value, options.get(key), paths, path)
    return {
        key: options[key]
        for key in keys
        if key in options and key not in ("agent_config", "agent_config_modules", "dependencies")
    }


def display_content(block):
    if "text" in block:
        return {"type": "text", "text": block["text"]}
    if "json" in block:
        return {"type": "json", "value": block["json"]}
    for kind in ("image", "document"):
        if kind in block:
            media = block[kind]
            source = media["source"]
            source_type = next(iter(source))
            return {
                "type": kind,
                **{key: value for key, value in media.items() if key != "source"},
                "source": {"type": source_type, source_type: source[source_type]},
            }
    return {"type": "text", "text": str(block)}


def display_messages(agent):
    messages = []
    for message in agent.messages:
        blocks = []
        for block in message["content"]:
            if "text" in block or "toolUse" in block:
                blocks.append(block)
            elif "toolResult" in block:
                result = block["toolResult"]
                blocks.append(
                    {
                        "toolResult": {
                            **result,
                            "content": [
                                value if "text" in value or "json" in value else {"text": "[media]"}
                                for value in result.get("content", [])
                            ],
                        }
                    }
                )
        if blocks:
            usage = message.get("metadata", {}).get("usage")
            metadata = {"metadata": {"usage": usage}} if usage else {}
            messages.append({"role": message["role"], "content": blocks, **metadata})
    return messages


def without_media(content, found):
    """The content with a note such as [image] in place of each block that holds the bytes of media; found gets them."""
    blocks = []
    for block in content:
        kind = next((kind for kind in ("image", "document", "video", "audio") if kind in block), None)
        if kind and "bytes" in block[kind].get("source", {}):
            source = dict(block[kind]["source"])
            data = source.pop("bytes")
            # The same bytes can have another name or format. JSON of the rest only, because the bytes can be megabytes.
            rest = json.dumps({**block, kind: {**block[kind], "source": source}}, default=encode)
            digest = hashlib.sha256(rest.encode())
            digest.update(data)
            media_id = digest.hexdigest()
            found[media_id] = block
            block = {"text": f"[{kind}]", "mediaId": media_id}
        elif "toolResult" in block:
            result = block["toolResult"]
            block = {"toolResult": {**result, "content": without_media(result.get("content", []), found)}}
        blocks.append(block)
    return blocks


def local_storage_paths(storage):
    parts = []
    while isinstance(storage, getattr(storage_types, "_NamespacedStorage", ())):
        prefix = getattr(storage, "_prefix", None)
        if not isinstance(prefix, str):
            return None
        parts.insert(0, prefix)
        storage = getattr(storage, "_storage", None)
    if isinstance(storage, LocalFileStorage):
        directory = getattr(storage, "base_dir", None)
    elif isinstance(storage, offloader_storage.FileStorage):
        directory = getattr(storage, "_artifact_dir", None)
    elif isinstance(storage, (InMemoryStorage, S3Storage, offloader_storage.InMemoryStorage, offloader_storage.S3Storage)):
        return []
    else:
        return None
    if not isinstance(directory, (str, os.PathLike)):
        return None
    return [str(Path(os.fsdecode(directory), *parts).resolve())]


def agent_stash(agent):
    """The context manager's archive, read under whichever name the project's SDK has.

    The SDK comes from the authored project's own environment, where it may predate the rename;
    strands-agents 1.66.0 and earlier only have ``stash``, and reading it on later versions warns.
    """
    context_manager = getattr(agent, "context_manager", None)
    name = "archive" if hasattr(type(context_manager), "archive") else "stash"
    return getattr(context_manager, name, None)


def agent_private_paths(agent):
    """None disables export and watching when private storage cannot be identified."""
    paths = []
    storages = []
    manager = getattr(agent, "_session_manager", None)
    if isinstance(manager, SnapshotSessionManager):
        storages.append(getattr(manager, "_storage", None))
    elif isinstance(manager, FileSessionManager):
        directory = getattr(manager, "storage_dir", None)
        if not isinstance(directory, (str, os.PathLike)):
            return None
        paths.append(str(Path(os.fsdecode(directory)).resolve()))
    elif manager is not None and not isinstance(manager, S3SessionManager):
        return None

    stash = agent_stash(agent)
    if stash is not None:
        base_storage = getattr(stash, "_base_storage", None)
        storage = getattr(stash, "_storage", None)
        base_paths = local_storage_paths(base_storage)
        if base_paths is None or local_storage_paths(storage) is None:
            return None
        if storage is base_storage:
            paths.extend(base_paths)
        elif isinstance(storage, getattr(storage_types, "_NamespacedStorage", ())):
            namespace = getattr(storage, "_prefix", None)
            if not isinstance(namespace, str) or not namespace:
                return None
            # Exclude every session's stash, not just this agent's.
            paths.extend(str(Path(path, namespace.split("/")[0])) for path in base_paths)
        else:
            return None

    plugins = getattr(getattr(agent, "_plugin_registry", None), "_plugins", None)
    if not isinstance(plugins, dict):
        return None
    storages.extend(getattr(plugin, "_storage", None) for plugin in plugins.values() if isinstance(plugin, ContextOffloader))
    memory = getattr(agent, "memory_manager", None)
    if memory is not None:
        stores = getattr(memory, "_stores", None)
        if not isinstance(stores, (list, tuple)):
            return None
        for store in stores:
            if isinstance(store, FileMemoryStore):
                storages.append(getattr(store, "_storage", None))
            else:
                try:
                    from strands.vended_memory_stores.bedrock_knowledge_base import BedrockKnowledgeBaseStore
                except ImportError:
                    return None
                if not isinstance(store, BedrockKnowledgeBaseStore):
                    return None
    for storage in storages:
        local = local_storage_paths(storage)
        if local is None:
            return None
        paths.extend(local)
    return list(dict.fromkeys(paths))


def folder_from(directory):
    try:
        return os.path.relpath(Path.cwd(), Path(directory).resolve())
    except ValueError:  # Another drive on Windows
        return str(Path.cwd())


def record_session_folder(event):
    """What `recordSessionFolder` in `session/sessions.ts` does for a TypeScript agent."""
    manager = event.agent._session_manager
    if not isinstance(manager, SnapshotSessionManager):
        return
    for directory in local_storage_paths(getattr(manager, "_storage", None)) or []:
        path = Path(directory) / manager.session_id / SESSION_FOLDER_FILE
        # Without the record, every folder can continue the session.
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)
            path.write_text(json.dumps({"folder": folder_from(directory)}) + "\n", encoding="utf-8")


def recorded_folder(session):
    with contextlib.suppress(OSError, ValueError, LookupError, TypeError):
        return json.loads((session / SESSION_FOLDER_FILE).read_bytes())["folder"]
    return None


def last_used_session(directory):
    snapshots = directory.glob("*/scopes/agent/*/snapshots/snapshot_latest.json")
    for path in sorted(snapshots, key=lambda path: path.stat().st_mtime, reverse=True):
        session = directory / path.relative_to(directory).parts[0]
        if recorded_folder(session) not in (None, folder_from(directory)):
            continue
        with contextlib.suppress(OSError, ValueError, LookupError, TypeError):
            if json.loads(path.read_bytes())["data"]["messages"]:
                return session.name
    return None


class Runtime:
    def __init__(self, module, command):
        self.module = module
        partial = command.get("overrides", {})
        authored = getattr(module, "_strands_options", {})
        self.options = overrides_from_config(partial, authored, command.get("assignments", []))
        flags = command.get("configFlags", {})
        for key in ("session", "memory"):
            if flags.get(key) == "off":
                self.options[key] = False
            elif flags.get(key) == "on":
                value = self.options.get(key, authored.get(key))
                self.options[key] = True if value is None or value is False else value
            elif flags.get(key) is not None:
                raise ValueError(f"--{key} must be 'on' or 'off'.")
        session = self.options.get("session", authored.get("session", True))
        if flags.get("sessionId") is not None and (session is True or isinstance(session, dict)):
            self.options["session"] = {**(session if isinstance(session, dict) else {}), "id": flags["sessionId"]}
        self.explicit_option_keys = set(self.options)
        self.turned_off_state = getattr(module, "_strands_turned_off_state", [])
        if command.get("devWorkspace"):
            isolated, _ = isolate_dev_options({**authored, **self.options}, Path(command["devWorkspace"]).resolve())
            for key in ("session", "memory"):
                self.options[key] = isolated.get(key, False)
                self.explicit_option_keys.add(key)
        model = self.options.get("model", authored.get("model"))
        if model is None and hasattr(module, "_strands_options"):
            model = DEFAULT_MODEL
        self.source_configuration = (
            {"model": model, "thinking": self.options.get("effort", authored.get("effort", "auto"))}
            if isinstance(model, str)
            else None
        )
        selection = command.get("sourceSelection")
        if (
            self.source_configuration
            and selection
            and selection["source"] == module.__file__
            and selection["configured"] == self.source_configuration
        ):
            for field, option in (("model", "model"), ("thinking", "effort")):
                if selection["selected"][field] != self.source_configuration[field]:
                    self.options[option] = selection["selected"][field]
                    self.explicit_option_keys.add(option)
        session = self.options.get("session", authored.get("session", True))
        session_options = session if isinstance(session, dict) else {}
        self.session_configuration = {
            "sessionId": session_options.get("id"),
            "sessionDir": str(session_options.get("dir", ".agent/sessions")),
        }
        restoration = command.get("restoreSession")
        if restoration and (session is True or isinstance(session, dict)):
            identity = restoration["identity"]
            if restoration["preserve"] or identity["configured"] == self.session_configuration:
                session_options = {
                    "id": identity["sessionId"],
                    "dir": str(Path(identity["sessionDirectory"]).parent),
                }
                self.options["session"] = session_options
                self.explicit_option_keys.add("session")
        if "sessionId" in command and (session is True or isinstance(session, dict)):
            self.options["session"] = {
                **session_options,
                "id": command["sessionId"],
                **(
                    {"dir": str(Path(command["sessionStorageDirectory"]).parent)}
                    if "sessionStorageDirectory" in command
                    else {}
                ),
                **({"dir": str(Path(command["sessionDir"]).parent)} if "sessionDir" in command else {}),
            }
            self.explicit_option_keys.add("session")
        # A reload and a fork name the session they need.
        starting = restoration is None and "sessionId" not in command
        if flags.get("continueSession") and starting and (session is True or isinstance(session, dict)):
            last = last_used_session(Path(self.session_configuration["sessionDir"]) / "session")
            if last:
                self.options["session"] = {**session_options, "id": last}
                self.explicit_option_keys.add("session")
        self.agent: Agent
        self.initial_agent = module.agent
        self.factory = getattr(module, "create_agent", None)
        self.credential_failure = command["credentialFailure"]
        self.mcp_servers = command.get("mcpServers", {})
        self.skill_paths = command.get("skillPaths", []) if self.options.get("skills", authored.get("skills", True)) else []
        self.extension = command.get("extension") or {}
        self.appearance_schema = command.get("appearanceSchema") or {"type": "object"}
        self.reload_requested = False
        self.context_estimates = None
        self.context_usage = None
        self.sent_media = set()

    async def build(self, options, snapshot=None, *, resume=False):
        previous = getattr(self, "agent", self.initial_agent)
        factory_options = {key: options[key] for key in self.explicit_option_keys if key in options}
        if self.initial_agent is not None and not factory_options:
            candidate = self.initial_agent
            self.initial_agent = None
        else:
            if not callable(self.factory):
                raise ValueError(
                    "This source exports an agent instance but not create_agent(**overrides), "
                    "and is not a direct agent = create_harness(...) definition; recreation controls are unavailable."
                )
            manager = getattr(previous, "memory_manager", None)
            if manager:
                await manager.flush()
            self.initial_agent = None
            candidate = self.factory(**factory_options)
        if inspect.isawaitable(candidate):
            candidate = await candidate
        if not isinstance(candidate, Agent):
            raise TypeError("create_harness() must return a Strands Agent")
        try:
            if resume:
                manager = candidate._session_manager
                if not isinstance(manager, SnapshotSessionManager) or not await manager.restore_snapshot(candidate):
                    raise ValueError("No saved Python session was found for this agent.")
            await self.augment(candidate)
            if snapshot:
                candidate.load_snapshot(snapshot)
            await self.save(candidate)
        except Exception:
            await self.cleanup(candidate)
            raise
        self.agent = candidate
        self.options = options
        self.reported_context_tokens = None
        if previous is not None and previous is not candidate:
            await self.cleanup(previous)

    async def augment(self, agent):
        main_agents.add(agent)
        agent.hooks.add_callback(AfterToolsEvent, keep_tool_results)
        agent.hooks.add_callback(AfterInvocationEvent, record_session_folder)
        agent.hooks.add_callback(BeforeToolCallEvent, authorize_tool, order=HookOrder.INTERVENTION_INPUT)
        if interactive and not any(
            spec["name"] == "strands_config" for spec in agent.tool_registry.get_all_tool_specs()
        ):
            agent.tool_registry.process_tools([self.configuration_tool()])
        if self.mcp_servers:
            existing = {getattr(provider, "client_name", None) for provider in agent.tool_registry._tool_providers}
            servers = {name: value for name, value in self.mcp_servers.items() if name not in existing}
            if servers:
                agent.tool_registry.process_tools(
                    MCPClient.load_servers(
                        servers,
                        continue_on_error=True,
                        prefix_with_server_name=True,
                    )
                )
        if self.skill_paths:
            skills = skills_plugin(agent)
            if skills:
                authored_skills = {skill.name: skill for skill in skills.get_available_skills(agent)}
                skills.set_available_skills([*authored_skills.values(), *self.skill_paths])
                await skills.init_agent(agent)
                # Merge resolved skills: the SDK loads filesystem paths after Skill instances.
                skills.set_available_skills(
                    [authored_skills.get(skill.name, skill) for skill in skills.get_available_skills(agent)]
                )
            else:
                agent._plugin_registry.add_and_init(AgentSkills(skills=self.skill_paths))
        await self.extend(agent)
        self.attach_context_capture(agent)

    async def extend(self, agent):
        registered = {spec["name"] for spec in agent.tool_registry.get_all_tool_specs()}
        tools = [host_tool(spec) for spec in self.extension.get("tools", []) if spec["name"] not in registered]
        if tools:
            agent.tool_registry.process_tools(tools)
        added = [skill for spec in self.extension.get("skills", []) if (skill := extension_skill(spec))]
        if added:
            skills = skills_plugin(agent)
            if skills:
                names = {skill.name for skill in added}
                current = [skill for skill in skills.get_available_skills(agent) if skill.name not in names]
                skills.set_available_skills([*current, *added])
                await skills.init_agent(agent)
            else:
                agent._plugin_registry.add_and_init(AgentSkills(skills=added))
        replace_instructions(agent, self.extension.get("instructions", ""))

    def attach_context_capture(self, agent):
        # Python exposes effective model requests only through the optional middleware registry.
        try:
            from strands.middleware import InvokeModelStage
        except ImportError:
            try:
                from strands._middleware import InvokeModelStage
            except ImportError:
                return
        registry = getattr(agent, "_middleware_registry", None)
        add_middleware = getattr(agent, "add_middleware", None) or getattr(registry, "add_middleware", None)
        handlers_by_stage = getattr(registry, "_handlers", None)
        if not callable(add_middleware) or not isinstance(handlers_by_stage, dict):
            return
        capture_ready = False

        def prepare(event):
            nonlocal capture_ready
            if event.agent is not agent:
                return
            self.context_estimates = None
            self.context_usage = None
            capture_ready = False
            handlers = handlers_by_stage.get(InvokeModelStage)
            if not isinstance(handlers, list):
                return
            # Hooks can register request transforms, so observe after every other Wrap handler.
            for index, handler in enumerate(handlers):
                if getattr(handler, "handler", None) is capture:
                    handlers.append(handlers.pop(index))
                    capture_ready = True
                    break

        async def capture(context, next_handler):
            estimates = None
            if context.agent is agent:
                self.context_estimates = None
                self.context_usage = None
                if capture_ready:
                    with contextlib.suppress(Exception):
                        handlers = handlers_by_stage.get(InvokeModelStage)
                        if isinstance(handlers, list) and getattr(handlers[-1], "handler", None) is capture:
                            estimates = await estimate_context_categories(context)
            async for event in next_handler(context):
                if context.agent is agent and "stop" in event:
                    self.context_usage = context_model_usage(event["stop"][2])
                    self.context_estimates = estimates if self.context_usage is not None else None
                yield event

        add_middleware(InvokeModelStage, capture)
        agent.hooks.add_callback(BeforeModelCallEvent, prepare, order=HookOrder.SDK_LAST)

    def configuration_tool(self):
        runtime = self

        @tool(name="strands_config", context=True)
        async def strands_config(
            action: Literal["inspect", "apply", "appearance"],
            tool_context: ToolContext,
            revision: int | None = None,
            appearance: dict | None = None,
        ) -> str:
            """Inspect this source-backed agent, apply source edits by reloading it after the current turn, or change how
            this chat looks: theme, transcript spacing, animations, reasoning, and tool output. An appearance change takes
            effect and is saved at once, without apply; make one only when the user asks. Text size is set in the terminal.
            You cannot change permissions, workspace trust, telemetry, credentials, discovery, updates, or agent messaging.
            The user controls those through /settings, /setup, and /permissions.

            Args:
                action: Inspect the active source, apply edits made to it, or read or change the appearance.
                revision: The revision returned by inspect; required when applying.
                appearance: The appearance settings to change.
            """
            if action == "appearance":
                if tool_context.agent is not runtime.agent:
                    raise ValueError("Only the main conversation agent can change the appearance.")
                ok, text = await call_host("strands_config", appearance)
                if not ok:
                    raise ValueError(text)
                return text
            if appearance:
                raise ValueError('Nothing was changed: send appearance in its own call, with action "appearance".')
            if action == "inspect":
                return json.dumps(
                    {
                        "revision": 0,
                        "target": {"source": runtime.module.__file__},
                        "runtime": {
                            "name": runtime.agent.name,
                            "model": runtime.agent.model.get_config().get("model_id"),
                            "tools": [spec["name"] for spec in runtime.agent.tool_registry.get_all_tool_specs()],
                        },
                    }
                )
            if revision != 0:
                raise ValueError("Inspect the source before applying it, then pass revision 0.")
            runtime.reload_requested = True
            return (
                "Source reload requested. Reload pending until this turn finishes; the conversation will be preserved."
            )

        # The settings the panel has, so the two cannot differ.
        strands_config.tool_spec["inputSchema"]["json"]["properties"]["appearance"] = self.appearance_schema
        return strands_config

    async def cleanup(self, agent):
        with contextlib.suppress(Exception):
            await agent.shutdown_async()
        with contextlib.suppress(Exception):
            agent.cleanup()

    async def save(self, agent=None):
        agent = self.agent if agent is None else agent
        manager = agent._session_manager
        if isinstance(manager, SnapshotSessionManager):
            await manager.save_snapshot(agent, is_latest=True)

    def context_window(self):
        tokens = self.agent.model.context_window_limit
        return tokens if tokens and tokens > 0 else None

    def state(self):
        model = self.options.get("model")
        model_specifier = self.options.get(
            "model", self.source_configuration["model"] if self.source_configuration else None
        )
        thinking = self.options.get(
            "effort", self.source_configuration["thinking"] if self.source_configuration else "auto"
        )
        if not isinstance(model, str):
            model = str(self.agent.model.get_config().get("model_id", type(self.agent.model).__name__))
        manager = self.agent._session_manager
        session_id = manager.session_id if isinstance(manager, SnapshotSessionManager) else None
        storage = getattr(manager, "_storage", None) if isinstance(manager, SnapshotSessionManager) else None
        session_paths = local_storage_paths(storage)
        session_directory = session_paths[0] if session_paths else None
        managed_session = session_directory is not None
        skills = skills_plugin(self.agent)
        active = skills.get_activated_skills(self.agent) if skills else []
        # The chat keeps a copy, so that it can reload the agent after this process has stopped.
        # It gets media only once, because reading it again after each turn would freeze the chat.
        conversation = None
        media = {}
        with contextlib.suppress(TypeError, ValueError):
            conversation = self.conversation(media)
        new_media = {
            key: json.dumps(block, default=encode) for key, block in media.items() if key not in self.sent_media
        }
        self.sent_media = set(media)
        return {
            "name": self.agent.name or "Agent",
            **({"conversation": conversation} if conversation else {}),
            "media": {key: new_media.get(key) for key in media},
            "reconstructable": callable(self.factory),
            "description": self.agent.description or "",
            "model": model,
            **({"contextWindowInfo": {"tokens": window}} if (window := self.context_window()) else {}),
            **({"modelSpecifier": model_specifier} if isinstance(model_specifier, str) else {}),
            "thinking": thinking,
            **(
                {
                    "sourceSelection": {
                        "source": self.module.__file__,
                        "configured": self.source_configuration,
                        "selected": {
                            "model": model_specifier,
                            "thinking": thinking,
                        },
                    }
                }
                if self.source_configuration
                else {}
            ),
            **({"sessionId": session_id} if session_id else {}),
            "sessionDirectory": session_directory or str(Path(self.session_configuration["sessionDir"]).resolve()),
            **(
                {
                    "session": {
                        "sessionId": session_id,
                        "sessionDirectory": session_directory,
                        "workspace": str(Path.cwd()),
                        "configured": self.session_configuration,
                    }
                }
                if managed_session
                else {}
            ),
            "messages": display_messages(self.agent),
            "privatePaths": agent_private_paths(self.agent),
            "turnedOffState": self.turned_off_state,
            "missingServers": list(missing_servers.values()),
            "tools": [
                {"name": spec["name"], "description": spec.get("description", "")}
                for spec in self.agent.tool_registry.get_all_tool_specs()
            ],
            "skills": [
                {
                    "name": skill.name,
                    "description": skill.description,
                    "instructions": skill.instructions,
                    "active": skill.name in active,
                }
                for skill in skills.get_available_skills(self.agent)
            ]
            if skills
            else [],
        }

    def conversation(self, media=None):
        snapshot = self.agent.take_snapshot(include=["messages", "state", "conversation_manager_state"])
        if media is not None:
            for message in snapshot.data["messages"]:
                message["content"] = without_media(message["content"], media)
        return json.dumps(
            {
                "scope": snapshot.scope,
                "schemaVersion": snapshot.schema_version,
                "createdAt": snapshot.created_at,
                "data": snapshot.data,
                "appData": {},
            },
            default=encode,
        )

    def result(self, result, *, reload=False):
        send({"type": "result", "result": result, "state": self.state(), "reload": reload})

    async def estimate_context_tokens(self):
        try:
            return await self.agent.model.count_tokens(
                self.agent.messages,
                tool_specs=self.agent.tool_registry.get_all_tool_specs(),
                system_prompt=self.agent.system_prompt,
                system_prompt_content=self.agent.system_prompt_content,
            )
        except Exception:
            # The meter stays empty until the next model response reports usage.
            return None

    async def compact(self):
        from strands.agent.conversation_manager import SummarizingConversationManager

        if len(self.agent.messages) <= COMPACT_PRESERVE_RECENT_MESSAGES:
            return None
        before = [id(message) for message in self.agent.messages]
        estimated_before = await self.estimate_context_tokens()
        manager = SummarizingConversationManager(
            summary_ratio=0.8, preserve_recent_messages=COMPACT_PRESERVE_RECENT_MESSAGES
        )
        await asyncio.to_thread(manager.reduce_context, self.agent)
        # A proactive reduce_context logs summarization failures instead of raising.
        if [id(message) for message in self.agent.messages] == before:
            raise RuntimeError("The model did not return a usable summary. Try /compact again.")
        await self.save()
        self.reported_context_tokens = compacted_tokens(
            self.reported_context_tokens, estimated_before, await self.estimate_context_tokens()
        )
        context = {
            "currentTokens": self.reported_context_tokens,
            "contextWindow": self.context_window(),
        }
        return {key: value for key, value in context.items() if value is not None}

    async def answer_quick_question(self, prompt, stop, on_text):
        """Answers from a copy of the conversation, also during a turn."""
        agent = self.agent
        if getattr(agent.model, "stateful", False):
            raise RuntimeError(
                "This model keeps the conversation at its provider, so it cannot answer a question beside it."
            )
        messages = list(agent.messages)
        opened = messages.pop()["content"] if messages and messages[-1]["role"] == "user" else []
        messages.append({"role": "user", "content": [*opened, {"text": prompt}]})
        # A model that calls a tool all the same is asked again without them.
        for tool_specs in (agent.tool_registry.get_all_tool_specs(), []):
            text, stop_reason = "", None
            async for event in stream_messages(
                agent.model,
                agent.system_prompt,
                messages,
                tool_specs,
                system_prompt_content=agent.system_prompt_content,
                cancel_signal=stop,
            ):
                if isinstance(event.get("data"), str):
                    text += event["data"]
                    on_text(text)
                if "stop" in event:
                    stop_reason = event["stop"][0]
            if stop_reason != "tool_use":
                break
        if not text.strip():
            raise RuntimeError("The model gave no answer. Ask again with /qq.")
        return text

    async def quick_question(self, command, stop):
        reply = {"type": "quickAnswer", "id": command["id"]}
        try:
            text = await self.answer_quick_question(
                command["prompt"], stop, lambda text: send({**reply, "text": text})
            )
            send({**reply, "text": text, "done": True})
        except Exception as error:
            if not stop.is_set():
                RenewedCredentials.failures += 1
            send({**reply, "error": str(error)})

    async def close_cancelled(self, answer):
        """The SDK drops an answer that is cut off, so the part that the user has read goes in as its last message."""
        messages = self.agent.messages
        if messages[-1]["role"] == "user":
            text = f"{answer.rstrip()}\n\n[Cancelled by user]" if answer.strip() else "Cancelled by user"
            messages.append({"role": "assistant", "content": [{"text": text}]})
            await self.save()

    async def turn(self, prompt):
        cancelled.clear()
        self.reload_requested = False
        self.context_estimates = None
        self.context_usage = None
        try:
            if dropped := await drop_pending_interrupt(self.agent):
                emit({"type": "notice", "text": dropped})
        except Exception as error:
            send({"type": "error", "message": f"This session still waits for an approval from an earlier run: {error}"})
            return
        snapshot = self.agent.take_snapshot(preset="session")
        history = list(self.agent.messages)
        answer = ""
        usage_before = dict(self.agent.event_loop_metrics.accumulated_usage)
        emitted_tool_results = set()
        try:
            while True:
                result = None
                async for event in self.agent.stream_async(prompt, cancel_signal=cancelled):
                    if isinstance(event.get("data"), str):
                        answer += event["data"]
                        emit({"type": "textDelta", "text": event["data"]})
                    if event.get("reasoningText"):
                        emit({"type": "reasoningDelta", "text": event["reasoningText"]})
                    if "message" in event:
                        answer = ""
                    tool_results = [event["tool_result"]] if event.get("tool_result") else []
                    for block in event.get("message", {}).get("content", []):
                        if "toolUse" in block:
                            emit({"type": "toolStart", **block["toolUse"]})
                        elif "toolResult" in block:
                            tool_results.append(block["toolResult"])
                        elif "image" in block or "document" in block:
                            emit({"type": "media", "content": display_content(block)})
                    for tool_result in tool_results:
                        if tool_result["toolUseId"] in emitted_tool_results:
                            continue
                        emitted_tool_results.add(tool_result["toolUseId"])
                        emit(
                            {
                                "type": "toolResult",
                                "toolUseId": tool_result["toolUseId"],
                                "status": tool_result["status"],
                                "content": [display_content(block) for block in tool_result.get("content", [])],
                            }
                        )
                    if "result" in event:
                        result = event["result"]
                if result is None:
                    raise RuntimeError("The Python agent finished without a result")
                if result.stop_reason != "interrupt" or not result.interrupts:
                    self.reported_context_tokens = (
                        result.projected_context_size
                        if result.projected_context_size is not None
                        else result.context_size
                    )
                    context = {
                        "currentTokens": result.context_size,
                        "projectedTokens": result.projected_context_size,
                        "contextWindow": self.context_window(),
                    }
                    invocations = getattr(result.metrics, "agent_invocations", [])
                    cycles = getattr(invocations[-1], "cycles", []) if invocations else []
                    latest_usage = context_model_usage(getattr(cycles[-1], "usage", None)) if cycles else None
                    breakdown = context_breakdown(
                        self.context_estimates if self.context_usage == latest_usage else None,
                        result.context_size,
                        result.projected_context_size,
                    )
                    if breakdown is not None:
                        context["breakdown"] = breakdown
                    self.result(
                        {
                            "stopReason": result.stop_reason,
                            "finalText": str(result),
                            "context": {key: value for key, value in context.items() if value is not None},
                            "usage": {
                                "cacheReadInputTokens": 0,
                                "cacheWriteInputTokens": 0,
                                **{
                                    key: value - usage_before.get(key, 0)
                                    for key, value in result.metrics.accumulated_usage.items()
                                },
                            },
                        },
                        reload=self.reload_requested and not cancelled.is_set(),
                    )
                    return
                prompt = []
                for interrupt in result.interrupts:
                    approved = await ask_client(interrupt.id, interrupt.name, interrupt.reason)
                    prompt.append({"interruptResponse": {"interruptId": interrupt.id, "response": approved}})
        except (asyncio.CancelledError, TurnCancelled):
            known = {id(message) for message in history}
            taken = any(id(message) not in known for message in self.agent.messages)
            if taken:
                # A second cancel must not take the place of the result.
                with contextlib.suppress(asyncio.CancelledError):
                    await self.close_cancelled(answer)
            self.result({"stopReason": "cancelled", "inputDropped": not taken})
        except Exception as error:
            RenewedCredentials.failures += 1
            known = {id(message) for message in history}
            finished = any(
                message["role"] == "assistant" and id(message) not in known for message in self.agent.messages
            )
            if finished and re.search(self.credential_failure, str(error), re.IGNORECASE):
                await close_dropped_turn(self.agent, STOPPED_TURN)
                await self.save()
                send({"type": "error", "message": str(error), "state": self.state()})
                return
            try:
                self.agent.load_snapshot(snapshot)
                await self.save()
            except Exception as rollback_error:
                send({"type": "error", "message": f"{error}; could not restore session: {rollback_error}"})
                return
            send({"type": "error", "message": str(error)})
        finally:
            self.reload_requested = False
            # Background agents go on after a cancel, and can ask again.
            cancelled.clear()

    async def command(self, command):
        kind = command["type"]
        if kind == "conversation":
            from strands.types import Snapshot

            snapshot = command.get("snapshot")
            if snapshot:
                data = snapshot["data"]
                if not command.get("preserveReasoning"):
                    for message in data["messages"]:
                        message["content"] = [block for block in message["content"] if "reasoningContent" not in block]
                    data["messages"] = [message for message in data["messages"] if message["content"]]
                self.agent.load_snapshot(
                    Snapshot(scope="agent", schema_version=snapshot["schemaVersion"], data=data, app_data={})
                )
                await self.save()
                self.result({"stopReason": "restored"})
            else:
                manager = getattr(self.agent, "memory_manager", None)
                if manager:
                    await manager.flush()
                self.result({"stopReason": "snapshot", "finalText": self.conversation()})
        elif kind == "reload-failed":
            self.agent.messages.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "text": (
                                "The harness setup result: source reload failed. "
                                "The previous agent remains active.\n"
                                f"Reason: {command['message']}\n"
                                "Correct the source and use strands_config apply to retry."
                            )
                        }
                    ],
                }
            )
            await self.save()
            self.result({"stopReason": "recorded"})
        elif kind == "snapshot":
            snapshot = self.agent.take_snapshot(preset="session").to_dict()
            self.result({"stopReason": "snapshot", "finalText": json.dumps(snapshot, default=encode)})
        elif kind == "stash":
            stash = agent_stash(self.agent)
            entries = await stash.take_snapshot() if stash is not None else {}
            self.result({"stopReason": "stash", "finalText": json.dumps(entries, default=encode)})
        elif kind == "seed":
            from strands.types import Snapshot

            self.agent.load_snapshot(Snapshot.from_dict(json.loads(command["snapshot"], object_hook=decode)))
            stash = agent_stash(self.agent)
            if stash is not None and command.get("stash"):
                # A fork has its own session id, so the refs in its copied messages resolve only against a
                # copy of the source's stash.
                await stash.load_snapshot(json.loads(command["stash"], object_hook=decode))
            await self.save()
            self.result({"stopReason": "seeded"})
        elif kind == "reset":
            options = dict(self.options)
            if "model" in command:
                options["model"] = command["model"]
                self.explicit_option_keys.add("model")
            if "thinking" in command:
                options["effort"] = command["thinking"]
                self.explicit_option_keys.add("effort")
            session = options.get("session", getattr(self.module, "_strands_options", {}).get("session", True))
            if "sessionId" in command and (session is True or isinstance(session, dict)):
                options["session"] = {**(session if isinstance(session, dict) else {}), "id": command["sessionId"]}
                self.explicit_option_keys.add("session")
            snapshot = None if command.get("clear") else self.agent.take_snapshot(preset="session")
            await self.build(options, snapshot)
            self.result({"stopReason": "reset"})
        elif kind == "compact":
            context = await self.compact()
            if context is None:
                self.result({"stopReason": "unchanged"})
            else:
                self.result({"stopReason": "compacted", "context": context})
        elif kind == "skill":
            skills = skills_plugin(self.agent)
            if not skills:
                raise ValueError("This agent has no skills")
            content = await skills.skills(
                skill_name=command["name"],
                tool_context=ToolContext(
                    tool_use={"toolUseId": str(uuid4()), "name": "skills", "input": {}},
                    agent=self.agent,
                    invocation_state={},
                ),
            )
            await self.save()
            self.result({"stopReason": "activated", "finalText": content})
        else:
            raise ValueError(f"Unknown terminal command: {kind}")


class ProjectSourceLoader(importlib.machinery.SourceFileLoader):
    def get_code(self, fullname):
        # Same-size edits within one second can leave timestamp-based bytecode valid.
        return self.source_to_code(self.get_data(self.path), self.path)


class ProjectImports(importlib.abc.MetaPathFinder):
    def __init__(self, root):
        self.root = root

    def find_spec(self, fullname, path=None, target=None):
        spec = importlib.machinery.PathFinder.find_spec(fullname, path)
        if spec is not None and isinstance(spec.loader, importlib.machinery.SourceFileLoader):
            source = Path(spec.loader.path).resolve()
            if source.is_relative_to(self.root) and ".venv" not in source.relative_to(self.root).parts:
                spec.loader = ProjectSourceLoader(fullname, str(source))
                return spec


def direct_harness_assignment(entrypoint, aliases=False):
    with tokenize.open(entrypoint) as source:
        tree = ast.parse(source.read(), filename=str(entrypoint))
    constructors = {"create_harness"}
    namespaces = set()
    for node in tree.body if aliases else ():
        if isinstance(node, ast.ImportFrom) and node.module == "strands_harness" and not node.level:
            constructors.update(alias.asname or alias.name for alias in node.names if alias.name == "create_harness")
        elif isinstance(node, ast.Import):
            namespaces.update(alias.asname or alias.name for alias in node.names if alias.name == "strands_harness")

    def constructs(function):
        if isinstance(function, ast.Name):
            return function.id in constructors
        return (
            isinstance(function, ast.Attribute)
            and function.attr == "create_harness"
            and isinstance(function.value, ast.Name)
            and function.value.id in namespaces
        )

    return any(
        isinstance(node, (ast.Assign, ast.AnnAssign))
        and (
            any(isinstance(target, ast.Name) and target.id == "agent" for target in node.targets)
            if isinstance(node, ast.Assign)
            else isinstance(node.target, ast.Name) and node.target.id == "agent"
        )
        and isinstance(node.value, ast.Call)
        and constructs(node.value.func)
        for node in tree.body
    )


def isolate_dev_options(options, root):
    result = dict(options)
    turned_off = []
    for key, directory in (("session", "sessions"), ("memory", "memory")):
        configured = options.get(key, True)
        manager = options.get(f"{key}_manager")
        custom = (
            manager is not None
            or (configured not in (True, False, None) and not isinstance(configured, dict))
            or (isinstance(configured, dict) and bool(configured.get("stores")))
        )
        if custom:
            turned_off.append(key)
            result[key] = False
            if manager is not None:
                result[f"{key}_manager"] = None
        elif configured is not False and configured is not None:
            result[key] = {
                **(configured if isinstance(configured, dict) else {}),
                "dir": str(root / ".strands" / "state" / directory),
            }
    if options.get("storage") is not None:
        turned_off.append("storage")
        result["storage"] = None
    return result, turned_off


def installed_project_module(entrypoint, root):
    parts = list(entrypoint.relative_to(root).with_suffix("").parts)
    for index in range(1, len(parts) - 1):
        name = parts[index]
        if not name.isidentifier():
            continue
        spec = importlib.machinery.PathFinder.find_spec(name)
        if spec is None:
            continue
        expected = root.joinpath(*parts[: index + 1]).resolve()
        locations = spec.submodule_search_locations or []
        if any(Path(location).resolve() == expected for location in locations):
            return ".".join(parts[index:])
    return None


def rebuild_with_window(create, authored_window, created_window):
    """A `create_agent` that repeats the window that the source set on the model after `create_harness()` returned."""

    def create_agent(**overrides):
        agent = create(**overrides)
        window = agent.model.context_window_limit
        # Another model can have a smaller window.
        limit = authored_window if window == created_window else min(authored_window, window or authored_window)
        agent.model.update_config(context_window_limit=limit)
        return agent

    return create_agent


def load_project(entrypoint, root, dev_root=None):
    sys.meta_path.insert(0, ProjectImports(root))
    sys.path[:0] = [str(root), str(entrypoint.parent)]
    relative = entrypoint.relative_to(root)
    module_parts = list(relative.with_suffix("").parts)
    if module_parts[-1] == "__init__":
        module_parts.pop()
    packaged = bool(module_parts) and all(
        (root.joinpath(*module_parts[:index], "__init__.py")).is_file() for index in range(1, len(module_parts))
    )
    installed_name = installed_project_module(entrypoint, root) if not packaged and dev_root is not None else None
    captured = []
    original_create_harness = strands_harness.create_harness

    def capture_create_harness(*args, **options):
        turned_off = []
        if dev_root is not None:
            options, turned_off = isolate_dev_options(options, dev_root)
        agent = original_create_harness(*args, **options)
        if captured is not None:
            create = functools.partial(original_create_harness, *args, **options)
            captured.append((agent, create, options, turned_off, agent.model, agent.model.context_window_limit))
        return agent

    strands_harness.create_harness = capture_create_harness
    try:
        if packaged or installed_name:
            module = importlib.import_module(installed_name or ".".join(module_parts))
        else:
            spec = importlib.util.spec_from_file_location(f"harness_project_agent_{uuid4().hex}", entrypoint)
            if spec is None or spec.loader is None:
                raise RuntimeError(f"Cannot load Python agent from {entrypoint}")
            module = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = module
            spec.loader.exec_module(module)
    finally:
        strands_harness.create_harness = original_create_harness
    agent = getattr(module, "agent", None)
    if not isinstance(agent, Agent):
        raise TypeError('Export a Strands Agent as "agent".')
    construction = next((fields for candidate, *fields in captured if candidate is agent), None)
    captured = None
    if construction is None:
        return module
    create, module._strands_options, module._strands_turned_off_state, created_model, created_window = construction
    if not callable(getattr(module, "create_agent", None)) and direct_harness_assignment(
        entrypoint, aliases=dev_root is not None
    ):
        window = agent.model.context_window_limit
        # The window of a model that the source put in its place belongs to that model.
        limited = agent.model is created_model and window != created_window
        module.create_agent = rebuild_with_window(create, window, created_window) if limited else create
    return module


async def main():
    dev_root = Path(sys.argv[3]).resolve() if len(sys.argv) > 3 else None
    ask_in_every_agent()
    renew_aws_credentials()
    limit_mcp_start()
    module = load_project(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), dev_root)
    command = json.loads(await asyncio.to_thread(commands.readline))
    global interactive
    interactive = command.get("interactive", False)
    runtime = Runtime(module, command)
    await runtime.build(runtime.options, resume=command.get("resume", False))
    send({"type": "ready", "state": runtime.state()})
    # Ctrl+C reaches the whole process group. The host answers it with a cancel.
    signal.signal(signal.SIGINT, lambda *_: None)
    queue = asyncio.Queue()
    threading.Thread(target=read_commands, args=(asyncio.get_running_loop(), queue), daemon=True).start()
    running = None
    # The questions beside the turn: their tasks, and what stops each one.
    questions = {}
    try:
        while command := await queue.get():
            kind = command["type"]
            if kind == "toolResult":
                future = pending_tools.get(command["id"])
                if future and not future.done():
                    future.set_result((command["ok"], command["text"]))
            elif kind == "quickQuestion":
                stop = threading.Event()
                task = asyncio.create_task(runtime.quick_question(command, stop))
                questions[command["id"]] = (task, stop)
                task.add_done_callback(lambda _, id=command["id"]: questions.pop(id))
            elif kind == "cancelQuickQuestion":
                if command["id"] in questions:
                    questions[command["id"]][1].set()
            elif kind in ("cancel", "close"):
                # Again, because a turn that started in the meantime has cleared the signal.
                stop_asking()
                if kind == "close":
                    break
                if running and not running.done():
                    running.cancel()
                else:
                    cancelled.clear()
            elif running and not running.done():
                send({"type": "error", "message": "The Python agent is busy"})
            elif kind == "prompt":
                running = asyncio.create_task(runtime.turn(command["prompt"]))
                # A task that is cancelled before it starts never answers, so let it reach the code that does.
                await asyncio.sleep(0)
            else:
                try:
                    await runtime.command(command)
                except Exception as error:
                    RenewedCredentials.failures += 1
                    send({"type": "error", "message": str(error)})
            del command
    finally:
        if running and not running.done():
            running.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await running
        for task, stop in list(questions.values()):
            stop.set()
            task.cancel()
        # A question that is still open in another thread would keep this process alive.
        stop_asking()
        await runtime.cleanup(runtime.agent)


try:
    asyncio.run(main())
except Exception as error:
    send({"type": "error", "message": str(error)})
    sys.exit(1)
