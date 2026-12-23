"""Tests for S3Storage."""

from unittest.mock import AsyncMock, MagicMock

import pytest

from strands.storage import S3Storage
from strands.storage.search import S3VectorSearchStrategy
from strands.storage.storage import _NAMESPACED, StorageSearchResult
from strands.types.exceptions import StorageError


@pytest.fixture
def s3_bucket():
    """Create a moto-mocked S3 bucket."""
    import boto3
    from moto import mock_aws

    with mock_aws():
        session = boto3.Session(region_name="us-east-1")
        client = session.client("s3")
        client.create_bucket(Bucket="test-bucket")
        yield session


@pytest.fixture
def storage(s3_bucket):
    return S3Storage("test-bucket", boto_session=s3_bucket)


class TestS3Storage:
    @pytest.mark.asyncio
    async def test_write_and_read(self, storage):
        await storage.write("key", b"hello")
        assert await storage.read("key") == b"hello"

    @pytest.mark.asyncio
    async def test_read_missing_returns_none(self, storage):
        assert await storage.read("nonexistent") is None

    @pytest.mark.asyncio
    async def test_write_overwrites(self, storage):
        await storage.write("key", b"first")
        await storage.write("key", b"second")
        assert await storage.read("key") == b"second"

    @pytest.mark.asyncio
    async def test_delete(self, storage):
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
    async def test_key_normalization(self, storage):
        await storage.write("//foo///bar//", b"data")
        assert await storage.read("foo/bar") == b"data"

    @pytest.mark.asyncio
    async def test_rejects_path_traversal(self, storage):
        with pytest.raises(StorageError):
            await storage.write("../bad", b"data")

    @pytest.mark.asyncio
    async def test_namespace(self, storage):
        ns = storage.namespace("scope")
        await ns.write("key", b"value")
        assert await ns.read("key") == b"value"
        assert await storage.read("scope/key") == b"value"

    @pytest.mark.asyncio
    async def test_namespace_returns_scoped_instance(self, s3_bucket):
        storage = S3Storage("test-bucket", prefix="agents", boto_session=s3_bucket)
        scoped = storage.namespace("memory/agent/")
        await scoped.write("notes.md", b"hello")

        assert isinstance(scoped, S3Storage)
        assert getattr(scoped, "_namespaced", None) is _NAMESPACED
        assert await storage.list("") == ["memory/agent/notes.md"]
        assert await scoped.list("") == ["notes.md"]
        assert await storage.namespace("memory").namespace("agent").read("notes.md") == b"hello"

    @pytest.mark.asyncio
    async def test_namespace_shares_client(self, storage):
        scoped = storage.namespace("a").namespace("b")
        assert scoped._get_client() is storage._get_client()

    @pytest.mark.asyncio
    async def test_namespace_search_is_scoped(self, storage):
        await storage.write("other/memory-agent-notes.md", b"unrelated")
        scoped = storage.namespace("memory/agent")
        await scoped.write("deploy.md", b"blue green deploys")
        await scoped.write("theme.md", b"dark mode")

        results = await scoped.search("memory agent deploy")

        assert [result.key for result in results] == ["deploy.md"]

    @pytest.mark.asyncio
    async def test_namespace_keeps_subclass_overrides_and_shares_client(self, s3_bucket):
        class TaggedStorage(S3Storage):
            async def search(self, query: str) -> list[StorageSearchResult]:
                return [StorageSearchResult(key=f"custom:{query}", score=1.0)]

        parent = TaggedStorage("test-bucket", boto_session=s3_bucket)
        scoped = parent.namespace("memory")
        await scoped.write("k", b"v")

        assert isinstance(scoped, TaggedStorage)
        assert [result.key for result in await scoped.search("q")] == ["custom:q"]
        assert scoped._get_client() is parent._get_client()
        assert await parent.read("memory/k") == b"v"

    @pytest.mark.asyncio
    async def test_namespace_passes_scoped_instance_to_strategy(self, s3_bucket):
        strategy = AsyncMock()
        strategy.search.return_value = []
        scoped = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=strategy).namespace("memory")

        await scoped.write("deploy.md", b"x")
        await scoped.search("query")

        strategy.index.assert_awaited_once_with(scoped, "deploy.md", b"x")
        strategy.search.assert_awaited_once_with(scoped, "query")

    def test_rejects_both_region_and_session(self):
        import boto3

        with pytest.raises(StorageError, match="Cannot specify both"):
            S3Storage("bucket", region_name="us-east-1", boto_session=boto3.Session())

    @pytest.mark.asyncio
    async def test_put_object_kwargs_apply_to_every_write(self, s3_bucket):
        put_object_kwargs = {"ServerSideEncryption": "AES256", "Metadata": {"owner": "strands"}}
        storage = S3Storage("test-bucket", boto_session=s3_bucket, put_object_kwargs=put_object_kwargs)
        put_object_kwargs["ServerSideEncryption"] = "aws:kms"

        await storage.write("key", b"data")
        await storage.namespace("scoped").write("key", b"data")

        client = s3_bucket.client("s3")
        for object_key in ("key", "scoped/key"):
            head = client.head_object(Bucket="test-bucket", Key=object_key)
            assert (head["ServerSideEncryption"], head["Metadata"]) == ("AES256", {"owner": "strands"})

    @pytest.mark.parametrize(
        "param", ["Bucket", "Key", "Body", "ContentType", "SSECustomerAlgorithm", "SSECustomerKey", "SSECustomerKeyMD5"]
    )
    def test_put_object_kwargs_rejects_managed_and_sse_c_params(self, param):
        with pytest.raises(StorageError, match=f"put_object_kwargs cannot set {param}"):
            S3Storage("bucket", put_object_kwargs={param: "x"})

    @pytest.mark.asyncio
    async def test_write_error_raises_storage_error(self, s3_bucket):
        storage = S3Storage("nonexistent-bucket-xyz", boto_session=s3_bucket)
        with pytest.raises(StorageError, match="Failed to write"):
            await storage.write("key", b"data")

    @pytest.mark.asyncio
    async def test_read_error_raises_storage_error(self):
        from unittest.mock import MagicMock

        storage = S3Storage("bucket", region_name="us-east-1")
        mock_client = MagicMock()
        mock_client.exceptions = MagicMock()
        mock_client.exceptions.NoSuchKey = type("NoSuchKey", (Exception,), {})
        mock_client.get_object.side_effect = RuntimeError("connection reset")
        storage._client = mock_client
        with pytest.raises(StorageError, match="Failed to read"):
            await storage.read("key")

    @pytest.mark.asyncio
    async def test_read_nosuchkey_via_response_code(self):
        from unittest.mock import MagicMock

        storage = S3Storage("bucket", region_name="us-east-1")
        mock_client = MagicMock()
        mock_client.exceptions = MagicMock()
        mock_client.exceptions.NoSuchKey = type("NoSuchKey", (Exception,), {})
        error = Exception("not found")
        error.response = {"Error": {"Code": "NoSuchKey"}}
        mock_client.get_object.side_effect = error
        storage._client = mock_client
        assert await storage.read("key") is None

    @pytest.mark.asyncio
    async def test_delete_error_raises_storage_error(self, s3_bucket):
        storage = S3Storage("nonexistent-bucket-xyz", boto_session=s3_bucket)
        with pytest.raises(StorageError, match="Failed to delete"):
            await storage.delete("key")

    @pytest.mark.asyncio
    async def test_list_error_raises_storage_error(self, s3_bucket):
        storage = S3Storage("nonexistent-bucket-xyz", boto_session=s3_bucket)
        with pytest.raises(StorageError, match="Failed to list"):
            await storage.list("")

    @pytest.mark.asyncio
    async def test_list_pagination(self, storage):
        # Write more than would fit in a single page to exercise pagination
        for i in range(5):
            await storage.write(f"item_{i:03d}", b"data")
        keys = await storage.list("")
        assert len(keys) == 5
        assert keys == sorted(keys)

    def test_client_created_with_boto_session(self):
        from unittest.mock import MagicMock

        mock_session = MagicMock()
        mock_client = MagicMock()
        mock_session.client.return_value = mock_client
        storage = S3Storage("bucket", boto_session=mock_session)
        client = storage._get_client()
        mock_session.client.assert_called_once()
        assert client is mock_client

    def test_client_created_with_region(self):
        from unittest.mock import MagicMock, patch

        with patch("boto3.Session") as mock_session_cls:
            mock_session = MagicMock()
            mock_client = MagicMock()
            mock_session.client.return_value = mock_client
            mock_session_cls.return_value = mock_session
            storage = S3Storage("bucket", region_name="eu-west-1")
            client = storage._get_client()
            mock_session_cls.assert_called_once_with(region_name="eu-west-1")
            assert client is mock_client

    def test_client_merges_user_agent_on_existing_config(self):
        from unittest.mock import MagicMock

        from botocore.config import Config

        mock_session = MagicMock()
        mock_client = MagicMock()
        mock_session.client.return_value = mock_client
        config = Config(read_timeout=30)
        storage = S3Storage("bucket", boto_session=mock_session, boto_client_config=config)
        storage._get_client()
        call_kwargs = mock_session.client.call_args[1]
        assert "strands-agents" in call_kwargs["config"].user_agent_extra

    @pytest.mark.asyncio
    async def test_list_paginates(self):
        from unittest.mock import MagicMock

        mock_client = MagicMock()
        mock_client.list_objects_v2.side_effect = [
            {
                "IsTruncated": True,
                "NextContinuationToken": "token_1",
                "Contents": [{"Key": "a"}, {"Key": "b"}],
            },
            {
                "IsTruncated": False,
                "Contents": [{"Key": "c"}],
            },
        ]
        storage = S3Storage("bucket", region_name="us-east-1")
        storage._client = mock_client
        keys = await storage.list("")
        assert keys == ["a", "b", "c"]
        # Verify continuation token was passed on second call
        second_call_kwargs = mock_client.list_objects_v2.call_args_list[1][1]
        assert second_call_kwargs["ContinuationToken"] == "token_1"

    @pytest.mark.asyncio
    async def test_write_indexes_with_search_strategy(self, s3_bucket):
        strategy = AsyncMock()
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=strategy)
        await storage.write("key", b"data")
        strategy.index.assert_awaited_once_with(storage, "key", b"data")

    @pytest.mark.asyncio
    async def test_search_delegates_to_strategy(self, s3_bucket):
        strategy = AsyncMock()
        strategy.search.return_value = []
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=strategy)
        await storage.search("query")
        strategy.search.assert_awaited_once_with(storage, "query")


class TestS3StorageVectorSearch:
    @pytest.fixture
    def vector_strategy(self):
        strategy = S3VectorSearchStrategy(vector_bucket_name="v", index_name="i")
        strategy.index = AsyncMock()
        strategy.remove = AsyncMock()
        strategy.search = AsyncMock(return_value=[])
        return strategy

    @pytest.mark.asyncio
    async def test_removes_the_vector_on_delete(self, s3_bucket, vector_strategy):
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=vector_strategy)
        await storage.write("notes/a.md", b"data")

        await storage.delete("notes/a.md")

        vector_strategy.remove.assert_awaited_once_with(storage, "notes/a.md")
        assert await storage.read("notes/a.md") is None

    @pytest.mark.asyncio
    async def test_does_not_remove_the_vector_when_the_object_delete_fails(self, vector_strategy):
        client = MagicMock()
        client.delete_object.side_effect = RuntimeError("access denied")
        storage = S3Storage("test-bucket", search_strategy=vector_strategy)
        storage._client = client

        with pytest.raises(StorageError, match="Failed to delete"):
            await storage.delete("a.md")
        vector_strategy.remove.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_does_not_call_remove_on_other_strategies(self, s3_bucket):
        strategy = AsyncMock()
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=strategy)

        await storage.delete("a.md")

        strategy.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_wraps_a_vector_removal_failure_after_the_object_is_deleted(self, s3_bucket, vector_strategy):
        vector_strategy.remove.side_effect = RuntimeError("vector index gone")
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=vector_strategy)
        await storage.write("a.md", b"data")

        with pytest.raises(StorageError, match="removing its search index entry failed") as excinfo:
            await storage.delete("a.md")
        assert isinstance(excinfo.value.__cause__, RuntimeError)
        assert await storage.read("a.md") is None

    @pytest.mark.asyncio
    async def test_wraps_an_index_failure_after_the_object_is_stored(self, s3_bucket, vector_strategy):
        vector_strategy.index.side_effect = RuntimeError("throttled")
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=vector_strategy)

        with pytest.raises(StorageError, match="indexing failed") as excinfo:
            await storage.write("a.md", b"data")
        assert isinstance(excinfo.value.__cause__, RuntimeError)
        assert await storage.read("a.md") == b"data"

    @pytest.mark.asyncio
    async def test_wraps_a_search_strategy_failure(self, s3_bucket, vector_strategy):
        vector_strategy.search.side_effect = RuntimeError("index not found")
        storage = S3Storage("test-bucket", boto_session=s3_bucket, search_strategy=vector_strategy)

        with pytest.raises(StorageError, match="Failed to search S3 bucket 'test-bucket'") as excinfo:
            await storage.search("query")
        assert isinstance(excinfo.value.__cause__, RuntimeError)


class TestS3StorageProperties:
    def test_region_name_is_the_configured_region(self):
        assert S3Storage("b", region_name="eu-west-1").region_name == "eu-west-1"

    def test_region_name_falls_back_to_the_session_region(self):
        session = MagicMock()
        session.region_name = "ap-south-1"
        assert S3Storage("b", boto_session=session).region_name == "ap-south-1"

    def test_region_name_is_none_when_unset(self):
        assert S3Storage("b").region_name is None

    def test_boto_session_is_the_configured_session(self):
        session = MagicMock()
        assert S3Storage("b", boto_session=session).boto_session is session
        assert S3Storage("b").boto_session is None

    @pytest.mark.parametrize(
        ("prefix", "expected"),
        [("", ""), ("agents", "agents/"), ("/agents//data", "agents/data/")],
    )
    def test_prefix_is_normalized(self, prefix, expected):
        assert S3Storage("b", prefix=prefix).prefix == expected

    def test_namespace_prefix_extends_the_parent_prefix(self):
        assert S3Storage("b", prefix="agents").namespace("memory/a").prefix == "agents/memory/a/"


class TestS3StorageWithPrefix:
    @pytest.fixture
    def prefixed_storage(self, s3_bucket):
        return S3Storage("test-bucket", prefix="agents/data", boto_session=s3_bucket)

    @pytest.mark.asyncio
    async def test_prefix_scopes_keys(self, prefixed_storage, s3_bucket):
        await prefixed_storage.write("key", b"hello")
        # Verify the actual S3 key includes the prefix
        client = s3_bucket.client("s3")
        response = client.get_object(Bucket="test-bucket", Key="agents/data/key")
        assert response["Body"].read() == b"hello"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("prefix", ["agents/data/", "/agents//data//"])
    async def test_prefix_with_extra_slashes_maps_to_the_same_keys(self, s3_bucket, prefix):
        await S3Storage("test-bucket", prefix=prefix, boto_session=s3_bucket).write("key", b"hello")

        client = s3_bucket.client("s3")
        response = client.get_object(Bucket="test-bucket", Key="agents/data/key")
        assert response["Body"].read() == b"hello"
        assert await S3Storage("test-bucket", prefix=prefix, boto_session=s3_bucket).list() == ["key"]

    @pytest.mark.asyncio
    async def test_list_strips_prefix(self, prefixed_storage):
        await prefixed_storage.write("a", b"")
        await prefixed_storage.write("b", b"")
        keys = await prefixed_storage.list("")
        assert keys == ["a", "b"]
