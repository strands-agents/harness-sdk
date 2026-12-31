"""Local filesystem storage implementation."""

from __future__ import annotations

import builtins
import copy
import errno
import logging
import os
import stat
import uuid
import warnings
from pathlib import Path
from typing import TYPE_CHECKING, overload

from ..sandbox.not_a_sandbox_local_environment import NotASandboxLocalEnvironment
from ..types.exceptions import StorageError
from .search.keyword import KeywordSearchStrategy
from .storage import _NAMESPACED, _normalize_key, _normalize_prefix

if TYPE_CHECKING:
    from ..sandbox.base import Sandbox
    from .search.types import SandboxSafeSearchStrategy, SearchStrategy
    from .storage import StorageSearchResult

logger = logging.getLogger(__name__)

_INTERNAL_PREFIX = ".__strands_"
_BINARY = getattr(os, "O_BINARY", 0)
_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_NONBLOCK = getattr(os, "O_NONBLOCK", 0)


class _RootCheck:
    """Whether the root's permissions were checked, shared by a storage and its namespace views."""

    done = False


def _has_link_below(root: str, path: str) -> bool:
    """Return whether ``path``, or a directory between ``root`` and it, is a symbolic link.

    ``root`` and the directories above it may be links; the walk stops at the first path that does not exist yet.
    """
    current = os.path.abspath(root)
    for segment in os.path.relpath(os.path.abspath(path), current).split(os.sep):
        current = os.path.join(current, segment)
        try:
            if stat.S_ISLNK(os.lstat(current).st_mode):
                return True
        except OSError:
            return False
    return False


def _make_private_dirs(root: str, path: str) -> None:
    """Create ``root``, ``path`` and each missing directory between them with mode ``0o700``.

    Directories above ``root`` keep the default mode.
    """
    current = os.path.abspath(root)
    os.makedirs(os.path.dirname(current), exist_ok=True)
    segments = os.path.relpath(os.path.abspath(path), current).split(os.sep)
    for segment in [os.curdir, *segments]:
        current = os.path.normpath(os.path.join(current, segment))
        try:
            os.mkdir(current, 0o700)
        except OSError:
            # As in os.makedirs: an existing directory may report EACCES or EROFS rather than EEXIST.
            if not os.path.isdir(current):
                raise


class LocalFileStorage:
    """Persists each key as a file under a base directory.

    Key segments separated by '/' map to directory segments. Writes on the host
    filesystem are atomic (write to temp file, then rename). On the host filesystem,
    directories it creates from the base directory down, and the files it writes, are
    accessible to the owner only. A key whose file, or a directory below the base
    directory on the way to it, is a symbolic link is refused, and a key that is not a
    regular file is not read. When bound to a sandbox, permissions and symbolic link
    handling depend on the sandbox.

    Example:
        ```python
        from strands.storage import LocalFileStorage

        storage = LocalFileStorage("./.strands/")
        await storage.write("session/abc/state.json", data)
        ```
    """

    @overload
    def __init__(
        self,
        base_dir: str = ...,
        *,
        sandbox: Sandbox,
        search_strategy: SandboxSafeSearchStrategy[LocalFileStorage] | None = ...,
    ) -> None: ...

    @overload
    def __init__(
        self,
        base_dir: str = ...,
        *,
        search_strategy: SearchStrategy[LocalFileStorage] | None = ...,
    ) -> None: ...

    def __init__(
        self,
        base_dir: str = "./.strands/",
        *,
        sandbox: Sandbox | None = None,
        search_strategy: SearchStrategy[LocalFileStorage] | None = None,
    ) -> None:
        """Initialize local file storage.

        Args:
            base_dir: Root directory under which all keys are stored. On the host filesystem it is
                created with mode ``0o700`` on first write. An existing directory keeps its permissions;
                on POSIX the first write emits a ``UserWarning`` if it is accessible by group or others.
            sandbox: Optional sandbox to route I/O through. Sandboxed writes
                skip indexing to preserve isolation. Only sandbox-safe strategies
                (those with ``requires_host_fs = False``) are accepted.
            search_strategy: Optional search strategy. When set, ``write()``
                automatically indexes entries and ``search()`` delegates to the
                strategy instead of the default keyword scan.
        """
        if type(sandbox) is NotASandboxLocalEnvironment:
            sandbox = None
        if sandbox is not None and getattr(search_strategy, "requires_host_fs", False):
            raise ValueError(
                f"{type(search_strategy).__name__} requires host filesystem access and cannot be used with a sandbox"
            )
        self._base_dir = os.path.normpath(base_dir)
        # Base directory of the storage this instance was namespaced from, or its own.
        self._root_dir = self._base_dir
        self._sandbox = sandbox
        self._search_strategy = search_strategy

        self._root_check = _RootCheck()

    @property
    def base_dir(self) -> str:
        """The root directory under which all keys are stored."""
        return self._base_dir

    def for_sandbox(self, sandbox: Sandbox) -> LocalFileStorage:
        """Return a copy bound to the given sandbox.

        Preserves the search strategy if it is sandbox-safe. Drops it with a
        warning if the strategy requires host filesystem access. Unbound storage
        returns itself for a ``NotASandboxLocalEnvironment``, keeping its host checks.

        Args:
            sandbox: Sandbox to bind to.

        Returns:
            A LocalFileStorage instance bound to the sandbox.
        """
        if self._sandbox is sandbox or (self._sandbox is None and type(sandbox) is NotASandboxLocalEnvironment):
            return self
        strategy = self._search_strategy
        if strategy is not None and getattr(strategy, "requires_host_fs", False):
            warnings.warn(
                f"{type(strategy).__name__} requires host filesystem access and is not compatible with sandboxed"
                " storage — dropping search strategy, falling back to keyword search",
                stacklevel=2,
            )
            strategy = None
        bound = LocalFileStorage(self._base_dir, sandbox=sandbox, search_strategy=strategy)  # type: ignore[arg-type]
        if getattr(self, "_namespaced", None) is _NAMESPACED:
            bound._namespaced = _NAMESPACED  # type: ignore[attr-defined]
        return bound

    async def write(self, key: str, data: bytes) -> None:
        """Store data as a file, creating parent directories as needed.

        On the host filesystem, writes are atomic via write-to-temp-then-rename.

        Args:
            key: Opaque string key identifying the value.
            data: Raw bytes to persist.

        Raises:
            StorageError: If the key's file or a directory on the way to it is a symbolic link, or the write fails.
        """
        normalized = _normalize_key(key)
        path = self._path_for(normalized)
        # Outside the try, so a warning raised as an error does not turn into a failed write.
        if self._sandbox is None and not self._root_check.done:
            self._root_check.done = True
            self._warn_if_root_open()

        try:
            if self._sandbox is not None:
                await self._sandbox.write_file(path, data)
                return

            if _has_link_below(self._root_dir, path):
                raise StorageError(f"Refusing to write '{key}' through a symbolic link in local storage")
            parent = os.path.dirname(path)
            _make_private_dirs(self._root_dir, parent)

            tmp_path = os.path.join(parent, f"{_INTERNAL_PREFIX}tmp_{uuid.uuid4().hex}")
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | _NOFOLLOW | _BINARY
            fd = os.open(tmp_path, flags, 0o600)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                os.replace(tmp_path, path)
            except BaseException:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                raise
        except StorageError:
            raise
        except Exception as error:
            raise StorageError(f"Failed to write '{key}'") from error

        if self._search_strategy is not None:
            try:
                await self._search_strategy.index(self, normalized, data)
            except Exception as error:
                raise StorageError(f"Wrote '{key}' but indexing failed") from error

    async def read(self, key: str) -> bytes | None:
        """Read the file corresponding to key.

        Args:
            key: The key to read.

        Returns:
            The file contents as bytes, or None if the file does not exist.

        Raises:
            StorageError: If the key's file or a directory on the way to it is a symbolic link, the key's file is not
                a regular file, or the read fails for a reason other than a missing file.
        """
        normalized = _normalize_key(key)
        path = self._path_for(normalized)

        try:
            if self._sandbox is not None:
                return await self._sandbox.read_file(path)

            if _has_link_below(self._root_dir, path):
                raise self._refuse_link_read(key, path)
            # O_NOFOLLOW (not on Windows) also refuses a link swapped in at the key after the check above, and
            # O_NONBLOCK keeps a named pipe at the key from blocking the open.
            fd = os.open(path, os.O_RDONLY | _NOFOLLOW | _NONBLOCK | _BINARY)
            try:
                is_regular = stat.S_ISREG(os.fstat(fd).st_mode)
            except BaseException:
                os.close(fd)
                raise
            if not is_regular:
                os.close(fd)
                logger.warning("path=<%s> | refusing to read a path that is not a regular file in local storage", path)
                raise StorageError(f"Refusing to read '{key}': not a regular file in local storage")
            with os.fdopen(fd, "rb") as f:
                return f.read()
        except (FileNotFoundError, NotADirectoryError):
            return None
        except StorageError:
            raise
        except OSError as error:
            # ELOOP on Linux and macOS, EMLINK on FreeBSD.
            if error.errno in (errno.ELOOP, errno.EMLINK):
                raise self._refuse_link_read(key, path) from error
            raise StorageError(f"Failed to read '{key}'") from error
        except Exception as error:
            raise StorageError(f"Failed to read '{key}'") from error

    async def delete(self, key: str) -> None:
        """Delete the file corresponding to key. No-op if it does not exist.

        Args:
            key: The key to delete.

        Raises:
            StorageError: If a directory on the way to the key's file is a symbolic link, or the delete fails.
        """
        normalized = _normalize_key(key)
        path = self._path_for(normalized)

        try:
            if self._sandbox is not None:
                try:
                    await self._sandbox.remove_file(path)
                except (FileNotFoundError, NotADirectoryError):
                    pass
                return

            # A link at the key itself is safe to delete: unlink removes the link, not its target.
            if _has_link_below(self._root_dir, os.path.dirname(path)):
                raise StorageError(f"Refusing to delete '{key}' through a symbolic link in local storage")
            try:
                os.unlink(path)
            except (FileNotFoundError, NotADirectoryError):
                pass
        except StorageError:
            raise
        except Exception as error:
            raise StorageError(f"Failed to delete '{key}'") from error

    async def list(self, query: str = "") -> builtins.list[str]:
        """List keys matching the given prefix by walking the directory tree.

        Args:
            query: A prefix string to filter keys. Empty string matches all.

        Returns:
            Matching keys sorted ascending.

        Raises:
            StorageError: If a directory between the storage root and the prefix is a symbolic link, or the
                listing fails.
        """
        prefix = _normalize_prefix(query)

        try:
            if self._sandbox is not None:
                keys = await self._list_keys_sandbox(prefix)
            else:
                keys = self._list_keys_host(prefix)
            return sorted(k for k in keys if k.startswith(prefix))
        except StorageError:
            raise
        except Exception as error:
            raise StorageError(f"Failed to list keys with prefix '{query}'") from error

    async def search(self, query: str) -> builtins.list[StorageSearchResult]:
        """Search stored content using the configured strategy.

        Delegates to the search strategy when one is set, otherwise falls back
        to keyword token-overlap scoring.

        Args:
            query: Natural-language search query.

        Returns:
            All matches with relevance scores, ranked best-first.
        """
        if self._search_strategy is not None:
            return await self._search_strategy.search(self, query)
        return await KeywordSearchStrategy().search(self, query)

    def namespace(self, prefix: str) -> LocalFileStorage:
        """Return a new LocalFileStorage scoped to a subdirectory.

        Unlike a generic ``_NamespacedStorage`` wrapper, this returns a real
        ``LocalFileStorage`` whose ``base_dir`` incorporates the prefix. This
        preserves access to ``base_dir`` for strategies that need the filesystem
        path (e.g. index-based search), and ``for_sandbox`` continues to work.

        Args:
            prefix: Prefix to prepend to all keys.

        Returns:
            A new LocalFileStorage rooted at the sub-path.
        """
        normalized = _normalize_prefix(prefix).rstrip("/")
        sub_dir = os.path.join(self._base_dir, *normalized.split("/")) if normalized else self._base_dir
        # A copy keeps the root, so link checks and the root-permission check still start there.
        scoped = copy.copy(self)
        scoped._base_dir = os.path.normpath(sub_dir)
        scoped._namespaced = _NAMESPACED  # type: ignore[attr-defined]
        return scoped

    def _path_for(self, key: str) -> str:
        """Map a normalized key to a filesystem path."""
        return os.path.join(self._base_dir, key)

    def _warn_if_root_open(self) -> None:
        """Warn if the existing storage root is accessible by group or others."""
        # Windows reports 0o777 for every directory, so the check is POSIX-only.
        if os.name != "posix":
            return
        try:
            root_stat = os.stat(self._root_dir)
        except OSError:
            return
        root_mode = stat.S_IMODE(root_stat.st_mode)
        if stat.S_ISDIR(root_stat.st_mode) and root_mode & 0o077:
            warnings.warn(
                f"Storage directory {self._root_dir} is accessible by group or others"
                f" (mode {root_mode:o}); restrict it with chmod 700",
                stacklevel=3,
            )

    @staticmethod
    def _refuse_link_read(key: str, path: str) -> StorageError:
        """Log and build the error for a read refused because of a symbolic link.

        Callers such as keyword search skip a key that fails to read, so the refusal is also logged.
        """
        logger.warning("path=<%s> | refusing to read symbolic link in local storage", path)
        return StorageError(f"Refusing to read '{key}' through a symbolic link in local storage")

    def _list_keys_host(self, prefix: str) -> builtins.list[str]:
        """Recursively walk the base directory to find all stored keys."""
        base = Path(self._base_dir)

        narrow_dir = base
        if prefix:
            parts = prefix.rstrip("/").split("/")
            for part in parts[:-1]:
                candidate = narrow_dir / part
                if candidate.is_dir():
                    narrow_dir = candidate
                else:
                    break
        if _has_link_below(self._root_dir, os.path.join(self._base_dir, prefix.rpartition("/")[0])):
            raise StorageError(f"Refusing to list '{prefix}' through a symbolic link in local storage")

        keys: builtins.list[str] = []
        if not narrow_dir.exists():
            return keys

        for dirpath, _, filenames in os.walk(narrow_dir):
            for filename in filenames:
                if filename.startswith(_INTERNAL_PREFIX):
                    continue
                full_path = os.path.join(dirpath, filename)
                rel = os.path.relpath(full_path, self._base_dir)
                key = rel.replace(os.sep, "/")
                keys.append(key)

        return keys

    async def _list_keys_sandbox(self, prefix: str) -> builtins.list[str]:
        """List keys via sandbox file listing."""
        base = Path(self._base_dir)

        keys: builtins.list[str] = []
        await self._walk_sandbox(base, keys)
        return keys

    async def _walk_sandbox(self, directory: Path, keys: builtins.list[str]) -> None:
        """Recursively walk sandbox directories to collect keys."""
        try:
            entries = await self._sandbox.list_files(str(directory))  # type: ignore[union-attr]
        except (FileNotFoundError, NotADirectoryError):
            return

        for entry in entries:
            if entry.name.startswith(_INTERNAL_PREFIX):
                continue
            full_path = directory / entry.name
            if entry.is_dir:
                await self._walk_sandbox(full_path, keys)
            else:
                rel = os.path.relpath(str(full_path), self._base_dir)
                keys.append(rel.replace(os.sep, "/"))
