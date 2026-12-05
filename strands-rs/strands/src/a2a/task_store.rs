//! [`TaskStore`], where an A2A server keeps its tasks, and the in-memory default.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;

use super::types::Task;
use crate::error::Result;

/// Persists A2A tasks for [`A2AServer`](super::A2AServer) (`TaskStore`).
///
/// ```
/// use strands::a2a::TaskStore;
/// use strands::a2a::types::Task;
///
/// struct NoStore;
///
/// #[strands::async_trait]
/// impl TaskStore for NoStore {
///     async fn save(&self, _task: &Task) -> strands::Result<()> {
///         Ok(())
///     }
///
///     async fn load(&self, _task_id: &str) -> strands::Result<Option<Task>> {
///         Ok(None)
///     }
/// }
/// ```
#[async_trait]
pub trait TaskStore: Send + Sync + 'static {
    /// Saves a task, replacing any task with the same id.
    async fn save(&self, task: &Task) -> Result<()>;

    /// The task with this id, if any.
    async fn load(&self, task_id: &str) -> Result<Option<Task>>;
}

/// A [`TaskStore`] in memory (`InMemoryTaskStore`), the default. Tasks are never evicted.
#[derive(Debug, Clone, Default)]
pub struct InMemoryTaskStore {
    tasks: Arc<Mutex<HashMap<String, Task>>>,
}

impl InMemoryTaskStore {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl TaskStore for InMemoryTaskStore {
    async fn save(&self, task: &Task) -> Result<()> {
        self.tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(task.id.clone(), task.clone());
        Ok(())
    }

    async fn load(&self, task_id: &str) -> Result<Option<Task>> {
        Ok(self
            .tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(task_id)
            .cloned())
    }
}

/// The in-memory store.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::a2a::types::{TaskState, TaskStatus};

    #[tokio::test]
    async fn saves_and_loads_copies() {
        let store = InMemoryTaskStore::new();
        assert_eq!(store.load("t").await.unwrap(), None);
        let mut task = Task::new("t", "c", TaskStatus::new(TaskState::Working));
        store.save(&task).await.unwrap();
        task.status = TaskStatus::new(TaskState::Completed);
        assert_eq!(store.load("t").await.unwrap().unwrap().status.state, TaskState::Working);
        store.save(&task).await.unwrap();
        assert_eq!(
            store.load("t").await.unwrap().unwrap().status.state,
            TaskState::Completed
        );
    }
}
