"""Handle to the request an agent call belongs to, carrying its limits and usage."""

from __future__ import annotations

import inspect
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from typing_extensions import Required

from ..types.agent import _LIMITS_KEYS, Limits
from ..types.event_loop import StopReason, Usage

if TYPE_CHECKING:
    from opentelemetry.trace import Span

    from ..types.agent import LocalAgent


class InvocationContextUsage(Usage):
    """What the work in an :class:`InvocationContext` has used.

    Its turns and the token usage of every model call, including nested and auxiliary calls. The token keys
    keep the provider casing of :class:`~strands.types.event_loop.Usage`.

    Attributes:
        turns_taken: Turns taken in the context, including its nested calls.
    """

    turns_taken: Required[int]


@dataclass(frozen=True, kw_only=True)
class ModelUsage:
    """Token usage of one model in a request.

    Attributes:
        provider_name: Name of the model's provider. For the SDK's own model classes it is one of
            ``anthropic``, ``bedrock``, ``google``, ``litellm``, ``llamaapi``, ``llamacpp``, ``mistral``,
            ``ollama``, ``openai``, ``sagemaker``, or ``writer``. A decision model reports the provider name
            from its own metadata, or its wrapped model's name when it has one. ``None`` when the SDK cannot
            tell. Existing names do not change, more may be added, and a ``None`` may later get a name. It is
            not the OpenTelemetry provider value.
        model_id: The model id the calls were made with, or the endpoint name for a SageMaker model; ``None``
            when not known.
        usage: The summed usage of every call to this model.
    """

    provider_name: str | None
    model_id: str | None
    usage: Usage = field(hash=False)


# Contexts are shared across threads: sync tools, and the agents they call, run on worker threads.
_usage_lock = threading.Lock()


class InvocationContext:
    """Handle to the request an object belongs to.

    A top-level ``invoke_async()`` / ``stream_async()`` call starts a request, and the SDK
    attaches its handle to the hook events, tool contexts, and extension points it hands out
    and to the call's result. Pass it as ``invocation_context`` to a later call to run that
    call as a nested call in the same request, sharing its limits and usage, for example to
    continue a previous call's budget.

    Every nested call that joins the request shares one instance. A nested call that sets its
    own ``limits``, and an auxiliary call, get a child instance instead. A child adds its usage
    to its parent; a nested call's child is also bound by the parent's limits, while no limits
    apply to an auxiliary call.

    Note:
        Only the SDK creates instances; pass ``limits=`` to a top-level call to start a limited
        request. Treat ``usage`` as read-only: mutating it is unsupported.
    """

    _limits: Limits | None
    _parent: InvocationContext | None
    _auxiliary: bool
    _source: str | None
    _host_agent: LocalAgent | None
    _usage: InvocationContextUsage
    _usage_by_model: dict[tuple[str | None, str | None], Usage]
    _structured_output_failures: int

    def __init__(self) -> None:
        """Reject direct construction.

        Raises:
            TypeError: Always; the SDK creates every instance.
        """
        raise TypeError("InvocationContext is created by the SDK; pass limits= to a top-level call instead")

    @property
    def usage(self) -> InvocationContextUsage:
        """What the work in this context has used so far.

        It keeps growing while that work runs, including background tasks the request started.
        """
        return self._usage

    @property
    def usage_by_model(self) -> list[ModelUsage]:
        """The token usage in :attr:`usage`, split by the model that produced it.

        One record per distinct ``(provider_name, model_id)``, in the order they first recorded usage. Each is
        a snapshot taken when this property is read. Their token counts add up to :attr:`usage`. Usage whose
        model is not known is under a record whose ``provider_name`` and ``model_id`` are ``None``.
        """
        with _usage_lock:
            return [
                ModelUsage(provider_name=provider_name, model_id=model_id, usage=usage.copy())
                for (provider_name, model_id), usage in self._usage_by_model.items()
            ]

    @property
    def _limiting_parent(self) -> InvocationContext | None:
        """The parent whose limits also apply to this instance, if any."""
        return None if self._auxiliary else self._parent

    def _record_usage(self, usage: Usage, provider_name: str | None = None, model_id: str | None = None) -> None:
        """Add one model call's usage to this instance and every parent, under the model that made the call."""
        model_key = (provider_name, model_id)
        with _usage_lock:
            context: InvocationContext | None = self
            while context is not None:
                _add_usage(context._usage, usage)
                model_usage = context._usage_by_model.setdefault(
                    model_key, Usage(inputTokens=0, outputTokens=0, totalTokens=0)
                )
                _add_usage(model_usage, usage)
                context = context._parent

    def _take_turn(self) -> StopReason | None:
        """Count one turn here and in every parent whose limits apply, unless a limit is already reached.

        Checking and counting happen as one step, so concurrent nested calls can't both take the last turn.

        Returns:
            The stop reason for the first limit reached, or ``None`` once the turn is counted.
        """
        with _usage_lock:
            limit_stop_reason = _reached_limit(self)
            if limit_stop_reason is not None:
                return limit_stop_reason
            context: InvocationContext | None = self
            while context is not None:
                context._usage["turns_taken"] += 1
                context = context._limiting_parent
            return None

    def _record_structured_output_failure(self) -> None:
        """Count one failed structured output attempt here and in every parent whose limits apply."""
        with _usage_lock:
            context: InvocationContext | None = self
            while context is not None:
                context._structured_output_failures += 1
                context = context._limiting_parent

    def _has_limit(self, key: str) -> bool:
        """Whether this instance or a parent whose limits apply to it sets the limit named ``key``."""
        context: InvocationContext | None = self
        while context is not None:
            if context._limits and context._limits.get(key) is not None:
                return True
            context = context._limiting_parent
        return False


def _create_invocation_context(
    limits: Limits | None = None,
    parent: InvocationContext | None = None,
    *,
    auxiliary: bool = False,
) -> InvocationContext:
    """Create an :class:`InvocationContext`; the SDK's only way to build one.

    Args:
        limits: Limits checked against the instance's usage; ``None`` for none.
        parent: The parent instance, which also receives this one's usage, if any.
        auxiliary: Whether this is an auxiliary call: the parent's limits don't apply and its
            turns don't count toward the parent.

    Raises:
        TypeError: If ``limits`` contains an unrecognized key or a value that is not a positive int.
    """
    _validate_limits(limits)
    context = object.__new__(InvocationContext)
    context._limits = limits
    context._parent = parent
    context._auxiliary = auxiliary
    context._source = None
    context._host_agent = None
    context._usage = InvocationContextUsage(turns_taken=0, inputTokens=0, outputTokens=0, totalTokens=0)
    context._usage_by_model = {}
    context._structured_output_failures = 0
    return context


def _add_usage(total: Usage, usage: Usage) -> None:
    """Add one model call's usage to a running total."""
    total["inputTokens"] += usage["inputTokens"]
    total["outputTokens"] += usage["outputTokens"]
    total["totalTokens"] += usage["totalTokens"]
    for key in ("cacheReadInputTokens", "cacheWriteInputTokens"):
        if key in usage:
            total[key] = total.get(key, 0) + usage[key]


def _validate_limits(limits: Limits | None) -> None:
    """Reject limits that would be silently ignored or stop the call at once.

    Each limit, when set, must be a positive ``int``. Booleans are rejected because ``bool`` is a
    subclass of ``int``. An unrecognized key raises too, since a mistyped limit name would
    otherwise apply no limit at all.

    Raises:
        TypeError: If any key is not a recognized limit or any value is not a positive int.
    """
    if not limits:
        return
    unrecognized_keys = sorted(key for key in limits if key not in _LIMITS_KEYS)
    if unrecognized_keys:
        raise TypeError(
            f"limits keys {unrecognized_keys} are not recognized limits, "
            f"expected one of {', '.join(repr(key) for key in _LIMITS_KEYS)}"
        )
    for key, value in limits.items():
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise TypeError(f"limits[{key!r}] must be a positive int, got {value!r}")


def _unwrap_invocation_context(invocation_context: object | None) -> InvocationContext | None:
    """Return the handle the SDK passed out, or ``None`` when there is none.

    Raises:
        TypeError: If ``invocation_context`` is not an :class:`InvocationContext`.
    """
    if invocation_context is None:
        return None
    if not isinstance(invocation_context, InvocationContext):
        raise TypeError(
            f"invocation_context must be an InvocationContext created by the SDK, "
            f"got {type(invocation_context).__name__}"
        )
    return invocation_context


def _resolve_invocation_context(limits: Limits | None, invocation_context: object | None) -> InvocationContext:
    """Join the request in ``invocation_context``, or start a new request with the call's ``limits``.

    A nested call that sets its own ``limits`` gets child state, bound by both its own limits and
    the request's.

    Raises:
        TypeError: If ``invocation_context`` was not created by the SDK, or ``limits`` is invalid.
    """
    _validate_limits(limits)
    inherited = _unwrap_invocation_context(invocation_context)
    if inherited is None:
        return _create_invocation_context(limits)
    return inherited if limits is None else _create_invocation_context(limits, inherited)


def _invocation_context_kwargs(
    method: Callable[..., Any], invocation_context: InvocationContext | None
) -> dict[str, Any]:
    """Return the keyword arguments that pass ``invocation_context`` to a user-overridable method.

    An override that neither declares ``invocation_context`` nor takes ``**kwargs`` is called without it.
    """
    try:
        parameters = inspect.signature(method).parameters
    except (TypeError, ValueError):
        return {}
    accepts_context = "invocation_context" in parameters or any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()
    )
    return {"invocation_context": invocation_context} if accepts_context else {}


def _create_auxiliary_invocation_context(
    parent: InvocationContext | None, source: str, host_agent: LocalAgent | None = None
) -> InvocationContext | None:
    """Create the context for an auxiliary call.

    Auxiliary calls are the HITL classifier, steering, goal judge, web-fetch analyst, and the
    handle passed to extension points (context strategies, conversation managers, routing
    strategies, memory extractors). Its tokens add to the request's usage, but no limits apply
    to it and its turns don't count toward the request. Returns ``None`` outside a request, so
    the call runs standalone.

    Args:
        parent: The handle of the request the call is made for, if any.
        source: What the call is for, such as ``"summarization"``; reported on the auxiliary model call events.
        host_agent: The agent whose hooks receive the auxiliary model call events; ``None`` fires none.
    """
    parent_context = _unwrap_invocation_context(parent)
    if parent_context is None:
        return None
    context = _create_invocation_context(None, parent_context, auxiliary=True)
    context._source = source
    context._host_agent = host_agent
    return context


def _auxiliary_ancestor(invocation_context: InvocationContext | None) -> InvocationContext | None:
    """The nearest auxiliary context at or above ``invocation_context``, if any."""
    while invocation_context is not None and not invocation_context._auxiliary:
        invocation_context = invocation_context._parent
    return invocation_context


def _tag_auxiliary_span(span: Span, invocation_context: InvocationContext | None) -> None:
    """Set the ``strands.auxiliary.source`` attribute on ``span`` when ``invocation_context`` is auxiliary."""
    auxiliary = _auxiliary_ancestor(invocation_context)
    if auxiliary is not None and auxiliary._source is not None:
        span.set_attribute("strands.auxiliary.source", auxiliary._source)


def _reached_limit(invocation_context: InvocationContext) -> StopReason | None:
    """Return the stop reason for the first limit reached, or ``None`` if none is reached.

    Checks this instance's own limits first and then each parent's. Within one instance the
    order is turns, then total_tokens, then output_tokens, then structured_output_attempts.
    """
    own = _reached_own_limit(invocation_context)
    if own is not None:
        return own
    parent = invocation_context._limiting_parent
    return _reached_limit(parent) if parent is not None else None


def _reached_own_limit(invocation_context: InvocationContext) -> StopReason | None:
    limits = invocation_context._limits
    if not limits:
        return None
    turns = limits.get("turns")
    usage = invocation_context.usage
    if turns is not None and usage["turns_taken"] >= turns:
        return "limit_turns"
    total_tokens = limits.get("total_tokens")
    if total_tokens is not None and usage["totalTokens"] >= total_tokens:
        return "limit_total_tokens"
    output_tokens = limits.get("output_tokens")
    if output_tokens is not None and usage["outputTokens"] >= output_tokens:
        return "limit_output_tokens"
    structured_output_attempts = limits.get("structured_output_attempts")
    if (
        structured_output_attempts is not None
        and invocation_context._structured_output_failures >= structured_output_attempts
    ):
        return "limit_structured_output_attempts"
    return None
