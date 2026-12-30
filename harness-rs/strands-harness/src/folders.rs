//! Checks on the folders the harness keeps its own state in.

use std::path::Path;

use crate::config::normalize;

/// Errors when a symbolic link lies on the way to `path`, one of the harness's own folders. The
/// walk starts at the working directory when `path` is inside it, because a cloned project there
/// can ship links, and otherwise at `start`, which the caller chose and may itself be a link. It
/// stops at the first part that does not exist yet.
pub(crate) fn refuse_linked_folder(kind: &str, path: &Path, start: &Path) -> strands::Result<()> {
    let cwd = std::env::current_dir()?;
    let target = normalize(&cwd.join(path));
    let mut current = if target.starts_with(&cwd) && target != cwd {
        cwd
    } else {
        normalize(&cwd.join(start))
    };
    let Ok(below) = target.strip_prefix(&current) else {
        return Ok(());
    };
    for part in below.components() {
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(strands::Error::other(format!(
                    "Refusing to use {kind} folder {}: {} is a symbolic link.",
                    path.display(),
                    current.display()
                )));
            }
            Ok(_) => {}
            Err(_) => return Ok(()),
        }
    }
    Ok(())
}
