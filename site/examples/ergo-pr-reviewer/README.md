# Amazon Ergo PR reviewer

This Rust CLI reviews committed Git changes with Amazon Ergo-1.0 and the Strands Harness SDK. It prints a Markdown
review and can run a check you select in a temporary checkout of the commit under review.

Install Rust 1.96 or later and Git. Run these commands from the extracted directory with the path to a local checkout
and the refs you want to compare. Use the check command for that repository after `--`. The dry run prints the changed
paths and check result without calling a model.

```sh
REVIEW_REPO=/path/to/your/checkout
REVIEW_BASE=origin/main
REVIEW_HEAD=HEAD

cargo run --locked -- --repo "$REVIEW_REPO" --base "$REVIEW_BASE" --head "$REVIEW_HEAD" \
  --dry-run -- cargo test
```

Replace `--dry-run` with `--provider bedrock` to use AWS credentials, or set `OPENROUTER_API_KEY` and pass
`--provider openrouter`. Run `cargo run --locked -- --help` for all options. The first build may need network access to
download Rust dependencies.
