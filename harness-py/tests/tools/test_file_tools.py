import pytest
from strands.vended_tools.edit import edit
from strands.vended_tools.write import write

from strands_harness import create_harness

PNG = b"\x89PNG\r\n\x1a\n"


class _Ctx:
    def __init__(self, agent):
        self.agent = agent
        self.tool_use = {"toolUseId": "t1"}


def test_registers_the_sdk_write_and_edit_tools():
    registry = create_harness(skills=False).tool_registry.registry
    assert registry["write"] is write
    assert registry["edit"] is edit


@pytest.mark.parametrize(
    ("options", "media"),
    [
        ({}, True),
        ({"model": "bedrock/us.openai.gpt-6-astra"}, False),
        ({"builtin_tools": {"read": {"media": False}}}, False),
    ],
    ids=["capable model", "text-only model", "media turned off"],
)
async def test_read_media_follows_the_model_unless_configured(tmp_path, options, media):
    agent = create_harness(skills=False, **options)
    path = tmp_path / "shot.png"
    path.write_bytes(PNG)
    out = await agent.tool_registry.registry["read"]._tool_func(path=str(path), tool_context=_Ctx(agent))
    if media:
        image = {"image": {"format": "png", "source": {"bytes": PNG}}}
        assert out == {"toolUseId": "t1", "status": "success", "content": [image]}
    else:
        assert out == (
            f"[Image file: {path} (png, 8 bytes). This model cannot view image files, so its contents are not "
            "shown. If a shell tool is available, use it when the file has a text-extractable form.]"
        )
