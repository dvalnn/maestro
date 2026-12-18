#!/usr/bin/env bash
# Fails when the tree has a changed tracked file or an untracked file, listing them on stderr.
set -euo pipefail

changed=$(git status --porcelain --untracked-files=all)
if [ -n "$changed" ]; then
  echo "just check changed these files; run just check and commit the result:" >&2
  echo "$changed" >&2
  exit 1
fi
