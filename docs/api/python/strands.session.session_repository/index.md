Session repository interface for agent session management.

## SessionRepository

```python
@deprecated(
    "SessionRepository is deprecated and will be removed in v2.0.0. "
    "Implement a Storage backend and use SnapshotSessionManager instead. See the migration guide: "
    "https://strandsagents.com/docs/user-guide/sdk/agents/migrate-repository-sessions/",
    category=None,
)
class SessionRepository(ABC)
```

Defined in: [src/strands/session/session\_repository.py:20](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L20)

Abstract repository for creating, reading, and updating Sessions, AgentSessions, and AgentMessages.

Deprecated: This interface will be removed in v2.0.0. Implement a `Storage` backend and use `SnapshotSessionManager` instead. See the [migration guide](https://strandsagents.com/docs/user-guide/sdk/agents/migrate-repository-sessions/) for migration steps.

#### create\_session

```python
@abstractmethod
def create_session(session: Session, **kwargs: Any) -> Session
```

Defined in: [src/strands/session/session\_repository.py:30](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L30)

Create a new Session.

#### read\_session

```python
@abstractmethod
def read_session(session_id: str, **kwargs: Any) -> Session | None
```

Defined in: [src/strands/session/session\_repository.py:34](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L34)

Read a Session.

#### create\_agent

```python
@abstractmethod
def create_agent(session_id: str, session_agent: SessionAgent,
                 **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:38](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L38)

Create a new Agent in a Session.

#### read\_agent

```python
@abstractmethod
def read_agent(session_id: str, agent_id: str,
               **kwargs: Any) -> SessionAgent | None
```

Defined in: [src/strands/session/session\_repository.py:42](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L42)

Read an Agent.

#### update\_agent

```python
@abstractmethod
def update_agent(session_id: str, session_agent: SessionAgent,
                 **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:46](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L46)

Update an Agent.

#### create\_message

```python
@abstractmethod
def create_message(session_id: str, agent_id: str,
                   session_message: SessionMessage, **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:50](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L50)

Create a new Message for the Agent.

#### read\_message

```python
@abstractmethod
def read_message(session_id: str, agent_id: str, message_id: int,
                 **kwargs: Any) -> SessionMessage | None
```

Defined in: [src/strands/session/session\_repository.py:54](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L54)

Read a Message.

#### update\_message

```python
@abstractmethod
def update_message(session_id: str, agent_id: str,
                   session_message: SessionMessage, **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:58](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L58)

Update a Message.

A message is usually only updated when some content is redacted due to a guardrail.

#### list\_messages

```python
@abstractmethod
def list_messages(session_id: str,
                  agent_id: str,
                  limit: int | None = None,
                  offset: int = 0,
                  **kwargs: Any) -> list[SessionMessage]
```

Defined in: [src/strands/session/session\_repository.py:65](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L65)

List Messages from an Agent with pagination.

#### create\_multi\_agent

```python
def create_multi_agent(session_id: str, multi_agent: "MultiAgentBase",
                       **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:70](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L70)

Create a new MultiAgent state for the Session.

#### read\_multi\_agent

```python
def read_multi_agent(session_id: str, multi_agent_id: str,
                     **kwargs: Any) -> dict[str, Any] | None
```

Defined in: [src/strands/session/session\_repository.py:74](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L74)

Read the MultiAgent state for the Session.

#### update\_multi\_agent

```python
def update_multi_agent(session_id: str, multi_agent: "MultiAgentBase",
                       **kwargs: Any) -> None
```

Defined in: [src/strands/session/session\_repository.py:78](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/session/session_repository.py#L78)

Update the MultiAgent state for the Session.