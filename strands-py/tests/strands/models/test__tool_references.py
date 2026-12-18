from strands.models._tool_references import with_tool_reference_text

WEATHER = {"name": "get_weather", "description": "Get the weather.", "inputSchema": {"json": {"type": "object"}}}
FORECAST = {"name": "get_forecast", "description": "Get a forecast.", "inputSchema": {"json": {"type": "object"}}}


def reference_result(tool_use_id: str, name: str) -> dict:
    content = [{"toolReference": {"name": name}}]
    return {"toolResult": {"toolUseId": tool_use_id, "status": "success", "content": content}}


def test_with_tool_reference_text_replaces_only_the_results_that_cannot_keep_their_references():
    kept = reference_result("call_1", "get_weather")
    messages = [{"role": "user", "content": [kept, reference_result("call_2", "get_forecast")]}]

    assert with_tool_reference_text(messages, [WEATHER, FORECAST], frozenset({"get_weather"})) == [
        {
            "role": "user",
            "content": [
                kept,
                {
                    "toolResult": {
                        "toolUseId": "call_2",
                        "status": "success",
                        "content": [{"text": 'get_forecast parameters: {"type":"object"}'}],
                    }
                },
            ],
        }
    ]
