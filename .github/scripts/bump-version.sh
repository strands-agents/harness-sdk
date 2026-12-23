#!/usr/bin/env bash
# Print the next version: bump-version.sh <tag-prefix> <patch|minor|major>
set -euo pipefail
prefix=$1 bump=$2
tag=$(git tag --list "${prefix}*" --sort=-v:refname | head -n1)
base=${tag#"$prefix"}
if [ -z "$tag" ] || ! [[ "$base" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::cannot apply a $bump bump: latest ${prefix}* tag '${tag:-none}' is not X.Y.Z. Type an explicit version." >&2
  exit 1
fi
IFS=. read -r maj min pat <<< "$base"
case "$bump" in
  major) echo "$((maj+1)).0.0" ;;
  minor) echo "$maj.$((min+1)).0" ;;
  patch) echo "$maj.$min.$((pat+1))" ;;
  *) echo "::error::unknown bump '$bump'" >&2; exit 1 ;;
esac
