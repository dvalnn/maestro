#!/usr/bin/env bash
# Runs Biome's safe fixes and the repository's lint scripts, then the conflict-marker, ADR-link and shell-echo checks, from the repository root.
set -euo pipefail

bunx biome check --write --formatter-enabled=false --error-on-warnings --diagnostic-level=warn .
bun scripts/domain-words.ts
bun scripts/doc-comments.ts
bun scripts/prompt-imports.ts
bun scripts/doc-paths.ts
bun scripts/plain-english.ts --update
bun scripts/plain-english.ts

scripts/markers.sh

# `set -e` ignores a negated pipeline, so each of these checks fails by an explicit exit.

for f in docs/adr/[0-9]*.md; do
  b=$(basename "$f")
  grep -qF "adr/$b" docs/rulings.md || {
    echo "docs/rulings.md does not link docs/adr/$b; link it from the decision it records" >&2
    exit 1
  }
done

if grep -rlZ --include='*.sh' --exclude-dir=node_modules --exclude-dir=.git '^#!/bin/sh' . | xargs -0 -r grep -nE '^[[:space:]]*echo\b[^#]*\$'; then
  exit 1
fi
