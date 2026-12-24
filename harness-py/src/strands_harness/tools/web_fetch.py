"""web_fetch: fetch a URL and answer a prompt about its content.

Fetches the URL, reduces it to text, and asks a small fast model to answer the prompt over that
content, returning the answer rather than the raw page so large payloads never reach the main
agent's context. The summarizer runs on the same provider as the main agent (see
``resolve_web_fetch_model`` in ``models.py``), so credentials always align.

By default the HTTP request runs as ``curl`` inside the agent's ``sandbox`` (the same seam ``shell``
and the file tools use), so a sandbox with network isolation or egress rules covers ``web_fetch``
too. ``transport="direct"`` opts back into a plain standard-library request from the harness process.
Candidate to port into the core SDK later; keep it minimal and SDK-idiomatic.

Redirects are followed by the tool itself, one request per hop, and each hop fires the agent's tool-call
hooks with the target URL first, so a hook or permission rule sees every URL that is read.
"""

from __future__ import annotations

import asyncio
import base64
import re
import shlex
import time
from html import unescape
from typing import Any
from urllib.parse import quote, urljoin, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from strands import Agent
from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent
from strands.models import Model
from strands.sandbox import Sandbox
from strands.tools.decorator import tool
from strands.types.tools import ToolContext, ToolResult, ToolUse

from strands_harness.sandbox import _shell_of
from strands_harness.types.agent import WebFetchTransport

_USER_AGENT = "strands-harness/1.0"
_TIMEOUT = 30
_MAX_BYTES = 5 * 1024 * 1024
_MAX_CHARS = 50_000
_CACHE_TTL_SECONDS = 15 * 60
# Share of body bytes that decode to U+FFFD above which the body is not shown; random bytes measure ~0.41.
_UNDECODABLE_RATIO = 0.3
# RFC 6838 type/subtype; anything else from the server stays out of the marker.
_MEDIA_TYPE = re.compile(r"[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}")
_MAX_REDIRECTS = 5
_MAX_REDIRECT_CHARS = 8192
# The characters RFC 3986 allows anywhere in a URL; anything else (whitespace, quotes, control
# characters, non-ASCII) is rejected before the URL reaches a shell or a socket.
_URL_CHARS = re.compile(r"[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+")

_SUMMARIZER_PROMPT = (
    "You answer a request about a single fetched web page. Use only the provided content; if it "
    "does not contain the answer, say so plainly. Be concise and factual, and preserve concrete "
    "details (names, numbers, quotes, links) relevant to the request."
)


# Quotes delimit only right after "=" (as in browsers); quoted values may hold "<" but not "<img",
# so a stray or unclosed quote can't swallow the page.
_QUOTED = r"""\s*(?:"[^"<]*(?:<(?!img\b)[^"<]*)*"|'[^'<]*(?:<(?!img\b)[^'<]*)*')"""
_IMG_TAG = re.compile(rf"""(?is)<img(?=[\s/>])(?:[^<>=]|={_QUOTED}|=(?!\s*["']))*>""")
# One attribute per match, quoted values consumed whole, so ``alt=`` inside another value never matches.
_ATTR = re.compile(r"""([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?""")


def _image_alt(match: re.Match[str]) -> str:
    """The ``<img>``'s alt text padded with spaces, or a single space (#6584)."""
    for attr in _ATTR.finditer(match.group(0), len("<img")):
        if attr.group(1).lower() == "alt":
            value = next((group for group in attr.groups()[1:] if group is not None), "")
            # Escaped so a literal "<" can't open a tag in the strip below; unescaped with the rest.
            return f" {value.replace('<', '&lt;')} " if value else " "
    return " "


def _html_to_text(html: str) -> str:
    html = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", html)
    html = _IMG_TAG.sub(_image_alt, html)
    # An unclosed "<" ends at the next "<", keeping the strip linear.
    text = re.sub(r"<[^<>]*(?:>|(?=<)|$)", " ", html)
    text = unescape(text)
    text = re.sub(r"[^\S\n]+", " ", text)
    text = re.sub(r"\n\s*\n\s*\n+", "\n\n", text)
    return text.strip()


def _validate_url(url: str) -> str:
    """Return ``url`` stripped, or raise ``ValueError`` unless it is a well-formed http(s) URL."""
    url = url.strip()
    if not _URL_CHARS.fullmatch(url):
        raise ValueError(
            "web_fetch URLs may only contain the characters RFC 3986 allows; percent-encode spaces and non-ASCII "
            "characters (and punycode the host) and retry."
        )
    parts = urlparse(url)
    if parts.scheme not in ("http", "https"):
        raise ValueError(f"web_fetch only supports http(s) URLs, got {url!r}.")
    if not parts.hostname:
        raise ValueError(f"web_fetch URL has no host: {url!r}.")
    return url


def _curl_command(url: str) -> str:
    # -g keeps ``{}``/``[]`` in the URL literal; --proto keeps the request on http(s); --no-location stops at a
    # redirect even when a curl config file turns following on; --fail turns HTTP errors into a non-zero exit;
    # -sS keeps curl's own error text on stderr. The body is spooled to a file the shell picks with mktemp (so
    # the path only ever has to make sense inside the sandbox), truncated there, and returned over stdout as
    # base64: ASCII survives the chunked stdout decoding that raw bytes would not, and the charset is applied
    # once here. stdout is the content type and the redirect target (empty unless the response is a redirect),
    # then the base64 body.
    return (
        "f=$(mktemp -t strands-web-fetch.XXXXXX) && "
        f"curl -sS -g --fail --no-location --proto '=http,https' --max-time {_TIMEOUT} "
        f"-A {shlex.quote(_USER_AGENT)} -o \"$f\" -w '%{{content_type}}\\n%{{redirect_url}}\\n' -- {shlex.quote(url)} "
        f'&& head -c {_MAX_BYTES} "$f" | base64; s=$?; rm -f "$f"; exit $s'
    )


def _powershell_curl_command(url: str) -> str:
    # The same contract for a sandbox whose shell is PowerShell (the local environment on Windows). ``curl.exe``
    # because plain ``curl`` is an Invoke-WebRequest alias there; the body is truncated and base64-encoded in
    # .NET. Errors are written through the console handle, not PowerShell's own error stream, which is
    # CLIXML-wrapped when stderr is a pipe; the ``try`` also turns a missing curl.exe into a plain exit 127.
    # ``-LiteralPath`` because ``%TEMP%`` may contain wildcard characters.
    quoted = "'" + url.replace("'", "''") + "'"
    return "\n".join(
        [
            '$f = Join-Path ([IO.Path]::GetTempPath()) "strands-web-fetch-$([guid]::NewGuid())"',
            "$s = 127",
            "try {",
            f"  curl.exe -sS -g --fail --no-location --proto '=http,https' --max-time {_TIMEOUT} "
            f"-A '{_USER_AGENT}' -o $f --stderr \"$f.err\" -w '%{{content_type}}\\n%{{redirect_url}}\\n' {quoted}",
            "  $s = $LASTEXITCODE",
            "  if ($s -eq 0) {",
            "    $in = [IO.File]::OpenRead($f)",
            f"    try {{ $b = (New-Object IO.BinaryReader $in).ReadBytes([Math]::Min($in.Length, {_MAX_BYTES})) }}"
            " finally { $in.Dispose() }",
            "    [Convert]::ToBase64String($b)",
            '  } elseif (Test-Path -LiteralPath "$f.err") { [Console]::Error.Write([IO.File]::ReadAllText("$f.err")) }',
            "} catch { if ($s -eq 0) { $s = 1 }; [Console]::Error.Write($_.Exception.Message) }",
            'Remove-Item -Force -LiteralPath $f, "$f.err" -ErrorAction SilentlyContinue',
            "exit $s",
        ]
    )


def _decode(data: bytes, content_type: str) -> str:
    match = re.search(r"charset=[\"']?([\w.-]+)", content_type, re.IGNORECASE)
    try:
        return data.decode(match.group(1) if match else "utf-8", errors="replace")
    except LookupError:
        return data.decode("utf-8", errors="replace")


def _binary_marker(content_type: str, text: str, size: int) -> str | None:
    """Return a placeholder when the body contains NUL or largely fails to decode, else ``None``."""
    if "\x00" not in text and text.count("\ufffd") <= size * _UNDECODABLE_RATIO:
        return None
    media_type = content_type.split(";")[0].strip().lower()
    if not _MEDIA_TYPE.fullmatch(media_type):
        media_type = ""
    kind = "undecodable" if media_type.startswith("text/") else "binary"
    # Every transport caps the body at _MAX_BYTES, so a capped size is only a lower bound.
    count = f"at least {size:,}" if size >= _MAX_BYTES else f"{size:,}"
    return f"[{kind} {media_type or 'content'}, {count} bytes; not shown]"


def _to_text(data: bytes, content_type: str) -> tuple[str, bool]:
    """Return ``(text, binary)``: for a binary or undecodable body ``text`` is a short marker."""
    raw = _decode(data, content_type)
    if marker := _binary_marker(content_type, raw, len(data)):
        return marker, True
    text = _html_to_text(raw) if "html" in content_type.lower() else raw
    return text[:_MAX_CHARS], False


def _redirect_target(location: str, url: str, encoding: str = "utf-8") -> str:
    """Resolve a ``Location`` against ``url``; raises ``RuntimeError`` unless it is a URL ``web_fetch`` accepts."""
    try:
        target = _validate_url(quote(urljoin(url, location), encoding=encoding, safe="-._~:/?#[]@!$&'()*+,;=%"))
    except ValueError:
        target = ""
    if not target or len(target) > _MAX_REDIRECT_CHARS:
        raise RuntimeError("it redirects to a location web_fetch cannot fetch.")
    return target


class _Redirect(Exception):
    """Raised by a fetch whose response is a redirect to ``target``."""

    def __init__(self, target: str) -> None:
        self.target = target


async def _fetch_curl(sandbox: Sandbox, url: str) -> tuple[str, bool]:
    """Fetch a validated ``url`` with ``curl`` inside ``sandbox``; raises ``RuntimeError`` when curl fails."""
    command = _powershell_curl_command(url) if await _shell_of(sandbox) == "powershell" else _curl_command(url)
    result = await sandbox.execute(command, timeout=_TIMEOUT + 5)
    if result.exit_code != 0:
        raise RuntimeError(result.stderr.strip() or f"curl exited with code {result.exit_code}")
    # Two header lines (the content-type line is empty when the header is absent), then the base64 body,
    # which base64(1) may wrap; whitespace is not part of the encoding.
    content_type, redirect_url, *body = result.stdout.split("\n") + ["", ""]
    if redirect_url.strip():
        raise _Redirect(_redirect_target(redirect_url.strip(), url))
    data = base64.b64decode(re.sub(r"\s+", "", "".join(body)))
    return _to_text(data, content_type.strip())


class _NoRedirects(HTTPRedirectHandler):
    """Redirect handler that hands the target back to the hop loop instead of following it."""

    def http_error_302(self, req, fp, code, msg, headers):  # type: ignore[no-untyped-def]
        location = headers.get("Location")
        if not location:
            return None
        fp.close()
        # Header bytes arrive decoded as latin-1; quoting them the same way keeps them as the server sent them.
        raise _Redirect(_redirect_target(location, req.full_url, "iso-8859-1"))

    # Any 3xx with a Location is a hop, like curl; Python 3.10's handler has no http_error_308.
    http_error_300 = http_error_301 = http_error_303 = http_error_304 = http_error_302
    http_error_305 = http_error_306 = http_error_307 = http_error_308 = http_error_302


def _fetch_direct_sync(url: str) -> tuple[str, bool]:
    deadline = time.monotonic() + _TIMEOUT
    opener = build_opener(_NoRedirects)
    with opener.open(Request(url, headers={"User-Agent": _USER_AGENT}), timeout=_TIMEOUT) as response:
        # ``timeout`` bounds each socket read; the deadline bounds the whole download.
        chunks: list[bytes] = []
        size = 0
        while size < _MAX_BYTES:
            chunk = response.read1(min(65536, _MAX_BYTES - size))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
            if time.monotonic() > deadline:
                raise TimeoutError(f"web_fetch gave up after {_TIMEOUT}s.")
        content_type = response.headers.get("Content-Type", "")
    return _to_text(b"".join(chunks), content_type)


async def _fetch_direct(url: str) -> tuple[str, bool]:
    """Fetch a validated ``url`` from the harness process with the standard library (bypasses the sandbox)."""
    return await asyncio.to_thread(_fetch_direct_sync, url)


async def _fetch_text(sandbox: Sandbox, url: str, transport: WebFetchTransport) -> tuple[str, bool]:
    """Fetch one hop of ``url`` over ``transport`` and reduce it to text; raises ``_Redirect`` on a redirect
    and other errors on failure.

    Returns ``(text, binary)``: for a binary or undecodable body ``text`` is a short marker.
    """
    url = _validate_url(url)
    if transport == "curl":
        return await _fetch_curl(sandbox, url)
    return await _fetch_direct(url)


async def _check_redirect(
    tool_context: ToolContext, tool: Any, url: str, target: str, hop: int
) -> tuple[str | None, Any]:
    """Fire the tool-call hooks for redirect ``hop`` to ``target`` as if it were a new ``web_fetch`` call.

    Returns ``(error, next_url)``: the tool result when the hop is refused, else ``None`` and the URL to
    fetch next (a hook may have rewritten it).
    """
    agent = tool_context.agent
    parent = tool_context.tool_use
    tool_use: ToolUse = {
        "toolUseId": f"{parent['toolUseId']}-redirect-{hop}",
        "name": parent["name"],
        "input": {**parent["input"], "url": target},
    }
    event = BeforeToolCallEvent(
        agent=agent,
        selected_tool=tool,
        tool_use={**tool_use, "input": {**tool_use["input"]}},
        invocation_state=tool_context.invocation_state,
        invocation_context=tool_context.invocation_context,
    )
    error = cancel_message = None
    try:
        _, interrupts = await agent.hooks.invoke_callbacks_async(event)
    except Exception as exc:
        error = f"Failed to fetch {url}: {exc}"
    else:
        if interrupts:
            # The approval can't be asked mid-call; unregister it so the agent isn't left holding an interrupt.
            for interrupt in interrupts:
                agent._interrupt_state.interrupts.pop(interrupt.id, None)
            error = (
                f"Failed to fetch {url}: it redirects to {target}, which needs approval that web_fetch cannot ask for "
                "during a call. Call web_fetch with that URL to read it."
            )
        elif tool_context.cancel_signal.is_set():
            error = cancel_message = (
                f"Failed to fetch {url}: the call was cancelled before following the redirect to {target}."
            )
        elif event.cancel_tool:
            reason = event.cancel_tool if isinstance(event.cancel_tool, str) else "a hook cancelled the call"
            error = cancel_message = f"Failed to fetch {url}: it redirects to {target}, which was refused: {reason}"
    result: ToolResult = {
        "toolUseId": tool_use["toolUseId"],
        "status": "error" if error else "success",
        "content": [{"text": error or f"Following the redirect to {target}."}],
    }
    await agent.hooks.invoke_callbacks_async(
        AfterToolCallEvent(
            agent=agent,
            selected_tool=None if error else event.selected_tool,
            tool_use=tool_use,
            invocation_state=event.invocation_state,
            invocation_context=tool_context.invocation_context,
            result=result,
            cancel_message=cancel_message,
        )
    )
    next_url = event.tool_use.get("input", {}).get("url")
    return error, next_url if isinstance(next_url, str) else target


def make_web_fetch(*, model: Model, transport: WebFetchTransport = "curl") -> Any:
    """Build a ``web_fetch`` tool whose summarizer answers over the fetched page using ``model``.

    ``transport`` is ``"curl"`` (run inside the agent's sandbox, the default) or ``"direct"`` (from the
    harness process).
    """
    if transport not in ("curl", "direct"):
        raise ValueError(f"web_fetch transport must be 'curl' or 'direct', got {transport!r}.")
    # Per URL, one hop's result: the redirect target, or ``None`` and the page text and its binary flag.
    cache: dict[str, tuple[float, str | None, str, bool]] = {}

    @tool(name="web_fetch", context="tool_context")
    async def web_fetch(url: str, tool_context: ToolContext, prompt: str = "") -> str:
        """Fetch a URL and answer a prompt about its content.

        Performs an HTTP GET, reduces the response to text, and asks a small fast model to answer
        the prompt using only that content, returning the answer rather than the raw page so large
        pages do not flood the conversation. Fetched content is cached for 15 minutes, so repeated
        fetches of the same URL are fast while each prompt is answered fresh. A binary or undecodable
        response (an image, a PDF) comes back as a short marker such as
        ``[binary image/png, 48,213 bytes; not shown]``. Redirects are followed, up to 5, and each one
        is checked like a new web_fetch call.

        Args:
            url: The http(s) URL to fetch.
            tool_context: Injected by the framework. Not user-facing.
            prompt: What to extract from or answer about the fetched content. Leave empty to get
                the whole page content back verbatim instead of a model-generated answer.
        """
        current = url
        for hop in range(_MAX_REDIRECTS + 1):
            cached = cache.get(current)
            if cached and cached[0] > time.monotonic():
                _, target, text, binary = cached
            else:
                try:
                    target, (text, binary) = None, await _fetch_text(tool_context.agent.sandbox, current, transport)
                except _Redirect as redirect:
                    target, text, binary = redirect.target, "", False
                except Exception as exc:
                    return f"Failed to fetch {url}: {exc}"
                cache[current] = (time.monotonic() + _CACHE_TTL_SECONDS, target, text, binary)
            if target is None:
                break
            if hop == _MAX_REDIRECTS:
                return (
                    f"Failed to fetch {url}: it redirects more than {_MAX_REDIRECTS} times; "
                    f"the last redirect was to {target}."
                )
            error, current = await _check_redirect(tool_context, web_fetch, url, target, hop + 1)
            if error:
                return error

        if binary or not prompt.strip():
            return text

        summarizer = Agent(model=model, system_prompt=_SUMMARIZER_PROMPT, callback_handler=None)
        result = await summarizer.invoke_async(
            f"Fetched URL: {current}\n\nRequest: {prompt}\n\n--- Content ---\n{text}"
        )
        return str(result)

    return web_fetch
