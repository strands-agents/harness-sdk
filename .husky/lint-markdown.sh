#!/usr/bin/env sh
# Check staged markdown files for lines over the limit in .markdownlint-cli2.jsonc, a fast
# pre-filter for CI's Markdown Line Length job. --no-globs limits the run to the staged files;
# the config's ignores still apply.
set -eu

staged_markdown_files=$(
  git diff --cached --name-only --diff-filter=ACMR \
    | { grep -E '\.md$' || true; }
)

if [ -z "$staged_markdown_files" ]; then
  echo "No staged markdown files; skipping markdownlint."
  exit 0
fi

echo "Linting staged markdown files..."
if ! printf '%s\n' "$staged_markdown_files" | xargs npx --no-install markdownlint-cli2 --no-globs; then
  echo "Markdown line length check failed. Run 'npm run format:md' to fix; see CONTRIBUTING.md#markdown-line-length. Commit aborted." >&2
  exit 1
fi
