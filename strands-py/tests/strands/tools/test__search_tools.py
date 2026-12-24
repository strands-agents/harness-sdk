import threading
from typing import Any

import pytest

from strands import tool
from strands.tools._search_tools import (
    KeywordToolSearchStrategy,
    ToolSearchContext,
    _words,
    create_search_tools,
    is_search_tools,
    loader_listing,
    tool_listing,
)


def spec(name: str, description: str) -> dict:
    return {"name": name, "description": description, "inputSchema": {"json": {"type": "object"}}}


def make(name: str, description: str) -> Any:
    def run(city: str) -> str:
        return "ok"

    return tool(name=name, description=description)(run)


def search(tools: list, query: str, limit: int = 5) -> Any:
    context = ToolSearchContext(query=query, tools=tools, limit=limit, agent=None, cancel_signal=threading.Event())
    return KeywordToolSearchStrategy().search(context)


TOOLS = [spec(f"tool_{index}", f"Run tool_{index}.") for index in range(10)]


@pytest.mark.parametrize(
    ("context_window", "expected"),
    [
        (5_500, "\n".join(f"- {each['name']}: Run {each['name']}." for each in TOOLS)),
        (2_000, ", ".join(each["name"] for each in TOOLS)),
        (1_000, "tool_0, and 9 more; search to find them"),
        (100, "10 tools; search to find them"),
    ],
    ids=[
        "each name with its first sentence while they fit",
        "names alone when only they fit",
        "the names that fit and a count of the rest otherwise",
        "only a count when no name fits",
    ],
)
def test_tool_listing_lists_in_1_percent_of_the_context_window(context_window, expected):
    assert tool_listing(TOOLS, context_window) == expected


def test_tool_listing_lists_the_first_sentence_of_each_description_cut_at_120_characters_and_a_name_without_one_alone():
    listed = [
        spec("reader", "Reads a file. Use it for text files."),
        spec("long", f"{'x' * 130} and more."),
        spec("bare", ""),
    ]

    assert tool_listing(listed, 200_000) == f"- reader: Reads a file.\n- long: {'x' * 119}…\n- bare"


def test_tool_listing_reads_past_a_period_that_ends_an_abbreviation():
    listing = tool_listing([spec("query_db", "Runs a query (e.g. SQL) against the database. Returns rows.")], 200_000)

    assert listing == "- query_db: Runs a query (e.g. SQL) against the database."


def test_tool_listing_cuts_by_character_so_an_emoji_at_the_cut_stays_whole():
    listing = tool_listing([spec("emoji", f"{'a' * 118}😀 and more words past the limit.")], 200_000)

    assert listing == f"- emoji: {'a' * 118}😀…"


def test_tool_listing_measures_its_budget_in_utf_16_code_units_as_typescript_does():
    # "- a: 😀." is 7 characters but 8 UTF-16 code units, over the 7 a 175-token window allows.
    assert tool_listing([spec("a", "😀.")], 175) == "a"
    assert tool_listing([spec("a", "😀.")], 200) == "- a: 😀."


LOADER_TOOLS = [spec(f"tool_{index}", f"Run tool_{index}. Then report back.") for index in range(10)]


def test_loader_listing_lists_every_deferred_tool_with_its_whole_description_for_load_tools_which_takes_only_names():
    assert loader_listing(None, LOADER_TOOLS, 100) == "\n".join(
        f"- {each['name']}: {each['description']}" for each in LOADER_TOOLS
    )


def test_loader_listing_lists_the_deferred_tools_within_1_percent_of_the_context_window_for_search_tools():
    assert loader_listing("client", LOADER_TOOLS, 100) == "10 tools; search to find them"


@pytest.mark.asyncio
async def test_keyword_search_returns_the_best_keyword_matches_an_exact_name_first_at_most_the_limit():
    tools = [
        make("get_weather", "Get the current weather for a city."),
        make("get_forecast", "Get the weather forecast for the next days."),
        make("create_ticket", "Create a support ticket."),
        make("weather", "Look up weather station data."),
    ]

    assert await search(tools, "weather", limit=2) == [tools[3], tools[0]]


@pytest.mark.parametrize(
    "descriptions",
    [
        [
            "Create, update, archive or export an invoice, with its customer, lines, taxes and currency.",
            "Pay an invoice.",
        ],
        ["Send the invoice.", "Void an invoice or a credit invoice."],
    ],
    ids=["a match in a shorter description first", "a tool that has the word more often first"],
)
@pytest.mark.asyncio
async def test_keyword_search_ranks_by_bm25(descriptions):
    tools = [make(f"tool_{index}", description) for index, description in enumerate(descriptions)]

    assert await search(tools, "invoice", limit=2) == [tools[1], tools[0]]


@pytest.mark.asyncio
async def test_keyword_search_leaves_common_words_out_of_the_query():
    tools = [
        make("get_weather", "Get the current weather for a city."),
        make("github_list_issues", "List the open issues in a repository."),
        make("slack_list_channels", "List the channels in a workspace."),
    ]

    assert await search(tools, "weather in paris") == [tools[0]]
    assert await search(tools, "the") == []


def test_is_search_tools_tells_the_sdks_search_tools_from_a_users_tool_with_its_name():
    @tool(name="search_tools")
    def own() -> str:
        """Mine."""
        return "ok"

    assert is_search_tools(create_search_tools(lambda agent: []))
    assert not is_search_tools(own)
    assert not is_search_tools(None)


def test_search_tools_bounds_limit_from_1_to_20_in_its_input_schema():
    limit = create_search_tools(lambda agent: []).tool_spec["inputSchema"]["json"]["properties"]["limit"]

    assert (limit["type"], limit["minimum"], limit["maximum"]) == ("integer", 1, 20)


def test_search_tools_input_schema_offers_no_null_default_since_the_tool_rejects_null():
    schema = create_search_tools(lambda agent: []).tool_spec["inputSchema"]["json"]

    assert schema == {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "Words to search the tools for."},
            "names": {"type": "array", "items": {"type": "string"}, "description": "Exact names of tools to load."},
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 20,
                "description": "Most tools a query loads; 5 by default, 20 at most.",
            },
        },
    }


def test_splits_names_into_words_as_strands_ts_does():
    # Expected values are what strands-ts's `words` returns for the same text.
    assert _words("getWeather HTTPServer2Go v2Api 一Abc aⅧb snake_case-kebab Straße") == [
        "get",
        "weather",
        "httpserver2",
        "go",
        "v2",
        "api",
        "一abc",
        "aⅷb",
        "snake",
        "case",
        "kebab",
        "straße",
    ]
