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
