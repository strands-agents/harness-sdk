Tool watcher for hot reloading tools during development.

This module provides functionality to watch tool directories for changes and automatically reload tools when they are modified.

## ToolWatcher

```python
class ToolWatcher()
```

Defined in: [src/strands/tools/watcher.py:20](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L20)

Watches tool directories for changes and reloads tools when they are modified.

#### \_\_init\_\_

```python
def __init__(tool_registry: ToolRegistry) -> None
```

Defined in: [src/strands/tools/watcher.py:34](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L34)

Initialize a tool watcher for the given tool registry.

**Arguments**:

-   `tool_registry` - The tool registry to report changes.

## ToolChangeHandler

```python
class ToolChangeHandler(FileSystemEventHandler)
```

Defined in: [src/strands/tools/watcher.py:43](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L43)

Handler for tool file changes.

#### \_\_init\_\_

```python
def __init__(tool_registry: ToolRegistry) -> None
```

Defined in: [src/strands/tools/watcher.py:46](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L46)

Initialize a tool change handler.

**Arguments**:

-   `tool_registry` - The tool registry to update when tools change.

#### on\_modified

```python
def on_modified(event: Any) -> None
```

Defined in: [src/strands/tools/watcher.py:54](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L54)

Reload tool if file modification detected.

**Arguments**:

-   `event` - The file system event that triggered this handler.

## MasterChangeHandler

```python
class MasterChangeHandler(FileSystemEventHandler)
```

Defined in: [src/strands/tools/watcher.py:71](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L71)

Master handler that delegates to all registered handlers.

#### \_\_init\_\_

```python
def __init__(dir_path: str) -> None
```

Defined in: [src/strands/tools/watcher.py:74](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L74)

Initialize a master change handler for a specific directory.

**Arguments**:

-   `dir_path` - The directory path to watch.

#### on\_modified

```python
def on_modified(event: Any) -> None
```

Defined in: [src/strands/tools/watcher.py:82](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L82)

Delegate file modification events to all registered handlers.

**Arguments**:

-   `event` - The file system event that triggered this handler.

#### start

```python
def start() -> None
```

Defined in: [src/strands/tools/watcher.py:100](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/tools/watcher.py#L100)

Start watching all tools directories for changes.