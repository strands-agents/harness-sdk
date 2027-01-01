"""
Tests for the SDK tool watcher module.
"""

import gc
from unittest.mock import MagicMock, patch

import pytest
from watchdog.events import FileMovedEvent

from strands.tools.registry import ToolRegistry
from strands.tools.watcher import ToolWatcher


def test_tool_watcher_initialization():
    """Test that the handler initializes with the correct tool registry."""
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)
    assert watcher.tool_registry == tool_registry


def test_master_change_handler_skips_dropped_watcher(tmp_path, monkeypatch):
    """Test that a save reloads tools only for the watchers still in use."""
    monkeypatch.setattr(ToolWatcher, "_shared_observer", MagicMock())
    monkeypatch.setattr(ToolWatcher, "_watched_dirs", set())
    monkeypatch.setattr(ToolWatcher, "_observer_started", True)
    monkeypatch.setattr(ToolWatcher, "_registry_handlers", {})
    tools_dir = tmp_path / "tools"
    tools_dir.mkdir()
    monkeypatch.chdir(tmp_path)
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)
    dropped_watcher = ToolWatcher(ToolRegistry())

    del dropped_watcher
    gc.collect()

    event = MagicMock()
    event.src_path = str(tools_dir / "test_tool.py")
    with patch.object(ToolRegistry, "reload_tool", autospec=True) as mock_reload_tool:
        ToolWatcher.MasterChangeHandler(str(tools_dir)).on_modified(event)

    assert list(ToolWatcher._registry_handlers[str(tools_dir)].values()) == [watcher.tool_change_handler]
    mock_reload_tool.assert_called_once_with(tool_registry, "test_tool")


@pytest.mark.parametrize(
    "test_case",
    [
        # Regular Python file - should reload
        {
            "description": "Python file",
            "src_path": "/path/to/test_tool.py",
            "is_directory": False,
            "should_reload": True,
            "expected_tool_name": "test_tool",
        },
        # Non-Python file - should not reload
        {
            "description": "Non-Python file",
            "src_path": "/path/to/test_tool.txt",
            "is_directory": False,
            "should_reload": False,
        },
        # __init__.py file - should not reload
        {
            "description": "Init file",
            "src_path": "/path/to/__init__.py",
            "is_directory": False,
            "should_reload": False,
        },
        # Directory path - should not reload
        {
            "description": "Directory path",
            "src_path": "/path/to/tools_directory",
            "is_directory": True,
            "should_reload": False,
        },
        # Python file marked as directory - should still reload
        {
            "description": "Python file marked as directory",
            "src_path": "/path/to/test_tool2.py",
            "is_directory": True,
            "should_reload": True,
            "expected_tool_name": "test_tool2",
        },
    ],
)
@patch.object(ToolRegistry, "reload_tool")
def test_on_modified_cases(mock_reload_tool, test_case):
    """Test various cases for the on_modified method."""
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)

    # Create a mock event with the specified properties
    event = MagicMock()
    event.src_path = test_case["src_path"]
    if "is_directory" in test_case:
        event.is_directory = test_case["is_directory"]

    # Call the on_modified method
    watcher.tool_change_handler.on_modified(event)

    # Verify the expected behavior
    if test_case["should_reload"]:
        mock_reload_tool.assert_called_once_with(test_case["expected_tool_name"])
    else:
        mock_reload_tool.assert_not_called()


@patch.object(ToolRegistry, "reload_tool", side_effect=Exception("Test error"))
def test_on_modified_error_handling(mock_reload_tool):
    """Test that on_modified handles errors during tool reloading."""
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)

    # Create a mock event with a Python file path
    event = MagicMock()
    event.src_path = "/path/to/test_tool.py"

    # Call the on_modified method - should not raise an exception
    watcher.tool_change_handler.on_modified(event)

    # Verify that reload_tool was called
    mock_reload_tool.assert_called_once_with("test_tool")


@patch.object(ToolRegistry, "reload_tool")
def test_master_handler_on_created_reloads_new_tool(mock_reload_tool):
    """Regression for #264: the master handler forwards on_created to registry handlers."""
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)

    dir_path = "/path/to/empty_tools_dir"
    with patch.dict(ToolWatcher._registry_handlers, {dir_path: {id(tool_registry): watcher.tool_change_handler}}):
        master_handler = ToolWatcher.MasterChangeHandler(dir_path)

        event = MagicMock()
        event.src_path = f"{dir_path}/first_tool.py"

        master_handler.on_created(event)

    mock_reload_tool.assert_called_once_with("first_tool")


@patch.object(ToolRegistry, "reload_tool")
def test_master_handler_on_moved_reloads_renamed_tool(mock_reload_tool):
    """Regression for #264: the master handler forwards on_moved to registry handlers by destination path."""
    tool_registry = ToolRegistry()
    watcher = ToolWatcher(tool_registry)

    dir_path = "/path/to/empty_tools_dir"
    with patch.dict(ToolWatcher._registry_handlers, {dir_path: {id(tool_registry): watcher.tool_change_handler}}):
        master_handler = ToolWatcher.MasterChangeHandler(dir_path)

        event = FileMovedEvent(f"{dir_path}/.first_tool.py.tmp", f"{dir_path}/first_tool.py")

        master_handler.on_moved(event)

    mock_reload_tool.assert_called_once_with("first_tool")
