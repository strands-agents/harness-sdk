#![allow(dead_code)]

mod run_command {
    // --8<-- [start:run_command]
    use strands_shell::Shell;
    use tokio::task::LocalSet;

    #[tokio::main(flavor = "current_thread")]
    async fn main() -> std::io::Result<()> {
        LocalSet::new()
            .run_until(async {
                let mut shell = Shell::builder().bind("/my/project", "/workspace").build()?;

                let result = shell.run("grep -rn TODO /workspace").await;
                println!("{}", result.stdout);
                Ok(())
            })
            .await
    }
    // --8<-- [end:run_command]
}

mod check_status {
    // Runs inside the `run_until` block of `run_command`.
    async fn check_status() -> std::io::Result<()> {
        // --8<-- [start:check_status]
        use strands_shell::Shell;

        let mut shell = Shell::builder().bind("/my/project", "/workspace").build()?;

        let result = shell.run("test -f /workspace/Cargo.toml").await;
        if result.status == 0 {
            println!("found Cargo.toml");
        }
        // --8<-- [end:check_status]
        Ok(())
    }
}

mod file_operations {
    // Runs inside the `run_until` block of `run_command`.
    async fn file_operations() -> std::io::Result<()> {
        // --8<-- [start:file_operations]
        use strands_shell::Shell;

        let mut shell = Shell::builder().bind("/my/project", "/workspace").build()?;

        shell.write_file("/workspace/note.txt", b"hello").await?;
        let data = shell.read_file("/workspace/note.txt").await?;
        println!("{}", String::from_utf8_lossy(&data));

        for entry in shell.list_files("/workspace").await? {
            println!("{}", entry.name);
        }

        shell.remove_file("/workspace/note.txt").await?;
        // --8<-- [end:file_operations]
        Ok(())
    }
}
