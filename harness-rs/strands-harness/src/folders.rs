//! Guards for the harness's own folders.

use std::path::{Component, Path, PathBuf};

/// Fails when a symbolic link lies on the way to `path`, one of the harness's own folders. The
/// walk starts at the working directory when `path` is inside it, because a cloned project there
/// can ship links, and otherwise at `start`, which the caller chose and may itself be a link. It
/// stops at the first part that does not exist yet.
pub(crate) fn refuse_linked_folder(kind: &str, path: &Path, start: &Path) -> strands::Result<()> {
    refuse_linked_folder_in(
        kind,
        path,
        start,
        &std::env::current_dir().map_err(strands::Error::other)?,
    )
}

/// [`refuse_linked_folder`] with the working directory passed in.
fn refuse_linked_folder_in(kind: &str, path: &Path, start: &Path, cwd: &Path) -> strands::Result<()> {
    let target = normalize(&cwd.join(path));
    let mut current = if target != cwd && target.starts_with(cwd) {
        cwd.to_path_buf()
    } else {
        normalize(&cwd.join(start))
    };
    let Ok(rest) = target.strip_prefix(&current).map(Path::to_path_buf) else {
        return Ok(());
    };
    for part in rest.components() {
        current.push(part);
        let Ok(metadata) = std::fs::symlink_metadata(&current) else {
            return Ok(());
        };
        if metadata.file_type().is_symlink() {
            return Err(strands::Error::other(format!(
                "Refusing to use {kind} folder {}: {} is a symbolic link.",
                path.display(),
                current.display()
            )));
        }
    }
    Ok(())
}

/// Removes `.` and folds `..` lexically, as `path.resolve` does.
pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other),
        }
    }
    normalized
}

#[cfg(test)]
mod tests;
