"""Tests for LocalFileStorage."""

import errno
import os
import stat
import warnings
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from strands.sandbox.not_a_sandbox_local_environment import NotASandboxLocalEnvironment
from strands.storage import LocalFileStorage, local_file_storage
from strands.types.exceptions import StorageError


class TestLocalFileStorage:
    @pytest.fixture
    def storage(self, tmp_path):
        return LocalFileStorage(str(tmp_path) + "/")

    @pytest.mark.asyncio
    async def test_write_and_read(self, storage):
        await storage.write("key.txt", b"hello")
        assert await storage.read("key.txt") == b"hello"

    @pytest.mark.asyncio
    async def test_write_creates_directories(self, storage, tmp_path):
        await storage.write("a/b/c/file.txt", b"deep")
        assert await storage.read("a/b/c/file.txt") == b"deep"
        assert os.path.isfile(os.path.join(str(tmp_path), "a/b/c/file.txt"))

    @pytest.mark.asyncio
    async def test_read_missing_returns_none(self, storage):
        assert await storage.read("nonexistent") is None

    @pytest.mark.asyncio
    async def test_write_overwrites(self, storage):
        await storage.write("key", b"first")
        await storage.write("key", b"second")
        assert await storage.read("key") == b"second"

    @pytest.mark.asyncio
    async def test_delete_existing(self, storage):
        await storage.write("key", b"data")
        await storage.delete("key")
        assert await storage.read("key") is None

    @pytest.mark.asyncio
    async def test_delete_missing_is_noop(self, storage):
        await storage.delete("nonexistent")

    @pytest.mark.asyncio
    async def test_list_all(self, storage):
        await storage.write("b", b"")
        await storage.write("a", b"")
        await storage.write("c", b"")
        keys = await storage.list("")
        assert keys == ["a", "b", "c"]

    @pytest.mark.asyncio
    async def test_list_with_prefix(self, storage):
        await storage.write("sessions/a", b"")
        await storage.write("sessions/b", b"")
        await storage.write("offloader/x", b"")
        keys = await storage.list("sessions/")
        assert keys == ["sessions/a", "sessions/b"]

    @pytest.mark.asyncio
    async def test_list_nested(self, storage):
        await storage.write("a/1", b"")
        await storage.write("a/2", b"")
        await storage.write("a/sub/3", b"")
        keys = await storage.list("a/")
        assert keys == ["a/1", "a/2", "a/sub/3"]

    @pytest.mark.asyncio
    async def test_list_empty_dir(self, storage):
        assert await storage.list("") == []

    @pytest.mark.asyncio
    async def test_rejects_path_traversal(self, storage):
        with pytest.raises(StorageError):
            await storage.write("../escape", b"data")

    @pytest.mark.asyncio
    async def test_rejects_empty_key(self, storage):
        with pytest.raises(StorageError):
            await storage.write("", b"data")

    @pytest.mark.asyncio
    async def test_atomic_write(self, storage, tmp_path):
        await storage.write("file.txt", b"content")
        # No temp files remain
        all_files = list(tmp_path.rglob("*"))
        assert not any("__strands_tmp" in str(f) for f in all_files)

    @pytest.mark.asyncio
    async def test_namespace(self, storage):
        ns = storage.namespace("scope")
        await ns.write("key", b"value")
        assert await ns.read("key") == b"value"
        assert await storage.read("scope/key") == b"value"

    def test_namespace_returns_local_file_storage(self, storage, tmp_path):
        from strands.storage.storage import _NAMESPACED

        ns = storage.namespace("scope")
        assert isinstance(ns, LocalFileStorage)
        assert ns.base_dir == os.path.join(str(tmp_path), "scope")
        assert ns._namespaced is _NAMESPACED

    def test_normpath_prevents_trailing_slash_in_namespace(self, tmp_path):
        storage = LocalFileStorage(str(tmp_path) + "/")
        ns = storage.namespace("scope")
        assert not ns.base_dir.endswith("/")
        assert os.sep + "scope" in ns.base_dir

    @pytest.mark.asyncio
    async def test_search_returns_matching_results(self, storage):
        await storage.write("notes/dark-mode.md", b"enable dark mode in settings")
        await storage.write("notes/deploy.md", b"deploy to production")
        results = await storage.search("dark mode")
        assert len(results) == 1
        assert results[0].key == "notes/dark-mode.md"
        assert results[0].score > 0

    @pytest.mark.asyncio
    async def test_key_normalization(self, storage):
        await storage.write("//foo///bar//", b"data")
        assert await storage.read("foo/bar") == b"data"

    @pytest.mark.asyncio
    async def test_binary_round_trip(self, storage):
        binary_data = bytes(range(256))
        await storage.write("binary.bin", binary_data)
        assert await storage.read("binary.bin") == binary_data

    def test_for_sandbox_returns_self_if_same(self, tmp_path):
        from unittest.mock import MagicMock

        sandbox = MagicMock()
        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox)
        assert storage.for_sandbox(sandbox) is storage

    def test_for_sandbox_returns_new_if_different(self, tmp_path):
        from unittest.mock import MagicMock

        sandbox1 = MagicMock()
        sandbox2 = MagicMock()
        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox1)
        new_storage = storage.for_sandbox(sandbox2)
        assert new_storage is not storage

    @pytest.mark.asyncio
    async def test_sandbox_binary_round_trip(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        binary_data = bytes(range(256))
        sandbox = MagicMock()
        sandbox.write_file = AsyncMock()
        sandbox.read_file = AsyncMock(return_value=binary_data)

        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox)
        await storage.write("img.png", binary_data)
        sandbox.write_file.assert_called_once()
        assert sandbox.write_file.call_args[0][1] == binary_data

        result = await storage.read("img.png")
        assert result == binary_data

    @pytest.mark.asyncio
    async def test_sandbox_delete(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        sandbox = MagicMock()
        sandbox.remove_file = AsyncMock()
        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox)
        await storage.delete("key.txt")
        sandbox.remove_file.assert_called_once()

    @pytest.mark.asyncio
    async def test_sandbox_delete_missing_is_noop(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        sandbox = MagicMock()
        sandbox.remove_file = AsyncMock(side_effect=FileNotFoundError)
        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox)
        await storage.delete("missing.txt")

    @pytest.mark.asyncio
    async def test_sandbox_list(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        entry = MagicMock()
        entry.name = "file.txt"
        entry.is_dir = False
        sandbox = MagicMock()
        sandbox.list_files = AsyncMock(return_value=[entry])
        storage = LocalFileStorage(str(tmp_path) + "/", sandbox=sandbox)
        keys = await storage.list("")
        assert keys == ["file.txt"]

    @pytest.mark.asyncio
    async def test_sandbox_list_nested(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        dir_entry = MagicMock()
        dir_entry.name = "sub"
        dir_entry.is_dir = True
        file_entry = MagicMock()
        file_entry.name = "nested.txt"
        file_entry.is_dir = False
        sandbox = MagicMock()
        sandbox.list_files = AsyncMock(side_effect=[[dir_entry], [file_entry]])
        storage = LocalFileStorage(str(tmp_path) + "/", sandbox=sandbox)
        keys = await storage.list("")
        assert "sub/nested.txt" in keys

    @pytest.mark.asyncio
    @pytest.mark.skipif(os.name == "nt", reason="Windows allows writing to arbitrary paths differently")
    async def test_write_error_raises_storage_error(self, tmp_path):
        storage = LocalFileStorage("/nonexistent/readonly/path/")
        with pytest.raises(StorageError):
            await storage.write("key", b"data")

    @pytest.mark.asyncio
    @pytest.mark.skipif(os.name == "nt", reason="Windows does not enforce chmod restrictions")
    async def test_read_error_raises_storage_error(self, tmp_path):
        storage = LocalFileStorage(str(tmp_path) + "/")
        await storage.write("key", b"data")
        os.chmod(os.path.join(str(tmp_path), "key"), 0o000)
        try:
            with pytest.raises(StorageError):
                await storage.read("key")
        finally:
            os.chmod(os.path.join(str(tmp_path), "key"), 0o644)

    def test_namespace_preserves_for_sandbox(self, tmp_path):
        from unittest.mock import MagicMock

        from strands.storage.storage import _NAMESPACED

        sandbox = MagicMock()
        storage = LocalFileStorage(str(tmp_path))
        ns = storage.namespace("scope")
        assert hasattr(ns, "for_sandbox")
        bound = ns.for_sandbox(sandbox)
        assert bound is not ns
        assert bound._namespaced is _NAMESPACED

    @pytest.mark.asyncio
    async def test_list_prefix_narrows_directory(self, storage, tmp_path):
        await storage.write("deep/nested/a.txt", b"a")
        await storage.write("deep/nested/b.txt", b"b")
        await storage.write("deep/other/c.txt", b"c")
        keys = await storage.list("deep/nested/")
        assert keys == ["deep/nested/a.txt", "deep/nested/b.txt"]

    @pytest.mark.asyncio
    async def test_list_prefix_nonexistent_dir(self, storage):
        keys = await storage.list("nonexistent/path/")
        assert keys == []

    @pytest.mark.asyncio
    async def test_list_prefix_partial_match_dir(self, storage, tmp_path):
        await storage.write("ab/file.txt", b"data")
        keys = await storage.list("abc/")
        assert keys == []

    @pytest.mark.asyncio
    async def test_delete_error_raises_storage_error(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        sandbox = MagicMock()
        sandbox.remove_file = AsyncMock(side_effect=PermissionError("forbidden"))
        storage = LocalFileStorage(str(tmp_path) + "/", sandbox=sandbox)
        with pytest.raises(StorageError):
            await storage.delete("key.txt")

    @pytest.mark.asyncio
    async def test_list_error_raises_storage_error(self, tmp_path):
        from unittest.mock import AsyncMock, MagicMock

        sandbox = MagicMock()
        sandbox.list_files = AsyncMock(side_effect=PermissionError("forbidden"))
        storage = LocalFileStorage(str(tmp_path) + "/", sandbox=sandbox)
        with pytest.raises(StorageError):
            await storage.list("")

    @pytest.mark.asyncio
    async def test_write_atomic_cleanup_on_replace_failure(self, tmp_path, monkeypatch):
        storage = LocalFileStorage(str(tmp_path) + "/")
        # First write succeeds to create the directory
        await storage.write("key", b"original")

        # Patch os.replace to fail, simulating atomic rename failure
        def failing_replace(src, dst):
            raise OSError("replace failed")

        monkeypatch.setattr(os, "replace", failing_replace)
        with pytest.raises(StorageError):
            await storage.write("key", b"new data")

        # Temp file should be cleaned up
        all_files = list(tmp_path.rglob("*"))
        assert not any("__strands_tmp" in str(f) for f in all_files)

    @pytest.mark.asyncio
    async def test_write_indexes_with_search_strategy(self, tmp_path):
        strategy = AsyncMock()
        storage = LocalFileStorage(str(tmp_path), search_strategy=strategy)
        await storage.write("key.txt", b"data")
        strategy.index.assert_awaited_once_with(storage, "key.txt", b"data")

    @pytest.mark.asyncio
    async def test_search_delegates_to_strategy(self, tmp_path):
        strategy = AsyncMock()
        strategy.search.return_value = []
        storage = LocalFileStorage(str(tmp_path), search_strategy=strategy)
        await storage.search("query")
        strategy.search.assert_awaited_once_with(storage, "query")

    @pytest.mark.asyncio
    async def test_sandbox_write_skips_indexing(self, tmp_path):
        strategy = AsyncMock()
        strategy.requires_host_fs = False
        sandbox = MagicMock()
        sandbox.write_file = AsyncMock()
        storage = LocalFileStorage(str(tmp_path), sandbox=sandbox, search_strategy=strategy)
        await storage.write("key.txt", b"data")
        strategy.index.assert_not_awaited()

    def test_for_sandbox_preserves_search_strategy(self, tmp_path):
        strategy = AsyncMock()
        strategy.requires_host_fs = False
        storage = LocalFileStorage(str(tmp_path), search_strategy=strategy)
        sandbox = MagicMock()
        bound = storage.for_sandbox(sandbox)
        assert bound._search_strategy is strategy

    def test_namespace_preserves_search_strategy(self, tmp_path):
        strategy = AsyncMock()
        storage = LocalFileStorage(str(tmp_path), search_strategy=strategy)
        ns = storage.namespace("scope")
        assert ns._search_strategy is strategy

    def test_rejects_host_fs_strategy_with_sandbox(self, tmp_path):
        strategy = MagicMock()
        strategy.requires_host_fs = True
        sandbox = MagicMock()
        with pytest.raises(ValueError, match="requires host filesystem access"):
            LocalFileStorage(str(tmp_path), sandbox=sandbox, search_strategy=strategy)

    def test_host_environment_keeps_host_fs_strategy(self, tmp_path):
        strategy = MagicMock()
        strategy.requires_host_fs = True
        host = NotASandboxLocalEnvironment()

        assert LocalFileStorage(str(tmp_path), search_strategy=strategy).for_sandbox(host)._search_strategy is strategy
        assert LocalFileStorage(str(tmp_path), sandbox=host, search_strategy=strategy)._search_strategy is strategy

    def test_for_sandbox_drops_host_fs_strategy_with_warning(self, tmp_path):
        import warnings

        strategy = MagicMock()
        strategy.requires_host_fs = True
        storage = LocalFileStorage(str(tmp_path), search_strategy=strategy)
        sandbox = MagicMock()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            bound = storage.for_sandbox(sandbox)
        assert bound._search_strategy is None
        assert len(caught) == 1
        assert "requires host filesystem access" in str(caught[0].message)


# Regression: https://github.com/strands-agents/harness-sdk/issues/6294
posix_only = pytest.mark.skipif(os.name == "nt", reason="POSIX modes and symbolic links")


def _mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


@pytest.fixture
def umask_022():
    previous = os.umask(0o022)
    yield
    os.umask(previous)


@pytest.fixture
def root_dir(tmp_path):
    return str(tmp_path / "parent" / "root")


@pytest.fixture
def outside_dir(tmp_path):
    directory = tmp_path / "outside"
    directory.mkdir()
    (directory / "secret.txt").write_text("outside")
    return str(directory)


@posix_only
@pytest.mark.asyncio
async def test_write_creates_root_directories_and_files_private(root_dir, umask_022):
    await LocalFileStorage(root_dir).write("a/b/key.txt", b"stored")

    tru_modes = {path: _mode(path) for path in (root_dir, f"{root_dir}/a", f"{root_dir}/a/b")}
    exp_modes = {path: 0o700 for path in (root_dir, f"{root_dir}/a", f"{root_dir}/a/b")}
    assert tru_modes == exp_modes
    assert _mode(f"{root_dir}/a/b/key.txt") == 0o600
    assert _mode(os.path.dirname(root_dir)) == 0o755


@posix_only
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "create",
    [
        lambda root: LocalFileStorage(root).namespace("a").namespace("b"),
        lambda root: LocalFileStorage(f"{root}/."),
    ],
    ids=["namespaced first write", "base dir ends in a dot segment"],
)
async def test_write_creates_root_private(root_dir, umask_022, create):
    await create(root_dir).write("key.txt", b"stored")

    assert _mode(root_dir) == 0o700


@posix_only
@pytest.mark.asyncio
async def test_write_keeps_existing_root_mode_and_makes_rewritten_file_private(root_dir):
    os.makedirs(root_dir)
    os.chmod(root_dir, 0o755)
    with open(f"{root_dir}/key.txt", "wb") as f:
        f.write(b"old")
    os.chmod(f"{root_dir}/key.txt", 0o644)

    with pytest.warns(UserWarning, match="accessible by group or others"):
        await LocalFileStorage(root_dir).write("key.txt", b"new")

    assert _mode(root_dir) == 0o755
    assert _mode(f"{root_dir}/key.txt") == 0o600


@posix_only
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", [0o750, 0o705], ids=["group", "others"])
async def test_first_write_warns_once_when_existing_root_is_open_to_group_or_others(root_dir, mode):
    os.makedirs(root_dir)
    os.chmod(root_dir, mode)
    storage = LocalFileStorage(root_dir)

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        await storage.read("missing.txt")
        await storage.write("a.txt", b"stored")
        await storage.write("b.txt", b"stored")
        await storage.namespace("ns").write("c.txt", b"stored")

    assert [str(w.message) for w in caught] == [
        f"Storage directory {root_dir} is accessible by group or others (mode {mode:o}); restrict it with chmod 700"
    ]


@posix_only
@pytest.mark.asyncio
async def test_namespaced_first_write_checks_the_original_root(root_dir):
    os.makedirs(root_dir)
    os.chmod(root_dir, 0o755)

    with pytest.warns(UserWarning, match=f"Storage directory {root_dir} is accessible"):
        await LocalFileStorage(root_dir).namespace("a").write("key.txt", b"stored")


@posix_only
@pytest.mark.asyncio
@pytest.mark.parametrize("root", ["private", "missing", "sandbox-bound", "file"])
async def test_no_root_permission_warning(root_dir, root):
    sandbox = None
    if root == "file":
        os.makedirs(os.path.dirname(root_dir))
        with open(root_dir, "w") as f:
            f.write("not a directory")
        os.chmod(root_dir, 0o644)
    elif root != "missing":
        os.makedirs(root_dir)
        os.chmod(root_dir, 0o700 if root == "private" else 0o755)
    if root == "sandbox-bound":
        sandbox = MagicMock(write_file=AsyncMock())
    storage = LocalFileStorage(root_dir, sandbox=sandbox)

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        if root == "file":
            with pytest.raises(StorageError):
                await storage.write("key.txt", b"stored")
        else:
            await storage.write("key.txt", b"stored")


@posix_only
@pytest.mark.asyncio
async def test_open_root_warning_raised_as_error_does_not_fail_a_write(root_dir):
    os.makedirs(root_dir)
    os.chmod(root_dir, 0o755)
    storage = LocalFileStorage(root_dir)

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        with pytest.raises(UserWarning, match="accessible by group or others"):
            await storage.write("first.txt", b"stored")
        await storage.write("second.txt", b"stored")

    assert os.listdir(root_dir) == ["second.txt"]


@posix_only
@pytest.mark.asyncio
async def test_views_created_before_the_first_write_share_one_root_check(root_dir):
    os.makedirs(root_dir)
    os.chmod(root_dir, 0o755)
    storage = LocalFileStorage(root_dir)
    views = [storage.namespace("a"), storage.namespace("b")]

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        for view in views:
            await view.write("key.txt", b"stored")
        await storage.write("key.txt", b"stored")

    assert len(caught) == 1


@posix_only
@pytest.mark.asyncio
async def test_read_refuses_directory_key_and_closes_it(root_dir):
    storage = LocalFileStorage(root_dir)
    await storage.write("d/x.txt", b"stored")
    open_fds = len(os.listdir("/dev/fd"))

    for _ in range(20):
        with pytest.raises(StorageError, match="not a regular file"):
            await storage.read("d")

    assert len(os.listdir("/dev/fd")) == open_fds


@pytest.mark.parametrize(
    ("base_dir", "prefix", "expected"),
    [(".", "a", "a"), ("r", "./a", os.path.join("r", "a")), ("r/", "a/b/", os.path.join("r", "a", "b"))],
)
def test_namespace_base_dir_is_normalized(base_dir, prefix, expected):
    assert LocalFileStorage(base_dir).namespace(prefix).base_dir == expected


def _link_at_key(root_dir, outside_dir):
    os.symlink(f"{outside_dir}/secret.txt", f"{root_dir}/ns/key.txt")
    return "ns/key.txt"


def _link_on_directory(root_dir, outside_dir):
    os.symlink(outside_dir, f"{root_dir}/ns/linked")
    return "ns/linked/secret.txt"


link_cases = pytest.mark.parametrize(
    "plant", [_link_at_key, _link_on_directory], ids=["at the key", "on a directory below the root"]
)


@posix_only
@pytest.mark.asyncio
@link_cases
async def test_read_refuses_symbolic_link(root_dir, outside_dir, plant, caplog):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    key = plant(root_dir, outside_dir)

    with caplog.at_level("WARNING", logger="strands.storage.local_file_storage"):
        with pytest.raises(StorageError, match="Refusing to read .* through a symbolic link") as caught:
            await LocalFileStorage(root_dir).read(key)

    assert caught.value.__cause__ is None
    assert caplog.messages == [f"path=<{root_dir}/{key}> | refusing to read symbolic link in local storage"]


@posix_only
@pytest.mark.asyncio
@link_cases
async def test_write_refuses_symbolic_link(root_dir, outside_dir, plant):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    key = plant(root_dir, outside_dir)

    with pytest.raises(StorageError, match="Refusing to write .* through a symbolic link"):
        await LocalFileStorage(root_dir).write(key, b"stored")

    assert os.listdir(outside_dir) == ["secret.txt"]
    with open(f"{outside_dir}/secret.txt") as f:
        assert f.read() == "outside"


@posix_only
@pytest.mark.asyncio
async def test_write_refuses_dangling_link_at_key_and_keeps_existing_directory_modes(root_dir, umask_022):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.chmod(f"{root_dir}/ns", 0o755)
    os.symlink(f"{root_dir}/missing", f"{root_dir}/ns/key.txt")
    storage = LocalFileStorage(root_dir)

    with pytest.raises(StorageError, match="through a symbolic link"):
        await storage.write("ns/key.txt", b"stored")
    await storage.write("ns/sub/key.txt", b"stored")

    assert not os.path.lexists(f"{root_dir}/missing")
    assert (_mode(f"{root_dir}/ns"), _mode(f"{root_dir}/ns/sub")) == (0o755, 0o700)


@posix_only
@pytest.mark.asyncio
async def test_namespace_refuses_linked_directory(root_dir, outside_dir):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.symlink(outside_dir, f"{root_dir}/ns/linked")
    namespaced = LocalFileStorage(root_dir).namespace("ns").namespace("linked")

    with pytest.raises(StorageError):
        await namespaced.read("secret.txt")
    with pytest.raises(StorageError):
        await namespaced.write("pwn.txt", b"stored")
    assert os.listdir(outside_dir) == ["secret.txt"]


# Regression: https://github.com/strands-agents/harness-sdk/issues/7644
@posix_only
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("link", "prefix"),
    [
        ("linked", "linked/s"),
        ("linked", "linked/"),
        ("ns/linked", "ns/linked/s"),
        ("ns/linked", "ns/linked/sub/"),
        ("dangling", "dangling/s"),
    ],
    ids=["first segment", "first segment directory", "deeper segment", "deeper segment directory", "dangling"],
)
async def test_list_refuses_linked_directory(root_dir, outside_dir, link, prefix):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.makedirs(f"{outside_dir}/sub")
    os.symlink(f"{outside_dir}/missing" if link == "dangling" else outside_dir, f"{root_dir}/{link}")

    with pytest.raises(StorageError, match="Refusing to list .* through a symbolic link"):
        await LocalFileStorage(root_dir).list(prefix)


@posix_only
@pytest.mark.asyncio
async def test_namespace_list_refuses_linked_directory(root_dir, outside_dir):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.symlink(outside_dir, f"{root_dir}/ns/linked")
    namespaced = LocalFileStorage(root_dir).namespace("ns/linked")

    with pytest.raises(StorageError, match="through a symbolic link"):
        await namespaced.list("")


@posix_only
@pytest.mark.asyncio
async def test_storage_bound_to_host_environment_keeps_link_checks(root_dir, outside_dir):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.symlink(outside_dir, f"{root_dir}/ns/linked")
    host = NotASandboxLocalEnvironment()
    storage = LocalFileStorage(root_dir)
    namespaced = storage.namespace("ns/linked")

    assert storage.for_sandbox(host) is storage
    assert namespaced.for_sandbox(host) is namespaced
    assert storage.for_sandbox(type("Subclass", (NotASandboxLocalEnvironment,), {})()) is not storage
    with pytest.raises(StorageError, match="through a symbolic link"):
        await storage.for_sandbox(host).list("ns/linked/")
    with pytest.raises(StorageError, match="through a symbolic link"):
        await namespaced.for_sandbox(host).read("secret.txt")
    with pytest.raises(StorageError, match="through a symbolic link"):
        await LocalFileStorage(root_dir, sandbox=host).list("ns/linked/")


@posix_only
@pytest.mark.asyncio
async def test_delete_refuses_linked_directory_and_removes_link_at_key(root_dir, outside_dir):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    os.symlink(outside_dir, f"{root_dir}/ns/linked")
    os.symlink(f"{outside_dir}/secret.txt", f"{root_dir}/ns/key.txt")
    storage = LocalFileStorage(root_dir)

    with pytest.raises(StorageError, match="Refusing to delete"):
        await storage.delete("ns/linked/secret.txt")
    await storage.delete("ns/key.txt")

    assert not os.path.lexists(f"{root_dir}/ns/key.txt")
    assert os.listdir(outside_dir) == ["secret.txt"]


@posix_only
@pytest.mark.asyncio
async def test_read_refuses_symbolic_link_swapped_in_after_check(root_dir, outside_dir, monkeypatch):
    os.makedirs(f"{root_dir}/ns", mode=0o700)
    os.chmod(root_dir, 0o700)
    key = _link_at_key(root_dir, outside_dir)
    monkeypatch.setattr(local_file_storage, "_has_link_below", lambda root, path: False)

    with pytest.raises(StorageError, match="through a symbolic link") as caught:
        await LocalFileStorage(root_dir).read(key)

    assert caught.value.__cause__.errno in (errno.ELOOP, errno.EMLINK)


@posix_only
@pytest.mark.asyncio
async def test_write_does_not_follow_link_planted_at_temp_path(root_dir, outside_dir, monkeypatch):
    os.makedirs(root_dir, mode=0o700)
    monkeypatch.setattr(local_file_storage.uuid, "uuid4", lambda: SimpleNamespace(hex="planted"))
    tmp_path = f"{root_dir}/.__strands_tmp_planted"
    os.symlink(f"{outside_dir}/secret.txt", tmp_path)

    with pytest.raises(StorageError) as caught:
        await LocalFileStorage(root_dir).write("key.txt", b"stored")

    assert isinstance(caught.value.__cause__, FileExistsError)
    assert os.path.islink(tmp_path)
    with open(f"{outside_dir}/secret.txt") as f:
        assert f.read() == "outside"


@posix_only
@pytest.mark.asyncio
async def test_write_and_read_through_root_that_is_symbolic_link(tmp_path):
    (tmp_path / "real").mkdir(mode=0o700)
    os.symlink(tmp_path / "real", tmp_path / "link")
    storage = LocalFileStorage(str(tmp_path / "link"))

    await storage.write("a/key.txt", b"stored")

    assert await storage.read("a/key.txt") == b"stored"
    assert await storage.list("a/") == ["a/key.txt"]
    assert (tmp_path / "real" / "a" / "key.txt").read_bytes() == b"stored"


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
@pytest.mark.asyncio
async def test_read_refuses_named_pipe_without_blocking(root_dir):
    os.makedirs(root_dir, mode=0o700)
    os.mkfifo(f"{root_dir}/pipe")

    with pytest.raises(StorageError, match="not a regular file"):
        await LocalFileStorage(root_dir).read("pipe")
