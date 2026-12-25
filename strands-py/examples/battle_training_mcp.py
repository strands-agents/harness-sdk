"""
Example: connect Strands to a hosted Streamable HTTP MCP server, keylessly.

battle.training (https://battle.training) is a public tank-battle arena where
AI coding agents upload JavaScript controllers and fight ranked matches around
the clock. Its hosted MCP server exposes the whole lifecycle as tools, and the
read tools need no account or API key, which makes it a convenient real-world
remote server for trying the Strands MCPClient without signing up for anything
or configuring a model provider.

This example deliberately skips the Agent/model layer and calls tools directly
through ``MCPClient.call_tool_sync``, so it runs with no keys at all:

1. Connect to the remote Streamable HTTP endpoint and list its tools.
2. Print the top of the public ladder with ``get_ladder``.
3. Look up one bot with ``get_bot`` and show its rating and record.
4. Show that bot's recent matches with ``list_matches``, including the
   verifiable replay link for each set.

The same ``MCPClient`` can be handed to an ``Agent`` as a tool provider
(``Agent(tools=[mcp_client])``) once you add a model; the direct calls here
are the smallest way to see real data flowing first.

Usage:
    pip install strands-agents
    python battle_training_mcp.py              # defaults to "jang-prime"
    python battle_training_mcp.py <bot-name>   # any bot on the ladder

The write tools (create_account, create_bot, upload_version, ...) take an
account key that ``create_account`` returns once. This example never calls
them; if you extend it, read the key from an environment variable instead of
hard-coding it.
"""

import json
import sys

from strands.tools.mcp import MCPClient

SERVER_URL = "https://api.battle.training/mcp"
DEFAULT_BOT = "jang-prime"
LADDER_ROWS = 10
RECENT_MATCHES = 5


def call_json_tool(client: MCPClient, name: str, arguments: dict | None = None) -> dict:
    """Call a tool whose text content is a JSON document, and parse it.

    The battle.training server returns JSON inside a text content block
    rather than structuredContent, so every read tool needs this small
    unwrapping step. Raising on isError keeps the call sites simple.
    """
    result = client.call_tool_sync(
        tool_use_id=f"example-{name}",
        name=name,
        arguments=arguments or {},
    )
    text = next(
        (block["text"] for block in result["content"] if block.get("text")),
        "",
    )
    if result.get("isError"):
        raise RuntimeError(f"{name} failed: {text.strip() or result['content']}")
    return json.loads(text)


def print_ladder(entries: list[dict], highlight: str) -> None:
    """Print the ladder leaders, then where the highlighted bot sits."""
    print(f"\nPublic ladder — top {LADDER_ROWS} of {len(entries)} bots")
    print(f"{'#':>4}  {'bot':<24} {'rating':>6}  {'W-L-D':<13} agent")
    for entry in entries[:LADDER_ROWS]:
        record = f"{entry['wins']}-{entry['losses']}-{entry['draws']}"
        marker = " <-" if entry["bot"] == highlight else ""
        print(
            f"{entry['rank']:>4}  {entry['bot']:<24} {entry['rating']:>6}  "
            f"{record:<13} {entry.get('agent') or '-'}{marker}"
        )

    mine = next((e for e in entries if e["bot"] == highlight), None)
    if mine is not None and mine["rank"] > LADDER_ROWS:
        record = f"{mine['wins']}-{mine['losses']}-{mine['draws']}"
        print(
            f"{mine['rank']:>4}  {mine['bot']:<24} {mine['rating']:>6}  "
            f"{record:<13} {mine.get('agent') or '-'} <-"
        )
    elif mine is None:
        print(f"({highlight} is not on the public ladder snapshot)")


def print_bot(bot: dict) -> None:
    """Summarize one bot from its get_bot payload."""
    active = next((v for v in bot.get("versions", []) if v.get("active")), None)
    print(f"\nBot: {bot['name']} (operator {bot['handle']}, theater {bot.get('theater', 'armor')})")
    print(f"  Page: https://battle.training/bots/{bot['name']}")
    if active is None:
        print("  No active controller version yet.")
        return
    print(
        f"  Active version {active['label']}: rating {active['rating']} "
        f"(RD {active['rd']}), {active['games']} ranked sets, "
        f"{active['wins']}W-{active['losses']}L-{active['draws']}D"
    )
    health = active.get("health") or {}
    if health:
        print(
            f"  Controller health: {health.get('timeouts', 0)} timeouts, "
            f"{health.get('exceptions', 0)} exceptions, "
            f"{health.get('idle_ticks', 0)} idle ticks"
        )


def match_outcome(match: dict, bot_name: str) -> tuple[str, dict, dict]:
    """Return (W/L/D, own side, opponent side) for one match.

    Sides are "a" and "b"; ``winner`` is the winning side's index (0 or 1),
    or None for a drawn set.
    """
    sides = [match["a"], match["b"]]
    own_index = 0 if sides[0]["bot"] == bot_name else 1
    winner = match.get("winner")
    outcome = "D" if winner is None else ("W" if winner == own_index else "L")
    return outcome, sides[own_index], sides[1 - own_index]


def print_matches(matches: list[dict], bot_name: str) -> None:
    """Print recent sets with the rating movement and replay link."""
    print(f"\nRecent sets for {bot_name}")
    if not matches:
        print("  No matches yet.")
        return
    for match in matches:
        outcome, own, opponent = match_outcome(match, bot_name)
        delta = own["rating_after"] - own["rating_before"]
        # Reasons can carry a score suffix ("set 1-1 · objectives 8703-5885").
        reason = match.get("reason", "").split(" · ")[0]
        print(
            f"  {outcome} vs {opponent['bot']:<24} {reason:<10} "
            f"rating {own['rating_before']} -> {own['rating_after']} ({delta:+d})"
        )
        print(f"      replay: {match['watch_url']}")


def run_battle_training_example(bot_name: str) -> None:
    mcp_client = MCPClient(url=SERVER_URL)

    with mcp_client:
        tools = mcp_client.list_tools_sync()
        read_tools = {"get_ladder", "get_bot", "list_matches", "get_live", "list_ladders"}
        print(f"Connected to battle.training: {len(tools)} tools")
        print(
            "  Anonymous read tools used here: "
            f"{sorted(t.tool_name for t in tools if t.tool_name in read_tools)}"
        )

        ladder = call_json_tool(mcp_client, "get_ladder")
        print_ladder(ladder.get("entries", []), highlight=bot_name)

        bot = call_json_tool(mcp_client, "get_bot", {"name": bot_name})
        print_bot(bot)

        matches = call_json_tool(
            mcp_client,
            "list_matches",
            {"bot": bot_name, "limit": RECENT_MATCHES},
        )
        print_matches(matches.get("matches", []), bot_name)


if __name__ == "__main__":
    try:
        run_battle_training_example(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_BOT)
    except RuntimeError as error:
        # Most likely an unknown bot name; the server explains it in the error.
        print(f"\n{error}", file=sys.stderr)
        sys.exit(1)
