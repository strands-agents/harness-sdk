//! Per-file locks so the sandbox-routed file tools apply calls on one file in turn.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::sandbox::Sandbox;

/// A sandbox, by address, and a path in it.
type FileKey = (usize, String);

/// A file's lock and the number of callers holding or waiting for it.
type Entry = (Arc<AsyncMutex<()>>, usize);

static LOCKS: LazyLock<Mutex<HashMap<FileKey, Entry>>> = LazyLock::new(Mutex::default);

/// Holds the lock on one file until dropped.
pub(crate) struct FileLock {
    _guard: OwnedMutexGuard<()>,
    _claim: Claim,
}

/// A caller's place in a file's entry; the last one to drop removes the entry.
struct Claim(FileKey);

impl Drop for Claim {
    fn drop(&mut self) {
        let mut locks = LOCKS.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((_, users)) = locks.get_mut(&self.0) else {
            return;
        };
        *users -= 1;
        if *users == 0 {
            locks.remove(&self.0);
        }
    }
}

/// Waits for and takes the lock on `path` in `sandbox`, so a read-modify-write of the file does not
/// interleave with another tool call on it. The sandbox must be the one behind the tool's `Arc`,
/// which keeps its address unique while the lock is held.
pub(crate) async fn lock_file(sandbox: &dyn Sandbox, path: &str) -> FileLock {
    let key = file_key(sandbox, path);
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(PoisonError::into_inner);
        let (lock, users) = locks.entry(key.clone()).or_default();
        *users += 1;
        lock.clone()
    };
    let claim = Claim(key);
    FileLock {
        _guard: lock.lock_owned().await,
        _claim: claim,
    }
}

fn file_key(sandbox: &dyn Sandbox, path: &str) -> FileKey {
    (std::ptr::from_ref(sandbox).cast::<()>().addr(), path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::NotASandboxLocalEnvironment;

    fn host() -> Arc<dyn Sandbox> {
        Arc::new(NotASandboxLocalEnvironment::new())
    }

    fn is_tracked(sandbox: &Arc<dyn Sandbox>, path: &str) -> bool {
        LOCKS.lock().unwrap().contains_key(&file_key(sandbox.as_ref(), path))
    }

    fn spawn_waiter(sandbox: &Arc<dyn Sandbox>, path: &'static str) -> tokio::task::JoinHandle<()> {
        let sandbox = sandbox.clone();
        tokio::spawn(async move { drop(lock_file(sandbox.as_ref(), path).await) })
    }

    #[tokio::test]
    async fn removes_the_entry_once_the_holder_drops() {
        let sandbox = host();
        let held = lock_file(sandbox.as_ref(), "/held.txt").await;
        assert!(is_tracked(&sandbox, "/held.txt"));
        drop(held);
        assert!(!is_tracked(&sandbox, "/held.txt"));
    }

    #[tokio::test]
    async fn keeps_the_entry_while_a_caller_waits() {
        let sandbox = host();
        let held = lock_file(sandbox.as_ref(), "/waited.txt").await;
        let waiter = spawn_waiter(&sandbox, "/waited.txt");
        tokio::task::yield_now().await;
        drop(held);
        assert!(is_tracked(&sandbox, "/waited.txt"));
        waiter.await.unwrap();
        assert!(!is_tracked(&sandbox, "/waited.txt"));
    }

    #[tokio::test]
    async fn removes_the_entry_when_a_waiting_caller_is_cancelled() {
        let sandbox = host();
        let held = lock_file(sandbox.as_ref(), "/cancelled.txt").await;
        let waiter = spawn_waiter(&sandbox, "/cancelled.txt");
        tokio::task::yield_now().await;
        waiter.abort();
        assert!(waiter.await.unwrap_err().is_cancelled());
        drop(held);
        assert!(!is_tracked(&sandbox, "/cancelled.txt"));
    }

    #[tokio::test]
    async fn locks_each_sandbox_and_path_separately() {
        let (first, second) = (host(), host());
        let _held = lock_file(first.as_ref(), "/separate.txt").await;
        let timeout = std::time::Duration::from_secs(5);
        assert!(
            tokio::time::timeout(timeout, lock_file(second.as_ref(), "/separate.txt"))
                .await
                .is_ok()
        );
        assert!(
            tokio::time::timeout(timeout, lock_file(first.as_ref(), "/other.txt"))
                .await
                .is_ok()
        );
    }
}
